import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startStartupGuard } from '../src/routes/cli-login-banner.js';

const PRE = 2 * 60 * 1000;
const CAP = 20 * 60 * 1000;
const POLL = 5_000;

function setup(statuses: { value: string | null | Error }) {
  const events: string[] = [];
  const guard = startStartupGuard({
    startupDeadline: Date.now() + PRE,
    readBuildStatus: async () => {
      if (statuses.value instanceof Error) throw statuses.value;
      return statuses.value;
    },
    onTimeout: () => events.push('timeout'),
    onBuilding: () => events.push('building'),
    onBuildEnded: () => events.push('ended'),
    pollMs: POLL,
  });
  return { events, guard };
}

describe('startStartupGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not time out while the row builds, announces once, and gives a fresh window after', async () => {
    const statuses = { value: 'building' as string | null };
    const { events } = setup(statuses);
    await vi.advanceTimersByTimeAsync(PRE + 60_000);
    expect(events).toEqual(['building']);
    statuses.value = 'idle';
    await vi.advanceTimersByTimeAsync(POLL);
    expect(events).toEqual(['building', 'ended']);
    await vi.advanceTimersByTimeAsync(PRE - 1_000);
    expect(events).toEqual(['building', 'ended']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events).toEqual(['building', 'ended', 'timeout']);
  });

  it('times out once the build outlasts the build limit', async () => {
    const { events } = setup({ value: 'building' });
    await vi.advanceTimersByTimeAsync(PRE + CAP - 1_000);
    expect(events).toEqual(['building']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events).toEqual(['building', 'timeout']);
  });

  it('times out after the normal window when the row is not building', async () => {
    const { events } = setup({ value: 'idle' });
    await vi.advanceTimersByTimeAsync(PRE - 1_000);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events).toEqual(['timeout']);
  });

  it('stops extending when the build fails, leaving the normal window', async () => {
    const statuses = { value: 'building' as string | null };
    const { events } = setup(statuses);
    await vi.advanceTimersByTimeAsync(PRE + 60_000);
    statuses.value = 'failed';
    await vi.advanceTimersByTimeAsync(POLL);
    expect(events).toEqual(['building', 'ended']);
    await vi.advanceTimersByTimeAsync(PRE + 1_000);
    expect(events).toEqual(['building', 'ended', 'timeout']);
  });

  it('clears the announcement on stop and fires nothing afterwards', async () => {
    const { events, guard } = setup({ value: 'building' });
    await vi.advanceTimersByTimeAsync(POLL);
    guard.stop();
    await vi.advanceTimersByTimeAsync(PRE + CAP + 60_000);
    expect(events).toEqual(['building', 'ended']);
  });

  it('keeps the normal timeout when the status read fails', async () => {
    const { events } = setup({ value: new Error('db down') });
    await vi.advanceTimersByTimeAsync(PRE + 1_000);
    expect(events).toEqual(['timeout']);
  });
});
