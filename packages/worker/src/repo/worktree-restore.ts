import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  discardOnly,
  isRenameBackup,
  pendingDatabaseRestore,
} from '@haive/shared/database-restore';
import { readdirNoFollow } from '@haive/shared/fs-safe';
import { restoreOptions } from '../sandbox/ddev-restore-guidance.js';
import { otherTasksAtPath } from './worktree-claims.js';

export class WorktreeRefusalWriteError extends Error {}

export class WorktreeRestoreOwed extends Error {
  constructor(
    readonly taskId: string,
    readonly eventId: string,
    readonly snapshot: string | null,
    message: string,
    readonly obligationId: string,
  ) {
    super(message);
  }

  async record(db: Database | DbTx) {
    try {
      await db.insert(schema.taskEvents).values({
        taskId: this.taskId,
        eventType: 'worktree.removal_refused',
        payload: {
          reason: 'ddev_restore_owed',
          restoreEventId: this.eventId,
          obligationId: this.obligationId,
          snapshot: this.snapshot,
        },
      });
    } catch (cause) {
      throw new WorktreeRefusalWriteError('Could not record the retained worktree.', { cause });
    }
  }
}

// Only the owing task can resolve its restore. Other tasks can finish cleanup
// by keeping the tree, but setup must still refuse to overwrite it.
export class WorktreeKeptForSharer extends Error {
  constructor(
    readonly refusal: WorktreeRestoreOwed,
    readonly directory: string,
  ) {
    super(`worktree kept at ${directory}: task ${refusal.taskId} owes a restore`);
  }
}

export function keptForSharer(error: unknown) {
  if (!(error instanceof WorktreeKeptForSharer)) throw error;
  return { removed: false, branchDeleted: false, message: error.message } as const;
}

type Location = { anchor: string; rel: string; originalWorktreePath?: string };
type RestoreOptions = {
  inTransaction?: boolean;
  status?: Parameters<typeof discardOnly>[0];
  withoutRemoval?: boolean;
  finishingTask?: boolean;
  workspaceGone?: boolean;
};

export async function assertWorktreeRestored(
  db: Database | DbTx,
  taskId: string,
  location: Location | null,
  options: RestoreOptions = {},
) {
  // Check the caller even before setup records the path, or on a legacy step output.
  // Completion also removes the runner. An empty backup directory cannot prove
  // its live database safe to discard, even for an unnamed restore.
  await assertTaskRestored(db, taskId, options.finishingTask ? null : location, options);
  // A sharer's restore only affects removal. Check just this task before
  // merging or when another safeguard already keeps the worktree.
  if (!location || options.withoutRemoval) return;

  // Match 01-worktree-setup's path.join. Staging moves the files but leaves the
  // original path on every task row, so only the backup probe uses the staged rel.
  const worktreePath = location.originalWorktreePath ?? join(location.anchor, location.rel);
  const sharers = await db.query.tasks.findMany({
    where: otherTasksAtPath(worktreePath, taskId),
    columns: { id: true, status: true },
  });
  for (const sharer of sharers) {
    await assertTaskRestored(db, sharer.id, location, {
      ...options,
      status: sharer.status,
      shared: true,
    });
  }
}

// A clean git status says nothing about ignored, task-local DDEV backups.
// A failed listing can leave an unnamed obligation. Legacy probing guesses
// names after an empty listing. Neither proves a backup exists or is absent.
async function assertTaskRestored(
  db: Database | DbTx,
  taskId: string,
  location: Location | null,
  options: RestoreOptions & { shared?: boolean },
) {
  const pending = await pendingDatabaseRestore(db, taskId);
  if (!pending) return;
  let snapshot = pending.probeOnly ? null : pending.snapshot;
  // The path can have been reused since a sharer's named backup was taken.
  if (location && (options.shared || snapshot === null)) {
    try {
      const entries = await readdirNoFollow(location.anchor, location.rel + '/.ddev/db_snapshots', {
        strict: true,
        maxEntries: 1024,
      });
      const backup = entries?.find(({ name }) =>
        ['import', 'migrated', 'access', 'pre-rename'].some((kind) => {
          const prefix = 'haive-' + kind + '-' + taskId;
          return name === prefix || name.startsWith(prefix + '-');
        }),
      );
      if (!backup) return;
      snapshot ??= backup.name;
    } catch {
      // An unreadable directory cannot prove absence.
    }
  }
  const status = options.status ?? 'running';
  let message: string;
  if (options.finishingTask && !options.shared) {
    message = 'This task cannot finish while a database restore is owed. ';
    if (options.workspaceGone) {
      message +=
        'The DDEV workspace is no longer at its original path. Choose Cancel to end the task and discard its live database.';
      if (isRenameBackup(taskId, snapshot))
        message +=
          ' Or open Resolve database restore, choose Discard rename restore to give up the pre-rename data, then Retry this step. Restore and Keep the live database cannot run without the workspace.';
    } else {
      message +=
        'Use Resolve database restore. ' +
        restoreOptions(taskId, pending, status) +
        ' After resolving the restore, Retry this step.';
    }
  } else {
    message =
      'Worktree retained to protect .ddev/db_snapshots/ while a database restore is owed. ' +
      restoreOptions(taskId, pending, status);
  }
  const refusal = new WorktreeRestoreOwed(
    taskId,
    pending.eventId,
    snapshot,
    message,
    pending.obligationId,
  );
  // A shared check always has a location: it names the directory that stays, staged or not.
  const error =
    options.shared && location
      ? new WorktreeKeptForSharer(refusal, join(location.anchor, location.rel))
      : refusal;
  // Staging records the refusal outside its rolled-back ownership transaction.
  // Without a removal attempt there is nothing to defer to a later Discard.
  if (options.inTransaction || options.withoutRemoval) throw error;
  if (discardOnly(status) && isRenameBackup(taskId, pending.snapshot)) {
    // Serialize the refusal with Discard. If Discard won, this cleanup can
    // proceed. Otherwise Discard will see the refusal and queue another pass.
    try {
      const retained = await db.transaction(async (tx) => {
        await tx
          .select({ id: schema.tasks.id })
          .from(schema.tasks)
          .where(eq(schema.tasks.id, taskId))
          .for('share');
        if (!(await pendingDatabaseRestore(tx, taskId))) return false;
        await refusal.record(tx);
        return true;
      });
      if (!retained) return;
    } catch (cause) {
      if (cause instanceof WorktreeRefusalWriteError) throw cause;
      throw new WorktreeRefusalWriteError('Could not record the retained worktree.', { cause });
    }
  } else await refusal.record(db);
  throw error;
}
