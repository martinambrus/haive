import { and, desc, eq } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';

/** A task event for every restore a DDEV database is owed, and for every one it got. The latest says
 *  whether the task's database holds what the task had. */
export const RESTORE_EVENT = 'ddev.database.restore';

export function isRenameBackup(taskId: string, snapshot: string | null): boolean {
  return snapshot?.startsWith(`haive-pre-rename-${taskId}-`) === true;
}

/** The snapshot the task's DDEV database is still owed, null when it could not be named, undefined
 *  when none is. */
export async function owedDatabaseRestore(
  db: Database | DbTx,
  taskId: string,
): Promise<string | null | undefined> {
  const pending = await pendingDatabaseRestore(db, taskId);
  // A guessed legacy name must never become a required snapshot on cold boot.
  return pending?.probeOnly ? null : pending?.snapshot;
}

export interface PendingDatabaseRestore {
  eventId: string;
  snapshot: string | null;
  started: boolean;
  probeOnly: boolean;
  renameTables?: number | null;
}

export function latestRestoreEvent(db: Database | DbTx, taskId: string) {
  return db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, RESTORE_EVENT),
    ),
    orderBy: [desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id)],
    columns: { id: true, payload: true },
  });
}

export async function pendingDatabaseRestore(db: Database | DbTx, taskId: string) {
  return decodeRestore(await latestRestoreEvent(db, taskId));
}

export function decodeRestore(
  latest: Awaited<ReturnType<typeof latestRestoreEvent>>,
): PendingDatabaseRestore | undefined {
  const payload = latest?.payload;
  if (
    !payload ||
    payload.restored ||
    payload.outcome === 'discard_rename' ||
    payload.probe === 'miss'
  )
    return undefined;
  const snapshot = typeof payload.snapshot === 'string' ? payload.snapshot : null;
  return {
    eventId: latest.id,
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
