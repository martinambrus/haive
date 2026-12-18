import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildChildEnv,
  launchObservationChild,
  planObservationDeadlines,
  prepareChildEnv,
  type LaunchInput,
} from '../src/benchmark/isolated-runtime.js';
import { type EndpointPolicy } from '../src/benchmark/resource-guards.js';

const hex = (n = 6): string => randomBytes(n).toString('hex');
const LIVE = `live_${hex(3)}`;
const BENCH = `bench_${hex(6)}`;
const HOME = '/home/private-x';

const baseInput = () => ({
  installId: BENCH,
  liveInstallId: LIVE,
  home: HOME,
  databaseUrl: `postgres://u${hex(3)}:${hex()}@db-${hex(3)}:5433/bench_${hex(3)}`,
  redisUrl: `redis://:${hex()}@rd-${hex(3)}:6380`,
});
const policy = (port: number): EndpointPolicy => ({
  forbidden: [
    { host: 'postgres', port },
    { host: 'redis', port: 6379 },
  ],
  resolve: async () => [],
});
const endpoints = { database: policy(5432), redis: policy(6379) };

const launch = (env: unknown, over: Partial<LaunchInput> = {}) => {
  const collect = vi.fn(() => new Promise(() => {})) as unknown as NonNullable<
    LaunchInput['collect']
  > &
    ReturnType<typeof vi.fn>;
  const deadlines = planObservationDeadlines({
    totalMs: 100_000,
    readyMs: 10_000,
    cleanupMs: 5_000,
  });
  const run = () =>
    launchObservationChild({
      installId: BENCH,
      liveInstallId: LIVE,
      entry: '/abs/child.ts',
      env: env as LaunchInput['env'],
      endpoints,
      launchConfig: {},
      deadlines,
      collect,
      ...over,
    });
  return { collect, run };
};

describe('launch requires the prepared env', () => {
  it('launches a prepared env and hands the child exactly its entries', async () => {
    const prepared = await prepareChildEnv({ ...baseInput(), endpoints });
    const { collect, run } = launch(prepared);
    const child = run();
    const opts = (collect.mock.calls[0] as unknown[])[2] as {
      supervision: { commandEnv: Record<string, string> };
    };
    expect(opts.supervision.commandEnv).toEqual({ ...prepared });
    void child.stop();
  });

  it('freezes the prepared env', async () => {
    const prepared = await prepareChildEnv({ ...baseInput(), endpoints });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(() => {
      (prepared as Record<string, string>).PATH = 'x';
    }).toThrow(TypeError);
  });

  it('refuses an env that prepareChildEnv did not return', async () => {
    const prepared = await prepareChildEnv({ ...baseInput(), endpoints });
    const unprepared = [
      ['a buildChildEnv result', buildChildEnv(baseInput())],
      ['a spread copy of a prepared env', { ...prepared }],
      ['a plain literal', { HAIVE_INSTALL_ID: BENCH }],
    ] as const;
    for (const [, env] of unprepared) {
      const { collect, run } = launch(env);
      expect(run).toThrowError(expect.objectContaining({ code: 'env_poison' }));
      expect(collect).not.toHaveBeenCalled();
    }
  });

  it('refuses an env prepared under another live install', async () => {
    const prepared = await prepareChildEnv({
      ...baseInput(),
      liveInstallId: `live_${hex(3)}`,
      endpoints,
    });
    const { collect, run } = launch(prepared);
    expect(run).toThrowError(expect.objectContaining({ code: 'env_poison' }));
    expect(collect).not.toHaveBeenCalled();
  });

  it('refuses endpoints whose forbidden list differs from the prepared one', async () => {
    const prepared = await prepareChildEnv({ ...baseInput(), endpoints });
    const other = { database: policy(5999), redis: policy(6379) };
    const { collect, run } = launch(prepared, { endpoints: other });
    expect(run).toThrowError(expect.objectContaining({ code: 'env_poison' }));
    expect(collect).not.toHaveBeenCalled();
  });

  it('names no url or password in the refusal', async () => {
    const input = baseInput();
    const { run } = launch({ ...(await prepareChildEnv({ ...input, endpoints })) });
    let message = '';
    try {
      run();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(input.databaseUrl);
    expect(message).not.toContain(input.redisUrl);
  });
});
