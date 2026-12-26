import { and, eq, isNull } from 'drizzle-orm';
import { initializeTaskDatabaseState, schema, type Database, type DbTx } from '@haive/database';

/** Imports before T593 stamped no `imported_at` for an uploaded dump, so `01c1-restore-database`'s
 *  `output.imported` is the task's only record of its own import. A Retry clears that output, and the
 *  restore would then take a sibling's surviving output as proof that ANOTHER task used the upload.
 *  Every reset that clears step output (the api's Retry and the worker's recovery reset) calls it in
 *  its transaction, before the output is cleared, to move that record to `imported_at`, where the
 *  restore reads its own import and skips, as it did before T593. */
export async function keepLegacyUploadImport(
  tx: Database | DbTx,
  taskId: string,
  resetRows: readonly { stepId: string; output: unknown }[],
): Promise<void> {
  const imported = resetRows.some(
    (row) =>
      row.stepId === '01c1-restore-database' &&
      (row.output as { imported?: unknown } | null)?.imported === true,
  );
  if (!imported) return;
  const [task] = await tx
    .select({
      dbUploadId: schema.tasks.dbUploadId,
      repositoryId: schema.tasks.repositoryId,
      userId: schema.tasks.userId,
    })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .limit(1);
  // A saved-snapshot import already stamps `imported_at`; only an upload import can lack it.
  if (!task?.dbUploadId) return;
  // A task whose restore last ran before migration 0175 has no state row, and the stamp would land
  // nowhere. Created only then: the creation takes the repository's snapshot lock and a 30 s lock
  // timeout for the rest of the caller's transaction.
  const [state] = await tx
    .select({ taskId: schema.taskDatabaseStates.taskId })
    .from(schema.taskDatabaseStates)
    .where(eq(schema.taskDatabaseStates.taskId, taskId))
    .limit(1);
  if (!state)
    await initializeTaskDatabaseState(tx, {
      id: taskId,
      repositoryId: task.repositoryId,
      userId: task.userId,
    });
  await tx
    .update(schema.taskDatabaseStates)
    .set({ importedAt: new Date() })
    .where(
      and(
        eq(schema.taskDatabaseStates.taskId, taskId),
        isNull(schema.taskDatabaseStates.importedAt),
      ),
    );
}
