import { requestTaskClaimRelease, supersedeClaimParks } from '@haive/shared/task-claims';
import { parseExecutionContract } from '@haive/shared/modularity';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  getTableColumns,
} from 'drizzle-orm';
import { CLEAR_STEP_USAGE_STAMP, lockStepRows, schema } from '@haive/database';
import { FIX_LOOP_ACTION_FIELD, STOP_SETTLE_EVENTS } from '@haive/shared';
import { computeStepContribution } from '@haive/shared/timing';
import { getDb } from '../db.js';
import { appendTaskEvent } from './task-events.js';
import { killTaskSandboxes, type SandboxKillResult } from './sandbox-kill.js';

type DbHandle = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];

/** Who initiated a stop. The owner sees the resulting message on their own task page, so this is
 *  not cosmetic — see the `by` local below. */
export type StopActor = 'user' | 'admin';

/** Force-stop a task's current activity so it leaves the running state. Marks
 *  every still-live cli-exec invocation superseded+ended (exit 137) AND fails
 *  whatever step is stuck in running/waiting_cli — including a frozen
 *  DETERMINISTIC step with no invocation at all (e.g. one orphaned by a worker
 *  restart), which has nothing in cli_invocations to cancel and would otherwise
 *  be un-stoppable. Supersede + step writes are committed BEFORE the cli
 *  sandboxes are killed, so the dying cli-exec job's `resumeStepIfLinked` is a
 *  no-op (it skips the advance for a superseded invocation — see resolvers.ts)
 *  and can't clobber the caller's terminal state. With `failTask`, also drops
 *  the task to `failed` (restartable) — used by Stop / cancel-active-cli. The
 *  task `cancel` action passes `failTask:false` and sets `cancelled` itself
 *  afterwards; without the supersede-first step its `cancelled` gets clobbered
 *  back to `failed` by the dying job, forcing the user to click Cancel twice. */
export async function stopActiveCliInvocations(
  db: ReturnType<typeof getDb>,
  taskId: string,
  opts: { failTask: boolean; actor?: StopActor },
): Promise<SandboxKillResult & { cancelled: number; stopped: number; failedAt: string | null }> {
  // Supersede every still-live invocation first (committed before the kill) so
  // the dying cli-exec job's resume is a no-op and can't clobber the caller's
  // terminal state. One transaction, so no reader sees a run cancelled beside a step still
  // running, and a failure leaves every run as it was and kills nothing.
  const { cancelled, stopped, failedAt } = await db.transaction((tx) =>
    supersedeLiveRuns(tx, taskId, opts),
  );
  if (failedAt !== null) requestTaskClaimRelease(db, taskId);
  // Force-remove the cli sandboxes AFTER the supersede writes commit, so the
  // dying job's resume sees the superseded row and skips its advance. Narrowed
  // to `haive-cli-*` (sandbox-kill.ts) so the DDEV/app runtime survives.
  const kill = await killTaskSandboxes(taskId);
  return { ...kill, cancelled, stopped, failedAt };
}

/** The database half of `stopActiveCliInvocations`, inside the caller's transaction and killing
 *  nothing: a caller that may still roll back runs this, and kills only after it commits.
 *  `failedAt` is the completedAt it stamped when its own update failed the task, else null. */
