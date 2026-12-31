/**
 * Bootstrap the first school (docs/SCHOOL_PLATFORM_PLAN.md Phase 1.4).
 * Solves the chicken-and-egg: POST /school needs a caller and the caller
 * needs a school.
 *
 * Usage (run from education_be/):
 *   npm run bootstrap:school -- \
 *     --email principal@example.com \
 *     --school "Lingua School" --code LINGUA \
 *     --year "2026-2027" --start 2026-09-05 --end 2027-05-31
 *
 * Optional additive flags (the usage above keeps working unchanged):
 *   --roles PRINCIPAL,TEACHER,ADMIN   roles added to the user (default: PRINCIPAL
 *                                     only when the user has no school-admin role)
 *   --pilot-class 8A --pilot-subject "Công nghệ" [--pilot-state active]
 *                                     class/subject by name or id (subject also by
 *                                     code); opens the assessment pilot scope
 *   --pilot-reason "..."              3..500 chars, audited in
 *                                     school_assessment_pilot_scope_events
 *
 * The user must already exist (register via the app first). Idempotent:
 * re-running with the same school code links/updates instead of duplicating.
 *
 * BUG-BOOTSTRAP-01: this CLI used to build its own DataSource with only
 * [User, School, AcademicYear], which made TypeORM fail with
 * "Entity metadata for School#subjects was not found" (School relations point
 * at Subject/Class/...). It now reuses the shared data-source entity list so
 * it can never drift from the app's metadata.
 */
import 'reflect-metadata';
import 'dotenv/config';
import { DataSource, EntityManager } from 'typeorm';
import { createDataSource } from '../../database/data-source';
import { User } from '../../modules/users/entities/user.entity';
import {
  School,
  AcademicYear,
  Subject,
  SchoolClass,
} from '../../modules/school/entities';
import {
  AssessmentPilotScope,
  AssessmentPilotScopeEvent,
  PILOT_STATES,
  type PilotState,
} from '../../modules/assessment/entities/assessment.entities';
import { UserRole, SCHOOL_ADMIN_ROLES } from '../../common/enums/roles.enum';

/**
 * Shared entity list, no migrations glob: the CLI only reads/writes tables, and
 * in dev the `.ts` migration glob would be import()ed as ESM by Node (a
 * type-only `MigrationInterface` import then fails at runtime).
 */
export const bootstrapDataSource = createDataSource({ migrations: [] });

export type Args = Record<string, string>;

export function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--') && i + 1 < argv.length) {
      out[argv[i].slice(2)] = argv[++i];
    }
  }
  return out;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_ROLES = new Set<string>(Object.values(UserRole));

/** `--roles a,b` -> validated, de-duplicated roles. `undefined` = legacy mode. */
export function parseRoleList(raw: string | undefined): UserRole[] | null {
  if (raw === undefined) return null;
  const parts = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) {
    throw new Error('--roles needs at least one role');
  }
  const unknown = parts.filter((part) => !VALID_ROLES.has(part));
  if (unknown.length) {
    throw new Error(
      `Unknown role(s): ${unknown.join(', ')}. Valid: ${Object.values(UserRole).join(', ')}`,
    );
  }
  return [...new Set(parts)] as UserRole[];
}

/**
 * Roles to add to the user. With `--roles` it is the requested set; without
 * it the legacy behaviour adds PRINCIPAL only when the user has no
 * school-admin role yet. Existing roles are never removed.
 */
export function rolesToAdd(
  current: readonly UserRole[] | undefined,
  requested: readonly UserRole[] | null,
): UserRole[] {
  const have = new Set(current ?? []);
  const wanted =
    requested ??
    (SCHOOL_ADMIN_ROLES.some((role) => have.has(role))
      ? []
      : [UserRole.PRINCIPAL]);
  return wanted.filter((role) => !have.has(role));
}

export interface PilotOptions {
  classRef: string;
  subjectRef: string;
  state: PilotState;
  reason: string;
}

