import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CONFIG_KEYS, ConfigUnavailableError, configService } from '@haive/shared';
import { ReplyError } from 'ioredis';
import { DelayedError } from 'bullmq';
import {
  enforceRuntimeHolderReserve,
  reserveAllowsAnyOf,
} from '../queues/cli-exec/agent-reserve.js';
import { randomUUID } from 'node:crypto';
import { withBaseRunner } from './browser-base-runner.js';
import { withReplayDeadline } from '../step-engine/steps/workflow/_browser-base-repro.js';
import { getRedis } from '../redis.js';
import {
  ADMISSION_TIMEOUT_MS,
  CONFIG_RETRY_MS,
  RuntimeSlotAbortedError,
  acquireRuntimeSlot,
  setRuntimeReclaimer,
  markBrowserDesktopDown,
  runtimeAdmission,
  tryReserveReplay,
  ReplayCapacityReadError,
  runtimeOccupancyMb,
  resolveAgentConcurrency,
  runnerHoldingTaskIds,
  runtimeAdmissionDecision,
  parseRunnerWeights,
  type BrowserSurcharge,
  type RuntimeAdmissionInput,
} from './runtime-admission.js';

it('logs a failed browser surcharge clear without failing removal', async () => {
  const err = new Error('Redis unavailable');
  const srem = vi.fn().mockRejectedValue(err);
  vi.mocked(getRedis).mockReturnValueOnce({ srem } as unknown as ReturnType<typeof getRedis>);
  await expect(markBrowserDesktopDown('haive-app-test')).resolves.toBeUndefined();
  expect(srem).toHaveBeenCalledWith('haive:runtime-browser', 'haive-app-test');
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ err, container: 'haive-app-test' }),
    expect.any(String),
  );
});

// docker ps answers nothing and HEXISTS confirms absence; other Redis accounting is unavailable.
// The gate sees an idle host, so only the config reads steer these tests.
const warn = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => {
  const shared = await original<typeof import('@haive/shared')>();
  return {
    ...shared,
    readHostResources: () => ({ totalMemMb: 16_384, cpuCount: 8 }),
    readHostAvailableMb: () => 12_000,
    logger: { ...shared.logger, child: () => ({ warn, info: vi.fn(), debug: vi.fn() }) },
  };
});
const listing = vi.hoisted(() => ({ replay: '', primary: '', fail: '' }));
vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => {
    const cb = args[args.length - 1] as (err: Error | null, out?: { stdout: string }) => void;
    if ((args[1] as string[]).includes(listing.fail))
      return cb(Object.assign(new Error('docker ps failed'), { killed: true }));
    const argv = args[1] as string[];
    if ((args[1] as string[]).includes('label=haive.task.id=holder'))
      return cb(null, { stdout: 'running-id' });
    cb(null, {
      stdout: argv.includes('label=haive.replay.attempt')
        ? listing.replay
        : argv.includes('label=haive.apprunner')
          ? listing.primary
          : '',
    });
  },
}));
vi.mock('../redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../redis.js')>()),
  getRedis: vi.fn(() => ({ hexists: async () => 0 })),
}));

/** A 16 GB host: budget 11469 MB, ddev 4096 MB, app 2048 MB. */
const BUDGET = 11469;
const DDEV = 4096;
const APP = 2048;

it('pins the production admission timeout and unreadable-store poll interval', () => {
  expect(ADMISSION_TIMEOUT_MS).toBe(8 * 60_000);
  expect(CONFIG_RETRY_MS).toBe(2_000);
});

function decide(over: Partial<RuntimeAdmissionInput> = {}): 'proceed' | 'park' {
  return runtimeAdmissionDecision({
    budgetMb: BUDGET,
    busyMb: 0,
    myWeightMb: DDEV,
    weightsAheadMb: [],
    hasLiveRunner: false,
    maxCount: null,
    busyCount: 0,
    ...over,
  });
}

