import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import * as schema from './schema/index.js';
import type { Database } from './index.js';

// Transaction handle type (the callback arg of Database.transaction), so both retry
// reset sites can run this inside their existing transaction and keep the whole reset
// atomic. A full Database is also assignable, so callers may pass either.
type DbHandle = Parameters<Parameters<Database['transaction']>[0]>[0];

/** A plan that has journalled a claim batch keeps partial mode whatever the switches say now, as
 *  the executor does, so a Retry has to reset in that mode too. */
export async function hasDagBatchJournal(
  db: Database | DbHandle,
  taskId: string,
): Promise<boolean> {
  const plan = await db.query.taskDagPlans.findFirst({
    where: eq(schema.taskDagPlans.taskId, taskId),
    columns: { executionBatch: true },
  });
  return plan?.executionBatch != null;
}

/** An issue is a stuck-failed state a retry should re-attempt iff review/escalation gave
 *  up on it (`resolution = 'failed_unrecoverable'`, whatever its outcome — a review-failed
 *  issue codes fine but is blocked), OR the coder failed before any resolution was recorded
 *  (`outcome = 'failed_unrecoverable'` with no resolution yet). Every DELIBERATE terminal
 *  resolution is thereby left alone: re-running a `split` parent would re-dispatch a coder
 *  for an issue already superseded by its child sub-issues, and an `approved` /
 *  `completed_with_debt` / `skipped` issue is done. */
const isStuckFailed = or(
  eq(schema.taskDagIssues.resolution, 'failed_unrecoverable'),
  and(
    eq(schema.taskDagIssues.outcome, 'failed_unrecoverable'),
    isNull(schema.taskDagIssues.resolution),
  ),
);

/**
 * DAG-aware half of a 06c-dag-execute Retry. Both reset sites (the API retry handler and
 * the worker `resetStepAndDownstream`) reset `task_steps` and supersede `cli_invocations`
 * but leave `task_dag_issues` untouched, so `resolveDagPhase` re-derives the SAME failed
 * state on re-run and the step re-wedges with the identical "DAG ... failure" error. This
 * resets the current (active batch, otherwise lowest non-checkpointed) level's failures back to
 * `pending` so step (B) re-dispatches them from a clean slate.
 *
 * Scope is deliberately narrow:
 *  - only the current level — checkpointed levels keep their merged work (a full "redo the
 *    whole DAG" is explicitly out of scope);
 *  - only issues that are `failed_unrecoverable` (by outcome, i.e. the coder failed, or by
 *    resolution, i.e. review/escalation gave up) with no deliberate terminal resolution —
 *    a `split` parent, an accepted-with-debt issue, a skipped issue and a merged issue are
 *    all left as-is;
 *  - the reset clears BOTH transient re-dispatch budgets (coder `infraRetries` and
 *    `reviewInfraRetries`) and every review /
 *    escalation / merge field so the re-attempt starts fresh, but KEEPS the worktree
 *    (path/branch) to reuse it, mirroring the in-executor transient re-dispatch;
 *  - it DELETES the reset issues' `dag_agent_runs`: a stale CONSUMED reviewer run makes
 *    `resolveReviewPhase` skip the re-attempted issue without spawning a fresh reviewer
 *    (dag-executor "latest.consumedAt -> continue"), which would silently wedge review;
 *  - it clears the current level's transient `mergeState` (active conflict / in-flight fix
 *    invocation / conflict-retry counters) so the level re-reaches merge with clean state.
 *    Durable per-issue merge status lives on the (preserved) merged issues.
 *
 * `cli_invocations` are intentionally NOT touched here — every DAG invocation is linked to
 * the 06c `task_steps` row via `taskStepId`, so the caller's existing invocation-supersede
 * already covers the killed/orphaned coders.
 *
 * A pre-dispatch refusal atomically checkpoints its remaining levels. Only an explicit user Retry whose reset set includes the recorded executor row
 * reopens those host-marked issues across levels and clears their old worktree paths;
 * earlier merged/checkpointed work remains intact.
 *
 * Without that explicit reset set, this only acts on a genuinely wedged (or
 * in-cascade) current level; checkpointed refusals stay intact under worker and
 * recovery resets. Returns 0 when there is no eligible issue.
 *
 * Pass the caller's transaction handle so the whole retry is one atomic unit. Returns the
 * number of issues reset. With partialClaims off the original projection and
 * level selection are retained; the batch journal is neither read nor written.
 * The caller takes the step rows first (every DAG writer does, a module's guarded write too).
 * A late caller holding step/task rows passes writeBatchJournal=false: it may
 * reopen issues, and executor adoption repairs the journal.
 */
