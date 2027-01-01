import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TERMINAL_PROVIDER_WAIT_MS, waitForTerminalProviders } from './terminal-provider-refresh';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('releases the shell once even if the refresh finishes after the deadline', async () => {
  expect(TERMINAL_PROVIDER_WAIT_MS).toBe(3_000);
  const refresh = Promise.withResolvers<void>();
  const ready = vi.fn();
  waitForTerminalProviders(() => refresh.promise, ready, 5);
  await vi.advanceTimersByTimeAsync(4);
  expect(ready).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ready).toHaveBeenCalledOnce();
  refresh.resolve();
  await refresh.promise;
  expect(ready).toHaveBeenCalledOnce();
});

it('clears the timer and ignores a pending refresh when the tab unmounts', async () => {
  const refresh = Promise.withResolvers<void>();
  const ready = vi.fn();
  const cancel = waitForTerminalProviders(() => refresh.promise, ready, 5);
  expect(vi.getTimerCount()).toBe(1);
  cancel();
  expect(vi.getTimerCount()).toBe(0);
  refresh.resolve();
  await refresh.promise;
  expect(ready).not.toHaveBeenCalled();
});
