/**
 * Assessment context, pilot scopes, roster and lifecycle (create/list/detail/patch/archive).
 */
import { externalTextPolicy } from '../runtime/external-text';
import { HttpException } from '@nestjs/common';
import { IsNull } from 'typeorm';
import * as E from '../entities/assessment.entities';
import {
  School,
  SchoolClass,
  Subject,
  ClassMembership,
} from '../../school/entities';
import {
  assessmentError,
  assertRevision,
  hash,
} from '../domain/assessment.policy';
import * as D from '../dto/assessment.dto';
import { AssessmentUseCase } from './assessment-usecase';

export class AssessmentSetupService extends AssessmentUseCase {
  async context(actor: number) {
    if (!this.core.enabled())
      return {
        enabled: false,
        capabilities: this.core.pilotCapabilities('closed'),
        classes: [],
      };
    const schoolId = await this.schools.resolveSchoolIdForUser(actor);
    const classes = await this.db.manager.find(SchoolClass, {
      where: { schoolId, active: true },
    });
    const subjects = await this.db.manager.find(Subject, {
      where: { schoolId },
    });
    const scopes = await this.db.manager.find(E.AssessmentPilotScope, {
      where: { schoolId },
    });
    const stateOf = new Map(
      scopes.map((x) => [`${x.classId}:${x.subjectId}`, x.state]),
    );
    const visible = [];
    const seen = new Set<E.PilotState>();
    for (const cls of classes) {
      const allowed = [];
      for (const subject of subjects) {
        try {
          await this.access.assertAccess(actor, cls.id, subject.id);
          const pilotState = stateOf.get(`${cls.id}:${subject.id}`) ?? 'closed';
          seen.add(pilotState);
          allowed.push({
            id: subject.id,
            name: subject.name,
            pilotState,
            capabilities: this.core.pilotCapabilities(pilotState),
          });
        } catch (e) {
          if (!(e instanceof HttpException) || e.getStatus() !== 404) throw e;
        }
      }
      if (allowed.length)
        visible.push({
          id: cls.id,
          name: cls.name,
          academicYearId: cls.academicYearId,
          subjects: allowed,
        });
    }
    // Top level answers "can I do this anywhere?"; per subject is authoritative.
    const best: E.PilotState = seen.has('active')
      ? 'active'
      : seen.has('paused')
        ? 'paused'
        : 'closed';
    return {
      enabled: true,
      capabilities: this.core.pilotCapabilities(best),
      classes: visible,
    };
  }
  /** Operations view of every pilot scope, newest change first. Works with the global flag off. */
  /** Operations view of every pilot scope, newest change first. Works with the global flag off. */
  async pilotScopes(schoolId?: string) {
    const [rows, allSchools, allClasses, allSubjects] = await Promise.all([
      this.db.manager.find(E.AssessmentPilotScope, {
        where: schoolId ? { schoolId } : {},
        order: { updatedAt: 'DESC' },
      }),
      this.db.manager.find(School, {
        where: schoolId ? { id: schoolId } : {},
        order: { name: 'ASC' },
      }),
      this.db.manager.find(SchoolClass, {
        where: schoolId ? { schoolId } : {},
        order: { name: 'ASC' },
      }),
      this.db.manager.find(Subject, {
        where: schoolId ? { schoolId } : {},
        order: { name: 'ASC' },
      }),
    ]);
    const schoolName = new Map(allSchools.map((x) => [x.id, x.name]));
    const className = new Map(allClasses.map((x) => [x.id, x.name]));
    const subjectName = new Map(allSubjects.map((x) => [x.id, x.name]));
    return {
      items: rows.map((x) => ({
        id: x.id,
        schoolId: x.schoolId,
        schoolName: schoolName.get(x.schoolId) ?? null,
        classId: x.classId,
        className: className.get(x.classId) ?? null,
        subjectId: x.subjectId,
        subjectName: subjectName.get(x.subjectId) ?? null,
        state: x.state,
        revision: x.revision,
        reason: x.reason,
        updatedBy: x.updatedBy,
        updatedAt: x.updatedAt,
      })),
      schools: allSchools.map((s) => ({
        id: s.id,
        name: s.name,
        classes: allClasses
          .filter((c) => c.schoolId === s.id)
          .map((c) => ({ id: c.id, name: c.name })),
        subjects: allSubjects
          .filter((sub) => sub.schoolId === s.id)
          .map((sub) => ({ id: sub.id, name: sub.name })),
      })),
    };
  }
  /**
   * Open, pause or close one class × subject. The row lock makes the change
   * wait for any in-flight business transaction that read the scope FOR SHARE,
   * and the worker re-reads the state before every model call and result write.
   * Pausing/closing parks waiting jobs; reopening re-queues only jobs the gate
   * itself stopped.
   */
  /**
   * Open, pause or close one class × subject. The row lock makes the change
   * wait for any in-flight business transaction that read the scope FOR SHARE,
   * and the worker re-reads the state before every model call and result write.
   * Pausing/closing parks waiting jobs; reopening re-queues only jobs the gate
   * itself stopped.
   */
  async setPilotScope(actor: number, d: D.PilotScopeDto) {
    const reason = d.reason.trim();
    if (reason.length < 3 || reason.length > 500)
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'A reason of 3 to 500 characters is required',
      );
    return this.db.transaction(async (m) => {
      // Lock the parent class row so two concurrent first-time opens on the
      // same class serialize cleanly instead of racing into unique 23505.
      const cls = await m.findOne(SchoolClass, {
        select: { id: true, schoolId: true },
        where: { id: d.classId },
        lock: { mode: 'pessimistic_write' },
      });
      const subject = cls
        ? await m.findOne(Subject, {
            select: { id: true },
            where: { id: d.subjectId, schoolId: cls.schoolId },
          })
        : null;
      if (!cls || !subject) this.core.notFound();
      const schoolId = cls.schoolId;
      let row = await m.findOne(E.AssessmentPilotScope, {
        where: { schoolId, classId: d.classId, subjectId: d.subjectId },
        lock: { mode: 'pessimistic_write' },
      });
      const fromState = row?.state ?? null;
      if (row) {
        assertRevision(row.revision, d.expectedRevision);
        row.state = d.state;
        row.reason = reason;
        row.updatedBy = actor;
        row.revision++;
      } else {
        if (d.expectedRevision !== undefined)
          assertRevision(null, d.expectedRevision);
        row = m.create(E.AssessmentPilotScope, {
          schoolId,
          classId: d.classId,
          subjectId: d.subjectId,
          state: d.state,
          reason,
          updatedBy: actor,
        });
      }
      row = await m.save(E.AssessmentPilotScope, row);
      await m.save(
        E.AssessmentPilotScopeEvent,
        m.create(E.AssessmentPilotScopeEvent, {
          schoolId,
          scopeId: row.id,
          fromState,
          toState: row.state,
          scopeRevision: row.revision,
          actorId: actor,
          reason,
        }),
      );
      let requeuedJobs = 0;
      let parkedJobs = 0;
      if (row.state === 'active' && fromState !== 'active') {
        const [{ n }] = await m.query(
          `WITH requeued AS (
             UPDATE school_assessment_jobs j
                SET state='pending',next_attempt_at=now(),last_error_code=NULL,
                    attempt_count=GREATEST(j.attempt_count-1,0),
                    dispatch_generation=j.dispatch_generation+1,updated_at=now()
               FROM school_assessments a
              WHERE a.id=j.assessment_id AND a.school_id=j.school_id
                AND a.school_id=$1 AND a.class_id=$2 AND a.subject_id=$3
                AND j.state='paused' AND j.last_error_code LIKE 'pilot\\_%'
             RETURNING j.submission_id,j.school_id,j.data
           ), touched AS (
             UPDATE school_assessment_submissions s
                SET processing_state='queued',updated_at=now()
               FROM requeued r
              WHERE r.submission_id IS NOT NULL
                AND s.id=r.submission_id AND s.school_id=r.school_id
                AND (r.data->>'inputRevision') ~ '^[0-9]+$'
                AND s.input_revision=(r.data->>'inputRevision')::int
                AND s.processing_state='paused'
             RETURNING s.id
           )
           SELECT count(*)::int AS n FROM requeued`,
          [schoolId, d.classId, d.subjectId],
        );
        requeuedJobs = n;
      } else if (row.state !== 'active') {
        const code = row.state === 'paused' ? 'pilot_paused' : 'pilot_closed';
        const [{ n }] = await m.query(
          `WITH parked AS (
             UPDATE school_assessment_jobs j
                SET state='paused',last_error_code=$4,
                    lease_token=NULL,lease_owner=NULL,lease_until=NULL,updated_at=now()
               FROM school_assessments a
              WHERE a.id=j.assessment_id AND a.school_id=j.school_id
                AND a.school_id=$1 AND a.class_id=$2 AND a.subject_id=$3
                AND j.state IN ('pending','dispatched','retry_wait')
             RETURNING j.submission_id,j.school_id,j.data
           ), touched AS (
             UPDATE school_assessment_submissions s
                SET processing_state='paused',updated_at=now()
               FROM parked p
              WHERE p.submission_id IS NOT NULL
                AND s.id=p.submission_id AND s.school_id=p.school_id
                AND (p.data->>'inputRevision') ~ '^[0-9]+$'
                AND s.input_revision=(p.data->>'inputRevision')::int
                AND s.processing_state='queued'
             RETURNING s.id
           )
           SELECT count(*)::int AS n FROM parked`,
          [schoolId, d.classId, d.subjectId, code],
        );
        parkedJobs = n;
      }
      return {
        id: row.id,
        schoolId,
        classId: row.classId,
        subjectId: row.subjectId,
        state: row.state,
        revision: row.revision,
        reason: row.reason,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt,
        requeuedJobs,
        parkedJobs,
      };
    });
  }
  async roster(actor: number, classId: string, subjectId: string) {
    this.core.ready();
    const { schoolId } = await this.access.assertAccess(
      actor,
      classId,
      subjectId,
    );
    const members = await this.db.manager.find(ClassMembership, {
      where: { schoolId, classId, leftAt: IsNull() },
      relations: ['student'],
    });
    return {
      items: members.map((x) => ({
        id: x.studentId,
        displayName: x.student.name,
        studentCode: null,
      })),
    };
  }
  async create(actor: number, d: D.AssessmentCreateDto, key?: string) {
    this.core.ready();
    if (!key || key.length > 200)
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'Idempotency-Key is required',
      );
    return this.db.transaction(async (m) => {
      const { cls, schoolId } = await this.access.assertAccess(
        actor,
        d.classId,
        d.subjectId,
        m,
      );
      await this.core.assertPilotActive(m, {
        schoolId,
        classId: d.classId,
        subjectId: d.subjectId,
      });
      const requestHash = hash(d);
      const routeScope = 'assessments:create';
      await m.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${schoolId}:${actor}:${routeScope}:${key}`,
      ]);
      const existing = await m.findOne(E.AssessmentIdempotency, {
        where: { schoolId, actorId: actor, routeScope, idempotencyKey: key },
      });
      if (existing) {
        if (existing.requestHash !== requestHash)
          assessmentError(
            'ASSESSMENT_IDEMPOTENCY_CONFLICT',
            'Idempotency key conflict',
            409,
          );
        return existing.responseBody;
      }
      const a = await m.save(
        E.Assessment,
        m.create(E.Assessment, {
          ...d,
          schoolId,
          academicYearId: cls.academicYearId,
          ownerId: actor,
          contextRevision: 1,
          archivedAt: null,
        }),
      );
      const members = await m.find(ClassMembership, {
        where: { schoolId, classId: cls.id, leftAt: IsNull() },
        relations: ['student'],
      });
      for (const member of members)
        await m.save(
          E.AssessmentRoster,
          m.create(E.AssessmentRoster, {
            schoolId,
            assessmentId: a.id,
            studentId: member.studentId,
            displayNameSnapshot: member.student.name,
            studentCodeSnapshot: null,
            membershipId: member.id,
            addedBy: actor,
            addedAt: new Date(),
          }),
        );
      await m.save(
        E.AssessmentIdempotency,
        m.create(E.AssessmentIdempotency, {
          schoolId,
          actorId: actor,
          routeScope,
          idempotencyKey: key,
          requestHash,
          state: 'completed',
          responseStatus: 201,
          responseBody: a,
          leaseUntil: new Date(),
          expiresAt: new Date(Date.now() + 7 * 86400000),
        }),
      );
      return a;
    });
  }
  async list(actor: number, q: any) {
    this.core.ready();
    const schoolId = await this.schools.resolveSchoolIdForUser(actor);
    const rows = await this.db.manager.find(E.Assessment, {
      where: {
        schoolId,
        ...(q.classId ? { classId: q.classId } : {}),
        ...(q.subjectId ? { subjectId: q.subjectId } : {}),
      },
      order: { createdAt: 'DESC' },
    });
    const allowed = [];
    for (const a of rows) {
      try {
        await this.access.assertAccess(actor, a.classId, a.subjectId);
        allowed.push(a);
      } catch (e) {
        if (!(e instanceof HttpException) || e.getStatus() !== 404) throw e;
      }
    }
    return this.core.paginate(allowed, q);
  }
  async detail(actor: number, id: string) {
    const a = await this.core.getAssessment(actor, id);
    const pilotState = await this.core.pilotState(this.db.manager, a);
    const examVersions = await this.db.manager.find(E.AssessmentExamVersion, {
      where: { schoolId: a.schoolId, assessmentId: a.id },
      order: { examCode: 'ASC', versionNumber: 'DESC' },
    });
    const examImports = (
      await this.db.manager.find(E.AssessmentJob, {
        where: { schoolId: a.schoolId, assessmentId: id, stage: 'template' },
        select: {
          id: true,
          data: true,
          state: true,
          lastErrorCode: true,
          resultRef: true,
        },
        order: { createdAt: 'DESC' },
      })
    )
      .filter((job) => job.data?.kind === 'official_docx')
      .map((job) => this.core.examImportStatus(job));
    const imported = new Map(
      examImports
        .filter((job) => job.versionId)
        .map((job) => [job.versionId, job.jobId]),
    );
    if (imported.size) {
      const revisions = await this.db.manager.find(E.AssessmentReviewEvent, {
        where: {
          schoolId: a.schoolId,
          assessmentId: id,
          eventType: 'official_exam_version_revised',
        },
        select: { beforeRef: true, afterRef: true },
      });
      const parents = new Map(
        revisions.map((event) => [
          event.afterRef.examVersionId,
          event.beforeRef.examVersionId,
        ]),
      );
      for (const version of examVersions) {
        let sourceId = version.id;
        while (parents.has(sourceId) && !imported.has(sourceId))
          sourceId = parents.get(sourceId);
        const jobId = imported.get(sourceId);
        if (jobId) imported.set(version.id, jobId);
      }
    }
    const roster = await this.db.manager.findBy(E.AssessmentRoster, {
      schoolId: a.schoolId,
      assessmentId: id,
    });
    const nowMs = Date.now();
    const exports = (
      await this.db.manager.find(E.AssessmentExport, {
        where: {
          schoolId: a.schoolId,
          assessmentId: id,
          state: 'completed',
        },
        select: { id: true, format: true, createdAt: true, expiresAt: true },
        order: { createdAt: 'DESC' },
      })
    ).filter((exp) => exp.expiresAt.getTime() > nowMs);
    return {
      roster: roster
        .map((student) => ({
          id: student.studentId,
          displayName: student.displayNameSnapshot,
          studentCode: student.studentCodeSnapshot ?? undefined,
        }))
        .sort(
          (first, second) =>
            first.displayName.localeCompare(second.displayName, 'vi') ||
            first.id - second.id,
        ),
      ...a,
      externalTextEnabled: !!externalTextPolicy(a.id),
      examVersions: examVersions.map((version) => ({
        ...version,
        sourceImportJobId: imported.get(version.id),
      })),
      examImports,
      exports,
      pilotState,
      capabilities: this.core.pilotCapabilities(pilotState, !!a.archivedAt),
    };
  }
  async patch(actor: number, id: string, d: D.AssessmentPatchDto) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      assertRevision(a.contextRevision, d.expectedContextRevision);
      const published = await m.count(E.AssessmentPublication, {
        where: { schoolId: a.schoolId, assessmentId: id },
      });
      const changes = Object.fromEntries(
        Object.entries(d).filter(
          ([k, v]) => k !== 'expectedContextRevision' && v !== undefined,
        ),
      );
      if (published && Object.keys(changes).some((k) => k !== 'title'))
        assessmentError(
          'ASSESSMENT_INVALID_INPUT',
          'Published assessment context is frozen',
          409,
        );
      Object.assign(a, changes);
      a.contextRevision++;
      a.revision++;
      return m.save(E.Assessment, a);
    });
  }
  async addRoster(actor: number, id: string, d: D.RosterDto) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      this.core.mutable(a);
      assertRevision(a.contextRevision, d.expectedContextRevision);
      for (const studentId of new Set(d.studentIds)) {
        const existing = await m.findOne(E.AssessmentRoster, {
          where: { schoolId: a.schoolId, assessmentId: id, studentId },
        });
        if (existing) continue;
        const member = await m.findOne(ClassMembership, {
          where: {
            schoolId: a.schoolId,
            classId: a.classId,
            studentId,
            leftAt: IsNull(),
          },
          relations: ['student'],
        });
        if (!member) this.core.notFound();
        await m.save(
          E.AssessmentRoster,
          m.create(E.AssessmentRoster, {
            schoolId: a.schoolId,
            assessmentId: id,
            studentId,
            displayNameSnapshot: member.student.name,
            membershipId: member.id,
            addedBy: actor,
            addedAt: new Date(),
          }),
        );
      }
      a.contextRevision++;
      await m.save(E.Assessment, a);
      await this.core.event(
        m,
        a,
        actor,
        'roster_extended',
        null,
        {},
        { studentIds: d.studentIds },
      );
      return a;
    });
  }
  async archive(actor: number, id: string) {
    return this.db.transaction(async (m) => {
      const a = await this.core.getAssessment(actor, id, m, true);
      a.archivedAt = new Date();
      a.revision++;
      await m.save(E.Assessment, a);
      await this.core.event(m, a, actor, 'archived');
      return a;
    });
  }
  /** Readable by its student, approved parents and staff even while the global flag is off or the scope is paused. */
}
