import { finalizeDelivery } from '@haive/shared/delivery-events';
import type { DeliveredSize } from '@haive/shared/delivered-size';
import { AsyncLocalStorage } from 'node:async_hooks';
import { and, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { CLEAR_STEP_USAGE_STAMP, schema, type Database } from '@haive/database';
import { StepSupersededError, type StepContext } from '@haive/shared/step';
import { currentBuildStamp } from '../build-stamp.js';

type TaskStepRow = typeof schema.taskSteps.$inferSelect;
type DbHandle = Parameters<Parameters<Database['transaction']>[0]>[0];

// Keep the worker import path stable; settlement and shared RAG use the same task fence.
export { TERMINAL_TASK_STATUSES, taskWriteTarget, type TaskFence } from '@haive/shared';
import { taskWriteTarget } from '@haive/shared';
export { StepSupersededError };

const owned = (id: string) =>
  and(
    eq(schema.taskSteps.id, id),
    notInArray(schema.taskSteps.status, ['pending', 'skipped', 'failed']),
  );

type PassFence = {
  taskId: string;
  epoch: number;
  step?: Pick<
    StepContext,
    'taskId' | 'taskStepId' | 'userId' | 'epoch' | 'round' | 'rerunGeneration'
  >;
};

// A runtime ensure can be entered from a step or independently. Attach the
// physical row once it has been resolved, only inside this advance's async scope.
export function bindStepPass(ctx: StepContext) {
  const fence = passFence.getStore();
  if (fence?.taskId === ctx.taskId) {
    const { taskId, taskStepId, userId, epoch, round, rerunGeneration } = ctx;
    fence.step = {
      taskId,
      taskStepId,
      userId,
      epoch,
      round,
      get rerunGeneration() {
        return ctx.rerunGeneration ?? rerunGeneration;
      },
    };
  }
}

export function currentStepPass(taskId: string) {
  const fence = passFence.getStore();
  return fence?.taskId === taskId ? fence.step : undefined;
}

const passFence = new AsyncLocalStorage<PassFence>();

/** Run a pass so that each owned write it makes also requires its task to be at `epoch`. Without an
 *  epoch the writes are fenced on the row alone. */
export function runFencedPass<T>(
  taskId: string,
  epoch: number | null | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return epoch == null ? run() : passFence.run({ taskId, epoch }, run);
}

/** A fenced pass takes the row and then the task in one transaction, so a refused write leaves
 *  nothing behind. */
function withPassFence<T>(
  db: Database | DbHandle,
  write: (handle: Database | DbHandle, fence: PassFence | undefined) => Promise<T>,
  forceTransaction = false,
): Promise<T> {
  const fence = passFence.getStore();
  return fence || forceTransaction
    ? db.transaction((tx) => write(tx, fence))
    : write(db, undefined);
}

/** Read FOR SHARE after the row is taken: a Retry takes the step rows before the task, so this order
 *  cannot cross one, and it waits an epoch bump out before answering. A transaction that holds the
 *  task row exclusively must therefore not await an owned write on another connection. The epoch
 *  only: a Cancel moves it, and what a Stop does to a row is the row status's to refuse. */
async function passHoldsTask(
  db: Database | DbHandle,
  rowTaskId: string,
  fence: PassFence | undefined,
): Promise<boolean> {
  if (!fence || fence.taskId !== rowTaskId) return true;
  const held = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.id, rowTaskId), eq(schema.tasks.orchestrationEpoch, fence.epoch)))
    .for('share');
  return held.length > 0;
}

/** A terminal transition belongs to this attempt even when it has no usage figures.
 *  Leave an existing finished stamp alone on non-status writes (recaps, warnings, etc.). */
function stepPatch(patch: PgUpdateSetSource<typeof schema.taskSteps>) {
  const finished =
    patch.status === 'done' || patch.status === 'failed' || patch.status === 'skipped';
  return {
    ...patch,
    // A repair request belongs to one attempt, even if detection failed before dispatch.
    ...(finished ? { ...CLEAR_STEP_USAGE_STAMP, integrationWait: null, aiFixContext: null } : {}),
    updatedAt: new Date(),
  };
}

