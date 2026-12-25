import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  CHILD_ENV_KEYS,
  CHILD_READY_KIND,
  CHILD_REFUSED_KIND,
  CHILD_RESULT_KIND,
  CHILD_RUN_KIND,
  scopeLayout,
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { COHORT_RECIPE, COHORT_RECIPE_HASH } from '../src/benchmark/cohort-inventory.js';
import { resolveIdentity } from '../src/benchmark/resource-owner.js';
import type { ChildStores } from '../src/benchmark/observation-stores.js';
import { createChildRunner } from '../src/benchmark/observation-child-runner.js';
import type { spawnAndCollect } from '../src/sandbox/docker-runner.js';

const hex = (n = 6): string => randomBytes(n).toString('hex');
const LIVE = 'live_a';
const identity = resolveIdentity(
  { owner: 't867p5c-test', experiment: randomUUID(), observation: randomUUID() },
  LIVE,
);
const home = `/tmp/scope-${hex(4)}/home`;
const KILL_GRACE = 50;
const READY = 100;
const CLEANUP = 200;
const RUN = 800;

const leaseKey = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_');
const lease = hex(16);
const frame = (): RunFrame => ({
  kind: CHILD_RUN_KIND,
  spec: { n: 3 },
  image: `sha256:${hex(32)}`,
  names: { cli: 'cli-one', helpers: ['helper-a'] },
  leaseEnv: Object.assign(Object.create(null), { [leaseKey]: lease }),
  leaseSeal: [],
  leaseSealRead: null,
  limits: { timeoutMs: 60_000, maxRawBytes: 1024 },
  resources: {
    labels: { 'haive.benchmark.owner': 'x' },
    wrappers: { volume: 'vol-1', workerPath: '/w/path', sandboxPath: '/s/path' },
    npmCacheVolume: 'npm-vol',
    networks: { sandbox: 'net-1' },
    caps: { memoryMb: 512, cpus: 1.5, pidsLimit: 256 },
    tmpfsBytes: 1024,
    owned: { volumes: ['v1'], networks: ['n1'], bindRoots: ['/b'] },
  },
});
const result = (): ResultFrame => ({
  kind: CHILD_RESULT_KIND,
  status: 'executed',
  outcome: {
    exitCode: 0,
    termination: 'exit',
    rawComplete: true,
    files: { outcome: { bytes: 10, sha256: hex(32) }, raw: { bytes: 0, sha256: hex(32) } },
  },
  created: [{ name: 'c1', id: hex(32) }],
  cleaned: [],
});
const inventory = {
  executionMode: 'source' as const,
  worker: 'a'.repeat(64),
  libraries: 'b'.repeat(64),
  module: 'c'.repeat(64),
};
const expectedRuntime = { process: { node: '26.0.0', platform: 'linux', arch: 'x64' }, inventory };
const readyInventory = {
  ...inventory,
  recipeVersion: COHORT_RECIPE.version,
  recipeHash: COHORT_RECIPE_HASH,
};
const readyLine = `${JSON.stringify({
  kind: CHILD_READY_KIND,
  installId: identity.installId,
  pid: 4242,
  node: { version: 'v26.0.0', platform: 'linux', arch: 'x64' },
  inventory: readyInventory,
})}\n`;

const stores: ChildStores = {
  databaseUrl: `postgres://role:${hex(6)}@127.0.0.1:55432/bench_core_${hex(4)}`,
  redisUrl: `redis://:${hex(6)}@127.0.0.1:56379`,
  launch: {
    db: {
      database: `bench_core_${hex(4)}`,
      role: `bench_role_${hex(4)}`,
      nonce: hex(4),
      startedAt: 'x',
    },
    redis: { nonce: hex(4), runId: hex(4), forbiddenPorts: [6379] },
  },
  endpoints: {
    database: { forbidden: [{ host: '127.0.0.1', port: 5432 }], resolve: async () => [] },
    redis: { forbidden: [{ host: '127.0.0.1', port: 6379 }], resolve: async () => [] },
  },
};