/** Pairs `--pilot-class` + `--pilot-subject`; null when neither was passed. */
export function pilotOptions(args: Args): PilotOptions | null {
  const classRef = (args['pilot-class'] ?? '').trim();
  const subjectRef = (args['pilot-subject'] ?? '').trim();
  const stateRaw = (args['pilot-state'] ?? '').trim().toLowerCase();
  const reasonRaw = args['pilot-reason'];
  if (!classRef && !subjectRef && !stateRaw && reasonRaw === undefined) {
    return null;
  }
  if (!classRef || !subjectRef) {
    throw new Error('--pilot-class and --pilot-subject must be used together');
  }
  const state = (stateRaw || 'active') as PilotState;
  if (!(PILOT_STATES as readonly string[]).includes(state)) {
    throw new Error(`--pilot-state must be one of ${PILOT_STATES.join('|')}`);
  }
  const reason = (reasonRaw ?? 'bootstrap-school CLI pilot activation').trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new Error('--pilot-reason must be 3 to 500 characters');
  }
  return { classRef, subjectRef, state, reason };
}

export interface ActivatePilotInput {
  schoolId: string;
  classRef: string;
  subjectRef: string;
  state: PilotState;
  reason: string;
  actorId: number;
}

/**
 * Open (or update) the pilot scope for one class × subject and append its
 * audit event. Mirrors `AssessmentService.setPilotScope` for the bootstrap
 * case: at bootstrap there are no queued jobs to requeue/park yet, and any
 * later state change goes through the HTTP service.
 */
