/**
 * Exam versions, official DOCX imports and answer-key approval.
 */
import { DOCX_MIME } from '../runtime/storage';
import { examEvidence } from '../runtime/exam-match';
import { In, IsNull } from 'typeorm';
import * as E from '../entities/assessment.entities';
import {
  assessmentError,
  assertExamDocument,
  assertRevision,
  hash,
} from '../domain/assessment.policy';
import * as D from '../dto/assessment.dto';
import { AssessmentUseCase } from './assessment-usecase';

export class AssessmentExamService extends AssessmentUseCase {
  async getExamImport(actor: number, id: string, jobId: string) {
    const a = await this.core.getAssessment(actor, id);
    const job = await this.db.manager.findOneBy(E.AssessmentJob, {
      id: jobId,
      schoolId: a.schoolId,
      assessmentId: id,
      stage: 'template',
    });
    if (!job || job.data?.kind !== 'official_docx') this.core.notFound();
    return this.core.examImportStatus(job, true);
  }
  async importExam(
    actor: number,
    id: string,
    dto: D.ExamImportDto,
    key?: string,
  ) {
    return this.core.command(
      actor,
      id,
      key,
      'exam-imports',
      dto,
      async (m, a) => {
        this.core.mutable(a);
        await this.core.assertPilotActive(m, a);
        const asset = await m.findOneBy(E.AssessmentAsset, {
          id: dto.assetId,
          schoolId: a.schoolId,
          assessmentId: id,
          purpose: 'marking_guide',
          submissionId: IsNull(),
        });
        if (!asset) this.core.notFound();
        if (
          asset.state !== 'sealed' ||
          asset.verifiedMime !== DOCX_MIME ||
          !asset.sha256 ||
          !asset.sealedKey
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'File Word chưa được xác thực.',
            409,
          );
        // v2 imports comparisons as rubric_text with both text/table forms.
        // Keep v1 jobs immutable while allowing the same Word to be reparsed.
        const scopeKey = `official-docx:v2:${id}:${dto.examCode}:${asset.sha256}:${a.maxScoreUnits}`;
        const existing = await m.findOneBy(E.AssessmentJob, {
          schoolId: a.schoolId,
          assessmentId: id,
          stage: 'template',
          scopeKey,
        });
        const data = existing?.data ?? {
          kind: 'official_docx',
          assetId: asset.id,
          examCode: dto.examCode,
          sourceSha256: asset.sha256,
          maxScoreUnits: a.maxScoreUnits,
        };
        const job = await this.core.job(m, a, 'template', scopeKey, data);
        return { jobId: job.id };
      },
    );
  }
  async assignExamVersion(
    actor: number,
    id: string,
    submissionId: string,
    dto: D.AssignExamVersionDto,
    key?: string,
  ) {
    return this.core.command(
      actor,
      id,
      key,
      `submissions:${submissionId}:exam-version`,
      dto,
      async (m, a) => {
        this.core.mutable(a);
        await this.core.assertPilotActive(m, a);
        const s = await this.core.submission(a, submissionId, m, true);
        assertRevision(s.inputRevision, dto.expectedInputRevision);
        const version = await m.findOneBy(E.AssessmentExamVersion, {
          id: dto.examVersionId,
          schoolId: a.schoolId,
          assessmentId: id,
          state: 'approved',
        });
        if (!version) this.core.notFound();
        if (
          await m.existsBy(E.AssessmentPublication, {
            schoolId: a.schoolId,
            submissionId,
          })
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Bài đã ghi sổ điểm.',
            409,
          );
        const before = {
          examVersionId: s.examVersionId,
          inputRevision: s.inputRevision,
        };
        s.examVersionId = version.id;
        s.inputRevision++;
        s.currentReviewRevisionId = null;
        s.processingState = 'queued';
        await m.save(E.AssessmentSubmission, s);
        const data = {
          inputRevision: s.inputRevision,
          examVersionId: version.id,
          manualExamVersionId: version.id,
        };
        const job = await this.core.job(m, a, 'extract', s.id, data, s.id);
        await this.core.event(
          m,
          a,
          actor,
          'exam_version_assigned',
          s.id,
          before,
          data,
        );
        return { jobId: job.id };
      },
    );
  }
  async createVersion(actor: number, id: string, d: D.ExamVersionDto) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      assertExamDocument(d.document, a.maxScoreUnits, false);
      if (d.document.examCode !== d.examCode)
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Exam code does not match document',
        );
      const source = d.sourceVersionId
        ? await m.findOneBy(E.AssessmentExamVersion, {
            id: d.sourceVersionId,
            schoolId: a.schoolId,
            assessmentId: id,
            examCode: d.examCode,
          })
        : null;
      if (d.sourceVersionId && !source) this.core.notFound();
      const last = await m.findOne(E.AssessmentExamVersion, {
        where: { schoolId: a.schoolId, assessmentId: id, examCode: d.examCode },
        order: { versionNumber: 'DESC' },
      });
      const version = await m.save(
        E.AssessmentExamVersion,
        m.create(E.AssessmentExamVersion, {
          schoolId: a.schoolId,
          assessmentId: id,
          examCode: d.examCode,
          versionNumber: (last?.versionNumber ?? 0) + 1,
          state: 'draft',
          document: d.document,
          questionContentHash: hash(
            d.document.questions.map((q: any) => ({
              questionKey: q.questionKey,
              text: q.text,
              kind: q.kind,
            })),
          ),
          gradingSpecHash: hash(d.document),
          sourceRegionIds: source?.sourceRegionIds ?? [],
          draftSource:
            source?.draftSource === 'official' ? 'official' : 'teacher',
        }),
      );
      if (source?.draftSource === 'official') {
        await this.core.event(
          m,
          a,
          actor,
          'official_exam_version_revised',
          null,
          { examVersionId: source.id },
          { examVersionId: version.id },
        );
      }
      return version;
    });
  }
  async version(actor: number, id: string, vId: string) {
    const a = await this.core.getAssessment(actor, id);
    const v = await this.db.manager.findOne(E.AssessmentExamVersion, {
      where: { id: vId, schoolId: a.schoolId, assessmentId: id },
    });
    if (!v) this.core.notFound();
    return v;
  }
  async impact(actor: number, id: string, vId: string) {
    const v = await this.version(actor, id, vId);
    const versions = await this.db.manager.find(E.AssessmentExamVersion, {
      where: { schoolId: v.schoolId, assessmentId: id, examCode: v.examCode },
    });
    const count = await this.db.manager.count(E.AssessmentSubmission, {
      where: {
        schoolId: v.schoolId,
        assessmentId: id,
        examVersionId: In(versions.map((x) => x.id)),
        deletedAt: IsNull(),
      },
    });
    return {
      submissionCount: count,
      questionCount: v.document.questions.length,
    };
  }
  async approveVersion(
    actor: number,
    id: string,
    vId: string,
    d: D.ApproveVersionDto,
    key?: string,
  ) {
    return this.core.command(
      actor,
      id,
      key,
      `versions:${vId}:approve`,
      d,
      async (m, a) => {
        this.core.mutable(a);
        await this.core.assertPilotActive(m, a);
        const v = await m.findOne(E.AssessmentExamVersion, {
          where: { id: vId, schoolId: a.schoolId, assessmentId: id },
        });
        if (!v) this.core.notFound();
        assertRevision(v.gradingSpecHash, d.expectedVersionHash);
        assertExamDocument(v.document, a.maxScoreUnits);
        if (!d.submissionIds && d.applyTo !== 'unpublished')
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Choose unpublished or explicit submissions',
          );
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
        const waiting =
          v.draftSource === 'official' && d.applyTo === 'unpublished'
            ? await m.findBy(E.AssessmentJob, {
                schoolId: a.schoolId,
                assessmentId: id,
                stage: 'extract',
                state: 'paused',
                lastErrorCode: 'exam_import_pending',
              })
            : [];
        const waitingRevisions = new Map(
          waiting
            .filter((job) => job.resultRef?.awaitingExamCode === v.examCode)
            .map((job) => [job.submissionId, job.data?.inputRevision] as const),
        );
        const jobIds = [];
        for (const s of rows) {
          const pub = await m.findOne(E.AssessmentPublication, {
            where: { schoolId: a.schoolId, submissionId: s.id },
          });
          if (d.applyTo === 'unpublished' && pub) continue;
          if (s.examVersionId) {
            const old = await m.findOne(E.AssessmentExamVersion, {
              where: {
                id: s.examVersionId,
                schoolId: a.schoolId,
                assessmentId: id,
              },
            });
            if (d.applyTo === 'unpublished') {
              if (!old || old.examCode !== v.examCode) continue;
              if (
                (old.draftSource === 'official' ||
                  v.draftSource === 'official') &&
                examEvidence(v.document, old.document.questions) !== 'match'
              )
                continue;
            }
          } else if (
            d.applyTo === 'unpublished' &&
            waitingRevisions.get(s.id) !== s.inputRevision
          )
            continue;
          if (s.examVersionId === v.id && v.state === 'approved') continue;
          // An unassigned waiting submission still needs independent content matching.
          if (s.examVersionId || d.submissionIds) s.examVersionId = v.id;
          s.inputRevision++;
          s.currentReviewRevisionId = null;
          s.processingState = 'queued';
          await m.save(E.AssessmentSubmission, s);
          const j = await this.core.job(
            m,
            a,
            'extract',
            s.id,
            { inputRevision: s.inputRevision, examVersionId: s.examVersionId },
            s.id,
          );
          jobIds.push(j.id);
        }
        v.state = 'approved';
        v.approvedBy = actor;
        v.approvedAt = new Date();
        await m.save(E.AssessmentExamVersion, v);
        await this.core.event(
          m,
          a,
          actor,
          'key_approved',
          null,
          {},
          { examVersionId: v.id, gradingSpecHash: v.gradingSpecHash },
        );
        return { version: v, jobIds };
      },
    );
  }
}