export async function supersedeLiveRuns(
  tx: DbHandle,
  taskId: string,
  opts: { failTask: boolean; actor?: StopActor },
): Promise<{ cancelled: number; stopped: number; failedAt: string | null }> {
  const now = new Date();
  // Who stopped it. The owner reads these strings on their own task page, so an admin stopping
  // someone else's work during a maintenance drain must not be reported to them as "by user" —
  // that is the one reading of it that is actively wrong. Defaults to the original text, so the
  // owner-initiated path is unchanged.
  const by = opts.actor === 'admin' ? 'an administrator' : 'user';
  const first = await cancelLiveRuns(tx, taskId, by, now);
  // Every step row of the task in id order, after the runs and before the bulk update below, which
  // would otherwise take its rows in scan order.
  await lockStepRows(tx, eq(schema.taskSteps.taskId, taskId));
  const failed = await failStuckSteps(tx, taskId, by, now, opts.failTask);
  // A pass records a run only under its row's lock, so the step writes above waited for any run
  // being recorded, and this ends it.
  const late = await cancelLiveRuns(tx, taskId, by, now);
  const runs = first.length + late.length;
  let failedAt: string | null = null;
  if (opts.failTask && (runs > 0 || failed.length > 0)) {
    // Drop the task to `failed` (restartable) from any non-terminal state — incl.
    // `waiting_user`, which a half-finished step transition can leave behind.
    //
    // completedAt is the exit stamp every other terminal task write makes (markTaskCompleted
    // / markTaskFailed / handleCancelTask / cancelTaskRow), and Stop was the one path that
    // skipped it. Without it the task reads as terminal while carrying no exit time, which two
    // consumers then get wrong: computeTaskTiming ends the span at `completedAt ?? now`, so a
    // Stopped task's wall clock ticks forever, and the runtime reaper's failed-grace falls back
    // to the CONTAINER start — the anchor its own comment warns re-arms a full grace on every
    // stray reboot and lets a dead task squat a runtime slot. A retry or an allowance resume
    // clears it again (task-queue.ts), so restartability is unaffected.
    const [moved] = await tx
      .update(schema.tasks)
      .set({
        status: 'failed',
        errorMessage: `Stopped by ${by}`,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.tasks.id, taskId),
          inArray(schema.tasks.status, ['running', 'queued', 'waiting_user']),
        ),
      )
      .returning({ id: schema.tasks.id });
    if (moved) {
      failedAt = now.toISOString();
      // Durable before Redis (or the kill) is tried. A later failure has a different stamp,
      // so this request can never settle a task that Retry/Resume has moved on.
      await tx.insert(schema.taskEvents).values({
        taskId,
        eventType: STOP_SETTLE_EVENTS.REQUESTED,
        payload: { failedAt },
      });
    }
  }
  return { cancelled: runs, stopped: failed.length, failedAt };
}

/** End and supersede every live run of the task. Inside the caller's transaction, since a second
 *  connection there would wait on that transaction's own locks. */
export function cancelLiveRuns(tx: DbHandle, taskId: string, by: string, now: Date) {
  return tx
    .update(schema.cliInvocations)
    .set({
      exitCode: 137,
      errorMessage: `CLI cancelled by ${by}`,
      endedAt: now,
      supersededAt: now,
    })
    .where(
      and(
        eq(schema.cliInvocations.taskId, taskId),
        isNull(schema.cliInvocations.endedAt),
        isNull(schema.cliInvocations.supersededAt),
      ),
    )
    .returning({ id: schema.cliInvocations.id });
}

const parkMs = sql`greatest(0, floor(extract(epoch from (now() - ${schema.taskSteps.waitingStartedAt})) * 1000))`;
const preRun = sql`${schema.taskSteps.startedAt} IS NULL`;
/** A park's live wait, booked where the worker's foldPark books it (worker cli-park-timing.ts).
 *  computeStepContribution bills work as span minus idle_ms and ADDS carried_idle_ms, so idle_ms may
 *  only hold a wait inside the current run. A row parked before its run has no started_at, and a
 *  fresh one follows when it runs, so its wait belongs in carried_idle_ms: in idle_ms it would clamp
 *  that run's work to 0 for as long as the park lasted. Both columns are clamped to int4 headroom
 *  (see cancelTaskRow), and greatest(0, NULL) is 0, so a row with no marker adds nothing. */
const parkFolded = {
  idleMs: sql`${schema.taskSteps.idleMs} + case when ${preRun} then 0
    else least(2147483647 - ${schema.taskSteps.idleMs}, ${parkMs})::int end`,
  carriedIdleMs: sql`${schema.taskSteps.carriedIdleMs} + case when ${preRun}
    then least(2147483647 - ${schema.taskSteps.carriedIdleMs}, ${parkMs})::int else 0 end`,
};

/** Start the span of a step the caller has just re-opened (its closed gap is already credited to
 *  idle_ms) when its close never had a run: started_at is NULL, as after a Stop of a park before the
 *  run. Left NULL it bills no work at all; merely stamped, the pre-run wait and the closed gap sitting
 *  in idle_ms would predate the span and clamp its work, so both move to carried_idle_ms, as
 *  foldPark books a pre-run wait. Whether the row never started is decided here, on the row the
 *  caller's update has locked, not from the caller's earlier read; a row with a started_at is not
 *  written. */
export async function startIfNeverStarted(tx: DbHandle, rowId: string): Promise<void> {
  await tx
    .update(schema.taskSteps)
    .set({
      startedAt: sql`now()`,
      idleMs: 0,
      carriedIdleMs: sql`${schema.taskSteps.carriedIdleMs} + least(2147483647 - ${schema.taskSteps.carriedIdleMs}, ${schema.taskSteps.idleMs})`,
    })
    .where(and(eq(schema.taskSteps.id, rowId), isNull(schema.taskSteps.startedAt)));
}

