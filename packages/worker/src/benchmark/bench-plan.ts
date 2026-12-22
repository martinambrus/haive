import { z } from 'zod';
import {
  calibrationSourceSchema,
  type CalibrationSource,
  type JudgeExecutionProjection,
  admissionCapsSchema,
  admissionUsageSchema,
  experimentInputSchema,
  idSchema,
  snapshotSchema,
  type ExperimentInput,
  type PackManifest,
} from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { deterministicCaptureId } from './authored-inputs.js';
import { coversReservations } from './plan-budget.js';
import type { RuntimeDocument } from './runtime-document.js';
import type { PlannedJudgeSlot } from './judge-plan-slots.js';
import { buildCohort, CohortRefusal, type Cohort } from './cohort.js';

export { BENCH_COMMANDS } from './bench-names.js';

export type PlanRefusalCode =
  | 'invalid_input'
  | 'invalid_plan'
  | 'cohort_mismatch'
  | 'unit_unknown'
  | 'envelope_required'
  | 'unbounded_unacknowledged';

/** The code is the contract; the message is fixed display copy. */
export class PlanRefusal extends Error {
  constructor(readonly code: PlanRefusalCode) {
    super(`Plan refused: ${code}`);
    this.name = 'PlanRefusal';
  }
}

const UNBOUNDED = ['tokens', 'usd'] as const;

export const planInputSchema = z.strictObject({
  schemaVersion: z.literal(1),
  calibrationSource: calibrationSourceSchema.optional(),
  cohort: z.unknown(),
  providerRef: idSchema,
  requestedModel: snapshotSchema.shape.requestedModel,
  effort: snapshotSchema.shape.effort,
  effortSource: snapshotSchema.shape.effortSource,
  cliVersion: snapshotSchema.shape.cliVersion,
  imageIdentity: snapshotSchema.shape.imageIdentity,
  providerSnapshot: snapshotSchema.shape.providerSnapshot,
  /** The experiment is the cohort's one unit; when given, the list must name exactly it. */
  units: z.array(idSchema).min(1).max(256).optional(),
  k: z.union([z.literal(2), z.literal(4)]),
  limits: z.strictObject({
    maxCalls: z.number().int().positive().safe(),
    wallMs: z.number().int().positive().safe(),
  }),
  admission: z.strictObject({
    aggregate: admissionCapsSchema,
    judge: admissionCapsSchema,
    contestantEnvelope: admissionUsageSchema,
    /** A null token or USD cap imposes no ceiling; it must be acknowledged by name. */
    allowUnbounded: z.array(z.enum(UNBOUNDED)).max(2).optional(),
  }),
});
export type PlanInput = z.infer<typeof planInputSchema>;

export type RuntimePlanBinding = {
  document: RuntimeDocument;
  judgeSlots: PlannedJudgeSlot[];
  judging: { context: string; seedRecipe: string };
  judgeExecution?: JudgeExecutionProjection;
  calibrationSource?: CalibrationSource;
};

export type BenchPlan = {
  schemaVersion: 1;
  pack: { packId: string; inputHash: string; keyHash: string };
  cohort: Cohort;
  cohortHash: string;
  providerRef: string;
  graderVersion: string;
  k: 2 | 4;
  limits: { maxCalls: number; wallMs: number };
  admission: {
    aggregate: PlanInput['admission']['aggregate'];
    judge: PlanInput['admission']['judge'];
    contestantEnvelope: PlanInput['admission']['contestantEnvelope'];
    allowUnbounded: ('tokens' | 'usd')[];
  };
  calibrationSource?: CalibrationSource;
  runtime?: RuntimeDocument;
  judgeSlots?: PlannedJudgeSlot[];
  judging?: RuntimePlanBinding['judging'];
  cells: NonNullable<ExperimentInput['policy']['cells']>;
  slots: { id: string; cellId: string; phase: 'primary' | 'extra'; runIndex: number }[];
};

export function parsePlanInput(value: unknown): PlanInput {
  const parsed = planInputSchema.safeParse(value);
  if (!parsed.success) throw new PlanRefusal('invalid_input');
  return parsed.data;
}

