import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { configService } from '@haive/shared';
import * as inbox from '../src/step-engine/claim-inbox.js';
import {
  startClaimInboxRecovery,
  CLAIM_RECOVERY_INTERVAL_MS,
} from '../src/queues/claim-inbox-recovery.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('runs a bounded pass at boot, skips an overlapping tick and stops with the worker', async () => {
  vi.useFakeTimers();
  expect(CLAIM_RECOVERY_INTERVAL_MS).toBe(60_000);
  expect(inbox.CLAIM_INBOX_BATCH).toBe(100);
  const store = {} as Database;
  const gate = vi.spyOn(configService, 'getFresh').mockResolvedValue('true');
  const held = Promise.withResolvers<inbox.InboxNotice[]>();
  const sweep = vi
    .spyOn(inbox, 'reconcileInbox')
    .mockReturnValueOnce(held.promise)
    .mockResolvedValue([]);
  const stop = startClaimInboxRecovery(store, { intervalMs: 10, batch: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(sweep).toHaveBeenCalledWith(store, true, undefined, 2);
  await vi.advanceTimersByTimeAsync(10);
  expect(sweep).toHaveBeenCalledOnce();
  held.resolve([]);
  gate.mockRejectedValue(new Error('offline'));
  await vi.advanceTimersByTimeAsync(10);
  expect(sweep).toHaveBeenCalledOnce();
  gate.mockResolvedValue('false');
  await vi.advanceTimersByTimeAsync(10);
  expect(sweep).toHaveBeenLastCalledWith(store, false, undefined, 2);
  expect(gate).toHaveBeenCalledTimes(6);
  stop();
  await vi.advanceTimersByTimeAsync(20);
  expect(sweep).toHaveBeenCalledTimes(2);
});