/** The worker's gate-answer test (`readFixLoopGateAction`). */
const holdsGateAnswer = sql`jsonb_typeof(${schema.taskSteps.formValues} -> ${FIX_LOOP_ACTION_FIELD}::text) = 'string'`;
/** SQL NULL, never `{}`: an empty object reads as an answered form. */
export const withoutGateAnswer = sql`CASE WHEN ${holdsGateAnswer} THEN NULL ELSE ${schema.taskSteps.formValues} END`;
const reofferGate = {
  formValues: withoutGateAnswer,
  pauseFormOnRetry: sql`${schema.taskSteps.pauseFormOnRetry} OR coalesce(${holdsGateAnswer}, false)`,
};

// Capture the submission under the reset lock before clearing the row. A Retry
// that fails in detect has no new answer, so carry the same defaults forward.
export async function rememberCleanupDefaults(
  tx: DbHandle,
  row: typeof schema.taskSteps.$inferSelect,
  rerunGeneration: number,
  requireFinish = false,
) {
  let choices = row.formValues;
  // A later form can omit push, squash or PR fields that were offered before.
  // Older Retry with AI events can carry the original generation, including zero.
  const event = await tx.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, row.taskId),
      eq(schema.taskEvents.taskStepId, row.id),
      eq(schema.taskEvents.eventType, 'step.cleanup_defaults'),
    ),
    orderBy: desc(schema.taskEvents.createdAt),
    columns: { payload: true },
  });
  if (event?.payload?.rerunGeneration === row.rerunGeneration) {
    if (!choices && event.payload.requireFinish === true) requireFinish = true;
    choices = { ...(event.payload.defaults as Record<string, unknown>), ...choices };
  }
  if (!choices) return false;
  // Discarding uncommitted work needs fresh consent on every attempt.
  const defaults: Record<string, unknown> = {};
  for (const key of [
    'action',
    'squashMerge',
    'deleteBranch',
    'pushBase',
    'credentialId',
    'setUpstream',
    'prTitle',
    'prBody',
    'prBaseBranch',
    'prCredentialId',
    'finalizeMode',
  ]) {
    const value = choices[key];
    if (typeof value === 'string' || typeof value === 'boolean') defaults[key] = value;
  }
  if (!Object.keys(defaults).length) return false;
  await appendTaskEvent(tx, row.taskId, row.id, 'step.cleanup_defaults', {
    rerunGeneration,
    defaults,
    ...(requireFinish ? { requireFinish } : {}),
  });
  // An empty in-place or no-git answer has nothing to confirm, even if an
  // earlier worktree submission still has choices worth carrying forward.
  return row.formValues == null || Object.keys(row.formValues).length > 0;
}

/** Close the run of rows just re-offered under the caller's ordered locks. The park update
 *  has already booked and cleared the wait. Snapshot at that statement's database clock so its
 *  Work and idle use the same boundary. This keeps prior Work: computeFoldContribution instead
 *  reclassifies an open, discarded run as idle, which is not what a retained form means here.
 *  Clearing the live timing excludes the pending gap; the worker claim opens its next span. */
async function carryReofferedRuns(
  tx: DbHandle,
  rows: (typeof schema.taskSteps.$inferSelect & { foldedAt: number })[],
): Promise<void> {
  const carry = (prior: number, added: number) => Math.min(2147483647, prior + added);
  for (const row of rows) {
    // Both re-offer paths keep the form but increment its generation. Read the
    // old defaults under the same lock so the next Retry can still find them.
    if (row.stepId === '12-worktree-cleanup')
      await rememberCleanupDefaults(
        tx,
        { ...row, rerunGeneration: row.rerunGeneration - 1 },
        row.rerunGeneration,
      );
    const contribution = computeStepContribution(row, row.foldedAt);
    await tx
      .update(schema.taskSteps)
      .set({
        carriedWorkMs: carry(row.carriedWorkMs, contribution.workMs),
        carriedIdleMs: carry(row.carriedIdleMs, contribution.idleMs),
        carriedUserActiveMs: carry(row.carriedUserActiveMs, contribution.userActiveMs),
        startedAt: null,
        endedAt: null,
        idleMs: 0,
        userActiveMs: 0,
      })
      .where(eq(schema.taskSteps.id, row.id));
  }
}