type CollectArgs = Parameters<typeof spawnAndCollect>;
function fakeCollect() {
  const calls: CollectArgs[] = [];
  const written: string[] = [];
  const state = { stdinEnded: false, aborted: false };
  let finish!: (r: { exitCode: number | null }) => void;
  const stdin = {
    end: vi.fn(() => {
      state.stdinEnded = true;
    }),
    write: vi.fn((s: string) => {
      written.push(s);
      return true;
    }),
  };
  const collect = ((...args: CollectArgs) => {
    calls.push(args);
    args[2].onStdinWritable?.(stdin as unknown as NodeJS.WritableStream);
    return new Promise((resolve) => {
      finish = (r) =>
        resolve({ exitCode: r.exitCode, stdout: '', stderr: '', durationMs: 1, timedOut: false });
      // Like the real spawn: an aborted signal ends the process.
      args[2].signal?.addEventListener('abort', () => {
        state.aborted = true;
        finish({ exitCode: null });
      });
    });
  }) as unknown as typeof spawnAndCollect;
  return {
    collect,
    calls,
    written,
    state,
    stdin,
    chunk: (s: string) => calls[0]![2].onStdoutChunk?.(s),
    finish: (r: { exitCode: number | null }) => finish(r),
  };
}

const entry = () => ({ entry: '/abs/child.ts', loader: 'tsx' as const });
const runner = (f: ReturnType<typeof fakeCollect>) =>
  createChildRunner({
    liveInstallId: LIVE,
    expectedRuntime,
    collect: f.collect,
    resolveEntry: entry,
    killGraceMs: KILL_GRACE,
  });
const ctx = (over: Record<string, unknown> = {}) => ({
  signal: new AbortController().signal,
  scopeDir: '/tmp/scope',
  deadlineMs: RUN,
  readyMs: READY,
  cleanupMs: CLEANUP,
  home,
  identity,
  stores,
  onRunFrameSent: vi.fn(),
  ...over,
});
const outcome = <T>(p: Promise<T>) => {
  const s: { done: boolean; value?: T; error?: Error & { code?: string } } = { done: false };
  p.then(
    (value) => {
      s.done = true;
      s.value = value;
    },
    (error) => {
      s.done = true;
      s.error = error;
    },
  );
  return s;
};
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const plain = (calls: unknown): string =>
  JSON.stringify(calls, (_k, v) => (typeof v === 'function' ? undefined : v));

