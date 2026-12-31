import * as routing from './runtime/routing';
import { readFileSync } from 'node:fs';
import { DataSource, QueryRunner } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import baseline from '../../database/data-source';
import { ResetAssessmentSchema1940000000000 } from '../../database/migrations/1940000000000-ResetAssessmentSchema';
import * as E from './entities/assessment.entities';
import { GradeEntry } from '../school/entities';
import { AssessmentService } from './assessment.service';
import { AssessmentRetentionService } from './services/assessment-retention.service';
import { hash } from './domain/assessment.policy';
const suite =
  process.env.ASSESSMENT_TEST_PG === 'true' ? describe : describe.skip;
suite(
  'assessment real PostgreSQL transaction boundary (isolated rollback schema)',
  () => {
    let db: DataSource, runner: QueryRunner, scoped: DataSource;
    const previous = process.env.ASSESSMENT_ENABLED;
    beforeAll(async () => {
      process.env.ASSESSMENT_ENABLED = 'true';
      process.env.ASSESSMENT_TEST_AUDIT_SEED = 'test';
      db = new DataSource({
        ...baseline.options,
        host: '127.0.0.1',
        port: 5432,
        username: process.env.ASSESSMENT_TEST_PG_USER || userInfo().username,
        password: process.env.ASSESSMENT_TEST_PG_PASSWORD || '',
        database: 'postgres',
        logging: false,
        synchronize: false,
        migrations: [],
        ssl: false,
      } as any);
      await db.initialize();
      runner = db.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      const schema = `assessment_test_${randomUUID().replace(/-/g, '')}`;
      await runner.query(`CREATE SCHEMA ${schema}`);
      await runner.query(`SET LOCAL search_path TO ${schema},public`);
      await runner.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
      await runner.query(
        'CREATE TABLE schools(id uuid PRIMARY KEY);CREATE TABLE users(id integer PRIMARY KEY);CREATE TABLE school_classes(id uuid PRIMARY KEY,school_id uuid);CREATE TABLE school_subjects(id uuid PRIMARY KEY,school_id uuid);CREATE TABLE school_academic_years(id uuid PRIMARY KEY,school_id uuid);CREATE TABLE school_grades(id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),school_id uuid,class_id uuid,subject_id uuid,student_id integer,test_type varchar(20),coefficient smallint,score numeric(4,1),date date,term smallint,quiz_session_id uuid,homework_id uuid,created_at timestamp DEFAULT now(),updated_at timestamp DEFAULT now())',
      );
      await new ResetAssessmentSchema1940000000000().up(runner);
      scoped = {
        manager: runner.manager,
        transaction: (fn: any) => runner.manager.transaction(fn),
        query: (...args: any[]) => runner.query(args[0], args[1]),
        createQueryRunner: () => ({
          manager: runner.manager,
          query: runner.query.bind(runner),
          release: async () => undefined,
        }),
        getRepository: (target: any) => runner.manager.getRepository(target),
      } as unknown as DataSource;
    }, 30000);
    beforeEach(async () => {
      await runner.query('SAVEPOINT test_case');
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      await runner.query('ROLLBACK TO SAVEPOINT test_case');
    });
    afterAll(async () => {
      if (runner) {
        await runner.rollbackTransaction();
        await runner.release();
      }
      if (db?.isInitialized) await db.destroy();
      if (previous === undefined) delete process.env.ASSESSMENT_ENABLED;
      else process.env.ASSESSMENT_ENABLED = previous;
      delete process.env.ASSESSMENT_TEST_AUDIT_SEED;
    });
    async function fixture() {
      const schoolId = randomUUID(),
        classId = randomUUID(),
        subjectId = randomUUID(),
        yearId = randomUUID();
      await runner.query('INSERT INTO schools VALUES($1)', [schoolId]);
      await runner.query('INSERT INTO users VALUES(7)');
      for (const table of [
        'school_classes',
        'school_subjects',
        'school_academic_years',
      ])
        await runner.query(`INSERT INTO ${table} VALUES($1,$2)`, [
          table === 'school_classes'
            ? classId
            : table === 'school_subjects'
              ? subjectId
              : yearId,
          schoolId,
        ]);
      const m = runner.manager;
      // The class × subject is an open pilot scope unless a test changes it.
      await m.save(
        E.AssessmentPilotScope,
        m.create(E.AssessmentPilotScope, {
          schoolId,
          classId,
          subjectId,
          state: 'active',
          reason: 'synthetic pilot',
          updatedBy: 7,
        }),
      );
      const assessment = await m.save(
        E.Assessment,
        m.create(E.Assessment, {
          schoolId,
          classId,
          subjectId,
          academicYearId: yearId,
          ownerId: 7,
          title: 'Exam',
          examDate: '2026-11-04',
          term: 1,
          testType: '45min',
          coefficient: 2,
          maxScoreUnits: 1000,
        }),
      );
      await m.save(
        E.AssessmentRoster,
        m.create(E.AssessmentRoster, {
          schoolId,
          assessmentId: assessment.id,
          studentId: 7,
          displayNameSnapshot: 'Synthetic student',
          membershipId: randomUUID(),
          addedBy: 7,
          addedAt: new Date(),
        }),
      );
      const doc = {
        schemaVersion: 1,
        subject: 'Math',
        grade: 8,
        examCode: '101',
        declaredExamPageCount: 1,
        pointScale: 1000,
        maxScoreUnits: 1000,
        questions: [
          {
            questionKey: 'I.1',
            kind: 'single_choice',
            text: 'Q',
            maxUnits: 1000,
            sourceRegionIds: [],
            options: [
              { id: 'A', text: '1' },
              { id: 'B', text: '2' },
            ],
            answerKey: 'A',
          },
        ],
        gradingDefaults: {
          blankScoreUnits: 0,
          carryForwardErrorPolicy: 'no_duplicate_penalty',
          rounding: { mode: 'half_up', normalizeTo: 10, targetDecimals: 1 },
        },
      };
      const version = await m.save(
        E.AssessmentExamVersion,
        m.create(E.AssessmentExamVersion, {
          schoolId,
          assessmentId: assessment.id,
          examCode: '101',
          versionNumber: 1,
          state: 'approved',
          document: doc,
          questionContentHash: hash(doc.questions),
          gradingSpecHash: hash(doc),
          sourceRegionIds: [],
          draftSource: 'teacher',
          approvedBy: 7,
          approvedAt: new Date(),
        }),
      );
      const submission = await m.save(
        E.AssessmentSubmission,
        m.create(E.AssessmentSubmission, {
          schoolId,
          assessmentId: assessment.id,
          clientGroupId: randomUUID(),
          studentId: 7,
          identityState: 'confirmed',
          examVersionId: version.id,
          currentPageIds: [],
          currentAnswerRevisionIds: {},
        }),
      );
      const service = new AssessmentService(
        scoped,
        { assertAccess: async () => undefined } as any,
        { resolveSchoolIdForUser: async () => schoolId } as any,
      );
      return { schoolId, assessment, version, submission, service };
    }

    it('imports unchanged Word with the current parser instead of reusing a legacy job, then deduplicates', async () => {
      const { service, assessment, schoolId } = await fixture();
      const m = runner.manager;
      const mime =
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const asset = await m.save(
        E.AssessmentAsset,
        m.create(E.AssessmentAsset, {
          schoolId,
          assessmentId: assessment.id,
          submissionId: null,
          purpose: 'marking_guide',
          originalName: 'exam.docx',
          declaredMime: mime,
          verifiedMime: mime,
          byteSize: 100,
          sha256: 'a'.repeat(64),
          sealedKey: 'private/exam.docx',
          state: 'sealed',
          uploadExpiresAt: new Date(),
        }),
      );
      const data = {
        kind: 'official_docx',
        assetId: asset.id,
        examCode: '102',
        sourceSha256: asset.sha256,
        maxScoreUnits: assessment.maxScoreUnits,
      };
      const legacy = await m.save(
        E.AssessmentJob,
        m.create(E.AssessmentJob, {
          schoolId,
          assessmentId: assessment.id,
          stage: 'template',
          scopeKey: `official-docx:v1:${assessment.id}:102:${asset.sha256}:${assessment.maxScoreUnits}`,
          inputHash: hash(data),
          data,
          state: 'succeeded',
          nextAttemptAt: new Date(),
          resultRef: { versionId: randomUUID() },
          routingPolicyHash: hash('vps_colocated:v1'),
          routingVersion: '1',
          executionTarget: 'vps_colocated',
          producerAgent: 'assessment-api',
        }),
      );
      const first = await service.importExam(
        7,
        assessment.id,
        { assetId: asset.id, examCode: '102' },
        'import-current',
      );
      expect(first.jobId).not.toBe(legacy.id);
      const current = await m.findOneByOrFail(E.AssessmentJob, {
        id: first.jobId,
      });
      expect(current.scopeKey).toContain('official-docx:v2:');
      expect(current.state).toBe('pending');
      const repeated = await service.importExam(
        7,
        assessment.id,
        { assetId: asset.id, examCode: '102' },
        'import-again',
      );
      expect(repeated.jobId).toBe(first.jobId);
      const reuploaded = await m.save(
        E.AssessmentAsset,
        m.create(E.AssessmentAsset, {
          ...asset,
          id: randomUUID(),
          sealedKey: 'private/reuploaded.docx',
        }),
      );
      const sameFile = await service.importExam(
        7,
        assessment.id,
        { assetId: reuploaded.id, examCode: '102' },
        'same-file',
      );
      expect(sameFile.jobId).toBe(first.jobId);
      expect(
        (await m.findOneByOrFail(E.AssessmentJob, { id: legacy.id })).resultRef,
      ).toEqual(legacy.resultRef);
    });

    it('keeps a submission assigned to a different printed version when approving a reused code', async () => {
      const { service, assessment, version, submission } = await fixture();
      const official = await service.createVersion(7, assessment.id, {
        examCode: version.examCode,
        document: {
          ...version.document,
          questions: version.document.questions.map((q: any) => ({
            ...q,
            text: 'Đề khác nội dung',
          })),
        },
      });
      await runner.manager.update(E.AssessmentExamVersion, official.id, {
        draftSource: 'official',
      });
      const approval = await service.approveVersion(
        7,
        assessment.id,
        official.id,
        {
          expectedVersionHash: official.gradingSpecHash,
          applyTo: 'unpublished',
        },
        'approve-different-version',
      );
      expect(approval.jobIds).toEqual([]);
      await expect(
        runner.manager.findOneByOrFail(E.AssessmentSubmission, {
          id: submission.id,
        }),
      ).resolves.toMatchObject({
        examVersionId: version.id,
        inputRevision: submission.inputRevision,
      });
    });

    async function reviewFixture() {
      const f = await fixture();
      const result = {
        questionKey: 'I.1',
        earnedUnits: 725,
        maxUnits: 1000,
        source: 'teacher',
        answerRevisionId: randomUUID(),
        sourceRegionIds: ['synthetic'],
      };
      const inputManifest = {
        inputRevision: 1,
        examVersionId: f.version.id,
        answerRevisionIds: { 'I.1': result.answerRevisionId },
      };
      const review = await runner.manager.save(
        E.AssessmentReviewRevision,
        runner.manager.create(E.AssessmentReviewRevision, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          submissionId: f.submission.id,
          revisionNumber: 1,
          examVersionId: f.version.id,
          inputManifest,
          effectiveResults: [result],
          flags: [],
          earnedUnits: 725,
          ungradedMaxUnits: 0,
          contentHash: hash({ inputManifest, result }),
          createdBy: 7,
        }),
      );
      f.submission.currentReviewRevisionId = review.id;
      f.submission.currentAnswerRevisionIds = inputManifest.answerRevisionIds;
      await runner.manager.save(E.AssessmentSubmission, f.submission);
      const item = {
        submissionId: f.submission.id,
        expectedInputRevision: 1,
        expectedReviewRevisionId: review.id,
        expectedReviewHash: review.contentHash,
        expectedContextRevision: 1,
        expectedPublicationRevision: null,
        identityAcknowledgement: { studentId: 7, expectedIdentityRevision: 1 },
      };
      return { ...f, review, item };
    }

    function approvalRequest(
      item: Awaited<ReturnType<typeof reviewFixture>>['item'],
    ) {
      return {
        expectedInputRevision: item.expectedInputRevision,
        expectedIdentityRevision:
          item.identityAcknowledgement.expectedIdentityRevision,
        expectedReviewRevisionId: item.expectedReviewRevisionId,
        expectedReviewHash: item.expectedReviewHash,
        expectedContextRevision: item.expectedContextRevision,
      };
    }
    it('blocks finalization until the teacher approves the current review', async () => {
      const f = await reviewFixture();
      const result = await f.service.finalize(
        7,
        f.assessment.id,
        { items: [f.item] },
        'no-teacher-approval',
      );
      expect(result.items[0]).toMatchObject({
        outcome: 'blocked',
        errorCode: 'ASSESSMENT_FINALIZATION_BLOCKED',
      });
      expect(await runner.manager.count(GradeEntry)).toBe(0);
    });
    it('publishes one grade and replays an idempotent finalize without duplicating audit', async () => {
      const f = await reviewFixture();
      const approval = approvalRequest(f.item);
      await f.service.approveReview(
        7,
        f.assessment.id,
        f.submission.id,
        approval,
      );
      await f.service.approveReview(
        7,
        f.assessment.id,
        f.submission.id,
        approval,
      );
      expect(
        await runner.manager.count(E.AssessmentReviewEvent, {
          where: { eventType: 'review_approved' },
        }),
      ).toBe(1);
      expect(
        await f.service.submissionDetail(7, f.assessment.id, f.submission.id),
      ).toMatchObject({ reviewApproved: true });
      const request = { items: [f.item] };
      const first = await f.service.finalize(
        7,
        f.assessment.id,
        request,
        'test-finalize',
      );
      expect(first.items[0]).toMatchObject({
        outcome: 'finalized',
        score: 7.3,
      });
      expect(
        await f.service.finalize(7, f.assessment.id, request, 'test-finalize'),
      ).toEqual(first);
      expect(await runner.manager.count(GradeEntry)).toBe(1);
      expect(await runner.manager.count(E.AssessmentPublication)).toBe(1);
      expect(
        await runner.manager.count(E.AssessmentReviewEvent, {
          where: { eventType: 'finalized' },
        }),
      ).toBe(1);
    });
    async function missingAnswerFixture(
      flags: any[] = [
        {
          code: 'answer_not_found',
          severity: 'blocking',
          questionKey: 'I.1',
          message: 'Chưa tìm thấy phần trả lời; kiểm tra các trang còn thiếu.',
          resolutionState: 'open',
        },
      ],
      sourceRegionIds: string[] = [],
    ) {
      const f = await fixture();
      const answerRevisionId = randomUUID();
      const result = {
        questionKey: 'I.1',
        earnedUnits: null,
        maxUnits: 1000,
        source: 'ai',
        answerRevisionId,
        sourceRegionIds,
      };
      const inputManifest = {
        inputRevision: 1,
        examVersionId: f.version.id,
        answerRevisionIds: { 'I.1': answerRevisionId },
      };
      const review = await runner.manager.save(
        E.AssessmentReviewRevision,
        runner.manager.create(E.AssessmentReviewRevision, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          submissionId: f.submission.id,
          revisionNumber: 1,
          examVersionId: f.version.id,
          inputManifest,
          effectiveResults: [result],
          flags,
          earnedUnits: null,
          ungradedMaxUnits: 1000,
          contentHash: hash({ inputManifest, result, flags }),
          createdBy: 7,
        }),
      );
      f.submission.currentReviewRevisionId = review.id;
      f.submission.currentAnswerRevisionIds = inputManifest.answerRevisionIds;
      await runner.manager.save(E.AssessmentSubmission, f.submission);
      return { ...f, review };
    }
    it('lets the teacher confirm an answer_not_found score without a source region (BUG-QT-09)', async () => {
      const f = await missingAnswerFixture();
      const reason =
        'Giáo viên đã kiểm tra bài gốc: học sinh chọn đúng câu I.1.';
      const revision = await f.service.review(
        7,
        f.assessment.id,
        f.submission.id,
        {
          expectedReviewRevisionId: f.review.id,
          overrides: [{ questionKey: 'I.1', earnedUnits: 1000, reason }],
          flagResolutions: [
            {
              code: 'answer_not_found',
              questionKey: 'I.1',
              action: 'confirm_score',
              reason,
            },
          ],
        },
      );
      expect(revision).toMatchObject({
        earnedUnits: 1000,
        ungradedMaxUnits: 0,
      });
      expect(revision.effectiveResults[0]).toMatchObject({
        questionKey: 'I.1',
        earnedUnits: 1000,
        source: 'teacher',
        reason,
      });
      expect(revision.flags[0]).toMatchObject({
        code: 'answer_not_found',
        resolutionState: 'resolved',
      });
      expect(revision.flags[0].resolutionEventId).toBeTruthy();
      const audit = await runner.manager.find(E.AssessmentReviewEvent, {
        where: {
          submissionId: f.submission.id,
          eventType: 'score_overridden',
        },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0].reason).toBe(reason);
      await f.service.approveReview(7, f.assessment.id, f.submission.id, {
        expectedInputRevision: 1,
        expectedIdentityRevision: 1,
        expectedReviewRevisionId: revision.id,
        expectedReviewHash: revision.contentHash,
        expectedContextRevision: 1,
      });
      const finalized = await f.service.finalize(
        7,
        f.assessment.id,
        {
          items: [
            {
              submissionId: f.submission.id,
              expectedInputRevision: 1,
              expectedReviewRevisionId: revision.id,
              expectedReviewHash: revision.contentHash,
              expectedContextRevision: 1,
              expectedPublicationRevision: null,
              identityAcknowledgement: {
                studentId: 7,
                expectedIdentityRevision: 1,
              },
            },
          ],
        },
        'confirm-answer-not-found',
      );
      expect(finalized.items[0]).toMatchObject({
        outcome: 'finalized',
        score: 10,
      });
    });
    it('still blocks a score override without evidence when no missing-answer flag explains it', async () => {
      const f = await missingAnswerFixture([]);
      await expect(
        f.service.review(7, f.assessment.id, f.submission.id, {
          expectedReviewRevisionId: f.review.id,
          overrides: [
            { questionKey: 'I.1', earnedUnits: 1000, reason: 'Chấm lại.' },
          ],
        }),
      ).rejects.toMatchObject({
        response: { error: 'ASSESSMENT_FINALIZATION_BLOCKED' },
      });
    });
    it('requires a teacher override before resolving an answer_not_found flag', async () => {
      const f = await missingAnswerFixture();
      await expect(
        f.service.review(7, f.assessment.id, f.submission.id, {
          expectedReviewRevisionId: f.review.id,
          flagResolutions: [
            {
              code: 'answer_not_found',
              questionKey: 'I.1',
              action: 'confirm_score',
              reason: 'Đã kiểm tra bài gốc.',
            },
          ],
        }),
      ).rejects.toMatchObject({
        response: { error: 'ASSESSMENT_INVALID_INPUT' },
      });
    });
    async function approveAndFinalize(
      f: Awaited<ReturnType<typeof missingAnswerFixture>>,
      revision: E.AssessmentReviewRevision,
    ) {
      await f.service.approveReview(7, f.assessment.id, f.submission.id, {
        expectedInputRevision: 1,
        expectedIdentityRevision: 1,
        expectedReviewRevisionId: revision.id,
        expectedReviewHash: revision.contentHash,
        expectedContextRevision: 1,
      });
      return f.service.finalize(
        7,
        f.assessment.id,
        {
          items: [
            {
              submissionId: f.submission.id,
              expectedInputRevision: 1,
              expectedReviewRevisionId: revision.id,
              expectedReviewHash: revision.contentHash,
              expectedContextRevision: 1,
              expectedPublicationRevision: null,
              identityAcknowledgement: {
                studentId: 7,
                expectedIdentityRevision: 1,
              },
            },
          ],
        },
        'confirm-flag-finalize',
      );
    }
    it('lets the teacher confirm an answer_unreadable score and finalize (BUG-QT-12)', async () => {
      const f = await missingAnswerFixture(
        [
          {
            code: 'answer_unreadable',
            severity: 'blocking',
            questionKey: 'I.1',
            message: 'Chưa đọc rõ phần trả lời; cần đối chiếu ảnh.',
            resolutionState: 'open',
          },
        ],
        ['region-1'],
      );
      const reason = 'Giáo viên đối chiếu ảnh: học sinh chọn đúng câu I.1.';
      const revision = await f.service.review(
        7,
        f.assessment.id,
        f.submission.id,
        {
          expectedReviewRevisionId: f.review.id,
          overrides: [{ questionKey: 'I.1', earnedUnits: 1000, reason }],
          flagResolutions: [
            {
              code: 'answer_unreadable',
              questionKey: 'I.1',
              action: 'confirm_score',
              reason,
            },
          ],
        },
      );
      expect(revision).toMatchObject({
        earnedUnits: 1000,
        ungradedMaxUnits: 0,
      });
      expect(revision.flags[0]).toMatchObject({
        code: 'answer_unreadable',
        resolutionState: 'resolved',
      });
      const finalized = await approveAndFinalize(f, revision);
      expect(finalized.items[0]).toMatchObject({
        outcome: 'finalized',
        score: 10,
      });
    });
    it('accepts an evidence-free confirm_score for an answer_unreadable flag (BUG-QT-12)', async () => {
      const f = await missingAnswerFixture(
        [
          {
            code: 'answer_unreadable',
            severity: 'blocking',
            questionKey: 'I.1',
            message: 'Chưa đọc rõ phần trả lời; cần đối chiếu ảnh.',
            resolutionState: 'open',
          },
        ],
        [],
      );
      const reason = 'Giáo viên đối chiếu ảnh và cho điểm.';
      const revision = await f.service.review(
        7,
        f.assessment.id,
        f.submission.id,
        {
          expectedReviewRevisionId: f.review.id,
          overrides: [{ questionKey: 'I.1', earnedUnits: 500, reason }],
          flagResolutions: [
            {
              code: 'answer_unreadable',
              questionKey: 'I.1',
              action: 'confirm_score',
              reason,
            },
          ],
        },
      );
      expect(revision).toMatchObject({
        earnedUnits: 500,
        ungradedMaxUnits: 0,
      });
      expect(revision.flags[0]).toMatchObject({
        resolutionState: 'resolved',
      });
    });
    it('lets the teacher confirm a choice_ambiguous score with its evidence region (BUG-QT-12)', async () => {
      const f = await missingAnswerFixture(
        [
          {
            code: 'choice_ambiguous',
            severity: 'blocking',
            questionKey: 'I.1',
            message: 'Chưa xác định được lựa chọn cuối cùng.',
            resolutionState: 'open',
          },
        ],
        ['region-1'],
      );
      const reason = 'Giáo viên đối chiếu ảnh: học sinh chỉ chọn một đáp án.';
      const revision = await f.service.review(
        7,
        f.assessment.id,
        f.submission.id,
        {
          expectedReviewRevisionId: f.review.id,
          overrides: [{ questionKey: 'I.1', earnedUnits: 1000, reason }],
          flagResolutions: [
            {
              code: 'choice_ambiguous',
              questionKey: 'I.1',
              action: 'confirm_score',
              reason,
            },
          ],
        },
      );
      expect(revision).toMatchObject({
        earnedUnits: 1000,
        ungradedMaxUnits: 0,
      });
      expect(revision.flags[0]).toMatchObject({
        code: 'choice_ambiguous',
        resolutionState: 'resolved',
      });
      const finalized = await approveAndFinalize(f, revision);
      expect(finalized.items[0]).toMatchObject({
        outcome: 'finalized',
        score: 10,
      });
    });
    it('still requires evidence for a choice_ambiguous override without a region', async () => {
      const f = await missingAnswerFixture(
        [
          {
            code: 'choice_ambiguous',
            severity: 'blocking',
            questionKey: 'I.1',
            message: 'Chưa xác định được lựa chọn cuối cùng.',
            resolutionState: 'open',
          },
        ],
        [],
      );
      await expect(
        f.service.review(7, f.assessment.id, f.submission.id, {
          expectedReviewRevisionId: f.review.id,
          overrides: [
            { questionKey: 'I.1', earnedUnits: 1000, reason: 'Chấm lại.' },
          ],
        }),
      ).rejects.toMatchObject({
        response: { error: 'ASSESSMENT_FINALIZATION_BLOCKED' },
      });
    });
    it('purges finalized submission artifacts after the retention window and keeps grades/audit', async () => {
      const f = await reviewFixture();
      const m = runner.manager;
      await f.service.approveReview(
        7,
        f.assessment.id,
        f.submission.id,
        approvalRequest(f.item),
      );
      const finalized = await f.service.finalize(
        7,
        f.assessment.id,
        { items: [f.item] },
        'retention-finalize',
      );
      expect(finalized.items[0]).toMatchObject({ outcome: 'finalized' });
      const base = `assessment/${f.schoolId}/${f.assessment.id}`;
      const asset = await m.save(
        E.AssessmentAsset,
        m.create(E.AssessmentAsset, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          submissionId: f.submission.id,
          purpose: 'student_work',
          originalName: 'p1.jpg',
          declaredMime: 'image/jpeg',
          verifiedMime: 'image/jpeg',
          byteSize: 10,
          sha256: 'b'.repeat(64),
          stagingKey: `${base}/staging/${randomUUID()}`,
          sealedKey: `${base}/sealed/${randomUUID()}`,
          state: 'sealed',
          uploadExpiresAt: new Date(),
        }),
      );
      const page = await m.save(
        E.AssessmentPage,
        m.create(E.AssessmentPage, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          submissionId: f.submission.id,
          assetId: asset.id,
          sourcePageNumber: 1,
          analysisRevision: 1,
          widthPx: 100,
          heightPx: 100,
          analysisObjectKey: `${base}/analysis/${randomUUID()}.jpg`,
          pageRole: 'student_work',
          primaryPolygon: {},
          transformToOriginal: {},
          quality: {},
        }),
      );
      const job = await m.save(
        E.AssessmentJob,
        m.create(E.AssessmentJob, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          submissionId: f.submission.id,
          stage: 'extract',
          scopeKey: 'retention',
          inputHash: 'retention',
          data: { inputRevision: 1 },
          state: 'succeeded',
          nextAttemptAt: new Date(),
          resultRef: {},
          routingPolicyHash: 'routing',
          producerAgent: 'test',
        }),
      );
      const call = await m.save(
        E.AssessmentProviderCall,
        m.create(E.AssessmentProviderCall, {
          schoolId: f.schoolId,
          jobId: job.id,
          attemptNumber: 1,
          profileHash: 'profile',
          provider: 'deepseek',
          modelRequested: 'model',
          purpose: 'image_reader',
          requestHash: 'request',
          responseObjectKey: `${base}/provider/${randomUUID()}.json`,
          state: 'succeeded',
          inputUsage: {},
          outputUsage: {},
          reservedCostMicros: 0,
        }),
      );
      const exportRow = await m.save(
        E.AssessmentExport,
        m.create(E.AssessmentExport, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          format: 'pdf',
          snapshotManifest: {},
          state: 'completed',
          outputObjectKey: `${base}/exports/${randomUUID()}.pdf`,
          createdBy: 7,
          expiresAt: new Date(Date.now() - 86400000),
        }),
      );
      const publication = await m.findOneByOrFail(E.AssessmentPublication, {
        submissionId: f.submission.id,
      });
      await m.update(
        E.AssessmentPublication,
        { id: publication.id },
        { finalizedAt: new Date(Date.now() - 31 * 86400000) },
      );
      const deleted: string[] = [];
      const retention = new AssessmentRetentionService(scoped, {
        delete: async (key: string) => {
          deleted.push(key);
        },
      });
      const result = await retention.sweep(new Date());
      expect(result).toMatchObject({
        disabled: false,
        submissionsPurged: 1,
        exportsPurged: 1,
        errors: 0,
      });
      expect(new Set(deleted)).toEqual(
        new Set([
          asset.stagingKey,
          asset.sealedKey,
          page.analysisObjectKey,
          `${base}/analysis-source/${page.id}.jpg`,
          call.responseObjectKey,
          exportRow.outputObjectKey,
        ]),
      );
      const after = await m.findOneByOrFail(E.AssessmentSubmission, {
        id: f.submission.id,
      });
      expect(after.artifactsPurgedAt).not.toBeNull();
      expect(await m.count(GradeEntry)).toBe(1);
      expect(await m.count(E.AssessmentPublication)).toBe(1);
      const again = await retention.sweep(new Date());
      expect(again).toMatchObject({ submissionsPurged: 0, exportsPurged: 0 });
      expect(deleted.length).toBe(6);
    });
    it('reports tokens and money per assessment and per school day, keeping unknown cost apart', async () => {
      const f = await fixture();
      const m = runner.manager;
      const job = await m.save(
        E.AssessmentJob,
        m.create(E.AssessmentJob, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          submissionId: f.submission.id,
          stage: 'extract',
          scopeKey: 'cost',
          inputHash: 'cost',
          data: { inputRevision: 1 },
          state: 'succeeded',
          nextAttemptAt: new Date(),
          resultRef: {},
          routingPolicyHash: 'h',
          routingVersion: '1',
          executionTarget: 'vps_colocated',
          producerAgent: 'assessment-api',
        }),
      );
      const call = (
        attemptNumber: number,
        over: Partial<E.AssessmentProviderCall>,
      ) =>
        m.save(
          E.AssessmentProviderCall,
          m.create(E.AssessmentProviderCall, {
            schoolId: f.schoolId,
            jobId: job.id,
            attemptNumber,
            profileHash: 'p',
            provider: 'google',
            modelRequested: 'gemini',
            purpose: 'image_reader',
            requestHash: `r${attemptNumber}`,
            state: 'succeeded',
            inputUsage: { tokens: 1000 },
            outputUsage: { tokens: 100 },
            reservedCostMicros: 4000,
            actualCostMicros: 1100,
            ...over,
          }),
        );
      await call(1, {
        state: 'unknown',
        actualCostMicros: null,
        inputUsage: {},
        outputUsage: {},
      });
      await call(2, {});
      const report = await f.service.costReport(7, f.assessment.id);
      expect(report).toMatchObject({
        calls: 2,
        inputTokens: 1000,
        outputTokens: 100,
        knownCostMicros: 1100,
        unknownCostCalls: 1,
        unknownReservedMicros: 4000,
        upperBoundCostMicros: 5100,
        finalizedSubmissions: 0,
        knownCostPerFinalizedMicros: null,
        retries: { calls: 1, knownCostMicros: 1100 },
        byStage: [{ stage: 'extract', calls: 2 }],
      });
      const [today] = (
        await runner.query(
          "SELECT to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,'YYYY-MM-DD') AS d",
        )
      ).map((r: any) => r.d);
      const school = await f.service.schoolCostSummary(7, today, today);
      expect(school).toMatchObject({
        knownCostMicros: 1100,
        byDay: [{ day: today, calls: 2, knownCostMicros: 1100 }],
        byAssessment: [
          { assessmentId: f.assessment.id, title: 'Exam', calls: 2 },
        ],
      });
      await expect(
        f.service.schoolCostSummary(7, '2026-01-01', '2026-12-31'),
      ).rejects.toMatchObject({
        response: { error: 'ASSESSMENT_INVALID_INPUT' },
      });
      await expect(
        f.service.schoolCostSummary(7, '2026-02-01', '2026-02-31'),
      ).rejects.toMatchObject({
        response: { error: 'ASSESSMENT_INVALID_INPUT' },
      });
    });
    describe('pilot gate per class × subject', () => {
      const gate = (f: {
        assessment: E.Assessment;
        service: AssessmentService;
      }) =>
        ({
          classId: f.assessment.classId,
          subjectId: f.assessment.subjectId,
        }) as const;
      async function pause(f: Awaited<ReturnType<typeof fixture>>) {
        const current = await runner.manager.findOneByOrFail(
          E.AssessmentPilotScope,
          { schoolId: f.schoolId, ...gate(f) },
        );
        return f.service.setPilotScope(9, {
          ...gate(f),
          state: 'paused',
          reason: 'ghép sai mã đề',
          expectedRevision: current.revision,
        });
      }

      it('a paused scope stops intake, processing and finalization but keeps review open', async () => {
        const f = await reviewFixture();
        await pause(f);
        await expect(
          f.service.process(7, f.assessment.id, {}, 'paused-process'),
        ).rejects.toMatchObject({
          response: { error: 'ASSESSMENT_PILOT_PAUSED' },
        });
        await expect(
          f.service.upload(7, f.assessment.id, {
            purpose: 'student_work',
            submissionId: f.submission.id,
            originalName: 'p1.jpg',
            mimeType: 'image/jpeg',
            byteSize: 10,
          } as any),
        ).rejects.toMatchObject({
          response: { error: 'ASSESSMENT_PILOT_PAUSED' },
        });
        const result = await f.service.finalize(
          7,
          f.assessment.id,
          { items: [f.item] },
          'paused-finalize',
        );
        expect(result.items[0]).toMatchObject({
          errorCode: 'ASSESSMENT_PILOT_PAUSED',
        });
        expect(await runner.manager.count(GradeEntry)).toBe(0);
        expect(await f.service.detail(7, f.assessment.id)).toMatchObject({
          pilotState: 'paused',
          capabilities: {
            canCreate: false,
            canProcess: false,
            canReview: true,
            canFinalize: false,
          },
        });
        await expect(
          f.service.approveReview(
            7,
            f.assessment.id,
            f.submission.id,
            approvalRequest(f.item),
          ),
        ).resolves.toBeDefined();
      });

      it('a class × subject with no pilot row is closed: nothing can be created', async () => {
        const f = await fixture();
        await runner.manager.delete(E.AssessmentPilotScope, {
          schoolId: f.schoolId,
        });
        const service = new AssessmentService(
          scoped,
          {
            assertAccess: async () => ({
              cls: { id: f.assessment.classId },
              schoolId: f.schoolId,
            }),
          } as any,
          { resolveSchoolIdForUser: async () => f.schoolId } as any,
        );
        await expect(
          service.create(
            7,
            {
              ...gate(f),
              academicYearId: f.assessment.academicYearId,
              title: 'Kiểm tra',
              examDate: '2026-11-04',
              term: 1,
              testType: '45min',
              coefficient: 2,
              maxScoreUnits: 1000,
            } as any,
            'closed-create',
          ),
        ).rejects.toMatchObject({
          response: { error: 'ASSESSMENT_PILOT_CLOSED' },
        });
        expect(await f.service.detail(7, f.assessment.id)).toMatchObject({
          pilotState: 'closed',
          capabilities: { canReview: false, canProcess: false },
        });
      });

      it('a published grade stays readable while paused and with the global flag off', async () => {
        const f = await reviewFixture();
        await f.service.approveReview(
          7,
          f.assessment.id,
          f.submission.id,
          approvalRequest(f.item),
        );
        const done = await f.service.finalize(
          7,
          f.assessment.id,
          { items: [f.item] },
          'publish-before-pause',
        );
        expect(done.items[0]).toMatchObject({ outcome: 'finalized' });
        const pub = await runner.manager.findOneByOrFail(
          E.AssessmentPublication,
          { submissionId: f.submission.id },
        );
        await pause(f);
        process.env.ASSESSMENT_ENABLED = 'false';
        try {
          await expect(f.service.published(7, pub.id)).resolves.toMatchObject({
            publicationId: pub.id,
            score: 7.3,
          });
        } finally {
          process.env.ASSESSMENT_ENABLED = 'true';
        }
      });

      it('revisions and audits each change, and reopening re-queues only jobs the gate parked', async () => {
        const f = await fixture();
        const job = (lastErrorCode: string, scopeKey: string) =>
          runner.manager.save(
            E.AssessmentJob,
            runner.manager.create(E.AssessmentJob, {
              schoolId: f.schoolId,
              assessmentId: f.assessment.id,
              submissionId: f.submission.id,
              stage: 'grade',
              scopeKey,
              inputHash: scopeKey,
              data: { inputRevision: f.submission.inputRevision },
              state: 'paused',
              attemptCount: 1,
              lastErrorCode,
              nextAttemptAt: new Date(),
              resultRef: {},
              routingPolicyHash: 'h',
              routingVersion: '1',
              executionTarget: 'vps_colocated',
              producerAgent: 'assessment-api',
            }),
          );
        const parked = await job('pilot_paused', 'a');
        const budget = await job('daily_budget_exceeded', 'b');
        const waiting = await runner.manager.save(
          E.AssessmentJob,
          runner.manager.create(E.AssessmentJob, {
            schoolId: f.schoolId,
            assessmentId: f.assessment.id,
            submissionId: f.submission.id,
            stage: 'extract',
            scopeKey: 'c',
            inputHash: 'c',
            data: { inputRevision: f.submission.inputRevision },
            state: 'pending',
            attemptCount: 0,
            nextAttemptAt: new Date(),
            resultRef: {},
            routingPolicyHash: 'h',
            routingVersion: '1',
            executionTarget: 'vps_colocated',
            producerAgent: 'assessment-api',
          }),
        );
        await runner.manager.update(E.AssessmentSubmission, f.submission.id, {
          processingState: 'queued',
        });
        const paused = await pause(f);
        expect(paused).toMatchObject({
          state: 'paused',
          revision: 2,
          parkedJobs: 1,
        });
        await expect(
          runner.manager.findOneByOrFail(E.AssessmentJob, { id: waiting.id }),
        ).resolves.toMatchObject({
          state: 'paused',
          lastErrorCode: 'pilot_paused',
        });
        await expect(
          runner.manager.findOneByOrFail(E.AssessmentSubmission, {
            id: f.submission.id,
          }),
        ).resolves.toMatchObject({ processingState: 'paused' });
        await expect(
          f.service.setPilotScope(9, {
            ...gate(f),
            state: 'active',
            reason: 'mở lại',
            expectedRevision: 1,
          }),
        ).rejects.toMatchObject({
          response: { error: 'ASSESSMENT_STALE_REVISION' },
        });
        await expect(
          f.service.setPilotScope(9, {
            ...gate(f),
            state: 'active',
            reason: 'mở lại',
          }),
        ).rejects.toMatchObject({
          response: { error: 'ASSESSMENT_STALE_REVISION' },
        });
        const reopened = await f.service.setPilotScope(9, {
          ...gate(f),
          state: 'active',
          reason: 'đã sửa mã đề',
          expectedRevision: 2,
        });
        expect(reopened).toMatchObject({
          state: 'active',
          revision: 3,
          requeuedJobs: 2,
        });
        await expect(
          runner.manager.findOneByOrFail(E.AssessmentJob, { id: waiting.id }),
        ).resolves.toMatchObject({
          state: 'pending',
          attemptCount: 0,
          lastErrorCode: null,
        });
        await expect(
          runner.manager.findOneByOrFail(E.AssessmentJob, { id: parked.id }),
        ).resolves.toMatchObject({
          state: 'pending',
          attemptCount: 0,
          lastErrorCode: null,
        });
        await expect(
          runner.manager.findOneByOrFail(E.AssessmentJob, { id: budget.id }),
        ).resolves.toMatchObject({ state: 'paused' });
        await expect(
          runner.manager.findOneByOrFail(E.AssessmentSubmission, {
            id: f.submission.id,
          }),
        ).resolves.toMatchObject({ processingState: 'queued' });
        const events = await runner.manager.find(E.AssessmentPilotScopeEvent, {
          where: { schoolId: f.schoolId },
          order: { scopeRevision: 'ASC' },
        });
        expect(
          events.map((e) => [
            e.fromState,
            e.toState,
            e.scopeRevision,
            e.actorId,
          ]),
        ).toEqual([
          ['active', 'paused', 2, 9],
          ['paused', 'active', 3, 9],
        ]);
      });
    });
    it('invalidates a prior approval after the assessment context changes', async () => {
      const f = await reviewFixture();
      await f.service.approveReview(
        7,
        f.assessment.id,
        f.submission.id,
        approvalRequest(f.item),
      );
      await runner.manager.update(E.Assessment, f.assessment.id, {
        contextRevision: 2,
      });
      expect(
        await f.service.submissionDetail(7, f.assessment.id, f.submission.id),
      ).toMatchObject({ reviewApproved: false });
      const result = await f.service.finalize(
        7,
        f.assessment.id,
        {
          items: [{ ...f.item, expectedContextRevision: 2 }],
        },
        'stale-approval',
      );
      expect(result.items[0]).toMatchObject({ outcome: 'blocked' });
      expect(await runner.manager.count(GradeEntry)).toBe(0);
    });
    it('blocks approval and finalization during a queued regrade', async () => {
      const f = await reviewFixture();
      const approval = approvalRequest(f.item);
      await f.service.approveReview(
        7,
        f.assessment.id,
        f.submission.id,
        approval,
      );
      await runner.manager.update(E.AssessmentSubmission, f.submission.id, {
        processingState: 'queued',
      });
      await expect(
        f.service.approveReview(7, f.assessment.id, f.submission.id, approval),
      ).rejects.toMatchObject({ status: 409 });
      const result = await f.service.finalize(
        7,
        f.assessment.id,
        {
          items: [f.item],
        },
        'pending-regrade',
      );
      expect(result.items[0]).toMatchObject({ outcome: 'blocked' });
      expect(await runner.manager.count(GradeEntry)).toBe(0);
    });
    it('creates a manual review from sealed evidence without an extraction run', async () => {
      const f = await fixture();
      const asset = await runner.manager.save(
        E.AssessmentAsset,
        runner.manager.create(E.AssessmentAsset, {
          schoolId: f.schoolId,
          assessmentId: f.assessment.id,
          submissionId: f.submission.id,
          purpose: 'student_work',
          originalName: 'synthetic.jpg',
          declaredMime: 'image/jpeg',
          verifiedMime: 'image/jpeg',
          byteSize: 100,
          state: 'sealed',
          sealedKey: 'sealed',
          uploadExpiresAt: new Date(),
        }),
      );
      const manual = {
        expectedInputRevision: f.submission.inputRevision,
        expectedIdentityRevision: f.submission.identityRevision,
        examVersionId: f.version.id,
        expectedVersionHash: f.version.gradingSpecHash,
        reason: 'Đối chiếu ảnh gốc',
        scores: [{ questionKey: 'I.1', earnedUnits: 500 }],
      };
      await runner.manager.update(E.AssessmentSubmission, f.submission.id, {
        processingState: 'queued',
      });
      const review = await f.service.manualReview(
        7,
        f.assessment.id,
        f.submission.id,
        manual,
      );
      expect(review.effectiveResults).toEqual([
        expect.objectContaining({
          questionKey: 'I.1',
          earnedUnits: 500,
          source: 'teacher',
          sourceAssetIds: [asset.id],
        }),
      ]);
      expect(review.inputManifest.inputRevision).toBe(
        f.submission.inputRevision + 1,
      );
      expect(await runner.manager.count(E.AssessmentJob)).toBe(0);
      expect(
        await f.service.submissionDetail(7, f.assessment.id, f.submission.id),
      ).toMatchObject({
        uploadReady: true,
        reviewApproved: false,
        currentReviewRevisionId: review.id,
      });
    });
    it('rolls grade and publication back if the audit insert fails', async () => {
      const f = await reviewFixture();
      await f.service.approveReview(
        7,
        f.assessment.id,
        f.submission.id,
        approvalRequest(f.item),
      );
      jest
        .spyOn(f.service as any, 'event')
        .mockRejectedValue(new Error('injected audit failure'));
      await expect(
        f.service.finalize(
          7,
          f.assessment.id,
          { items: [f.item] },
          'fail-audit',
        ),
      ).rejects.toThrow('injected audit failure');
      expect(await runner.manager.count(GradeEntry)).toBe(0);
      expect(await runner.manager.count(E.AssessmentPublication)).toBe(0);
    });
    it('requeues submissions already attached to a newly approved draft of the same version', async () => {
      const f = await fixture();
      const draft = await runner.manager.save(
        E.AssessmentExamVersion,
        runner.manager.create(E.AssessmentExamVersion, {
          ...f.version,
          id: randomUUID(),
          versionNumber: 2,
          state: 'draft',
          approvedBy: null,
          approvedAt: null,
        }),
      );
      await runner.manager.update(E.AssessmentSubmission, f.submission.id, {
        examVersionId: draft.id,
      });
      const cfg = JSON.parse(
        readFileSync(
          'docs/assessment/contracts/agent-routing.example.json',
          'utf8',
        ),
      );
      jest.spyOn(routing, 'loadRouting').mockReturnValue(cfg);
      const result = await f.service.approveVersion(
        7,
        f.assessment.id,
        draft.id,
        { expectedVersionHash: draft.gradingSpecHash, applyTo: 'unpublished' },
        'approve-draft',
      );
      expect(result.jobIds).toHaveLength(1);
      expect(
        (
          await runner.manager.findOneByOrFail(E.AssessmentSubmission, {
            id: f.submission.id,
          })
        ).inputRevision,
      ).toBe(2);
    });
    it('invalidates the review immediately when another page upload starts', async () => {
      const f = await reviewFixture();
      const service = new AssessmentService(
        scoped,
        { assertAccess: async () => undefined } as any,
        { resolveSchoolIdForUser: async () => f.schoolId } as any,
        {
          createUpload: async () => ({
            url: 'https://storage.example/upload',
            fields: {},
            expiresAt: new Date().toISOString(),
          }),
          access: async () => ({
            url: 'https://storage.example/read',
            expiresAt: new Date().toISOString(),
          }),
        },
      );
      await service.upload(7, f.assessment.id, {
        submissionId: f.submission.id,
        purpose: 'student_work',
        name: 'new.jpg',
        mime: 'image/jpeg',
        byteSize: 100,
      });
      const current = await runner.manager.findOneByOrFail(
        E.AssessmentSubmission,
        { id: f.submission.id },
      );
      expect(current.inputRevision).toBe(2);
      expect(current.currentReviewRevisionId).toBeNull();
    });
    it('reserves every file in a class upload group and refreshes a retry without duplicating the asset', async () => {
      const f = await fixture();
      const service = new AssessmentService(
        scoped,
        { assertAccess: async () => undefined } as any,
        { resolveSchoolIdForUser: async () => f.schoolId } as any,
        {
          createUpload: async () => ({
            url: 'https://storage.example/upload',
            fields: {},
            expiresAt: new Date(Date.now() + 900000).toISOString(),
          }),
          access: async () => ({
            url: 'https://storage.example/read',
            expiresAt: '',
          }),
        },
      );
      const file = {
        clientFileId: randomUUID(),
        name: 'a.jpg',
        mime: 'image/jpeg',
        byteSize: 100,
      };
      const second = { ...file, clientFileId: randomUUID(), name: 'b.jpg' };
      const group = {
        clientGroupId: randomUUID(),
        studentId: 7,
        files: [file, second],
      };
      await runner.manager.update(E.AssessmentSubmission, f.submission.id, {
        studentId: null,
      });
      const submission = await service.createSubmission(
        7,
        f.assessment.id,
        group,
      );
      const replay = await service.createSubmission(7, f.assessment.id, group);
      expect(replay.id).toBe(submission.id);
      const pending = await runner.manager.findBy(E.AssessmentAsset, {
        submissionId: submission.id,
      });
      expect(pending.map((asset) => asset.id)).toEqual(
        expect.arrayContaining([file.clientFileId, second.clientFileId]),
      );
      expect(pending).toHaveLength(2);

      const input = {
        ...file,
        submissionId: submission.id,
        purpose: 'student_work',
      };
      const firstUpload = await service.upload(7, f.assessment.id, input);
      const retry = await service.upload(7, f.assessment.id, input);
      expect(firstUpload.assetId).toBe(file.clientFileId);
      expect(retry).toMatchObject({
        assetId: firstUpload.assetId,
        state: 'uploading',
      });
      await expect(
        service.upload(7, f.assessment.id, { ...input, byteSize: 99 }),
      ).rejects.toThrow();
      await runner.manager.update(E.AssessmentAsset, file.clientFileId, {
        state: 'sealed',
      });
      await expect(
        service.upload(7, f.assessment.id, input),
      ).resolves.toMatchObject({
        assetId: file.clientFileId,
        state: 'sealed',
        upload: null,
      });
      const otherInput = {
        ...second,
        submissionId: submission.id,
        purpose: 'student_work',
      };
      await service.upload(7, f.assessment.id, otherInput);
      const complete = await service.complete(
        7,
        f.assessment.id,
        second.clientFileId,
        'first-transfer',
      );
      await runner.manager.update(E.AssessmentJob, complete.jobId, {
        state: 'failed',
        attemptCount: 3,
        lastErrorCode: 'document_mime_mismatch',
      });
      const failed = await service.submissionDetail(
        7,
        f.assessment.id,
        submission.id,
      );
      expect(failed.uploads).toContainEqual(
        expect.objectContaining({
          id: second.clientFileId,
          verificationFailed: true,
        }),
      );
      await expect(
        service.upload(7, f.assessment.id, otherInput),
      ).resolves.toMatchObject({
        assetId: second.clientFileId,
        state: 'uploading',
      });
      const retried = await service.complete(
        7,
        f.assessment.id,
        second.clientFileId,
        'second-transfer',
      );
      expect(retried.jobId).toBe(complete.jobId);
      await expect(
        runner.manager.findOneByOrFail(E.AssessmentJob, { id: complete.jobId }),
      ).resolves.toMatchObject({
        state: 'pending',
        attemptCount: 0,
      });
      await runner.manager.update(E.AssessmentAsset, second.clientFileId, {
        state: 'uploading',
      });
      const summary = await service.submissionDetail(
        7,
        f.assessment.id,
        submission.id,
      );
      expect(summary).toMatchObject({
        uploadReady: false,
        inputRevision: 1,
        uploads: expect.arrayContaining([
          expect.objectContaining({
            id: second.clientFileId,
            state: 'uploading',
          }),
        ]),
      });
      const ready = await service.upload(7, f.assessment.id, {
        submissionId: f.submission.id,
        purpose: 'student_work',
        name: 'ready.jpg',
        mime: 'image/jpeg',
        byteSize: 100,
      });
      await runner.manager.update(E.AssessmentAsset, ready.assetId, {
        state: 'sealed',
        sealedKey: 'assessment/test/ready.jpg',
      });
      const cfg = JSON.parse(
        readFileSync(
          'docs/assessment/contracts/agent-routing.example.json',
          'utf8',
        ),
      );
      jest.spyOn(routing, 'loadRouting').mockReturnValue(cfg);
      const result = await service.process(
        7,
        f.assessment.id,
        {
          readyOnly: true,
          submissionIds: [submission.id, f.submission.id],
          expectedInputRevisions: { [submission.id]: 1, [f.submission.id]: 2 },
        },
        'ready-class',
      );
      expect(result.jobIds).toHaveLength(1);
      expect(result.skipped).toEqual([submission.id]);
    });
  },
);