const reofferedTiming = {
  ...getTableColumns(schema.taskSteps),
  foldedAt: sql<number>`floor(extract(epoch from now()) * 1000)`.mapWith(Number),
};

/** Production callers pass their immutable pin, avoiding another START read.
 * Direct helper callers can omit it and get a cheap projection pre-read. */
async function hasGuardedPin(tx: DbHandle, taskId: string, executionContract: unknown) {
  if (executionContract === undefined) {
    const [task] = await tx
      .select({ executionContract: schema.tasks.executionContract })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .limit(1);
    executionContract = task?.executionContract;
  }
  return (
    executionContract != null && parseExecutionContract(executionContract).guardedSpans.length > 0
  );
}

/** Put a restarting task's parked rows, other than `exclude`, back to `pending` with what they
 *  held: a form keeps its schema and answers, a runtime park its detection. A fix-loop gate loses
 *  its saved decision and stops at its form, so the gate asks again. An accepted form whose
 *  wait is closed stays waiting_form at its attested generation for the worker to apply. */
export async function reofferParkedSteps(
  tx: DbHandle,
  taskId: string,
  now: Date,
  exclude: readonly string[],
  executionContract?: unknown,
) {
  const guarded = await hasGuardedPin(tx, taskId, executionContract);
  const parked = and(
    eq(schema.taskSteps.taskId, taskId),
    or(
      and(
        eq(schema.taskSteps.status, 'waiting_form'),
        // A closed marker plus saved values is an accepted submit awaiting pickup. Keep its
        // generation and attestation. Ambiguous legacy rows and fix-loop decisions re-offer.
        or(
          isNotNull(schema.taskSteps.waitingStartedAt),
          isNull(schema.taskSteps.formValues),
          holdsGateAnswer,
        ),
      ),
      and(eq(schema.taskSteps.status, 'pending'), isNotNull(schema.taskSteps.waitingStartedAt)),
    ),
    ...(exclude.length > 0 ? [notInArray(schema.taskSteps.id, [...exclude])] : []),
  );
  await lockStepRows(tx, parked);
  const rows = await tx
    .update(schema.taskSteps)
    .set({
      status: 'pending',
      applyReceipt: null,
      aiFixContext: null,
      ...(guarded ? { guardState: null } : {}),
      rerunGeneration: sql`${schema.taskSteps.rerunGeneration} + 1`,
      ...parkFolded,
      waitingStartedAt: null,
      integrationWait: null,
      statusMessage: null,
      updatedAt: now,
      ...reofferGate,
    })
    .where(parked)
    .returning(reofferedTiming);
  await supersedeClaimParks(tx, taskId, rows);
  await carryReofferedRuns(tx, rows);
  return rows.map(({ id }) => ({ id }));
}

/** Leave none of a restarting task's steps active: fail the stuck ones and re-offer a parked form
 *  rather than fail it, carrying its prior timing as `reofferParkedSteps` does: the claim opens a
 *  new span and folds no wait. A pass can move a row between those two writes, so every row of the task is locked
 *  first, in id order, and both land in one transaction. */
export async function settleActiveSteps(
  db: ReturnType<typeof getDb>,
  taskId: string,
  executionContract?: unknown,
): Promise<void> {
  await db.transaction((tx) => settleActiveStepsIn(tx, taskId, executionContract));
}

/** `settleActiveSteps` inside the caller's transaction. */
export async function settleActiveStepsIn(
  tx: DbHandle,
  taskId: string,
  executionContract?: unknown,
) {
  const guarded = await hasGuardedPin(tx, taskId, executionContract);
  const now = new Date();
  const held = await lockStepRows(tx, eq(schema.taskSteps.taskId, taskId));
  await failStuckSteps(tx, taskId, 'user', now, false);
  const rows = await tx
    .update(schema.taskSteps)
    .set({
      status: 'pending',
      applyReceipt: null,
      aiFixContext: null,
      ...(guarded ? { guardState: null } : {}),
      rerunGeneration: sql`${schema.taskSteps.rerunGeneration} + 1`,
      ...parkFolded,
      waitingStartedAt: null,
      integrationWait: null,
      updatedAt: now,
      ...reofferGate,
    })
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        or(
          eq(schema.taskSteps.status, 'waiting_form'),
          and(
            eq(schema.taskSteps.status, 'pending'),
            eq(schema.taskSteps.stepId, '11g-save-database'),
          ),
        ),
      ),
    )
    .returning(reofferedTiming);
  await supersedeClaimParks(tx, taskId, rows);
  await carryReofferedRuns(tx, rows);
  return held;
}

