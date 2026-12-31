/**
 * Finalization into the gradebook, withdrawal, exports and the published grade view.
 */
import { HttpException } from '@nestjs/common';
import { In, IsNull } from 'typeorm';
import * as E from '../entities/assessment.entities';
import {
  ParentLink,
  ParentLinkStatus,
  GradeEntry,
  GradeTestType,
} from '../../school/entities';
import {
  assessmentError,
  assertRevision,
  assertReviewPublishable,
  hash,
  normalizeScore,
  summarizeResults,
} from '../domain/assessment.policy';
import * as D from '../dto/assessment.dto';
import { AssessmentUseCase } from './assessment-usecase';

export class AssessmentFinalizationService extends AssessmentUseCase {
  async finalize(
    actor: number,
    id: string,
    d: D.FinalizationsDto,
    key?: string,
  ) {
    if (!key)
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'Idempotency-Key is required',
      );
    const items = [];
    for (const item of [...d.items].sort((a, b) =>
      a.submissionId.localeCompare(b.submissionId),
    )) {
      try {
        const result = await this.core.command(
          actor,
          id,
          `${key}:${item.submissionId}`,
          'finalize',
          item,
          async (m, a) => {
            this.core.mutable(a);
            await this.core.assertPilotActive(m, a);
            assertRevision(a.contextRevision, item.expectedContextRevision);
            const s = await this.core.submission(a, item.submissionId, m, true);
            assertRevision(s.inputRevision, item.expectedInputRevision);
            assertRevision(
              s.currentReviewRevisionId,
              item.expectedReviewRevisionId,
            );
            if (
              !s.studentId ||
              !['confirmed', 'proposed'].includes(s.identityState)
            )
              assessmentError(
                'ASSESSMENT_FINALIZATION_BLOCKED',
                'Confirm the submission identity',
                409,
              );
            assertRevision(s.studentId, item.identityAcknowledgement.studentId);
            assertRevision(
              s.identityRevision,
              item.identityAcknowledgement.expectedIdentityRevision,
            );
            await this.core.assertRoster(m, a, s.studentId);
            const review = await m.findOne(E.AssessmentReviewRevision, {
              where: {
                id: item.expectedReviewRevisionId,
                schoolId: a.schoolId,
                submissionId: s.id,
                assessmentId: id,
              },
            });
            if (!review) this.core.notFound();
            assertRevision(review.contentHash, item.expectedReviewHash);
            assertReviewPublishable(review, s, a.maxScoreUnits);
            if (
              hash(review.inputManifest.answerRevisionIds ?? {}) !==
              hash(s.currentAnswerRevisionIds)
            )
              assessmentError(
                'ASSESSMENT_STALE_REVISION',
                'Answer manifest changed',
                409,
              );
            const version = await m.findOne(E.AssessmentExamVersion, {
              where: {
                id: review.examVersionId,
                schoolId: a.schoolId,
                assessmentId: id,
              },
            });
            if (!version || !['approved', 'superseded'].includes(version.state))
              assessmentError(
                'ASSESSMENT_FINALIZATION_BLOCKED',
                'Answer key is not approved',
                409,
              );
            const summary = summarizeResults(
              review.effectiveResults,
              a.maxScoreUnits,
            );
            if (
              summary.earnedUnits !== review.earnedUnits ||
              summary.ungradedMaxUnits !== 0
            )
              assessmentError(
                'ASSESSMENT_FINALIZATION_BLOCKED',
                'Review totals are inconsistent',
                409,
              );
            const questionKeys = new Set(
              version.document.questions.map((q: any) => q.questionKey),
            );
            if (
              review.effectiveResults.length !== questionKeys.size ||
              new Set(review.effectiveResults.map((r: any) => r.questionKey))
                .size !== questionKeys.size ||
              review.effectiveResults.some(
                (r: any) =>
                  !questionKeys.has(r.questionKey) ||
                  version.document.questions.find(
                    (q: any) => q.questionKey === r.questionKey,
                  ).maxUnits !== r.maxUnits,
              )
            )
              assessmentError(
                'ASSESSMENT_FINALIZATION_BLOCKED',
                'Review does not match approved questions',
                409,
              );
            const identityPublication = await m.findOne(
              E.AssessmentPublication,
              {
                where: {
                  schoolId: a.schoolId,
                  assessmentId: id,
                  studentId: s.studentId,
                },
              },
            );
            if (
              identityPublication &&
              identityPublication.submissionId !== s.id
            )
              assessmentError(
                'ASSESSMENT_IDENTITY_CONFLICT',
                'Student already has a publication in this assessment',
                409,
              );
            let pub = await m.findOne(E.AssessmentPublication, {
              where: {
                schoolId: a.schoolId,
                submissionId: s.id,
                assessmentId: id,
              },
              lock: { mode: 'pessimistic_write' },
            });
            assertRevision(
              pub?.revision ?? null,
              item.expectedPublicationRevision ?? null,
            );
            const old = pub
              ? {
                  publicationId: pub.id,
                  revision: pub.revision,
                  reviewRevisionId: pub.reviewRevisionId,
                  state: pub.state,
                }
              : {};
            if (
              pub?.state === 'active' &&
              pub.reviewRevisionId === review.id &&
              pub.studentId === s.studentId
            ) {
              const grade = await m.findOne(GradeEntry, {
                where: {
                  schoolId: a.schoolId,
                  assessmentPublicationId: pub.id,
                },
              });
              if (!grade)
                assessmentError(
                  'ASSESSMENT_FINALIZATION_BLOCKED',
                  'Publication grade is missing',
                  409,
                );
              return {
                submissionId: s.id,
                outcome: 'already_finalized',
                publicationId: pub.id,
                gradeEntryId: grade.id,
                score: grade.score,
              };
            }
            this.core.assertReviewProcessingComplete(s);
            if (!(await this.core.hasReviewApproval(m, a, s, review)))
              assessmentError(
                'ASSESSMENT_FINALIZATION_BLOCKED',
                'Giáo viên cần duyệt kết quả hiện tại của bài trước khi ghi sổ điểm.',
                409,
              );
            const normalizedScoreTenths = normalizeScore(
              review.earnedUnits,
              a.maxScoreUnits,
            );
            const contextSnapshot = {
              schemaVersion: 1,
              examDate: a.examDate,
              term: a.term,
              testType: a.testType,
              coefficient: a.coefficient,
              classId: a.classId,
              subjectId: a.subjectId,
              yearId: a.academicYearId,
              contextRevision: a.contextRevision,
              gradingSpecHash: version.gradingSpecHash,
              inputHash: hash(review.inputManifest),
            };
            if (pub) {
              if (pub.studentId !== s.studentId)
                assessmentError(
                  'ASSESSMENT_IDENTITY_CONFLICT',
                  'Publication identity is immutable',
                  409,
                );
              pub.revision++;
              Object.assign(pub, {
                reviewRevisionId: review.id,
                contextSnapshot,
                normalizedScoreTenths,
                state: 'active',
                finalizedBy: actor,
                finalizedAt: new Date(),
                withdrawnBy: null,
                withdrawnAt: null,
                withdrawalReason: null,
              });
            } else
              pub = m.create(E.AssessmentPublication, {
                schoolId: a.schoolId,
                assessmentId: id,
                submissionId: s.id,
                studentId: s.studentId,
                reviewRevisionId: review.id,
                contextSnapshot,
                normalizedScoreTenths,
                state: 'active',
                revision: 1,
                finalizedBy: actor,
                finalizedAt: new Date(),
              });
            await m.save(E.AssessmentPublication, pub);
            let grade = await m.findOne(GradeEntry, {
              where: { schoolId: a.schoolId, assessmentPublicationId: pub.id },
              lock: { mode: 'pessimistic_write' },
            });
            if (!grade)
              grade = m.create(GradeEntry, {
                schoolId: a.schoolId,
                assessmentPublicationId: pub.id,
              });
            Object.assign(grade, {
              classId: a.classId,
              subjectId: a.subjectId,
              studentId: s.studentId,
              testType: a.testType as GradeTestType,
              coefficient: a.coefficient,
              score: normalizedScoreTenths / 10,
              date: a.examDate,
              term: a.term,
              quizSessionId: null,
              homeworkId: null,
            });
            await m.save(GradeEntry, grade);
            if (s.identityState === 'proposed') {
              s.identityState = 'confirmed';
              s.identityRevision++;
              await m.save(E.AssessmentSubmission, s);
              await this.core.event(
                m,
                a,
                actor,
                'identity_confirmed',
                s.id,
                {},
                {
                  studentId: s.studentId,
                  identityRevision: s.identityRevision,
                },
              );
            }
            await this.core.event(m, a, actor, 'finalized', s.id, old, {
              publicationId: pub.id,
              publicationRevision: pub.revision,
              reviewRevisionId: review.id,
              gradeEntryId: grade.id,
              normalizedScoreTenths,
            });
            return {
              submissionId: s.id,
              outcome: 'finalized',
              publicationId: pub.id,
              gradeEntryId: grade.id,
              score: normalizedScoreTenths / 10,
            };
          },
        );
        items.push(result);
      } catch (error) {
        if (!(error instanceof HttpException)) throw error;
        const response = error.getResponse() as any;
        items.push({
          submissionId: item.submissionId,
          outcome:
            error.getStatus() === 404
              ? 'not_found'
              : response.error === 'ASSESSMENT_STALE_REVISION'
                ? 'conflict'
                : 'blocked',
          errorCode: response.error,
          message: response.message,
        });
      }
    }
    return { items };
  }
  async withdraw(
    actor: number,
    id: string,
    pubId: string,
    d: D.WithdrawDto,
    key?: string,
  ) {
    return this.core.command(
      actor,
      id,
      key,
      `withdraw:${pubId}`,
      d,
      async (m, a) => {
        const found = await m.findOne(E.AssessmentPublication, {
          where: { id: pubId, schoolId: a.schoolId, assessmentId: id },
        });
        if (!found) this.core.notFound();
        await this.core.submission(a, found.submissionId, m, true);
        const pub = await m.findOneOrFail(E.AssessmentPublication, {
          where: { id: pubId, schoolId: a.schoolId, assessmentId: id },
          lock: { mode: 'pessimistic_write' },
        });
        assertRevision(pub.revision, d.expectedPublicationRevision);
        pub.state = 'withdrawn';
        pub.revision++;
        pub.withdrawnBy = actor;
        pub.withdrawnAt = new Date();
        pub.withdrawalReason = d.reason;
        await m.delete(GradeEntry, {
          schoolId: a.schoolId,
          assessmentPublicationId: pub.id,
        });
        await m.save(E.AssessmentPublication, pub);
        await this.core.event(
          m,
          a,
          actor,
          'withdrawn',
          pub.submissionId,
          { publicationId: pub.id, revision: d.expectedPublicationRevision },
          { publicationId: pub.id, revision: pub.revision },
          d.reason,
        );
        return pub;
      },
    );
  }
  async export(actor: number, id: string, d: D.ExportDto, key?: string) {
    return this.core.command(actor, id, key, 'exports', d, async (m, a) => {
      await this.core.assertPilotActive(m, a);
      const pubs = await m.find(E.AssessmentPublication, {
        where: {
          schoolId: a.schoolId,
          assessmentId: id,
          state: 'active',
          ...(d.submissionIds ? { submissionId: In(d.submissionIds) } : {}),
        },
        order: { id: 'ASC' },
      });
      if (
        !pubs.length ||
        (d.submissionIds && pubs.length !== new Set(d.submissionIds).size)
      )
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Choose published submissions',
        );
      const roster = await m.find(E.AssessmentRoster, {
        where: { schoolId: a.schoolId, assessmentId: id },
      });
      const studentNames = new Map(
        roster.map((r) => [r.studentId, r.displayNameSnapshot]),
      );
      const snapshotManifest = {
        schemaVersion: 1,
        requestedAt: new Date().toISOString(),
        title: a.title,
        publications: pubs.map((p) => ({
          publicationId: p.id,
          revision: p.revision,
          studentId: p.studentId,
          studentName: studentNames.get(p.studentId) || String(p.studentId),
          reviewRevisionId: p.reviewRevisionId,
          normalizedScoreTenths: p.normalizedScoreTenths,
          contextSnapshot: p.contextSnapshot,
        })),
      };
      const exp = await m.save(
        E.AssessmentExport,
        m.create(E.AssessmentExport, {
          schoolId: a.schoolId,
          assessmentId: id,
          format: d.format,
          snapshotManifest,
          state: 'queued',
          createdBy: actor,
          expiresAt: new Date(Date.now() + 86400000),
        }),
      );
      const job = await this.core.job(m, a, 'export', exp.id, {
        exportId: exp.id,
        snapshotManifest,
      });
      return { exportId: exp.id, jobId: job.id };
    });
  }
  async exportDetail(actor: number, id: string, expId: string) {
    const a = await this.core.getAssessment(actor, id);
    const exp = await this.db.manager.findOne(E.AssessmentExport, {
      where: { id: expId, schoolId: a.schoolId, assessmentId: id },
    });
    if (!exp) this.core.notFound();
    const { outputObjectKey, ...view } = exp;
    return view;
  }
  private async accessibleExport(actor: number, id: string, expId: string) {
    const a = await this.core.getAssessment(actor, id);
    const exp = await this.db.manager.findOne(E.AssessmentExport, {
      where: {
        id: expId,
        schoolId: a.schoolId,
        assessmentId: id,
        state: 'completed',
      },
    });
    if (
      !exp?.outputObjectKey ||
      exp.state !== 'completed' ||
      exp.expiresAt.getTime() <= Date.now() ||
      !['pdf', 'xlsx'].includes(exp.format)
    )
      this.core.notFound();
    this.core.assertArtifactKey(a, exp.outputObjectKey);
    const snapshot = exp.snapshotManifest?.publications;
    if (
      !Array.isArray(snapshot) ||
      !snapshot.length ||
      snapshot.some(
        (item: unknown) =>
          !item ||
          typeof (item as { publicationId?: unknown }).publicationId !==
            'string',
      )
    )
      this.core.notFound();
    const ids = [
      ...new Set(
        snapshot.map((item: { publicationId: string }) => item.publicationId),
      ),
    ];
    const publications = await this.db.manager.findBy(E.AssessmentPublication, {
      schoolId: a.schoolId,
      assessmentId: id,
      id: In(ids),
    });
    if (publications.length !== ids.length) this.core.notFound();
    const submissionIds = [
      ...new Set(publications.map((publication) => publication.submissionId)),
    ];
    const activeSubmissions = await this.db.manager.countBy(
      E.AssessmentSubmission,
      {
        schoolId: a.schoolId,
        assessmentId: id,
        id: In(submissionIds),
        deletedAt: IsNull(),
      },
    );
    if (activeSubmissions !== submissionIds.length) this.core.notFound();
    return { a, exp };
  }
  async exportAccess(actor: number, id: string, expId: string) {
    await this.accessibleExport(actor, id, expId);
    return {
      url: `/assessments/${id}/exports/${expId}/content`,
      requiresAuth: true,
    };
  }
  async exportContent(actor: number, id: string, expId: string) {
    const { a, exp } = await this.accessibleExport(actor, id, expId);
    const mime =
      exp.format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    return this.core.artifactBytes(
      a,
      exp.outputObjectKey!,
      mime,
      `assessment-${exp.id}.${exp.format}`,
      50 * 1024 * 1024,
    );
  }
  /** Readable by its student, approved parents and staff even while the global flag is off or the scope is paused. */
  async published(actor: number, pubId: string) {
    const pub = await this.db.manager.findOne(E.AssessmentPublication, {
      where: { id: pubId, state: 'active' },
    });
    if (!pub) this.core.notFound();
    let allowed = pub.studentId === actor;
    if (!allowed)
      allowed = !!(await this.db.manager.findOne(ParentLink, {
        where: {
          schoolId: pub.schoolId,
          parentId: actor,
          studentId: pub.studentId,
          status: ParentLinkStatus.APPROVED,
        },
      }));
    if (!allowed) {
      try {
        await this.core.getAssessment(actor, pub.assessmentId);
        allowed = true;
      } catch (e) {
        if (
          !(e instanceof HttpException) ||
          ![404, 503].includes(e.getStatus())
        )
          throw e;
      }
    }
    if (!allowed) this.core.notFound();
    const a = await this.db.manager.findOne(E.Assessment, {
      where: { id: pub.assessmentId, schoolId: pub.schoolId },
    });
    const review = await this.db.manager.findOne(E.AssessmentReviewRevision, {
      where: {
        id: pub.reviewRevisionId,
        schoolId: pub.schoolId,
        submissionId: pub.submissionId,
      },
    });
    if (!a || !review) this.core.notFound();
    const v = await this.db.manager.findOne(E.AssessmentExamVersion, {
      where: {
        id: review.examVersionId,
        schoolId: pub.schoolId,
        assessmentId: a.id,
      },
    });
    return {
      publicationId: pub.id,
      revision: pub.revision,
      title: a.title,
      studentId: pub.studentId,
      score: pub.normalizedScoreTenths / 10,
      finalizedAt: pub.finalizedAt,
      context: pub.contextSnapshot,
      questions: (v?.document.questions ?? []).map((q: any) => ({
        questionKey: q.questionKey,
        text: q.text,
        kind: q.kind,
        maxUnits: q.maxUnits,
        options: q.options,
        statements: q.statements,
        criteria: q.criteria?.map((c: any) => ({
          id: c.id,
          maxUnits: c.maxUnits,
          description: c.description,
          levels: c.levels,
        })),
      })),
      results: review.effectiveResults.map((r: any) => ({
        questionKey: r.questionKey,
        earnedUnits: r.earnedUnits,
        maxUnits: r.maxUnits,
        criteria: r.criteria?.map((c: any) => ({
          id: c.id,
          earnedUnits: c.earnedUnits,
          maxUnits: c.maxUnits,
        })),
      })),
      evidence: [],
    };
  }
}
