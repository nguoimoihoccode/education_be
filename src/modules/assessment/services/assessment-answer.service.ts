/**
 * Answer corrections, external-text release, page access and page selection.
 */
import {
  externalTextPolicy,
  containsRosterIdentity,
  textPayload,
  textPayloadHash,
  TEXT_RELEASE_EVENT,
  TEXT_REVOKE_EVENT,
  MANUAL_ONLY_EVENT,
} from '../runtime/external-text';
import type { Question } from '../runtime/types';
import { EntityManager, In } from 'typeorm';
import { randomUUID } from 'node:crypto';
import * as E from '../entities/assessment.entities';
import {
  assessmentError,
  assertRevision,
  hash,
} from '../domain/assessment.policy';
import * as D from '../dto/assessment.dto';
import { AssessmentUseCase } from './assessment-usecase';

export class AssessmentAnswerService extends AssessmentUseCase {
  async answer(
    actor: number,
    id: string,
    sId: string,
    questionKey: string,
    d: D.AnswerDto,
  ) {
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(questionKey))
      assessmentError('ASSESSMENT_INVALID_INPUT', 'Invalid question key');
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      await this.core.assertPilotActive(m, a);
      const s = await this.core.submission(a, sId, m, true);
      assertRevision(s.inputRevision, d.expectedInputRevision);
      assertRevision(
        s.currentAnswerRevisionIds[questionKey],
        d.expectedAnswerRevisionId,
      );
      const old = await m.findOne(E.AssessmentAnswerRevision, {
        where: {
          id: d.expectedAnswerRevisionId,
          schoolId: a.schoolId,
          submissionId: sId,
          questionKey,
        },
      });
      if (!old || old.examVersionId !== s.examVersionId) this.core.notFound();
      const v = await m.findOne(E.AssessmentExamVersion, {
        where: { id: s.examVersionId, schoolId: a.schoolId, assessmentId: id },
      });
      const q = v?.document.questions.find(
        (x: any) => x.questionKey === questionKey,
      );
      if (!q) this.core.notFound();
      const content = { ...d.content };
      if (
        q.kind === 'single_choice' &&
        content.selectedOptionId !== null &&
        !q.options.some((x: any) => x.id === content.selectedOptionId)
      )
        assessmentError('ASSESSMENT_INVALID_INPUT', 'Unknown selected option');
      const observationState =
        content.confirmedBlank === true ? 'confirmed_blank' : 'readable';
      delete content.confirmedBlank;
      if (observationState === 'confirmed_blank' && !d.reason.trim())
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Blank confirmation requires a reason',
        );
      const answer = await m.save(
        E.AssessmentAnswerRevision,
        m.create(E.AssessmentAnswerRevision, {
          schoolId: a.schoolId,
          assessmentId: id,
          submissionId: sId,
          examVersionId: s.examVersionId,
          questionKey,
          revisionNumber: old.revisionNumber + 1,
          observationState,
          content,
          sourceRegionIds: old.sourceRegionIds,
          origin: 'teacher',
          supersedesId: old.id,
          reason: d.reason,
          contentHash: hash({
            content,
            observationState,
            sourceRegionIds: old.sourceRegionIds,
          }),
        }),
      );
      const priorRun = await m.findOne(E.AssessmentJob, {
        where: {
          schoolId: a.schoolId,
          assessmentId: id,
          submissionId: s.id,
          stage: In(['extract', 'grade']),
          state: In(['running', 'succeeded']),
        },
        order: { createdAt: 'DESC' },
      });
      const manualExamVersionId =
        priorRun?.data?.inputRevision === s.inputRevision
          ? priorRun.data.manualExamVersionId
          : undefined;
      s.currentAnswerRevisionIds = {
        ...s.currentAnswerRevisionIds,
        [questionKey]: answer.id,
      };
      s.inputRevision++;
      s.currentReviewRevisionId = null;
      s.processingState = 'queued';
      await m.save(E.AssessmentSubmission, s);
      await this.core.event(
        m,
        a,
        actor,
        'answer_corrected',
        s.id,
        { answerRevisionId: old.id },
        { answerRevisionId: answer.id },
        d.reason,
      );
      const job = await this.core.job(
        m,
        a,
        'grade',
        s.id,
        {
          inputRevision: s.inputRevision,
          examVersionId: s.examVersionId,
          answerRevisionIds: s.currentAnswerRevisionIds,
          ...(manualExamVersionId ? { manualExamVersionId } : {}),
        },
        s.id,
      );
      return { answer, jobId: job.id, inputRevision: s.inputRevision };
    });
  }
  private async externalTextCandidates(
    m: EntityManager,
    a: E.Assessment,
    s: E.AssessmentSubmission,
  ) {
    const policy = externalTextPolicy(a.id);
    const current = s.currentReviewRevisionId
      ? await m.findOneBy(E.AssessmentReviewRevision, {
          id: s.currentReviewRevisionId,
          schoolId: a.schoolId,
          assessmentId: a.id,
          submissionId: s.id,
        })
      : null;
    if (
      !policy ||
      a.archivedAt ||
      !current ||
      current.createdBy !== null ||
      current.inputManifest.inputRevision !== s.inputRevision ||
      (await m.existsBy(E.AssessmentReviewEvent, {
        schoolId: a.schoolId,
        assessmentId: a.id,
        submissionId: s.id,
        eventType: MANUAL_ONLY_EVENT,
      })) ||
      s.identityState !== 'confirmed' ||
      !s.examVersionId ||
      (await m.existsBy(E.AssessmentPublication, {
        schoolId: a.schoolId,
        submissionId: s.id,
        state: 'active',
      }))
    )
      return { policy: null, items: [] };
    const version = await m.findOneBy(E.AssessmentExamVersion, {
      id: s.examVersionId,
      schoolId: a.schoolId,
      assessmentId: a.id,
      state: 'approved',
    });
    if (!version) return { policy: null, items: [] };
    const ids = Object.values(s.currentAnswerRevisionIds);
    const answers = ids.length
      ? await m.findBy(E.AssessmentAnswerRevision, {
          id: In(ids),
          schoolId: a.schoolId,
          assessmentId: a.id,
          submissionId: s.id,
          examVersionId: version.id,
        })
      : [];
    const roster = await m.find(E.AssessmentRoster, {
      where: { schoolId: a.schoolId, assessmentId: a.id },
      select: { displayNameSnapshot: true, studentCodeSnapshot: true },
    });
    const items = answers.flatMap((answer) => {
      if (
        answer.observationState !== 'readable' ||
        !answer.sourceRegionIds?.length
      )
        return [];
      const question = (version.document.questions as Question[]).find(
        (q) => q.questionKey === answer.questionKey,
      );
      const payload = question ? textPayload(question, answer.content) : null;
      return payload && !containsRosterIdentity(payload, roster)
        ? [
            {
              questionKey: answer.questionKey,
              payload,
              hash: textPayloadHash(payload),
            },
          ]
        : [];
    });
    return { policy, items };
  }
  async selectManualOnly(
    actor: number,
    id: string,
    sId: string,
    d: D.ExternalTextRevokeDto,
    key?: string,
  ) {
    return this.core.command(
      actor,
      id,
      key,
      `submissions:${sId}:manual-only`,
      d,
      async (m, a) => {
        this.core.mutable(a);
        const s = await this.core.submission(a, sId, m, true);
        assertRevision(s.inputRevision, d.expectedInputRevision);
        if (
          await m.existsBy(E.AssessmentPublication, {
            schoolId: a.schoolId,
            submissionId: s.id,
            state: 'active',
          })
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Bài đã ghi sổ điểm.',
            409,
          );
        if (
          await m.existsBy(E.AssessmentReviewEvent, {
            schoolId: a.schoolId,
            assessmentId: id,
            submissionId: sId,
            eventType: MANUAL_ONLY_EVENT,
          })
        )
          return { manualOnly: true };
        s.inputRevision++;
        s.currentReviewRevisionId = null;
        s.processingState = 'manual_only';
        await m.save(E.AssessmentSubmission, s);
        await this.core.event(
          m,
          a,
          actor,
          MANUAL_ONLY_EVENT,
          sId,
          {},
          { inputRevision: s.inputRevision },
        );
        return { manualOnly: true };
      },
    );
  }
  async externalTextPreview(actor: number, id: string, sId: string) {
    const a = await this.core.getAssessment(actor, id);
    const s = await this.core.submission(a, sId);
    return {
      inputRevision: s.inputRevision,
      ...(await this.externalTextCandidates(this.db.manager, a, s)),
    };
  }
  async releaseExternalText(
    actor: number,
    id: string,
    sId: string,
    d: D.ExternalTextReleaseDto,
    key?: string,
  ) {
    return this.core.command(
      actor,
      id,
      key,
      `submissions:${sId}:external-text`,
      d,
      async (m, a) => {
        this.core.mutable(a);
        await this.core.assertPilotActive(m, a);
        const s = await this.core.submission(a, sId, m, true);
        assertRevision(s.inputRevision, d.expectedInputRevision);
        if (['queued', 'running'].includes(s.processingState))
          assessmentError(
            'ASSESSMENT_STALE_REVISION',
            'Bài đang được xử lý.',
            409,
          );
        const { policy, items } = await this.externalTextCandidates(m, a, s);
        const hashes = Object.entries(d.hashes);
        if (
          !policy ||
          !hashes.length ||
          hashes.length > 12 ||
          hashes.some(
            ([questionKey, hash]) =>
              !items.some(
                (item) =>
                  item.questionKey === questionKey && item.hash === hash,
              ),
          )
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Nội dung gửi không khớp bản xem trước hoặc tuyến API ngoài đang đóng.',
            409,
          );
        const release = await m.save(
          E.AssessmentReviewEvent,
          m.create(E.AssessmentReviewEvent, {
            schoolId: a.schoolId,
            assessmentId: id,
            submissionId: sId,
            actorId: actor,
            eventType: TEXT_RELEASE_EVENT,
            beforeRef: {},
            requestId: randomUUID(),
            afterRef: {
              policy,
              contextRevision: a.contextRevision,
              reviewRevisionId: s.currentReviewRevisionId,
              inputRevision: s.inputRevision,
              identityRevision: s.identityRevision,
              examVersionId: s.examVersionId,
              hashes: Object.fromEntries(hashes),
            },
            eventPayload: { schemaVersion: 1 },
          }),
        );
        s.processingState = 'queued';
        await m.save(E.AssessmentSubmission, s);
        const job = await this.core.job(
          m,
          a,
          'grade',
          s.id,
          {
            inputRevision: s.inputRevision,
            examVersionId: s.examVersionId,
            externalReleaseId: release.id,
          },
          s.id,
        );
        return { jobId: job.id };
      },
    );
  }
  async revokeExternalText(
    actor: number,
    id: string,
    sId: string,
    d: D.ExternalTextRevokeDto,
    key?: string,
  ) {
    return this.core.command(
      actor,
      id,
      key,
      `submissions:${sId}:external-text-revoke`,
      d,
      async (m, a) => {
        this.core.mutable(a);
        const s = await this.core.submission(a, sId, m, true);
        assertRevision(s.inputRevision, d.expectedInputRevision);
        const jobs = await m.findBy(E.AssessmentJob, {
          schoolId: a.schoolId,
          assessmentId: id,
          submissionId: sId,
          stage: 'grade',
          state: In([
            'pending',
            'dispatched',
            'running',
            'retry_wait',
            'paused',
            'failed',
          ]),
        });
        const releaseIds = jobs.flatMap((job) =>
          job.data?.inputRevision === s.inputRevision &&
          typeof job.data.externalReleaseId === 'string'
            ? [job.data.externalReleaseId]
            : [],
        );
        await this.core.event(
          m,
          a,
          actor,
          TEXT_REVOKE_EVENT,
          sId,
          {},
          { inputRevision: s.inputRevision, releaseIds },
        );
        return { revoked: true };
      },
    );
  }
  private async accessiblePage(
    actor: number,
    id: string,
    pageId: string,
    original: boolean,
  ) {
    const a = await this.core.getAssessment(actor, id);
    await this.core.assertPilotActive(this.db.manager, a);
    const page = await this.db.manager.findOne(E.AssessmentPage, {
      where: { id: pageId, schoolId: a.schoolId, assessmentId: id },
    });
    if (!page || !page.submissionId) this.core.notFound();
    await this.core.submission(a, page.submissionId);
    const asset = await this.db.manager.findOne(E.AssessmentAsset, {
      where: {
        id: page.assetId,
        schoolId: a.schoolId,
        assessmentId: id,
        submissionId: page.submissionId,
        state: 'sealed',
      },
    });
    if (!asset || asset.state !== 'sealed') this.core.notFound();
    const key =
      original && typeof page.quality?.originalAnalysisKey === 'string'
        ? page.quality.originalAnalysisKey
        : page.analysisObjectKey;
    this.core.assertArtifactKey(a, key);
    return { a, key };
  }
  async pageAccess(
    actor: number,
    id: string,
    pageId: string,
    original = false,
  ) {
    await this.accessiblePage(actor, id, pageId, original);
    return {
      url: `/assessments/${id}/pages/${pageId}/content${original ? '?source=original' : ''}`,
      requiresAuth: true,
    };
  }
  async pageContent(
    actor: number,
    id: string,
    pageId: string,
    original = false,
  ) {
    const { a, key } = await this.accessiblePage(actor, id, pageId, original);
    return this.core.artifactBytes(
      a,
      key,
      'image/jpeg',
      `assessment-${pageId}.jpg`,
      20 * 1024 * 1024,
      true,
    );
  }
  async selection(
    actor: number,
    id: string,
    pageId: string,
    d: D.PageSelectionDto,
  ) {
    if (
      d.primaryPolygon.length < 3 ||
      d.primaryPolygon.length > 8 ||
      d.primaryPolygon.some(
        (p) =>
          !Array.isArray(p) ||
          p.length !== 2 ||
          p.some((n) => !Number.isFinite(n) || n < 0 || n > 1),
      )
    )
      assessmentError('ASSESSMENT_INVALID_INPUT', 'Invalid polygon');
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      await this.core.assertPilotActive(m, a);
      const p = await m.findOne(E.AssessmentPage, {
        where: { id: pageId, schoolId: a.schoolId, assessmentId: id },
      });
      if (!p?.submissionId) this.core.notFound();
      const s = await this.core.submission(a, p.submissionId, m, true);
      assertRevision(s.inputRevision, d.expectedInputRevision);
      if (!s.currentPageIds.includes(p.id))
        assessmentError(
          'ASSESSMENT_STALE_REVISION',
          'Page is no longer current',
          409,
        );
      if (d.primaryPolygon.some(([x, y]) => x > 1 || y > 1))
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Polygon extends outside the page',
        );
      const latest = await m.findOne(E.AssessmentPage, {
        where: {
          schoolId: a.schoolId,
          assetId: p.assetId,
          sourcePageNumber: p.sourcePageNumber,
        },
        order: { analysisRevision: 'DESC' },
      });
      const next = m.create(E.AssessmentPage, {
        ...p,
        id: randomUUID(),
        analysisRevision: (latest?.analysisRevision ?? p.analysisRevision) + 1,
        primaryPolygon: d.primaryPolygon,
        quality: {
          ...p.quality,
          reader: null,
          routingHash: null,
          manualPrimaryPolygon: true,
        },
      });
      await m.save(E.AssessmentPage, next);
      s.currentPageIds = s.currentPageIds.map((x: string) =>
        x === p.id ? next.id : x,
      );
      s.inputRevision++;
      s.currentReviewRevisionId = null;
      s.processingState = 'queued';
      await m.save(E.AssessmentSubmission, s);
      await this.core.event(
        m,
        a,
        actor,
        'primary_page_changed',
        s.id,
        { pageId: p.id },
        { pageId: next.id },
      );
      const job = await this.core.job(
        m,
        a,
        'extract',
        s.id,
        { inputRevision: s.inputRevision, examVersionId: s.examVersionId },
        s.id,
      );
      return { pageId: next.id, inputRevision: s.inputRevision, jobId: job.id };
    });
  }
}
