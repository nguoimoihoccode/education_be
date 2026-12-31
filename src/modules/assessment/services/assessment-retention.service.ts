import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { ASSESSMENT_STORAGE } from '../assessment.ports';
import type { AssessmentStoragePort } from '../assessment.ports';

export const RETENTION_ENV = 'ASSESSMENT_RETENTION_DAYS';
export const DEFAULT_RETENTION_DAYS = 30;

/**
 * Days to keep submission artifacts after the grade is finalized.
 * Unset -> 30; empty or `0` -> disabled (0); anything else invalid -> disabled.
 */
export function retentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RETENTION_ENV];
  if (raw === undefined) return DEFAULT_RETENTION_DAYS;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '0') return 0;
  if (!/^\d+$/.test(trimmed)) return 0;
  const days = Number(trimmed);
  return Number.isSafeInteger(days) && days > 0 ? days : 0;
}

export interface RetentionSweepResult {
  disabled: boolean;
  submissionsPurged: number;
  filesDeleted: number;
  exportsPurged: number;
  errors: number;
}

export function analysisSourceKey(
  schoolId: string,
  assessmentId: string,
  pageId: string,
): string {
  return `assessment/${schoolId}/${assessmentId}/analysis-source/${pageId}.jpg`;
}

const DUE_SUBMISSIONS = `
SELECT s.id, s.school_id, s.assessment_id
  FROM school_assessment_submissions s
  JOIN school_assessment_publications p
    ON p.submission_id = s.id AND p.school_id = s.school_id
 WHERE p.state = 'active'
   AND p.finalized_at < $1
   AND s.artifacts_purged_at IS NULL
 ORDER BY p.finalized_at ASC
`;
const SUBMISSION_ASSETS = `
SELECT staging_key, sealed_key
  FROM school_assessment_assets
 WHERE school_id=$1 AND assessment_id=$2 AND submission_id=$3
`;
const SUBMISSION_PAGES = `
SELECT id, analysis_object_key
  FROM school_assessment_pages
 WHERE school_id=$1 AND assessment_id=$2 AND submission_id=$3
`;
const SUBMISSION_PROVIDER_CALLS = `
SELECT pc.response_object_key
  FROM school_assessment_provider_calls pc
  JOIN school_assessment_jobs j
    ON j.id = pc.job_id AND j.school_id = pc.school_id
 WHERE j.school_id=$1 AND j.assessment_id=$2 AND j.submission_id=$3
   AND pc.response_object_key IS NOT NULL
`;
const MARK_PURGED = `
UPDATE school_assessment_submissions
   SET artifacts_purged_at=$3, updated_at=now()
 WHERE id=$1 AND school_id=$2
`;
const EXPIRED_EXPORTS = `
SELECT id, school_id, output_object_key
  FROM school_assessment_exports
 WHERE output_object_key IS NOT NULL AND expires_at < $1
`;
// Keep the export row (audit/expiry) but forget the deleted object key so the
// next sweep does not count it again.
const MARK_EXPORT_PURGED = `
UPDATE school_assessment_exports
   SET output_object_key=NULL, updated_at=now()
 WHERE id=$1 AND school_id=$2
`;

/**
 * File-only retention: after a submission's publication has been active for
 * `ASSESSMENT_RETENTION_DAYS`, delete its binary artifacts (scans, analysis
 * copies, cached provider responses) and expired export files. Database rows,
 * grades and audit events stay untouched; the submission is marked with
 * `artifacts_purged_at` so the sweep skips it next time.
 */
@Injectable()
export class AssessmentRetentionService {
  private readonly logger = new Logger(AssessmentRetentionService.name);

  constructor(
    private readonly db: DataSource,
    @Optional()
    @Inject(ASSESSMENT_STORAGE)
    private readonly storage?: AssessmentStoragePort,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async handleDailyRetention(): Promise<void> {
    try {
      const result = await this.sweep();
      if (!result.disabled) {
        this.logger.log(
          `assessment retention sweep: ${result.submissionsPurged} submissions, ` +
            `${result.exportsPurged} exports, ${result.filesDeleted} files deleted, ` +
            `${result.errors} errors`,
        );
      }
    } catch (error) {
      this.logger.error(
        `assessment retention sweep failed: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  async sweep(now: Date = new Date()): Promise<RetentionSweepResult> {
    const result: RetentionSweepResult = {
      disabled: false,
      submissionsPurged: 0,
      filesDeleted: 0,
      exportsPurged: 0,
      errors: 0,
    };
    const days = retentionDays();
    if (days <= 0) return { ...result, disabled: true };
    const deleteObject = this.storage?.delete?.bind(this.storage);
    if (!deleteObject) {
      this.logger.warn(
        'assessment retention sweep skipped: storage delete is not configured',
      );
      return { ...result, disabled: true };
    }

    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const due = await this.db.query(DUE_SUBMISSIONS, [cutoff]);
    for (const row of due) {
      try {
        const keys = await this.submissionKeys(row);
        for (const key of keys) {
          await deleteObject(key);
          result.filesDeleted++;
        }
        await this.db.query(MARK_PURGED, [row.id, row.school_id, now]);
        result.submissionsPurged++;
      } catch (error) {
        result.errors++;
        this.logger.error(
          `assessment retention purge failed for submission ${row.id}: ` +
            `${(error as Error)?.message ?? error}`,
        );
      }
    }

    const expired = await this.db.query(EXPIRED_EXPORTS, [now]);
    for (const row of expired) {
      try {
        await deleteObject(row.output_object_key);
        await this.db.query(MARK_EXPORT_PURGED, [row.id, row.school_id]);
        result.filesDeleted++;
        result.exportsPurged++;
      } catch (error) {
        result.errors++;
        this.logger.error(
          `assessment retention export purge failed for export ${row.id}: ` +
            `${(error as Error)?.message ?? error}`,
        );
      }
    }
    return result;
  }

  private async submissionKeys(row: {
    id: string;
    school_id: string;
    assessment_id: string;
  }): Promise<string[]> {
    const assets = await this.db.query(SUBMISSION_ASSETS, [
      row.school_id,
      row.assessment_id,
      row.id,
    ]);
    const pages = await this.db.query(SUBMISSION_PAGES, [
      row.school_id,
      row.assessment_id,
      row.id,
    ]);
    const calls = await this.db.query(SUBMISSION_PROVIDER_CALLS, [
      row.school_id,
      row.assessment_id,
      row.id,
    ]);
    const keys = new Set<string>();
    for (const asset of assets) {
      if (asset.staging_key) keys.add(asset.staging_key);
      if (asset.sealed_key) keys.add(asset.sealed_key);
    }
    for (const page of pages) {
      if (page.analysis_object_key) keys.add(page.analysis_object_key);
      if (page.id)
        keys.add(analysisSourceKey(row.school_id, row.assessment_id, page.id));
    }
    for (const call of calls) {
      if (call.response_object_key) keys.add(call.response_object_key);
    }
    return [...keys];
  }
}
