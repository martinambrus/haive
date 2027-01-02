import { invalidateDeliveries } from '@haive/shared/delivery-events';
import { knowledgeRetry } from '@haive/shared/knowledge-paths';
import { isRenameBackup, pendingDatabaseRestore } from '@haive/shared/database-restore';
import {
  assertClaimRevivalPrepared,
  claimParkingEnabled,
  withClaimRevival,
  supersedeClaimParks,
} from '@haive/shared/task-claims';
import { stepRagQueryWindow } from './_rag-queries.js';
import { guardResetRows, parseExecutionContract } from '@haive/shared/modularity';
import { projectTaskStepOutputRoles } from '../../lib/step-output-roles.js';
import { assertCustomToolsSigningKey } from '../../lib/custom-tools-start-check.js';
import { assertExecutionContractUsable } from '../../lib/execution-contract-admission.js';
import {
  INSIGHT_AUTO_ACTION_AVAILABLE,
  upgradeRunConfigSchema,
  normalizeStepFormValues,
} from '@haive/shared/schemas';
import { validateFormValues, type FormSchema } from '@haive/shared';
import { assertUserPostgresDsn } from '@haive/shared/egress';
import { Hono } from 'hono';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import {
  schema,
  boundedLockWait,
  LATE_LOCK_WAIT_MS,
  isLockNotAvailable,
  lockStepRows,
  resetDagCurrentLevelForRetry,
  hasDagBatchJournal,
  CLOSED_GAP_INTO_IDLE_MS,
  CLEAR_STEP_USAGE_STAMP,
  OPEN_WAIT_INTO_IDLE_MS,
  type Database,
  ZERO_MERGE_RETRIES,
  mergeStateForReset,
} from '@haive/database';
import { computeFoldContribution } from '@haive/shared/timing';
import {
  CLI_DISPATCH_STEPS,
  clarifyStepRequestSchema,
  logger,
  MERGE_CLARIFICATION_ANSWERED_EVENT,
  setCliProviderRequestSchema,
  stepActionRequestSchema,
  submitStepRequestSchema,
  TASK_JOB_NAMES,
  type TaskJobPayload,
} from '@haive/shared';
import {
  emptyToolUsageStepRow,
  sumToolUsageSteps,
  type ToolUsageStepRow,
} from '@haive/shared/stats';
import { logAuditEvent } from '../../lib/audit.js';
import { keepLegacyUploadImport } from '@haive/shared/legacy-upload-import';
import { getDb } from '../../db.js';
import { rollupToolUsage } from '@haive/shared/stats-server';
import { parseInvocationHistoryQuery } from './_invocation-history.js';
import { loadCustomToolCalls, loadIntegrationCalls } from './_call-log.js';
import { HttpError, type AppEnv } from '../../context.js';
import { admitNewWork, assertNewWorkAllowed } from '../../middleware/maintenance.js';
import { killTaskSandboxes, type SandboxKillResult } from '../../lib/sandbox-kill.js';
import { refuseBesideLiveUpgrade, refuseReviveBesideLive } from '../upgrades.js';
import {
  cancelLiveRuns,
  reofferParkedSteps,
  rememberCleanupDefaults,
  startIfNeverStarted,
  stopActiveCliInvocations,
  withoutGateAnswer,
} from '../../lib/task-control.js';
import {
  cancelTaskIfOpen,
  enqueueCancelJob,
  CLEAR_ALLOWANCE_WATCH,
} from '../../lib/cancel-task.js';
import { getTaskQueue } from '../../queues.js';
import { addBestEffort } from '../../lib/queue-bounded.js';
import { writeStepCliChoice } from '../../lib/step-cli-choice.js';
import { refuseDeadTask } from '../../lib/task-dead.js';
import { canRetryWithAi, loadStepFlags, loadTaskStepFlags } from '../../lib/step-flags.js';
import {
  auditCancelledTaskPause,
  appendTaskEvent,
  enrichStepsWithActiveRole,
  enrichStepsWithAgentCounts,
  enrichStepsWithCliStats,
  enrichStepsWithCliPreferences,
  enrichStepsWithSkipFlag,
  isGuardOwnedSkip,
  isStepSkippable,
  liftReadPause,
  propagateModelHealthCliToTaskDefault,
  rolledUpRunsOf,
} from './_helpers.js';

/** Transaction handle (the callback arg of Database.transaction). A full Database is also
 *  assignable, so callers may pass either. Mirrors the same alias in @haive/database. */
type DbHandle = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Admits the answer that reopens a failed task; no row lock, which would cross a Retry's. */
async function admitAnswer(tx: DbHandle, taskId: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: schema.tasks.status })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId));
  if (row?.status !== 'failed') return false;
  await admitNewWork(tx);
  return true;
}

/** The 409 for a form that is not waiting for an answer. The plan chat and the merge panel key on its code. */
function formNotWaiting(what: 'form submission' | 'clarification', stepId: string): HttpError {
  return new HttpError(409, `No step awaiting ${what} for id ${stepId}`, 'step_form_not_waiting');
}

/** The 409 for an answer to a gate form that is not the one the tab was shown; the web reloads the current form on its code. */
function formStale(): HttpError {
  return new HttpError(
    409,
    'This approval changed since you opened it. If the current form is not shown, reload the page; then review it and submit again.',
    'step_form_stale',
  );
}

/** Whether a gate-3 insight cycle was ever started for this task; a continuation that cannot be read counts as one. */
async function hasGate3Cycle(db: ReturnType<typeof getDb>, taskId: string): Promise<boolean> {
  const events = await db.query.taskEvents.findMany({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, 'insight.continuation'),
    ),
    columns: { payload: true },
  });
  return events.some((e) => {
    const c = e.payload?.continuation as { version?: unknown; mode?: unknown } | undefined;
    return c?.version !== 1 || c.mode === 'gate3';
  });
}

/**
 * Whether the answer to this gate is attested only by the route: gate 2 while the latest insight check is a
 * failed verify, gate 3 while it is a gate 2 approval, and both gates once any gate-3 insight cycle ran (a superset
 * that fails closed). An event that cannot be read fails closed (latched).
 */
async function insightGateLatched(
  db: ReturnType<typeof getDb>,
  taskId: string,
  stepId: string,
): Promise<boolean> {
  if (stepId !== '09-gate-2-verify-approval' && stepId !== '10-gate-3-commit') return false;
  if (await hasGate3Cycle(db, taskId)) return true;
  const latest = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, 'insight.check'),
    ),
    orderBy: [desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id)],
  });
  if (!latest) return false;
  const kind = latest.payload?.version === 1 ? latest.payload.kind : undefined;
  return stepId === '09-gate-2-verify-approval'
    ? kind !== 'gate2_approved'
    : kind !== 'verify_failed';
}

function notResumable(): HttpError {
  return new HttpError(
    409,
    'Resume requires saved agent work or a resumable pass — use Retry instead',
    'not_resumable',
  );
}

function refuseLiveFanout(count: number): void {
  if (count > 0) {
    throw new HttpError(
      409,
      `${count} terminal(s) are still running — wait for the fan-out to finish, or use Stop & retry to reset the whole step`,
      'fanout_in_flight',
    );
  }
}

/** An open wait must still have the marker read by the handler: a closer or a re-park took that wait.
 *  A NULL marker can also be a legacy unmarked park, so this predicate checks only its status.
 *  Submit separately checks saved answers under the row lock before using this predicate. */
function stillParkedAsRead(step: { id: string; waitingStartedAt: Date | null }) {
  return and(
    eq(schema.taskSteps.id, step.id),
    eq(schema.taskSteps.status, 'waiting_form'),
    step.waitingStartedAt
      ? eq(schema.taskSteps.waitingStartedAt, step.waitingStartedAt)
      : undefined,
  );
}

/** An admitted answer makes the task live in its own transaction, where a drain's count sees it. */
async function reopenFailedTask(tx: DbHandle, taskId: string, now: Date): Promise<void> {
  assertClaimRevivalPrepared(taskId);
  await tx
    .update(schema.tasks)
    .set({
      status: 'running',
      errorMessage: null,
      completedAt: null,
      ...CLEAR_ALLOWANCE_WATCH,
      updatedAt: now,
    })
    .where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.status, 'failed')));
}

/** Take the task last, after runs and steps, at the strength its status UPDATE needs.
 * A failure before this read is guarded; one after it waits until the action commits. */
async function guardClaimRevival(tx: DbHandle, taskId: string): Promise<void> {
  // Wait as the following status UPDATE does: an in-flight claim can hold FOR SHARE.
  // Its committed status must be read under this lock before the revival proceeds.
  const [task] = await tx
    .select({ status: schema.tasks.status })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .for('no key update');
  if (task?.status === 'failed') assertClaimRevivalPrepared(taskId);
}

/** Supersede the live invocations of the step rows `ids` and drop their agent minings.
 *  `lockFirst` takes the rows at their write strength under the caller's bounded wait.
 *  That caller already holds steps (and possibly the task), while a pass can hold a run
 *  and want its step (`writeLoginHint`): a longer hold must refuse before deadlock detection. */
async function sweepRunsOf(
  tx: DbHandle,
  ids: string[],
  now: Date,
  opts: { lockFirst?: boolean; lockOnly?: boolean } = {},
): Promise<void> {
  // Both halves of the step's spend: its own invocations AND the recap pass, whose
  // task_step_id is deliberately NULL. Without the second arm a re-run leaves the prior
  // recap's failure row live, and the step card keeps showing an error about a run that
  // has been replaced.
  const runs = and(
    or(
      inArray(schema.cliInvocations.taskStepId, ids),
      inArray(schema.cliInvocations.summaryForStepId, ids),
    ),
    isNull(schema.cliInvocations.supersededAt),
  );
  if (opts.lockFirst) {
    await tx
      .select({ id: schema.cliInvocations.id })
      .from(schema.cliInvocations)
      .where(runs)
      .for('no key update');
  }
  if (!opts.lockOnly) await tx.update(schema.cliInvocations).set({ supersededAt: now }).where(runs);
  const minings = inArray(schema.taskStepAgentMinings.taskStepId, ids);
  if (opts.lockFirst) {
    await tx
      .select({ id: schema.taskStepAgentMinings.id })
      .from(schema.taskStepAgentMinings)
      .where(minings)
      .for('update');
  }
  if (!opts.lockOnly) await tx.delete(schema.taskStepAgentMinings).where(minings);
}

// A failed file check leaves the migration's completed receipt intact.
// Recheck it with its approved inputs. An upstream rerun still invalidates it.
function migrationToRecheck(row: typeof schema.taskSteps.$inferSelect) {
  const receipt = row.applyReceipt;
  return row.status === 'failed' &&
    receipt?.kind === 'custom-migration' &&
    receipt.result?.exitCode === 0 &&
    receipt.result.durabilitySnapshotCompleted === true
    ? receipt
    : null;
}

// A new run can replace what the person reviewed. A failure before the
// form was built has no approval to discard.
// The patch mirrors `resetRunApprovalForRetry` (shared/knowledge-paths), spelled out at each
// caller so the usage-stamp ratchet can read its status.
function approvesRunOutput(row: typeof schema.taskSteps.$inferSelect): boolean {
  if (row.formSchema == null && row.formValues == null) return false;
  const step = CLI_DISPATCH_STEPS.find((entry) => entry.id === row.stepId);
  return step?.formApprovesRunOutput === true;
}

// Switching providers does not authorize replaying cleanup. Re-detect the
// worktree and keep the choices only as editable defaults.
// Null when the row is not a cleanup step; otherwise whether the form must pause.
// The caller spells the patch out, so the usage-stamp ratchet can read its status.
async function reopenCleanup(
  tx: DbHandle,
  held: typeof schema.taskSteps.$inferSelect,
  generation: number,
): Promise<boolean | null> {
  if (held.stepId !== '12-worktree-cleanup') return null;
  return Boolean(await rememberCleanupDefaults(tx, held, generation, true));
}

/** Blank a set of step rows so the worker re-runs them from detect: supersede their live
 *  invocations, drop their agent minings, clear the wedged DAG level, and zero each row's
 *  live state after folding its finishing run into carried_*.
 *
 *  Shared by the two callers that mean different things by "the set": Retry passes the clicked
 *  step PLUS its downstream, while the resume mining arm passes the downstream ONLY — there the
 *  clicked step deliberately keeps its detect/form output and its surviving agents' rows.
 *  Extracted so those two can never disagree about what a re-run resets. (The worker's
 *  resetStepAndDownstream is a third, deliberate copy; keep reset fields and the
 *  shared late-lock bound in sync. Its 55P03 maps to a worker hold; the API answers 503.)
 *
 *  Callers pass only rows worth resetting — a row already `pending` has nothing to blank.
 *
 *  Clearing formSchema is essential: step-runner only re-renders the form when the persisted
 *  schema is null, so without this a re-run would re-run the LLM against a stale schema.
 *  formValues is cleared so the user re-confirms inputs against the regenerated schema.
 *  computeFoldContribution counts a failed step's fail->retry wait as idle so wall-clock
 *  reconciles, and reclassifies an orphaned still-open run's span as idle rather than inflating
 *  carried work — per row, because each contributes differently.
 *
 *  Before it writes a row it locks every step row of the task in one id-ordered batch
 *  (`lockStepRows`), not just `rows` in the caller's order: a peer that takes the same rows in
 *  another order (a Stop's bulk update, the worker's reset, a repository delete) would otherwise
 *  deadlock with the loop, and the statements a caller runs after it (re-offering parked rows,
 *  clearing wait notes) update by predicate over rows outside `rows`. It comes after the sweeps
 *  because a pass holds a run and then wants its step row, so holding the step row while waiting on
 *  that run would deadlock with it, and before the DAG reset, since every DAG writer (a module's
 *  guarded write included) takes its step row first. `rowsHeld` skips it for a call made after the
 *  task row was bumped, where `rowsActivatedMeanwhile` already holds the rows: a pass holding a step
 *  row waits for the task row, so a batch that waited there would deadlock with it. The carried_*
 *  fold reads each row again once it is held: `rows` was read before the transaction, and a fold or
 *  idle write that landed since would otherwise be overwritten.
 *  Guarded pins widen the held-row read only to same-round forward rows. The
 *  returned rows are additions beyond the caller's set, with pre-reset liveness,
 *  so callers can include them in audit and post-commit sandbox cleanup.
 *  Exported for the unit test. */
function throwGuardOwnedSkip(): never {
  throw new HttpError(
    409,
    'Step was skipped by a guard; retry the span entry instead',
    'guard-owned-skip',
  );
}

/** Read once before the action owns any reset rows. An unreadable config resets as before claim
 *  parking; a journalled plan stays partial either way. */
