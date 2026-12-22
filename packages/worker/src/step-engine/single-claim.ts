import { and, asc, desc, eq, isNull, ne } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  claimResumeSchema,
  type ClaimDeferredUnit,
  type SprintClaimAdmission,
} from '@haive/shared/task-claims';
import type { StepContext } from './step-definition.js';
import { isFixRound } from './steps/workflow/_fix-loop.js';

const SPEC_UNIT_CHARS = 16_000;

type TaskStepRow = typeof schema.taskSteps.$inferSelect;

export type SingleClaimOutcome =
  | { kind: 'implement' }
  | { kind: 'adjust'; description: string; estimatedFiles: string[] }
  | { kind: 'supplied' }
  | { kind: 'undelivered'; reason: string };

async function loadPlanner(ctx: StepContext) {
  const planner = await ctx.db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      eq(schema.taskSteps.stepId, '06b-sprint-planning'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
  });
  const admission = (planner?.output as { claimAdmission?: SprintClaimAdmission } | null)
    ?.claimAdmission;
  return planner && admission ? { planner, admission } : null;
}

/** What the released claim parks of the current plan decided for a single-agent unit.
 * An adjusted scope holds for the whole plan; a drop only for the step pass that
 * waited, so a Retry implements the work. */
export async function readSingleClaimOutcome(ctx: StepContext): Promise<SingleClaimOutcome> {
  // Only the step runner gives a pass a generation, and only such a pass can have waited on a
  // claim. Without this a frozen benchmark preparation would meet a read its pack never recorded.
  if (ctx.rerunGeneration == null) return { kind: 'implement' };
  const plan = await loadPlanner(ctx);
  if (!plan) return { kind: 'implement' };
  const parks = await ctx.db
    .select()
    .from(schema.taskClaimParks)
    .where(
      and(
        eq(schema.taskClaimParks.waiterTaskId, ctx.taskId),
        eq(schema.taskClaimParks.planningGeneration, plan.admission.planningGeneration),
        eq(schema.taskClaimParks.state, 'released'),
      ),
    )
    .orderBy(asc(schema.taskClaimParks.waitStartedAt));
  let outcome: SingleClaimOutcome = { kind: 'implement' };
  for (const park of parks) {
    const parsed = claimResumeSchema.safeParse(park.resumeState);
    if (!parsed.success) continue;
    const journal = parsed.data;
    if (
      !journal.applied ||
      journal.source.plannerStepId !== plan.planner.id ||
      !journal.units.some((u) => u.kind === 'single' && u.key === 'spec')
    )
      continue;
    const decision = journal.revisit.decision?.decisions.find((d) => d.unitKey === 'spec');
    if (decision?.action === 'adjust') {
      outcome = {
        kind: 'adjust',
        description: decision.description,
        estimatedFiles: decision.estimatedFiles,
      };
    } else if (
      decision?.action === 'drop' &&
      park.taskStepId === ctx.taskStepId &&
      journal.source.stepGeneration === ctx.rerunGeneration
    ) {
      if (decision.disposition === 'undelivered')
        outcome = { kind: 'undelivered', reason: decision.reason };
      else if (journal.merge.status === 'merged') outcome = { kind: 'supplied' };
    }
  }
  return outcome;
}

/** The deferred unit of a single-agent plan that must wait before its implementation
 * run is dispatched, or null when the step may go ahead. */
export async function singleClaimBlock(
  ctx: StepContext,
  row: TaskStepRow,
  detected: unknown,
): Promise<ClaimDeferredUnit[] | null> {
  if (await isFixRound(ctx)) return null;
  // A pass that already dispatched keeps its run: parking would strand or repeat it.
  if ((row.detectOutput as { implementationStarted?: boolean } | null)?.implementationStarted)
    return null;
  const run = await ctx.db.query.cliInvocations.findFirst({
    where: and(
      eq(schema.cliInvocations.taskStepId, row.id),
      isNull(schema.cliInvocations.consumedAt),
      isNull(schema.cliInvocations.supersededAt),
      ne(schema.cliInvocations.mode, 'agent_mining'),
    ),
    columns: { id: true },
  });
  if (run) return null;
  const plan = await loadPlanner(ctx);
  if (!plan) return null;
  const { planner, admission } = plan;
  if (
    planner.status !== 'done' ||
    admission.version !== 1 ||
    admission.state !== 'verified' ||
    !admission.claimWritten ||
    admission.sourceGeneration !== planner.rerunGeneration
  )
    return null;
  const unit = admission.units.find((u) => u.kind === 'single' && u.key === 'spec');
  if (!unit) return null;
  const edge = await ctx.db.query.taskClaimDependencies.findFirst({
    where: and(
      eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId),
      eq(schema.taskClaimDependencies.planningGeneration, admission.planningGeneration),
      eq(schema.taskClaimDependencies.unitKind, 'single'),
      eq(schema.taskClaimDependencies.unitKey, 'spec'),
      eq(schema.taskClaimDependencies.state, 'unresolved'),
    ),
    columns: { waiterTaskId: true },
  });
  if (!edge) return null;
  const outcome = await readSingleClaimOutcome(ctx);
  const spec = (detected as { spec?: string } | null)?.spec ?? '';
  const scope =
    outcome.kind === 'adjust'
      ? outcome
      : {
          description:
            spec.length > SPEC_UNIT_CHARS
              ? `${spec.slice(0, SPEC_UNIT_CHARS)}\n[spec truncated]`
              : spec,
          estimatedFiles: unit.files,
        };
  return [
    {
      kind: 'single',
      key: 'spec',
      description: scope.description,
      estimatedFiles: scope.estimatedFiles,
    },
  ];
}
