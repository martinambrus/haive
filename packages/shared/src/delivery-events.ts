/** Server-side persistence; the separate delivered-size module is the wire contract. */
import { and, eq } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  deliveredSizeSchema,
  deliveryEventId,
  unknownDelivery,
  type DeliveredSize,
} from './delivered-size.js';
type Step = Pick<
  typeof schema.taskSteps.$inferSelect,
  'id' | 'taskId' | 'stepId' | 'rerunGeneration' | 'round' | 'output' | 'endedAt'
>;

/** Called inside the owned terminal transition transaction. A DB fault rolls back both writes. */
export async function finalizeDelivery(
  tx: Database | DbTx,
  row: Step,
  prepared?: DeliveredSize,
  epoch = prepared?.epoch ?? 0,
) {
  if (row.stepId !== '10-gate-3-commit') return;
  const output = row.output as {
    committed?: boolean;
    commitSha?: string;
    approvalRequired?: boolean;
    continuation?: unknown;
  } | null;
  const attempt = {
    taskId: row.taskId,
    taskStepId: row.id,
    epoch,
    generation: row.rerunGeneration,
    round: row.round,
  };
  const outcome = output?.approvalRequired
    ? 'approval_required'
    : output?.continuation
      ? 'insight_continuation'
      : output?.committed
        ? 'committed'
        : 'unknown';
  const parsed = deliveredSizeSchema.safeParse(prepared);
  const captured = parsed.success ? parsed.data : undefined;
  const matches =
    captured &&
    captured.taskId === row.taskId &&
    captured.taskStepId === row.id &&
    captured.generation === row.rerunGeneration &&
    captured.round === row.round &&
    captured.epoch === epoch &&
    (outcome === 'committed'
      ? captured.outcome === outcome && captured.headCommit === output?.commitSha
      : outcome === 'unknown' &&
        !['committed', 'approval_required', 'insight_continuation', 'invalidated'].includes(
          captured.outcome,
        ));
  const value = matches
    ? captured
    : unknownDelivery(
        attempt,
        outcome,
        output?.commitSha && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(output.commitSha)
          ? output.commitSha
          : null,
      );
  const accepted =
    (value.outcome === 'committed' || value.outcome === 'accepted_clean_tree') &&
    !!value.headCommit;
  const payload: DeliveredSize = {
    ...value,
    terminal: true,
    accepted,
    acceptedAt: accepted ? (row.endedAt ?? new Date()).toISOString() : null,
  };
  await tx
    .insert(schema.taskEvents)
    .values({
      id: await deliveryEventId(payload),
      taskId: row.taskId,
      taskStepId: row.id,
      eventType: 'change_size.delivered',
      payload,
    })
    .onConflictDoNothing();
}

/** Structural tombstone, in the same transaction that discards the generation. Never deletes history. */
export async function invalidateDeliveries(
  tx: Database | DbTx,
  taskId: string,
  rows: readonly Pick<Step, 'id' | 'stepId' | 'rerunGeneration' | 'round'>[],
  invalidatedAt = new Date().toISOString(),
) {
  for (const row of rows) {
    if (row.stepId !== '10-gate-3-commit') continue;
    const prior = await tx
      .select({ id: schema.taskEvents.id })
      .from(schema.taskEvents)
      .where(
        and(
          eq(schema.taskEvents.taskId, taskId),
          eq(schema.taskEvents.eventType, 'change_size.delivered'),
        ),
      );
    const payload = {
      invalidatedEventIds: prior.map((event) => event.id),
      ...unknownDelivery(
        { taskId, taskStepId: row.id, generation: row.rerunGeneration, round: row.round },
        'invalidated',
      ),
      terminal: true,
      invalidatedAt,
    };
    await tx
      .insert(schema.taskEvents)
      .values({
        id: await deliveryEventId(payload),
        taskId,
        taskStepId: row.id,
        eventType: 'change_size.delivery_invalidated',
        payload,
      })
      .onConflictDoNothing();
  }
}