async function readClaimResetMode(db: ReturnType<typeof getDb>, taskId: string): Promise<boolean> {
  return (await claimParkingEnabled().catch(() => false)) || (await hasDagBatchJournal(db, taskId));
}

export async function resetRowsForRerun(
  tx: DbHandle,
  taskId: string,
  rows: (typeof schema.taskSteps.$inferSelect)[],
  now: Date,
  opts: {
    retryId?: string;
    rowsHeld?: boolean;
    rerunFrom?: Pick<typeof schema.taskSteps.$inferSelect, 'round' | 'runSeq' | 'stepIndex'>;
    /** Switch snapshot read by the action before its reset transaction. */
    partialClaims?: boolean;
    lateLockWaitMs?: number;
    preserveGuards?: boolean;
    executionContract?: unknown;
    /** Rescan after a retained producer even when the initial reset set is empty. */
    invalidateGuardsAfter?: typeof schema.taskSteps.$inferSelect;
    /** A Retry's clicked row: re-read under the step locks, refused when a guard now owns its skip. */
    refuseGuardOwnedSkipId?: string;
  } = {},
): Promise<(typeof schema.taskSteps.$inferSelect)[]> {
  if (rows.length === 0 && !opts.invalidateGuardsAfter) return [];
  let executionContract = opts.executionContract;
  // Production callers pass their loaded pin. Direct callers may omit it.
  if (executionContract === undefined) {
    const [taskPin] = await tx
      .select({ executionContract: schema.tasks.executionContract })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .limit(1);
    executionContract = taskPin?.executionContract;
  }
  const guarded =
    executionContract != null && parseExecutionContract(executionContract).guardedSpans.length > 0;
  const anchor = guarded && !opts.preserveGuards ? opts.invalidateGuardsAfter : undefined;
  if (rows.length === 0 && !anchor) return [];
  const ids = rows.map((r) => r.id);
  // The rows a pass activated meanwhile are held already (`rowsHeld`) and the task row is bumped:
  // their runs get the same bounded wait as a held row, refusing a longer hold.
  if (opts.rowsHeld)
    await refusingWhenLocked(
      tx,
      () => sweepRunsOf(tx, ids, now, { lockFirst: true }),
      opts.lateLockWaitMs,
    );
  else await sweepRunsOf(tx, ids, now);
  const locked = opts.rowsHeld ? rows : await lockStepRows(tx, eq(schema.taskSteps.taskId, taskId));
  // Re-running 06c-dag-execute (or any step whose set includes it) must also clear the wedged
  // DAG level: resetting task_steps alone leaves task_dag_issues failed_unrecoverable, so
  // resolveDagPhase re-derives the same failure and the step re-halts identically. No-op when
  // the task has no DAG / no stuck issue. Step rows first, as every DAG writer takes them.
  // A late reset already holds step/task rows and leaves the batch journal to the executor,
  // which adopts reopened settled issues.
  await resetDagCurrentLevelForRetry(
    tx,
    taskId,
    opts.partialClaims ?? false,
    !opts.rowsHeld,
    opts.retryId ? ids : [],
  );
  // The caller's unlocked read can predate a span entry's guard skip; this read is current.
  if (opts.refuseGuardOwnedSkipId) {
    const [current] = await tx
      .select()
      .from(schema.taskSteps)
      .where(eq(schema.taskSteps.id, opts.refuseGuardOwnedSkipId))
      .limit(1);
    if (current && isGuardOwnedSkip(current, executionContract)) throwGuardOwnedSkip();
  }
  // This transaction holds the rows now (the batch above, or the caller's lock under rowsHeld), so
  // this read is current; `rows` is the caller's read from before the transaction began.
  const forward = guarded
    ? or(
        ...[...rows, ...(anchor ? [anchor] : [])].map((row) =>
          and(
            eq(schema.taskSteps.round, row.round),
            row.runSeq != null
              ? gte(schema.taskSteps.runSeq, row.runSeq)
              : gte(schema.taskSteps.stepIndex, row.stepIndex),
          ),
        ),
      )
    : undefined;
  const loaded = await tx
    .select()
    .from(schema.taskSteps)
    .where(
      guarded
        ? and(
            inArray(
              schema.taskSteps.id,
              locked.map((r) => r.id),
            ),
            or(inArray(schema.taskSteps.id, ids), forward),
          )
        : inArray(schema.taskSteps.id, ids),
    );
  const held = guardResetRows(
    loaded,
    [...loaded.filter((r) => ids.includes(r.id)), ...(anchor ? [anchor] : [])],
    opts.preserveGuards === true,
  ).filter((r) => r.id !== anchor?.id || ids.includes(r.id));
  // A guard decision (and even its first run) can land after the caller's read.
  // These extra rows were not in the first run sweep. We hold steps now, so
  // bound the wait for a busy run rather than wait indefinitely in reverse lock order.
  const extraIds = held.filter((r) => !ids.includes(r.id)).map((r) => r.id);
  if (extraIds.length) {
    await refusingWhenLocked(
      tx,
      () => sweepRunsOf(tx, extraIds, now, { lockFirst: true }),
      opts.lateLockWaitMs,
    );
    ids.push(...extraIds);
  }
  await supersedeClaimParks(tx, taskId, held);
  await keepLegacyUploadImport(tx, taskId, held);
  await invalidateDeliveries(tx, taskId, held, now.toISOString());
  for (const r of held) {
    const recheck = r.id === opts.retryId ? migrationToRecheck(r) : null;
    const preserveGeneration = opts.preserveGuards && r.guardState != null;
    const cleanupRetry =
      r.stepId === '12-worktree-cleanup' &&
      (await rememberCleanupDefaults(
        tx,
        r,
        preserveGeneration ? r.rerunGeneration : r.rerunGeneration + 1,
      ));
    const contrib = computeFoldContribution(r, now.getTime());
    await tx
      .update(schema.taskSteps)
      .set({
        status: 'pending',
        detectOutput: recheck ? r.detectOutput : knowledgeRetry(r),
        formSchema: recheck ? r.formSchema : null,
        formValues: recheck ? r.formValues : null,
        ...(cleanupRetry ? { pauseFormOnRetry: true } : {}),
        output: null,
        applyReceipt: recheck,
        aiFixContext: null,
        ...(guarded && !opts.preserveGuards ? { guardState: null } : {}),
        ...(preserveGeneration
          ? {}
          : {
              rerunGeneration: sql`${schema.taskSteps.rerunGeneration} + 1`,
            }),
        // The recap describes the run being discarded. Left behind it reads as the new
        // run's recap the moment the step goes green again.
        summary: null,
        // Same for the degraded note, which describes the OUTPUT being cleared above. Its
        // only writer is the done finalize, so it self-clears on a re-run that succeeds and
        // lingers on one that does not — captioning a failed step with the fallback the
        // PREVIOUS run took. Cleared wherever output is.
        degradedNote: null,
        // Loop state must reset too. A stale iterationCount/iterations makes a re-run loop
        // step (e.g. spec quality) resume at the old count — past its budget — and carry the
        // prior passes forward instead of starting a clean loop.
        iterations: [],
        iterationCount: 0,
        mergeResolveState: mergeStateForReset(r, opts.rerunFrom),
        statusMessage: null,
        // Describes attempts this reset is superseding above, and rejectedReplyCount (which gates
        // the "re-ran automatically" card) goes back to 0 with them — so the note has to go
        // too, or it explains runs the card no longer admits to.
        warningMessage: null,
        errorMessage: null,
        errorHint: null,
        startedAt: null,
        endedAt: null,
        idleMs: 0,
        waitingStartedAt: null,
        integrationWait: null,
        userActiveMs: 0,
        carriedWorkMs: r.carriedWorkMs + contrib.workMs,
        carriedIdleMs: r.carriedIdleMs + contrib.idleMs,
        carriedUserActiveMs: r.carriedUserActiveMs + contrib.userActiveMs,
        updatedAt: now,
      })
      .where(eq(schema.taskSteps.id, r.id));
  }
  // A pass records a run only under its row's lock, so each write above waited for one it was
  // recording and every later one is refused: this finds whatever the first sweep missed.
  await sweepRunsOf(tx, ids, now);
  return held.filter((row) => extraIds.includes(row.id));
}

const ACTIVE_STEP_STATUSES = ['running', 'waiting_cli', 'waiting_form'] as const;

/** The rows a retry or resume leaves active outside the set it resets, such as another round's
 *  step. The action moves the task to its own step, so these are work the task has left; kept
 *  active, each makes the worker's other-step guard refuse every advance the action queues, and
 *  the task stops with nothing running. With a target, also invalidate pending durable
 *  work downstream in its round, including save decisions recovery left pending.
 *  Exported for the unit test. */
export function rowsLeftActive<
  T extends {
    id: string;
    status: string;
    stepId?: string;
    round?: number;
    runSeq?: number | null;
    stepIndex?: number;
    claimWaitId?: string | null;
    applyReceipt?: unknown;
    guardState?: unknown;
  },
>(
  rows: T[],
  kept: readonly string[],
  target?: Pick<typeof schema.taskSteps.$inferSelect, 'round' | 'runSeq' | 'stepIndex'>,
): T[] {
  return rows.filter(
    (r) =>
      !kept.includes(r.id) &&
      ((ACTIVE_STEP_STATUSES as readonly string[]).includes(r.status) ||
        // A pending claim is admitted work too. A move to another round must
        // invalidate its live park rather than leave an abandoned timing span.
        r.claimWaitId != null ||
        (target != null &&
          r.status === 'pending' &&
          hasDurableApplyState(r) &&
          r.round === target.round &&
          (target.runSeq != null
            ? r.runSeq != null && r.runSeq > target.runSeq
            : r.stepIndex != null && r.stepIndex > target.stepIndex))),
  );
}

/** Save decisions live outside the step row and have no apply receipt. Reset even
 * a pristine pending save row: advancing its generation is harmless and avoids
 * racing publication of a decision in another metadata table. */
function hasDurableApplyState(row: {
  stepId?: string;
  claimWaitId?: string | null;
  applyReceipt?: unknown;
  guardState?: unknown;
  mergeResolveState?: unknown;
}): boolean {
  return (
    (row.stepId === '12-worktree-cleanup' && row.mergeResolveState != null) ||
    row.applyReceipt != null ||
    row.guardState != null ||
    row.claimWaitId != null ||
    row.stepId === '11g-save-database'
  );
}

/** The action already holds step/task rows. Wait out brief benign holds, but roll
 *  back on a longer hold (55P03), since waiting indefinitely can close a cycle. */
export async function refusingWhenLocked<T>(
  tx: DbHandle,
  run: () => Promise<T>,
  timeoutMs = LATE_LOCK_WAIT_MS,
): Promise<T> {
  try {
    return await boundedLockWait(tx, run, timeoutMs);
  } catch (err) {
    if (isLockNotAvailable(err)) {
      throw new HttpError(503, 'The task changed while this was being applied; try again');
    }
    throw err;
  }
}

/** Rows a pass activated between the action's read and its epoch bump. The worker's claim checks
 *  the epoch under the task row's lock, so after the bump this set is final. */
async function rowsActivatedMeanwhile(tx: DbHandle, taskId: string, kept: readonly string[]) {
  return refusingWhenLocked(tx, () =>
    tx
      .select()
      .from(schema.taskSteps)
      .where(
        and(
          eq(schema.taskSteps.taskId, taskId),
          inArray(schema.taskSteps.status, [...ACTIVE_STEP_STATUSES]),
          ...(kept.length > 0 ? [notInArray(schema.taskSteps.id, [...kept])] : []),
        ),
      )
      // The rows are normally held by the id-ordered batch already, and FOR UPDATE on a row held
      // FOR NO KEY UPDATE is an upgrade that conflicts with the KEY SHARE a pass's run insert holds
      // on it: a 503 for a row this transaction holds itself.
      .for('no key update'),
  );
}

/** A row whose CLI may still be running in a sandbox. */
const isLive = (r: { status: string }) => r.status === 'running' || r.status === 'waiting_cli';

/** The id-ordered batch of the task's step rows for an action that resets `leftActive`, taken only
 *  after those rows' runs are swept: a pass holds a run and then wants its step row, so a batch held
 *  across the sweep `resetRowsForRerun` makes would deadlock with it. The DAG level is cleared once
 *  the batch holds the rows, since DAG writers take their step row first. That reset repeats the sweep
 *  and finds nothing. */
async function lockRowsForMove(
  tx: DbHandle,
  taskId: string,
  leftActive: readonly { id: string }[],
  now: Date,
  partialClaims: boolean,
): Promise<void> {
  if (leftActive.length === 0) return;
  await sweepRunsOf(
    tx,
    leftActive.map((r) => r.id),
    now,
  );
  await lockStepRows(tx, eq(schema.taskSteps.taskId, taskId));
  await resetDagCurrentLevelForRetry(tx, taskId, partialClaims);
}

/** Take the task back to `step` for an action that re-runs it where it stands: reset the rows the
 *  task leaves active, point the task at the step under a new epoch, then reset what a pass
 *  activated before that bump. Runs in the action's transaction, after the step's own writes; the
 *  caller kills sandboxes only once that commits, as Retry does, since the sweep can refuse it. */
async function moveTaskToStep(
  tx: DbHandle,
  taskId: string,
  step: Pick<
    typeof schema.taskSteps.$inferSelect,
    'id' | 'stepId' | 'runSeq' | 'stepIndex' | 'round'
  >,
  leftActive: (typeof schema.taskSteps.$inferSelect)[],
  now: Date,
  opts: {
    fromFailed?: boolean;
    partialClaims?: boolean;
    preserveGuards?: boolean;
    executionContract?: unknown;
    liftPause?: { read: Date; role: string | undefined; actorUserId: string };
  } = {},
) {
  // The task leaves `failed` here for every caller, so the revival checks sit here too.
  await refuseReviveBesideLive(tx, taskId);
  const extra = await resetRowsForRerun(tx, taskId, leftActive, now, {
    rerunFrom: step,
    preserveGuards: opts.preserveGuards,
    executionContract: opts.executionContract,
    partialClaims: opts.partialClaims,
  });
  await guardClaimRevival(tx, taskId);
  const [bumped] = await tx
    .update(schema.tasks)
    .set({
      status: 'running',
      errorMessage: null,
      completedAt: null,
      allowanceAutoResumeCount: 0,
      currentStepId: step.stepId,
      currentStepIndex: step.runSeq ?? step.stepIndex,
      currentRound: step.round,
      orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
      ...CLEAR_ALLOWANCE_WATCH,
      updatedAt: now,
    })
    .where(
      opts.fromFailed
        ? and(eq(schema.tasks.id, taskId), eq(schema.tasks.status, 'failed'))
        : unendedTask(taskId),
    )
    .returning({ epoch: schema.tasks.orchestrationEpoch });
  if (!bumped) {
    throw new HttpError(409, opts.fromFailed ? RETRY_RACED_MESSAGE : ENDED_TASK_MESSAGE);
  }
  // A task Retry means "run it", so the hold it read goes with it, unless it is an administrator's.
  const resumeAudit = opts.liftPause
    ? await liftReadPause(
        tx,
        taskId,
        opts.liftPause.read,
        opts.liftPause.role,
        opts.liftPause.actorUserId,
      )
    : null;
  const late = await rowsActivatedMeanwhile(tx, taskId, [step.id]);
  const lateExtra = await resetRowsForRerun(tx, taskId, late, now, {
    rerunFrom: step,
    rowsHeld: true,
    preserveGuards: opts.preserveGuards,
    executionContract: opts.executionContract,
    partialClaims: opts.partialClaims,
  });
  return {
    epoch: bumped.epoch,
    leftActive: [...leftActive, ...extra, ...late, ...lateExtra],
    resumeAudit,
  };
}

