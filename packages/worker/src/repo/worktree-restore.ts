import type { Database, DbTx } from '@haive/database';
import { owedDatabaseRestore } from '@haive/shared/database-restore';
import { restoreOptions } from '../sandbox/ddev-restore-guidance.js';

// A clean git status says nothing about ignored, task-local DDEV backups.
export async function assertWorktreeRestored(db: Database | DbTx, taskId: string) {
  const owed = await owedDatabaseRestore(db, taskId);
  if (owed !== undefined)
    throw new Error(
      'Worktree retained to protect .ddev/db_snapshots/ while a database restore is owed. ' +
        restoreOptions(taskId, owed),
    );
}
