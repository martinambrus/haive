import { z } from 'zod';
import { gradeIdentitySchema, hashSchema, idSchema } from './contracts.js';
import type { ExperimentRow, GradeRow, RunRow } from './store.js';
import type { AdmissionLedgerRow, JudgeObservationRow } from './judge-store.js';

export const REPORT_LIMITS = Object.freeze({
  maxExperiments: 9,
  maxRows: 10000,
  maxBytes: 16 * 1024 * 1024,
  statementMs: 10000,
});
const document = z.record(z.string(), z.json());
export const reportSpecSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    axis: z.enum(['effort', 'model']),
    arms: z
      .array(z.uuid().transform((s) => s.toLowerCase()))
      .min(1)
      .max(8),
    pilotExperimentId: z
      .uuid()
      .transform((s) => s.toLowerCase())
      .nullable(),
    graderVersion: idSchema,
    keyHash: hashSchema.optional(),
    historicalGrades: z
      .array(gradeIdentitySchema.extend({ runId: z.uuid().transform((s) => s.toLowerCase()) }))
      .max(256)
      .default([]),
    floor: z.literal('pilot_range'),
    confidence: z.literal(0.95),
    retainedPlans: z
      .array(
        z.strictObject({
          experimentId: z.uuid().transform((s) => s.toLowerCase()),
          plan: document,
          composition: document.optional(),
        }),
      )
      .max(9)
      .default([]),
  })
  .superRefine((s, ctx) => {
    if (
      new Set(s.arms).size !== s.arms.length ||
      new Set(s.retainedPlans.map((p) => p.experimentId)).size !== s.retainedPlans.length ||
      new Set(s.historicalGrades.map((g) => g.runId)).size !== s.historicalGrades.length ||
      s.historicalGrades.some((g) => g.graderVersion !== s.graderVersion) ||
      s.retainedPlans.some(
        (p) => !s.arms.includes(p.experimentId) && p.experimentId !== s.pilotExperimentId,
      )
    )
      ctx.addIssue({ code: 'custom', message: 'Duplicate or unselected report identity' });
  });
export type ReportSpec = z.input<typeof reportSpecSchema>;
export type ParsedReportSpec = z.output<typeof reportSpecSchema>;
export type ReportSnapshot = {
  experiments: ExperimentRow[];
  runs: RunRow[];
  grades: GradeRow[];
  observations: JudgeObservationRow[];
  ledger: AdmissionLedgerRow[];
};
export type ReportCode =
  | 'report_spec_invalid'
  | 'report_limit'
  | 'experiment_missing'
  | 'snapshot_invalid'
  | 'grade_head_ambiguous'
  | 'historical_grade_missing';
export class ReportRefusal extends Error {
  constructor(readonly code: ReportCode) {
    super(code);
    this.name = 'ReportRefusal';
  }
}
export function parseReportSpec(value: unknown): ParsedReportSpec {
  const parsed = reportSpecSchema.safeParse(value);
  if (!parsed.success) throw new ReportRefusal('report_spec_invalid');
  return parsed.data;
}
export type ReportInterval = { lower: number; upper: number };
export type ReportMetric = { median: number | null; known: number; attempted: number };
export type ComparisonReason =
  | 'retained_plan_missing'
  | 'retained_plan_invalid'
  | 'composition_evidence_missing'
  | 'composition_evidence_invalid'
  | 'contestant_hash_unverified'
  | 'pack_mismatch'
  | 'build_mismatch'
  | 'judge_mismatch'
  | 'calibration_key_mismatch'
  | 'unit_mismatch'
  | 'model_mismatch'
  | 'cli_mismatch'
  | 'configuration_mismatch'
  | 'grade_key_mismatch'
  | 'grader_build_mismatch'
  | 'incomplete_arm'
  | 'pilot_incompatible';