/** A cancelled or completed task is not moved back to a step, as the task page offers no step
 *  action on one; the refusal throws inside the action's transaction, before any kill. */
const ENDED_TASK_MESSAGE = 'The task has ended and cannot be moved back to a step';
const RETRY_RACED_MESSAGE = 'The task is no longer failed; reload it to see what it is doing';

/** Task Retry for a task that failed on a step: re-run that step, at the round the task stopped
 *  in, instead of replaying the task from START, which re-derives every stored loop_back and pays
 *  each fix round again. The failed or live row and its downstream are reset, a parked row is
 *  re-offered as it was, and a task no longer `failed` (a Cancel landing first) is a 409 with
 *  nothing changed. A `done` or `skipped` row is left as it is: its advance re-drives the hand-off
 *  it finished with. */
export async function retryTaskAtStep(
  db: Database,
  taskId: string,
  userId: string,
  target: typeof schema.taskSteps.$inferSelect,
  opts: { liftPause?: { read: Date; role: string | undefined; actorUserId: string } } = {},
): Promise<{ epoch: number } & Partial<SandboxKillResult>> {
  // The immutable task pin is authoritative even for callers outside the action route.
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { executionContract: true, customSteps: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  assertExecutionContractUsable(task.executionContract);
  assertCustomToolsSigningKey(task.customSteps);
  const rows = await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, taskId));
  const downstream = rows.filter(
    (r) =>
      r.round === target.round &&
      (r.status !== 'pending' || hasDurableApplyState(r)) &&
      (target.runSeq != null
        ? r.runSeq != null && r.runSeq > target.runSeq
        : r.stepIndex > target.stepIndex),
  );
  const cascade = new Set([target.id, ...downstream.map((r) => r.id)]);
  const reset = [
    ...(target.status === 'failed' ||
    isLive(target) ||
    (target.status === 'pending' && target.waitingStartedAt == null && hasDurableApplyState(target))
      ? [target]
      : []),
    ...downstream,
    ...rows.filter((r) => !cascade.has(r.id) && isLive(r)),
  ];
  const now = new Date();
  const partialClaims = await readClaimResetMode(db, taskId);
  const moved = await withClaimRevival(db, taskId, async (tx) => {
    await admitNewWork(tx);
    await refuseReviveBesideLive(tx, taskId);
    // Runs first and step rows after, the order a pass takes them in.
    const cancelled = await cancelLiveRuns(tx, taskId, 'user', now);
    const extra = await resetRowsForRerun(tx, taskId, reset, now, {
      retryId: target.id,
      rerunFrom: target,
      executionContract: task.executionContract,
      partialClaims,
    });
    const resetWithExtra = [...reset, ...extra];
    // An empty `reset` takes no batch above; the statements below write rows outside it.
    await lockStepRows(tx, eq(schema.taskSteps.taskId, taskId));
    await reofferParkedSteps(
      tx,
      taskId,
      now,
      resetWithExtra.map((r) => r.id),
      task.executionContract,
    );
    // A wait note on a row that is not waiting describes a park that has ended.
    await tx
      .update(schema.taskSteps)
      .set({ statusMessage: null, updatedAt: now })
      .where(
        and(
          eq(schema.taskSteps.taskId, taskId),
          inArray(schema.taskSteps.status, ['pending', 'skipped']),
          isNotNull(schema.taskSteps.statusMessage),
        ),
      );
    const result = await moveTaskToStep(tx, taskId, target, [], now, {
      fromFailed: true,
      executionContract: task.executionContract,
      partialClaims,
      liftPause: opts.liftPause,
    });
    const touched = [...resetWithExtra, ...result.leftActive];
    await tx.insert(schema.taskEvents).values({
      taskId,
      taskStepId: target.id,
      eventType: 'task.retried',
      payload: {
        by: userId,
        stepId: target.stepId,
        round: target.round,
        priorStatus: target.status,
        reset: touched.map((r) => ({ stepId: r.stepId, round: r.round })),
      },
    });
    return {
      epoch: result.epoch,
      live: cancelled.length > 0 || touched.some(isLive),
      resumeAudit: result.resumeAudit,
    };
  });
  if (moved.resumeAudit) logAuditEvent(moved.resumeAudit);
  let sandboxKill: SandboxKillResult | undefined;
  if (moved.live) {
    sandboxKill = await killTaskSandboxes(taskId);
    logger[sandboxKill.killConfirmed ? 'info' : 'warn'](
      { taskId, ...sandboxKill },
      'task retry sandbox cleanup',
    );
  }
  await addBestEffort(
    () =>
      getTaskQueue().add(
        TASK_JOB_NAMES.ADVANCE_STEP,
        {
          taskId,
          userId,
          stepId: target.stepId,
          round: target.round,
          epoch: moved.epoch,
        } as TaskJobPayload,
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      ),
    'step advance not queued; the stalled sweep will queue it',
    { taskId, stepId: target.stepId },
  );
  return { epoch: moved.epoch, ...sandboxKill };
}
function unendedTask(taskId: string) {
  return and(
    eq(schema.tasks.id, taskId),
    notInArray(schema.tasks.status, ['cancelled', 'completed']),
  );
}

/** Supersede the step's trailing FAILED non-mining invocation, if it has one, and answer which.
 *
 *  The fan-out arm of `resume` marks the dead terminals and hands back to the worker — but
 *  `resolveLlmPhase` runs BEFORE `resolveAgentMiningPhase`, so a trailing failed invocation fails
 *  the step on the very next advance and the marker is never read. Observed on task 977e1c5a:
 *  "Re-run 5 failed terminals" wrote `step.resume` and `step.failed` 0.5s apart, twice, with
 *  `user_retry_requested_at` still set on all five mining rows afterwards. The loop arm supersedes
 *  its failed pass for the same reason; the fan-out arm returns long before reaching that code.
 *
 *  Narrower than the loop arm's blanket supersede on purpose. This arm can target a DEGRADED
 *  (`done`) step whose trailing invocation SUCCEEDED and is not yet consumed, and superseding that
 *  would throw away good output and buy a fresh CLI call for nothing. `agent_mining` rows are
 *  excluded for the same reason — the fan-out's results live on `task_step_agent_minings`, which
 *  `retryMiningAgents` reads `cli_invocation_id` off, and `resolveLlmPhase` never reads them
 *  either. Filters and failure test mirror that resolver exactly, so the two cannot disagree
 *  about which row is the blocker. */
export async function supersedeBlockingInvocation(
  tx: DbHandle,
  taskStepId: string,
  now: Date,
): Promise<string | null> {
  const rows = await tx
    .select({
      id: schema.cliInvocations.id,
      endedAt: schema.cliInvocations.endedAt,
      exitCode: schema.cliInvocations.exitCode,
      errorMessage: schema.cliInvocations.errorMessage,
    })
    .from(schema.cliInvocations)
    .where(
      and(
        eq(schema.cliInvocations.taskStepId, taskStepId),
        isNull(schema.cliInvocations.supersededAt),
        isNull(schema.cliInvocations.consumedAt),
        ne(schema.cliInvocations.mode, 'agent_mining'),
      ),
    )
    .orderBy(desc(schema.cliInvocations.createdAt))
    .limit(1);
  const blocker = rows[0];
  if (!blocker || blocker.endedAt == null) return null;
  // A non-zero exit, a null exit (killed / orphaned), or any error text (a stream that ended
  // without a result) — the same three the resolver treats as a failed invocation.
  const failed =
    blocker.exitCode == null ||
    blocker.exitCode !== 0 ||
    (blocker.errorMessage?.trim().length ?? 0) > 0;
  if (!failed) return null;
  await tx
    .update(schema.cliInvocations)
    .set({ supersededAt: now })
    .where(eq(schema.cliInvocations.id, blocker.id));
  return blocker.id;
}

export const stepRoutes = new Hono<AppEnv>();

stepRoutes.get('/:id/steps', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: {
      id: true,
      ignoreSavedStepClis: true,
      type: true,
      repositoryId: true,
      runListSnapshot: true,
      customSteps: true,
      derivedRunPlan: true,
      executionPath: true,
    },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  const stepRows = await db
    .select()
    .from(schema.taskSteps)
    .where(eq(schema.taskSteps.taskId, id))
    // Run-list order — kept identical to GET /tasks/:id (index.ts). run_seq is the
    // step's position in buildRunList (worker-stamped), monotonic with true run order
    // even for steps reused across task types or inserted mid-pipeline on a resumed task
    // — cases where createdAt (created out of run order) and stepIndex alone (global
    // offset, not run-monotonic for reused steps) both misorder. round is primary so a
    // fix loop's round-N rows (same step, higher round) stay grouped after round 0.
    // Legacy rows with null run_seq fall back to createdAt (Postgres sorts NULLs last).
    .orderBy(
      asc(schema.taskSteps.round),
      asc(schema.taskSteps.runSeq),
      asc(schema.taskSteps.createdAt),
      asc(schema.taskSteps.stepIndex),
    );
  const flags = await loadTaskStepFlags(db, task);
  const enriched = await enrichStepsWithCliPreferences(
    db,
    flags,
    userId,
    stepRows,
    id,
    task.ignoreSavedStepClis,
  );
  const withSkip = await enrichStepsWithSkipFlag(db, flags, id, enriched);
  const withStats = await enrichStepsWithCliStats(db, id, withSkip);
  const withActiveRole = await enrichStepsWithActiveRole(db, flags, id, withStats);
  const steps = await projectTaskStepOutputRoles(
    db,
    task,
    await enrichStepsWithAgentCounts(db, id, withActiveRole),
  );
  return c.json({ steps });
});

// RAG query telemetry for a step: the rag_search calls made during the step's
// run window (historical time-window attribution, independent of invocation
// bindings). Drives the "Show RAG stats" panel and the step DTO's query count.
// Cards supply stepRowId to select their exact round. Without it, retain the
// legacy logical-step lookup for callers of the original route.
stepRoutes.get('/:id/steps/:stepId/rag-queries', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const stepId = c.req.param('stepId');
  const stepRowId = c.req.query('stepRowId');
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  if (stepRowId !== undefined && !z.uuid().safeParse(stepRowId).success)
    throw new HttpError(404, 'Step not found');
  const step = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, id),
      eq(schema.taskSteps.stepId, stepId),
      stepRowId !== undefined ? eq(schema.taskSteps.id, stepRowId) : undefined,
    ),
    columns: { startedAt: true, endedAt: true },
  });
  if (stepRowId !== undefined && !step) throw new HttpError(404, 'Step not found');
  if (!step?.startedAt) return c.json({ queries: [] });
  const end = step.endedAt ?? new Date();

  const queries = await db
    .select({
      id: schema.ragQueryLog.id,
      query: schema.ragQueryLog.query,
      topK: schema.ragQueryLog.topK,
      usageAssessment: schema.ragQueryLog.usageAssessment,
      hitCount: schema.ragQueryLog.hitCount,
      kbHits: schema.ragQueryLog.kbHits,
      codeHits: schema.ragQueryLog.codeHits,
      runbookHits: schema.ragQueryLog.runbookHits,
      learningHits: schema.ragQueryLog.learningHits,
      maxRrf: schema.ragQueryLog.maxRrf,
      maxDense: schema.ragQueryLog.maxDense,
      createdAt: schema.ragQueryLog.createdAt,
    })
    .from(schema.ragQueryLog)
    .where(stepRagQueryWindow(id, step.startedAt, end))
    .orderBy(asc(schema.ragQueryLog.createdAt));

  return c.json({ queries });
});

