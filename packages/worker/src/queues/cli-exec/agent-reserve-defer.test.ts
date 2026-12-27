import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DelayedError } from 'bullmq';
import { ReplyError } from 'ioredis';
import type { Database } from '@haive/database';
import { CLI_EXEC_JOB_NAMES, ConfigUnavailableError, configService } from '@haive/shared';

const redisStore = {
  get: async (): Promise<string | null> => null,
  set: async (_key: string, _value: string): Promise<string | null> => 'OK',
  del: async () => 1,
};
vi.mock('../../redis.js', async (importOriginal) => ({
  RedisUnavailableError: (await importOriginal<typeof import('../../redis.js')>())
    .RedisUnavailableError,
  getRedis: () => redisStore,
}));
// One task holds a runtime runner, with an invocation of its own queued: the case the gate exists for.
vi.mock('../../sandbox/runtime-admission.js', () => ({
  RuntimeListingError: class extends Error {},
  runnerHoldingTaskIds: vi.fn(async () => new Set(['holder'])),
}));
vi.mock('./_shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_shared.js')>()),
  getCliExecQueue: () => ({
    getJobs: async () => [{ name: CLI_EXEC_JOB_NAMES.INVOKE, data: { taskId: 'holder' } }],
  }),
}));

const { RuntimeListingError, runnerHoldingTaskIds } =
  await import('../../sandbox/runtime-admission.js');
const { enforceRuntimeHolderReserve } = await import('./agent-reserve.js');
const { DEFER_RETRY_WINDOW_MS } = await import('./defer-job.js');
const { log } = await import('./_shared.js');

/** Every select ends in the one row the reserve reads, and the status update takes anything. */
const rows = (value: unknown[]) =>
  Object.assign(Promise.resolve(value), { limit: async () => value });
const whereStatus = vi.fn(async (_where: SQL) => undefined);
const setStatus = vi.fn((_values: { statusMessage: string }) => ({ where: whereStatus }));
const db = {
  select: () => ({ from: () => ({ where: () => rows([{ max: 0, voteScore: 0 }]) }) }),
  update: () => ({ set: setStatus }),
} as unknown as Database;

const payload = { taskId: 't', invocationId: 'inv' } as never;

/** What Redis answers while it replays its dataset after a restart. */
const loading = (): Error =>
  Object.assign(new Error('LOADING Redis is loading the dataset in memory'), {
    name: 'ReplyError',
  });

