import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHILD_ENV_KEYS,
  ChildLaunchError,
  buildChildEnv,
  launchObservationChild,
  planObservationDeadlines,
  prepareChildEnv,
  type LaunchInput,
} from '../src/benchmark/isolated-runtime.js';
import { CHILD_READY_KIND, CHILD_REFUSED_KIND } from '../src/benchmark/child-protocol.js';
import { ResourceRefusal, type EndpointPolicy } from '../src/benchmark/resource-guards.js';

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
const policy: EndpointPolicy = {
  forbidden: [
    { host: 'postgres', port: 5432 },
    { host: 'redis', port: 6379 },
  ],
  resolve: async () => [],
};

describe('buildChildEnv', () => {
  it('holds exactly the explicit keys, with defaults', () => {
    const input = baseInput();
    const env = buildChildEnv(input);
    expect(env).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      HOME,
      HAIVE_INSTALL_ID: BENCH,
      DATABASE_URL: input.databaseUrl,
      REDIS_URL: input.redisUrl,
    });
    expect(Object.keys(env).every((k) => (CHILD_ENV_KEYS as readonly string[]).includes(k))).toBe(
      true,
    );
  });

  it('takes path, lang, docker config and allowed settings', () => {
    const env = buildChildEnv({
      ...baseInput(),
      path: '/usr/bin',
      lang: 'C',
      dockerConfig: `${HOME}/.docker`,
      settings: { LOG_LEVEL: 'warn' },
    });
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      LANG: 'C',
      DOCKER_CONFIG: `${HOME}/.docker`,
      LOG_LEVEL: 'warn',
    });
  });

  it('adds REPO_STORAGE_ROOT after DOCKER_CONFIG only when it is the scope repos dir', () => {
    const env = buildChildEnv({
      ...baseInput(),
      home: '/s/scope-x/home',
      dockerConfig: '/s/scope-x/home/.docker',
      repoStorageRoot: '/s/scope-x/repos',
    });
    expect(env.REPO_STORAGE_ROOT).toBe('/s/scope-x/repos');
    const keys = Object.keys(env);
    expect(keys.indexOf('REPO_STORAGE_ROOT')).toBe(keys.indexOf('DOCKER_CONFIG') + 1);
    expect('REPO_STORAGE_ROOT' in buildChildEnv(baseInput())).toBe(false);
  });

  it.each(['relative/repos', '/', '/s/scope-x/repos/', '/s/other/repos', `${HOME}/repos`])(
    'refuses repoStorageRoot %s as env_poison',
    (root) => {
      expect(() => buildChildEnv({ ...baseInput(), repoStorageRoot: root })).toThrow(
        expect.objectContaining({ code: 'env_poison' }),
      );
    },
  );

  it('refuses REPO_STORAGE_ROOT as a setting', () => {
    expect(() => buildChildEnv({ ...baseInput(), settings: { REPO_STORAGE_ROOT: '/x' } })).toThrow(
      expect.objectContaining({ code: 'env_poison' }),
    );
  });

  it.each([
    ['unknown setting', { settings: { NODE_OPTIONS: '--require x' } }],
    ['lower-case setting', { settings: { log_level: 'warn' } }],
    ['relative home', { home: 'relative/home' }],
    ['root home', { home: '/' }],
    ['docker config outside home', { dockerConfig: '/etc/docker' }],
    ['docker config sibling of home', { dockerConfig: `${HOME}-other/.docker` }],
    ['docker config escaping by dots', { dockerConfig: `${HOME}/../x` }],
  ])('refuses %s as env_poison', (_name, patch) => {
    expect(() => buildChildEnv({ ...baseInput(), ...patch })).toThrow(
      expect.objectContaining({ code: 'env_poison' }),
    );
  });

  it.each([
    ['default', 'haive', 'install_default'],
    ['live', LIVE, 'install_live'],
    ['invalid', 'Bad-Id', 'install_invalid'],
    ['missing', '', 'install_missing'],
  ])('refuses the %s install first', (_n, id, code) => {
    expect(() => buildChildEnv({ ...baseInput(), installId: id, home: 'relative' })).toThrow(
      expect.objectContaining({ code }),
    );
  });

  it('cannot leak ambient variables by omission', () => {
    const sentinels: Record<string, string> = {
      DATABASE_URL: hex(),
      REDIS_URL: hex(),
      ANTHROPIC_API_KEY: hex(),
      NODE_OPTIONS: hex(),
      PGPASSWORD: hex(),
      DOCKER_HOST: hex(),
      CONFIG_ENCRYPTION_KEY: hex(),
      HAIVE_INSTALL_ID: LIVE,
      SECRET_TOKEN: hex(),
    };
    const saved = Object.fromEntries(Object.keys(sentinels).map((k) => [k, process.env[k]]));
    Object.assign(process.env, sentinels);
    try {
      const text = JSON.stringify(buildChildEnv(baseInput()));
      for (const [name, value] of Object.entries(sentinels)) {
        if (name !== 'HAIVE_INSTALL_ID' && name !== 'DATABASE_URL' && name !== 'REDIS_URL') {
          expect(text).not.toContain(name);
        }
        expect(text).not.toContain(value);
      }
      expect(text).not.toContain(LIVE);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('prepareChildEnv', () => {
  const endpoints = { database: policy, redis: policy };

  it('returns the constructed env when both endpoints pass', async () => {
    const input = baseInput();
    await expect(prepareChildEnv({ ...input, endpoints })).resolves.toEqual(buildChildEnv(input));
  });

  it('refuses a live endpoint with its own code', async () => {
    const input = { ...baseInput(), databaseUrl: `postgres://u:${hex()}@postgres:5432/x` };
    await expect(prepareChildEnv({ ...input, endpoints })).rejects.toMatchObject({
      code: 'endpoint_forbidden',
    });
  });

  it('refuses default credentials on redis', async () => {
    const input = { ...baseInput(), redisUrl: `redis://:password@rd-${hex(3)}:6380` };
    await expect(prepareChildEnv({ ...input, endpoints })).rejects.toMatchObject({
      code: 'credentials_default',
    });
  });

  it('refuses the install before looking at any endpoint', async () => {
    const resolve = vi.fn(async () => []);
    const p = { ...policy, resolve };
    await expect(
      prepareChildEnv({
        ...baseInput(),
        installId: 'haive',
        endpoints: { database: p, redis: p },
      }),
    ).rejects.toMatchObject({ code: 'install_default' });
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('planObservationDeadlines', () => {
  const clock = (start: number) => {
    const t = { v: start };
    return { now: () => t.v, t };
  };

  it('orders the phases on one clock', () => {
    const { now } = clock(1000);
    const d = planObservationDeadlines({ totalMs: 10_000, readyMs: 2000, cleanupMs: 3000, now });
    expect(d.ready.atMs).toBe(3000);
    expect(d.run.atMs).toBe(8000);
    expect(d.total.atMs).toBe(11_000);
    expect(d.cleanup.atMs).toBe(11_000);
    expect(d.cleanup.atMs - d.run.atMs).toBe(3000);
    for (const dl of [d.total, d.ready, d.run, d.cleanup]) expect(dl.now).toBe(now);
  });

  it('keeps start < ready < run <= total for 200 valid combinations', () => {
    let valid = 0;
    for (let i = 0; i < 400 && valid < 200; i++) {
      const totalMs = 10 + ((i * 37) % 5000);
      const cleanupMs = 1 + ((i * 11) % (totalMs - 1));
      const readyMs = 1 + ((i * 53) % Math.max(1, totalMs - cleanupMs - 1));
      if (readyMs >= totalMs - cleanupMs) continue;
      const start = i * 13;
      const d = planObservationDeadlines({ totalMs, readyMs, cleanupMs, now: () => start });
      expect(d.ready.atMs).toBeGreaterThan(start);
      expect(d.run.atMs).toBeGreaterThan(d.ready.atMs);
      expect(d.run.atMs).toBeLessThanOrEqual(d.total.atMs);
      expect(d.cleanup.atMs).toBe(d.total.atMs);
      expect(d.cleanup.atMs - d.run.atMs).toBe(cleanupMs);
      valid++;
    }
    expect(valid).toBe(200);
  });

  it.each([
    ['zero total', { totalMs: 0, readyMs: 1, cleanupMs: 1 }],
    ['negative ready', { totalMs: 100, readyMs: -1, cleanupMs: 1 }],
    ['fractional cleanup', { totalMs: 100, readyMs: 1, cleanupMs: 1.5 }],
    ['unsafe total', { totalMs: 2 ** 60, readyMs: 1, cleanupMs: 1 }],
    ['NaN ready', { totalMs: 100, readyMs: NaN, cleanupMs: 1 }],
    ['ready reaching run', { totalMs: 100, readyMs: 90, cleanupMs: 10 }],
    ['cleanup as long as total', { totalMs: 100, readyMs: 1, cleanupMs: 100 }],
  ])('refuses %s', (_n, bounds) => {
    expect(() => planObservationDeadlines({ ...bounds, now: () => 0 })).toThrow(Error);
  });

  it('defaults to a monotonic clock', () => {
    const d = planObservationDeadlines({ totalMs: 100, readyMs: 10, cleanupMs: 10 });
    expect(d.total.now()).toBeGreaterThanOrEqual(0);
  });
});

/* Fake collect */

type CollectArgs = Parameters<NonNullable<LaunchInput['collect']>>;
function fakeCollect() {
  const calls: CollectArgs[] = [];
  const order: string[] = [];
  let finish!: (r: { exitCode: number | null; stderr?: string; timedOut?: boolean }) => void;
  const stdin = { end: vi.fn(() => order.push('stdin-end')) };
  const collect = ((...args: CollectArgs) => {
    calls.push(args);
    args[2].onStdinWritable?.(stdin as unknown as NodeJS.WritableStream);
    args[2].signal?.addEventListener('abort', () => order.push('abort'));
    return new Promise((resolve) => {
      finish = (r) =>
        resolve({
          exitCode: r.exitCode,
          stdout: '',
          stderr: r.stderr ?? '',
          durationMs: 1,
          timedOut: r.timedOut ?? false,
        });
    });
  }) as unknown as NonNullable<LaunchInput['collect']>;
  return {
    collect,
    calls,
    order,
    stdin,
    chunk: (s: string) => calls[0]![2].onStdoutChunk?.(s),
    finish: (r: Parameters<typeof finish>[0]) => finish(r),
  };
}

const readyFrame = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: CHILD_READY_KIND,
    installId: BENCH,
    pid: 4242,
    node: { version: 'v26.0.0', platform: 'linux', arch: 'x64' },
    ...extra,
  });

const launchEndpoints = { database: policy, redis: policy };
const preparedEnv = await prepareChildEnv({ ...baseInput(), endpoints: launchEndpoints });

const clockState = { v: 0 };
const launchInput = (over: Partial<LaunchInput> = {}): LaunchInput => {
  const now = () => clockState.v;
  return {
    installId: BENCH,
    liveInstallId: LIVE,
    entry: '/abs/child.ts',
    env: preparedEnv,
    endpoints: launchEndpoints,
    launchConfig: { a: 1, b: 'x' },
    deadlines: { ready: { atMs: 5000, now }, run: { atMs: 60_000, now } },
    killGraceMs: 200,
    ...over,
  };
};

describe('launchObservationChild (fake collect)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clockState.v = 0;
  });
  afterEach(() => vi.useRealTimers());

  it('spawns node with the exact argv, supervision, one-line stdin and run deadline', () => {
    const f = fakeCollect();
    const input = launchInput({ loader: 'tsx', collect: f.collect });
    launchObservationChild(input);
    const [cmd, args, opts] = f.calls[0]!;
    expect(cmd).toBe(process.execPath);
    expect(args).toEqual(['--import', 'tsx', '/abs/child.ts']);
    expect(opts.supervision).toEqual({
      installId: BENCH,
      commandEnv: input.env,
      killGraceMs: 200,
    });
    expect(opts.interactive).toBe(true);
    expect(opts.stdinInitial).toBe(`${JSON.stringify({ a: 1, b: 'x' })}\n`);
    expect(opts.stdinInitial!.indexOf('\n')).toBe(opts.stdinInitial!.length - 1);
    expect(opts.deadline).toBe(input.deadlines.run);
    expect(opts.timeoutMs).toBe(60_000);
    expect(opts.maxOutputBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(opts.env).toBeUndefined();
  });

  it('passes only the entry without a loader', () => {
    const f = fakeCollect();
    launchObservationChild(launchInput({ collect: f.collect }));
    expect(f.calls[0]![1]).toEqual(['/abs/child.ts']);
  });

  it('finds a ready frame split across chunks between pino lines', async () => {
    const f = fakeCollect();
    const { ready } = launchObservationChild(launchInput({ collect: f.collect }));
    const frame = readyFrame({ extra: 7 });
    f.chunk('{"level":30,"msg":"boot"}\nnot json\n{"kind":"other"}\n' + frame.slice(0, 20));
    f.chunk(frame.slice(20) + '\n{"level":30,"msg":"after"}\n');
    await expect(ready).resolves.toMatchObject({ kind: CHILD_READY_KIND, pid: 4242, extra: 7 });
  });

  it('rejects a ready frame for another install and stops', async () => {
    const f = fakeCollect();
    const { ready } = launchObservationChild(launchInput({ collect: f.collect }));
    f.chunk(readyFrame({ installId: `bench_${hex(6)}` }) + '\n');
    await expect(ready).rejects.toMatchObject({ code: 'child_ready_mismatch' });
    expect(f.stdin.end).toHaveBeenCalled();
  });

  it('rejects a ready frame with a malformed node block', async () => {
    const f = fakeCollect();
    const { ready } = launchObservationChild(launchInput({ collect: f.collect }));
    f.chunk(readyFrame({ node: { version: 1 } }) + '\n');
    await expect(ready).rejects.toBeInstanceOf(ChildLaunchError);
  });

  it('copies the refused frame code into detail', async () => {
    const f = fakeCollect();
    const { ready } = launchObservationChild(launchInput({ collect: f.collect }));
    f.chunk(JSON.stringify({ kind: CHILD_REFUSED_KIND, code: 'env_poison', message: 'zz' }) + '\n');
    await expect(ready).rejects.toMatchObject({ code: 'child_refused', detail: 'env_poison' });
  });

  it('times out waiting for ready and stops the child', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    const rejected = expect(child.ready).rejects.toMatchObject({ code: 'child_ready_timeout' });
    clockState.v = 5000;
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(f.stdin.end).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.order).toEqual(['stdin-end', 'abort']);
    f.finish({ exitCode: null });
    await expect(child.result).resolves.toMatchObject({ exitCode: null });
  });

  it('does not fire the ready timer once ready arrived', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    f.chunk(readyFrame() + '\n');
    await child.ready;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.stdin.end).not.toHaveBeenCalled();
  });

  it('rejects child_exited when the child dies before ready, and result never rejects', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    const rejected = expect(child.ready).rejects.toMatchObject({ code: 'child_exited' });
    f.finish({ exitCode: null, stderr: 'x'.repeat(10_000) + 'tail' });
    await rejected;
    const r = await child.result;
    expect(r.exitCode).toBeNull();
    expect(r.stderrTail.length).toBe(4096);
    expect(r.stderrTail.endsWith('tail')).toBe(true);
  });

  it('turns a failing collect into a result, not a throw', async () => {
    const collect = (() => {
      throw new Error('boom');
    }) as unknown as NonNullable<LaunchInput['collect']>;
    const child = launchObservationChild(launchInput({ collect }));
    await expect(child.ready).rejects.toMatchObject({ code: 'child_exited' });
    await expect(child.result).resolves.toEqual({
      exitCode: null,
      timedOut: false,
      stderrTail: '',
      outputLimited: false,
    });
  });

  it('stop ends stdin first and aborts only after the grace; it is idempotent', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    f.chunk(readyFrame() + '\n');
    await child.ready;
    const a = child.stop();
    const b = child.stop();
    expect(a).toBe(b);
    expect(f.order).toEqual(['stdin-end']);
    await vi.advanceTimersByTimeAsync(199);
    expect(f.order).toEqual(['stdin-end']);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.order).toEqual(['stdin-end', 'abort']);
    f.finish({ exitCode: null });
    await expect(a).resolves.toMatchObject({ exitCode: null });
    expect(f.stdin.end).toHaveBeenCalledTimes(1);
  });

  it('stop does not abort when the child exits within the grace', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    f.chunk(readyFrame() + '\n');
    await child.ready;
    const stopped = child.stop();
    f.finish({ exitCode: 0 });
    await expect(stopped).resolves.toMatchObject({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.order).toEqual(['stdin-end']);
  });

  it('forwards the caller signal into the combined signal', () => {
    const f = fakeCollect();
    const caller = new AbortController();
    launchObservationChild(launchInput({ collect: f.collect, signal: caller.signal }));
    const combined = f.calls[0]![2].signal!;
    expect(combined.aborted).toBe(false);
    caller.abort();
    expect(combined.aborted).toBe(true);
  });

  it.each([
    ['relative entry', { entry: 'child.ts' }, 'env_poison'],
    ['default install', { installId: 'haive' }, 'install_default'],
    ['live install', { installId: LIVE }, 'install_live'],
    [
      'foreign env key',
      {
        env: {
          ...buildChildEnv(baseInput()),
          NODE_OPTIONS: '--require x',
        } as unknown as LaunchInput['env'],
      },
      'env_poison',
    ],
    [
      'env naming another install',
      {
        env: {
          ...buildChildEnv(baseInput()),
          HAIVE_INSTALL_ID: `bench_${hex(6)}`,
        } as unknown as LaunchInput['env'],
      },
      'identity_invalid',
    ],
  ])('refuses %s without spawning', (_n, patch, code) => {
    const f = fakeCollect();
    expect(() => launchObservationChild(launchInput({ ...patch, collect: f.collect }))).toThrow(
      expect.objectContaining({ code }),
    );
    expect(f.calls).toHaveLength(0);
  });

  it('allows harness settings in the child env', async () => {
    const f = fakeCollect();
    const env = await prepareChildEnv({
      ...baseInput(),
      settings: { LOG_LEVEL: 'info' },
      endpoints: launchEndpoints,
    });
    launchObservationChild(launchInput({ env, collect: f.collect }));
    expect(f.calls).toHaveLength(1);
  });

  it('keeps ResourceRefusal as the refusal class', () => {
    expect(() => launchObservationChild(launchInput({ entry: 'x' }))).toThrow(ResourceRefusal);
  });
});