// What the task's runs USED, per step, from cli_invocations.tool_usage: personas, skills, MCP
// tools, sub-agents and native tool calls. Drives the task page's "Agents, skills and tools
// used" panel. Attributed by the same coalesce(task_step_id, summary_for_step_id) fold as the
// step badges (enrichStepsWithCliStats), so the panel reconciles with them; a step with no
// attributed invocation carries `usage: null`, which the client renders as a dash and never as
// zeros. Totals are summed here with the shared pure merge so the browser does no arithmetic.
// The call groups come from the brokers' own logs, not from the rollup, so replaced runs count.
stepRoutes.get('/:id/tool-usage', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  const [rollup, stepRows, customCalls, integrationCalls] = await Promise.all([
    rollupToolUsage(db, {
      where: rolledUpRunsOf(id),
      perStep: true,
    }),
    db
      .select({
        id: schema.taskSteps.id,
        stepId: schema.taskSteps.stepId,
        round: schema.taskSteps.round,
        title: schema.taskSteps.title,
      })
      .from(schema.taskSteps)
      .where(eq(schema.taskSteps.taskId, id))
      // The run-list order GET /tasks/:id uses, for the same reasons it gives there.
      .orderBy(
        asc(schema.taskSteps.round),
        asc(schema.taskSteps.runSeq),
        asc(schema.taskSteps.createdAt),
        asc(schema.taskSteps.stepIndex),
      ),
    loadCustomToolCalls(db, id),
    loadIntegrationCalls(db, id),
  ]);

  const byStep = new Map<string, ToolUsageStepRow>();
  const rowFor = (key: string): ToolUsageStepRow => {
    const known = byStep.get(key);
    if (known) return known;
    const created = emptyToolUsageStepRow();
    byStep.set(key, created);
    return created;
  };
  for (const r of rollup.coverage) {
    if (!r.stepKey) continue;
    const row = rowFor(r.stepKey);
    row.runs += r.total;
    row.observable += r.observable;
    row.partial += r.partial;
    row.unobservable += r.unobservable;
    row.inFlight += r.inFlight;
    row.unrecorded += r.total - r.recorded - r.inFlight;
  }
  for (const r of rollup.personasAssigned) {
    if (r.stepKey) rowFor(r.stepKey).personasAssigned.push({ id: r.id, n: r.runs });
  }
  for (const r of rollup.personasRead) {
    if (r.stepKey) rowFor(r.stepKey).personasRead.push({ id: r.id, n: r.n });
  }
  for (const r of rollup.skillsInvoked) {
    if (r.stepKey) rowFor(r.stepKey).skillsInvoked.push({ id: r.id, n: r.n });
  }
  for (const r of rollup.skillsRead) {
    if (r.stepKey) rowFor(r.stepKey).skillsRead.push({ id: r.id, n: r.n });
  }
  for (const r of rollup.mcpTools) {
    if (r.stepKey) {
      rowFor(r.stepKey).mcp.push({ server: r.server, tool: r.tool, calls: r.calls });
    }
  }
  for (const r of rollup.subagents) {
    if (r.stepKey) rowFor(r.stepKey).subagents.push({ id: r.id, n: r.n });
  }
  for (const r of rollup.nativeTools) {
    if (r.stepKey) rowFor(r.stepKey).toolCalls += r.n;
  }
  // The merge of one row is its own normalisation: lists ordered by count, then id.
  for (const [key, row] of byStep) byStep.set(key, sumToolUsageSteps([row]));

  const totals = sumToolUsageSteps([...byStep.values()]);
  return c.json({
    taskId: id,
    steps: stepRows.map((s) => ({
      stepRowId: s.id,
      stepId: s.stepId,
      round: s.round,
      title: s.title,
      usage: byStep.get(s.id) ?? null,
      customTools: customCalls.byStep.get(s.id) ?? [],
      integrations: integrationCalls.byStep.get(s.id) ?? [],
    })),
    totals,
    coverage: {
      total: totals.runs,
      observable: totals.observable,
      partial: totals.partial,
      unobservable: totals.unobservable,
      unrecorded: totals.unrecorded,
      inFlight: totals.inFlight,
    },
    callTotals: { customTools: customCalls.all, integrations: integrationCalls.all },
  });
});

// Increment a step's user-active time. The browser measures the focused-and-
// visible time the user spends while the step waits for input (waiting_form)
// and posts it here in small increments. deltaMs is clamped per request to
// bound clock jumps / abuse (the client flushes roughly every 10s). No status
// guard: a flush can legitimately land just after the step leaves waiting_form.
const userActiveRequestSchema = z.object({
  deltaMs: z.number().int().min(0).max(60_000),
});

stepRoutes.post('/:id/steps/:stepRowId/user-active', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  // The step ROW id (unique per fix-loop round), NOT the stepId — a stepId maps to
  // one row per round, so updating by stepId would add the time onto every round and
  // double-count it in the task total.
  const stepRowId = c.req.param('stepRowId');
  const { deltaMs } = userActiveRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');

  if (deltaMs > 0) {
    await db
      .update(schema.taskSteps)
      .set({
        userActiveMs: sql`${schema.taskSteps.userActiveMs} + ${deltaMs}`,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.taskSteps.id, stepRowId), eq(schema.taskSteps.taskId, id)));
  }

  return c.json({ ok: true });
});

stepRoutes.post('/:id/steps/:stepId/submit', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const stepId = c.req.param('stepId');
  const body = submitStepRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: {
      id: true,
      status: true,
      type: true,
      repositoryId: true,
      deadAt: true,
      executionContract: true,
      customSteps: true,
    },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  // The answer reopens a failed task, which is new work.
  if (task.status === 'failed') await assertNewWorkAllowed();
  refuseDeadTask(task);
  assertExecutionContractUsable(task.executionContract);
  // Answering a failed upgrade's form revives it, which the index refuses; this names the live one.
  if (task.status === 'failed' && task.type === 'onboarding_upgrade' && task.repositoryId) {
    await refuseBesideLiveUpgrade(db, task.repositoryId);
  }

  // Target the row awaiting submission: filter to waiting_form + the latest round, so a
  // round > 0 parked form (a fix-loop escalation gate or a manual-mode fix round) is
  // submitted, not the original round-0 row of the same stepId (which is already done).
  const stepRows = await db
    .select()
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, id),
        eq(schema.taskSteps.stepId, stepId),
        eq(schema.taskSteps.status, 'waiting_form'),
      ),
    )
    .orderBy(desc(schema.taskSteps.round))
    .limit(1);
  const step = stepRows[0];
  if (!step) throw formNotWaiting('form submission', stepId);
  // A stale tab needs the reload code even when its answer fails the new schema.
  // Neither latched gate transforms its submitted values before storage.
  if (await insightGateLatched(db, id, stepId)) {
    if (
      body.stepRowId !== step.id ||
      (step.waitingStartedAt === null
        ? step.formValues === null || !isDeepStrictEqual(step.formValues, body.values)
        : new Date(body.waitingStartedAt as string).getTime() !==
          step.waitingStartedAt.getTime()) ||
      typeof body.waitingStartedAt !== 'string'
    )
      throw formStale();
  }

  // Upgrade the same persisted 06 schema the display and worker readers use. Keep all
  // other fields sparse: their existing defaults/presets are resolved by 06 apply.
  const submitSchema = upgradeRunConfigSchema(
    stepId,
    (step.formSchema as FormSchema | null) ?? null,
  );
  let submittedValues = body.values;
  // An identical retry wakes an answer accepted under the rules in force at the time.
  // Keep the original checks for those retries and leave new answers sparse for the worker.
  const alreadyAnswered = step.waitingStartedAt === null && step.formValues !== null;
  if (
    submitSchema &&
    (!alreadyAnswered || stepId === '06-run-config' || stepId === '01-declare-deps')
  ) {
    const validated = validateFormValues(submitSchema, body.values, {
      strictRequired: !alreadyAnswered,
    });
    if (!validated.success) throw new HttpError(400, validated.issues.join('; '));
    if (stepId === '06-run-config')
      submittedValues = { ...body.values, autoActOnInsights: validated.data.autoActOnInsights };
  }
  if (stepId === '06-run-config' && !INSIGHT_AUTO_ACTION_AVAILABLE) {
    submittedValues = { ...submittedValues, autoActOnInsights: false };
  }
  const normalized = normalizeStepFormValues(stepId, submittedValues);
  if (!normalized.success) throw new HttpError(400, normalized.issues.join('; '));
  const values = normalized.data;
  if (
    stepId === '04-tooling-infrastructure' &&
    typeof values.ragConnectionString === 'string' &&
    values.ragConnectionString
  ) {
    assertUserPostgresDsn(values.ragConnectionString);
  }

  const now = new Date();
  const writeAnswer = async (tx: DbHandle) => {
    // A submit closes the wait before pickup changes waiting_form. Decide from the
    // held row so two submissions cannot both replace the accepted answer. A legacy
    // unmarked park with no values still accepts its first answer.
    const [held] = await tx
      .select({
        status: schema.taskSteps.status,
        waitingStartedAt: schema.taskSteps.waitingStartedAt,
        formValues: schema.taskSteps.formValues,
        updatedAt: schema.taskSteps.updatedAt,
      })
      .from(schema.taskSteps)
      .where(eq(schema.taskSteps.id, step.id))
      .for('no key update');
    if (!held || held.status !== 'waiting_form') throw formNotWaiting('form submission', stepId);
    if (held.waitingStartedAt === null && held.formValues !== null) {
      if (!isDeepStrictEqual(held.formValues, values))
        throw formNotWaiting('form submission', stepId);
      return { accepted: false, answeredAt: held.updatedAt };
    }
    // A retry that skipped validation cannot answer a new wait opened since the first read.
    if (alreadyAnswered) throw formNotWaiting('form submission', stepId);
    const answered = await tx
      .update(schema.taskSteps)
      .set({
        formValues: values,
        // Close the idle (waiting-for-input) period: fold the time since the step entered
        // waiting_form into idle_ms so the active-work timer excludes it. In SQL, on the locked row.
        idleMs: OPEN_WAIT_INTO_IDLE_MS,
        waitingStartedAt: null,
        integrationWait: null,
        updatedAt: now,
      })
      .where(stillParkedAsRead(step))
      .returning({ id: schema.taskSteps.id });
    if (stepId === '00-triage') {
      const [heldTask] = await tx
        .select({
          hasDerivedRunPlan: sql<boolean>`${schema.tasks.derivedRunPlan} IS NOT NULL`,
          executionPath: schema.tasks.executionPath,
        })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, id))
        .for('no key update');
      if (
        heldTask?.hasDerivedRunPlan &&
        heldTask.executionPath !== null &&
        values.path !== heldTask.executionPath
      )
        throw new HttpError(409, 'Create a new task to change path.', 'derived_path_pinned');
    }
    // Another closer took the row after it was read (a pass, Skip, a Retry, the PR poller): the answer, its
    // event and the advance are not this one's to add, and the throw rolls the transaction back.
    if (answered.length === 0) throw formNotWaiting('form submission', stepId);

    await appendTaskEvent(tx, id, step.id, 'step.form_submitted', {
      stepId,
      fieldCount: Object.keys(values).length,
      ...(stepId === '09-gate-2-verify-approval'
        ? { userId, generation: step.rerunGeneration, decision: values.decision }
        : stepId === '10-gate-3-commit'
          ? { userId, generation: step.rerunGeneration, commit: values.commit }
          : {}),
    });
    return { accepted: true, answeredAt: now };
  };
  const answer = await withClaimRevival(db, id, async (tx) => {
    let written: Awaited<ReturnType<typeof writeAnswer>>;
    if (!(await admitAnswer(tx, id))) {
      written = await writeAnswer(tx);
    } else {
      assertCustomToolsSigningKey(task.customSteps);
      await refuseReviveBesideLive(tx, id);
      assertClaimRevivalPrepared(id);
      written = await writeAnswer(tx);
      if (written.accepted) await reopenFailedTask(tx, id, now);
    }
    // Keep the accepted step row locked through this read, step before task as
    // Retry does. A takeover after commit makes an identical retry's wakeup stale.
    const [heldTask] = await tx
      .select({ epoch: schema.tasks.orchestrationEpoch })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, id))
      .for('share');
    if (!heldTask) throw new HttpError(404, 'Task not found');
    return { ...written, epoch: heldTask.epoch };
  });

  const payload: TaskJobPayload = {
    taskId: id,
    userId,
    stepId,
    round: step.round,
    // A first answer retains the ordinary submit timestamp guard. An identical
    // retry only wakes its saved answer: carrying values would also let it reopen
    // a failed task at pickup. It must not survive a newer Retry/reset either.
    ...(answer.accepted ? { formValues: values } : { epoch: answer.epoch }),
  };
  const queued = await addBestEffort(
    () =>
      getTaskQueue().add(TASK_JOB_NAMES.ADVANCE_STEP, payload, {
        // Collapse a repeated enqueue (including a lost acknowledgement) while
        // its job is live. A new park's accepted timestamp or epoch gets a new id.
        deduplication: {
          id: `form-submit-${step.id}-${answer.answeredAt.getTime()}-${answer.epoch}`,
        },
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
    'step advance not queued; the stalled sweep will queue it',
    { taskId: id, stepId },
  );

  return c.json({ ok: true, queued });
});

// Mid-step clarification answer (e.g. the merge-resolver asking how to resolve a
// conflict). Unlike /submit it must NOT overwrite form_values — the answer rides
// task_events; the worker reads the latest outstanding guidance on re-entry.
stepRoutes.post('/:id/steps/:stepId/clarify', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const stepId = c.req.param('stepId');
  const body = clarifyStepRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true, status: true, deadAt: true, executionContract: true, customSteps: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  // The answer reopens a failed task, which is new work.
  if (task.status === 'failed') await assertNewWorkAllowed();
  refuseDeadTask(task);
  assertExecutionContractUsable(task.executionContract);

  const stepRows = await db
    .select()
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, id),
        eq(schema.taskSteps.stepId, stepId),
        eq(schema.taskSteps.status, 'waiting_form'),
      ),
    )
    .orderBy(desc(schema.taskSteps.round))
    .limit(1);
  const step = stepRows[0];
  if (!step) throw formNotWaiting('clarification', stepId);

  const now = new Date();
  const writeAnswer = async (tx: DbHandle) => {
    // Persist the answer to task_events (NOT form_values) and close the idle period.
    await tx.insert(schema.taskEvents).values({
      taskId: id,
      taskStepId: step.id,
      eventType: MERGE_CLARIFICATION_ANSWERED_EVENT,
      payload: { answer: body.answer },
    });
    const answered = await tx
      .update(schema.taskSteps)
      .set(
        step.claimWaitId
          ? // The claim park owns this stamp. Its guidance answer re-offers the
            // continuation without closing/restamping the larger wait identity.
            { status: 'pending', updatedAt: now }
          : { idleMs: OPEN_WAIT_INTO_IDLE_MS, waitingStartedAt: null, updatedAt: now },
      )
      .where(stillParkedAsRead(step))
      .returning({ id: schema.taskSteps.id });
    // As in the submit: a row another closer took is refused, and the throw rolls back the answer event above.
    if (answered.length === 0) throw formNotWaiting('clarification', stepId);
    await appendTaskEvent(tx, id, step.id, 'step.clarified', { stepId });
  };
  await withClaimRevival(db, id, async (tx) => {
    // A live clarification continues its merge; only a failed task needs revival admission.
    if (!(await admitAnswer(tx, id))) return writeAnswer(tx);
    assertCustomToolsSigningKey(task.customSteps);
    await refuseReviveBesideLive(tx, id);
    assertClaimRevivalPrepared(id);
    await writeAnswer(tx);
    await reopenFailedTask(tx, id, now);
  });

  const payload: TaskJobPayload = { taskId: id, userId, stepId, round: step.round };
  const queued = await addBestEffort(
    () =>
      getTaskQueue().add(TASK_JOB_NAMES.ADVANCE_STEP, payload, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
    'step advance not queued; the stalled sweep will queue it',
    { taskId: id, stepId },
  );

  return c.json({ ok: true, queued });
});

/** Skip applies to a row that is failed or parked on its form. */
function refuseSkipOutsideParked(row: { status: string }): void {
  if (row.status !== 'failed' && row.status !== 'waiting_form') {
    throw new HttpError(409, `Cannot skip step in status ${row.status}`);
  }
}

