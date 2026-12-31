import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { lockStepRows, schema, type Database, type DbTx } from '@haive/database';
import type { ClaimDeferredUnit, SprintClaimAdmission } from '@haive/shared/task-claims';
import { StepSupersededError, taskWriteTarget } from './step-ownership.js';
import type { StepContext } from './step-definition.js';

type Issue = typeof schema.taskDagIssues.$inferSelect;
type Level = typeof schema.taskDagLevels.$inferSelect;
type Plan = typeof schema.taskDagPlans.$inferSelect;
type Step = typeof schema.taskSteps.$inferSelect;

// The journal survives epoch takeover and explicit issue Retry. Replanning replaces
// the plan itself; source identity additionally refuses a stale 06b generation.
const batchSchema = z
  .object({
    version: z.literal(1),
    stepRowId: z.string(),
    plannerStepId: z.string(),
    plannerGeneration: z.number().int().nonnegative(),
    planningGeneration: z.string(),
    levelId: z.string().nullable(),
    issueIds: z.array(z.string()),
    settledIssueIds: z.array(z.string()),
  })
  .strict();
export type DagClaimBatch = z.infer<typeof batchSchema>;

/** A committed batch owns the executor choice until this plan is replaced. */
export async function hasPersistedClaimBatch(ctx: StepContext): Promise<boolean> {
  const plan = await ctx.db.query.taskDagPlans.findFirst({
    where: eq(schema.taskDagPlans.taskId, ctx.taskId),
    columns: { taskStepId: true, executionBatch: true },
  });
  const parsed = batchSchema.safeParse(plan?.executionBatch);
  return (
    parsed.success &&
    parsed.data.stepRowId === ctx.taskStepId &&
    parsed.data.plannerStepId === plan?.taskStepId
  );
}

function continuesBatch(plan: Plan, batch: DagClaimBatch): boolean {
  const prior = batchSchema.safeParse(plan.executionBatch);
  return (
    prior.success &&
    prior.data.stepRowId === batch.stepRowId &&
    prior.data.plannerStepId === batch.plannerStepId &&
    prior.data.plannerGeneration === batch.plannerGeneration &&
    prior.data.planningGeneration === batch.planningGeneration
  );
}

/** Include only this persisted batch and any children a split adds to it. */
export function batchIssues(
  issues: Issue[],
  ids: readonly string[],
  throwIfCancelled?: () => void,
): Issue[] {
  const selected = new Set(ids);
  let changed = true;
  while (changed) {
    changed = false;
    for (const issue of issues) {
      throwIfCancelled?.();
      if (issue.parentIssueId && selected.has(issue.parentIssueId) && !selected.has(issue.id)) {
        selected.add(issue.id);
        changed = true;
      }
    }
  }
  return issues.filter((issue) => selected.has(issue.id));
}
const claimDrop = (issue: Issue) =>
  issue.resolution === 'supplied_by_holder' || issue.resolution === 'claim_undelivered';
// An off-path dispatch is already admitted. Never revisit an existing worktree
// or a paid invocation when parking is enabled while that work is in flight.
const admitted = (issue: Issue) => issue.worktreePath !== null || issue.cliInvocationId !== null;

/** Required journal and checkpoint writes share the same ownership transaction.
 * The ordered step batch comes before the plan row, as a Retry takes them, then the task. The
 * level write comes last: a late reset already holds step and task rows when it writes the level. */
export async function publishClaimBatch(
  db: Database,
  ctx: StepContext,
  current: Step,
  plan: Plan,
  batch: DagClaimBatch,
  work?: (tx: DbTx) => Promise<void>,
): Promise<void> {
  ctx.throwIfCancelled();
  await db.transaction(async (tx) => {
    await lockStepRows(
      tx,
      and(
        eq(schema.taskSteps.taskId, ctx.taskId),
        inArray(schema.taskSteps.id, [current.id, batch.plannerStepId]),
      ),
    );
    const [written] = await tx
      .update(schema.taskDagPlans)
      .set({ executionBatch: batch, updatedAt: new Date() })
      .where(
        and(
          eq(schema.taskDagPlans.id, plan.id),
          eq(schema.taskDagPlans.taskId, ctx.taskId),
          eq(schema.taskDagPlans.taskStepId, batch.plannerStepId),
        ),
      )
      .returning({ id: schema.taskDagPlans.id });
    if (!written) throw new StepSupersededError(current.id);
    const rows = await tx
      .select()
      .from(schema.taskSteps)
      .where(inArray(schema.taskSteps.id, [current.id, batch.plannerStepId]));
    const step = rows.find((row) => row.id === current.id);
    const source = rows.find((row) => row.id === batch.plannerStepId);
    const admission = (source?.output as { claimAdmission?: SprintClaimAdmission } | null)
      ?.claimAdmission;
    if (
      !step ||
      !['running', 'waiting_cli'].includes(step.status) ||
      step.taskId !== ctx.taskId ||
      step.round !== ctx.round ||
      step.round !== current.round ||
      step.rerunGeneration !== current.rerunGeneration ||
      source?.status !== 'done' ||
      source.taskId !== ctx.taskId ||
      source.rerunGeneration !== batch.plannerGeneration ||
      (admission != null &&
        (admission.planningGeneration !== batch.planningGeneration ||
          admission.sourceGeneration !== source.rerunGeneration)) ||
      (!continuesBatch(plan, batch) &&
        (!admission?.claimWritten || admission.state !== 'verified')) ||
      ctx.epoch == null ||
      ctx.taskStepId !== current.id ||
      ctx.rerunGeneration !== current.rerunGeneration
    )
      throw new StepSupersededError(current.id);
    const [task] = await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(
        and(
          taskWriteTarget(ctx.taskId, { epoch: ctx.epoch }, true),
          eq(schema.tasks.userId, ctx.userId),
          eq(schema.tasks.currentStepId, step.stepId),
          eq(schema.tasks.currentRound, step.round),
          isNull(schema.tasks.deadAt),
        ),
      )
      .for('share');
    if (!task) throw new StepSupersededError(current.id);
    if (work) await work(tx);
  });
}

