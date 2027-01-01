import { invalidateDeliveries } from '@haive/shared/delivery-events';
import { knowledgeRetry } from '@haive/shared/knowledge-paths';
import { keepLegacyUploadImport } from '@haive/shared/legacy-upload-import';
import {
  assertClaimRevivalPrepared,
  supersedeClaimParks,
  claimParkingEnabled,
} from '@haive/shared/task-claims';
import { guardResetRows, parseExecutionContract } from '@haive/shared/modularity';
import { and, desc, eq, gt, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  isUniqueViolationOf,
  boundedLockWait,
  isLockNotAvailable,
  LATE_LOCK_WAIT_MS,
  lockStepRows,
  ONE_LIVE_UPGRADE_INDEX,
  schema,
  resetDagCurrentLevelForRetry,
  hasDagBatchJournal,
  CLOSED_GAP_INTO_IDLE_MS,
  type Database,
  type DbTx,
  mergeStateForReset,
} from '@haive/database';
import { computeFoldContribution } from '@haive/shared/timing';
import { isProviderOutage } from './cli-exec/failure-class.js';
import {
  admitReopen,
  withClaimRevival,
  NewWorkHeld,
  refuseRevive,
  RevivalBusy,
  type ReviveRefused,
} from './_revive-check.js';

// Reset a step + its downstream back to `pending` so the worker re-runs the step from
// detect. Used by the `revise` route (handleResult): a review step asks to re-run an
// earlier generator (e.g. 03c reject → re-mine 03b). Mirrors the API retry reset
// (packages/api/src/routes/tasks/steps.ts) but lives worker-side so the queue can drive
// it without an HTTP round-trip. Keep reset fields and the shared late-lock bound in
// sync. A late 55P03 maps to a worker hold here and to HTTP 503 in the API.

class EpochMovedOn extends Error {}
class ResumeClaimLost extends Error {}
class ReviveBlocked extends Error {
  constructor(readonly refusal: ReviveRefused) {
    super(refusal.reason);
  }
}

/** Reset `targetStepId` and every non-pending downstream row (same round) to `pending`,
 *  including pending rows with receipts or save decisions when an explicit rerun
 *  invalidates their inputs,
 *  superseding their open cli_invocations and dropping their agent minings. Deliberately
 *  does NOT touch task_events: append-only channels the target reads to revise (e.g. the
 *  biz-req rejection feedback) must survive the reset, exactly as across an API retry.
 *  Reset and guard-expansion locks stay in `round`; an owned handoff may also
 *  supply explicit heldStepIds to lock without resetting. Other fix-loop rounds
 *  are never disturbed. Ordinary pins keep main's exact lock/read sets. Bumps the
 *  task's orchestration epoch (like the API retry) so stale advance-step jobs no-op.
 *  With `expectedEpoch` it resets only while the task is still at that epoch, and answers
 *  `superseded`, having changed nothing, once a Retry or another reset moved it on.
 *  Returns the downstream-reset count + the new epoch, or null when no target row exists. */
