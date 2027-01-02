import { expect, it } from 'vitest';
import { deliveredSizeSchema, deliveryEventId, unknownDelivery } from '../src/delivered-size.js';
const attempt = { taskId: 'task', taskStepId: 'step', generation: 1, round: 2 };
it('requires an unknown reason and structural proof for acceptance', () => {
  const value = unknownDelivery(attempt);
  expect(deliveredSizeSchema.safeParse(value).success).toBe(true);
  expect(deliveredSizeSchema.safeParse({ ...value, accepted: true }).success).toBe(false);
  expect(
    deliveredSizeSchema.safeParse({ ...value, measurement: { state: 'unknown' } }).success,
  ).toBe(false);
  expect(deliveredSizeSchema.safeParse({ version: 1 }).success).toBe(false);
});
it('has deterministic identities that distinguish epoch, generation, round and delivered commit', async () => {
  const value = unknownDelivery(attempt, 'committed', 'a'.repeat(40));
  const id = await deliveryEventId(value);
  expect(await deliveryEventId({ ...value })).toBe(id);
  for (const patch of [
    { epoch: 1 },
    { generation: 2 },
    { round: 3 },
    { headCommit: 'b'.repeat(40) },
  ])
    expect(await deliveryEventId({ ...value, ...patch })).not.toBe(id);
});

it('retains a gap-only manifest and tree identities without a numeric result', () => {
  const value = unknownDelivery(attempt);
  value.measurement = {
    state: 'unknown',
    reason: 'No changed file could be measured.',
    baseCommit: 'a'.repeat(40),
    baseTree: 'b'.repeat(40),
    headTree: 'c'.repeat(40),
    diffHash: 'd'.repeat(64),
    files: [{ path: 'main.rs', size: null }],
  };
  expect(deliveredSizeSchema.parse(value).measurement).toEqual(value.measurement);
  expect(deliveredSizeSchema.parse(value).measurement.result).toBeUndefined();
});