describe('runtimeAdmissionDecision', () => {
  it('proceeds when the governor is disabled, whatever the load', () => {
    expect(decide({ budgetMb: null, busyMb: 999_999, busyCount: 99 })).toBe('proceed');
  });

  it('proceeds when the task already holds a runner, even past the budget', () => {
    // reuse/warm-start needs no new capacity, so a task that already owns its runner is
    // never parked.
    expect(decide({ hasLiveRunner: true, busyMb: BUDGET, busyCount: 5 })).toBe('proceed');
  });

  it('admits DDEV runners up to the budget and parks the third', () => {
    expect(decide({ busyMb: 0, busyCount: 0 })).toBe('proceed');
    expect(decide({ busyMb: DDEV, busyCount: 1 })).toBe('proceed');
    expect(decide({ busyMb: DDEV * 2, busyCount: 2 })).toBe('park');
  });

  it('lets a light runner use capacity a DDEV cannot — the point of a byte budget', () => {
    // 11469 - 2*4096 = 3277 MB left: too little for another DDEV, plenty for an app-runner.
    const busyMb = DDEV * 2;
    expect(decide({ busyMb, busyCount: 2, myWeightMb: DDEV })).toBe('park');
    expect(decide({ busyMb, busyCount: 2, myWeightMb: APP })).toBe('proceed');
  });

  it('packs five app-runners where the old count cap allowed two runtimes', () => {
    for (let n = 0; n < 5; n++) {
      expect(decide({ busyMb: APP * n, busyCount: n, myWeightMb: APP })).toBe('proceed');
    }
    expect(decide({ busyMb: APP * 5, busyCount: 5, myWeightMb: APP })).toBe('park');
  });

  it('never lets a latecomer take capacity the queue ahead of it needs', () => {
    // 7373 MB free with one DDEV up. A light runner fits on its own...
    expect(decide({ busyMb: DDEV, busyCount: 1, myWeightMb: APP })).toBe('proceed');
    // ...but not when two DDEV runners have been waiting longer.
    expect(
      decide({ busyMb: DDEV, busyCount: 1, myWeightMb: APP, weightsAheadMb: [DDEV, DDEV] }),
    ).toBe('park');
    // One queued ahead still leaves room for it.
    expect(decide({ busyMb: DDEV, busyCount: 1, myWeightMb: APP, weightsAheadMb: [DDEV] })).toBe(
      'proceed',
    );
  });

  it('admits on an idle machine even when the weight exceeds the whole budget', () => {
    // A fat per-task memory pin (or a mis-set weight) must not park forever waiting for
    // capacity that cannot exist — running it alone beats running nothing.
    expect(decide({ myWeightMb: BUDGET + 8192, busyMb: 0, busyCount: 0 })).toBe('proceed');
    // But it still yields to anything already running or queued ahead.
    expect(decide({ myWeightMb: BUDGET + 8192, busyMb: APP, busyCount: 1 })).toBe('park');
    expect(decide({ myWeightMb: BUDGET + 8192, weightsAheadMb: [APP] })).toBe('park');
  });

  it('enforces an admin-pinned count cap alongside the budget', () => {
    // Budget alone would take four app-runners; the pin stops at two.
    expect(decide({ myWeightMb: APP, busyMb: APP * 2, busyCount: 2, maxCount: 2 })).toBe('park');
    expect(decide({ myWeightMb: APP, busyMb: APP, busyCount: 1, maxCount: 2 })).toBe('proceed');
  });
});

describe('parseRunnerWeights', () => {
  it('reads the task id and stamped weight off each runner line', () => {
    expect(parseRunnerWeights('task-a|c001|4096\ntask-b|c002|2048\n', DDEV)).toEqual(
      new Map([
        ['task-a', 4096],
        ['task-b', 2048],
      ]),
    );
  });

  it('falls back to the caller-supplied weight for a runner with no weight label', () => {
    // Runners started before the label existed, or with the governor off, must still occupy
    // capacity — counting them as free is what overcommits the host. Callers pass the heaviest
    // kind for exactly this reason.
    expect(parseRunnerWeights('task-a|c001|\ntask-b|c002|not-a-number\n', DDEV)).toEqual(
      new Map([
        ['task-a', DDEV],
        ['task-b', DDEV],
      ]),
    );
  });

  it('falls back to the container id when a runner carries no task label', () => {
    // Occupancy is keyed by task; an unlabeled runner still consumes machine capacity, so it
    // must contribute its own distinct key rather than collapsing with every other unlabeled
    // runner under the empty string.
    expect(parseRunnerWeights('|c001|2048\n|c002|2048\n', DDEV)).toEqual(
      new Map([
        ['container:c001', 2048],
        ['container:c002', 2048],
      ]),
    );
  });

  it('counts a task holding two runners at the heavier one, not their sum', () => {
    // One task = one environment; taskHasLiveRunner already treats both labels as one holding.
    expect(parseRunnerWeights('task-a|c001|2048\ntask-a|c002|4096\n', DDEV)).toEqual(
      new Map([['task-a', 4096]]),
    );
  });

  it('ignores blank lines and empty output', () => {
    expect(parseRunnerWeights('', DDEV).size).toBe(0);
    expect(parseRunnerWeights('\n  \ntask-a|c001|4096\n', DDEV)).toEqual(
      new Map([['task-a', 4096]]),
    );
  });
});