export async function resetStepAndDownstream(
  db: Database | DbTx,
  taskId: string,
  targetStepId: string,
  round: number,
  expectedEpoch?: number,
  recovery = false,
  heldStepIds: readonly string[] = [],
  executionContract?: unknown,
  lateLockWaitMs = LATE_LOCK_WAIT_MS,
): Promise<{ downstreamReset: number; newEpoch: number } | 'superseded' | null> {
  const targetRows = await db
    .select()
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, targetStepId),
        eq(schema.taskSteps.round, round),
      ),
    )
    .limit(1);
  const target = targetRows[0];
  if (!target) return null;

  // Downstream by TRUE run order (run_seq = buildRunList position), NOT step_index —
  // a static per-workflow-type offset that is not run-monotonic once step families
  // interleave (env-replicate prelude in a workflow). Mirrors the API retry reset.
  // Fall back to step_index only for legacy rows with no run_seq.
  const targetSeq = target.runSeq;
  const downstream = await db
    .select()
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.round, round),
        targetSeq != null
          ? gt(schema.taskSteps.runSeq, targetSeq)
          : gt(schema.taskSteps.stepIndex, target.stepIndex),
      ),
    );
  const downstreamToReset = downstream
    .filter(
      (r) =>
        (r.status !== 'pending' && !(recovery && r.guardState != null && r.status === 'skipped')) ||
        // Save decisions are stored outside task_steps, without an apply receipt.
        // Resetting a pristine save row too is harmless and avoids a cross-table race.
        (!recovery &&
          ((r.stepId === '12-worktree-cleanup' && r.mergeResolveState != null) ||
            r.applyReceipt != null ||
            r.guardState != null ||
            r.claimWaitId != null ||
            r.stepId === '11g-save-database')),
    )
    .map((r) => r.id);
  const allStepIds = [target.id, ...downstreamToReset];

  // The immutable pin alone opts into wider guard invalidation. Ordinary tasks
  // retain the original lock footprint and held-row read.
  // Production callers pass their loaded pin. Direct callers may omit it.
  if (executionContract === undefined) {
    const [taskPin] = await db
      .select({ executionContract: schema.tasks.executionContract })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .limit(1);
    executionContract = taskPin?.executionContract;
  }
  const guarded =
    executionContract != null && parseExecutionContract(executionContract).guardedSpans.length > 0;

  // An unreadable config resets as before claim parking; a journalled plan stays partial either way.
  const partialClaims =
    (await claimParkingEnabled().catch(() => false)) || (await hasDagBatchJournal(db, taskId));
  let newEpoch = 0;
  let extraReset = 0;
  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      // Both halves of the step's spend: its own invocations AND the recap pass, whose
      // task_step_id is deliberately NULL. Without the second arm a re-run leaves the prior
      // recap's failure row live, and the step card keeps showing an error about a run that
      // has been replaced. Keep in sync with the API retry site.
      const sweepRuns = async () => {
        await tx
          .update(schema.cliInvocations)
          .set({ supersededAt: now })
          .where(
            and(
              or(
                inArray(schema.cliInvocations.taskStepId, allStepIds),
                inArray(schema.cliInvocations.summaryForStepId, allStepIds),
              ),
              isNull(schema.cliInvocations.supersededAt),
            ),
          );
        await tx
          .delete(schema.taskStepAgentMinings)
          .where(inArray(schema.taskStepAgentMinings.taskStepId, allStepIds));
      };
      await sweepRuns();
      // The rows the loop writes, in id order: the loop takes them in the order of an unordered read,
      // while the api's writers (a Stop, a repository delete) take theirs by id. After the sweeps,
      // since a pass holds a run and then wants its step row.
      // Guarded tasks additionally hold same-round forward rows, where a decision
      // could have landed after the pre-read. Never lock another round/upstream
      // row unless the owned handoff explicitly supplied it in heldStepIds.
      const resetScope = guarded
        ? and(
            eq(schema.taskSteps.taskId, taskId),
            eq(schema.taskSteps.round, round),
            targetSeq != null
              ? gte(schema.taskSteps.runSeq, targetSeq)
              : gte(schema.taskSteps.stepIndex, target.stepIndex),
          )
        : inArray(schema.taskSteps.id, [...allStepIds, ...heldStepIds]);
      const locked = await lockStepRows(
        tx,
        guarded && heldStepIds.length
          ? or(resetScope, inArray(schema.taskSteps.id, [...heldStepIds]))
          : resetScope,
      );
      // When this reset cascades through 06c-dag-execute, task_steps alone leaves the DAG's
      // task_dag_issues rows failed_unrecoverable, so resolveDagPhase re-derives the wedge and
      // the step re-halts with the identical error. Reset the current level's stuck issues too.
      // No-op when the task has no DAG / no stuck issue. After the batch, since every DAG writer
      // takes its step row first. Keep in sync with the API retry site.
      await resetDagCurrentLevelForRetry(tx, taskId, partialClaims);
      // Ordinary tasks use main's id-only reset read. Guarded tasks read their
      // task-scoped held batch; heldStepIds alone do not make a row resettable.
      const loaded = await tx
        .select()
        .from(schema.taskSteps)
        .where(
          guarded
            ? and(
                eq(schema.taskSteps.taskId, taskId),
                inArray(
                  schema.taskSteps.id,
                  locked.map((r) => r.id),
                ),
              )
            : inArray(schema.taskSteps.id, allStepIds),
        );
      const held = guardResetRows(
        loaded,
        loaded.filter((r) => allStepIds.includes(r.id)),
        recovery,
      );
      // Guard state may have been committed since the pre-lock downstream read.
      // An extra row can already have a run: bound its wait while we hold steps,
      // or roll this reset back instead of waiting indefinitely across lock tiers.
      const extraIds = held.filter((r) => !allStepIds.includes(r.id)).map((r) => r.id);
      if (extraIds.length) {
        try {
          await boundedLockWait(
            tx,
            async () => {
              await tx
                .select({ id: schema.cliInvocations.id })
                .from(schema.cliInvocations)
                .where(
                  and(
                    or(
                      inArray(schema.cliInvocations.taskStepId, extraIds),
                      inArray(schema.cliInvocations.summaryForStepId, extraIds),
                    ),
                    isNull(schema.cliInvocations.supersededAt),
                  ),
                )
                .for('no key update');
              await tx
                .select({ id: schema.taskStepAgentMinings.id })
                .from(schema.taskStepAgentMinings)
                .where(inArray(schema.taskStepAgentMinings.taskStepId, extraIds))
                .for('update');
              allStepIds.push(...extraIds);
              extraReset = extraIds.length;
              await sweepRuns();
            },
            lateLockWaitMs,
          );
        } catch (err) {
          // A timeout aborted the transaction. Job callers delay for 30 s without
          // failing the task or spending an attempt, then re-drive the handoff.
          // Boot reconcile logs the failure and leaves recovery to the stalled sweep.
          if (isLockNotAvailable(err)) throw new RevivalBusy(err);
          throw err;
        }
      }
      // Clearing formSchema is essential: the runner only re-renders the form when the
      // persisted schema is null. formValues is cleared so the regenerated form re-decides.
      // Zero the live timing per row, but first fold the finishing run's work/idle/user
      // into carried_* so the step's timing survives the restart (a plain reset would
      // discard the prior run, making the effort timer undercount). computeFoldContribution
      // counts a failed step's fail->retry dead-wait as idle so wall reconciles, and
      // reclassifies an orphaned still-open run's span as idle rather than inflating carried
      // work with it. Per-row (not a blanket update) because each row's contribution differs.
      // Explicit resets of a pending claim row count as input invalidation too.
      // Recovery reaches this reset only when durable work cannot be retained.
      // Epoch-only demotion does not call this helper and keeps its park.
      await supersedeClaimParks(tx, taskId, held);
      await keepLegacyUploadImport(tx, taskId, held);
      await invalidateDeliveries(tx, taskId, held, now.toISOString());
      for (const r of held) {
        const c = computeFoldContribution(r, now.getTime());
        await tx
          .update(schema.taskSteps)
          .set({
            status: 'pending',
            detectOutput: recovery && r.applyReceipt ? r.detectOutput : knowledgeRetry(r),
            formSchema: recovery && r.applyReceipt ? r.formSchema : null,
            formValues: recovery && r.applyReceipt ? r.formValues : null,
            output: null,
            ...(recovery
              ? {}
              : {
                  applyReceipt: null,
                  aiFixContext: null,
                  ...(guarded ? { guardState: null } : {}),
                  rerunGeneration: sql`${schema.taskSteps.rerunGeneration} + 1`,
                }),
            // The recap describes the run being discarded; left behind it reads as the new
            // run's recap the moment the step goes green again.
            summary: null,
            // Same for the degraded note, which describes the OUTPUT being cleared above. Its
            // only writer is the done finalize, so it self-clears on a re-run that succeeds and
            // lingers on one that does not — captioning a failed step with the fallback the
            // PREVIOUS run took. Cleared wherever output is.
            degradedNote: null,
            iterations: [],
            iterationCount: 0,
            mergeResolveState: mergeStateForReset(r, recovery ? undefined : target),
            statusMessage: null,
            // Describes attempts superseded above, and rejectedReplyCount (which gates the "re-ran
            // automatically" card) goes back to 0 with them — so the note has to go too, or it
            // explains runs the card no longer admits to. Keep in sync with the API retry site.
            warningMessage: null,
            errorMessage: null,
            errorHint: null,
            startedAt: null,
            endedAt: null,
            idleMs: 0,
            waitingStartedAt: null,
            integrationWait: null,
            userActiveMs: 0,
            carriedWorkMs: r.carriedWorkMs + c.workMs,
            carriedIdleMs: r.carriedIdleMs + c.idleMs,
            carriedUserActiveMs: r.carriedUserActiveMs + c.userActiveMs,
            updatedAt: now,
          })
          .where(eq(schema.taskSteps.id, r.id));
      }
      // Each write above waited for a pass recording a run under the row's lock; keep in sync
      // with the API retry site.
      await sweepRuns();
      // Bump the task's orchestration epoch so any advance-step job queued under the
      // prior epoch (a stale/duplicate job) is skipped by handleAdvanceStep — the
      // worker-side equivalent of the API retry's epoch bump.
      // Last, as the api Retry takes the task row last, so the two never wait on each other. A
      // task a Retry moved on since rolls the whole reset back.
      const bumped = await tx
        .update(schema.tasks)
        .set({ orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`, updatedAt: now })
        .where(
          expectedEpoch === undefined
            ? eq(schema.tasks.id, taskId)
            : and(
                eq(schema.tasks.id, taskId),
                eq(schema.tasks.orchestrationEpoch, expectedEpoch),
                isNull(schema.tasks.deadAt),
              ),
        )
        .returning({ epoch: schema.tasks.orchestrationEpoch });
      if (!bumped[0] && expectedEpoch !== undefined) throw new EpochMovedOn();
      newEpoch = bumped[0]?.epoch ?? 0;
    });
  } catch (err) {
    if (err instanceof EpochMovedOn) return 'superseded';
    throw err;
  }

  return { downstreamReset: downstreamToReset.length + extraReset, newEpoch };
}

/** Auto-resume a task that FAILED on a provider outage (session/rate-limit or 5xx), once the
 *  usage poller decides the provider is back (CONFIG_KEYS.ALLOWANCE_WATCH_MODE 'auto'). RESUME
 *  semantics — supersede only the step's failed blocking invocation and flip the step back to
 *  `running` WITHOUT clearing iterations/output, so a loop step (e.g. skill-generation)
 *  re-dispatches the failed pass and keeps every completed pass, and a FAN-OUT step keeps every
 *  terminal that finished while the ones the outage killed are marked for re-dispatch. Mirrors
 *  both arms of the API `resume` action (packages/api/src/routes/tasks/steps.ts) — keep them in
 *  sync — but runs worker-side and, unlike the manual resume, INCREMENTS the anti-thrash counter
 *  and stamps allowance_auto_resumed_at (the web notifier's distinct "auto-resumed" signal)
 *  instead of resetting the counter.
 *
 *  The task flip is guarded on `status='failed'`, so a concurrent MANUAL resume (which flips
 *  it to running first) wins and this no-ops → returns false and the caller skips the enqueue.
 *  Clears the allowance watch inline (mirror of the api CLEAR_ALLOWANCE_WATCH — the worker
 *  must not import @haive/api) plus the stale completedAt (else the UI wall clock stays frozen
 *  at failure time). Re-opening the step keeps its `started_at`, so the outage sit lands inside
 *  its span and would bill as WORK — CLOSED_GAP_INTO_IDLE_MS credits it to idle in the same
 *  update, exactly as the api re-open sites do. Does NOT enqueue the advance itself (that
 *  would import the task queue and form a cycle) — the caller enqueues ADVANCE_STEP when this
 *  returns the committed epoch. Throws NewWorkHeld, writing nothing, while the system is held, and
 *  MaintenanceStateUnreadable, writing nothing, when the held state cannot be read. */
export async function autoResumeFailedStep(
  db: Database,
  args: {
    taskId: string;
    stepId: string;
    round: number;
    providerId: string | null;
    via: string;
    /** The polled watch's `awaiting_provider_since`: the episode a refusal may stamp. */
    watchSince: Date | null;
  },
): Promise<{ epoch: number } | false> {
  const { taskId, stepId, round, providerId, via, watchSince } = args;
  const stepRows = await db
    .select({ id: schema.taskSteps.id })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, stepId),
        eq(schema.taskSteps.round, round),
      ),
    )
    .limit(1);
  const step = stepRows[0];
  if (!step) return false;
  let flipped: { epoch: number } | false = false;
  try {
    flipped = await withClaimRevival(db, taskId, async (tx) => {
      const { held, state } = await admitReopen(tx, taskId);
      if (held) throw new NewWorkHeld(state);
      const refusal = await refuseRevive(tx, taskId);
      if (refusal) throw new ReviveBlocked(refusal);
      const now = new Date();
      // Clear this step's own blocking invocation so resolveLlmPhase sees no live invocation and
      // re-dispatches a fresh wave at upcomingIteration = completed passes. The TRAILING
      // non-mining run, and only when it FAILED — mirror of the api's supersedeBlockingInvocation
      // (routes/tasks/steps.ts), keep the two in sync. Deliberately NOT a blanket sweep of every
      // open row: `agent_mining` invocations are never consumed (MEASURED: 0 of 321 on the dev
      // install), and the api filters `superseded_at IS NULL` in the per-step invocation panel and
      // in every cost/usage rollup, so a blanket supersede erases the terminals that already
      // SUCCEEDED — 109 of them on one armed plan_build — and their spend with them. It would also
      // discard a successful, unconsumed llm output on the two steps that own both an llm and a
      // fan-out (03-phase-0a-discovery, 09_5-skill-generation) and buy a fresh CLI call for it.
      const blockerRows = await tx
        .select({
          id: schema.cliInvocations.id,
          endedAt: schema.cliInvocations.endedAt,
          exitCode: schema.cliInvocations.exitCode,
          errorMessage: schema.cliInvocations.errorMessage,
        })
        .from(schema.cliInvocations)
        .where(
          and(
            eq(schema.cliInvocations.taskStepId, step.id),
            isNull(schema.cliInvocations.supersededAt),
            isNull(schema.cliInvocations.consumedAt),
            ne(schema.cliInvocations.mode, 'agent_mining'),
          ),
        )
        .orderBy(desc(schema.cliInvocations.createdAt))
        .limit(1);
      const blocker = blockerRows[0];
      // A non-zero exit, a null exit (killed / orphaned), or any error text — the same three the
      // llm resolver treats as a failed invocation.
      if (
        blocker &&
        blocker.endedAt != null &&
        (blocker.exitCode == null ||
          blocker.exitCode !== 0 ||
          (blocker.errorMessage?.trim().length ?? 0) > 0)
      ) {
        await tx
          .update(schema.cliInvocations)
          .set({ supersededAt: now })
          .where(eq(schema.cliInvocations.id, blocker.id));
      }

      // Fan-out arm: mark the terminals the outage killed for re-dispatch, keeping every `done`
      // row. Same marker the human's Resume writes, read by the fan-out barrier's user-requested
      // arm (step-runner.ts) — the ONLY route to a partial re-dispatch, since the barrier returns
      // early once any mining row exists and so never re-runs selectAgents. Without it the barrier
      // walks on to its fatal-provider guard, reads the SAME stored rate-limit text off the failed
      // rows and re-fails the step within a second, on every attempt, until the cap gives up.
      //
      // Scoped to that guard's own predicate rather than to every failed row (what the human's
      // Resume marks): a machine must not spend the recovered quota on agents that died of
      // something else, and clearing exactly the set the guard scans is what lets the step get
      // past it — the remaining failures then degrade through apply() as they normally would.
      // MEASURED on one armed plan_build: 8 of its 47 failed rows were the rate limit; the other
      // 39 were an oversized prompt or a config permission error and would fail again identically.
      const failedAgents = await tx
        .select({
          id: schema.taskStepAgentMinings.id,
          errorMessage: schema.taskStepAgentMinings.errorMessage,
        })
        .from(schema.taskStepAgentMinings)
        .where(
          and(
            eq(schema.taskStepAgentMinings.taskStepId, step.id),
            eq(schema.taskStepAgentMinings.status, 'failed'),
          ),
        );
      const outageAgents = failedAgents.filter((a) => isProviderOutage(a.errorMessage));
      if (outageAgents.length > 0) {
        await tx
          .update(schema.taskStepAgentMinings)
          .set({ userRetryRequestedAt: now, updatedAt: now })
          .where(
            inArray(
              schema.taskStepAgentMinings.id,
              outageAgents.map((a) => a.id),
            ),
          );
      }
      // Preserve iterations/output/detect/form so the loop resumes at the failed pass.
      await tx
        .update(schema.taskSteps)
        .set({
          status: 'running',
          errorMessage: null,
          errorHint: null,
          endedAt: null,
          // Re-opening a closed row: bill the outage sit since it closed as idle, not work.
          idleMs: CLOSED_GAP_INTO_IDLE_MS,
          statusMessage: null,
          updatedAt: now,
        })
        .where(eq(schema.taskSteps.id, step.id));
      // Last, as a Retry and a Stop take the task row last. Guarded flip: only a task still
      // `failed` is auto-resumed, so a concurrent manual resume makes this a no-op and takes back
      // every write above. Clears the watch + stale completedAt, bumps the anti-thrash counter,
      // and stamps the auto-resumed marker and epoch — all atomically. RETURNING gives
      // the event's post-increment attempt and the enqueue's epoch without a read-back.
      const bumped = await tx
        .update(schema.tasks)
        .set({
          status: 'running',
          orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
          errorMessage: null,
          completedAt: null,
          awaitingAllowanceProviderId: null,
          awaitingProviderReason: null,
          awaitingProviderSince: null,
          allowanceResetAt: null,
          allowanceReplenishedAt: null,
          allowanceAutoResumeCount: sql`${schema.tasks.allowanceAutoResumeCount} + 1`,
          allowanceAutoResumedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.tasks.id, taskId),
            eq(schema.tasks.status, 'failed'),
            isNull(schema.tasks.deadAt),
          ),
        )
        .returning({
          count: schema.tasks.allowanceAutoResumeCount,
          epoch: schema.tasks.orchestrationEpoch,
        });
      if (bumped.length === 0) throw new ResumeClaimLost();
      // Only a successful failed -> running write needs preparation; the throw rolls it back.
      assertClaimRevivalPrepared(taskId);
      await tx.insert(schema.taskEvents).values({
        taskId,
        taskStepId: step.id,
        eventType: 'task.auto_resumed',
        payload: { stepId, round, providerId, via, attempt: bumped[0]?.count ?? null },
      });
      return { epoch: bumped[0]!.epoch };
    });
  } catch (err) {
    if (err instanceof ResumeClaimLost) return false;
    const refusal =
      err instanceof ReviveBlocked
        ? err.refusal
        : isUniqueViolationOf(err, ONE_LIVE_UPGRADE_INDEX)
          ? { reason: 'live-upgrade-index' }
          : null;
    if (!refusal) throw err;
    // A repository root claim (refresh or rebuild) clears by itself: keep the watch armed and
    // let the usage poller's busy/backoff path retry. Every other refusal stays final, as before.
    if (refusal.reason === 'root-claim') throw new RevivalBusy(refusal);
    await refuseAutoResume(db, taskId, stepId, refusal, watchSince);
  }
  return flipped;
}

/** A refused auto-resume leaves the task failed and records why. It then falls back to the
 *  poller's notify path: the recovery stamp tells the person the allowance is back, and takes the
 *  task out of the armed set so the poller does not try again every tick. */
async function refuseAutoResume(
  db: Database,
  taskId: string,
  stepId: string,
  { reason, otherTaskId }: ReviveRefused,
  watchSince: Date | null,
): Promise<void> {
  await db.insert(schema.taskEvents).values({
    taskId,
    taskStepId: null,
    eventType: 'upgrade.revive_refused',
    payload: { stepId, reason, ...(otherTaskId ? { otherTaskId } : {}) },
  });
  const failed = and(eq(schema.tasks.id, taskId), eq(schema.tasks.status, 'failed'));
  if (!watchSince) {
    // A watch from before awaiting_provider_since cannot be told from a later cleared one, so it
    // is only dropped: no notice beats a false one.
    await db
      .update(schema.tasks)
      .set({
        awaitingAllowanceProviderId: null,
        awaitingProviderReason: null,
        allowanceResetAt: null,
        updatedAt: new Date(),
      })
      .where(and(failed, isNull(schema.tasks.awaitingProviderSince)));
    return;
  }
  await db
    .update(schema.tasks)
    .set({ allowanceReplenishedAt: new Date(), updatedAt: new Date() })
    // A Retry that failed again since armed a new watch, which this refusal says nothing about.
    .where(and(failed, eq(schema.tasks.awaitingProviderSince, watchSince)));
}