describe('createChildRunner', () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }),
  );
  afterEach(() => vi.useRealTimers());

  it('reports the run-frame write after verified ready, before the result', async () => {
    const f = fakeCollect();
    const onRunFrameSent = vi.fn(() => {
      expect(f.written).toHaveLength(1);
    });
    const run = outcome(runner(f)(frame(), ctx({ onRunFrameSent })));
    await tick(READY - 10);
    expect(onRunFrameSent).not.toHaveBeenCalled();
    f.chunk(readyLine);
    await tick();
    expect(onRunFrameSent).toHaveBeenCalledTimes(1);
    expect(run.done).toBe(false);
    f.chunk(`${JSON.stringify(result())}\n`);
    f.finish({ exitCode: 0 });
    await tick();
    expect(run.error).toBeUndefined();
    expect(onRunFrameSent).toHaveBeenCalledTimes(1);
  });

  it('does not report a run frame when writing stdin throws', async () => {
    const f = fakeCollect();
    f.stdin.write.mockImplementation(() => {
      throw new Error('closed');
    });
    const onRunFrameSent = vi.fn();
    const run = outcome(runner(f)(frame(), ctx({ onRunFrameSent })));
    await tick();
    f.chunk(readyLine);
    await tick(KILL_GRACE);
    expect(run.error).toMatchObject({ code: 'child_run_exited' });
    expect(onRunFrameSent).not.toHaveBeenCalled();
  });

  it.each(['node', 'platform', 'arch', 'worker', 'libraries', 'module', 'missing', 'recipe'])(
    'refuses child %s drift without delivering a run frame',
    async (key) => {
      const f = fakeCollect();
      const onRunFrameSent = vi.fn();
      const run = outcome(runner(f)(frame(), ctx({ onRunFrameSent })));
      await tick();
      const ready = JSON.parse(readyLine);
      if (['node', 'platform', 'arch'].includes(key))
        ready.node[key === 'node' ? 'version' : key] = 'changed';
      else if (key === 'missing') delete ready.inventory;
      else if (key === 'recipe') ready.inventory.recipeVersion = 'unsupported';
      else ready.inventory[key] = 'd'.repeat(64);
      f.chunk(JSON.stringify(ready) + '\n');
      await tick(KILL_GRACE);
      expect(run.error).toBeDefined();
      expect(f.written).toEqual([]);
      expect(onRunFrameSent).not.toHaveBeenCalled();
      expect(f.stdin.end).toHaveBeenCalled();
    },
  );

  it('K1: the lease reaches the child only in the run frame on stdin', async () => {
    const f = fakeCollect();
    const run = outcome(runner(f)(frame(), ctx()));
    await tick();
    f.chunk(readyLine);
    await tick();
    f.chunk(`${JSON.stringify(result())}\n`);
    f.finish({ exitCode: 0 });
    await tick();
    expect(run.error).toBeUndefined();
    expect(run.done).toBe(true);
    // Positive control: the scan finds the value where it is meant to be.
    expect(f.written.join('')).toContain(lease);
    expect(f.calls).toHaveLength(1);
    expect(plain(f.calls)).not.toContain(lease);
    const initial = f.calls[0]![2].stdinInitial as string;
    expect(initial.split('\n').filter((l) => l !== '')).toHaveLength(1);
    expect(initial).not.toContain(lease);
    expect(JSON.parse(initial)).toMatchObject({
      observation: identity.observation,
      liveInstallId: LIVE,
      ...stores.launch,
    });
  });

  it('K2: the child env is the allowed keys with the scope home, repos, and store urls', async () => {
    const f = fakeCollect();
    void outcome(runner(f)(frame(), ctx()));
    await tick();
    const env = (f.calls[0]![2].supervision as { commandEnv: Record<string, string> }).commandEnv;
    for (const key of Object.keys(env)) expect(CHILD_ENV_KEYS as readonly string[]).toContain(key);
    expect(env.HOME).toBe(home);
    expect(env.REPO_STORAGE_ROOT).toBe(scopeLayout(home).repos);
    expect(env.DATABASE_URL).toBe(stores.databaseUrl);
    expect(env.REDIS_URL).toBe(stores.redisUrl);
    expect(env.HAIVE_INSTALL_ID).toBe(identity.installId);
  });

  it('K3: at the run deadline it rejects, ends stdin and aborts the collect', async () => {
    const f = fakeCollect();
    const run = outcome(runner(f)(frame(), ctx()));
    await tick();
    f.chunk(readyLine);
    await tick(RUN - 1);
    expect(run.done).toBe(false);
    await tick(1);
    expect(f.stdin.end).toHaveBeenCalled();
    await tick(KILL_GRACE);
    expect(run.done).toBe(true);
    expect(run.error).toMatchObject({ code: 'child_run_timeout' });
    expect(f.state.aborted).toBe(true);
    expect(f.state.stdinEnded).toBe(true);
  });

  it('K3: an aborted ctx.signal rejects at once and stops the child', async () => {
    const f = fakeCollect();
    const controller = new AbortController();
    const run = outcome(runner(f)(frame(), ctx({ signal: controller.signal })));
    await tick();
    f.chunk(readyLine);
    await tick(10);
    expect(run.done).toBe(false);
    controller.abort();
    await tick();
    expect(run.done).toBe(true);
    expect(run.error).toMatchObject({ code: 'child_run_aborted' });
    expect(f.stdin.end).toHaveBeenCalled();
    expect(f.state.aborted).toBe(true);
  });

  it('K4: a refused child rejects with its own code, stops, and leaks no lease', async () => {
    const f = fakeCollect();
    const run = outcome(runner(f)(frame(), ctx()));
    await tick();
    f.chunk(`${JSON.stringify({ kind: CHILD_REFUSED_KIND, code: 'refused_x' })}\n`);
    await tick(KILL_GRACE);
    expect(run.error).toMatchObject({ code: 'child_refused' });
    expect(run.error!.message).not.toContain(lease);
    expect(f.stdin.end).toHaveBeenCalled();
    expect(f.state.aborted).toBe(true);
    expect(f.written).toEqual([]);
  });

  it('K4: an early exit rejects child_exited and stops', async () => {
    const f = fakeCollect();
    const run = outcome(runner(f)(frame(), ctx()));
    await tick();
    f.finish({ exitCode: 3 });
    await tick(KILL_GRACE);
    expect(run.error).toMatchObject({ code: 'child_exited' });
    expect(run.error!.message).not.toContain(lease);
    expect(f.stdin.end).toHaveBeenCalled();
  });

  it('K4: a run that dies after ready rejects child_run_exited and stops', async () => {
    const f = fakeCollect();
    const run = outcome(runner(f)(frame(), ctx()));
    await tick();
    f.chunk(readyLine);
    await tick();
    f.finish({ exitCode: 9 });
    await tick(KILL_GRACE);
    expect(run.error).toMatchObject({ code: 'child_run_exited' });
    expect(f.stdin.end).toHaveBeenCalled();
  });

  it('K5: returns exactly the result frame, and refuses without stores', async () => {
    const f = fakeCollect();
    const sent = result();
    const run = outcome(runner(f)(frame(), ctx()));
    await tick();
    f.chunk(readyLine);
    await tick();
    f.chunk(`${JSON.stringify(sent)}\n`);
    f.finish({ exitCode: 0 });
    await tick();
    expect(run.value).toEqual(sent);
    expect(f.stdin.end).toHaveBeenCalled();

    const g = fakeCollect();
    await expect(runner(g)(frame(), ctx({ stores: undefined }))).rejects.toThrow(
      'child_stores_missing',
    );
    expect(g.calls).toHaveLength(0);
  });

  it.each([1_000, 660_000])(
    'K6: the process bound is the ready budget plus a %i ms run window',
    async (ms) => {
      const f = fakeCollect();
      const controller = new AbortController();
      const run = createChildRunner({
        liveInstallId: LIVE,
        expectedRuntime,
        collect: f.collect,
        resolveEntry: entry,
        killGraceMs: KILL_GRACE,
      })(
        frame(),
        ctx({ deadlineMs: ms, readyMs: 60_000, cleanupMs: 30_000, signal: controller.signal }),
      );
      const settled = outcome(run);
      await tick();
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]![2].timeoutMs).toBe(60_000 + ms);
      f.chunk(readyLine);
      await tick();
      controller.abort();
      await tick(KILL_GRACE);
      expect(settled.error).toMatchObject({ code: 'child_run_aborted' });
    },
  );

  it('K7: a child ready late still gets its full run window', async () => {
    const f = fakeCollect();
    const run = outcome(runner(f)(frame(), ctx()));
    await tick(READY - 10);
    f.chunk(readyLine);
    await tick(RUN - 1);
    expect(run.done).toBe(false);
    await tick(1);
    await tick(KILL_GRACE);
    expect(run.error).toMatchObject({ code: 'child_run_timeout' });
  });

  it('K8: a child that never becomes ready ends at the ready budget', async () => {
    const f = fakeCollect();
    const onRunFrameSent = vi.fn();
    const run = outcome(runner(f)(frame(), ctx({ onRunFrameSent })));
    await tick(READY - 1);
    expect(run.done).toBe(false);
    await tick(1);
    await tick(KILL_GRACE);
    expect(run.error).toMatchObject({ code: 'child_ready_timeout' });
    expect(f.state.aborted).toBe(true);
    expect(onRunFrameSent).not.toHaveBeenCalled();
  });
});

it('requires the admitted child runtime before constructing a runner', () => {
  expect(() => createChildRunner({ liveInstallId: LIVE } as never)).toThrow(
    'cohort_measurement_unavailable',
  );
});