/* Real children: node builtins only, no real waiting beyond process exit. */

describe('launchObservationChild (real children)', () => {
  let dir: string;
  let dirEnv: Awaited<ReturnType<typeof prepareChildEnv>>;
  let unhandled: unknown[];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'iso-runtime-'));
    dirEnv = await prepareChildEnv({ ...baseInput(), home: dir, endpoints: launchEndpoints });
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    rmSync(dir, { recursive: true, force: true });
  });

  const probe = (name: string, body: string): string => {
    const file = join(dir, name);
    writeFileSync(file, body, { mode: 0o600 });
    return file;
  };
  const realInput = (entry: string, env = dirEnv) =>
    ({
      installId: BENCH,
      liveInstallId: LIVE,
      entry,
      env,
      endpoints: launchEndpoints,
      launchConfig: { n: 1 },
      deadlines: {
        ready: { atMs: performance.now() + 20_000, now: () => performance.now() },
        run: { atMs: performance.now() + 30_000, now: () => performance.now() },
      },
      killGraceMs: 200,
    }) satisfies LaunchInput;

  it('R1: the child sees exactly the constructed env and no execArgv', async () => {
    const sentinels: Record<string, string> = {
      DATABASE_URL: hex(),
      REDIS_URL: hex(),
      ANTHROPIC_API_KEY: hex(),
      PGPASSWORD: hex(),
      DOCKER_HOST: hex(),
      CONFIG_ENCRYPTION_KEY: hex(),
      HAIVE_INSTALL_ID: LIVE,
      SECRET_TOKEN: hex(),
    };
    const saved = Object.fromEntries(Object.keys(sentinels).map((k) => [k, process.env[k]]));
    Object.assign(process.env, sentinels);
    try {
      const entry = probe(
        'r1.mjs',
        `process.stdout.write(JSON.stringify({kind:${JSON.stringify(CHILD_READY_KIND)},installId:process.env.HAIVE_INSTALL_ID,pid:process.pid,node:{version:process.version,platform:process.platform,arch:process.arch},envKeys:Object.keys(process.env).sort(),execArgv:process.execArgv,home:process.env.HOME,envText:JSON.stringify(process.env)})+'\\n');`,
      );
      const input = realInput(entry);
      const child = launchObservationChild(input);
      const frame = (await child.ready) as unknown as {
        envKeys: string[];
        execArgv: string[];
        home: string;
        installId: string;
        envText: string;
      };
      await child.result;
      expect(frame.envKeys).toEqual(Object.keys(input.env).sort());
      expect(frame.execArgv).toEqual([]);
      expect(frame.installId).toBe(BENCH);
      expect(frame.home).toBe(dir);
      for (const [name, value] of Object.entries(sentinels)) {
        if (name !== 'HAIVE_INSTALL_ID') {
          if (!['DATABASE_URL', 'REDIS_URL'].includes(name)) {
            expect(frame.envKeys).not.toContain(name);
          }
          expect(frame.envText).not.toContain(value);
        }
      }
      expect(frame.envText).not.toContain(LIVE);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('R2: a child that kills itself at once leaves the parent running', async () => {
    const entry = probe('r2.mjs', `process.kill(process.pid, 'SIGKILL');`);
    const child = launchObservationChild(realInput(entry));
    await expect(child.ready).rejects.toMatchObject({ code: 'child_exited' });
    await expect(child.result).resolves.toMatchObject({ exitCode: null });
    await new Promise((r) => setImmediate(r));
    expect(unhandled).toEqual([]);
  });

  it('R3: a refused frame rejects with the frame code', async () => {
    const entry = probe(
      'r3.mjs',
      `process.stdout.write(JSON.stringify({kind:${JSON.stringify(CHILD_REFUSED_KIND)},code:'env_poison'})+'\\n');`,
    );
    const child = launchObservationChild(realInput(entry));
    await expect(child.ready).rejects.toMatchObject({
      code: 'child_refused',
      detail: 'env_poison',
    });
    await child.result;
    expect(unhandled).toEqual([]);
  });
});