stepRoutes.post('/:id/steps/:stepId/action', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const stepId = c.req.param('stepId');
  const body = stepActionRequestSchema.parse(await c.req.json());
  const db = getDb();

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
  });
  if (!task) throw new HttpError(404, 'Task not found');
  if (body.action !== 'abort') {
    await assertNewWorkAllowed();
    refuseDeadTask(task);
    assertExecutionContractUsable(task.executionContract);
  }

  // Act on the round the caller named. A fix-loop step recurs once per round
  // (round 0 = original pass), each rendered as its own row with its own
  // buttons, so the UI says which row's button was clicked. Fall back to the
  // latest round when unspecified. Without this, the query grabbed an arbitrary
  // (round-0) row, so Retry/Stop on a looped step reset the wrong round.
  const stepRows = await db
    .select()
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, id),
        eq(schema.taskSteps.stepId, stepId),
        body.round !== undefined ? eq(schema.taskSteps.round, body.round) : undefined,
      ),
    )
    .orderBy(desc(schema.taskSteps.round))
    .limit(1);
  const step = stepRows[0];
  if (!step) throw new HttpError(404, 'Step not found');

  let sandboxKill: SandboxKillResult | undefined;

  if (body.action === 'retry' && isGuardOwnedSkip(step, task.executionContract))
    throwGuardOwnedSkip();

  if (body.action === 'retry' || body.action === 'retry_ai' || body.action === 'resume')
    assertCustomToolsSigningKey(task.customSteps);

  if (body.action === 'retry') {
    // Retry resets a step (and its downstream) back to pending so the worker
    // can re-run it. Any status is retryable — including `running` and
    // `waiting_cli` on this step or any downstream. When a step in the
    // cascade is in-flight we force-kill its sandbox containers (steps run
    // sequentially within a task, so all `haive.task.id`-labelled containers
    // belong to the active step). The killed CLI process exits with non-zero
    // and the cli_invocations rows are about to be marked superseded anyway.
    // Downstream = steps that run AFTER this one in TRUE run order. run_seq (the
    // buildRunList position — the same key the task-detail endpoint sorts by) is
    // run-monotonic; step_index is a static per-workflow-type offset that is NOT
    // run-monotonic once step families interleave (env-replicate prelude spliced into a
    // workflow, run_app env steps). Keying downstream on step_index reset the wrong set
    // (missed earlier-running reused steps; swept genuinely-earlier ones). Fall back to
    // step_index only for legacy rows with no run_seq.
    // Scoped to the clicked card's ROUND, mirroring resetStepAndDownstream in the worker (the
    // two are intentional duplicates). Without the round predicate this swept every round: a
    // retry of 07b at round 7 also blanked the round 0-6 rows of every later step — their
    // output, form values and agent-mining rows deleted — even though the forward walk only
    // ever runs the current round's rows. Those earlier rows are settled history the task page
    // renders as its own cards, and a step's mining rows are the per-agent timeout history a
    // later round reads. Rows the walk has yet to materialise at this round simply do not exist
    // yet; upsertRow creates them pending when it reaches them, so nothing is left unreset.
    const targetSeq = step.runSeq;
    const downstream = await db
      .select()
      .from(schema.taskSteps)
      .where(
        and(
          eq(schema.taskSteps.taskId, id),
          eq(schema.taskSteps.round, step.round),
          targetSeq != null
            ? gt(schema.taskSteps.runSeq, targetSeq)
            : gt(schema.taskSteps.stepIndex, step.stepIndex),
        ),
      );

    const leftActive = rowsLeftActive(
      await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, id)),
      [step.id, ...downstream.map((r) => r.id)],
      step,
    );

    let newEpoch = 0;
    const partialClaims = await readClaimResetMode(db, id);
    const activatedMeanwhile = await withClaimRevival(db, id, async (tx) => {
      await admitNewWork(tx);
      await refuseReviveBesideLive(tx, id);
      const now = new Date();
      // Recovery can leave approved apply inputs on a pending row. An explicit
      // upstream rerun invalidates that receipt just as it invalidates a done row.
      const downstreamToReset = downstream.filter(
        (r) => r.status !== 'pending' || hasDurableApplyState(r),
      );
      // Retry resets the clicked step AND its downstream; see resetRowsForRerun for what a
      // reset blanks and why. Mirrors resetStepAndDownstream in the worker. A row still active
      // outside that set is reset with it: the retry moves the task away from it.
      const extra = await resetRowsForRerun(
        tx,
        id,
        [step, ...downstreamToReset, ...leftActive],
        now,
        {
          rerunFrom: step,
          executionContract: task.executionContract,
          partialClaims,
          retryId: step.id,
          refuseGuardOwnedSkipId: step.id,
        },
      );
      const resetLeftActive = [...leftActive, ...extra];
      // Per-step "Override and run": only the clicked step bypasses the
      // unsafe-for-local-models guard on re-run. A plain retry sets this false
      // (re-arming the guard); the override button sets it true. Scoped to
      // step.id so the downstream cascade keeps its own override state.
      // pauseFormOnRetry: a plain Retry makes the clicked step STOP at its form
      // even under auto-continue, so the user can edit a form that would otherwise
      // auto-submit. "Override and run" is an explicit run-it-now, so it does NOT
      // pause (hence `!== true`). One-shot — step-runner clears it on park. Scoped
      // to step.id like the override; the downstream cascade keeps auto-continuing.
      // cliTimeoutOverrideMs: "Retry with longer timeout" pins this step's CLI budget
      // to the minutes the user picked; every other retry path writes null, so the
      // escalating ladder applies again and no stale override outlives the run that
      // needed it. Same scoping as the two above.
      //
      // cliTimeoutLearnedMs: the same number is also EVIDENCE about this step, and evidence
      // must outlive the row. The pin alone died at the next round fork (upsertRow INSERTs a
      // fresh row), so a 120-minute choice at round 6 was back to the base budget at round 7.
      // Raise the high-water mark here and later rounds start from it. Omitted rather than
      // nulled on a plain retry: clearing the pin does not un-learn what the CLI did.
      const pinnedTimeoutMs = body.timeoutMinutes ? body.timeoutMinutes * 60_000 : null;
      await tx
        .update(schema.taskSteps)
        .set({
          localModelOverride: body.overrideLocalModel === true,
          // A kept migration receipt rechecks its file without parking at the form,
          // and only the park clears this flag, so it must not be set for that row.
          pauseFormOnRetry: body.overrideLocalModel !== true && !migrationToRecheck(step),
          cliTimeoutOverrideMs: pinnedTimeoutMs,
          ...(pinnedTimeoutMs
            ? {
                cliTimeoutLearnedMs: sql`greatest(coalesce(${schema.taskSteps.cliTimeoutLearnedMs}, 0), ${pinnedTimeoutMs})`,
              }
            : {}),
        })
        .where(eq(schema.taskSteps.id, step.id));
      await guardClaimRevival(tx, id);
      const bumped = await tx
        .update(schema.tasks)
        .set({
          status: 'running',
          errorMessage: null,
          completedAt: null,
          allowanceAutoResumeCount: 0,
          currentStepId: stepId,
          // run_seq (run-monotonic order), not step_index — mirrors the worker's
          // resolveCurrentStepIndex so the "Step index" label reflects true run order.
          currentStepIndex: step.runSeq ?? step.stepIndex,
          currentRound: step.round,
          // Bump the orchestration epoch so any advance-step job still queued from
          // before this retry is skipped as stale (a retry stops in-flight work first).
          orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
          ...CLEAR_ALLOWANCE_WATCH,
          updatedAt: now,
        })
        .where(unendedTask(id))
        .returning({ epoch: schema.tasks.orchestrationEpoch });
      if (!bumped[0]) throw new HttpError(409, ENDED_TASK_MESSAGE);
      newEpoch = bumped[0].epoch;
      const late = await rowsActivatedMeanwhile(tx, id, []);
      const lateExtra = await resetRowsForRerun(tx, id, late, now, {
        rerunFrom: step,
        rowsHeld: true,
        executionContract: task.executionContract,
        partialClaims,
      });
      late.push(...lateExtra);
      await tx.insert(schema.taskEvents).values({
        taskId: id,
        taskStepId: step.id,
        eventType: 'step.retry',
        payload: {
          stepId,
          note: body.note ?? null,
          priorStatus: step.status,
          cascadedSteps: downstreamToReset.length,
          leftActive: [...resetLeftActive, ...late].map((r) => ({
            stepId: r.stepId,
            round: r.round,
          })),
          overrideLocalModel: body.overrideLocalModel === true,
          timeoutMinutes: body.timeoutMinutes ?? null,
        },
      });
      return [...extra, ...late];
    });
    // Killed once the reset has committed and before the advance is queued: every run it reset is
    // superseded by then, so a dying run's completion changes nothing, and a reset that rolled back
    // (the 503 above) leaves every run alive.
    const cascadeIsActive =
      step.status === 'running' ||
      step.status === 'waiting_cli' ||
      [...downstream, ...leftActive, ...activatedMeanwhile].some(
        (r) => r.status === 'running' || r.status === 'waiting_cli',
      );
    if (cascadeIsActive) {
      sandboxKill = await killTaskSandboxes(id);
      logger[sandboxKill.killConfirmed ? 'info' : 'warn'](
        { taskId: id, stepId, ...sandboxKill },
        'step action sandbox cleanup',
      );
    }
    await addBestEffort(
      () =>
        getTaskQueue().add(
          TASK_JOB_NAMES.ADVANCE_STEP,
          // round is essential: handleAdvanceStep defaults a missing round to 0, so it
          // would resolve the round-0 (done) sibling of a fix-loop step and advance PAST
          // the pending retried round instead of re-running it (round-drop, cf. 1408fc9).
          { taskId: id, userId, stepId, round: step.round, epoch: newEpoch } as TaskJobPayload,
          {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 100,
          },
        ),
      'step advance not queued; the stalled sweep will queue it',
      { taskId: id, stepId },
    );
    return c.json({ ok: true, status: 'pending', ...sandboxKill });
  }

  if (body.action === 'resume') {
    // Resume a multi-iteration loop step from the pass that FAILED, keeping every
    // completed pass (unlike retry, which resets to pass 0). The user picks a
    // different CLI first (e.g. when one runs out of credits); resume re-dispatches
    // the failed pass with the now-selected provider. Only for a loop step that has
    // already completed ≥1 pass — otherwise there is nothing to preserve, use retry.
    // Resume is for loop steps: one that already completed ≥1 pass, OR a loop
    // step that failed on its very first pass (e.g. the CLI ran out of credits
    // before any pass finished). The latter has iterationCount 0 but is still
    // resumable — supersede the failed invocation and re-dispatch pass 0 with the
    // newly-picked CLI. A non-loop step (no cliRoles) at iterationCount 0 has
    // nothing to preserve — use Retry.
    // Fan-out arm, checked BEFORE the loop gate below. Keep every saved reply and redo only
    // failed agents, or done agents whose reply is missing. A failed apply can leave ALL agent
    // rows done: reopen it with no retry markers so the worker folds those saved replies again.
    // A done step with no failed agents has already applied and must not be reopened here.
    //
    // Re-dispatch is the worker's job: retryMiningAgents honours the per-row marker even without
    // automatic retry budget. Never delete a missing row: consumers distinguish failed from absent.
    //
    // Refused while the fan-out is still in progress, BEFORE anything is written or killed. A
    // resume here is not "redo what died": `liveInCascade` below reads this step's own
    // `waiting_cli` and calls killTaskSandboxes, which destroys the sandboxes of the siblings
    // that are still working — and only the flagged rows are re-dispatched, so their verdicts
    // are simply lost. Scoped to THIS step's mining rows, never to downstream liveness: a
    // DEGRADED (`done`) step with live downstream work must still cascade-kill, and it can
    // never have live mining rows of its own (the barrier parks `waiting_cli` while any row is
    // pending/running). The web hides the button in this state too, but a stale tab or a direct
    // POST reaches here regardless.
    const liveAgents = await db
      .select({ id: schema.taskStepAgentMinings.id })
      .from(schema.taskStepAgentMinings)
      .where(
        and(
          eq(schema.taskStepAgentMinings.taskStepId, step.id),
          inArray(schema.taskStepAgentMinings.status, ['pending', 'running']),
        ),
      );
    refuseLiveFanout(liveAgents.length);
    const settledAgents = await db
      .select({
        id: schema.taskStepAgentMinings.id,
        status: schema.taskStepAgentMinings.status,
        output: schema.taskStepAgentMinings.output,
        rawOutput: schema.taskStepAgentMinings.rawOutput,
        cliInvocationId: schema.taskStepAgentMinings.cliInvocationId,
      })
      .from(schema.taskStepAgentMinings)
      .where(
        and(
          eq(schema.taskStepAgentMinings.taskStepId, step.id),
          inArray(schema.taskStepAgentMinings.status, ['done', 'failed']),
        ),
      );
    const failedAgents = settledAgents.filter((a) => a.status === 'failed');
    // The parsed payload takes precedence, just as it does for mining consumers. Empty prose
    // is not a saved reply; a structured payload is, even without a raw copy.
    const agentsToRetry = settledAgents.filter((a) => {
      if (a.status === 'failed') return true;
      const reply = a.output ?? a.rawOutput;
      return reply == null || (typeof reply === 'string' && reply.trim() === '');
    });
    // A fan-out loop with completed passes resumes its failed pass through the loop arm,
    // preserving that arm's invocation sweep and iteration response.
    const reapplySaved =
      step.status === 'failed' &&
      step.iterationCount <= 0 &&
      settledAgents.some((a) => a.status === 'done');
    if (failedAgents.length > 0 || reapplySaved) {
      const now = new Date();
      // A step that DEGRADED ended `done` and the task moved past it, so whatever consumed its
      // verdict (08c2, gate 2) must be invalidated — that verdict is about to change. A step
      // sitting `failed` has nothing downstream that ran, and cascading there would destroy
      // work for no reason. This conditional is also what keeps 09_5-skill-generation, the one
      // step that is both a fan-out AND a loop, from cascading when it fails mid-loop.
      const targetSeq = step.runSeq;
      const downstream =
        step.status === 'done'
          ? await db
              .select()
              .from(schema.taskSteps)
              .where(
                and(
                  eq(schema.taskSteps.taskId, id),
                  eq(schema.taskSteps.round, step.round),
                  targetSeq != null
                    ? gt(schema.taskSteps.runSeq, targetSeq)
                    : gt(schema.taskSteps.stepIndex, step.stepIndex),
                ),
              )
          : [];
      const downstreamToReset = downstream.filter(
        (r) => r.status !== 'pending' || hasDurableApplyState(r),
      );
      const leftActive = rowsLeftActive(
        await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, id)),
        [step.id, ...downstream.map((r) => r.id)],
        step,
      );
      let newEpoch = task.orchestrationEpoch;
      let retriedAgents = 0;
      const partialClaims = await readClaimResetMode(db, id);
      const activatedMeanwhile = await withClaimRevival(db, id, async (tx) => {
        await admitNewWork(tx);
        await refuseReviveBesideLive(tx, id);
        // Clear the step's OWN blocker before handing back to the worker; without it the marker
        // written below is never even read. See the helper for why. It goes first, ahead of the agent
        // rows: a Retry's sweep takes the runs and then deletes the agent rows, so holding an agent
        // row while waiting for a run closes a cycle with it.
        await supersedeBlockingInvocation(tx, step.id, now);
        const marked =
          agentsToRetry.length === 0
            ? []
            : await tx
                .update(schema.taskStepAgentMinings)
                // Missing replies are failed work, even if a retained prompt can no longer be
                // recovered. They must never reach apply as an empty successful reply.
                .set({ status: 'failed', userRetryRequestedAt: now, updatedAt: now })
                .where(
                  or(
                    ...agentsToRetry.map((a) =>
                      and(
                        eq(schema.taskStepAgentMinings.id, a.id),
                        eq(schema.taskStepAgentMinings.status, a.status),
                        a.cliInvocationId
                          ? eq(schema.taskStepAgentMinings.cliInvocationId, a.cliInvocationId)
                          : isNull(schema.taskStepAgentMinings.cliInvocationId),
                      ),
                    ),
                  ),
                )
                .returning({ id: schema.taskStepAgentMinings.id });
        // Downstream ONLY. The clicked step keeps its detectOutput / formSchema / formValues /
        // iterations / output and — the whole point — the `done` rows of the agents that
        // succeeded, which resetRowsForRerun would have deleted. A row still active outside that
        // set is reset too, as Retry resets one: the resume moves the task away from it.
        // The cascade regenerates producers, so invalidate their dependent decisions.
        // Rows merely left active are recovery and keep their stored branch.
        const guarded =
          task.executionContract != null &&
          parseExecutionContract(task.executionContract).guardedSpans.length > 0;
        // This one decision controls both taking the downstream batch and treating
        // it as held for the retained-row reset below.
        const downstreamBatchHeld = downstreamToReset.length > 0 || step.status === 'done';
        const extra = guarded
          ? await resetRowsForRerun(tx, id, downstreamToReset, now, {
              rerunFrom: step,
              executionContract: task.executionContract,
              partialClaims,
              // The anchor forces the batch even for an empty reset set.
              ...(downstreamBatchHeld ? { invalidateGuardsAfter: step } : {}),
            })
          : await resetRowsForRerun(tx, id, [...downstreamToReset, ...leftActive], now, {
              rerunFrom: step,
              preserveGuards: true,
              executionContract: task.executionContract,
              partialClaims,
            });
        if (guarded) {
          // The forward rescan also holds the batch when no initial row needed resetting.
          // Never wait on another run while holding that batch: refuse contention.
          await resetRowsForRerun(tx, id, leftActive, now, {
            rerunFrom: step,
            preserveGuards: true,
            executionContract: task.executionContract,
            partialClaims,
            rowsHeld: downstreamBatchHeld,
          });
        }
        const [held] = await tx
          .select()
          .from(schema.taskSteps)
          .where(eq(schema.taskSteps.id, step.id))
          .for('no key update');
        if (!held) throw new HttpError(404, 'Step not found');
        // The cascade was selected for this status (a degraded done row resets downstream).
        // Recheck the fan-out after the batch's lock too: a peer may have restarted its agents.
        const agentsNow = await tx
          .select({
            id: schema.taskStepAgentMinings.id,
            status: schema.taskStepAgentMinings.status,
          })
          .from(schema.taskStepAgentMinings)
          .where(eq(schema.taskStepAgentMinings.taskStepId, step.id));
        refuseLiveFanout(
          agentsNow.filter((a) => a.status === 'pending' || a.status === 'running').length,
        );
        const canReapply =
          held.status === 'failed' &&
          agentsToRetry.length === 0 &&
          agentsNow.some((a) => a.status === 'done');
        if (held.status !== step.status || (marked.length === 0 && !canReapply))
          throw notResumable();
        retriedAgents = marked.length;
        await tx
          .update(schema.taskSteps)
          .set({
            status: 'running',
            errorMessage: null,
            errorHint: null,
            endedAt: null,
            // Re-opening a closed row: bill the gap since it closed as idle, not work.
            idleMs: CLOSED_GAP_INTO_IDLE_MS,
            statusMessage: null,
            updatedAt: now,
          })
          .where(eq(schema.taskSteps.id, step.id));
        await startIfNeverStarted(tx, step.id);
        await guardClaimRevival(tx, id);
        const bumped = await tx
          .update(schema.tasks)
          .set({
            status: 'running',
            errorMessage: null,
            completedAt: null,
            allowanceAutoResumeCount: 0,
            currentStepId: stepId,
            currentStepIndex: step.runSeq ?? step.stepIndex,
            currentRound: step.round,
            // Bumped like a retry: this re-run invalidates any advance still queued against
            // the state it is replacing.
            orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
            ...CLEAR_ALLOWANCE_WATCH,
            updatedAt: now,
          })
          .where(unendedTask(id))
          .returning({ epoch: schema.tasks.orchestrationEpoch });
        if (!bumped[0]) throw new HttpError(409, ENDED_TASK_MESSAGE);
        newEpoch = bumped[0].epoch;
        const late = await rowsActivatedMeanwhile(tx, id, [step.id]);
        await resetRowsForRerun(tx, id, late, now, {
          rerunFrom: step,
          rowsHeld: true,
          preserveGuards: true,
          executionContract: task.executionContract,
          partialClaims,
        });
        await tx.insert(schema.taskEvents).values({
          taskId: id,
          taskStepId: step.id,
          eventType: 'step.resume',
          payload: {
            stepId,
            round: step.round,
            retriedAgents,
            cascadedSteps: downstreamToReset.length,
            leftActive: [...leftActive, ...extra, ...late].map((r) => ({
              stepId: r.stepId,
              round: r.round,
            })),
            note: body.note ?? null,
          },
        });
        return [...extra, ...late];
      });
      // Same rule as Retry: if anything in the set reset is in flight, its sandbox has to go, or
      // the reset row's CLI keeps running against a step that no longer owns it, and it goes only
      // once the reset has committed, as Retry's does. The clicked step counts too — a fan-out step
      // can be re-run while its own barrier is still parked. The web hides this action on a passed
      // step, but the endpoint cannot rely on that: a live downstream row reaching the reset above
      // is the case that would leave two steps live for the orchestrator's other-step-active guard
      // to refuse.
      const liveInCascade =
        step.status === 'running' ||
        step.status === 'waiting_cli' ||
        [...downstreamToReset, ...leftActive, ...activatedMeanwhile].some(
          (r) => r.status === 'running' || r.status === 'waiting_cli',
        );
      if (liveInCascade) {
        sandboxKill = await killTaskSandboxes(id);
        logger[sandboxKill.killConfirmed ? 'info' : 'warn'](
          { taskId: id, stepId, ...sandboxKill },
          'step action sandbox cleanup',
        );
      }
      await addBestEffort(
        () =>
          getTaskQueue().add(
            TASK_JOB_NAMES.ADVANCE_STEP,
            {
              taskId: id,
              userId,
              stepId,
              round: step.round,
              epoch: newEpoch,
            } as TaskJobPayload,
            {
              attempts: 3,
              backoff: { type: 'exponential', delay: 5000 },
              removeOnComplete: 100,
              removeOnFail: 100,
            },
          ),
        'step advance not queued; the stalled sweep will queue it',
        { taskId: id, stepId },
      );
      return c.json({ ok: true, status: 'running', retriedAgents, ...sandboxKill });
    }
    const isLoopStep = ((await loadStepFlags(db)).get(stepId)?.cliRoles?.length ?? 0) > 0;
    if (step.status !== 'failed' || (step.iterationCount <= 0 && !isLoopStep)) throw notResumable();
    // A row still active elsewhere is reset, as a Retry resets one: the resume moves the task back
    // to this step, and a row left active makes the worker refuse the advance queued below.
    const leftActive = rowsLeftActive(
      await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, id)),
      [step.id],
      step,
    );
    const now = new Date();
    let resumedFromIteration = step.iterationCount;
    const partialClaims = await readClaimResetMode(db, id);
    const moved = await withClaimRevival(db, id, async (tx) => {
      await admitNewWork(tx);
      await refuseReviveBesideLive(tx, id);
      // Supersede ONLY the failed pass's invocation (latest non-superseded,
      // non-consumed). Prior passes are already consumed; with this superseded,
      // resolveLlmPhase sees no live invocation and re-enqueues pass N afresh.
      await tx
        .update(schema.cliInvocations)
        .set({ supersededAt: now })
        .where(
          and(
            eq(schema.cliInvocations.taskStepId, step.id),
            isNull(schema.cliInvocations.supersededAt),
            isNull(schema.cliInvocations.consumedAt),
          ),
        );
      // The clicked row joins the rows it resets in one id-ordered batch.
      await lockRowsForMove(tx, id, leftActive, now, partialClaims);
      const [held] = await tx
        .select()
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, step.id))
        .for('no key update');
      if (!held) throw new HttpError(404, 'Step not found');
      if (held.status !== 'failed' || (held.iterationCount <= 0 && !isLoopStep))
        throw notResumable();
      resumedFromIteration = held.iterationCount;
      // Preserve detectOutput / formSchema / formValues / iterations / iterationCount
      // / output so advanceStep skips detect + form and the loop resumes at
      // upcomingIteration = iterations.length with the now-selected provider.
      await tx
        .update(schema.taskSteps)
        .set({
          status: 'running',
          errorMessage: null,
          errorHint: null,
          endedAt: null,
          // Re-opening a closed row: bill the gap since it closed as idle, not work.
          idleMs: CLOSED_GAP_INTO_IDLE_MS,
          statusMessage: null,
          updatedAt: now,
        })
        .where(eq(schema.taskSteps.id, step.id));
      await startIfNeverStarted(tx, step.id);
      const result = await moveTaskToStep(tx, id, step, leftActive, now, {
        preserveGuards: true,
        executionContract: task.executionContract,
        partialClaims,
      });
      await tx.insert(schema.taskEvents).values({
        taskId: id,
        taskStepId: step.id,
        eventType: 'step.resume',
        payload: {
          stepId,
          fromIteration: resumedFromIteration,
          leftActive: result.leftActive.map((r) => ({ stepId: r.stepId, round: r.round })),
          note: body.note ?? null,
        },
      });
      return result;
    });
    if (isLive(step) || moved.leftActive.some(isLive)) {
      sandboxKill = await killTaskSandboxes(id);
      logger[sandboxKill.killConfirmed ? 'info' : 'warn'](
        { taskId: id, stepId, ...sandboxKill },
        'step action sandbox cleanup',
      );
    }
    // Stamp the epoch (here and on the other recovery actions below) so a task-level retry
    // that bumps it invalidates this job instead of letting it run against the restarted
    // task. An UNSTAMPED job is exempt from the worker's epoch guard, which is how a stale
    // advance survived a retry and re-dispatched a step the restart had moved past. The
    // form submit / clarify endpoints stay unstamped on purpose: their job carries the
    // user's just-entered values, and silently dropping that reads as "nothing happened".
    await addBestEffort(
      () =>
        getTaskQueue().add(
          TASK_JOB_NAMES.ADVANCE_STEP,
          {
            taskId: id,
            userId,
            stepId,
            round: step.round,
            epoch: moved.epoch,
          } as TaskJobPayload,
          {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 100,
          },
        ),
      'step advance not queued; the stalled sweep will queue it',
      { taskId: id, stepId },
    );
    return c.json({ ok: true, status: 'running', resumedFromIteration, ...sandboxKill });
  }

  if (body.action === 'retry_ai') {
    // AI-assisted retry keeps the step's inputs unless the agent can replace reviewed files.
    // Record the failure context and a marker for the worker's repair phase.
    if (step.status !== 'failed') {
      throw new HttpError(409, 'retry_ai is only available on a failed step');
    }
    const flags = await loadTaskStepFlags(db, task);
    if (!(await canRetryWithAi(db, flags, id, step))) {
      throw new HttpError(409, 'This step does not support Retry with AI.');
    }
    const now = new Date();
    const lastInv = await db
      .select({ rawOutput: schema.cliInvocations.rawOutput })
      .from(schema.cliInvocations)
      .where(
        and(
          eq(schema.cliInvocations.taskStepId, step.id),
          isNull(schema.cliInvocations.supersededAt),
        ),
      )
      .orderBy(desc(schema.cliInvocations.createdAt))
      .limit(1);
    // Moves the task back to this step, so what it leaves active elsewhere is reset as a Retry
    // resets it.
    const leftActive = rowsLeftActive(
      await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, id)),
      [step.id],
      step,
    );
    const partialClaims = await readClaimResetMode(db, id);
    const moved = await withClaimRevival(db, id, async (tx) => {
      await admitNewWork(tx);
      await refuseReviveBesideLive(tx, id);
      // Supersede the failed pass's invocation before setting the fix marker.
      await tx
        .update(schema.cliInvocations)
        .set({ supersededAt: now })
        .where(
          and(
            eq(schema.cliInvocations.taskStepId, step.id),
            isNull(schema.cliInvocations.supersededAt),
            isNull(schema.cliInvocations.consumedAt),
          ),
        );
      // The clicked row joins the rows it resets in one id-ordered batch.
      await lockRowsForMove(tx, id, leftActive, now, partialClaims);
      const [held] = await tx
        .select()
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, step.id))
        .for('no key update');
      if (!held) throw new HttpError(404, 'Step not found');
      if (held.status !== 'failed') {
        throw new HttpError(409, 'retry_ai is only available on a failed step');
      }
      // A DAG writer takes this same step lock before changing the held conflict.
      if (!(await canRetryWithAi(tx, flags, id, held))) {
        throw new HttpError(409, 'This step does not support Retry with AI.');
      }
      await tx
        .update(schema.taskSteps)
        .set({
          status: 'running',
          ...(approvesRunOutput(held)
            ? {
                detectOutput: knowledgeRetry(held),
                detectCliProviderId: null,
                formSchema: null,
                formValues: null,
                pauseFormOnRetry: true,
              }
            : {}),
          // A migration keeps the save-decision generation and its approved form.
          applyReceipt: migrationToRecheck(held),
          errorMessage: null,
          errorHint: null,
          endedAt: null,
          // Re-opening a closed row: bill the gap since it closed as idle, not work.
          idleMs: CLOSED_GAP_INTO_IDLE_MS,
          statusMessage: null,
          aiFixContext: {
            priorError: held.errorMessage ?? '',
            priorOutput: (lastInv[0]?.rawOutput ?? '').slice(-2000),
          },
          updatedAt: now,
        })
        .where(eq(schema.taskSteps.id, step.id));
      await startIfNeverStarted(tx, step.id);
      const result = await moveTaskToStep(tx, id, step, leftActive, now, {
        executionContract: task.executionContract,
        partialClaims,
      });
      await tx.insert(schema.taskEvents).values({
        taskId: id,
        taskStepId: step.id,
        eventType: 'step.retry_ai',
        payload: {
          stepId,
          leftActive: result.leftActive.map((r) => ({ stepId: r.stepId, round: r.round })),
          note: body.note ?? null,
        },
      });
      return result;
    });
    if (moved.leftActive.some(isLive)) {
      sandboxKill = await killTaskSandboxes(id);
      logger[sandboxKill.killConfirmed ? 'info' : 'warn'](
        { taskId: id, stepId, ...sandboxKill },
        'step action sandbox cleanup',
      );
    }
    await addBestEffort(
      () =>
        getTaskQueue().add(
          TASK_JOB_NAMES.ADVANCE_STEP,
          {
            taskId: id,
            userId,
            stepId,
            round: step.round,
            epoch: moved.epoch,
          } as TaskJobPayload,
          {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 100,
          },
        ),
      'step advance not queued; the stalled sweep will queue it',
      { taskId: id, stepId },
    );
    return c.json({ ok: true, status: 'running', ...sandboxKill });
  }

  if (body.action === 'skip') {
    if (stepId === '00-triage' && task.derivedRunPlan != null && task.executionPath === null)
      throw new HttpError(
        409,
        'Select a path before skipping derived triage',
        'derived_path_unselected',
      );
    // Skip is disabled across the workflow except on the steps that opt in
    // (metadata.allowSkip), plus 01-worktree-setup where the run list allows it (skip = run from
    // the project root instead of an isolated worktree/branch).
    if (!isStepSkippable(await loadTaskStepFlags(db, task), stepId, task)) {
      throw new HttpError(409, 'This step cannot be skipped');
    }
    refuseSkipOutsideParked(step);
    // The walk resumes after this step, so what the task leaves active elsewhere is reset as a
    // Retry resets it: kept active, it makes the worker refuse the advance queued below.
    const leftActive = rowsLeftActive(
      await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, id)),
      [step.id],
      step,
    );
    const now = new Date();
    const partialClaims = await readClaimResetMode(db, id);
    const moved = await withClaimRevival(db, id, async (tx) => {
      await admitNewWork(tx);
      await refuseReviveBesideLive(tx, id);
      // The clicked row joins the rows it resets in one id-ordered batch.
      // For reconcile take the same run → agent → step locks without sweeping.
      // moveTaskToStep performs the reset only after the restore check passes.
      const reconcile = stepId === '07c-ddev-reconcile';
      if (reconcile && leftActive.length) {
        await sweepRunsOf(
          tx,
          leftActive.map((r) => r.id),
          now,
          { lockFirst: true, lockOnly: true },
        );
        await lockStepRows(tx, eq(schema.taskSteps.taskId, id));
      } else await lockRowsForMove(tx, id, leftActive, now, partialClaims);
      // A pass can activate the clicked row between the handler's read of its status and this lock. This
      // read waited for the pass, so it sees it: the row is neither in `leftActive` nor among the rows
      // activated meanwhile, so a Skip that marked it skipped would leave its sandbox running.
      const [held] = await tx
        .select({ status: schema.taskSteps.status, generation: schema.taskSteps.rerunGeneration })
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, step.id))
        .for('no key update');
      if (!held) throw new HttpError(404, 'Step not found');
      refuseSkipOutsideParked(held);
      const [heldTask] = await tx
        .select({
          round: schema.tasks.currentRound,
          epoch: schema.tasks.orchestrationEpoch,
          owner: schema.tasks.userId,
          status: schema.tasks.status,
          completedAt: schema.tasks.completedAt,
          deadAt: schema.tasks.deadAt,
          executionPath: schema.tasks.executionPath,
          hasDerivedRunPlan: sql<boolean>`${schema.tasks.derivedRunPlan} IS NOT NULL`,
        })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, id))
        .for('no key update');
      // Read under the row lock: a task that failed while this waited is revived too.
      if (heldTask?.status === 'failed') assertCustomToolsSigningKey(task.customSteps);
      if (reconcile) {
        const pending = await pendingDatabaseRestore(tx, id);
        if (isRenameBackup(task.id, pending?.snapshot ?? null))
          throw new HttpError(
            409,
            'Restore the pre-rename database or confirm Discard rename restore before skipping.',
            'ddev_rename_restore_owed',
          );
        if (
          !heldTask ||
          heldTask.owner !== userId ||
          held.generation !== step.rerunGeneration ||
          heldTask.status !== task.status ||
          heldTask.completedAt?.getTime() !== task.completedAt?.getTime() ||
          heldTask.deadAt ||
          heldTask.epoch !== task.orchestrationEpoch ||
          heldTask.round !== step.round
        )
          throw new HttpError(409, 'The task changed. Refresh before skipping.', 'step_changed');
      }
      if (stepId === '00-triage' && heldTask?.hasDerivedRunPlan && heldTask.executionPath === null)
        throw new HttpError(
          409,
          'Select a path before skipping derived triage',
          'derived_path_unselected',
        );
      await tx
        .update(schema.taskSteps)
        .set({
          status: 'skipped',
          ...CLEAR_STEP_USAGE_STAMP,
          errorMessage: null,
          endedAt: now,
          idleMs: OPEN_WAIT_INTO_IDLE_MS,
          waitingStartedAt: null,
          integrationWait: null,
          updatedAt: now,
        })
        .where(eq(schema.taskSteps.id, step.id));
      const result = await moveTaskToStep(tx, id, step, leftActive, now, {
        executionContract: task.executionContract,
        partialClaims,
      });
      await tx.insert(schema.taskEvents).values({
        taskId: id,
        taskStepId: step.id,
        eventType: 'step.skip',
        payload: {
          stepId,
          leftActive: result.leftActive.map((r) => ({ stepId: r.stepId, round: r.round })),
          note: body.note ?? null,
        },
      });
      return result;
    });
    if (moved.leftActive.some(isLive)) {
      sandboxKill = await killTaskSandboxes(id);
      logger[sandboxKill.killConfirmed ? 'info' : 'warn'](
        { taskId: id, stepId, ...sandboxKill },
        'step action sandbox cleanup',
      );
    }
    // The api can't see unmaterialized future steps, so it can't compute the next
    // step. Enqueue an advance for the SKIPPED step; the worker sees it is already
    // terminal and advances to the next step via the registry run list — the same
    // path a step's own `skipped`/`done` result takes (handleResult → buildRunList).
    await addBestEffort(
      () =>
        getTaskQueue().add(
          TASK_JOB_NAMES.ADVANCE_STEP,
          {
            taskId: id,
            userId,
            stepId,
            round: step.round,
            epoch: moved.epoch,
          } as TaskJobPayload,
          {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 100,
          },
        ),
      'step advance not queued; the stalled sweep will queue it',
      { taskId: id, stepId },
    );
    return c.json({ ok: true, status: 'skipped', nextStepId: null, ...sandboxKill });
  }

  if (body.action === 'abort') {
    // Give up on this step → cancel the task. The definitive teardown (incl. the
    // per-task DDEV runner, which survives a plain failure so recovery can reuse
    // it). The step stays failed; the task goes terminal. A task that completed or was cancelled
    // while the locks were awaited is left as it is: no second event, no second teardown.
    if (task.status === 'completed' || task.status === 'cancelled') {
      return c.json({ ok: true, status: task.status });
    }
    await stopActiveCliInvocations(db, id, { failTask: false });
    const result = await db.transaction((tx) => cancelTaskIfOpen(tx, id, { by: userId }));
    if (!result.cancelled) return c.json({ ok: true, status: result.status });
    // The cancel transaction ended the pause; retain its administrator-resume audit.
    if (result.clearedPause) await auditCancelledTaskPause(db, id, userId, task.userId);
    await enqueueCancelJob(id, userId);
    await appendTaskEvent(db, id, step.id, 'step.abort', { stepId, note: body.note ?? null });
    return c.json({ ok: true, status: 'cancelled' });
  }

  throw new HttpError(400, 'Unknown step action');
});

