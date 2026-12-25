import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import * as claims from '../src/task-claims.js';
import { configService } from '../src/config/config.service.js';
import { logger } from '../src/logger/index.js';

const landed = {
  eventType: 'merge.landed',
  payload: {
    mergeStage: 'feature',
    baseShaBefore: 'a'.repeat(40),
    baseShaAfter: 'b'.repeat(40),
    landedOn: 'main',
    landedAt: '2026-01-01T00:00:00Z',
    repoPath: '/fixture',
    dir: '/fixture/base',
  },
};
const noLanding = { outcome: 'ended_without_landing', landedCommit: null, landedBase: null };
afterEach(() => vi.restoreAllMocks());
describe('claim release outcome (Release table)', () => {
  it('merge_remove uses a durable feature landing, including after a step reset', () => {
    // No task_steps output/status/message participates in this decision.
    expect(claims.deriveTaskClaimRelease('completed', [landed])).toEqual({
      outcome: 'landed',
      landedCommit: 'b'.repeat(40),
      landedBase: 'main',
    });
  });
  it('uses the replacement squash, never an intermediate merge or later base-sync', () => {
    expect(
      claims.deriveTaskClaimRelease('completed', [
        landed,
        { ...landed, payload: { ...landed.payload, baseShaAfter: 'c'.repeat(40) } },
        { ...landed, payload: { ...landed.payload, mergeStage: 'base-sync' } },
      ]),
    ).toMatchObject({ landedCommit: 'c'.repeat(40) });
  });
  it('create_pr observed merged names the commit the forge landed', () => {
    const merged = (mergeCommit: unknown) => ({
      eventType: 'task.pr_merged',
      payload: { version: 1, prUrl: 'https://forge.example/pr/1', mergeCommit },
    });
    expect(claims.deriveTaskClaimRelease('completed', [merged('d'.repeat(40))])).toEqual({
      outcome: 'landed',
      landedCommit: 'd'.repeat(40),
      landedBase: null,
    });
    for (const unproven of ['0123456789ab', 'HEAD', 7])
      expect(claims.deriveTaskClaimRelease('completed', [merged(unproven)])).toMatchObject({
        outcome: 'landed',
        landedCommit: null,
      });
  });
  it('create_pr observed merged lands even when SHA/base are unavailable', () => {
    expect(
      claims.deriveTaskClaimRelease('completed', [
        {
          eventType: 'task.pr_merged',
          payload: { version: 1, prUrl: 'https://forge.invalid/pr/1' },
        },
      ]),
    ).toEqual({ outcome: 'landed', landedCommit: null, landedBase: null });
  });
  it.each(['failed', 'cancelled'])(
    '%s takes the no-sync path even with landing evidence',
    (status) => {
      expect(claims.deriveTaskClaimRelease(status, [landed])).toEqual(noLanding);
    },
  );
  it('rejects base-sync alone and malformed facts', () => {
    expect(
      claims.deriveTaskClaimRelease('completed', [
        { ...landed, payload: { ...landed.payload, mergeStage: 'base-sync' } },
        { ...landed, payload: { message: 'merged successfully' } },
      ]),
    ).toEqual(noLanding);
  });
});
it('terminal requests return immediately and log only codes on failure', async () => {
  const pending = Promise.withResolvers<boolean>();
  vi.spyOn(configService, 'getBoolean').mockReturnValue(pending.promise);
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  expect(claims.requestTaskClaimRelease({} as Database, 'task')).toBeUndefined();
  pending.reject(Object.assign(new Error('private database text'), { code: 'CONNECTION_CLOSED' }));
  await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private database text');
  expect(warn.mock.calls[0]?.[0]).toMatchObject({ code: 'CONNECTION_CLOSED' });
});

it('parking off skips the waiter query entirely', async () => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  const selectDistinct = vi.fn(() => {
    throw new Error('WAITER_QUERY_WHILE_OFF');
  });
  await claims.wakeTaskClaimWaiters({ selectDistinct } as unknown as Database, 'holder', vi.fn());
  expect(selectDistinct).not.toHaveBeenCalled();
});
