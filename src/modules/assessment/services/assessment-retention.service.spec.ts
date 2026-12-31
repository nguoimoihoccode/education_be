import {
  AssessmentRetentionService,
  analysisSourceKey,
  retentionDays,
} from './assessment-retention.service';

describe('retentionDays', () => {
  it('defaults to 30 days and treats empty or zero as disabled', () => {
    expect(retentionDays({} as NodeJS.ProcessEnv)).toBe(30);
    expect(
      retentionDays({ ASSESSMENT_RETENTION_DAYS: '' } as NodeJS.ProcessEnv),
    ).toBe(0);
    expect(
      retentionDays({ ASSESSMENT_RETENTION_DAYS: '0' } as NodeJS.ProcessEnv),
    ).toBe(0);
    expect(
      retentionDays({ ASSESSMENT_RETENTION_DAYS: '7' } as NodeJS.ProcessEnv),
    ).toBe(7);
    expect(
      retentionDays({
        ASSESSMENT_RETENTION_DAYS: ' 15 ',
      } as NodeJS.ProcessEnv),
    ).toBe(15);
    expect(
      retentionDays({ ASSESSMENT_RETENTION_DAYS: '-1' } as NodeJS.ProcessEnv),
    ).toBe(0);
    expect(
      retentionDays({ ASSESSMENT_RETENTION_DAYS: 'abc' } as NodeJS.ProcessEnv),
    ).toBe(0);
  });
});

describe('AssessmentRetentionService.sweep', () => {
  const school = 'school-1';
  const assessment = 'assessment-1';
  const now = new Date('2026-12-31T00:00:00.000Z');
  const previous = process.env.ASSESSMENT_RETENTION_DAYS;

  afterEach(() => {
    if (previous === undefined) delete process.env.ASSESSMENT_RETENTION_DAYS;
    else process.env.ASSESSMENT_RETENTION_DAYS = previous;
  });

  function harness(rows: {
    submissions?: {
      id: string;
      school_id: string;
      assessment_id: string;
    }[];
    assets?: { staging_key: string | null; sealed_key: string | null }[];
    pages?: { id: string; analysis_object_key: string | null }[];
    calls?: { response_object_key: string | null }[];
    exports?: { id: string; school_id: string; output_object_key: string }[];
    failKey?: string;
  }) {
    const queries: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM school_assessment_submissions s'))
          return rows.submissions ?? [];
        if (sql.includes('FROM school_assessment_assets'))
          return rows.assets ?? [];
        if (sql.includes('FROM school_assessment_pages'))
          return rows.pages ?? [];
        if (sql.includes('FROM school_assessment_provider_calls'))
          return rows.calls ?? [];
        if (sql.includes('FROM school_assessment_exports'))
          return rows.exports ?? [];
        return [];
      }),
    } as any;
    const deleted: string[] = [];
    const storage = {
      delete: jest.fn(async (key: string) => {
        if (rows.failKey && key === rows.failKey)
          throw new Error('storage down');
        deleted.push(key);
      }),
    } as any;
    return { db, storage, deleted, queries };
  }

  it('deletes every submission artifact and expired export, then marks the submission purged', async () => {
    delete process.env.ASSESSMENT_RETENTION_DAYS;
    const { db, storage, deleted, queries } = harness({
      submissions: [
        { id: 'sub-1', school_id: school, assessment_id: assessment },
      ],
      assets: [
        {
          staging_key: `assessment/${school}/${assessment}/staging/asset-1`,
          sealed_key: `assessment/${school}/${assessment}/sealed/asset-1/hash`,
        },
      ],
      pages: [
        {
          id: 'page-1',
          analysis_object_key: `assessment/${school}/${assessment}/analysis/page-1.jpg`,
        },
      ],
      calls: [
        {
          response_object_key: `assessment/${school}/${assessment}/provider/call-1.json`,
        },
      ],
      exports: [
        {
          id: 'export-1',
          school_id: school,
          output_object_key: `assessment/${school}/${assessment}/exports/export-1.pdf`,
        },
      ],
    });
    const service = new AssessmentRetentionService(db, storage);
    const result = await service.sweep(now);
    expect(result).toEqual({
      disabled: false,
      submissionsPurged: 1,
      filesDeleted: 6,
      exportsPurged: 1,
      errors: 0,
    });
    expect(new Set(deleted)).toEqual(
      new Set([
        `assessment/${school}/${assessment}/staging/asset-1`,
        `assessment/${school}/${assessment}/sealed/asset-1/hash`,
        `assessment/${school}/${assessment}/analysis/page-1.jpg`,
        analysisSourceKey(school, assessment, 'page-1'),
        `assessment/${school}/${assessment}/provider/call-1.json`,
        `assessment/${school}/${assessment}/exports/export-1.pdf`,
      ]),
    );
    const cutoff = queries.find((q) =>
      q.sql.includes('FROM school_assessment_submissions s'),
    )!.params[0] as Date;
    expect(cutoff.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    const mark = queries.find((q) =>
      q.sql.includes('UPDATE school_assessment_submissions'),
    );
    expect(mark!.params).toEqual(['sub-1', school, now]);
    const exportMark = queries.find((q) =>
      q.sql.includes('UPDATE school_assessment_exports'),
    );
    expect(exportMark!.params).toEqual(['export-1', school]);
  });

  it('keeps going when one submission fails and does not mark it purged', async () => {
    delete process.env.ASSESSMENT_RETENTION_DAYS;
    const { db, storage, queries } = harness({
      submissions: [
        { id: 'sub-1', school_id: school, assessment_id: assessment },
        { id: 'sub-2', school_id: school, assessment_id: assessment },
      ],
      assets: [
        {
          staging_key: null,
          sealed_key: `assessment/${school}/${assessment}/sealed/fail/hash`,
        },
      ],
      failKey: `assessment/${school}/${assessment}/sealed/fail/hash`,
    });
    const service = new AssessmentRetentionService(db, storage);
    const errorLog = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    const result = await service.sweep(now);
    expect(result.submissionsPurged).toBe(0);
    expect(result.errors).toBe(2);
    expect(
      queries.some((q) =>
        q.sql.includes('UPDATE school_assessment_submissions'),
      ),
    ).toBe(false);
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('submission sub-1'),
    );
  });

  it('is disabled when the retention window is 0 or the storage cannot delete', async () => {
    process.env.ASSESSMENT_RETENTION_DAYS = '0';
    const disabled = harness({});
    const service = new AssessmentRetentionService(
      disabled.db,
      disabled.storage,
    );
    await expect(service.sweep(now)).resolves.toMatchObject({ disabled: true });
    expect(disabled.db.query).not.toHaveBeenCalled();

    delete process.env.ASSESSMENT_RETENTION_DAYS;
    const noStorage = harness({});
    const withoutDelete = new AssessmentRetentionService(
      noStorage.db,
      {} as any,
    );
    await expect(withoutDelete.sweep(now)).resolves.toMatchObject({
      disabled: true,
    });
    expect(noStorage.db.query).not.toHaveBeenCalled();
  });

  it('uses ASSESSMENT_RETENTION_DAYS to compute the cutoff', async () => {
    process.env.ASSESSMENT_RETENTION_DAYS = '7';
    const { db, storage, queries } = harness({});
    const service = new AssessmentRetentionService(db, storage);
    await service.sweep(now);
    const cutoff = queries.find((q) =>
      q.sql.includes('FROM school_assessment_submissions s'),
    )!.params[0] as Date;
    expect(cutoff.toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });
});