export async function activatePilotScope(
  ds: DataSource,
  input: ActivatePilotInput,
): Promise<AssessmentPilotScope> {
  return ds.transaction(async (m: EntityManager) => {
    const cls = await m.findOne(SchoolClass, {
      where: UUID_RE.test(input.classRef)
        ? { id: input.classRef, schoolId: input.schoolId }
        : { name: input.classRef, schoolId: input.schoolId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!cls) {
      throw new Error(`Class not found in this school: ${input.classRef}`);
    }
    const subject = await m.findOne(Subject, {
      where: UUID_RE.test(input.subjectRef)
        ? { id: input.subjectRef, schoolId: input.schoolId }
        : [
            { name: input.subjectRef, schoolId: input.schoolId },
            { code: input.subjectRef, schoolId: input.schoolId },
          ],
    });
    if (!subject) {
      throw new Error(`Subject not found in this school: ${input.subjectRef}`);
    }
    let row = await m.findOne(AssessmentPilotScope, {
      where: {
        schoolId: input.schoolId,
        classId: cls.id,
        subjectId: subject.id,
      },
      lock: { mode: 'pessimistic_write' },
    });
    const fromState = row?.state ?? null;
    if (row) {
      row.state = input.state;
      row.reason = input.reason;
      row.updatedBy = input.actorId;
      row.revision++;
    } else {
      row = m.create(AssessmentPilotScope, {
        schoolId: input.schoolId,
        classId: cls.id,
        subjectId: subject.id,
        state: input.state,
        reason: input.reason,
        updatedBy: input.actorId,
      });
    }
    row = await m.save(AssessmentPilotScope, row);
    await m.save(
      AssessmentPilotScopeEvent,
      m.create(AssessmentPilotScopeEvent, {
        schoolId: input.schoolId,
        scopeId: row.id,
        fromState,
        toState: row.state,
        scopeRevision: row.revision,
        actorId: input.actorId,
        reason: input.reason,
      }),
    );
    return row;
  });
}

export interface BootstrapResult {
  email: string;
  rolesAdded: UserRole[];
  school: School;
  schoolCreated: boolean;
  principalLinked: boolean;
  year: AcademicYear;
  yearCreated: boolean;
  currentYearSet: boolean;
  pilotScope: AssessmentPilotScope | null;
}

export async function bootstrapSchool(
  ds: DataSource,
  args: Args,
): Promise<BootstrapResult> {
  const required = ['email', 'school', 'code', 'year', 'start', 'end'] as const;
  for (const key of required) {
    if (!args[key])
      throw new Error(`Missing --${key}. See header comment of this script.`);
  }
  if (!DATE_RE.test(args.start) || !DATE_RE.test(args.end)) {
    throw new Error('--start/--end must be YYYY-MM-DD');
  }
  const requestedRoles = parseRoleList(args.roles);
  const pilot = pilotOptions(args);

  const userRepo = ds.getRepository(User);
  const schoolRepo = ds.getRepository(School);
  const yearRepo = ds.getRepository(AcademicYear);

  const email = args.email.toLowerCase();
  const user = await userRepo.findOne({ where: { email } });
  if (!user) {
    throw new Error(
      `No user with ${email}. Register in the app first, then re-run.`,
    );
  }
  const rolesAdded = rolesToAdd(user.roles, requestedRoles);
  if (rolesAdded.length) {
    user.roles = [...(user.roles ?? []), ...rolesAdded];
    await userRepo.save(user);
  }

  let school = await schoolRepo.findOne({ where: { code: args.code } });
  let schoolCreated = false;
  let principalLinked = false;
  if (!school) {
    school = await schoolRepo.save(
      schoolRepo.create({
        code: args.code,
        name: args.school,
        principalId: user.id,
      }),
    );
    schoolCreated = true;
  } else if (!school.principalId) {
    school.principalId = user.id;
    await schoolRepo.save(school);
    principalLinked = true;
  } else if (school.principalId !== user.id) {
    throw new Error(
      `School code ${args.code} already has a different principal. Pick another --code.`,
    );
  }

  let year = await yearRepo.findOne({
    where: { schoolId: school.id, name: args.year },
  });
  let yearCreated = false;
  if (!year) {
    year = await yearRepo.save(
      yearRepo.create({
        schoolId: school.id,
        name: args.year,
        startDate: args.start,
        endDate: args.end,
        isActive: !school.currentAcademicYearId,
      }),
    );
    yearCreated = true;
  }

  let currentYearSet = false;
  if (!school.currentAcademicYearId) {
    school.currentAcademicYearId = year.id;
    await schoolRepo.save(school);
    currentYearSet = true;
  }

  let pilotScope: AssessmentPilotScope | null = null;
  if (pilot) {
    pilotScope = await activatePilotScope(ds, {
      schoolId: school.id,
      classRef: pilot.classRef,
      subjectRef: pilot.subjectRef,
      state: pilot.state,
      reason: pilot.reason,
      actorId: user.id,
    });
  }

  return {
    email,
    rolesAdded,
    school,
    schoolCreated,
    principalLinked,
    year,
    yearCreated,
    currentYearSet,
    pilotScope,
  };
}

export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const args = parseArgs(argv);
  const ds = bootstrapDataSource;
  await ds.initialize();
  try {
    const result = await bootstrapSchool(ds, args);
    if (result.rolesAdded.length) {
      console.log(
        `Added roles to ${result.email}: ${result.rolesAdded.join(', ')}`,
      );
    }
    if (result.schoolCreated) {
      console.log(
        `Created school "${result.school.name}" (${result.school.id})`,
      );
    } else if (result.principalLinked) {
      console.log(
        `Linked ${result.email} as principal of existing school ${result.school.code}`,
      );
    } else {
      console.log(
        `School ${result.school.code} already bootstrapped for ${result.email}.`,
      );
    }
    if (result.yearCreated) {
      console.log(
        `Created academic year "${result.year.name}" (${result.year.id})`,
      );
    } else {
      console.log(`Academic year "${result.year.name}" already exists.`);
    }
    if (result.currentYearSet) {
      console.log(`Set ${result.year.name} as the current academic year.`);
    }
    if (result.pilotScope) {
      console.log(
        `Pilot scope ${result.pilotScope.state}: class ${result.pilotScope.classId} × subject ${result.pilotScope.subjectId} (revision ${result.pilotScope.revision})`,
      );
    }
    console.log('\nDone. Sign in as the principal and open /principal.');
  } finally {
    await ds.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
