import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { AGENT_MOVES_EVENT, KB_WRITES_EVENT } from '@haive/shared';
import type { StepContext } from '../../step-definition.js';

/** A Retry nulls the step output, so what a run wrote is also kept in the task's events, from
 *  which the onboarding commit reads it. Paths are repo-relative. */
async function insertRecord(
  ctx: StepContext,
  eventType: string,
  payload: Record<string, unknown>,
  failure: string,
): Promise<void> {
  try {
    await ctx.db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, taskStepId: ctx.taskStepId, eventType, payload });
  } catch (err) {
    ctx.logger.warn({ err, ...payload }, failure);
  }
}

async function loadRecords<T>(db: Database, taskId: string, eventType: string): Promise<T[]> {
  const rows = await db
    .select({ payload: schema.taskEvents.payload })
    .from(schema.taskEvents)
    .where(and(eq(schema.taskEvents.taskId, taskId), eq(schema.taskEvents.eventType, eventType)));
  return rows.flatMap((r) => (r.payload ? [r.payload as T] : []));
}

export async function recordKbWrites(
  ctx: StepContext,
  paths: { add?: string[]; remove?: string[] },
): Promise<void> {
  const { add = [], remove = [] } = paths;
  if (add.length === 0 && remove.length === 0) return;
  await insertRecord(
    ctx,
    KB_WRITES_EVENT,
    { add, remove },
    'kb write could not be recorded for the commit',
  );
}

export async function loadKbWrites(
  db: Database,
  taskId: string,
): Promise<{ add: string[]; remove: string[] }> {
  const payloads = await loadRecords<{ add?: string[]; remove?: string[] }>(
    db,
    taskId,
    KB_WRITES_EVENT,
  );
  return {
    add: payloads.flatMap((p) => p.add ?? []),
    remove: payloads.flatMap((p) => p.remove ?? []),
  };
}

export async function recordAgentMoves(
  ctx: StepContext,
  entry: { moved?: { from: string; to: string }[]; wrote?: string[] },
): Promise<void> {
  const { moved = [], wrote = [] } = entry;
  if (moved.length === 0 && wrote.length === 0) return;
  await insertRecord(
    ctx,
    AGENT_MOVES_EVENT,
    { moved, wrote },
    'agent move could not be recorded for the commit',
  );
}

export async function loadAgentMoves(
  db: Database,
  taskId: string,
): Promise<{ moved: { from: string; to: string }[]; wrote: string[] }> {
  const payloads = await loadRecords<{ moved?: { from: string; to: string }[]; wrote?: string[] }>(
    db,
    taskId,
    AGENT_MOVES_EVENT,
  );
  return {
    moved: payloads.flatMap((p) => p.moved ?? []),
    wrote: payloads.flatMap((p) => p.wrote ?? []),
  };
}
