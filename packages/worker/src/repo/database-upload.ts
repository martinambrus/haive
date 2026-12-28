import { schema, type Database, type DbTx } from '@haive/database';
import { discardOnly } from '@haive/shared/database-restore';
import { removeNoFollow } from '@haive/shared/fs-safe';
import { safeErrorDetails } from '@haive/shared/logger';
import type { logger } from '@haive/shared';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { splitUploadPath } from './worktree-paths.js';

export const restoreDatabaseStepId = '01c1-restore-database';

export async function siblingImported(
  db: Database | DbTx,
  taskId: string,
  uploadId: string,
  recoveryOnly = false,
): Promise<boolean> {
  const siblings = await db.query.tasks.findMany({
    where: and(eq(schema.tasks.dbUploadId, uploadId), ne(schema.tasks.id, taskId)),
    columns: { id: true, status: true },
  });
  const ids = siblings
    .filter((task) => !recoveryOnly || !discardOnly(task.status))
    .map((task) => task.id);
  if (!ids.length) return false;
  const imported = await db.query.taskDatabaseStates.findFirst({
    where: and(
      inArray(schema.taskDatabaseStates.taskId, ids),
      isNotNull(schema.taskDatabaseStates.importedAt),
    ),
    columns: { taskId: true },
  });
  if (imported) return true;
  // Imports before T593 left no `importedAt`, and a deleted repository cascades the state row
  // away while the task keeps its link. The sibling's restore step row still says it imported.
  const steps = await db.query.taskSteps.findMany({
    where: and(
      inArray(schema.taskSteps.taskId, ids),
      eq(schema.taskSteps.stepId, restoreDatabaseStepId),
    ),
    columns: { output: true },
  });
  return steps.some((step) => (step.output as { imported?: unknown } | null)?.imported === true);
}

// A sibling may have imported while DDEV ran. Serialise publication
// of importedAt with consumption across tasks, even across repositories.
export async function lockCompleteUpload(tx: DbTx, uploadId: string) {
  const [current] = await tx
    .select({ status: schema.dbUploads.status })
    .from(schema.dbUploads)
    .where(eq(schema.dbUploads.id, uploadId))
    .for('update');
  return current?.status === 'complete';
}

// Only a newly verified recovery point can release the importer's copy. A
// snapshot taken before 01c1 (for example during access reconciliation) cannot.
export async function consumeImportedUpload(
  db: Database,
  taskId: string,
  log: Pick<typeof logger, 'warn'>,
) {
  try {
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { dbUploadId: true },
    });
    const uploadId = task?.dbUploadId;
    if (!uploadId) return;
    const claimed = await db.transaction(async (tx) => {
      if (!(await lockCompleteUpload(tx, uploadId))) return;
      const state = await tx.query.taskDatabaseStates.findFirst({
        where: eq(schema.taskDatabaseStates.taskId, taskId),
        columns: { importedAt: true },
      });
      if (!state?.importedAt || (await siblingImported(tx, taskId, uploadId, true))) return;
      const [row] = await tx
        .update(schema.dbUploads)
        .set({ status: 'consumed', updatedAt: new Date() })
        .where(and(eq(schema.dbUploads.id, uploadId), eq(schema.dbUploads.status, 'complete')))
        .returning({ dumpPath: schema.dbUploads.dumpPath, userId: schema.dbUploads.userId });
      return row;
    });
    if (!claimed?.dumpPath) return;
    // Remove only the claimed upload's own file after the transaction commits.
    const root = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
    const dump = splitUploadPath(root, claimed.dumpPath);
    if (!dump?.rel.startsWith('_uploads/' + claimed.userId + '/db-' + uploadId + '.')) return;
    await removeNoFollow(dump.anchor, dump.rel).catch((err: unknown) => {
      log.warn(
        { cause: safeErrorDetails(err), taskId, dbUploadId: uploadId },
        'imported database dump was not removed',
      );
    });
  } catch (error) {
    // Cleanup failure must not invalidate an already committed Keep or migration.
    log.warn(
      { taskId, cause: safeErrorDetails(error) },
      'Could not consume imported database dump',
    );
  }
}
