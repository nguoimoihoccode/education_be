import {
  bootstrapDataSource,
  parseArgs,
  parseRoleList,
  pilotOptions,
  rolesToAdd,
} from './bootstrap-school.cli';
import { School, Subject, SchoolClass } from '../../modules/school/entities';
import { AssessmentPilotScope } from '../../modules/assessment/entities/assessment.entities';
import { UserRole } from '../../common/enums/roles.enum';

describe('bootstrap-school CLI', () => {
  it('builds TypeORM metadata for the shared entity list (BUG-BOOTSTRAP-01)', async () => {
    const ds = bootstrapDataSource as unknown as {
      buildMetadatas(): Promise<void>;
    };
    await expect(ds.buildMetadatas()).resolves.toBeUndefined();
    // The old CLI registered only [User, School, AcademicYear], so TypeORM
    // threw "Entity metadata for School#subjects was not found" at boot.
    const schoolMeta = bootstrapDataSource.getMetadata(School);
    expect(
      schoolMeta.relations.map((relation) => relation.propertyName),
    ).toEqual(expect.arrayContaining(['subjects', 'classes']));
    expect(bootstrapDataSource.getMetadata(Subject)).toBeDefined();
    expect(bootstrapDataSource.getMetadata(SchoolClass)).toBeDefined();
    expect(bootstrapDataSource.getMetadata(AssessmentPilotScope)).toBeDefined();
  });

  it('parses --key value pairs and ignores stray tokens', () => {
    expect(
      parseArgs([
        '--email',
        'a@example.com',
        '--school',
        'THCS Thử nghiệm',
        'stray',
        '--roles',
        'PRINCIPAL,TEACHER',
      ]),
    ).toEqual({
      email: 'a@example.com',
      school: 'THCS Thử nghiệm',
      roles: 'PRINCIPAL,TEACHER',
    });
  });

  it('validates --roles and de-duplicates them', () => {
    expect(parseRoleList(undefined)).toBeNull();
    expect(parseRoleList('principal, TEACHER,principal')).toEqual([
      UserRole.PRINCIPAL,
      UserRole.TEACHER,
    ]);
    expect(() => parseRoleList('')).toThrow('at least one role');
    expect(() => parseRoleList('principal,wizard')).toThrow(
      'Unknown role(s): wizard',
    );
  });

  it('adds requested roles without removing existing ones; legacy adds PRINCIPAL only', () => {
    expect(rolesToAdd([], null)).toEqual([UserRole.PRINCIPAL]);
    expect(rolesToAdd([UserRole.PRINCIPAL], null)).toEqual([]);
    expect(
      rolesToAdd([UserRole.USER], [UserRole.TEACHER, UserRole.ADMIN]),
    ).toEqual([UserRole.TEACHER, UserRole.ADMIN]);
    expect(
      rolesToAdd(
        [UserRole.PRINCIPAL, UserRole.TEACHER],
        [UserRole.PRINCIPAL, UserRole.TEACHER, UserRole.ADMIN],
      ),
    ).toEqual([UserRole.ADMIN]);
  });

  it('requires --pilot-class and --pilot-subject together', () => {
    expect(pilotOptions({})).toBeNull();
    expect(() => pilotOptions({ 'pilot-class': '8A' })).toThrow(
      'used together',
    );
    expect(() => pilotOptions({ 'pilot-subject': 'Công nghệ' })).toThrow(
      'used together',
    );
    expect(() => pilotOptions({ 'pilot-state': 'active' })).toThrow(
      'used together',
    );
  });

  it('defaults the pilot state to active and validates state/reason', () => {
    expect(
      pilotOptions({ 'pilot-class': '8A', 'pilot-subject': 'Công nghệ' }),
    ).toEqual({
      classRef: '8A',
      subjectRef: 'Công nghệ',
      state: 'active',
      reason: 'bootstrap-school CLI pilot activation',
    });
    expect(
      pilotOptions({
        'pilot-class': '8A',
        'pilot-subject': 'CN8',
        'pilot-state': 'paused',
        'pilot-reason': 'Tạm dừng để kiểm tra',
      }),
    ).toMatchObject({ state: 'paused', reason: 'Tạm dừng để kiểm tra' });
    expect(() =>
      pilotOptions({
        'pilot-class': '8A',
        'pilot-subject': 'CN8',
        'pilot-state': 'open',
      }),
    ).toThrow('--pilot-state must be one of closed|active|paused');
    expect(() =>
      pilotOptions({
        'pilot-class': '8A',
        'pilot-subject': 'CN8',
        'pilot-reason': 'x',
      }),
    ).toThrow('3 to 500 characters');
  });
});