export function buildPlan(
  manifest: PackManifest,
  rawInput: unknown,
  runtime?: RuntimePlanBinding,
): { plan: BenchPlan; planHash: string; experimentInput: ExperimentInput } {
  const input = parsePlanInput(rawInput);
  if (
    input.calibrationSource &&
    (!runtime?.calibrationSource ||
      canonicalJson(input.calibrationSource) !== canonicalJson(runtime.calibrationSource))
  )
    throw new PlanRefusal('invalid_plan');
  let built: { cohort: Cohort; hash: string };
  try {
    built = buildCohort(input.cohort);
  } catch (error) {
    if (error instanceof CohortRefusal) throw new PlanRefusal('invalid_input');
    throw error;
  }
  const { cohort } = built;
  const pack = {
    packId: manifest.packId,
    inputHash: manifest.inputHash,
    keyHash: manifest.keyHash,
  };
  if (canonicalJson(cohort.pack) !== canonicalJson(pack)) throw new PlanRefusal('cohort_mismatch');

  const unitId = cohort.fixture.unitId;
  if (input.units && (input.units.length !== 1 || input.units[0] !== unitId))
    throw new PlanRefusal('cohort_mismatch');
  const selected = manifest.inputs.fixtures.filter((f) => f.unitId === unitId);
  const fixture = selected[0];
  if (!fixture) throw new PlanRefusal('unit_unknown');
  const bound = {
    fixture: {
      unitId: fixture.unitId,
      stepId: fixture.stepId,
      shape: fixture.shape,
      agentId: fixture.agentId,
      seat: fixture.seat,
      fixtureHash: sha256(canonicalJson(fixture)),
    },
    sourcePromptHash: fixture.sourcePrompt.sha256,
    finalPromptHash: fixture.finalPrompt.sha256,
  };
  if (
    canonicalJson(cohort.fixture) !== canonicalJson(bound.fixture) ||
    cohort.portable.sourcePromptHash !== bound.sourcePromptHash ||
    cohort.portable.finalPromptHash !== bound.finalPromptHash
  )
    throw new PlanRefusal('cohort_mismatch');

  const allow = new Set(input.admission.allowUnbounded ?? []);
  const { aggregate, judge, contestantEnvelope } = input.admission;
  for (const key of UNBOUNDED) {
    if (aggregate[key] !== null && contestantEnvelope[key] === null)
      throw new PlanRefusal('envelope_required');
    if ((aggregate[key] === null || (judge.calls > 0 && judge[key] === null)) && !allow.has(key))
      throw new PlanRefusal('unbounded_unacknowledged');
  }

  const cells: BenchPlan['cells'] = selected.map((f) => ({
    id: f.unitId,
    snapshot: {
      stepId: f.stepId,
      fixtureId: f.unitId,
      unitId: f.unitId,
      agentId: f.agentId,
      seat: f.seat,
      build: cohort.producer.build,
      sourceHash: f.stepSourceHash,
      sourcePromptHash: f.sourcePrompt.sha256,
      finalPromptHash: f.finalPrompt.sha256,
      fixtureHash: sha256(canonicalJson(f)),
      providerSnapshot: input.providerSnapshot,
      requestedModel: input.requestedModel,
      effort: input.effort,
      effortSource: input.effortSource,
      cliVersion: input.cliVersion,
      imageIdentity: input.imageIdentity,
    },
  }));
  const slots: BenchPlan['slots'] = cells.flatMap((cell) =>
    Array.from({ length: input.k }, (_, runIndex) => {
      const phase = runIndex < 2 ? ('primary' as const) : ('extra' as const);
      return {
        id: deterministicCaptureId(manifest.packId, 'slot', `${cell.id}|${phase}|${runIndex}`),
        cellId: cell.id,
        phase,
        runIndex,
      };
    }),
  );
  // the experiment schema bounds slots by limits.maxCalls only; an uncovered slot would die mid-run
  if (aggregate.calls < slots.length) throw new PlanRefusal('invalid_plan');

  if (runtime) {
    if (!cohort.images.retrieval || !cohort.compositionHash) throw new PlanRefusal('invalid_plan');
    const judges = runtime.judgeSlots;
    if (judge.calls < judges.length || aggregate.calls < slots.length + judges.length)
      throw new PlanRefusal('invalid_plan');
    for (const key of UNBOUNDED) {
      const judgeCosts = judges.map((s) => s.envelope[key]);
      const allCosts = [...judgeCosts, ...slots.map(() => contestantEnvelope[key])];
      if (
        !coversReservations(judge[key], judgeCosts) ||
        !coversReservations(aggregate[key], allCosts)
      )
        throw new PlanRefusal('invalid_plan');
    }
  }

  const plan: BenchPlan = {
    schemaVersion: 1,
    ...(runtime?.calibrationSource ? { calibrationSource: runtime.calibrationSource } : {}),
    pack,
    cohort,
    cohortHash: built.hash,
    providerRef: input.providerRef,
    graderVersion: GRADER_VERSION,
    k: input.k,
    limits: input.limits,
    admission: { aggregate, judge, contestantEnvelope, allowUnbounded: [...allow].sort() },
    cells,
    slots,
    ...(runtime
      ? { runtime: runtime.document, judgeSlots: runtime.judgeSlots, judging: runtime.judging }
      : {}),
  };
  const planHash = sha256(canonicalJson(plan));
  const experimentInput: ExperimentInput = {
    ...pack,
    cohort: JSON.parse(canonicalJson(cohort)) as Record<string, never>,
    policy: {
      ...(runtime?.judgeExecution ? { judgeExecution: runtime.judgeExecution } : {}),
      ...(runtime?.calibrationSource ? { calibrationSource: runtime.calibrationSource } : {}),
      cells,
      slots,
      limits: input.limits,
      graderVersion: GRADER_VERSION,
      admission: {
        schemaVersion: 1,
        planHash,
        aggregate,
        judge,
        contestantEnvelope,
        judgeSlots: runtime?.judgeSlots ?? [],
      },
    },
  };
  if (!experimentInputSchema.safeParse(experimentInput).success)
    throw new PlanRefusal('invalid_plan');
  return { plan, planHash, experimentInput };
}