export async function selectClaimBatch(
  db: Database,
  ctx: StepContext,
  current: Step,
  plan: Plan,
  levels: Level[],
): Promise<
  | { kind: 'batch'; batch: DagClaimBatch; level: Level }
  | { kind: 'checkpoint'; batch: DagClaimBatch; level: Level }
  | { kind: 'blocked'; units: ClaimDeferredUnit[] }
> {
  ctx.throwIfCancelled();
  const source = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, ctx.taskId),
      eq(schema.taskSteps.stepId, '06b-sprint-planning'),
    ),
    orderBy: [desc(schema.taskSteps.round)],
  });
  const admission = (source?.output as { claimAdmission?: SprintClaimAdmission } | null)
    ?.claimAdmission;
  const persisted = plan.executionBatch == null ? null : batchSchema.parse(plan.executionBatch);
  if (
    !source ||
    source.id !== plan.taskStepId ||
    source.status !== 'done' ||
    (!persisted &&
      (!admission ||
        admission.state !== 'verified' ||
        !admission.claimWritten ||
        admission.sourceGeneration !== source.rerunGeneration))
  )
    throw new Error(
      'DAG claim admission is unverified; repair or explicitly bypass before implementation',
    );
  let batch: DagClaimBatch =
    persisted == null
      ? {
          version: 1,
          stepRowId: current.id,
          plannerStepId: source.id,
          plannerGeneration: source.rerunGeneration,
          planningGeneration: admission!.planningGeneration,
          levelId: null,
          issueIds: [],
          settledIssueIds: [],
        }
      : persisted;
  if (
    batch.stepRowId !== current.id ||
    batch.plannerStepId !== source.id ||
    batch.plannerGeneration !== source.rerunGeneration ||
    (admission != null &&
      (batch.planningGeneration !== admission.planningGeneration ||
        admission.sourceGeneration !== source.rerunGeneration))
  )
    throw new StepSupersededError(current.id);
  const all = await db
    .select()
    .from(schema.taskDagIssues)
    .where(eq(schema.taskDagIssues.dagPlanId, plan.id));
  // A late Retry holds step/task rows already and leaves the batch journal alone.
  // Adopt its reopened rows here, under publishClaimBatch's fence.
  const reopened = new Set(
    all
      .filter((issue) => issue.outcome === 'pending' || issue.outcome === 'running')
      .map((issue) => issue.id),
  );
  const retained = batch.settledIssueIds.filter((id) => !reopened.has(id));
  if (retained.length !== batch.settledIssueIds.length) {
    batch = { ...batch, settledIssueIds: retained };
    await publishClaimBatch(db, ctx, current, plan, batch);
  }
  // Parking can be disabled while a batch is active. The original executor may
  // checkpoint that level before a later enable/restart; adopt its durable
  // checkpoint rather than replaying the old selection or rejecting recovery.
  const completedBatchLevel = levels.find((row) => row.id === batch.levelId);
  if (batch.issueIds.length && completedBatchLevel?.checkpointedAt != null) {
    batch = {
      ...batch,
      levelId: null,
      issueIds: [],
      settledIssueIds: [...new Set([...batch.settledIssueIds, ...batch.issueIds])],
    };
    await publishClaimBatch(db, ctx, current, plan, batch);
  }
  if (batch.issueIds.length) {
    const level = levels.find((row) => row.id === batch.levelId && row.checkpointedAt === null);
    const members = batchIssues(all, batch.issueIds, () => ctx.throwIfCancelled());
    if (
      !level ||
      batch.issueIds.some((id) => !all.some((issue) => issue.id === id)) ||
      members.some((issue) => issue.level !== level.level)
    )
      throw new Error('DAG batch no longer matches its logical level');
    const expanded = members.map((issue) => issue.id);
    if (expanded.length !== batch.issueIds.length) {
      batch = { ...batch, issueIds: expanded };
      await publishClaimBatch(db, ctx, current, plan, batch);
    }
    return { kind: 'batch', batch, level };
  }
  const settled = new Set(batch.settledIssueIds);
  for (const issue of all) {
    ctx.throwIfCancelled();
    if (
      claimDrop(issue) ||
      levels.some((level) => level.level === issue.level && level.checkpointedAt !== null)
    )
      settled.add(issue.id);
  }
  for (const level of levels.filter((row) => row.checkpointedAt === null)) {
    ctx.throwIfCancelled();
    if (all.filter((issue) => issue.level === level.level).every((issue) => settled.has(issue.id)))
      return { kind: 'checkpoint', batch, level };
  }
  // Only unresolved edges defer. Released, proceeded, bypassed and superseded
  // history never re-blocks work, display or wakeups (all use this same state).
  const dependencies = await db
    .select()
    .from(schema.taskClaimDependencies)
    .where(
      and(
        eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId),
        eq(schema.taskClaimDependencies.planningGeneration, batch.planningGeneration),
        eq(schema.taskClaimDependencies.unitKind, 'dag_issue'),
        eq(schema.taskClaimDependencies.state, 'unresolved'),
      ),
    );
  const deferred = new Set(dependencies.map((edge) => edge.unitKey));
  const byKey = new Map(all.map((issue) => [issue.issueKey, issue]));
  const dependencySettled = (issue: Issue, visited = new Set<string>()): boolean => {
    ctx.throwIfCancelled();
    if (visited.has(issue.id)) return false;
    if (!settled.has(issue.id)) return false;
    if (issue.resolution !== 'split') return true;
    const next = new Set(visited).add(issue.id);
    const children = all.filter((child) => child.parentIssueId === issue.id);
    return children.length > 0 && children.every((child) => dependencySettled(child, next));
  };
  const eligible = all.filter(
    (issue) =>
      !settled.has(issue.id) &&
      (!deferred.has(issue.issueKey) || admitted(issue)) &&
      ((issue.dependsOn ?? []) as string[]).every((key) => {
        const dependency = byKey.get(key);
        // Planning hints historically did not gate the level executor. Only a
        // real prerequisite in an earlier level can defer this issue.
        return !dependency || dependency.level >= issue.level || dependencySettled(dependency);
      }),
  );
  const level = levels.find(
    (row) => row.checkpointedAt === null && eligible.some((issue) => issue.level === row.level),
  );
  if (level) {
    batch = {
      ...batch,
      levelId: level.id,
      issueIds: eligible.filter((issue) => issue.level === level.level).map((issue) => issue.id),
    };
    await publishClaimBatch(db, ctx, current, plan, batch);
    return { kind: 'batch', batch, level };
  }
  const units = all
    .filter((issue) => !settled.has(issue.id) && deferred.has(issue.issueKey) && !admitted(issue))
    .map((issue): ClaimDeferredUnit => ({
      kind: 'dag_issue',
      key: issue.issueKey,
      description: issue.description ?? issue.title,
      estimatedFiles: issue.estimatedFiles ?? [],
    }));
  if (!units.length)
    throw new Error('DAG has unresolved internal dependencies and no eligible work');
  return { kind: 'blocked', units };
}

export async function settleClaimBatch(
  db: Database,
  ctx: StepContext,
  current: Step,
  plan: Plan,
  batch: DagClaimBatch,
  level: Level,
): Promise<boolean> {
  const all = await db
    .select()
    .from(schema.taskDagIssues)
    .where(eq(schema.taskDagIssues.dagPlanId, plan.id));
  const settled = new Set([...batch.settledIssueIds, ...batch.issueIds]);
  const complete = all
    .filter((issue) => issue.level === level.level)
    .every((issue) => settled.has(issue.id) || claimDrop(issue));
  await publishClaimBatch(
    db,
    ctx,
    current,
    plan,
    { ...batch, issueIds: [], levelId: null, settledIssueIds: [...settled] },
    async (tx) => {
      await tx
        .update(schema.taskDagLevels)
        .set({
          mergeState: (level.mergeState as { coderDispatched?: boolean } | null)?.coderDispatched
            ? { coderDispatched: true }
            : null,
          ...(complete ? { phase: 'checkpointed' as const, checkpointedAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.taskDagLevels.id, level.id));
    },
  );
  return complete;
}
