import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChildRunError,
  MAX_CHILD_OUTPUT_BYTES,
  launchObservationChild,
  prepareChildEnv,
  type LaunchInput,
} from '../src/benchmark/isolated-runtime.js';
import {
  CHILD_READY_KIND,
  CHILD_RESULT_KIND,
  CHILD_RUN_KIND,
  encodeRunFrame,
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { type EndpointPolicy } from '../src/benchmark/resource-guards.js';

const hex = (n = 6): string => randomBytes(n).toString('hex');
const LIVE = `live_${hex(3)}`;
const BENCH = `bench_${hex(6)}`;
const policy: EndpointPolicy = {
  forbidden: [
    { host: 'postgres', port: 5432 },
    { host: 'redis', port: 6379 },
  ],
  resolve: async () => [],
};
const endpoints = { database: policy, redis: policy };
const baseInput = (home: string) => ({
  installId: BENCH,
  liveInstallId: LIVE,
  home,
  databaseUrl: `postgres://u${hex(3)}:${hex()}@db-${hex(3)}:5433/bench_${hex(3)}`,
  redisUrl: `redis://:${hex()}@rd-${hex(3)}:6380`,
});
const preparedEnv = await prepareChildEnv({ ...baseInput('/home/private-x'), endpoints });

const runFrame = (): RunFrame => ({
  kind: CHILD_RUN_KIND,
  spec: { n: 3 },
  image: `sha256:${hex(32)}`,
  names: { cli: 'cli-one', helpers: ['helper-a'] },
  leaseEnv: Object.assign(Object.create(null), { CLAUDE_CODE_OAUTH_TOKEN: hex(16) }),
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
const resultFrame = (id = hex(32)): ResultFrame => ({
  kind: CHILD_RESULT_KIND,
  status: 'executed',
  outcome: {
    exitCode: 0,
    termination: 'exit',
    rawComplete: true,
    files: {
      outcome: { bytes: 10, sha256: hex(32) },
      raw: { bytes: 0, sha256: hex(32) },
    },
  },
  created: [{ name: 'c1', id }],
  cleaned: [],
});
const readyLine = JSON.stringify({
  kind: CHILD_READY_KIND,
  installId: BENCH,
  pid: 4242,
  node: { version: 'v26.0.0', platform: 'linux', arch: 'x64' },
});
const pino = (n: number) => `${JSON.stringify({ level: 30, msg: `log ${n}` })}\n`;

type CollectArgs = Parameters<NonNullable<LaunchInput['collect']>>;
type Finish = { exitCode: number | null; timedOut?: boolean; error?: string };

function fakeCollect(provideStdin = true) {
  const calls: CollectArgs[] = [];
  const order: string[] = [];
  let finish!: (r: Finish) => void;
  const stdin = {
    end: vi.fn(() => order.push('stdin-end')),
    write: vi.fn((..._a: unknown[]) => true),
  };
  const collect = ((...args: CollectArgs) => {
    calls.push(args);
    if (provideStdin) args[2].onStdinWritable?.(stdin as unknown as NodeJS.WritableStream);
    args[2].signal?.addEventListener('abort', () => order.push('abort'));
    return new Promise((resolve) => {
      finish = (r) =>
        resolve({
          exitCode: r.exitCode,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: r.timedOut ?? false,
          ...(r.error ? { error: r.error } : {}),
        });
    });
  }) as unknown as NonNullable<LaunchInput['collect']>;
  return {
    collect,
    calls,
    order,
    stdin,
    chunk: (s: string) => calls[0]![2].onStdoutChunk?.(s),
    lifecycle: (e: { type: string }) =>
      (calls[0]![2].onLifecycle as ((e: unknown) => void) | undefined)?.(e),
    finish: (r: Finish) => finish(r),
  };
}

const clockState = { v: 0 };
const launchInput = (over: Partial<LaunchInput> = {}): LaunchInput => {
  const now = () => clockState.v;
  return {
    installId: BENCH,
    liveInstallId: LIVE,
    entry: '/abs/child.ts',
    env: preparedEnv,
    endpoints,
    launchConfig: { a: 1 },
    deadlines: { ready: { atMs: 5000, now }, run: { atMs: 60_000, now } },
    killGraceMs: 200,
    ...over,
  };
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const track = <T>(p: Promise<T>) => {
  const s: { done: boolean; value?: T; error?: unknown } = { done: false };
  p.then(
    (v) => {
      s.done = true;
      s.value = v;
    },
    (e) => {
      s.done = true;
      s.error = e;
    },
  );
  return s;
};

async function readied(over: Partial<LaunchInput> = {}, provideStdin = true) {
  const f = fakeCollect(provideStdin);
  const child = launchObservationChild(launchInput({ collect: f.collect, ...over }));
  f.chunk(`${readyLine}\n`);
  await child.ready;
  return { f, child };
}

describe('send (fake collect)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clockState.v = 0;
  });
  afterEach(() => vi.useRealTimers());

  it('rejects child_run_state before ready, writing nothing', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_state' });
    expect(f.stdin.write).not.toHaveBeenCalled();
  });

  it('rejects child_run_state after a refused ready', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    f.chunk(`${JSON.stringify({ kind: 'haive.benchmark.child.refused', code: 'x' })}\n`);
    await expect(child.ready).rejects.toMatchObject({ code: 'child_refused' });
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_state' });
    expect(f.stdin.write).not.toHaveBeenCalled();
  });

  it('writes exactly one encoded line and never ends stdin; a second send is refused', async () => {
    const { f, child } = await readied();
    const frame = runFrame();
    const sent = track(child.send(frame));
    await flush();
    expect(f.stdin.write).toHaveBeenCalledTimes(1);
    expect(f.stdin.write.mock.calls[0]![0]).toBe(`${encodeRunFrame(frame)}\n`);
    expect(f.stdin.end).not.toHaveBeenCalled();
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_state' });
    expect(f.stdin.write).toHaveBeenCalledTimes(1);
    expect(sent.done).toBe(false);
    f.chunk(`${JSON.stringify(resultFrame())}\n`);
    f.finish({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.done).toBe(true);
  });

  it('rejects an invalid frame without writing or echoing its content', async () => {
    const { f, child } = await readied();
    const marker = hex(16);
    const bad = runFrame();
    bad.leaseEnv = Object.assign(Object.create(null), { lowercase: marker });
    const err = await child.send(bad).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ChildRunError);
    expect((err as ChildRunError).code).toBe('child_run_invalid');
    expect(f.stdin.write).not.toHaveBeenCalled();
    const e = err as Error;
    expect(
      JSON.stringify([
        e.message,
        e.stack,
        Object.getOwnPropertyNames(e).map((k) => String((e as never)[k])),
      ]),
    ).not.toContain(marker);
    expect(Object.keys(e)).not.toContain('cause');
  });

  it('resolves a result frame split across chunks between log lines, after exit', async () => {
    const { f, child } = await readied();
    const frame = resultFrame();
    const text = JSON.stringify(frame);
    const sent = track(child.send(runFrame()));
    f.chunk(pino(1) + text.slice(0, 40));
    f.chunk(`${text.slice(40)}\n${pino(2)}`);
    await flush();
    expect(sent.done).toBe(false);
    f.finish({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.done).toBe(true);
    expect(sent.value).toMatchObject({
      frame,
      exit: { exitCode: 0, timedOut: false, outputLimited: false },
    });
  });

  it('stops a child that stays alive after its frame, then resolves', async () => {
    const { f, child } = await readied();
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify(resultFrame())}\n`);
    await vi.advanceTimersByTimeAsync(199);
    expect(f.order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.order).toEqual(['stdin-end']);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.order).toEqual(['stdin-end', 'abort']);
    expect(sent.done).toBe(false);
    f.finish({ exitCode: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.value).toMatchObject({ exit: { exitCode: null } });
  });

  it('rejects child_result_invalid and stops on an invalid result frame', async () => {
    const { f, child } = await readied();
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify({ ...resultFrame(), status: 'bogus' })}\n`);
    await flush();
    expect(sent.error).toMatchObject({ code: 'child_result_invalid' });
    expect(f.stdin.end).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.order).toEqual(['stdin-end', 'abort']);
  });

  it('only the first result frame counts', async () => {
    const { f, child } = await readied();
    const first = resultFrame();
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify(first)}\n${JSON.stringify({ ...resultFrame(), status: 'bogus' })}\n`);
    f.finish({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.value).toMatchObject({ frame: first });
  });

  it('a result frame with no send pending is ignored', async () => {
    const { f, child } = await readied();
    f.chunk(`${JSON.stringify(resultFrame())}\n`);
    const sent = track(child.send(runFrame()));
    await flush();
    expect(sent.done).toBe(false);
    f.finish({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.error).toMatchObject({ code: 'child_run_exited' });
  });

  it('classifies an exit before any frame', async () => {
    for (const [exit, ev, code] of [
      [{ exitCode: 1 }, undefined, 'child_run_exited'],
      [{ exitCode: null, timedOut: true }, undefined, 'child_run_timeout'],
      [{ exitCode: null }, 'overflow', 'child_output_limit'],
    ] as const) {
      const { f, child } = await readied();
      const sent = track(child.send(runFrame()));
      if (ev) f.lifecycle({ type: ev });
      f.finish(exit);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.error).toMatchObject({ code });
    }
  });

  it('rejects child_run_aborted when the caller signal aborts, and stops', async () => {
    const ctl = new AbortController();
    const { f, child } = await readied({ signal: ctl.signal });
    const sent = track(child.send(runFrame()));
    await flush();
    ctl.abort();
    await flush();
    expect(sent.error).toMatchObject({ code: 'child_run_aborted' });
    expect(f.stdin.end).toHaveBeenCalled();
  });

  it('carries exit flags that appear after the frame', async () => {
    const { f, child } = await readied();
    const frame = resultFrame();
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify(frame)}\n`);
    f.lifecycle({ type: 'overflow' });
    f.finish({ exitCode: null, timedOut: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.value).toMatchObject({
      frame,
      exit: { exitCode: null, timedOut: true, outputLimited: true },
    });
  });

  it('a synchronous stdin throw rejects child_run_exited', async () => {
    const { f, child } = await readied();
    f.stdin.write.mockImplementation(() => {
      throw new Error('EPIPE');
    });
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_exited' });
  });

  it('a caller abort after a valid frame still resolves with that frame', async () => {
    const ctl = new AbortController();
    const { f, child } = await readied({ signal: ctl.signal });
    const frame = resultFrame();
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify(frame)}\n`);
    ctl.abort();
    f.finish({ exitCode: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.value).toMatchObject({ frame });
    expect(sent.error).toBeUndefined();
  });

  it('a signal aborted before send rejects child_run_aborted, writes nothing and stops', async () => {
    const ctl = new AbortController();
    const { f, child } = await readied({ signal: ctl.signal });
    ctl.abort();
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_aborted' });
    expect(f.stdin.write).not.toHaveBeenCalled();
    expect(f.stdin.end).toHaveBeenCalled();
  });

  it('send after the child exited rejects child_run_state and writes nothing', async () => {
    const { f, child } = await readied();
    f.finish({ exitCode: 0 });
    await flush();
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_state' });
    expect(f.stdin.write).not.toHaveBeenCalled();
  });

  it('send without a writable stdin rejects child_run_state and writes nothing', async () => {
    const { f, child } = await readied({}, false);
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_state' });
    expect(f.stdin.write).not.toHaveBeenCalled();
  });

  describe('no timer outlives a settled send', () => {
    const settled = async (f: ReturnType<typeof fakeCollect>) => {
      f.finish({ exitCode: null });
      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.getTimerCount()).toBe(0);
    };

    it('resolved after a frame and the exit', async () => {
      const { f, child } = await readied();
      const sent = track(child.send(runFrame()));
      f.chunk(`${JSON.stringify(resultFrame())}\n`);
      f.finish({ exitCode: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.value).toBeDefined();
      await settled(f);
    });

    it('rejected child_run_timeout', async () => {
      const { f, child } = await readied();
      const sent = track(child.send(runFrame()));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent.error).toMatchObject({ code: 'child_run_timeout' });
      await settled(f);
    });

    it('rejected child_run_aborted', async () => {
      const ctl = new AbortController();
      const { f, child } = await readied({ signal: ctl.signal });
      const sent = track(child.send(runFrame()));
      await flush();
      ctl.abort();
      await flush();
      expect(sent.error).toMatchObject({ code: 'child_run_aborted' });
      await settled(f);
    });

    it('rejected child_result_invalid', async () => {
      const { f, child } = await readied();
      const sent = track(child.send(runFrame()));
      f.chunk(`${JSON.stringify({ ...resultFrame(), status: 'bogus' })}\n`);
      await flush();
      expect(sent.error).toMatchObject({ code: 'child_result_invalid' });
      await settled(f);
    });
  });

  it('a late valid frame after a rejected send starts no timer and stops nothing more', async () => {
    const ctl = new AbortController();
    const { f, child } = await readied({ signal: ctl.signal });
    const sent = track(child.send(runFrame()));
    await flush();
    ctl.abort();
    await flush();
    expect(sent.error).toMatchObject({ code: 'child_run_aborted' });
    const before = [...f.order];
    const timers = vi.getTimerCount();
    f.chunk(`${JSON.stringify(resultFrame())}\n`);
    expect(vi.getTimerCount()).toBe(timers);
    f.finish({ exitCode: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.order).toEqual(before);
  });

  it('a frame, then overflow, then the deadline resolves with outputLimited', async () => {
    const { f, child } = await readied();
    const frame = resultFrame();
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify(frame)}\n`);
    f.lifecycle({ type: 'overflow' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.value).toMatchObject({ frame, exit: { timedOut: true, outputLimited: true } });
  });
});