describe('parseRunnerWeights browser surcharge', () => {
  /** A 16 GB host's calibrated weights: ddev 1536 + browser 1536. */
  const DDEV_BASE = 1536;
  const BROWSER = 1536;
  const surcharge = (containers: string[]): BrowserSurcharge => ({
    containers: new Set(containers),
    weightMb: BROWSER,
    capMb: DDEV_BASE + BROWSER,
  });

  it('charges a runner only while its desktop is up', () => {
    const line = `task-a|c001|${DDEV_BASE}|haive-ddev-aaaa\n`;
    expect(parseRunnerWeights(line, DDEV_BASE, surcharge([]))).toEqual(
      new Map([['task-a', DDEV_BASE]]),
    );
    expect(parseRunnerWeights(line, DDEV_BASE, surcharge(['haive-ddev-aaaa']))).toEqual(
      new Map([['task-a', DDEV_BASE + BROWSER]]),
    );
  });

  it('never double-charges a runner whose label already includes the surcharge', () => {
    // Every runner created before the surcharge moved out of the label carries base+browser in
    // it. Adding the live surcharge on top would price one Chromium twice.
    const legacy = `task-a|c001|${DDEV_BASE + BROWSER}|haive-ddev-aaaa\n`;
    expect(parseRunnerWeights(legacy, DDEV_BASE, surcharge(['haive-ddev-aaaa']))).toEqual(
      new Map([['task-a', DDEV_BASE + BROWSER]]),
    );
  });

  it('leaves a per-task memory pin alone', () => {
    // A pin states exactly what the container may occupy, desktop included, so the cap must not
    // clamp it DOWN to the class ceiling either.
    const pinned = `task-a|c001|8192|haive-ddev-aaaa\n`;
    expect(parseRunnerWeights(pinned, DDEV_BASE, surcharge(['haive-ddev-aaaa']))).toEqual(
      new Map([['task-a', 8192]]),
    );
  });

  it('only charges the containers on the list', () => {
    const two = `task-a|c001|${DDEV_BASE}|haive-ddev-aaaa\ntask-b|c002|${DDEV_BASE}|haive-ddev-bbbb\n`;
    expect(parseRunnerWeights(two, DDEV_BASE, surcharge(['haive-ddev-bbbb']))).toEqual(
      new Map([
        ['task-a', DDEV_BASE],
        ['task-b', DDEV_BASE + BROWSER],
      ]),
    );
  });

  it('is a no-op for callers that pass no surcharge', () => {
    // The pre-feature shape (three fields, no name) must parse identically.
    expect(parseRunnerWeights(`task-a|c001|${DDEV_BASE}|haive-ddev-aaaa\n`, DDEV_BASE)).toEqual(
      new Map([['task-a', DDEV_BASE]]),
    );
  });
});

type ReadMode = 'ok' | 'down' | 'plain' | 'off';