/** A plain read, never `.for()`: a Stop writes the task row after the step rows, as a Retry does,
 *  so locking it first would deadlock. */
async function pendingCurrentRow(db: ReturnType<typeof getDb> | DbHandle, taskId: string) {
  const [task] = await db
    .select({ stepId: schema.tasks.currentStepId, round: schema.tasks.currentRound })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.id, taskId),
        eq(schema.tasks.status, 'running'),
        isNull(schema.tasks.deadAt),
      ),
    );
  if (!task?.stepId) return undefined;
  return and(
    eq(schema.taskSteps.status, 'pending'),
    eq(schema.taskSteps.stepId, task.stepId),
    eq(schema.taskSteps.round, task.round),
  );
}

/** Fail whatever step is stuck in running/waiting_cli. This covers BOTH a CLI step (whose
 *  invocation the caller superseded) AND a frozen deterministic step with no live invocation —
 *  otherwise un-stoppable because there is nothing in cli_invocations to cancel.
 *
 *  A step parked on the runtime-admission gate is `pending`, not running/waiting_cli, and it
 *  owns no invocation — so before this it matched nothing, `stopped` came back empty, the
 *  failTask branch never fired, and Stop was a silent no-op while the 15s park poll kept
 *  re-parking the step forever. The park marker is what identifies that row precisely (an
 *  ordinary not-yet-run downstream step has status pending with a NULL marker, and must not be
 *  failed). A pending row that still holds a fix-loop gate's saved answer is stuck the same way,
 *  with no marker: no pass owns it and the worker cannot apply the answer. With `failingTask`
 *  (Stop), so is the pending row a running task points at; a Retry's settle passes false, since it
 *  would fail the row it has just reset. */
async function failStuckSteps(
  db: DbHandle,
  taskId: string,
  by: string,
  now: Date,
  failingTask: boolean,
) {
  const pointedAt = failingTask ? await pendingCurrentRow(db, taskId) : undefined;
  const failed = await db
    .update(schema.taskSteps)
    .set({
      status: 'failed',
      aiFixContext: null,
      ...CLEAR_STEP_USAGE_STAMP,
      errorMessage: `Stopped by ${by}`,
      endedAt: now,
      statusMessage: null,
      // Fold an outstanding park into idle_ms before closing the row — see the same fold in
      // cancelTaskRow (api/lib/cancel-task.ts) for why stamping ended_at alone silently turns
      // a recorded park back into work, and why the int4 clamp is load-bearing. A row parked
      // before its run books it to carried_idle_ms instead (parkFolded).
      // Caveat accepted: a step re-entered from waiting_cli keeps that status through its
      // apply phase (step-runner.ts only flips pending -> running), so stopping mid-apply
      // books that sliver as idle. Apply windows are sub-minute here (777 such rows total
      // 0.04h) against multi-hour parks, so the trade is strongly net-correct.
      ...parkFolded,
      waitingStartedAt: null,
      integrationWait: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        or(
          inArray(schema.taskSteps.status, ['running', 'waiting_cli']),
          and(eq(schema.taskSteps.status, 'waiting_form'), isNotNull(schema.taskSteps.claimWaitId)),
          and(eq(schema.taskSteps.status, 'pending'), isNotNull(schema.taskSteps.waitingStartedAt)),
          and(eq(schema.taskSteps.status, 'pending'), holdsGateAnswer),
          pointedAt,
        ),
      ),
    )
    .returning({ id: schema.taskSteps.id, claimWaitId: schema.taskSteps.claimWaitId });
  await supersedeClaimParks(db, taskId, failed);
  return failed;
}

/** Release a per-task pause. Clearing the column is the whole operation — the worker's
 *  park loop and the deferred cli-exec jobs re-check it on their own schedule, so there is
 *  no queue state to unwind here. True only when this call lifted the pause, false when it was
 *  already gone. With `only`, it lifts that pause alone: one placed since `only` was read stays. */
export async function clearTaskPause(
  db: ReturnType<typeof getDb> | DbHandle,
  taskId: string,
  only?: Date,
): Promise<boolean> {
  const rows = await db
    .update(schema.tasks)
    .set({ pausedAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(schema.tasks.id, taskId),
        only ? eq(schema.tasks.pausedAt, only) : isNotNull(schema.tasks.pausedAt),
      ),
    )
    .returning({ id: schema.tasks.id });
  return rows.length > 0;
}
