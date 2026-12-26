import { and, desc, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';

/** A task event for every restore a DDEV database is owed, and for every one it got. The latest says
 *  whether the task's database holds what the task had. */
const RESTORE_EVENT = 'ddev.database.restore';

async function record(
  db: Database,
  taskId: string,
  payload: { snapshot: string | null; restored: boolean },
): Promise<void> {
  await db.insert(schema.taskEvents).values({ taskId, eventType: RESTORE_EVENT, payload });
}

/** The database is owed `snapshot`, or one that could not be named. */
export function oweDatabaseRestore(
  db: Database,
  taskId: string,
  snapshot: string | null,
): Promise<void> {
  return record(db, taskId, { snapshot, restored: false });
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
  const latest = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, RESTORE_EVENT),
    ),
    orderBy: [desc(schema.taskEvents.createdAt)],
    columns: { payload: true },
  });
  const payload = latest?.payload as { snapshot?: string | null; restored?: boolean } | undefined;
  return payload && !payload.restored ? (payload.snapshot ?? null) : undefined;
}
