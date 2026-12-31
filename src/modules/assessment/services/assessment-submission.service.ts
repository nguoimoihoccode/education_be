/**
 * Submissions, uploads, artifacts and processing jobs.
 */
import { MANUAL_ONLY_EVENT } from '../runtime/external-text';
import { DOCX_LIMIT, DOCX_MIME } from '../runtime/storage';
import { HttpException } from '@nestjs/common';
import { In, IsNull } from 'typeorm';
import { randomUUID } from 'node:crypto';
import * as E from '../entities/assessment.entities';
import { assessmentError, assertRevision } from '../domain/assessment.policy';
import * as D from '../dto/assessment.dto';
import { AssessmentUseCase } from './assessment-usecase';

export class AssessmentSubmissionService extends AssessmentUseCase {
  async createSubmission(actor: number, id: string, d: D.SubmissionCreateDto) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      const files = d.files ?? [];
      const fileIds = files.map((file) => file.clientFileId.toLowerCase());
      if (
        files.length &&
        (!d.studentId || new Set(fileIds).size !== files.length)
      )
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'A class upload requires a student and distinct file identifiers',
        );
      const old = await m.findOne(E.AssessmentSubmission, {
        where: {
          schoolId: a.schoolId,
          assessmentId: id,
          clientGroupId: d.clientGroupId,
        },
      });
      if (old) {
        if (d.studentId !== undefined && old.studentId !== d.studentId)
          assessmentError(
            'ASSESSMENT_IDEMPOTENCY_CONFLICT',
            'Client group was created with another student',
            409,
          );
        if (files.length) {
          const registered = await m.findBy(E.AssessmentAsset, {
            id: In(fileIds),
            schoolId: a.schoolId,
            assessmentId: a.id,
            submissionId: old.id,
            purpose: 'student_work',
          });
          if (
            !files.every((file) =>
              registered.some(
                (asset) =>
                  asset.id === file.clientFileId &&
                  this.sameUpload(asset, file),
              ),
            )
          )
            assessmentError(
              'ASSESSMENT_IDEMPOTENCY_CONFLICT',
              'Client group was created with different files',
              409,
            );
        }
        return old;
      }
      if (d.studentId) {
        await this.core.assertRoster(m, a, d.studentId);
        if (
          files.length &&
          (await m.existsBy(E.AssessmentSubmission, {
            assessmentId: id,
            schoolId: a.schoolId,
            studentId: d.studentId,
            deletedAt: IsNull(),
          }))
        )
          assessmentError(
            'ASSESSMENT_IDEMPOTENCY_CONFLICT',
            'Học sinh đã có bài trong đợt này. Mở bài hiện có để bổ sung trang.',
            409,
          );
      }
      const s = m.create(E.AssessmentSubmission, {
        schoolId: a.schoolId,
        assessmentId: id,
        clientGroupId: d.clientGroupId,
        studentId: d.studentId ?? null,
        identityState: d.studentId ? 'confirmed' : 'unresolved',
        identityRevision: 1,
        inputRevision: 1,
        processingState: 'idle',
        currentPageIds: [],
        currentAnswerRevisionIds: {},
        examVersionId: null,
        currentReviewRevisionId: null,
        deletedAt: null,
      });
      const saved = await m.save(E.AssessmentSubmission, s);
      if (files.length) {
        const registeredAt = Date.now();
        await m.insert(
          E.AssessmentAsset,
          files.map((file, index) => ({
            ...this.newUpload(a, {
              ...file,
              submissionId: saved.id,
              purpose: 'student_work',
            }),
            // The worker reads files by createdAt. Keep the teacher's file order.
            createdAt: new Date(registeredAt + index),
          })),
        );
      }
      return saved;
    });
  }
  private async summary(
    a: E.Assessment,
    s: E.AssessmentSubmission,
    m = this.db.manager,
  ) {
    const currentReview = s.currentReviewRevisionId
      ? await m.findOne(E.AssessmentReviewRevision, {
          where: {
            id: s.currentReviewRevisionId,
            schoolId: a.schoolId,
            submissionId: s.id,
          },
        })
      : null;
    const publication = await m.findOne(E.AssessmentPublication, {
      where: { schoolId: a.schoolId, assessmentId: a.id, submissionId: s.id },
    });
    const roster = s.studentId
      ? await m.findOne(E.AssessmentRoster, {
          where: {
            schoolId: a.schoolId,
            assessmentId: a.id,
            studentId: s.studentId,
          },
        })
      : null;
    return {
      ...s,
      displayName: roster?.displayNameSnapshot ?? null,
      currentReview,
      manualOnly:
        s.processingState === 'manual_only' ||
        (await m.existsBy(E.AssessmentReviewEvent, {
          schoolId: a.schoolId,
          assessmentId: a.id,
          submissionId: s.id,
          eventType: MANUAL_ONLY_EVENT,
        })),
      reviewApproved: currentReview
        ? await this.core.hasReviewApproval(m, a, s, currentReview)
        : false,
      publication,
    };
  }
  async submissions(actor: number, id: string, q: any) {
    const a = await this.core.getAssessment(actor, id);
    const submissions = await this.db.manager.find(E.AssessmentSubmission, {
      where: { schoolId: a.schoolId, assessmentId: id, deletedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });
    let rows = await Promise.all(submissions.map((s) => this.summary(a, s)));
    if (q.processingState)
      rows = rows.filter((s) => s.processingState === q.processingState);
    if (q.publicationState)
      rows = rows.filter(
        (s) => (s.publication?.state ?? 'unpublished') === q.publicationState,
      );
    if (q.needsAttention === 'true')
      rows = rows.filter(
        (s) =>
          s.identityState !== 'confirmed' ||
          s.currentReview?.flags?.some(
            (f: any) =>
              f.severity === 'blocking' && f.resolutionState !== 'resolved',
          ),
      );
    const page = this.core.paginate(rows, q);
    if (!page.items.length) return page;
    const files = await this.db.manager.find(E.AssessmentAsset, {
      where: {
        schoolId: a.schoolId,
        assessmentId: id,
        submissionId: In(page.items.map((item) => item.id)),
      },
      select: { submissionId: true, state: true, sealedKey: true },
    });
    const filesBySubmission = new Map<string | null, E.AssessmentAsset[]>();
    for (const file of files) {
      const group = filesBySubmission.get(file.submissionId) ?? [];
      group.push(file);
      filesBySubmission.set(file.submissionId, group);
    }
    return {
      ...page,
      items: page.items.map((item) => ({
        ...item,
        uploadReady: this.core.uploadsReady(
          filesBySubmission.get(item.id) ?? [],
        ),
      })),
    };
  }
  async submissionDetail(actor: number, id: string, sId: string) {
    const a = await this.core.getAssessment(actor, id);
    const s = await this.core.submission(a, sId);
    const uploads = await this.db.manager.findBy(E.AssessmentAsset, {
      schoolId: a.schoolId,
      assessmentId: id,
      submissionId: sId,
    });
    const summary = await this.summary(a, s);
    const verifyingIds = uploads
      .filter((asset) => asset.state === 'verifying')
      .map((asset) => asset.id);
    const failedVerifications = verifyingIds.length
      ? await this.db.manager.findBy(E.AssessmentJob, {
          schoolId: a.schoolId,
          assessmentId: id,
          stage: 'seal',
          scopeKey: In(verifyingIds),
          state: In(['failed', 'paused']),
        })
      : [];
    const failedIds = new Set(failedVerifications.map((job) => job.scopeKey));
    const pages = s.currentPageIds.length
      ? await this.db.manager.find(E.AssessmentPage, {
          where: {
            schoolId: a.schoolId,
            assessmentId: id,
            id: In(s.currentPageIds),
          },
        })
      : [];
    const answerIds = Object.values(s.currentAnswerRevisionIds);
    const answers = answerIds.length
      ? await this.db.manager.find(E.AssessmentAnswerRevision, {
          where: {
            schoolId: a.schoolId,
            submissionId: s.id,
            id: In(answerIds),
          },
        })
      : [];
    const publishedReview = summary.publication
      ? await this.db.manager.findOne(E.AssessmentReviewRevision, {
          where: {
            schoolId: a.schoolId,
            id: summary.publication.reviewRevisionId,
            submissionId: s.id,
          },
        })
      : null;
    return {
      ...summary,
      uploadReady: this.core.uploadsReady(uploads),
      uploads: uploads.map((asset) => ({
        id: asset.id,
        name: asset.originalName,
        mime: asset.declaredMime,
        byteSize: asset.byteSize,
        state: asset.state,
        verificationFailed: failedIds.has(asset.id),
      })),
      pages: pages.map(({ analysisObjectKey, ...page }) => page),
      answers,
      publishedReview,
    };
  }
  async identity(actor: number, id: string, sId: string, d: D.IdentityDto) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      const s = await this.core.submission(a, sId, m, true);
      assertRevision(s.identityRevision, d.expectedIdentityRevision);
      await this.core.assertRoster(m, a, d.studentId);
      const duplicate = await m.findOne(E.AssessmentSubmission, {
        where: {
          schoolId: a.schoolId,
          assessmentId: id,
          studentId: d.studentId,
          deletedAt: IsNull(),
        },
      });
      if (duplicate && duplicate.id !== s.id)
        assessmentError(
          'ASSESSMENT_IDENTITY_CONFLICT',
          'Student already has a submission',
          409,
        );
      if (
        (await m.count(E.AssessmentPublication, {
          where: { schoolId: a.schoolId, submissionId: s.id },
        })) &&
        s.studentId !== d.studentId
      )
        assessmentError(
          'ASSESSMENT_IDENTITY_CONFLICT',
          'Published identity cannot be reassigned',
          409,
        );
      const before = {
        studentId: s.studentId,
        identityRevision: s.identityRevision,
      };
      s.studentId = d.studentId;
      s.identityState = 'confirmed';
      s.identityRevision++;
      await m.save(E.AssessmentSubmission, s);
      await this.core.event(m, a, actor, 'identity_confirmed', s.id, before, {
        studentId: s.studentId,
        identityRevision: s.identityRevision,
      });
      return s;
    });
  }
  private sameUpload(
    asset: E.AssessmentAsset,
    file: D.AssessmentUploadFileDto,
  ) {
    return (
      asset.originalName === file.name &&
      asset.declaredMime === file.mime &&
      asset.byteSize === file.byteSize
    );
  }
  private newUpload(a: E.Assessment, d: D.UploadDto): E.AssessmentAsset {
    const docx =
      d.mime === DOCX_MIME && d.purpose === 'marking_guide' && !d.submissionId;
    if (
      !docx &&
      !['image/jpeg', 'image/png', 'application/pdf'].includes(d.mime)
    )
      assessmentError(
        'ASSESSMENT_UNSUPPORTED_FILE',
        'Use JPEG, PNG, PDF or a DOCX marking guide',
        415,
      );
    if (
      d.byteSize >
      (docx
        ? DOCX_LIMIT
        : (d.mime === 'application/pdf' ? 50 : 20) * 1024 * 1024)
    )
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'Upload exceeds file size limit',
      );
    const id = d.clientFileId?.toLowerCase() ?? randomUUID();
    return this.db.manager.create(E.AssessmentAsset, {
      id,
      schoolId: a.schoolId,
      assessmentId: a.id,
      submissionId: d.submissionId ?? null,
      purpose: d.purpose,
      originalName: d.name,
      declaredMime: d.mime,
      byteSize: d.byteSize,
      sha256: d.sha256 ?? null,
      state: 'uploading',
      stagingKey: `assessment/${a.schoolId}/${a.id}/staging/${id}`,
      uploadExpiresAt: new Date(0),
    });
  }
  async acceptLocalUpload(
    fields: Record<string, string>,
    file?: { buffer: Buffer; mimetype?: string; size?: number },
  ) {
    this.core.ready();
    if (!this.storage?.acceptUpload)
      assessmentError(
        'ASSESSMENT_NOT_READY',
        'Local upload is not configured',
        503,
      );
    const token = fields?.token;
    if (typeof token !== 'string' || !token || !file?.buffer)
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'Missing upload token or file',
      );
    try {
      await this.storage.acceptUpload(
        token,
        file.buffer,
        file.mimetype ?? '',
        file.size ?? file.buffer.length,
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        error instanceof Error ? error.message : 'Upload rejected',
      );
    }
    return { ok: true };
  }
  async upload(actor: number, id: string, d: D.UploadDto) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      await this.core.assertPilotActive(m, a);
      const storage = this.storage;
      if (!storage)
        assessmentError(
          'ASSESSMENT_NOT_READY',
          'Assessment storage is not configured',
          503,
        );
      if (d.purpose === 'student_work' && !d.submissionId)
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Student work requires a submission',
        );
      const submission = d.submissionId
        ? await this.core.submission(a, d.submissionId, m, true)
        : null;
      let asset: E.AssessmentAsset;
      if (d.clientFileId) {
        const planned = await m.findOne(E.AssessmentAsset, {
          where: {
            id: d.clientFileId,
            schoolId: a.schoolId,
            assessmentId: id,
            submissionId: d.submissionId ?? IsNull(),
            purpose: d.purpose,
          },
          lock: { mode: 'pessimistic_write' },
        });
        if (!planned) this.core.notFound();
        if (!this.sameUpload(planned, d))
          assessmentError(
            'ASSESSMENT_IDEMPOTENCY_CONFLICT',
            'Chọn lại đúng file đã gắn với bài này.',
            409,
          );
        if (planned.state === 'sealed')
          return { assetId: planned.id, state: planned.state, upload: null };
        if (planned.state === 'verifying') {
          const failed = await m.findOne(E.AssessmentJob, {
            where: {
              schoolId: a.schoolId,
              assessmentId: id,
              stage: 'seal',
              scopeKey: planned.id,
              state: In(['failed', 'paused']),
            },
            lock: { mode: 'pessimistic_write' },
          });
          if (!failed)
            return { assetId: planned.id, state: planned.state, upload: null };
          // Wait for the replacement transfer to complete before dispatching this job again.
          failed.state = 'cancelled';
          failed.lastErrorCode = 'upload_retry_requested';
          await m.save(E.AssessmentJob, failed);
          planned.state = 'uploading';
        }
        if (planned.state !== 'uploading')
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Upload is not available',
          );
        asset = planned;
      } else {
        asset = this.newUpload(a, d);
      }
      const upload = await storage.createUpload(asset);
      asset.uploadExpiresAt = new Date(upload.expiresAt);
      if (submission && !d.clientFileId) {
        submission.inputRevision++;
        submission.currentReviewRevisionId = null;
        submission.processingState = 'idle';
        await m.save(E.AssessmentSubmission, submission);
      }
      await m.save(E.AssessmentAsset, asset);
      return {
        assetId: asset.id,
        state: asset.state,
        upload: {
          method: 'POST',
          url: upload.url,
          fields: upload.fields,
          requiredHeaders: {},
        },
        expiresAt: upload.expiresAt,
      };
    });
  }
  async complete(actor: number, id: string, assetId: string, key?: string) {
    return this.core.command(
      actor,
      id,
      key,
      `assets:${assetId}:complete`,
      {},
      async (m, a) => {
        this.core.mutable(a);
        await this.core.assertPilotActive(m, a);
        const asset = await m.findOne(E.AssessmentAsset, {
          where: { id: assetId, schoolId: a.schoolId, assessmentId: id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!asset) this.core.notFound();
        if (!['uploading', 'verifying', 'sealed'].includes(asset.state))
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Upload is not available',
          );
        if (
          asset.state === 'uploading' &&
          asset.uploadExpiresAt.getTime() < Date.now()
        )
          assessmentError('ASSESSMENT_INVALID_INPUT', 'Upload has expired');
        if (asset.state !== 'sealed') {
          asset.state = 'verifying';
          await m.save(E.AssessmentAsset, asset);
        }
        let job = await m.findOneBy(E.AssessmentJob, {
          schoolId: a.schoolId,
          assessmentId: id,
          stage: 'seal',
          scopeKey: asset.id,
          state: 'cancelled',
          lastErrorCode: 'upload_retry_requested',
        });
        if (job) {
          job.state = 'pending';
          job.nextAttemptAt = new Date();
          job.attemptCount = 0;
          job.lastErrorCode = null;
          job.dispatchGeneration++;
          job = await m.save(E.AssessmentJob, job);
        } else {
          job = await this.core.job(
            m,
            a,
            'seal',
            asset.id,
            { assetId },
            asset.submissionId,
          );
        }
        return { assetId, jobId: job.id, state: 'verifying' };
      },
    );
  }
  private async accessibleAsset(actor: number, id: string, assetId: string) {
    const a = await this.core.getAssessment(actor, id);
    // Staff evidence links exist only while the scope is active (design §4).
    await this.core.assertPilotActive(this.db.manager, a);
    const asset = await this.db.manager.findOne(E.AssessmentAsset, {
      where: {
        id: assetId,
        schoolId: a.schoolId,
        assessmentId: id,
        state: 'sealed',
      },
    });
    if (!asset?.sealedKey || asset.state !== 'sealed') this.core.notFound();
    if (asset.submissionId) await this.core.submission(a, asset.submissionId);
    this.core.assertArtifactKey(a, asset.sealedKey);
    return { a, asset };
  }
  async assetAccess(actor: number, id: string, assetId: string) {
    await this.accessibleAsset(actor, id, assetId);
    return {
      url: `/assessments/${id}/assets/${assetId}/content`,
      requiresAuth: true,
    };
  }
  async assetContent(actor: number, id: string, assetId: string) {
    const { a, asset } = await this.accessibleAsset(actor, id, assetId);
    const mime = asset.verifiedMime;
    const extensions: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'application/pdf': 'pdf',
      [DOCX_MIME]: 'docx',
    };
    if (
      !mime ||
      !extensions[mime] ||
      !Number.isSafeInteger(asset.byteSize) ||
      asset.byteSize < 1 ||
      asset.byteSize > 50 * 1024 * 1024
    )
      this.core.notFound();
    return this.core.artifactBytes(
      a,
      asset.sealedKey!,
      mime,
      `assessment-${asset.id}.${extensions[mime]}`,
      asset.byteSize,
      mime.startsWith('image/') || mime === 'application/pdf',
    );
  }
  async process(actor: number, id: string, d: D.ProcessDto, key?: string) {
    return this.core.command(actor, id, key, 'process', d, async (m, a) => {
      this.core.mutable(a);
      await this.core.assertPilotActive(m, a);
      const rows = await m.find(E.AssessmentSubmission, {
        where: {
          schoolId: a.schoolId,
          assessmentId: id,
          deletedAt: IsNull(),
          ...(d.submissionIds ? { id: In(d.submissionIds) } : {}),
        },
        order: { id: 'ASC' },
      });
      if (d.submissionIds && rows.length !== new Set(d.submissionIds).size)
        this.core.notFound();
      const jobIds = [];
      const skipped: string[] = [];
      for (const s of rows) {
        if (
          await m.existsBy(E.AssessmentReviewEvent, {
            schoolId: a.schoolId,
            assessmentId: id,
            submissionId: s.id,
            eventType: MANUAL_ONLY_EVENT,
          })
        ) {
          skipped.push(s.id);
          continue;
        }
        if (
          d.readyOnly &&
          (s.inputRevision !== d.expectedInputRevisions[s.id] ||
            s.processingState !== 'idle')
        ) {
          skipped.push(s.id);
          continue;
        }
        assertRevision(s.inputRevision, d.expectedInputRevisions[s.id]);
        const assets = await m.find(E.AssessmentAsset, {
          where: {
            schoolId: a.schoolId,
            assessmentId: id,
            submissionId: s.id,
          },
        });
        if (!this.core.uploadsReady(assets)) {
          if (d.readyOnly) {
            skipped.push(s.id);
            continue;
          }
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Wait for uploaded work to be verified before processing',
            409,
          );
        }
        const j = await this.core.job(
          m,
          a,
          'extract',
          s.id,
          { inputRevision: s.inputRevision, examVersionId: s.examVersionId },
          s.id,
        );
        s.processingState = 'queued';
        await m.save(E.AssessmentSubmission, s);
        jobIds.push(j.id);
      }
      return { jobIds, ...(d.readyOnly ? { skipped } : {}) };
    });
  }
  /** Measures the AI against the teacher on reviews the teacher approved or published, before anyone trusts bulk approval. */
  async progress(actor: number, id: string) {
    const a = await this.core.getAssessment(actor, id);
    const jobs = await this.db.manager.find(E.AssessmentJob, {
      where: { schoolId: a.schoolId, assessmentId: id },
      order: { createdAt: 'DESC' },
      take: 1000,
    });
    const counts: Record<string, number> = {};
    for (const j of jobs) {
      const k = `${j.stage}:${j.state}`;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    return {
      counts,
      jobs: jobs.map((j) => ({
        id: j.id,
        stage: j.stage,
        state: j.state,
        submissionId: j.submissionId,
        inputRevision: j.data?.inputRevision,
        attemptCount: j.attemptCount,
        lastErrorCode: j.lastErrorCode,
      })),
      warnings: [],
    };
  }
  async assetStatus(actor: number, id: string, assetId: string) {
    const a = await this.core.getAssessment(actor, id);
    const asset = await this.db.manager.findOneBy(E.AssessmentAsset, {
      id: assetId,
      schoolId: a.schoolId,
      assessmentId: id,
    });
    if (!asset) this.core.notFound();
    const job = await this.db.manager.findOne(E.AssessmentJob, {
      where: {
        schoolId: a.schoolId,
        assessmentId: id,
        stage: 'seal',
        scopeKey: asset.id,
      },
      order: { createdAt: 'DESC' },
    });
    return { state: asset.state, sealState: job?.state };
  }
  async retry(actor: number, id: string, jobId: string, key?: string) {
    return this.core.command(
      actor,
      id,
      key,
      `retry:${jobId}`,
      {},
      async (m, a) => {
        this.core.mutable(a);
        await this.core.assertPilotActive(m, a);
        const job = await m.findOne(E.AssessmentJob, {
          where: { id: jobId, schoolId: a.schoolId, assessmentId: id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!job) this.core.notFound();
        if (
          !['failed', 'retry_wait', 'paused'].includes(job.state) ||
          (job.data?.kind === 'official_docx' &&
            job.lastErrorCode?.startsWith('exam_import_')) ||
          ['budget_exceeded', 'invalid_input', 'policy_denied'].includes(
            job.lastErrorCode ?? '',
          )
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'This job cannot be retried',
          );
        if (job.submissionId && job.data.inputRevision) {
          const submission = await this.core.submission(
            a,
            job.submissionId,
            m,
            true,
          );
          assertRevision(submission.inputRevision, job.data.inputRevision);
        }
        job.attemptCount = 0;
        job.leaseOwner = null;
        await this.core.event(
          m,
          a,
          actor,
          'job_retried',
          job.submissionId,
          { jobId: job.id },
          { dispatchGeneration: job.dispatchGeneration + 1 },
        );
        job.state = 'pending';
        job.nextAttemptAt = new Date();
        job.leaseToken = null;
        job.leaseUntil = null;
        job.dispatchGeneration++;
        await m.save(E.AssessmentJob, job);
        return { jobId: job.id, state: job.state };
      },
    );
  }
}
