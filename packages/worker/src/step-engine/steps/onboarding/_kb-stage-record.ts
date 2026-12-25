import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { KB_WRITES_EVENT } from '@haive/shared';
import type { StepContext } from '../../step-definition.js';

/** A Retry nulls the step output, so what a run wrote is also kept in the task's events, from
 *  which the onboarding commit reads it. Paths are repo-relative. */
export async function recordKbWrites(
  ctx: StepContext,
  paths: { add?: string[]; remove?: string[] },
): Promise<void> {
  const { add = [], remove = [] } = paths;
  if (add.length === 0 && remove.length === 0) return;
  try {
    await ctx.db.insert(schema.taskEvents).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: KB_WRITES_EVENT,
      payload: { add, remove },
    });
  } catch (err) {
    ctx.logger.warn({ err, add, remove }, 'kb write could not be recorded for the commit');
  }
}

export async function loadKbWrites(
  db: Database,
  taskId: string,
): Promise<{ add: string[]; remove: string[] }> {
  const rows = await db
    .select({ payload: schema.taskEvents.payload })
    .from(schema.taskEvents)
    .where(
      and(eq(schema.taskEvents.taskId, taskId), eq(schema.taskEvents.eventType, KB_WRITES_EVENT)),
    );
  const payloads = rows.map((r) => r.payload as { add?: string[]; remove?: string[] } | null);
  return {
    add: payloads.flatMap((p) => p?.add ?? []),
    remove: payloads.flatMap((p) => p?.remove ?? []),
  };
}