export async function resetDagCurrentLevelForRetry(
  tx: DbHandle,
  taskId: string,
  partialClaims = false,
  writeBatchJournal = true,
  explicitRetryStepIds: readonly string[] = [],
): Promise<number> {
  const plan = await tx.query.taskDagPlans.findFirst({
    where: eq(schema.taskDagPlans.taskId, taskId),
    columns: partialClaims ? { id: true, executionBatch: true } : { id: true },
  });
  if (!plan) return 0; // not a DAG task

  // A partial DAG can be running a later independent level while an earlier
  // level waits on claims. Retry owns that active persisted batch, not the wait.
  const batch = partialClaims
    ? (plan as { executionBatch?: Record<string, unknown> | null }).executionBatch
    : null;
  const activeLevelId =
    batch &&
    Array.isArray(batch.issueIds) &&
    batch.issueIds.length > 0 &&
    typeof batch.levelId === 'string'
      ? batch.levelId
      : null;

  // Current level = the lowest level not yet checkpointed (mirrors resolveDagPhase's
  // `levels.find(l => l.checkpointedAt === null)` over an asc-ordered scan).
  const levelRows = await tx
    .select({
      id: schema.taskDagLevels.id,
      level: schema.taskDagLevels.level,
      mergeState: schema.taskDagLevels.mergeState,
    })
    .from(schema.taskDagLevels)
    .where(
      and(
        eq(schema.taskDagLevels.dagPlanId, plan.id),
        isNull(schema.taskDagLevels.checkpointedAt),
        activeLevelId ? eq(schema.taskDagLevels.id, activeLevelId) : undefined,
      ),
    )
    .orderBy(schema.taskDagLevels.level)
    .limit(1);
  let curLevel = levelRows[0];
  if (!curLevel && activeLevelId) {
    // A prior executor may have checkpointed the journalled level. Retry still
    // owns the lowest unfinished level even before batch adoption runs again.
    [curLevel] = await tx
      .select({
        id: schema.taskDagLevels.id,
        level: schema.taskDagLevels.level,
        mergeState: schema.taskDagLevels.mergeState,
      })
      .from(schema.taskDagLevels)
      .where(
        and(
          eq(schema.taskDagLevels.dagPlanId, plan.id),
          isNull(schema.taskDagLevels.checkpointedAt),
        ),
      )
      .orderBy(schema.taskDagLevels.level)
      .limit(1);
  }
  // The planner row is not the executor. Only the explicit user Retry reset set
  // can reopen a refusal, using the executor identity recorded with the verdict.
  const refusedLevels =
    explicitRetryStepIds.length > 0
      ? (
          await tx
            .select()
            .from(schema.taskDagLevels)
            .where(eq(schema.taskDagLevels.dagPlanId, plan.id))
        ).filter((l) =>
          explicitRetryStepIds.includes(
            (l.mergeState as { dispatchRefusedByStepId?: string } | null)
              ?.dispatchRefusedByStepId ?? '',
          ),
        )
      : [];
  const refused =
    refusedLevels.length > 0
      ? (
          await tx
            .select()
            .from(schema.taskDagIssues)
            .where(eq(schema.taskDagIssues.dagPlanId, plan.id))
        ).filter(
          (i) =>
            refusedLevels.some((l) => l.level === i.level) &&
            i.outcome === 'failed_unrecoverable' &&
            i.resolution === 'failed_unrecoverable' &&
            i.cliInvocationId === null &&
            i.mergeStatus === null &&
            i.mergedAt === null &&
            i.concerns?.startsWith('DAG_HOST_DISPATCH_REFUSED:') === true,
        )
      : [];
  // Ordinary current-level failures and authorized refusals are additive. A refusal
  // must never fall through the ordinary failure predicate on a worker reset.
  const ordinary = curLevel
    ? (
        await tx
          .select()
          .from(schema.taskDagIssues)
          .where(
            and(
              eq(schema.taskDagIssues.dagPlanId, plan.id),
              eq(schema.taskDagIssues.level, curLevel.level),
              isStuckFailed,
            ),
          )
      ).filter((i) => !i.concerns?.startsWith('DAG_HOST_DISPATCH_REFUSED:'))
    : [];
  const stuck = [...ordinary, ...refused];
  const ids = stuck.map((r) => r.id);
  if (ids.length === 0) return 0;

  const now = new Date();
  // A failure settled in a mixed logical level may have been journalled before
  // the claim park. Explicit Retry reopens it, so it must leave the settled set.
  if (writeBatchJournal && batch && Array.isArray(batch.settledIssueIds)) {
    await tx
      .update(schema.taskDagPlans)
      .set({
        executionBatch: {
          ...batch,
          settledIssueIds: batch.settledIssueIds.filter(
            (id: unknown) => typeof id === 'string' && !ids.includes(id),
          ),
        },
        updatedAt: now,
      })
      .where(eq(schema.taskDagPlans.id, plan.id));
  }
  await tx
    .update(schema.taskDagIssues)
    .set({
      outcome: 'pending',
      cliInvocationId: null,
      infraRetries: 0,
      reviewInfraRetries: 0,
      resolution: null,
      reviewStatus: null,
      innerIteration: 0,
      stuckCount: 0,
      reviewerVerdict: null,
      advisorInvocations: 0,
      lastAdvisorAction: null,
      retryContext: null,
      filesModified: [],
      debtItems: [],
      concerns: null,
      rawOutput: null,
      errorMessage: null,
      mergeStatus: null,
      mergedAt: null,
      mergeCommit: null,
      startedAt: null,
      endedAt: null,
      updatedAt: now,
    })
    .where(inArray(schema.taskDagIssues.id, ids));

  if (refused.length > 0)
    await tx
      .update(schema.taskDagIssues)
      .set({ worktreePath: null, sandboxWorktreePath: null, branchName: null })
      .where(
        inArray(
          schema.taskDagIssues.id,
          refused.map((i) => i.id),
        ),
      );

  // A settled batch's worktrees are usually removed although its level is still open (level
  // cleanup keeps a checkout it cannot prove this task created, or whose submodule history is
  // at risk). The executor creates only missing paths and adopts a kept one unless it is dirty
  // and this task has no record of it, so a reopened issue
  // must not keep the removed path.
  const settled: unknown[] = Array.isArray(batch?.settledIssueIds) ? batch.settledIssueIds : [];
  const removed = ids.filter((id) => settled.includes(id));
  if (removed.length > 0)
    await tx
      .update(schema.taskDagIssues)
      .set({ worktreePath: null, sandboxWorktreePath: null })
      .where(inArray(schema.taskDagIssues.id, removed));

  // Drop per-attempt agent history for the reset issues (see doc comment: a stale
  // consumed reviewer run would wedge the fresh review).
  await tx.delete(schema.dagAgentRuns).where(inArray(schema.dagAgentRuns.dagIssueId, ids));

  for (const level of new Set(refused.map((i) => i.level)))
    await tx
      .update(schema.taskDagLevels)
      .set({
        phase: 'pending',
        checkpointedAt: null,
        mergeState: null,
        updatedAt: now,
      })
      .where(
        and(eq(schema.taskDagLevels.dagPlanId, plan.id), eq(schema.taskDagLevels.level, level)),
      );

  // Clear the current level's transient merge cursor so a later re-merge starts clean.
  if (curLevel && ordinary.length > 0)
    await tx
      .update(schema.taskDagLevels)
      .set({
        phase: 'pending',
        mergeState: (curLevel.mergeState as { coderDispatched?: boolean } | null)?.coderDispatched
          ? { coderDispatched: true }
          : null,
        updatedAt: now,
      })
      .where(eq(schema.taskDagLevels.id, curLevel.id));

  return ids.length;
}