/** Every write a pass makes to its row. It lands only while the row is still the pass's own, not
 *  `pending` (a Retry reset it), `skipped` (a Skip took it) or `failed` (a Stop or a cancel ended
 *  it, or the pass already failed it), and, inside a fenced pass, while its task is at the pass's
 *  epoch; otherwise it throws StepSupersededError, which `advanceStep` turns into `superseded`. A
 *  new durable attempt also compares the generation it read, since a Retry and its next claim can
 *  restore an owned status in the meantime. */
export async function updateOwnedStep(
  db: Database | DbHandle,
  id: string,
  patch: PgUpdateSetSource<typeof schema.taskSteps>,
  expectedGeneration?: number,
  delivery?: DeliveredSize,
): Promise<TaskStepRow> {
  return withPassFence(
    db,
    async (handle, fence) => {
      const [row] = await handle
        .update(schema.taskSteps)
        .set(stepPatch(patch))
        .where(
          and(
            owned(id),
            expectedGeneration == null
              ? undefined
              : eq(schema.taskSteps.rerunGeneration, expectedGeneration),
          ),
        )
        .returning();
      if (!row || !(await passHoldsTask(handle, row.taskId, fence)))
        throw new StepSupersededError(id);
      if (patch.status === 'done')
        await finalizeDelivery(handle, row, delivery, fence?.epoch ?? delivery?.epoch ?? 0);
      return row;
    },
    patch.status === 'done' && delivery !== undefined,
  );
}

/** Attempt notes accumulate atomically, each its own markdown paragraph; an explicit reset clears
 *  them. */
export function stepWarningAppend(note: string) {
  const w = schema.taskSteps.warningMessage;
  return sql`CASE WHEN strpos(coalesce(${w}, ''), ${note}::text) > 0 THEN ${w} ELSE concat_ws(E'\\n\\n', nullif(${w}, ''), ${note}::text) END`;
}

/** Adds `note` to the step's warning once, in one statement, so a warning another writer added since
 *  the caller read its row is kept. */
export async function appendStepWarning(
  db: Database | DbHandle,
  id: string,
  note: string,
): Promise<TaskStepRow> {
  return updateOwnedStep(db, id, { warningMessage: stepWarningAppend(note) });
}

/** A fallback note belongs to its invocation's attempt. Take the run before the step, as
 *  Retry does, and hold it through the append so a reset cannot slip between check and write. */
export async function appendInvocationStepWarning(
  db: Database,
  invocationId: string,
  stepId: string,
  note: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({
        supersededAt: schema.cliInvocations.supersededAt,
        taskStepId: schema.cliInvocations.taskStepId,
      })
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.id, invocationId))
      .for('update');
    if (!run || run.supersededAt || run.taskStepId !== stepId) return;
    await appendStepWarning(tx, stepId, note);
  });
}

/** Hold a pass's row for the rest of a transaction while it is still the pass's own; false once a
 *  Retry, a Skip or a Stop took it, or a fenced pass's task moved to a newer epoch. A Retry writes
 *  the steps before the task's epoch, so a hand-off fenced on the epoch alone can land inside one. */
export async function lockOwnedStep(
  db: Database | DbHandle,
  id: string,
  strength: 'update' | 'no key update' = 'update',
): Promise<boolean> {
  return withPassFence(db, async (handle, fence) => {
    const [row] = await handle
      .select({ id: schema.taskSteps.id, taskId: schema.taskSteps.taskId })
      .from(schema.taskSteps)
      .where(owned(id))
      .for(strength);
    return row !== undefined && (await passHoldsTask(handle, row.taskId, fence));
  });
}

/** A Retry or Resume supersedes a step's runs in the transaction that takes the step, so a pass
 *  that finds its own run superseded acts on it only while it still owns its row. */
export async function assertOwnsStep(db: Database | DbHandle, id: string): Promise<void> {
  if (!(await lockOwnedStep(db, id))) throw new StepSupersededError(id);
}

export type RunGuard = (
  tx: DbHandle,
  run: typeof schema.cliInvocations.$inferSelect,
) => Promise<void>;

/** Record a run for a pass's own row, only while the row is still the pass's own. The insert goes
 *  before the lock, as a Retry takes runs before steps: it can wait on a run the Retry supersedes. */