describe('send never holds the run (fake collect)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clockState.v = 0;
  });
  afterEach(() => vi.useRealTimers());

  it('a peer that never answers fails at the run deadline and is aborted', async () => {
    const { f, child } = await readied();
    expect(vi.getTimerCount()).toBe(0);
    const sent = track(child.send(runFrame()));
    await flush();
    expect(sent.done).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sent.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.error).toMatchObject({ code: 'child_run_timeout' });
    await vi.advanceTimersByTimeAsync(200);
    expect(f.order).toEqual(['stdin-end', 'abort']);
  });

  it('a write callback that never fires does not hold the send', async () => {
    const { f, child } = await readied();
    f.stdin.write.mockImplementation(() => true);
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify(resultFrame())}\n`);
    f.finish({ exitCode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.done).toBe(true);
    expect(sent.value).toBeDefined();
  });

  it('a peer that answers and never exits still settles by the deadline', async () => {
    const { f, child } = await readied();
    const frame = resultFrame();
    const sent = track(child.send(runFrame()));
    f.chunk(`${JSON.stringify(frame)}\n`);
    await vi.advanceTimersByTimeAsync(400);
    expect(f.order).toEqual(['stdin-end', 'abort']);
    expect(sent.done).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.done).toBe(true);
    expect(sent.value).toMatchObject({ frame, exit: { timedOut: true } });
  });
});

describe('child output cap', () => {
  it('pins the default and passes the injected cap to collect', () => {
    expect(MAX_CHILD_OUTPUT_BYTES).toBe(1_048_576);
    const a = fakeCollect();
    launchObservationChild(launchInput({ collect: a.collect }));
    expect(a.calls[0]![2].maxOutputBytes).toBe(1_048_576);
    const b = fakeCollect();
    launchObservationChild(launchInput({ collect: b.collect, maxOutputBytes: 4096 }));
    expect(b.calls[0]![2].maxOutputBytes).toBe(4096);
  });

  it.each([0, -1, 1.5, NaN, Infinity])('refuses %s synchronously, spawning nothing', (bad) => {
    const f = fakeCollect();
    expect(() =>
      launchObservationChild(launchInput({ collect: f.collect, maxOutputBytes: bad })),
    ).toThrow(RangeError);
    expect(f.calls).toHaveLength(0);
  });

  it('classifies overflow only from the lifecycle event, never the error text', async () => {
    const f = fakeCollect();
    const child = launchObservationChild(launchInput({ collect: f.collect }));
    f.finish({ exitCode: null, error: 'Docker output exceeded capture limit' });
    await expect(child.result).resolves.toMatchObject({ outputLimited: false });
    const g = fakeCollect();
    const second = launchObservationChild(launchInput({ collect: g.collect }));
    g.lifecycle({ type: 'overflow' });
    g.finish({ exitCode: null });
    await expect(second.result).resolves.toMatchObject({ outputLimited: true });
  });

  it('a rejected collect still reports outputLimited from the event', async () => {
    let reject!: (e: Error) => void;
    let opts!: CollectArgs[2];
    const collect = ((...a: CollectArgs) => {
      opts = a[2];
      return new Promise((_r, rej) => (reject = rej));
    }) as unknown as NonNullable<LaunchInput['collect']>;
    const child = launchObservationChild(launchInput({ collect }));
    (opts.onLifecycle as (e: unknown) => void)({ type: 'overflow' });
    reject(new Error('boom'));
    await expect(child.result).resolves.toEqual({
      exitCode: null,
      timedOut: false,
      stderrTail: '',
      outputLimited: true,
    });
  });
});

describe('send (real children)', () => {
  let dir: string;
  let unhandled: unknown[];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'child-send-'));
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
  const prelude = `import {createHash} from 'node:crypto';import {createInterface} from 'node:readline';
const out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');
out({kind:${JSON.stringify(CHILD_READY_KIND)},installId:process.env.HAIVE_INSTALL_ID,pid:process.pid,node:{version:process.version,platform:process.platform,arch:process.arch}});
const sha=(s)=>createHash('sha256').update(s).digest('hex');
const result=(id)=>({kind:${JSON.stringify(CHILD_RESULT_KIND)},status:'executed',outcome:{exitCode:0,termination:'exit',rawComplete:true,files:{outcome:{bytes:1,sha256:sha('a')},raw:{bytes:0,sha256:sha('b')}}},created:[{name:'c1',id}],cleaned:[]});
let n=0;const onRun=(fn)=>createInterface({input:process.stdin}).on('line',(l)=>{if(++n===2)fn(l);});
`;
  const realInput = async (entry: string, over: Partial<LaunchInput> = {}) =>
    ({
      installId: BENCH,
      liveInstallId: LIVE,
      entry,
      env: await prepareChildEnv({ ...baseInput(dir), endpoints }),
      endpoints,
      launchConfig: { n: 1 },
      deadlines: {
        ready: { atMs: performance.now() + 20_000, now: () => performance.now() },
        run: { atMs: performance.now() + 30_000, now: () => performance.now() },
      },
      killGraceMs: 200,
      ...over,
    }) satisfies LaunchInput;

  it('R-a: the child receives exactly the encoded line and answers', async () => {
    const entry = probe('ra.mjs', `${prelude}onRun((l)=>{out(result(sha(l)));process.exit(0);});`);
    const child = launchObservationChild(await realInput(entry));
    await child.ready;
    const frame = runFrame();
    const outcome = await child.send(frame);
    expect(outcome.frame.created[0]!.id).toBe(
      createHash('sha256').update(encodeRunFrame(frame)).digest('hex'),
    );
    expect(outcome.exit).toMatchObject({ exitCode: 0, outputLimited: false });
    await new Promise((r) => setImmediate(r));
    expect(unhandled).toEqual([]);
  });

  it('R-b: one line over the cap is child_output_limit with outputLimited true', async () => {
    const entry = probe(
      'rb.mjs',
      `${prelude}onRun(()=>{process.stdout.write('x'.repeat(8192)+'\\n');setTimeout(()=>{},20000);});`,
    );
    const child = launchObservationChild(await realInput(entry, { maxOutputBytes: 4096 }));
    await child.ready;
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_output_limit' });
    await expect(child.result).resolves.toMatchObject({ exitCode: null, outputLimited: true });
    await new Promise((r) => setImmediate(r));
    expect(unhandled).toEqual([]);
  });

  it('R-c: a valid frame then output over the cap resolves with outputLimited', async () => {
    const entry = probe(
      'rc.mjs',
      `${prelude}onRun((l)=>{out(result(sha(l)));setTimeout(()=>{process.stdout.write('x'.repeat(8192)+'\\n');setTimeout(()=>{},20000);},30);});`,
    );
    const child = launchObservationChild(await realInput(entry, { maxOutputBytes: 4096 }));
    await child.ready;
    const outcome = await child.send(runFrame());
    expect(outcome.frame.status).toBe('executed');
    expect(outcome.exit.outputLimited).toBe(true);
    expect(unhandled).toEqual([]);
  });

  it('R-d: a child that exits after reading the line without a frame is child_run_exited', async () => {
    const entry = probe('rd.mjs', `${prelude}onRun(()=>{process.exit(0);});`);
    const child = launchObservationChild(await realInput(entry));
    await child.ready;
    await expect(child.send(runFrame())).rejects.toMatchObject({ code: 'child_run_exited' });
    expect(unhandled).toEqual([]);
  });
});
