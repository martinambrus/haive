import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import {
  boundTamperHistory,
  TAMPER_OBSERVE_ENABLED,
  type TamperHistory,
  type TamperPass,
} from './_check-tamper.js';

import { FIX_TEST_AFTER } from './_fix-test-events.js';

export const CHECK_TAMPER_EVENT = 'verification.check_tamper';
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
const eventId = (taskId: string) => {
  const hex = createHash('sha256')
    .update(CHECK_TAMPER_EVENT + taskId)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Called only inside P6's run -> step -> task ownership transaction. The per-task leaf
 * advisory lock serializes DAG siblings. Updating this bounded event and inserting the after
 * reference commit together: a lost reply/restart reuses the after reference, never rescans.
 * Step output is deliberately not storage: explicit Retry clears it. */
export async function retainTamperPass(
  tx: Tx,
  taskId: string,
  pass: TamperPass,
  limits: { passes?: number; flags?: number } = {},
): Promise<void> {
  if (!TAMPER_OBSERVE_ENABLED) return;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${CHECK_TAMPER_EVENT}), hashtext(${taskId}))`,
  );
  // The immutable P6 after reference outlives the bounded display window. The first
  // observation and that reference commit together; a later retry is already settled.
  const [settled] = await tx
    .select({ id: schema.taskEvents.id })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, FIX_TEST_AFTER),
        sql`${schema.taskEvents.payload}->>'invocationId' = ${pass.invocationId}`,
      ),
    )
    .limit(1);
  if (settled) return;
  const prior = await readHistory(tx, taskId);
  const payload = boundTamperHistory(prior, pass, limits);
  await tx
    .insert(schema.taskEvents)
    .values({ id: eventId(taskId), taskId, eventType: CHECK_TAMPER_EVENT, payload: { ...payload } })
    .onConflictDoUpdate({
      target: schema.taskEvents.id,
      set: { payload: { ...payload } },
    });
}

export async function loadTamperHistory(
  db: Pick<Database, 'select'>,
  taskId: string,
): Promise<TamperHistory | undefined> {
  try {
    return await readTamperHistory(db, taskId);
  } catch (err) {
    logger.warn({ err, taskId }, 'check tamper observation unavailable (non-fatal)');
    return undefined;
  }
}

/** For a decision: a failed read throws instead of reading as "no flags". */
export async function readTamperHistory(
  db: Pick<Database, 'select'>,
  taskId: string,
): Promise<TamperHistory | undefined> {
  return TAMPER_OBSERVE_ENABLED ? readHistory(db, taskId) : undefined;
}

async function readHistory(
  db: Pick<Database, 'select'>,
  taskId: string,
): Promise<TamperHistory | undefined> {
  const [row] = await db
    .select({ payload: schema.taskEvents.payload })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, CHECK_TAMPER_EVENT),
      ),
    )
    .limit(1);
  const p = row?.payload as unknown as TamperHistory | undefined;
  return p?.version === 1 && Array.isArray(p.records) ? p : undefined;
}
