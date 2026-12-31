/**
 * Shared dependencies and helpers for the assessment use-case services.
 *
 * Everything that needs the same tenant access, pilot gate, idempotency record or
 * audit/job helpers lives here; the use-case services below receive one core instance
 * from `AssessmentService` and never touch the database or storage directly.
 */
import { loadRouting } from '../runtime/routing';
import { DataSource, EntityManager, IsNull, Raw } from 'typeorm';
import { randomUUID } from 'node:crypto';
import * as E from '../entities/assessment.entities';
import { SchoolClassSubjectAccessService } from '../../school/school-class-subject-access.service';
import { SchoolService } from '../../school/school.service';
import type { AssessmentStoragePort } from '../assessment.ports';
import { assessmentError, hash } from '../domain/assessment.policy';

export class AssessmentCore {
  constructor(
    readonly db: DataSource,
    readonly access: SchoolClassSubjectAccessService,
    readonly schools: SchoolService,
    readonly storage?: AssessmentStoragePort,
  ) {}

  enabled() {
    return process.env.ASSESSMENT_ENABLED === 'true';
  }
  ready() {
    if (!this.enabled())
      assessmentError('ASSESSMENT_NOT_READY', 'Assessment is disabled', 503);
  }
  /**
   * Pilot gate per school × class × subject (design §4). A missing row is
   * closed. Inside a transaction the row is read FOR SHARE, so a concurrent
   * pause waits for the business change instead of racing it.
   */
  /**
   * Pilot gate per school × class × subject (design §4). A missing row is
   * closed. Inside a transaction the row is read FOR SHARE, so a concurrent
   * pause waits for the business change instead of racing it.
   */
  async pilotState(
    m: EntityManager,
    scope: { schoolId: string; classId: string; subjectId: string },
  ): Promise<E.PilotState> {
    const row = await m.findOne(E.AssessmentPilotScope, {
      where: {
        schoolId: scope.schoolId,
        classId: scope.classId,
        subjectId: scope.subjectId,
      },
      ...(m.queryRunner?.isTransactionActive
        ? { lock: { mode: 'pessimistic_read' as const } }
        : {}),
    });
    return row?.state ?? 'closed';
  }
  async assertPilotActive(
    m: EntityManager,
    scope: { schoolId: string; classId: string; subjectId: string },
  ) {
    const state = await this.pilotState(m, scope);
    if (state === 'active') return;
    if (state === 'paused')
      assessmentError(
        'ASSESSMENT_PILOT_PAUSED',
        'Assessment processing is paused for this class and subject',
        409,
      );
    assessmentError(
      'ASSESSMENT_PILOT_CLOSED',
      'Assessment is not open for this class and subject',
      409,
    );
  }
  /** Paused keeps review open (no model call, no new job) but stops intake and finalization. */
  /** Paused keeps review open (no model call, no new job) but stops intake and finalization. */
  pilotCapabilities(state: E.PilotState, archived = false) {
    const active = state === 'active' && !archived;
    return {
      canCreate: active,
      canProcess: active,
      canReview: state !== 'closed' && !archived,
      canFinalize: active,
    };
  }
  notFound(): never {
    return assessmentError(
      'ASSESSMENT_NOT_FOUND',
      'Assessment resource not found',
      404,
    );
  }
  async getAssessment(
    actor: number,
    id: string,
    m: EntityManager = this.db.manager,
    lock = false,
  ) {
    this.ready();
    const schoolId = await this.schools.resolveSchoolIdForUser(actor);
    const a = await m.findOne(E.Assessment, {
      where: { id, schoolId },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!a) this.notFound();
    await this.access.assertAccess(actor, a.classId, a.subjectId, m);
    return a;
  }
  mutable(a: E.Assessment) {
    if (a.archivedAt)
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'Assessment is archived',
        409,
      );
  }
  async submission(
    a: E.Assessment,
    id: string,
    m = this.db.manager,
    lock = false,
  ) {
    const s = await m.findOne(E.AssessmentSubmission, {
      where: {
        id,
        schoolId: a.schoolId,
        assessmentId: a.id,
        deletedAt: IsNull(),
      },
      ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!s) this.notFound();
    return s;
  }
  async event(
    m: EntityManager,
    a: E.Assessment,
    actor: number,
    eventType: string,
    submissionId: string | null = null,
    beforeRef: any = {},
    afterRef: any = {},
    reason: string | null = null,
  ) {
    await m.save(
      E.AssessmentReviewEvent,
      m.create(E.AssessmentReviewEvent, {
        schoolId: a.schoolId,
        assessmentId: a.id,
        submissionId,
        actorId: actor,
        eventType,
        beforeRef,
        afterRef,
        reason,
        requestId: randomUUID(),
        eventPayload: { schemaVersion: 1 },
      }),
    );
  }
  async job(
    m: EntityManager,
    a: E.Assessment,
    stage: string,
    scopeKey: string,
    data: any,
    submissionId: string | null = null,
  ) {
    let routingSnapshot: any = null;
    if (
      ['extract', 'grade', 'template', 'aggregate'].includes(stage) &&
      data.kind !== 'official_docx'
    ) {
      try {
        routingSnapshot = loadRouting();
      } catch {
        assessmentError(
          'ASSESSMENT_NOT_READY',
          'Assessment routing configuration is not ready',
          503,
        );
      }
    }
    data = { ...data, ...(routingSnapshot ? { routingSnapshot } : {}) };
    const inputHash = hash(data);
    const old = await m.findOne(E.AssessmentJob, {
      where: { schoolId: a.schoolId, stage, scopeKey, inputHash },
    });
    if (old) {
      if (
        ['failed', 'retry_wait', 'paused'].includes(old.state) &&
        old.attemptCount < 3 &&
        !(
          data.kind === 'official_docx' &&
          old.lastErrorCode?.startsWith('exam_import_')
        ) &&
        !['budget_exceeded', 'invalid_input', 'policy_denied'].includes(
          old.lastErrorCode ?? '',
        ) &&
        (!old.leaseUntil || old.leaseUntil.getTime() <= Date.now())
      ) {
        old.state = 'pending';
        old.nextAttemptAt = new Date();
        old.dispatchGeneration++;
        await m.save(E.AssessmentJob, old);
      }
      return old;
    }
    return m.save(
      E.AssessmentJob,
      m.create(E.AssessmentJob, {
        schoolId: a.schoolId,
        assessmentId: a.id,
        submissionId,
        stage,
        scopeKey,
        inputHash,
        data,
        state: 'pending',
        nextAttemptAt: new Date(),
        resultRef: {},
        routingPolicyHash: routingSnapshot
          ? hash(routingSnapshot)
          : hash('vps_colocated:v1'),
        routingVersion: routingSnapshot?.routingVersion ?? '1',
        executionTarget: 'vps_colocated',
        producerAgent: 'assessment-api',
      }),
    );
  }
  /** Idempotency record commits atomically with business effects. Lock serializes a same-key retry. */
  /** Idempotency record commits atomically with business effects. Lock serializes a same-key retry. */
  async command<T>(
    actor: number,
    aId: string,
    key: string | undefined,
    scope: string,
    body: unknown,
    fn: (m: EntityManager, a: E.Assessment) => Promise<T>,
  ): Promise<T> {
    if (!key || key.length > 200)
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'Idempotency-Key is required (maximum 200 characters)',
      );
    return this.db.transaction(async (m) => {
      const a = await this.getAssessment(actor, aId, m, true);
      const routeScope = `${aId}:${scope}`;
      const requestHash = hash(body);
      let row = await m.findOne(E.AssessmentIdempotency, {
        where: {
          schoolId: a.schoolId,
          actorId: actor,
          routeScope,
          idempotencyKey: key,
        },
      });
      if (row) {
        if (row.requestHash !== requestHash)
          assessmentError(
            'ASSESSMENT_IDEMPOTENCY_CONFLICT',
            'Idempotency key was used for another request',
            409,
          );
        if (row.state === 'completed') return row.responseBody as T;
      } else
        row = m.create(E.AssessmentIdempotency, {
          schoolId: a.schoolId,
          actorId: actor,
          routeScope,
          idempotencyKey: key,
          requestHash,
          state: 'running',
          leaseUntil: new Date(Date.now() + 60000),
          expiresAt: new Date(Date.now() + 7 * 86400000),
          responseBody: {},
        });
      const result = await fn(m, a);
      row.state = 'completed';
      row.responseStatus = 200;
      row.responseBody = result;
      await m.save(E.AssessmentIdempotency, row);
      return result;
    });
  }
  paginate(items: any[], q: any) {
    const page = Math.max(1, Number(q.page) || 1),
      limit = Math.min(100, Math.max(1, Number(q.limit) || 25));
    return {
      items: items.slice((page - 1) * limit, page * limit),
      total: items.length,
      page,
      limit,
    };
  }
  assertArtifactKey(a: E.Assessment, key: string) {
    if (
      !key.startsWith(`assessment/${a.schoolId}/${a.id}/`) ||
      key.includes('..') ||
      key.includes('/staging/')
    )
      this.notFound();
  }
  async artifactBytes(
    a: E.Assessment,
    key: string,
    mime: string,
    filename: string,
    limit: number,
    inline = false,
  ) {
    this.assertArtifactKey(a, key);
    if (!this.storage?.read)
      assessmentError('ASSESSMENT_NOT_READY', 'Storage unavailable', 503);
    let bytes: Buffer;
    try {
      bytes = await this.storage.read(key, limit);
    } catch {
      this.notFound();
    }
    if (!Buffer.isBuffer(bytes) || bytes.length > limit) this.notFound();
    return {
      bytes,
      mime,
      disposition: `${inline ? 'inline' : 'attachment'}; filename="${filename}"`,
    };
  }
  async assertRoster(m: EntityManager, a: E.Assessment, studentId: number) {
    if (
      !(await m.findOne(E.AssessmentRoster, {
        where: { schoolId: a.schoolId, assessmentId: a.id, studentId },
      }))
    )
      this.notFound();
  }
  uploadsReady(assets: Pick<E.AssessmentAsset, 'state' | 'sealedKey'>[]) {
    return (
      assets.length > 0 &&
      assets.every((asset) => asset.state === 'sealed' && !!asset.sealedKey)
    );
  }
  examImportStatus(job: E.AssessmentJob, withSource = false) {
    return {
      jobId: job.id,
      assetId: job.data.assetId,
      examCode: job.data.examCode,
      state: job.state,
      canRetry:
        ['failed', 'paused'].includes(job.state) &&
        !job.lastErrorCode?.startsWith('exam_import_'),
      versionId: job.resultRef?.versionId,
      warnings: job.resultRef?.warnings,
      ...(withSource ? { source: job.resultRef?.source } : {}),
      ...(job.state !== 'succeeded' ? { errorCode: job.lastErrorCode } : {}),
    };
  }
  assertReviewProcessingComplete(s: E.AssessmentSubmission) {
    if (['queued', 'running'].includes(s.processingState))
      assessmentError(
        'ASSESSMENT_FINALIZATION_BLOCKED',
        'Bài đang được xử lý. Hãy kiểm tra lại sau khi có kết quả.',
        409,
      );
  }
  reviewApprovalRef(
    assessment: E.Assessment,
    submission: E.AssessmentSubmission,
    review: E.AssessmentReviewRevision,
  ) {
    return {
      contextRevision: assessment.contextRevision,
      inputRevision: submission.inputRevision,
      identityRevision: submission.identityRevision,
      examVersionId: review.examVersionId,
      reviewRevisionId: review.id,
      reviewHash: review.contentHash,
    };
  }
  hasReviewApproval(
    m: EntityManager,
    assessment: E.Assessment,
    submission: E.AssessmentSubmission,
    review: E.AssessmentReviewRevision,
  ) {
    return m.existsBy(E.AssessmentReviewEvent, {
      schoolId: assessment.schoolId,
      assessmentId: assessment.id,
      submissionId: submission.id,
      eventType: 'review_approved',
      afterRef: Raw((column) => `${column} @> CAST(:approval AS jsonb)`, {
        approval: JSON.stringify(
          this.reviewApprovalRef(assessment, submission, review),
        ),
      }),
    });
  }
}
