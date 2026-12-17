import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type {
  PreparedInvocation,
  PreparedInvocationSpawner,
} from '../src/queues/cli-exec/invocation-contracts.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';

const boundary = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: boundary.spawn }));
import { DEFAULT_INSTALL_ID } from '@haive/shared';
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import {
  OWNED_CLEANUP_TIMEOUT_MS,
  OWNED_CONNECT_TIMEOUT_MS,
  OWNED_CREATE_TIMEOUT_MS,
  OWNED_KILL_GRACE_MS,
  OWNED_LOCAL_DEADLINE_MS,
  runOwnedContainer,
} from '../src/sandbox/owned-container.js';

const MAX_TIMER_MS = 2_147_483_647;
const appSpec: Partial<CliCommandSpec> = {
  command: 'codex',
  args: ['app-server'],
  outputFormat: 'codex-app-server',
  steerable: true,
  codexAppServer: { prompt: 'PROMPT', model: 'requested', effort: null, execArgs: ['exec'] },
};
const result = (exitCode: number | null = 0) => ({
  stdout: '',
  stderr: '',
  exitCode,
  timedOut: false,
  durationMs: 1,
});
function prepared(spawner: PreparedInvocationSpawner): PreparedInvocation {
  return {
    spec: { command: 'fixture', args: [], env: {}, ...appSpec },
    limits: { timeoutMs: 100 },
    fallbackPolicy: 'allow',
    supervision: { installId: 'bench_fix1', maxRawBytes: 1024 },
    runtime: {
      image: 'pinned',
      workdir: '/fixture',
      mountRoot: '/fixture',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (spec, image) => ({ spec, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: {},
      spawner,
    },
    sinks: { chunk: async () => {} },
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  boundary.spawn.mockReset();
  boundary.spawn.mockImplementation(() => {
    throw new Error('unexpected Docker process');
  });
});
afterEach(() => vi.useRealTimers());

it('a later verified-absent cleanup never erases an earlier failed one', async () => {
  const cleanups = [
    { status: 'failed' as const, reason: 'ownership-refused' },
    { status: 'verified-absent' as const },
  ];
  let n = 0;
  const spawner = Object.assign(
    vi.fn(async () => ({ ...result(n === 0 ? 2 : 0), cleanup: cleanups[n++] })),
    { capturesRawBytes: true },
  ) as unknown as PreparedInvocationSpawner;
  const out = await executePreparedInvocation(prepared(spawner));
  expect(spawner).toHaveBeenCalledTimes(2);
  expect(out.evidence?.cleanup).toEqual(cleanups[0]);
  expect(out.evidence?.cleanupChecks).toEqual(cleanups);
});

describe('deadline timer limit', () => {
  it('refuses a monotonic deadline that overflows the timer range before any spawn', async () => {
    const spawner = Object.assign(
      vi.fn(async () => result()),
      { capturesRawBytes: true },
    ) as unknown as PreparedInvocationSpawner;
    const input = prepared(spawner);
    input.limits = { deadline: { atMs: MAX_TIMER_MS + 1, now: () => 0 } };
    await expect(executePreparedInvocation(input)).rejects.toThrow('Invalid monotonic');
    expect(spawner).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('the owned Docker runner refuses it before any docker command', async () => {
    await expect(
      defaultDockerRunner.run({
        image: 'local-fixture',
        cmd: ['cli'],
        supervision: { installId: 'bench_fix1' },
        deadline: { atMs: MAX_TIMER_MS + 1, now: () => 0 },
      }),
    ).rejects.toThrow('Invalid owned invocation deadline');
    expect(boundary.spawn).not.toHaveBeenCalled();
  });
});

describe('owned install label guard', () => {
  it.each([
    ['the default id', DEFAULT_INSTALL_ID],
    ['an empty id', ''],
    ['a non-normalised id', ' bench_fix1 '],
  ])('refuses %s before any docker command', async (_name, installId) => {
    const collect = vi.fn();
    await expect(
      runOwnedContainer(
        { image: 'local-fixture', cmd: ['cli'], supervision: { installId } },
        [],
        collect as never,
      ),
    ).rejects.toThrow('explicit nondefault install label');
    expect(collect).not.toHaveBeenCalled();
  });
});

it('pins the owned container limits', () => {
  expect(OWNED_CREATE_TIMEOUT_MS).toBe(30_000);
  expect(OWNED_CONNECT_TIMEOUT_MS).toBe(15_000);
  expect(OWNED_CLEANUP_TIMEOUT_MS).toBe(15_000);
  expect(OWNED_KILL_GRACE_MS).toBe(1000);
  expect(OWNED_LOCAL_DEADLINE_MS).toBe(120_000);
});

describe('owned limits are injectable', () => {
  const ID = 'a'.repeat(64);
  const timeoutsFor = async (limits: Parameters<typeof runOwnedContainer>[3]) => {
    const seen: Record<string, number | undefined> = {};
    const collect = vi.fn(async (_command: string, args: string[], o: { timeoutMs: number }) => {
      seen[args[0] === 'network' ? 'connect' : args[0]!] ??= o.timeoutMs;
      return {
        ...result(args[0] === 'create' ? 0 : 1),
        stdout: args[0] === 'create' ? ID + '\n' : '',
      };
    });
    await runOwnedContainer(
      {
        image: 'local-fixture',
        cmd: ['cli'],
        connectNetworks: ['n'],
        supervision: { installId: 'bench_fix1' },
      },
      [],
      collect as never,
      limits,
    );
    return seen;
  };
  it('takes the create and connect bounds from options', async () => {
    const seen = await timeoutsFor({ createTimeoutMs: 7, connectTimeoutMs: 3 });
    expect([seen.create, seen.connect]).toEqual([7, 3]);
  });
  it('takes the default local deadline from options', async () => {
    const seen = await timeoutsFor({ localDeadlineMs: 5 });
    expect(seen.create).toBe(5);
  });
  it('defaults to the named constants', async () => {
    const seen = await timeoutsFor({});
    expect([seen.create, seen.connect]).toEqual([30_000, 15_000]);
  });
});