/** List CLI invocations for a single step (most-recent first).
 *
 *  ACTIVE runs (`ended_at IS NULL`) are ALWAYS returned in full: a live terminal must
 *  never be paged away, and their number is bounded by the agent concurrency cap.
 *  COMPLETED runs come back one bounded page at a time, newest-first, walked with
 *  `historyCursor`. `historyTotal` is the full completed count so the caller can render
 *  "N older runs" and decide whether another page exists without a probe request, and
 *  each row carries its `runNumber` within the step's whole ordering (`totalCount`).
 *
 *  Unbounded was the old behaviour and it does not survive a real step: the worst step on
 *  the dev install has 156 invocations, and the web UI mounted an xterm plus the whole
 *  persisted stream_log for every one of them at once.
 *
 *  Excludes superseded rows so retried invocations don't clutter the UI. */
stepRoutes.get('/:id/steps/:stepId/cli-invocations', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const stepId = c.req.param('stepId');
  const { limit: historyLimit, cursor: historyCursor } = parseInvocationHistoryQuery({
    historyLimit: c.req.query('historyLimit'),
    historyCursor: c.req.query('historyCursor'),
  });
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: { id: true },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  const step = await db.query.taskSteps.findFirst({
    where: and(eq(schema.taskSteps.id, stepId), eq(schema.taskSteps.taskId, id)),
    columns: { id: true },
  });
  if (!step) throw new HttpError(404, 'Step not found');

  const columns = {
    id: schema.cliInvocations.id,
    mode: schema.cliInvocations.mode,
    exitCode: schema.cliInvocations.exitCode,
    durationMs: schema.cliInvocations.durationMs,
    timeoutMs: schema.cliInvocations.timeoutMs,
    startedAt: schema.cliInvocations.startedAt,
    endedAt: schema.cliInvocations.endedAt,
    createdAt: schema.cliInvocations.createdAt,
    errorMessage: schema.cliInvocations.errorMessage,
    tokenUsage: schema.cliInvocations.tokenUsage,
    apiDurationMs: schema.cliInvocations.apiDurationMs,
    // Size only, never the prompt itself — the median row is ~95 KB and the largest 1.19 MB,
    // and this list is polled every 2s per step. It lets the terminal label its collapsed
    // "initial prompt" turn before anyone pays to fetch the body.
    promptChars: sql<number>`length(${schema.cliInvocations.prompt})`,
    // The reasoning-effort level this run actually got, and where it came from. Recorded
    // per invocation because nothing else keeps it: the preference row holds only its
    // CURRENT value, so comparing two past runs at different levels is otherwise guesswork.
    effort: schema.cliInvocations.effort,
    // Provider that ran this invocation, so the terminal badge can show which
    // CLI/model it was — important for multi-CLI loop steps (spec-quality).
    providerLabel: schema.cliProviders.label,
    providerName: schema.cliProviders.name,
    // The agent running this terminal: the mining persona (e.g.
    // "accessibility-specialist"), a step's llm.runTitle, or the role of this
    // loop pass (Validator / Fixer). Prefer the title stored on the invocation.
    agentTitle: sql<
      string | null
    >`coalesce(${schema.cliInvocations.agentTitle}, ${schema.taskStepAgentMinings.agentTitle})`,
    // Dispatch fact, available before completion. Only the recorded usage assignments
    // can recover legacy rows; a mining title may name a work item rather than a persona.
    assignedAgentIds: sql<string[] | null>`coalesce(
      ${schema.cliInvocations.assignedAgentIds},
      CASE WHEN jsonb_typeof(${schema.cliInvocations.toolUsage} #> '{agents,assigned}') = 'array'
        THEN ARRAY(SELECT jsonb_array_elements_text(${schema.cliInvocations.toolUsage} #> '{agents,assigned}'))
        ELSE NULL
      END
    )`,
    // This terminal's own latest activity line (per-invocation, not the shared
    // step status), so each terminal shows what it is actually doing.
    statusMessage: schema.cliInvocations.statusMessage,
    // Why a failed run failed, as a structural verdict — drives the persistent
    // provider-verdict banner below the terminal (a content_filter refusal), read from the
    // row so it outlives the 600s stream. NULL for a success or a genuine code error.
    providerFatalClass: schema.cliInvocations.providerFatalClass,
    // This invocation's own requested-vs-served model. match:'differs' means the provider
    // swapped the served model (e.g. a Fable request served claude-opus-4-8 on a security
    // prompt) — the other half of the same banner.
    modelIdentity: schema.cliInvocations.modelIdentity,
  };

  const baseWhere = and(
    eq(schema.cliInvocations.taskStepId, step.id),
    isNull(schema.cliInvocations.supersededAt),
  );

  const selectRows = (extra: SQL | undefined) =>
    db
      .select(columns)
      .from(schema.cliInvocations)
      .leftJoin(
        schema.cliProviders,
        eq(schema.cliProviders.id, schema.cliInvocations.cliProviderId),
      )
      .leftJoin(
        schema.taskStepAgentMinings,
        eq(schema.taskStepAgentMinings.cliInvocationId, schema.cliInvocations.id),
      )
      .where(extra ? and(baseWhere, extra) : baseWhere)
      // (created_at, id), not created_at alone: `created_at` defaults to now(), which is
      // the TRANSACTION timestamp, so a fan-out inserting its invocations together gives
      // every row the same value — and a keyset page over a non-unique order silently
      // drops or repeats rows.
      .orderBy(desc(schema.cliInvocations.createdAt), desc(schema.cliInvocations.id));

  // The cursor tuple is resolved INSIDE the query from the cursor row itself, so the
  // microsecond-precision `created_at` never round-trips through a millisecond JS Date.
  const olderThanCursor = historyCursor
    ? sql`(${schema.cliInvocations.createdAt}, ${schema.cliInvocations.id}) <
        (select c.created_at, c.id from ${schema.cliInvocations} c where c.id = ${historyCursor})`
    : undefined;

  const [activeRows, historyRows, ranking] = await Promise.all([
    selectRows(isNull(schema.cliInvocations.endedAt)),
    historyLimit > 0
      ? selectRows(and(isNotNull(schema.cliInvocations.endedAt), olderThanCursor)).limit(
          historyLimit,
        )
      : Promise.resolve([]),
    // Run numbers are assigned SERVER-side over the step's whole non-superseded set.
    // The client cannot derive them any more: it holds a bounded window, and that window
    // is not even a contiguous newest-suffix of the ordering — every active run is always
    // returned, and an active run can be older than the completed page's floor (one long
    // agent still going while its faster siblings started and finished). Counting inside
    // the page would then label the same run differently depending on how much history
    // the user had scrolled back through. Ids + ended_at only: a few hundred narrow rows,
    // never the prompts or the stream logs, which live on the per-invocation output route.
    db
      .select({ id: schema.cliInvocations.id, endedAt: schema.cliInvocations.endedAt })
      .from(schema.cliInvocations)
      .where(baseWhere)
      .orderBy(asc(schema.cliInvocations.createdAt), asc(schema.cliInvocations.id)),
  ]);

  const runNumbers = new Map(ranking.map((r, i) => [r.id, i + 1]));
  const historyTotal = ranking.reduce((n, r) => (r.endedAt === null ? n : n + 1), 0);

  // Merged back into one newest-first list, because the two halves interleave: an ACTIVE
  // run can be OLDER than a completed one (a long agent still going while two short
  // siblings started and finished), so concatenating them would break the ordering the
  // route promises and that the split-terminal column's "newest run overall" fallback reads.
  const invocations = [...activeRows, ...historyRows]
    .sort((a, b) => {
      const d = b.createdAt.getTime() - a.createdAt.getTime();
      return d !== 0 ? d : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    })
    .map((r) => ({
      ...r,
      isActive: r.endedAt === null,
      runNumber: runNumbers.get(r.id) ?? null,
    }));
  return c.json({ invocations, historyTotal, totalCount: ranking.length });
});

