import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startStartupGuard } from '../src/routes/cli-login-banner.js';

const diagnostics = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@haive/shared', async (original) => {
  const real = await original<typeof import('@haive/shared')>();
  return {
    ...real,
    logger: {
      ...real.logger,
      child: (...args: Parameters<typeof real.logger.child>) =>
        Object.assign(real.logger.child(...args), { warn: diagnostics.warn }),
    },
  };
});

const PRE = 2_000;
const CAP = 10_000;
const POLL = 500;

function setup(
  statuses: { value: string | null | Error },
  read: () => Promise<string | null> = async () => {
    if (statuses.value instanceof Error) throw statuses.value;
    return statuses.value;
  },
) {
  const events: string[] = [];
  const guard = startStartupGuard({
    startupDeadline: Date.now() + PRE,
    readBuildStatus: read,
    onTimeout: () => events.push('timeout'),
    onBuilding: () => events.push('building'),
    onBuildEnded: () => events.push('ended'),
    pollMs: POLL,
    buildLimitMs: CAP,
    windowMs: PRE,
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
    await vi.advanceTimersByTimeAsync(PRE + 1_000);
    expect(events).toEqual(['building']);
    statuses.value = 'idle';
    await vi.advanceTimersByTimeAsync(POLL);
    expect(events).toEqual(['building', 'ended']);
    await vi.advanceTimersByTimeAsync(PRE - 100);
    expect(events).toEqual(['building', 'ended']);
    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual(['building', 'ended', 'timeout']);
  });

  it('times out once the build outlasts the build limit', async () => {
    const { events } = setup({ value: 'building' });
    await vi.advanceTimersByTimeAsync(PRE + CAP - 100);
    expect(events).toEqual(['building']);
    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual(['building', 'timeout']);
  });

  it('times out after the normal window when the row is not building', async () => {
    const { events } = setup({ value: 'idle' });
    await vi.advanceTimersByTimeAsync(PRE - 100);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual(['timeout']);
  });

  it('stops extending when the build fails, leaving the normal window', async () => {
    const statuses = { value: 'building' as string | null };
    const { events } = setup(statuses);
    await vi.advanceTimersByTimeAsync(PRE + 100);
    statuses.value = 'failed';
    await vi.advanceTimersByTimeAsync(POLL);
    expect(events).toEqual(['building', 'ended']);
    await vi.advanceTimersByTimeAsync(PRE + 100);
    expect(events).toEqual(['building', 'ended', 'timeout']);
  });

  it('clears the announcement on stop and fires nothing afterwards', async () => {
    const { events, guard } = setup({ value: 'building' });
    await vi.advanceTimersByTimeAsync(POLL);
    guard.stop();
    await vi.advanceTimersByTimeAsync(PRE + CAP + 1_000);
    expect(events).toEqual(['building', 'ended']);
  });

  it('keeps the normal timeout when the status read fails', async () => {
    const { events } = setup({ value: new Error('db down') });
    await vi.advanceTimersByTimeAsync(PRE + 100);
    expect(events).toEqual(['timeout']);
  });

  it('times out at the normal deadline when the status read never resolves', async () => {
    const { events } = setup({ value: null }, () => new Promise<string | null>(() => {}));
    await vi.advanceTimersByTimeAsync(PRE + 2 * POLL);
    expect(events).toEqual(['timeout']);
    await vi.advanceTimersByTimeAsync(CAP + PRE);
    expect(events).toEqual(['timeout']);
  });

  it('times out at the hard limit without reading while every read hangs', async () => {
    let hang = false;
    const statuses = { value: 'building' as string | null };
    const { events } = setup(statuses, () =>
      hang ? new Promise<string | null>(() => {}) : Promise.resolve(statuses.value),
    );
    await vi.advanceTimersByTimeAsync(PRE + 100);
    expect(events).toEqual(['building']);
    hang = true;
    await vi.advanceTimersByTimeAsync(CAP + POLL);
    expect(events).toEqual(['building', 'timeout']);
  });
});

it('unknown Docker removal never retires the discoverable container row', async () => {
  const { removeLoginContainer } = await import('../src/routes/cli-login-banner.js');
  const retired = vi.fn(async () => {});
  expect(
    await removeLoginContainer(
      async () => {
        throw Object.assign(new Error('unavailable'), { statusCode: 500 });
      },
      retired,
      10,
    ),
  ).toBe('unknown');
  expect(retired).not.toHaveBeenCalled();
});
it('late removal after timeout retires the row only on confirmed completion', async () => {
  vi.useFakeTimers();
  try {
    const { removeLoginContainer } = await import('../src/routes/cli-login-banner.js');
    const finish = Promise.withResolvers<void>();
    const retired = vi.fn(async () => {});
    const removing = removeLoginContainer(() => finish.promise, retired, 10);
    await vi.advanceTimersByTimeAsync(11);
    expect(await removing).toBe('unknown');
    expect(retired).not.toHaveBeenCalled();
    finish.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(retired).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['remove', 'retire'] as const)(
  'logs late %s failures after the teardown bound',
  async (phase) => {
    vi.useFakeTimers();
    diagnostics.warn.mockClear();
    try {
      const { removeLoginContainer } = await import('../src/routes/cli-login-banner.js');
      const finish = Promise.withResolvers<void>();
      const error = new Error('synthetic late daemon or row failure');
      const removing = removeLoginContainer(
        () => finish.promise,
        async () => {
          throw error;
        },
        10,
      );
      await vi.advanceTimersByTimeAsync(11);
      expect(await removing).toBe('unknown');
      if (phase === 'remove') finish.reject(error);
      else finish.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(diagnostics.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: error }),
        phase === 'remove' ? 'docker remove failed' : 'container row update failed',
      );
    } finally {
      vi.useRealTimers();
    }
  },
);
