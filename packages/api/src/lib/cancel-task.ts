import { supersedeClaimParks } from '@haive/shared/task-claims';
import { requestTaskClaimRelease } from '@haive/shared/task-claims';
import { and, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import {
  CLEAR_STEP_USAGE_STAMP,
  lockStepRows,
  OPEN_WAIT_INTO_IDLE_MS,
  schema,
  type DbTx,
} from '@haive/database';
import {
  TASK_JOB_NAMES,
  type RepoRagCleanupPayload,
  type RepoResourceCleanupPayload,
  type StopSettlePayload,
  type TaskJobPayload,
} from '@haive/shared';
import { repoRagIdentityFromMirror } from '@haive/shared/global-kb';
import { getDb } from '../db.js';
import { getTaskQueue } from '../queues.js';
import { addBestEffort, boundedAdd } from './queue-bounded.js';

type Db = ReturnType<typeof getDb>;
/** Accepts either the top-level db handle or the `tx` param drizzle yields
 *  inside `db.transaction(async (tx) => ...)`. PgTransaction shares the
 *  insert/update surface with PostgresJsDatabase but isn't structurally
 *  assignable (`$client` is missing on tx), so we derive the union from
 *  the transaction callback's argument type. */
type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/** Clears the provider-outage watch columns. Spread into any `tasks` update that moves a
 *  task OUT of the failed-armed state (retry/resume/retry_ai/skip/cancel), so a later
 *  usage-poll tick can't stamp a stale "provider is back" signal and a re-failure re-arms
 *  cleanly. Kept here (the shared cancel helper) so all clear sites reference one definition. */
export const CLEAR_ALLOWANCE_WATCH = {
  awaitingAllowanceProviderId: null,
  awaitingProviderReason: null,
  awaitingProviderSince: null,
  allowanceResetAt: null,
  allowanceReplenishedAt: null,
};

type TaskStatus = (typeof schema.tasks.$inferSelect)['status'];

const OPEN_STEP_STATUSES = ['pending', 'running', 'waiting_form', 'waiting_cli'] as const;

/** Mark a single task row as cancelled and append the activity event.
 *  Caller is responsible for enqueueing the BullMQ CANCEL job (via
 *  enqueueCancelJob) AFTER any surrounding transaction commits — enqueueing
 *  inside a transaction would queue work for state that may roll back.
 *
 *  `lockedStepIds` are the task's step rows the caller holds; only those still open are ended
 *  here, and none are when it holds none. A row created after the caller's batch is not held:
 *  the bulk update would lock it in scan order while a worker's claim of it, holding it, waits
 *  for the task row this transaction holds (40P01). The CANCEL job ends such a row. */
export async function cancelTaskRow(
  tx: DbOrTx,
  taskId: string,
  opts: { by: string; reason?: string },
  lockedStepIds: string[],
): Promise<void> {
  const now = new Date();
  await tx
    .update(schema.tasks)
    .set({
      status: 'cancelled',
      // Cancel ends the hold in the same write, including repository deletion.
      pausedAt: null,
      completedAt: now,
      // Invalidate every advance-step job still queued or delayed for this task. Cancel does not
      // purge the BullMQ queue, so a runtime-slot park kept re-driving itself on a cancelled task
      // — and the park's pointer stamp flipped the task back to `running` one poll later, each
      // round re-destroying its worktree and auth volumes. The worker's epoch guard drops an
      // advance carrying an older epoch, so bumping here ends those loops at the source.
      orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
      ...CLEAR_ALLOWANCE_WATCH,
      updatedAt: now,
    })
    .where(eq(schema.tasks.id, taskId));
  // Transition the step rows this transaction holds that are still non-terminal so a cancelled
  // task never shows a live step (e.g. a run_app hold step parked at waiting_form). step_status has
  // no 'cancelled' value, so mark them failed (mirrors the Stop path). The worker's
  // handleCancelTask repeats this idempotently for every open row of the task, which is what ends a
  // row created after the caller's batch; doing it here makes the UI consistent immediately
  // instead of after the CANCEL job runs.
  if (lockedStepIds.length > 0) {
    const ended = await tx
      .update(schema.taskSteps)
      .set({
        status: 'failed',
        ...CLEAR_STEP_USAGE_STAMP,
        errorMessage: 'Task cancelled',
        endedAt: now,
        // A parked step holds its live wait in waiting_started_at, which computeStepContribution
        // only counts as idle while ended_at is null. Stamping ended_at without folding therefore
        // reclassifies the WHOLE recorded park from idle back into WORK (measured: 111h across 20
        // cancelled steps). Fold it into idle_ms and clear the marker in the SAME statement, so
        // the row is never terminal with an unfolded park. OPEN_WAIT_INTO_IDLE_MS (@haive/database)
        // adds 0 to an unparked pending/running row, and its int4 clamp is required, not defensive:
        // a step parked longer than ~24.8 days (this DB has waiting_form rows parked 40+) would
        // raise "integer out of range" and abort the cancel.
        idleMs: OPEN_WAIT_INTO_IDLE_MS,
        waitingStartedAt: null,
        integrationWait: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.taskSteps.taskId, taskId),
          inArray(schema.taskSteps.id, lockedStepIds),
          inArray(schema.taskSteps.status, [...OPEN_STEP_STATUSES]),
        ),
      )
      .returning({ id: schema.taskSteps.id, claimWaitId: schema.taskSteps.claimWaitId });
    await supersedeClaimParks(tx as Parameters<typeof supersedeClaimParks>[0], taskId, ended);
  }
  await tx.insert(schema.taskEvents).values({
    taskId,
    taskStepId: null,
    eventType: 'task.cancelled',
    payload: opts.reason ? { by: opts.by, reason: opts.reason } : { by: opts.by },
  });
}

