/**
 * Provider-call cost reports (per assessment and school-wide).
 */
import { summarizeCost, type CostCall } from '../domain/cost-report';
import { In, Raw } from 'typeorm';
import * as E from '../entities/assessment.entities';
import {
  isValidIsoDayRange,
  vnDayRangeWhere,
} from '../../../common/utils/date-range.util';
import { School } from '../../school/entities';
import { assessmentError } from '../domain/assessment.policy';
import { AssessmentUseCase } from './assessment-usecase';

/** Raw provider-call row (snake_case, bigint as string) to the cost policy shape. */
function costCall(r: any): CostCall {
  const num = (v: unknown) =>
    v === null || v === undefined ? null : Number(v);
  return {
    ...(r.calls !== undefined ? { count: Number(r.calls) } : {}),
    state: r.state,
    purpose: r.purpose,
    provider: r.provider,
    modelRequested: r.model_requested,
    attemptNumber: Number(r.attempt_number),
    inputUsage: r.input_usage,
    outputUsage: r.output_usage,
    reservedCostMicros: num(r.reserved_cost_micros) ?? 0,
    actualCostMicros: num(r.actual_cost_micros),
  };
}

export class AssessmentCostService extends AssessmentUseCase {
  /** Tokens and micro-USD spent on this assessment, retries included (design §3). */
  async costReport(actor: number, id: string) {
    const a = await this.core.getAssessment(actor, id);
    const rows: any[] = await this.db.manager.query(
      `SELECT c.state,c.purpose,c.provider,c.model_requested,c.attempt_number,
              c.input_usage,c.output_usage,c.reserved_cost_micros,
              c.actual_cost_micros,j.stage
         FROM school_assessment_provider_calls c
         JOIN school_assessment_jobs j
           ON j.id=c.job_id AND j.school_id=c.school_id
        WHERE j.school_id=$1 AND j.assessment_id=$2`,
      [a.schoolId, a.id],
    );
    const finalized = await this.db.manager.count(E.AssessmentPublication, {
      where: { schoolId: a.schoolId, assessmentId: a.id, state: 'active' },
    });
    const calls = rows.map(costCall);
    const byStage = new Map<string, CostCall[]>();
    rows.forEach((r, i) => {
      if (!byStage.has(r.stage)) byStage.set(r.stage, []);
      byStage.get(r.stage)!.push(calls[i]);
    });
    const { byPurpose, byModel, retries, byState, ...total } = summarizeCost(
      calls,
      finalized,
    );
    return {
      assessmentId: a.id,
      ...total,
      retries,
      byState,
      byPurpose,
      byModel,
      byStage: [...byStage].map(([stage, list]) => {
        const t = summarizeCost(list);
        return {
          stage,
          calls: t.calls,
          inputTokens: t.inputTokens,
          outputTokens: t.outputTokens,
          knownCostMicros: t.knownCostMicros,
          unknownCostCalls: t.unknownCostCalls,
        };
      }),
    };
  }
  /**
   * School-wide spend per local day (Asia/Ho_Chi_Minh, the budget window the
   * worker enforces) and per assessment, for principals and operations.
   */
  /**
   * School-wide spend per local day (Asia/Ho_Chi_Minh, the budget window the
   * worker enforces) and per assessment, for principals and operations.
   */
  async schoolCostSummary(actor: number, from: string, to: string) {
    if (!isValidIsoDayRange(from, to, 92))
      assessmentError(
        'ASSESSMENT_INVALID_INPUT',
        'from/to must be valid YYYY-MM-DD calendar dates at most 92 days apart',
      );
    const schoolId = await this.schools.resolveSchoolIdForUser(actor);
    const tok = (col: string) =>
      `jsonb_build_object('tokens', COALESCE(sum(CASE WHEN jsonb_typeof(${col}->'tokens')='number'
        AND (${col}->>'tokens')::numeric > 0 THEN (${col}->>'tokens')::bigint END),0)::bigint)`;
    const rows: any[] = await this.db.manager.query(
      `SELECT count(*)::int AS calls,
              c.state,c.purpose,c.provider,c.model_requested,
              CASE WHEN c.attempt_number > 1 THEN 2 ELSE 1 END AS attempt_number,
              ${tok('c.input_usage')} AS input_usage,
              ${tok('c.output_usage')} AS output_usage,
              COALESCE(sum(c.reserved_cost_micros),0)::bigint AS reserved_cost_micros,
              sum(c.actual_cost_micros)::bigint AS actual_cost_micros,
              j.assessment_id,
              to_char((c.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,'YYYY-MM-DD') AS day
         FROM school_assessment_provider_calls c
         JOIN school_assessment_jobs j
           ON j.id=c.job_id AND j.school_id=c.school_id
        WHERE c.school_id=$1
          AND ${vnDayRangeWhere('c.created_at', '$2', '$3')}
        GROUP BY 2, 3, 4, 5, 6, 11, 12, (c.actual_cost_micros IS NOT NULL)`,
      [schoolId, from, to],
    );
    const group = (key: (r: any) => string) => {
      const out = new Map<string, CostCall[]>();
      for (const r of rows) {
        const k = key(r);
        if (!out.has(k)) out.set(k, []);
        out.get(k)!.push(costCall(r));
      }
      return out;
    };
    const brief = (calls: CostCall[], finalized = 0) => {
      const t = summarizeCost(calls, finalized);
      return {
        calls: t.calls,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        knownCostMicros: t.knownCostMicros,
        knownCostUsd: t.knownCostUsd,
        unknownCostCalls: t.unknownCostCalls,
        upperBoundCostMicros: t.upperBoundCostMicros,
        knownCostPerFinalizedMicros: t.knownCostPerFinalizedMicros,
      };
    };
    const perAssessment = group((r) => r.assessment_id);
    const ids = [...perAssessment.keys()];
    const assessments = ids.length
      ? await this.db.manager.find(E.Assessment, {
          select: { id: true, title: true, classId: true, subjectId: true },
          where: { schoolId, id: In(ids) },
        })
      : [];
    const finalized: { assessment_id: string; n: number }[] = ids.length
      ? await this.db.manager.query(
          `SELECT assessment_id,count(*)::int AS n
             FROM school_assessment_publications
            WHERE school_id=$1 AND state='active' AND assessment_id=ANY($2::uuid[])
              AND ${vnDayRangeWhere('finalized_at', '$3', '$4')}
            GROUP BY assessment_id`,
          [schoolId, ids, from, to],
        )
      : [];
    const done = new Map(finalized.map((x) => [x.assessment_id, x.n]));
    const meta = new Map(assessments.map((x) => [x.id, x]));
    const { byPurpose, byModel, retries, byState, ...total } = summarizeCost(
      rows.map(costCall),
      [...done.values()].reduce((n, x) => n + x, 0),
    );
    return {
      from,
      to,
      timeZone: 'Asia/Ho_Chi_Minh',
      ...total,
      retries,
      byState,
      byPurpose,
      byModel,
      byDay: [...group((r) => r.day)]
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([d, calls]) => ({ day: d, ...brief(calls) })),
      byAssessment: [...perAssessment]
        .map(([assessmentId, calls]) => ({
          assessmentId,
          title: meta.get(assessmentId)?.title ?? null,
          classId: meta.get(assessmentId)?.classId ?? null,
          subjectId: meta.get(assessmentId)?.subjectId ?? null,
          finalizedSubmissions: done.get(assessmentId) ?? 0,
          ...brief(calls, done.get(assessmentId) ?? 0),
        }))
        .sort((x, y) => y.knownCostMicros - x.knownCostMicros),
    };
  }
}