const cannotSwitchWhile = (status: string) =>
  new HttpError(409, `Cannot change provider while step is ${status}`);

/** The switch resets the step's row, so it is refused while the step's CLI may still be running. */
function refuseSwitchWhileLive(row: { status: string }): void {
  if (isLive(row)) throw cannotSwitchWhile(row.status);
}

/** What the switch does with a row. Only a row at its first pass (no loop iteration yet) that is pending, parked on
 *  its form or failed has its cached detect/form invalidated, so the next advance re-detects against the
 *  newly-preferred CLI's metadata (`reruns`). A finished row is left as it is, and so is a mid-loop one, so that
 *  swapping the CLI before Resume keeps the completed passes and the form instead of restarting the step. A parked
 *  or failed row is also re-run on the new CLI, which takes the task back to it as a Retry does (`movesTask`); a
 *  pending one is only invalidated. */
function switchActionOf(row: { status: string; iterationCount: number }) {
  const reruns =
    row.iterationCount === 0 &&
    (row.status === 'pending' || row.status === 'waiting_form' || row.status === 'failed');
  return { reruns, movesTask: reruns && row.status !== 'pending' };
}

/** The transaction's check of the row it holds against the handler's decision from its earlier read: a pass that
 *  ran the row meanwhile (claimed it, took up its form, finished it, parked a form on it, ran its next iteration)
 *  leaves it where that read would not have reset it. Refused as a live row is, since the reset would undo the
 *  pass's work or leave a row no advance claims. A row that went from parked or failed back to pending is still
 *  reset, and moves the task to it; one that was pending must still be, since a parked or failed row needs the move
 *  the handler did not take. */