/** Enqueue the worker-side cancel job that tears down sandboxes, terminal
 *  sessions, env images, and auth volumes for the cancelled task. Must be
 *  called AFTER the row update has committed. Idempotent on the worker side.
 *  Never throws and waits a bounded time: the cancel already stands, and the worker's stalled
 *  sweep queues a lost teardown. */
export async function enqueueCancelJob(taskId: string, userId: string): Promise<void> {
  requestTaskClaimRelease(getDb, taskId);
  await addBestEffort(
    () =>
      getTaskQueue().add(TASK_JOB_NAMES.CANCEL, { taskId, userId } as TaskJobPayload, {
        deduplication: { id: `cancel-${taskId}` },
        removeOnComplete: 50,
        removeOnFail: 50,
      }),
    'cancel teardown not queued; the stalled sweep will queue it',
    { taskId },
  );
}

/** Queues the worker-side settlement of a task an api Stop failed with no pass running. Call it
 *  after the Stop committed and its kill ran. Never throws; the wait is bounded because `add`
 *  hangs while Redis is down. */
export async function enqueueStopSettle(
  taskId: string,
  userId: string,
  failedAt: string | null,
): Promise<void> {
  if (failedAt === null) return;
  await addBestEffort(
    () =>
      getTaskQueue().add(
        TASK_JOB_NAMES.SETTLE_STOPPED,
        { taskId, userId, failedAt } satisfies StopSettlePayload,
        {
          deduplication: { id: `stop-settle-${taskId}-${Date.parse(failedAt)}` },
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: 50,
          removeOnFail: 50,
        },
      ),
    'stop settlement not queued; the stalled sweep will queue it',
    { taskId },
  );
}

/** Find every non-terminal task pinned to the given repository for the given
 *  user and cancel each one (mark cancelled + append event). Used by the
 *  repo-delete handler so the schema's `set null` cascade does not orphan
 *  running tasks against a workdir that no longer exists. Returns the list
 *  of cancelled task ids so the caller can enqueue worker CANCEL jobs after
 *  the surrounding transaction commits. */