describe('a defer the store refuses at the reserve gate', () => {
  const moveToDelayed = vi.fn();
  let now = Date.now();

  /** Starts the gate under fake timers and settles it after `ms`, as its outcome rather than a throw. */
  async function runFor(ms: number): Promise<unknown> {
    const job = { id: '7', moveToDelayed };
    const settled = enforceRuntimeHolderReserve(db, payload, job as never, 'tok').then(
      () => 'ran',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(ms);
    return settled;
  }

  beforeEach(() => {
    // Keep the reserve context from a previous test outside its two-second TTL.
    now += 1_000_000;
    vi.useFakeTimers({ now });
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    vi.spyOn(log, 'info').mockImplementation(() => undefined);
    moveToDelayed.mockReset();
    moveToDelayed.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('when the switches cannot be read', () => {
    beforeEach(() => {
      vi.spyOn(configService, 'getBoolean').mockRejectedValue(new ConfigUnavailableError('test'));
      vi.spyOn(configService, 'getNumber').mockRejectedValue(new ConfigUnavailableError('test'));
    });

    it('is retried until the store takes it, and the job is held', async () => {
      moveToDelayed.mockRejectedValueOnce(loading()).mockRejectedValueOnce(loading());

      expect(await runFor(5_000)).toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledTimes(3);
    });

    it('lets the job run once the whole window has been refused', async () => {
      moveToDelayed.mockRejectedValue(loading());

      expect(await runFor(DEFER_RETRY_WINDOW_MS + 5_000)).toBe('ran');
      expect(moveToDelayed).toHaveBeenCalledTimes(DEFER_RETRY_WINDOW_MS / 1_000 + 1);
    });
  });

  describe('when Docker cannot list holders', () => {
    beforeEach(() => {
      vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
      vi.spyOn(configService, 'getNumber').mockResolvedValue(1);
      vi.mocked(runnerHoldingTaskIds).mockRejectedValue(new RuntimeListingError('docker ps'));
      setStatus.mockClear();
      whereStatus.mockClear();
      let first: string | null = null;
      vi.spyOn(redisStore, 'get').mockImplementation(async () => first);
      vi.spyOn(redisStore, 'set').mockImplementation(async (_key, value) => {
        if (first !== null) return null;
        first = value;
        return 'OK';
      });
    });
    afterEach(() => {
      vi.mocked(runnerHoldingTaskIds).mockReset();
    });

    it('releases at the original hold limit while the listing still fails', async () => {
      const clear = vi.spyOn(redisStore, 'del');
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await runFor(0)).toBe('ran');
      expect(moveToDelayed).toHaveBeenCalledTimes(2);
      expect(clear).toHaveBeenCalledWith('haive:agent-reserve-hold:inv');
      expect(setStatus).toHaveBeenCalledTimes(2);
      for (const [where] of whereStatus.mock.calls) {
        const { sql, params } = new PgDialect().sqlToQuery(where);
        expect(sql).toMatch(/"status_message" is distinct from \$\d+/i);
        expect(params).toContainEqual(expect.stringContaining('Docker'));
      }
    });

    it('follows Docker, holder priority and Docker again without restarting the hold', async () => {
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      await vi.advanceTimersByTimeAsync(20_000);
      vi.mocked(runnerHoldingTaskIds).mockResolvedValueOnce(new Set(['holder']));
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await runFor(0)).toBe('ran');
      expect(setStatus.mock.calls.map(([values]) => values.statusMessage)).toEqual([
        expect.stringContaining('Docker'),
        expect.stringContaining('priority'),
        expect.stringContaining('Docker'),
      ]);
    });

    it('keeps the hold marker past a configured hold of an hour or more', async () => {
      vi.mocked(configService.getNumber).mockResolvedValue(90);
      const set = vi.mocked(redisStore.set);
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      const ttl = (set.mock.calls[0] as unknown[])[3] as number;
      expect(ttl).toBeGreaterThan(90 * 60);
    });

    it('keeps a zero hold limit strict', async () => {
      vi.mocked(configService.getNumber).mockResolvedValue(0);
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      expect(setStatus).toHaveBeenCalledWith({ statusMessage: expect.stringContaining('Docker') });
    });

    it('holds the job when Redis refuses the hold read while the listing fails', async () => {
      vi.spyOn(redisStore, 'get').mockRejectedValue(new ReplyError('NOAUTH'));
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledTimes(1);
    });

    it('lets the job run after a refused listing defer exhausts its retries', async () => {
      moveToDelayed.mockRejectedValue(loading());
      expect(await runFor(DEFER_RETRY_WINDOW_MS)).toBe('ran');
      expect(moveToDelayed).toHaveBeenCalledTimes(DEFER_RETRY_WINDOW_MS / 1_000 + 1);
    });
  });

  describe('when Redis refuses the hold read', () => {
    beforeEach(() => {
      vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
      vi.spyOn(configService, 'getNumber').mockResolvedValue(1);
      vi.spyOn(redisStore, 'get').mockRejectedValue(new ReplyError('LOADING'));
    });

    it('holds the job instead of letting it past the reserve', async () => {
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledTimes(1);
    });

    it('still lets the job run when the vote read fails in the database', async () => {
      vi.mocked(redisStore.get).mockResolvedValue(null);
      const select = vi.spyOn(db, 'select').mockImplementation(() => {
        throw new Error('connection terminated');
      });
      expect(await runFor(0)).toBe('ran');
      expect(moveToDelayed).not.toHaveBeenCalled();
      select.mockRestore();
    });

    it('holds the job when the worker client cannot reach Redis', async () => {
      const { RedisUnavailableError } = await import('../../redis.js');
      vi.mocked(redisStore.get).mockRejectedValue(
        new RedisUnavailableError(new Error('ECONNREFUSED')),
      );
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the gate decides to yield to a runner holder', () => {
    beforeEach(() => {
      vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
      vi.spyOn(configService, 'getNumber').mockResolvedValue(3);
    });

    it('is retried until the store takes it, and the job is held', async () => {
      moveToDelayed.mockRejectedValueOnce(loading()).mockRejectedValueOnce(loading());

      expect(await runFor(5_000)).toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledTimes(3);
    });

    it('lets the job run once the whole window has been refused', async () => {
      moveToDelayed.mockRejectedValue(loading());

      expect(await runFor(DEFER_RETRY_WINDOW_MS + 5_000)).toBe('ran');
      expect(moveToDelayed).toHaveBeenCalledTimes(DEFER_RETRY_WINDOW_MS / 1_000 + 1);
    });

    it('is still deferred when the store refuses the hold marker', async () => {
      const set = vi.spyOn(redisStore, 'set').mockRejectedValueOnce(loading());
      moveToDelayed.mockRejectedValueOnce(loading());

      expect(await runFor(5_000)).toBeInstanceOf(DelayedError);
      expect(set).toHaveBeenCalledTimes(1);
      expect(moveToDelayed).toHaveBeenCalledTimes(2);
    });

    it('holds the job on the first try when the store takes the defer at once', async () => {
      // Control for the two cases above: the yield decision itself is reached, so the extra
      // attempts there come from the refusals and not from a changed rule.
      expect(await runFor(0)).toBeInstanceOf(DelayedError);
      expect(moveToDelayed).toHaveBeenCalledTimes(1);
    });
  });
});
