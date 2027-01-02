import { describe, expect, it } from 'vitest';
import { deliveryEventId, deliveredSizeSchema, unknownDelivery } from '../src/delivered-size.js';
import { finalizeDelivery, invalidateDeliveries } from '../src/delivery-events.js';
import type { Database } from '@haive/database';

const sha = 'a'.repeat(40);
const row = {
  id: 'step',
  taskId: 'task',
  stepId: '10-gate-3-commit',
  rerunGeneration: 1,
  round: 2,
  output: { committed: true, commitSha: sha },
  endedAt: new Date('2027-01-01Z'),
};
function store() {
  const events = new Map<string, any>();
  const db = {
    select: () => ({
      from: () => ({
        where: async () =>
          [...events.values()]
            .filter((e) => e.eventType === 'change_size.delivered')
            .map((e) => ({ id: e.id })),
      }),
    }),
    insert: () => ({
      values: (v: any) => ({
        onConflictDoNothing: async () => {
          if (!events.has(v.id)) events.set(v.id, v);
        },
      }),
    }),
  } as unknown as Database;
  return { db, events };
}
const capture = () =>
  unknownDelivery(
    { taskId: 'task', taskStepId: 'step', generation: 1, round: 2 },
    'committed',
    sha,
  );
describe('delivery v2 contract and persistence', () => {
  it('requires an explicit unknown reason and does not parse legacy rows as accepted', () => {
    expect(deliveredSizeSchema.safeParse(capture()).success).toBe(true);
    expect(
      deliveredSizeSchema.safeParse({ ...capture(), measurement: { state: 'unknown' } }).success,
    ).toBe(false);
    expect(deliveredSizeSchema.safeParse({ committed: true, headSha: sha }).success).toBe(false);
  });
  it('deduplicates replay while generation and delivery distinguish attempts', async () => {
    const { db, events } = store();
    await finalizeDelivery(db, row, capture());
    await finalizeDelivery(db, row, capture());
    expect(events.size).toBe(1);
    expect([...events.values()][0].payload).toMatchObject({
      terminal: true,
      accepted: true,
      acceptedAt: row.endedAt.toISOString(),
    });
    expect(await deliveryEventId(capture())).not.toBe(
      await deliveryEventId({ ...capture(), generation: 2 }),
    );
    expect(await deliveryEventId(capture())).not.toBe(
      await deliveryEventId({ ...capture(), headCommit: 'b'.repeat(40) }),
    );
  });
  it('publishes the latest unknown outcome instead of carrying an earlier measurement', async () => {
    const { db, events } = store();
    await finalizeDelivery(db, row, capture());
    await finalizeDelivery(db, { ...row, rerunGeneration: 2, output: null }, capture());
    expect([...events.values()].at(-1).payload).toMatchObject({
      generation: 2,
      outcome: 'unknown',
      accepted: false,
      measurement: { state: 'unknown' },
    });
  });
  it('does not accept declined, approval-required or insight continuation outcomes', async () => {
    for (const output of [{ committed: false }, { approvalRequired: true }, { continuation: {} }]) {
      const { db, events } = store();
      await finalizeDelivery(db, { ...row, output } as any);
      expect([...events.values()][0].payload.accepted).toBe(false);
    }
  });
  it('accepts a clean precommitted tree but not a dirty decline', async () => {
    for (const outcome of ['accepted_clean_tree', 'declined'] as const) {
      const { db, events } = store();
      await finalizeDelivery(db, { ...row, output: { committed: false } } as any, {
        ...capture(),
        outcome,
      });
      expect([...events.values()][0].payload.accepted).toBe(outcome === 'accepted_clean_tree');
    }
  });
  it('appends a structural invalidation and retains delivery history', async () => {
    const { db, events } = store();
    await finalizeDelivery(db, row, capture());
    await invalidateDeliveries(db, row.taskId, [row], '2027-01-02T00:00:00.000Z');
    await invalidateDeliveries(db, row.taskId, [row], '2027-01-02T00:00:00.000Z');
    expect(events.size).toBe(2);
    expect([...events.values()].at(-1)).toMatchObject({
      eventType: 'change_size.delivery_invalidated',
      payload: {
        outcome: 'invalidated',
        accepted: false,
        generation: 1,
        invalidatedEventIds: [[...events.values()][0].id],
      },
    });
  });
});

it('a recovery reset preserving generation can be followed by a fresh epoch delivery', async () => {
  const { db, events } = store();
  await finalizeDelivery(db, row, capture(), 0);
  await invalidateDeliveries(db, row.taskId, [row], '2027-01-02T00:00:00.000Z');
  await finalizeDelivery(db, row, { ...capture(), epoch: 1 }, 1);
  expect(events.size).toBe(3);
  expect([...events.values()].at(-1).payload).toMatchObject({ accepted: true, epoch: 1 });
});
