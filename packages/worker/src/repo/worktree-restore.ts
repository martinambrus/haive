import { eq } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  discardOnly,
  isRenameBackup,
  pendingDatabaseRestore,
} from '@haive/shared/database-restore';
import { readdirNoFollow } from '@haive/shared/fs-safe';
import { omittedRestoreOptions, restoreOptions } from '../sandbox/ddev-restore-guidance.js';

export class WorktreeRefusalWriteError extends Error {}

export class WorktreeRestoreOwed extends Error {
  constructor(
    readonly taskId: string,
    readonly eventId: string,
    readonly snapshot: string | null,
    guidance: string,
    readonly obligationId: string,
  ) {
    super(
      'Worktree retained to protect .ddev/db_snapshots/ while a database restore is owed. ' +
        guidance,
    );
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

type Location = { anchor: string; rel: string };

// A clean git status says nothing about ignored, task-local DDEV backups.
// A failed listing can leave an unnamed obligation. Legacy probing guesses
// names after an empty listing. Neither proves a backup exists or is absent.
export async function assertWorktreeRestored(
  db: Database | DbTx,
  taskId: string,
  location: Location | null,
  options: { inTransaction?: boolean; status?: Parameters<typeof discardOnly>[0] } = {},
) {
  const pending = await pendingDatabaseRestore(db, taskId);
  if (!pending) return;
  let snapshot = pending.probeOnly ? null : pending.snapshot;
  if (snapshot === null && location) {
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
      snapshot = backup.name;
    } catch {
      // An unreadable directory cannot prove absence.
    }
  }
  const status = options.status ?? 'running';
  const refusal = new WorktreeRestoreOwed(
    taskId,
    pending.eventId,
    snapshot,
    pending.detachedVolume && !discardOnly(status)
      ? omittedRestoreOptions(taskId, snapshot, pending.detachedVolume)
      : restoreOptions(taskId, pending.snapshot, status),
    pending.obligationId,
  );
  // Staging records the refusal outside its rolled-back ownership transaction.
  if (options.inTransaction) throw refusal;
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
  throw refusal;
}