export async function cancelOpenTasksForRepo(
  tx: DbTx,
  repoId: string,
  userId: string,
): Promise<Array<{ id: string }>> {
  const isOpen = and(
    eq(schema.tasks.repositoryId, repoId),
    eq(schema.tasks.userId, userId),
    notInArray(schema.tasks.status, ['completed', 'failed', 'cancelled']),
  );
  const seen = await tx.select({ id: schema.tasks.id }).from(schema.tasks).where(isOpen);
  if (seen.length === 0) return seen;
  return cancelStillOpen(
    tx,
    seen.map((t) => t.id),
    isOpen,
    { by: userId, reason: 'repository_deleted' },
  );
}

/** Cancel one task unless a completion or another cancel already ended it. The decision is made
 *  under the task's locks, not from a status the caller read earlier; a `failed` task stays
 *  cancellable. On `cancelled: false` the caller writes no event and queues no teardown, since
 *  another writer ended the task; `status` is what was found then (undefined for a task that is gone).
 *  `clearedPause` comes from the locked read, so post-commit auditing needs no second task write. */
export async function cancelTaskIfOpen(
  tx: DbTx,
  taskId: string,
  opts: { by: string; reason?: string },
): Promise<
  { cancelled: true; clearedPause?: true } | { cancelled: false; status: TaskStatus | undefined }
> {
  const open = await cancelStillOpen(
    tx,
    [taskId],
    notInArray(schema.tasks.status, ['completed', 'cancelled']),
    opts,
  );
  if (open.length > 0)
    return { cancelled: true, ...(open[0]!.clearedPause ? { clearedPause: true as const } : {}) };
  const [found] = await tx
    .select({ status: schema.tasks.status })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId));
  return { cancelled: false, status: found?.status };
}

/** Lock every step row of the tasks, then cancel those of them that still satisfy `isOpen`.
 *  Step rows before task rows, in id order: the order every other transaction that writes both
 *  takes. All of the rows rather than the open ones, so a Retry that reopens a finished row waits
 *  for this transaction instead of opening it behind the cancel. Each task is handed the rows
 *  locked here, and only those are ended: a row created after the batch is not held, and the bulk
 *  update would lock it in scan order while a worker's claim of it, holding it, waits for the task
 *  row held here. The CANCEL job the caller queues after the commit ends such a row. The wait for
 *  the rows may have let a Stop, a completion or another cancel end a task, so the tasks are read
 *  again, locked, and only those still open are cancelled. */
async function cancelStillOpen(
  tx: DbTx,
  ids: string[],
  isOpen: SQL | undefined,
  opts: { by: string; reason?: string },
): Promise<Array<{ id: string; clearedPause?: true }>> {
  const locked = await lockStepRows(tx, inArray(schema.taskSteps.taskId, ids));
  const open = await tx
    .select({ id: schema.tasks.id, pausedAt: schema.tasks.pausedAt })
    .from(schema.tasks)
    .where(and(inArray(schema.tasks.id, ids), isOpen))
    .orderBy(schema.tasks.id)
    .for('no key update');
  for (const t of open) {
    const rows = locked.filter((row) => row.taskId === t.id).map((row) => row.id);
    await cancelTaskRow(tx, t.id, opts, rows);
  }
  return open.map((t) => ({ id: t.id, ...(t.pausedAt ? { clearedPause: true as const } : {}) }));
}

/** Collect the unique project names that the deleted repository's tasks
 *  populated with `ragMode='internal'`. The cleanup job uses these to decide
 *  which per-project RAG databases are eligible for `DROP DATABASE`. External
 *  and ddev tasks are filtered out — Haive does not own that infrastructure
 *  and must not touch it. Run BEFORE the repo row is deleted; the FK cascade
 *  sets `tasks.repository_id = NULL` and the link to the repo is lost. */
