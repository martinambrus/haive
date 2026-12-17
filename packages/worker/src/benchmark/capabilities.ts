import { z } from 'zod';
import { STEP_ROLES } from '@haive/shared/step-outputs';

/** The physical host implementation step a benchmark unit measures; never the fix-loop routing default. */
export const IMPLEMENTATION_UNIT_STEP_ID = '07-phase-2-implement' as const;

export const benchmarkStepSchema = z.enum([
  '00-triage',
  '01-plan-build',
  STEP_ROLES.codeReview,
  IMPLEMENTATION_UNIT_STEP_ID,
]);
export type BenchmarkStep = z.infer<typeof benchmarkStepSchema>;

const detectionSchemas = {
  '00-triage': z.object({
    title: z.string(),
    description: z.string(),
    heuristicPath: z.enum(['full_workflow', 'quick_bugfix', 'plan_tasklist']),
    heuristicReason: z.string(),
    repositoryId: z.string().nullable(),
    fromPlanChat: z.boolean(),
  }),
  '01-plan-build': z.object({
    mode: z.enum(['from_repo', 'from_md', 'greenfield']),
    repositoryId: z.string().nullable(),
    existingNodeCount: z.number().int().nonnegative(),
    hasRoot: z.boolean(),
    kbFiles: z.array(z.string()),
    brief: z.string(),
    repoName: z.string(),
  }),
  [IMPLEMENTATION_UNIT_STEP_ID]: z.object({
    specSummary: z.string(),
    spec: z.string(),
    specView: z.string(),
    sandboxWorkspacePath: z.string(),
    gateFeedback: z.string(),
    fixContext: z.null(),
    fixIsHuman: z.boolean(),
    fixMarked: z.boolean(),
    fixGuidance: z.string(),
    sameCheckRepeat: z.null(),
    priorFixContext: z.string(),
    round: z.literal(0),
    planImpact: z.string(),
    browserTesting: z.literal(false),
  }),
  [STEP_ROLES.codeReview]: z.object({
    spec: z.string(),
    implementationFiles: z.object({
      files: z.array(z.string()),
      total: z.number().int().nonnegative(),
      truncated: z.boolean(),
    }),
    debtBlock: z.string(),
    level: z.enum(['none', 'poc', 'standard', 'enterprise']),
    promptDefectCapture: z.boolean(),
    reviewDimensionIds: z.array(z.string()),
  }),
};

export interface BenchmarkSlotIdentity {
  stepId: string;
  shape: string;
  agentId: string | null;
  seat: string | null;
}

/** Identity-only half of the unit contract: the refusal text, or null when the identity is valid. */
function identityError(unit: BenchmarkSlotIdentity): string | null {
  if (unit.stepId === '01-plan-build') {
    if (
      unit.shape !== 'mining' ||
      unit.seat !== 'expand' ||
      !/^plan-expand-[a-f0-9-]{36}-p1$/.test(unit.agentId ?? '')
    )
      return 'Benchmark requires the named first expansion seat';
  } else if (unit.stepId === STEP_ROLES.codeReview) {
    if (
      unit.shape !== 'mining' ||
      unit.agentId !== 'peer-reviewer' ||
      unit.seat !== 'peer-reviewer'
    )
      return 'Benchmark requires only the peer reviewer';
  } else if (unit.shape !== 'llm' || unit.agentId !== null || unit.seat !== null) {
    return 'Benchmark singleton cannot select an agent or seat';
  }
  return null;
}

export const hasBenchmarkIdentity = (unit: BenchmarkSlotIdentity): boolean =>
  identityError(unit) === null;

/**
 * A manifest slot of an agent-bearing step (plan expansion, peer review) whose identity is not
 * valid yet is an uncaptured placeholder. A singleton step never has one: its only valid
 * identity is fixed, so any other value is a defect, not a placeholder.
 */
export const isUncapturedSlot = (unit: BenchmarkSlotIdentity): boolean =>
  (unit.stepId === '01-plan-build' || unit.stepId === STEP_ROLES.codeReview) &&
  !hasBenchmarkIdentity(unit);

/** One authored unit, never a workflow, a retry, or an entire mining wave. */
export function assertBenchmarkUnit(
  unit: {
    stepId: string;
    shape: string;
    agentId: string | null;
    seat: string | null;
  },
  detected: Record<string, unknown>,
  round = 0,
): asserts unit is typeof unit & { stepId: BenchmarkStep } {
  const stepId = benchmarkStepSchema.parse(unit.stepId);
  if (
    round !== 0 ||
    (detected.round !== undefined && detected.round !== 0) ||
    detected.fixContext ||
    detected.browserTesting === true
  )
    throw new Error('Benchmark v1 requires an initial pass without runtime/browser');
  detectionSchemas[stepId].parse(detected);
  const refusal = identityError(unit);
  if (refusal) throw new Error(refusal);
}
