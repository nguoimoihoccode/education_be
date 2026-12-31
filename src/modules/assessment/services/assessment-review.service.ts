/**
 * Teacher review, manual review, approval and AI/teacher agreement.
 */
import { compareAiToTeacher, type AgreementPair } from '../domain/ai-agreement';
import { In, IsNull } from 'typeorm';
import { randomUUID } from 'node:crypto';
import * as E from '../entities/assessment.entities';
import {
  assessmentError,
  assertRevision,
  assertReviewPublishable,
  hash,
  isEvidenceFreeFlag,
  normalizeScore,
  summarizeResults,
} from '../domain/assessment.policy';
import * as D from '../dto/assessment.dto';
import { AssessmentUseCase } from './assessment-usecase';

export class AssessmentReviewService extends AssessmentUseCase {
  async review(actor: number, id: string, sId: string, d: D.ReviewDto) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      const s = await this.core.submission(a, sId, m, true);
      if (['queued', 'running'].includes(s.processingState))
        assessmentError(
          'ASSESSMENT_STALE_REVISION',
          'Bài đang được xử lý.',
          409,
        );
      assertRevision(s.currentReviewRevisionId, d.expectedReviewRevisionId);
      const old = await m.findOne(E.AssessmentReviewRevision, {
        where: {
          id: d.expectedReviewRevisionId,
          schoolId: a.schoolId,
          submissionId: sId,
        },
      });
      if (!old) this.core.notFound();
      assertRevision(old.inputManifest.inputRevision, s.inputRevision);
      assertRevision(old.examVersionId, s.examVersionId);
      const v = await m.findOne(E.AssessmentExamVersion, {
        where: {
          id: s.examVersionId!,
          schoolId: a.schoolId,
          assessmentId: id,
          state: 'approved',
        },
      });
      if (!v) this.core.notFound();
      const results = structuredClone(old.effectiveResults),
        flags = structuredClone(old.flags);
      const seen = new Set<string>();
      for (const o of d.overrides ?? []) {
        if (
          !o ||
          typeof o.reason !== 'string' ||
          !o.reason.trim() ||
          seen.has(o.questionKey)
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Every override needs a unique question and reason',
          );
        seen.add(o.questionKey);
        const result = results.find(
          (r: any) => r.questionKey === o.questionKey,
        );
        const q = v.document.questions.find(
          (r: any) => r.questionKey === o.questionKey,
        );
        if (!q || !result) this.core.notFound();
        normalizeScore(o.earnedUnits, q.maxUnits);
        const evidenced = !!(
          result.sourceRegionIds?.length || result.sourceAssetIds?.length
        );
        const evidenceFree = flags.some(
          (f: any) =>
            f.questionKey === o.questionKey && isEvidenceFreeFlag(f.code),
        );
        if (!evidenced && !evidenceFree)
          assessmentError(
            'ASSESSMENT_FINALIZATION_BLOCKED',
            'Scoring requires evidence',
            409,
          );
        result.earnedUnits = o.earnedUnits;
        result.source = 'teacher';
        result.reason = o.reason;
        result.criteria = [];
      }
      for (const resolution of d.flagResolutions ?? []) {
        if (
          !['confirm_drawing', 'confirm_score'].includes(resolution.action) ||
          typeof resolution.reason !== 'string' ||
          !resolution.reason.trim()
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'This flag must be resolved through its specific correction workflow',
          );
        const f = flags.find(
          (f: any) =>
            f.code === resolution.code &&
            f.questionKey === resolution.questionKey,
        );
        const r = results.find(
          (r: any) => r.questionKey === resolution.questionKey,
        );
        if (
          !(
            (resolution.action === 'confirm_drawing' &&
              f?.code === 'drawing_review_required') ||
            (resolution.action === 'confirm_score' &&
              [
                'grading_disagreement',
                'insufficient_evidence',
                'low_confidence',
                'short_answer_unclear',
                'unreadable_evidence',
                'answer_not_found',
              ].includes(f?.code))
          ) ||
          r?.source !== 'teacher' ||
          (!r.sourceRegionIds?.length && !isEvidenceFreeFlag(f?.code))
        )
          assessmentError(
            'ASSESSMENT_INVALID_INPUT',
            'Drawing confirmation requires an evidenced teacher score',
          );
        f.resolutionState = 'resolved';
        f.resolutionEventId = randomUUID();
      }
      const totals = summarizeResults(results, a.maxScoreUnits);
      const revision = m.create(E.AssessmentReviewRevision, {
        schoolId: a.schoolId,
        assessmentId: id,
        submissionId: sId,
        revisionNumber: old.revisionNumber + 1,
        examVersionId: old.examVersionId,
        inputManifest: old.inputManifest,
        effectiveResults: results,
        flags,
        ...totals,
        createdBy: actor,
        contentHash: hash({
          inputManifest: old.inputManifest,
          effectiveResults: results,
          flags,
          ...totals,
        }),
      });
      await m.save(E.AssessmentReviewRevision, revision);
      s.currentReviewRevisionId = revision.id;
      await m.save(E.AssessmentSubmission, s);
      await this.core.event(
        m,
        a,
        actor,
        'score_overridden',
        s.id,
        { reviewRevisionId: old.id },
        { reviewRevisionId: revision.id },
        (d.overrides ?? []).map((o: any) => o.reason).join('; ') || null,
      );
      return revision;
    });
  }
  async manualReview(
    actor: number,
    id: string,
    sId: string,
    d: D.ManualReviewDto,
  ) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      const s = await this.core.submission(a, sId, m, true);
      assertRevision(s.inputRevision, d.expectedInputRevision);
      assertRevision(s.identityRevision, d.expectedIdentityRevision);
      assertRevision(
        s.currentReviewRevisionId,
        d.expectedReviewRevisionId ?? null,
      );
      const version = await m.findOneBy(E.AssessmentExamVersion, {
        id: d.examVersionId,
        schoolId: a.schoolId,
        assessmentId: a.id,
        state: 'approved',
      });
      if (!version) this.core.notFound();
      assertRevision(version.gradingSpecHash, d.expectedVersionHash);
      const assets = await m.findBy(E.AssessmentAsset, {
        schoolId: a.schoolId,
        assessmentId: a.id,
        submissionId: s.id,
        purpose: 'student_work',
      });
      if (!this.core.uploadsReady(assets))
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Cần có bản gốc đã xác thực để chấm thủ công.',
          409,
        );
      const scores = new Map(
        d.scores.map((entry) => [entry.questionKey, entry.earnedUnits]),
      );
      const questions = version.document.questions as {
        questionKey: string;
        maxUnits: number;
      }[];
      if (
        !d.reason.trim() ||
        scores.size !== d.scores.length ||
        scores.size !== questions.length ||
        questions.some((question) => !scores.has(question.questionKey))
      )
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Nhập điểm mỗi câu đúng một lần và ghi lý do chấm thủ công.',
        );
      const sourceAssetIds = assets.map((asset) => asset.id);
      const effectiveResults = questions.map((question) => {
        const earnedUnits = scores.get(question.questionKey)!;
        normalizeScore(earnedUnits, question.maxUnits);
        return {
          questionKey: question.questionKey,
          maxUnits: question.maxUnits,
          earnedUnits,
          source: 'teacher',
          sourceAssetIds,
          sourceRegionIds: [],
        };
      });
      const latest = await m.findOne(E.AssessmentReviewRevision, {
        where: { schoolId: a.schoolId, submissionId: s.id },
        order: { revisionNumber: 'DESC' },
      });
      const previousReviewId = s.currentReviewRevisionId;
      if (s.examVersionId !== version.id) s.currentAnswerRevisionIds = {};
      s.examVersionId = version.id;
      s.inputRevision++;
      const inputManifest = {
        inputRevision: s.inputRevision,
        examVersionId: version.id,
        answerRevisionIds: s.currentAnswerRevisionIds,
        sourceAssetIds,
      };
      const flags: [] = [];
      const totals = summarizeResults(effectiveResults, a.maxScoreUnits);
      const review = await m.save(
        E.AssessmentReviewRevision,
        m.create(E.AssessmentReviewRevision, {
          schoolId: a.schoolId,
          assessmentId: a.id,
          submissionId: s.id,
          revisionNumber: (latest?.revisionNumber ?? 0) + 1,
          examVersionId: version.id,
          inputManifest,
          effectiveResults,
          flags,
          ...totals,
          createdBy: actor,
          contentHash: hash({
            inputManifest,
            effectiveResults,
            flags,
            ...totals,
          }),
        }),
      );
      s.currentReviewRevisionId = review.id;
      s.processingState = 'ready';
      await m.save(E.AssessmentSubmission, s);
      await this.core.event(
        m,
        a,
        actor,
        'manual_review_created',
        s.id,
        { reviewRevisionId: previousReviewId },
        { reviewRevisionId: review.id },
        d.reason.trim(),
      );
      return review;
    });
  }
  async approveReview(
    actor: number,
    id: string,
    sId: string,
    d: D.ApproveReviewDto,
  ) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      const s = await this.core.submission(a, sId, m, true);
      assertRevision(a.contextRevision, d.expectedContextRevision);
      assertRevision(s.inputRevision, d.expectedInputRevision);
      assertRevision(s.identityRevision, d.expectedIdentityRevision);
      assertRevision(s.currentReviewRevisionId, d.expectedReviewRevisionId);
      this.core.assertReviewProcessingComplete(s);
      if (!s.studentId || !['confirmed', 'proposed'].includes(s.identityState))
        assessmentError(
          'ASSESSMENT_FINALIZATION_BLOCKED',
          'Confirm the submission identity',
          409,
        );
      await this.core.assertRoster(m, a, s.studentId);
      const review = await m.findOneBy(E.AssessmentReviewRevision, {
        id: d.expectedReviewRevisionId,
        schoolId: a.schoolId,
        assessmentId: a.id,
        submissionId: s.id,
      });
      if (!review) this.core.notFound();
      assertRevision(review.contentHash, d.expectedReviewHash);
      assertReviewPublishable(review, s, a.maxScoreUnits);
      assertRevision(
        hash(review.inputManifest.answerRevisionIds ?? {}),
        hash(s.currentAnswerRevisionIds),
      );
      if (!(await this.core.hasReviewApproval(m, a, s, review)))
        await this.core.event(
          m,
          a,
          actor,
          'review_approved',
          s.id,
          {},
          this.core.reviewApprovalRef(a, s, review),
        );
      return { reviewApproved: true, reviewRevisionId: review.id };
    });
  }
  /** Measures the AI against the teacher on reviews the teacher approved or published, before anyone trusts bulk approval. */
  async aiAgreement(actor: number, id: string) {
    const a = await this.core.getAssessment(actor, id);
    const m = this.db.manager;
    const submissions = await m.find(E.AssessmentSubmission, {
      where: { schoolId: a.schoolId, assessmentId: id, deletedAt: IsNull() },
    });
    const reviewed = submissions.filter((s) => !!s.currentReviewRevisionId);
    if (!reviewed.length) return compareAiToTeacher([]);
    const submissionIds = reviewed.map((s) => s.id);
    // Three batched reads instead of several queries per submission.
    const [decidedRows, proposalRows, publications] = await Promise.all([
      m.find(E.AssessmentReviewRevision, {
        where: {
          schoolId: a.schoolId,
          id: In(reviewed.map((s) => s.currentReviewRevisionId!)),
        },
      }),
      m.find(E.AssessmentReviewRevision, {
        where: {
          schoolId: a.schoolId,
          submissionId: In(submissionIds),
          createdBy: IsNull(),
        },
        order: { revisionNumber: 'ASC' },
      }),
      m.find(E.AssessmentPublication, {
        where: {
          schoolId: a.schoolId,
          submissionId: In(submissionIds),
          state: 'active',
        },
        select: { id: true, submissionId: true },
      }),
    ]);
    const decidedById = new Map(decidedRows.map((r) => [r.id, r]));
    const published = new Set(publications.map((p) => p.submissionId));
    const pairs: AgreementPair[] = [];
    for (const s of reviewed) {
      const decided = decidedById.get(s.currentReviewRevisionId!);
      if (!decided || decided.submissionId !== s.id) continue;
      // Only unpublished submissions still need the per-submission approval lookup.
      if (
        !published.has(s.id) &&
        !(await this.core.hasReviewApproval(m, a, s, decided))
      )
        continue;
      const proposed = proposalRows.find(
        (r) =>
          r.submissionId === s.id &&
          r.inputManifest?.inputRevision ===
            decided.inputManifest?.inputRevision,
      );
      if (proposed)
        pairs.push({
          proposed: proposed.effectiveResults,
          decided: decided.effectiveResults,
          approvedAsProposed: proposed.id === decided.id,
        });
    }
    return compareAiToTeacher(pairs);
  }
  /** Tokens and micro-USD spent on this assessment, retries included (design §3). */
}
