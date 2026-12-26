import { and, desc, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';

/** A task event for every restore a DDEV database is owed, and for every one it got. The latest says
 *  whether the task's database holds what the task had. */
const RESTORE_EVENT = 'ddev.database.restore';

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

/** The snapshot the task's DDEV database is still owed, null when it could not be named, undefined
 *  when none is. */
export async function owedDatabaseRestore(
  db: Database,
  taskId: string,
): Promise<string | null | undefined> {
  const pending = await pendingDatabaseRestore(db, taskId);
  // A guessed legacy name must never become a required snapshot on cold boot.
  return pending?.probeOnly ? null : pending?.snapshot;
}

export async function pendingDatabaseRestore(
  db: Database,
  taskId: string,
): Promise<
  | { snapshot: string | null; started: boolean; probeOnly: boolean; renameTables?: number | null }
  | undefined
> {
  const latest = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, RESTORE_EVENT),
    ),
    orderBy: [desc(schema.taskEvents.createdAt)],
    columns: { payload: true },
  });
  const payload = latest?.payload;
  if (!payload || payload.restored || payload.probe === 'miss') return undefined;
  const snapshot = typeof payload.snapshot === 'string' ? payload.snapshot : null;
  return {
    snapshot,
    started: snapshot !== null && payload.started === true,
    probeOnly: payload.probe === 'started',
    // Legacy receipts have no baseline. An explicitly unreadable baseline keeps the dump.
    renameTables:
      payload.renameTables === undefined || typeof payload.renameTables === 'number'
        ? payload.renameTables
        : null,
  };
}
