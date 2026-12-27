import { schema, type Database } from '@haive/database';
import { RESTORE_EVENT } from '@haive/shared/database-restore';
export { owedDatabaseRestore, pendingDatabaseRestore } from '@haive/shared/database-restore';

async function record(
  db: Database,
  taskId: string,
  payload: {
    snapshot: string | null;
    restored: boolean;
    started?: boolean;
    renameTables?: number | null;
    probe?: 'started' | 'miss';
  },
): Promise<void> {
  await db.insert(schema.taskEvents).values({ taskId, eventType: RESTORE_EVENT, payload });
}

/** The database is owed `snapshot`, or one that could not be named. */
export function oweDatabaseRestore(
  db: Database,
  taskId: string,
  snapshot: string | null,
  renameTables?: number | null,
): Promise<void> {
  return record(db, taskId, { snapshot, restored: false, renameTables });
}

// An obligation recorded before startup is not evidence that the command ever ran.
export function startDatabaseRestore(
  db: Database,
  taskId: string,
  snapshot: string,
  probeOnly: boolean,
  renameTables?: number | null,
): Promise<void> {
  return record(db, taskId, {
    snapshot,
    restored: false,
    started: true,
    renameTables,
    ...(probeOnly ? { probe: 'started' as const } : {}),
  });
}

// The first-boot fallback tries names even when the listing found no snapshot.
// A miss ends that speculative attempt without recording a successful restore.
export function recordDatabaseProbeMiss(
  db: Database,
  taskId: string,
  snapshot: string,
): Promise<void> {
  return record(db, taskId, { snapshot, restored: false, probe: 'miss' });
}

/** The database holds what it should again: a restore or an import ran. */
export function settleDatabaseRestore(db: Database, taskId: string): Promise<void> {
  return record(db, taskId, { snapshot: null, restored: true });
}