function refuseSwitchOnChangedRow(
  held: { status: string; iterationCount: number },
  movesTask: boolean,
): void {
  const now = switchActionOf(held);
  if (!now.reruns || (now.movesTask && !movesTask)) throw cannotSwitchWhile(held.status);
}

stepRoutes.patch('/:id/steps/:stepId/cli-provider', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const stepId = c.req.param('stepId');
  const body = setCliProviderRequestSchema.parse(await c.req.json());
  const db = getDb();
  let sandboxKill: SandboxKillResult | undefined;

  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, id), eq(schema.tasks.userId, userId)),
    columns: {
      id: true,
      status: true,
      type: true,
      repositoryId: true,
      runListSnapshot: true,
      customSteps: true,
      // stamped on the re-advance below so a later task retry can invalidate it
      orchestrationEpoch: true,
      deadAt: true,
      executionContract: true,
    },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  if (task.status === 'completed' || task.status === 'cancelled') {
    throw new HttpError(409, `Cannot change provider for ${task.status} task`);
  }
  refuseDeadTask(task);
  assertExecutionContractUsable(task.executionContract);

  // Act on the caller's round, latest as fallback (see the action endpoint):
  // a looped step recurs once per round; don't grab an arbitrary (round-0) row.
  const step = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, id),
      eq(schema.taskSteps.stepId, stepId),
      body.round !== undefined ? eq(schema.taskSteps.round, body.round) : undefined,
    ),
    columns: {
      id: true,
      status: true,
      iterationCount: true,
      round: true,
      runSeq: true,
      stepIndex: true,
    },
    orderBy: desc(schema.taskSteps.round),
  });
  // Named roles (e.g. reviewer/corrector) are stored per (task, step, role) and
  // resolved per loop iteration at dispatch time — no re-detect needed, unlike a
  // default-provider change below.
  const role = body.role ?? 'default';
  const choice = {
    userId,
    taskId: id,
    stepId,
    role,
    cliProviderId: body.cliProviderId,
    requestedEffort: body.effortLevel,
    remember: body.remember === true,
  };

  // No row: a CLI step the run has not reached yet, chosen from the CLIs tab. A choice is
  // keyed (task, step, role) with no dependency on a row, and the worker's
  // resolvePreferredCli reads it at dispatch — so the write alone is the whole change.
  // Everything the row path does afterwards (detect invalidation, the model-health
  // propagation, the re-advance enqueue) is about re-running a step that already ran;
  // there is nothing here to reset and no job to re-drive. Gated on the dispatch catalog
  // so an unknown step id still 404s rather than accumulating choices nothing reads.
  if (!step) {
    if ((await loadTaskStepFlags(db, task)).get(stepId)?.dispatchesStepCli !== true) {
      throw new HttpError(404, 'Step not found');
    }
    await writeStepCliChoice(db, choice);
    await appendTaskEvent(db, id, null, 'step.cli_provider_preference_changed', {
      stepId,
      role,
      cliProviderId: body.cliProviderId,
      upcoming: true,
      remembered: choice.remember,
      by: userId,
    });
    return c.json({ ok: true, stepId, role, cliProviderId: body.cliProviderId });
  }
  refuseSwitchWhileLive(step);

  if (role !== 'default') {
    await writeStepCliChoice(db, choice);
    await appendTaskEvent(db, id, step.id, 'step.cli_role_provider_changed', {
      stepId,
      role,
      cliProviderId: body.cliProviderId,
      remembered: choice.remember,
      by: userId,
    });
    return c.json({ ok: true, stepId, role, cliProviderId: body.cliProviderId });
  }

  const { reruns, movesTask } = switchActionOf(step);
  if (movesTask) {
    await assertNewWorkAllowed();
    assertCustomToolsSigningKey(task.customSteps);
  }

  const saveChoice = async (handle: Database | DbHandle) => {
    await writeStepCliChoice(handle, choice);
    // A CLI swap on the model-health canary rewrites the task default so every later
    // step inherits the new model (see propagateModelHealthCliToTaskDefault). No-op
    // for any other step or when the pref was cleared rather than set.
    await propagateModelHealthCliToTaskDefault(handle, {
      taskId: id,
      taskStepId: step.id,
      stepId,
      cliProviderId: body.cliProviderId ?? null,
      by: userId,
    });
  };
  const preferenceChanged = (left: (typeof schema.taskSteps.$inferSelect)[]) => ({
    stepId,
    cliProviderId: body.cliProviderId,
    remembered: choice.remember,
    by: userId,
    ...(left.length > 0
      ? { leftActive: left.map((r) => ({ stepId: r.stepId, round: r.round })) }
      : {}),
  });
  // A re-run saves the choice inside its transaction, after its check of the row it holds, so a
  // refused one changes nothing: a row that never enters the transaction saves it here.
  if (!reruns) await db.transaction((tx) => saveChoice(tx));

  let redrive: { epoch: number; leftActive: (typeof schema.taskSteps.$inferSelect)[] } | null =
    null;
  let pendingResetExtras: (typeof schema.taskSteps.$inferSelect)[] = [];
  if (reruns) {
    // A failed or parked step is re-run on the new CLI, which takes the task back to it as a
    // Retry does, so what the task leaves active elsewhere is reset. A pending row is only
    // invalidated: the task has either not reached it, where an advance queued from here would
    // run it out of order, or already queued the advance that claims it.
    const leftActive = rowsLeftActive(
      await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, id)),
      [step.id],
      step,
    ).filter((r) => movesTask || r.status === 'pending');
    // Fold the finishing run's timing into carried_* before zeroing, so switching the
    // CLI and re-running the step keeps its accrued work/idle/effort (same as retry).
    // computeFoldContribution avoids carrying an orphaned open run's span as work.
    const now = new Date();
    const partialClaims = await readClaimResetMode(db, id);
    redrive = await withClaimRevival(db, id, async (tx) => {
      if (movesTask) await admitNewWork(tx);
      // The repository lock first, in the order the worker's revivals take it, before any row lock.
      if (movesTask) {
        await refuseReviveBesideLive(tx, id);
      }
      // A failed step still carries its ended cli_invocation. Without superseding
      // it here, the re-advance below makes resolveLlmPhase re-read that old
      // invocation and re-surface its error (and its provider) instead of
      // dispatching the newly-selected CLI — so changing the provider on a failed
      // step appears to do nothing (the old CLI's terminal flashes, then its error
      // returns). Mirror the retry handler: supersede live invocations + drop
      // agent minings. Done before the status reset so a failure here leaves the
      // step failed (safe) rather than pending with a stale live invocation.
      await tx
        .update(schema.cliInvocations)
        .set({ supersededAt: now })
        .where(
          and(
            eq(schema.cliInvocations.taskStepId, step.id),
            isNull(schema.cliInvocations.supersededAt),
          ),
        );
      await tx
        .delete(schema.taskStepAgentMinings)
        .where(eq(schema.taskStepAgentMinings.taskStepId, step.id));
      // The clicked row joins the rows it resets in one id-ordered batch. Even a
      // pending-row switch invalidates downstream pending durable work.
      await lockRowsForMove(tx, id, leftActive, now, partialClaims);
      if (!movesTask) {
        const extra = await resetRowsForRerun(tx, id, leftActive, now, {
          rerunFrom: step,
          executionContract: task.executionContract,
          partialClaims,
        });
        leftActive.push(...extra);
        pendingResetExtras = extra;
      }
      // Read under the row lock, so a fold or idle write that landed after the handler read `step`
      // is in it and none can land before this transaction ends.
      const [held] = await tx
        .select()
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, step.id))
        .for('no key update');
      if (!held) throw new HttpError(404, 'Step not found');
      // A pass can run the row between the handler's read of it and this lock. This read waited for the
      // pass, so it sees where it left the row.
      refuseSwitchOnChangedRow(held, movesTask);
      await supersedeClaimParks(tx, id, [held]);
      const contrib = computeFoldContribution(held, now.getTime());
      const cleanupPause = await reopenCleanup(tx, held, held.rerunGeneration + 1);
      await tx
        .update(schema.taskSteps)
        .set({
          status: 'pending',
          applyReceipt: null,
          // A parked step still owes its requested repair on the newly selected CLI.
          ...(held.status === 'failed' ? { aiFixContext: null } : {}),
          ...(task.executionContract != null &&
          parseExecutionContract(task.executionContract).guardedSpans.length > 0
            ? { guardState: null }
            : {}),
          rerunGeneration: sql`${schema.taskSteps.rerunGeneration} + 1`,
          // A fresh plan merge detect can read a different origin. Its previous
          // confirmation only authorized the destination shown on that form.
          ...(held.stepId === '01-plan-merge' || approvesRunOutput(held)
            ? {
                detectOutput: knowledgeRetry(held),
                detectCliProviderId: null,
                formSchema: null,
                formValues: null,
                pauseFormOnRetry: true,
              }
            : {
                detectOutput: knowledgeRetry(held),
                formSchema: null,
                formValues: withoutGateAnswer,
              }),
          ...(cleanupPause === null
            ? {}
            : { detectOutput: null, formSchema: null, formValues: null }),
          ...(cleanupPause ? { pauseFormOnRetry: true } : {}),
          statusMessage: null,
          startedAt: null,
          endedAt: null,
          errorMessage: null,
          errorHint: null,
          warningMessage: null,
          mergeResolveState: ZERO_MERGE_RETRIES,
          idleMs: 0,
          waitingStartedAt: null,
          integrationWait: null,
          userActiveMs: 0,
          carriedWorkMs: held.carriedWorkMs + contrib.workMs,
          carriedIdleMs: held.carriedIdleMs + contrib.idleMs,
          carriedUserActiveMs: held.carriedUserActiveMs + contrib.userActiveMs,
          updatedAt: now,
        })
        .where(eq(schema.taskSteps.id, step.id));
      const moved = movesTask
        ? await moveTaskToStep(tx, id, { ...step, stepId }, leftActive, now, {
            executionContract: task.executionContract,
            partialClaims,
          })
        : null;
      // After the step row and, when the task moves, the task row, as a pass and a Retry take them.
      await saveChoice(tx);
      // This event reopens the row's auth admission allowance: it commits with the re-run or not at
      // all, since a row re-run without it is failed again after its first paid run.
      await appendTaskEvent(
        tx,
        id,
        step.id,
        'step.cli_provider_preference_changed',
        preferenceChanged(moved?.leftActive ?? pendingResetExtras),
      );
      return moved;
    });
    if ((redrive?.leftActive ?? pendingResetExtras).some(isLive)) {
      sandboxKill = await killTaskSandboxes(id);
      logger[sandboxKill.killConfirmed ? 'info' : 'warn'](
        { taskId: id, stepId, ...sandboxKill },
        'step action sandbox cleanup',
      );
    }
  }

  if (!reruns)
    await appendTaskEvent(
      db,
      id,
      step.id,
      'step.cli_provider_preference_changed',
      preferenceChanged([]),
    );

  // Re-enqueue the step so the worker re-runs detect/form against the new
  // CLI. Without this the step would sit in 'pending' forever and the user
  // would be stuck (no form to fill, no job in flight).
  if (redrive) {
    await addBestEffort(
      () =>
        getTaskQueue().add(
          TASK_JOB_NAMES.ADVANCE_STEP,
          {
            taskId: id,
            userId,
            stepId,
            round: step.round,
            epoch: redrive.epoch,
          } as TaskJobPayload,
          {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: 100,
            removeOnFail: 100,
          },
        ),
      'step advance not queued; the stalled sweep will queue it',
      { taskId: id, stepId },
    );
  }

  return c.json({ ok: true, stepId, cliProviderId: body.cliProviderId, ...sandboxKill });
});