export async function insertOwnedRun(
  db: Database | DbHandle,
  stepRowId: string,
  values: typeof schema.cliInvocations.$inferInsert,
  guard?: RunGuard,
  afterOwnership?: RunGuard,
): Promise<typeof schema.cliInvocations.$inferSelect> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .insert(schema.cliInvocations)
      .values({ ...values, haiveBuild: currentBuildStamp() })
      .returning();
    if (!run) throw new Error(`failed to insert a cli_invocations row for task step ${stepRowId}`);
    if (guard) await guard(tx, run);
    else {
      // Sibling inserts each hold KEY SHARE through the step foreign key. Upgrading
      // both to UPDATE can deadlock. NO KEY UPDATE still excludes every step writer.
      const parallel = values.mode === 'dag_parallel' || values.mode === 'agent_mining';
      if (!(await lockOwnedStep(tx, stepRowId, parallel ? 'no key update' : 'update')))
        throw new StepSupersededError(stepRowId);
    }
    await afterOwnership?.(tx, run);
    return run;
  });
}

/** `ctx.host.assertStepOwnership`: the task's repository, the step row while it is active at the
 *  pass's generation, then the task row while it stands on that step at the pass's epoch, all held
 *  until `tx` ends. The order is the repository delete's, then a Retry's. KEY SHARE on the repository
 *  waits only for a delete or a FOR UPDATE admission, and NO KEY UPDATE on the step lets a run insert
 *  keep its KEY SHARE. */
export async function assertPassOwnsStep(
  tx: DbHandle,
  pass: Pick<
    StepContext,
    'taskId' | 'taskStepId' | 'userId' | 'round' | 'epoch' | 'rerunGeneration'
  >,
): Promise<void> {
  // Before the step row: a delete holds the repository while it takes its tasks' rows, and a write
  // under this guard may need the repository (a foreign key, a plan write).
  await tx
    .select({ id: schema.repositories.id })
    .from(schema.repositories)
    .where(
      inArray(
        schema.repositories.id,
        tx
          .select({ id: schema.tasks.repositoryId })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, pass.taskId)),
      ),
    )
    .for('key share');
  const [step] = await tx
    .select({ stepId: schema.taskSteps.stepId })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.id, pass.taskStepId),
        eq(schema.taskSteps.taskId, pass.taskId),
        eq(schema.taskSteps.round, pass.round),
        inArray(schema.taskSteps.status, ['running', 'waiting_cli', 'waiting_form']),
        pass.rerunGeneration === undefined
          ? undefined
          : eq(schema.taskSteps.rerunGeneration, pass.rerunGeneration),
      ),
    )
    .for('no key update');
  if (!step) throw new StepSupersededError(pass.taskStepId);
  const task = await tx
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        taskWriteTarget(pass.taskId, pass.epoch == null ? undefined : { epoch: pass.epoch }, true),
        eq(schema.tasks.userId, pass.userId),
        isNull(schema.tasks.deadAt),
        eq(schema.tasks.currentStepId, step.stepId),
        eq(schema.tasks.currentRound, pass.round),
      ),
    )
    .for('share');
  if (task.length === 0) throw new StepSupersededError(pass.taskStepId);
}

class ClaimOvertaken extends Error {}

/** Open a pass on its `pending` row (claim it, skip it, or fail it). With the job's epoch, the fence is read
 *  FOR SHARE after the flip, so a reset's uncommitted epoch bump holds it and then refuses it. */
export async function openPendingStep(
  db: Database,
  taskId: string,
  epoch: number | null | undefined,
  id: string,
  patch: PgUpdateSetSource<typeof schema.taskSteps>,
): Promise<TaskStepRow | null> {
  const flip = (h: Database | DbHandle) =>
    h
      .update(schema.taskSteps)
      .set(stepPatch(patch))
      .where(and(eq(schema.taskSteps.id, id), eq(schema.taskSteps.status, 'pending')))
      .returning();
  if (epoch == null) return (await flip(db))[0] ?? null;
  try {
    return await db.transaction(async (tx) => {
      const [claimed] = await flip(tx);
      if (!claimed) return null;
      const held = await tx
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(taskWriteTarget(taskId, { epoch }))
        .for('share');
      if (held.length === 0) throw new ClaimOvertaken();
      return claimed;
    });
  } catch (err) {
    if (err instanceof ClaimOvertaken) return null;
    throw err;
  }
}
