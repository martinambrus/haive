import { and, eq, notInArray, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { CLEAR_STEP_USAGE_STAMP, schema, type Database } from '@haive/database';
import { currentBuildStamp } from '../build-stamp.js';

type TaskStepRow = typeof schema.taskSteps.$inferSelect;
type DbHandle = Parameters<Parameters<Database['transaction']>[0]>[0];

// Keep the worker import path stable; settlement and shared RAG use the same task fence.
export { TERMINAL_TASK_STATUSES, taskWriteTarget, type TaskFence } from '@haive/shared';
import { taskWriteTarget } from '@haive/shared';

const owned = (id: string) =>
  and(
    eq(schema.taskSteps.id, id),
    notInArray(schema.taskSteps.status, ['pending', 'skipped', 'failed']),
  );

/** A terminal transition belongs to this attempt even when it has no usage figures.
 *  Leave an existing finished stamp alone on non-status writes (recaps, warnings, etc.). */
function stepPatch(patch: PgUpdateSetSource<typeof schema.taskSteps>) {
  const finished =
    patch.status === 'done' || patch.status === 'failed' || patch.status === 'skipped';
  return {
    ...patch,
    ...(finished ? { ...CLEAR_STEP_USAGE_STAMP, integrationWait: null } : {}),
    updatedAt: new Date(),
  };
}

/** A pass lost its row: a Retry, a Skip or a Stop that arrived meanwhile left it `pending`,
 *  `skipped` or `failed`. */
export class StepSupersededError extends Error {
  constructor(id: string) {
    super(`task step ${id} was reset, skipped or stopped while this pass ran`);
    this.name = 'StepSupersededError';
  }
}

/** Every write a pass makes to its row. It lands only while the row is still the pass's own, not
 *  `pending` (a Retry reset it), `skipped` (a Skip took it) or `failed` (a Stop or a cancel ended
 *  it, or the pass already failed it); otherwise it throws StepSupersededError, which
 *  `advanceStep` turns into `superseded`. A new durable attempt also compares the generation
 *  it read, since a Retry and its next claim can restore an owned status in the meantime. */
export async function updateOwnedStep(
  db: Database | DbHandle,
  id: string,
  patch: PgUpdateSetSource<typeof schema.taskSteps>,
  expectedGeneration?: number,
): Promise<TaskStepRow> {
  const rows = await db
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
  const row = rows[0];
  if (!row) throw new StepSupersededError(id);
  return row;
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
 *  Retry, a Skip or a Stop took it. A Retry writes the steps before the task's epoch, so a hand-off
 *  fenced on the epoch alone can land inside one. */
export async function lockOwnedStep(db: Database | DbHandle, id: string): Promise<boolean> {
  const rows = await db
    .select({ id: schema.taskSteps.id })
    .from(schema.taskSteps)
    .where(owned(id))
    .for('update');
  return rows.length > 0;
}

/** A Retry or Resume supersedes a step's runs in the transaction that takes the step, so a pass
 *  that finds its own run superseded acts on it only while it still owns its row. */
export async function assertOwnsStep(db: Database | DbHandle, id: string): Promise<void> {
  if (!(await lockOwnedStep(db, id))) throw new StepSupersededError(id);
}

/** Record a run for a pass's own row, only while the row is still the pass's own. The insert goes
 *  before the lock, as a Retry takes runs before steps: it can wait on a run the Retry supersedes. */
export async function insertOwnedRun(
  db: Database | DbHandle,
  stepRowId: string,
  values: typeof schema.cliInvocations.$inferInsert,
  guard?: (tx: DbHandle) => Promise<void>,
): Promise<typeof schema.cliInvocations.$inferSelect> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .insert(schema.cliInvocations)
      .values({ ...values, haiveBuild: currentBuildStamp() })
      .returning();
    if (!run) throw new Error(`failed to insert a cli_invocations row for task step ${stepRowId}`);
    if (guard) await guard(tx);
    else await assertOwnsStep(tx, stepRowId);
    return run;
  });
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