describe('runtime admission over an unreadable config store', () => {
  let mode: ReadMode;
  let maxConcurrent: number;
  const down = () => new ConfigUnavailableError('get');

  beforeEach(() => {
    listing.fail = '';
    mode = 'ok';
    maxConcurrent = 0;
    vi.mocked(getRedis).mockReset();
    vi.spyOn(configService, 'getBoolean').mockImplementation(async () => {
      if (mode === 'down') throw down();
      if (mode === 'plain') throw new Error('ConfigService not initialized');
      return mode !== 'off';
    });
    vi.spyOn(configService, 'getNumber').mockImplementation(async (key: string) => {
      if (mode === 'down') throw down();
      if (mode === 'plain') throw new Error('ConfigService not initialized');
      return key === CONFIG_KEYS.MAX_CONCURRENT_RUNTIMES ? maxConcurrent : 0;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reports a replay capacity read failure separately and logs only its class', async () => {
    const signal = new AbortController().signal;
    const run = () =>
      withReplayDeadline(signal, () =>
        withBaseRunner(
          { taskId: randomUUID(), attempt: 'abcdef12', image: 'image', expires: 1234, signal },
          async () => ({ kind: 'healthy' as const }),
        ),
      );
    vi.mocked(getRedis).mockReturnValue({
      zrange: vi
        .fn()
        .mockRejectedValueOnce(new TypeError('private detail'))
        .mockResolvedValueOnce(['parked']),
      mget: async () => ['1'],
    } as never);
    warn.mockClear();
    const result = await run();
    expect
      .soft(warn)
      .toHaveBeenCalledWith(
        expect.objectContaining({ errorClass: 'TypeError' }),
        expect.any(String),
      );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private detail');
    expect(result).toMatchObject({ kind: 'inconclusive', reason: 'runtime capacity read failed' });
    expect(await run()).toMatchObject({
      kind: 'inconclusive',
      reason: 'insufficient runtime capacity',
    });
  });
  describe('replay pricing', () => {
    const name = 'haive-replay-a';
    const pins = async () => ({});
    beforeEach(() => {
      vi.mocked(getRedis).mockReturnValue({
        zrange: async () => [],
        hgetall: async () => ({}),
        smembers: async () => [name],
      } as never);
    });
    afterEach(() => {
      listing.primary = listing.replay = '';
    });

    it.each([
      ['app', 2560],
      ['ddev', 3072],
    ] as const)(
      'charges the primary and one %s replay, including after failed removal',
      async (kind, weightMb) => {
        listing.primary = 't|id|1024|primary';
        maxConcurrent = 1;
        vi.mocked(configService.getNumber).mockImplementation(async (key) =>
          key === CONFIG_KEYS.AGENT_POOL_SAFETY_MB
            ? 4000
            : key === CONFIG_KEYS.MAX_CONCURRENT_RUNTIMES
              ? maxConcurrent
              : 0,
        );
        const reserve = () => tryReserveReplay('t', name, kind, pins);
        expect(await reserve()).toBeNull();
        maxConcurrent = 2;
        listing.primary = 't|id|' + (BUDGET - weightMb + 1) + '|primary';
        expect(await reserve()).toBeNull();
        listing.primary = 't|id|' + (BUDGET - weightMb) + '|primary';
        const held = await reserve();
        try {
          expect(held).toMatchObject({
            weightMb,
            caps: { memoryMb: 4096, cpus: 4, pidsLimit: 8192 },
          });
          expect(await runtimeOccupancyMb()).toBe(BUDGET);
          listing.primary = 't|id|1024|primary';
          expect(await resolveAgentConcurrency(1)).toBe(2);
          listing.replay = 't|other|' + weightMb + '|' + name;
          expect(await runtimeOccupancyMb()).toBe(1024 + weightMb);
          expect(await resolveAgentConcurrency(1)).toBe(3);
          held!.release();
          expect(await runtimeOccupancyMb()).toBe(1024 + weightMb);
          expect(await tryReserveReplay('t', 'second', kind, pins)).toBeNull();
        } finally {
          held?.release();
        }
      },
    );

    it.each(['app', 'ddev'] as const)(
      'clamps %s to the ceiling but charges a pin in full',
      async (kind) => {
        vi.mocked(configService.getNumber).mockImplementation(async (key) =>
          key === CONFIG_KEYS.RUNTIME_BROWSER_WEIGHT_MB ? 4000 : 0,
        );
        const clamped = await tryReserveReplay('t', name, kind, pins);
        clamped?.release();
        expect(clamped?.weightMb).toBe(4096);
        const pinned = await tryReserveReplay('t', name, kind, async () => ({
          memoryLimitMb: 5100,
          cpuLimitMilli: 1250,
        }));
        pinned?.release();
        expect(pinned).toMatchObject({
          weightMb: 5100,
          caps: { memoryMb: 5100, cpus: 1.25, pidsLimit: 8192 },
        });
        await expect(
          tryReserveReplay('t', name, kind, async () => {
            throw new Error('pin read');
          }),
        ).rejects.toBeInstanceOf(ReplayCapacityReadError);
      },
    );

    it('uses the heavier combined class for unknown live weights, without a second desktop', async () => {
      listing.replay = 't|id||' + name;
      expect(await runtimeOccupancyMb()).toBe(3072);
      vi.mocked(configService.getNumber).mockImplementation(async (key) =>
        key === CONFIG_KEYS.RUNTIME_APP_WEIGHT_MB ? 2000 : 0,
      );
      expect(await runtimeOccupancyMb()).toBe(3536);
    });
  });
  it('reserves one extra allocation, yields on contention and hands off once to the live runner', async () => {
    maxConcurrent = 1;
    const redis = {
      hexists: async () => 0,
      zrange: async (): Promise<string[]> => [],
      mget: async () => ['1'],
      hgetall: async () => ({}),
      smembers: async () => [],
    };
    vi.mocked(getRedis).mockImplementation(() => redis as never);
    const name = 'haive-replay-a';
    const pins = async () => ({ memoryLimitMb: 1000 });
    const [one, two] = await Promise.all([
      tryReserveReplay('t', name, 'app', pins),
      tryReserveReplay('u', 'haive-replay-b', 'app', pins),
    ]);
    try {
      expect(one?.weightMb).toBe(1000);
      expect(two).toBeNull();
      expect(await runtimeOccupancyMb()).toBe(1000);
      expect(await tryReserveReplay('t', 'haive-replay-c', 'app', pins)).toBeNull();
      listing.replay = 't|id|1000|' + name;
      expect(await runtimeOccupancyMb()).toBe(1000);
      one!.release();
      expect(await runtimeOccupancyMb()).toBe(1000);
      listing.replay = '';
      expect(await runtimeOccupancyMb()).toBe(0);
      listing.replay = 'malformed';
      await expect(tryReserveReplay('t', name, 'app', pins)).rejects.toBeInstanceOf(
        ReplayCapacityReadError,
      );
      listing.replay = '';
      expect(
        await tryReserveReplay('t', name, 'app', async () => ({
          memoryLimitMb: Number.MAX_SAFE_INTEGER,
        })),
      ).toBeNull();
      redis.zrange = async () => ['parked'];
      expect(await tryReserveReplay('t', name, 'app', pins)).toBeNull();
      mode = 'down';
      await expect(tryReserveReplay('t', name, 'app', pins)).rejects.toBeInstanceOf(
        ReplayCapacityReadError,
      );
    } finally {
      one?.release();
      two?.release();
      listing.replay = '';
      vi.mocked(getRedis).mockReset();
    }
  });
  it('ignores a dead park ticket and yields when its alive key exists', async () => {
    const mget = vi.fn().mockResolvedValueOnce([null]).mockResolvedValueOnce(['1']);
    vi.mocked(getRedis).mockReturnValue({
      zrange: async () => ['parked'],
      mget,
      hgetall: async () => ({}),
      smembers: async () => [],
    } as never);
    const reserve = () => tryReserveReplay('u', 'replay', 'app', async () => ({}));
    const allowed = await reserve();
    allowed?.release();
    expect(allowed).not.toBeNull();
    expect(mget).toHaveBeenCalledWith('haive:runtime-park-alive:parked');
    expect(await reserve()).toBeNull();
  });
  it('lets normal gates overlap even when one has a stalled read', async () => {
    const stalled = Promise.withResolvers<boolean>();
    const gate = vi
      .mocked(configService.getBoolean)
      .mockReturnValueOnce(stalled.promise)
      .mockResolvedValueOnce(false);
    const first = runtimeAdmission('a', 'app');
    const second = runtimeAdmission('b', 'app');
    try {
      expect(gate).toHaveBeenCalledTimes(2);
      expect((await second).decision).toBe('proceed');
      expect(await tryReserveReplay('u', 'replay', 'app')).toBeNull();
    } finally {
      stalled.resolve(false);
      await Promise.all([first, second]);
    }
  });
  it.each(['app', 'ddev'] as const)(
    'discards a %s replay snapshot if a normal decision starts during the read',
    async (kind) => {
      const stalled = Promise.withResolvers<boolean>();
      const gate = vi
        .mocked(configService.getBoolean)
        .mockReturnValueOnce(stalled.promise)
        .mockResolvedValueOnce(false);
      vi.mocked(getRedis).mockReturnValue({
        zrange: async () => [],
        hgetall: async () => ({}),
        smembers: async () => [],
      } as never);
      const replay = tryReserveReplay('u', 'replay', kind, async () => ({}));
      const normal = runtimeAdmission('a', 'app');
      try {
        expect(gate).toHaveBeenCalledTimes(2);
        expect((await normal).decision).toBe('proceed');
      } finally {
        stalled.resolve(true);
        (await replay)?.release();
        await normal;
      }
      expect(await replay).toBeNull();
    },
  );
  it('does not wait behind normal admission or assume Redis read failures mean free', async () => {
    const pending = Promise.withResolvers<boolean>();
    vi.mocked(configService.getBoolean).mockReturnValueOnce(pending.promise);
    const normal = runtimeAdmission('t', 'app');
    try {
      expect(await tryReserveReplay('u', 'replay', 'app')).toBeNull();
    } finally {
      pending.resolve(false);
      await normal;
    }
    const hgetall = vi
      .fn()
      .mockRejectedValueOnce(new Error('reservation read failed'))
      .mockResolvedValueOnce({ t: '|1000' })
      .mockResolvedValueOnce({});
    vi.mocked(getRedis).mockReturnValue({
      zrange: async () => [],
      smembers: async () => [],
      hgetall,
      hdel: vi.fn(),
    } as never);
    const reserve = () => tryReserveReplay('u', 'replay', 'app', async () => ({}));
    await expect(reserve()).rejects.toBeInstanceOf(ReplayCapacityReadError);
    expect(hgetall).toHaveBeenCalledWith('haive:runtime-reserve');
    await expect(reserve()).rejects.toBeInstanceOf(ReplayCapacityReadError);
    const available = await reserve();
    available?.release();
    expect(available).not.toBeNull();
  });
  describe('failed runtime sizing', () => {
    function failSizing() {
      vi.mocked(configService.getNumber).mockImplementation(async (key) => {
        if (key === CONFIG_KEYS.RUNTIME_MEMORY_MB) throw new Error('sizing failed');
        return 0;
      });
    }

    it('lets a live runner drain without reading broken sizing', async () => {
      failSizing();
      await expect(runtimeAdmission('holder', 'app')).resolves.toMatchObject({
        decision: 'proceed',
        myWeightMb: 0,
      });
      expect(configService.getBoolean).toHaveBeenCalledWith(
        CONFIG_KEYS.RESOURCE_LIMITS_ENABLED,
        true,
      );
      expect(configService.getNumber).not.toHaveBeenCalled();
    });

    it('fails closed on a Redis refusal of the switch even before checking for reuse', async () => {
      vi.mocked(configService.getBoolean).mockRejectedValue(new ReplyError('LOADING'));
      await expect.soft(runtimeAdmission('holder', 'app')).resolves.toMatchObject({
        decision: 'park',
        unreadable: true,
        sizingFailed: true,
      });
      await expect(resolveAgentConcurrency(6)).resolves.toBe(1);
      expect(getRedis).not.toHaveBeenCalled();
    });

    it('parks without a ticket when limits are on but sizing fails', async () => {
      failSizing();
      await expect(runtimeAdmission('task-a', 'app')).resolves.toMatchObject({
        decision: 'park',
        unreadable: true,
        sizingFailed: true,
      });
      expect(getRedis).not.toHaveBeenCalled();
    });

    it('never reports zero occupancy or the disabled agent default on sizing failure', async () => {
      failSizing();
      await expect.soft(runtimeOccupancyMb()).rejects.toThrow(/runtime.*budget/i);
      await expect.soft(resolveAgentConcurrency(6)).resolves.toBe(1);
      await expect(tryReserveReplay('task', 'name', 'app')).rejects.toBeInstanceOf(
        ReplayCapacityReadError,
      );
    });

    it('refuses an unsized cold boot at the injected read deadline', async () => {
      vi.useFakeTimers();
      failSizing();
      const onWait = vi.fn();
      const outcome = acquireRuntimeSlot('unsized', 'app', onWait, undefined, {
        readWaitMs: 20,
        readPollMs: 5,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(20);
      expect(await outcome).toMatchObject({
        retryable: true,
        message: expect.stringMatching(/runtime.*budget/i),
      });
      expect(getRedis).not.toHaveBeenCalled();
      expect(onWait).toHaveBeenCalledExactlyOnceWith(0, 0, 'sizing_failed');
    });

    it('reports sizing once even when the switch was initially unavailable', async () => {
      vi.useFakeTimers();
      vi.mocked(configService.getBoolean).mockRejectedValueOnce(down());
      failSizing();
      const onWait = vi.fn();
      const outcome = acquireRuntimeSlot('unsized', 'app', onWait, undefined, {
        readWaitMs: 20,
        readPollMs: 5,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(20);
      expect(await outcome).toMatchObject({ retryable: true });
      expect(onWait).toHaveBeenCalledExactlyOnceWith(0, 0, 'sizing_failed');
    });

    it('revokes an earlier full verdict on a failed sizing repump', async () => {
      vi.useFakeTimers();
      maxConcurrent = 1;
      const release = await acquireRuntimeSlot('first', 'app');
      const onWait = vi.fn();
      const outcome = acquireRuntimeSlot('second', 'app', onWait, undefined, {
        readWaitMs: 15_010,
      }).then(
        (done) => done(),
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(onWait).toHaveBeenCalledOnce();
      failSizing();
      await vi.advanceTimersByTimeAsync(15_010);
      expect(onWait).toHaveBeenLastCalledWith(0, 0, 'sizing_failed');
      release();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await outcome).toMatchObject({
        retryable: true,
        message: expect.stringMatching(/runtime.*budget/i),
      });
    });
  });

  describe('Docker listing failures', () => {
    it.each(['-q', 'label=haive.apprunner', 'label=haive.replay.attempt'])(
      'parks without a ticket or reservation on a failed %s listing and proceeds on empty',
      async (fail) => {
        const hset = vi.fn();
        const hsetnx = vi.fn();
        vi.mocked(getRedis).mockReturnValue({ hset, hsetnx } as never);
        listing.fail = fail;
        await expect(runtimeAdmission('task-a', 'app')).resolves.toMatchObject({
          decision: 'park',
          unreadable: true,
          listingFailed: true,
        });
        expect(hset).not.toHaveBeenCalled();
        expect(hsetnx).not.toHaveBeenCalled();
        listing.fail = '';
        await expect(runtimeAdmission('task-a', 'app')).resolves.toMatchObject({
          decision: 'proceed',
        });
        expect(hset).toHaveBeenCalledWith('haive:runtime-reserve', 'task-a', expect.any(String));
      },
    );

    it('never counts a partial listing as free RAM or an empty holder set', async () => {
      listing.fail = 'label=haive.ddev';
      vi.mocked(getRedis).mockReturnValue({
        zrange: async () => [],
        smembers: async () => [],
        hgetall: async () => ({}),
      } as never);
      await expect(
        tryReserveReplay('t', 'replay', 'ddev', async () => ({})),
      ).rejects.toBeInstanceOf(ReplayCapacityReadError);
      await expect(runtimeOccupancyMb()).rejects.toThrow();
      await expect(runnerHoldingTaskIds()).rejects.toThrow();
      listing.fail = '';
      await expect(runnerHoldingTaskIds()).resolves.toEqual(new Set());
    });

    it('defers pickup and refuses preemption until the holder list is readable', async () => {
      listing.fail = 'label=haive.ddev';
      const db = {} as never;
      const moveToDelayed = vi.fn();
      const pickup = () =>
        enforceRuntimeHolderReserve(
          db,
          { taskId: 't', invocationId: 'i' } as never,
          { moveToDelayed } as never,
          'tok',
        );
      await expect(reserveAllowsAnyOf(db, [{ taskId: 't', voteScore: 0 }])).resolves.toBe(false);
      await expect(pickup()).rejects.toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledOnce();
      listing.fail = '';
      await expect(pickup()).resolves.toBeUndefined();
    });

    it.each(['label=haive.apprunner', 'label=haive.invocation.id'])(
      'sizes the agent pool at its floor when %s fails',
      async (fail) => {
        vi.mocked(configService.getNumber).mockImplementation(async (key) =>
          key === CONFIG_KEYS.AGENT_FLOOR ? 1 : 0,
        );
        listing.fail = fail;
        await expect(resolveAgentConcurrency(3)).resolves.toBe(1);
      },
    );

    it('waits on a failed listing until the cold-boot pump reads an empty host', async () => {
      vi.useFakeTimers();
      listing.fail = 'label=haive.ddev';
      const admitted = vi.fn((release: () => void) => release());
      const onWait = vi.fn();
      const waiting = acquireRuntimeSlot('recover', 'app', onWait).then(admitted);
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(admitted).not.toHaveBeenCalled();
      expect.soft(onWait).toHaveBeenCalledWith(0, 0, 'docker_unavailable');
      listing.fail = '';
      await vi.advanceTimersByTimeAsync(15_000);
      await waiting;
      expect(admitted).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_000);
    });

    it('keeps the timeout escape for a readable full pool only', async () => {
      vi.useFakeTimers();
      maxConcurrent = 1;
      const release = await acquireRuntimeSlot('first', 'app');
      const waiting = acquireRuntimeSlot('full', 'app', undefined, undefined, { readWaitMs: 20 });
      await vi.advanceTimersByTimeAsync(20);
      (await waiting)();
      release();
      await vi.advanceTimersByTimeAsync(15_000);
    });

    it('admits at the deadline while the first full-pool reclaim is pending', async () => {
      vi.useFakeTimers();
      maxConcurrent = 1;
      const release = await acquireRuntimeSlot('first', 'app');
      const pending = Promise.withResolvers<boolean>();
      const reclaim = vi.fn(() => pending.promise);
      setRuntimeReclaimer(reclaim);
      try {
        const outcome = acquireRuntimeSlot('full', 'app', undefined, undefined, {
          readWaitMs: 20,
        }).then(
          (done) => done(),
          (err: unknown) => err,
        );
        await vi.advanceTimersByTimeAsync(20);
        expect(reclaim).toHaveBeenCalledOnce();
        expect(await outcome).toBeUndefined();
      } finally {
        setRuntimeReclaimer(null);
        pending.resolve(false);
        release();
        await vi.advanceTimersByTimeAsync(15_000);
      }
    });

    it('retains the full verdict across an in-flight repump at the deadline', async () => {
      vi.useFakeTimers();
      maxConcurrent = 1;
      const release = await acquireRuntimeSlot('first', 'app');
      const onWait = vi.fn();
      const outcome = acquireRuntimeSlot('full', 'app', onWait, undefined, {
        readWaitMs: 15_010,
      }).then(
        (done) => done(),
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(onWait).toHaveBeenCalledOnce();
      const pending = Promise.withResolvers<boolean>();
      vi.mocked(configService.getBoolean).mockReturnValueOnce(pending.promise);
      try {
        await vi.advanceTimersByTimeAsync(15_010);
        expect(onWait).toHaveBeenCalledOnce();
        expect(await outcome).toBeUndefined();
      } finally {
        pending.resolve(true);
        release();
        await vi.advanceTimersByTimeAsync(15_000);
      }
    });

    it('refuses cold boot at the deadline if the listing stays unreadable', async () => {
      vi.useFakeTimers();
      listing.fail = 'label=haive.apprunner';
      const outcome = acquireRuntimeSlot('deadline', 'app', undefined, undefined, {
        readWaitMs: 20,
      }).then(
        (release) => release(),
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(await outcome).toMatchObject({ retryable: true });
      await vi.advanceTimersByTimeAsync(15_000);
    });
  });

  describe('runtimeAdmission', () => {
    it('parks, flagged unreadable, and touches no park queue', async () => {
      mode = 'down';
      const r = await runtimeAdmission('task-a', 'app');
      expect(r.decision).toBe('park');
      expect(r.unreadable).toBe(true);
      expect(getRedis).not.toHaveBeenCalled();
    });

    it('still proceeds idle when the switch is readable and off', async () => {
      mode = 'off';
      const r = await runtimeAdmission('task-a', 'app');
      expect(r.decision).toBe('proceed');
      expect(r.unreadable).toBeUndefined();
    });

    it('keeps the lenient result for a non-config error', async () => {
      mode = 'plain';
      const r = await runtimeAdmission('task-a', 'app');
      expect(r.decision).toBe('proceed');
      expect(r.unreadable).toBeUndefined();
    });
  });

  describe('pump', () => {
    it('keeps a queued waiter queued while the store is unreadable, then follows the normal decision', async () => {
      vi.useFakeTimers();
      maxConcurrent = 1;
      const first = await acquireRuntimeSlot('pump-1', 'app');
      let second: (() => void) | null = null;
      let secondErr: unknown = null;
      void acquireRuntimeSlot('pump-2', 'app').then(
        (rel) => (second = rel),
        (e) => (secondErr = e),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(second).toBeNull();

      mode = 'down';
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(second).toBeNull();
      expect(secondErr).toBeNull();

      mode = 'ok';
      await vi.advanceTimersByTimeAsync(15_000);
      // pool is still full, so the normal decision keeps it waiting
      expect(second).toBeNull();
      first();
      await vi.advanceTimersByTimeAsync(0);
      expect(second).not.toBeNull();
      (second as unknown as () => void)();
    });
  });

  describe('acquireRuntimeSlot', () => {
    it('stays pending while reads fail and resolves once they answer', async () => {
      vi.useFakeTimers();
      mode = 'down';
      let rel: (() => void) | null = null;
      void acquireRuntimeSlot('acq-1', 'app').then((r) => (rel = r));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rel).toBeNull();
      mode = 'ok';
      await vi.advanceTimersByTimeAsync(2_000);
      expect(rel).not.toBeNull();
      (rel as unknown as () => void)();
    });

    it('rejects with the config error once the admission deadline passes', async () => {
      vi.useFakeTimers();
      mode = 'down';
      const result = expect(acquireRuntimeSlot('acq-2', 'app')).rejects.toBeInstanceOf(
        ConfigUnavailableError,
      );
      await vi.advanceTimersByTimeAsync(8 * 60_000 + 4_000);
      await result;
    });

    it('rejects as aborted when the signal fires while waiting', async () => {
      vi.useFakeTimers();
      mode = 'down';
      const ac = new AbortController();
      const result = expect(
        acquireRuntimeSlot('acq-3', 'app', undefined, ac.signal),
      ).rejects.toBeInstanceOf(RuntimeSlotAbortedError);
      await vi.advanceTimersByTimeAsync(3_000);
      ac.abort();
      await vi.advanceTimersByTimeAsync(2_000);
      await result;
    });
  });
});