export async function collectInternalRagProjectNamesForRepo(
  tx: DbOrTx,
  repoId: string,
  userId: string,
  /** The repo's `onboarding_tooling` / `onboarding_environment`, selected by the caller
   *  inside the same transaction. A repo restored from a committed `.haive-data/` has NO
   *  onboarding task, so the task scan below finds nothing for it and its database was
   *  never cleaned at all — the mirror is the only place its project name exists. */
  mirror?: { onboardingTooling: unknown; onboardingEnvironment: unknown },
): Promise<string[]> {
  const out = new Set<string>();

  const identity = mirror
    ? repoRagIdentityFromMirror(mirror.onboardingTooling, mirror.onboardingEnvironment)
    : null;
  if (identity?.ragMode === 'internal') out.add(identity.projectName);

  const tasks = await tx
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.repositoryId, repoId), eq(schema.tasks.userId, userId)));

  const taskIds = tasks.map((t) => t.id);

  for (const taskId of taskIds) {
    // No `.limit(1)` and no ordering on either read: this enumerates EVERY database the
    // repo may have written to, not the stack it currently has. A repo re-onboarded under
    // a new project name wrote to two, and picking one round would leave the other
    // orphaned forever. Over-collecting is free — a name whose store holds none of this
    // repo's rows deletes nothing and keeps itself.
    const tooling = await tx
      .select({ output: schema.taskSteps.output })
      .from(schema.taskSteps)
      .where(
        and(
          eq(schema.taskSteps.taskId, taskId),
          eq(schema.taskSteps.stepId, '04-tooling-infrastructure'),
        ),
      );
    const anyInternal = tooling.some(
      (row) =>
        (row.output as { tooling?: { ragMode?: string } } | null)?.tooling?.ragMode === 'internal',
    );
    if (!anyInternal) continue;

    const env = await tx
      .select({ detectOutput: schema.taskSteps.detectOutput })
      .from(schema.taskSteps)
      .where(
        and(eq(schema.taskSteps.taskId, taskId), eq(schema.taskSteps.stepId, '01-env-detect')),
      );
    for (const row of env) {
      const name = (row.detectOutput as { data?: { project?: { name?: string } } } | null)?.data
        ?.project?.name;
      if (typeof name === 'string' && name.trim().length > 0) {
        out.add(name.trim());
      }
    }
  }
  return Array.from(out);
}

/** Enqueue the worker-side job that reclaims a deleted repository's per-project internal
 *  RAG storage: it deletes that repo's own rows, and drops the database only when nothing
 *  is left, no surviving repository resolves to it, and nobody is connected. Skipped if
 *  `projectNames` is empty — with the mirror now folded into the collector, that means the
 *  repo genuinely never named an internal store, not that we failed to find its name.
 *
 *  Retried, unlike before: the job body is idempotent (a re-run deletes zero rows and
 *  re-decides) and `55006 object_in_use` is genuinely transient. */
export async function enqueueRepoRagCleanupJob(payload: RepoRagCleanupPayload): Promise<void> {
  if (payload.projectNames.length === 0) return;
  await boundedAdd(() =>
    getTaskQueue().add(TASK_JOB_NAMES.CLEANUP_REPO_RAG, payload, {
      ...(payload.cleanupId ? { jobId: `repo-cleanup-${payload.cleanupId}-0` } : {}),
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    }),
  );
}

/** Enqueue the worker-side job that tears down the Docker resources + on-disk
 *  workspace a deleted repository left behind (runners, unreferenced env images,
 *  haive_repos files). Ids/paths are captured before the delete. */
export async function enqueueRepoResourceCleanupJob(
  payload: RepoResourceCleanupPayload,
): Promise<void> {
  await boundedAdd(() =>
    getTaskQueue().add(TASK_JOB_NAMES.CLEANUP_REPO_RESOURCES, payload, {
      ...(payload.cleanupId ? { jobId: `repo-cleanup-${payload.cleanupId}-0` } : {}),
      removeOnComplete: 50,
      removeOnFail: 50,
    }),
  );
}
