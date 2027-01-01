import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  runInSandbox: vi.fn(),
  database: vi.fn(() => {
    throw new Error('benchmark must not query task policy');
  }),
}));
vi.mock('../src/db.js', () => ({ getDb: stubs.database }));
const spies = vi.hoisted(() => ({
  kernelCalls: [] as any[][],
  kernelOverride: undefined as ((...args: any[]) => Promise<any>) | undefined,
  recheckOverride: undefined as ((...args: any[]) => Promise<any>) | undefined,
  helperCalls: [] as any[][],
  helperBase: undefined as { run: (opts: any) => Promise<any> } | undefined,
  spawnerCalls: [] as any[][],
}));
vi.mock('../src/queues/cli-exec/exec-core.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queues/cli-exec/exec-core.js')>();
  return {
    ...real,
    createSandboxSpawner: (...args: Parameters<typeof real.createSandboxSpawner>) => {
      spies.spawnerCalls.push(args);
      return real.createSandboxSpawner(...args);
    },
  };
});
vi.mock('../src/queues/cli-exec/invocation-kernel.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queues/cli-exec/invocation-kernel.js')>();
  return {
    ...real,
    executePreparedInvocation: (...args: Parameters<typeof real.executePreparedInvocation>) => {
      spies.kernelCalls.push(args);
      return (spies.kernelOverride ?? real.executePreparedInvocation)(...args);
    },
  };
});
vi.mock('../src/queues/cli-exec/toolchain-audit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/queues/cli-exec/toolchain-audit.js')>();
  return {
    ...real,
    recheckInvocationToolchain: (...args: Parameters<typeof real.recheckInvocationToolchain>) =>
      (spies.recheckOverride ?? real.recheckInvocationToolchain)(...args),
  };
});
vi.mock('../src/sandbox/owned-helper-runner.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sandbox/owned-helper-runner.js')>();
  return {
    ...real,
    ownedHelperRunner: (...args: Parameters<typeof real.ownedHelperRunner>) => {
      spies.helperCalls.push(args);
      return real.ownedHelperRunner(args[0], args[1], spies.helperBase as never);
    },
  };
});
vi.mock('../src/sandbox/sandbox-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.runInSandbox,
}));

import { configService, dashPrefix } from '@haive/shared';
import {
  CHILD_OUTCOME_FILE,
  CHILD_OUT_DIR,
  CHILD_RAW_FILE,
  CHILD_RESULT_KIND,
  CHILD_RUN_KIND,
  parseResultFrame,
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import {
  NamePoolExhaustedError,
  MAX_RECORDED,
  createNamePool,
  runBenchmarkInvocation,
  type ExecutorContext,
} from '../src/benchmark/observation-executor.js';
import { ResourceRefusal } from '../src/benchmark/resource-guards.js';
import { DockerPrivateEnvRefusedError } from '../src/sandbox/docker-runner.js';
import type { OwnedCleanupEvidence } from '../src/cli-executor/execution-control.js';
import type { OwnedSandboxResources } from '../src/sandbox/owned-resources.js';
import { OWNED_CLEANUP_TIMEOUT_MS } from '../src/sandbox/owned-container.js';
import { SANDBOX_WORKDIR } from '../src/sandbox/sandbox-runner.js';

const hex = (n: number): string => randomBytes(n).toString('hex');
const INSTALL = `bench_${hex(6)}`;
const LIVE = 'live_a';
const PREFIX = dashPrefix({ HAIVE_INSTALL_ID: INSTALL });
const LEASE_NAME = ['BENCH', 'LEASE', 'TOK' + 'EN'].join('_');
const TIMEOUT_MS = 1000;

const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((r) => setImmediate(r));
};

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'bench-exec-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
const freshScope = async (): Promise<string> => mkdtemp(path.join(root, 'scope-'));

function makeFrame(overrides: Partial<RunFrame> = {}, marker = hex(16)): RunFrame {
  const bind = `/var/lib/bench-${hex(4)}`;
  return {
    kind: CHILD_RUN_KIND,
    spec: { command: 'tool', args: ['-p', 'x'], env: {}, steerable: false },
    image: `sha256:${hex(32)}`,
    names: { cli: `${PREFIX}cli-${randomUUID()}`, helpers: [] },
    leaseEnv: { [LEASE_NAME]: marker },
    leaseSeal: [],
    leaseSealRead: null,
    limits: { timeoutMs: TIMEOUT_MS, maxRawBytes: 4096 },
    resources: {
      labels: { 'haive.benchmark.owner': hex(4) },
      wrappers: { volume: `${INSTALL}_w`, workerPath: `${bind}/w`, sandboxPath: '/haive/wrappers' },
      npmCacheVolume: `${INSTALL}_npm_${hex(4)}`,
      networks: {},
      caps: { memoryMb: 512, cpus: 1, pidsLimit: 64 },
      tmpfsBytes: 1024,
      owned: {
        volumes: [`${INSTALL}_w`, `${INSTALL}_npm_x`],
        networks: [],
        bindRoots: [bind],
      },
    },
    ...overrides,
  };
}
const withOwnedNpm = (f: RunFrame): RunFrame => {
  f.resources.owned.volumes = [f.resources.wrappers.volume, f.resources.npmCacheVolume];
  return f;
};
const frameOf = (overrides: Partial<RunFrame> = {}, marker?: string): RunFrame =>
  withOwnedNpm(makeFrame(overrides, marker));

async function makeCtx(over: Partial<ExecutorContext> = {}): Promise<ExecutorContext> {
  return {
    installId: INSTALL,
    liveInstallId: LIVE,
    scopeDir: await freshScope(),
    env: {
      PATH: '/usr/bin',
      LANG: 'C',
      HOME: '/home/x',
      DOCKER_CONFIG: '/dc',
      DATABASE_URL: `postgres://u:${hex(4)}@h/d`,
      REDIS_URL: `redis://h:${hex(2)}`,
      [LEASE_NAME]: hex(4),
    },
    signal: new AbortController().signal,
    ...over,
  };
}

const ran = (cleanup?: OwnedCleanupEvidence) => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
  durationMs: 1,
  timedOut: false,
  resolvedCommand: 'tool',
  wrapperId: null,
  ...(cleanup ? { cleanup } : {}),
});

interface Reported {
  name: string;
  id: string;
  bytes: Buffer;
}
function happyMock(reported: Reported[] = []) {
  stubs.runInSandbox.mockImplementation(async (input, options) => {
    const hooks = options.resources.containers as OwnedSandboxResources['containers'];
    const name = await hooks.reserve('cli');
    const id = hex(32);
    const bytes = randomBytes(12);
    reported.push({ name, id, bytes });
    await hooks.created(name, id);
    input.onOutputBytes?.('stdout', bytes);
    input.onStdoutChunk?.(bytes.toString('utf8'));
    const cleanup: OwnedCleanupEvidence = {
      status: 'verified-absent',
      id,
      name,
      installId: INSTALL,
    };
    await hooks.cleaned(cleanup);
    return ran(cleanup);
  });
  return reported;
}

const expectValid = (frame: ResultFrame): void => {
  const parsed = parseResultFrame(JSON.parse(JSON.stringify(frame)));
  expect(parsed.ok).toBe(true);
};

beforeEach(() => {
  stubs.runInSandbox.mockReset();
  spies.kernelCalls.length = 0;
  spies.helperCalls.length = 0;
  spies.spawnerCalls.length = 0;
  spies.kernelOverride = undefined;
  spies.recheckOverride = undefined;
  spies.helperBase = undefined;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createNamePool', () => {
  it('hands out cli once and helpers in order, never repeating a name', async () => {
    const names = {
      cli: `${PREFIX}cli-${randomUUID()}`,
      helpers: [`${PREFIX}h-${hex(4)}`, `${PREFIX}h-${hex(4)}`],
    };
    const pool = createNamePool(names);
    const handed = [
      await pool.reserve('cli'),
      await pool.reserve('helper'),
      await pool.reserve('helper'),
    ];
    expect(handed).toEqual([names.cli, ...names.helpers]);
    expect(new Set(handed).size).toBe(3);
    expect(pool.exhausted).toBe(false);
  });

  it.each([['cli'], ['helper'], ['other']])(
    'fails closed on an extra %s reservation',
    async (role) => {
      const names = { cli: `${PREFIX}cli-${randomUUID()}`, helpers: [] as string[] };
      const pool = createNamePool(names);
      const handed: string[] = [await pool.reserve('cli')];
      const second = pool.reserve(role);
      await expect(second).rejects.toBeInstanceOf(NamePoolExhaustedError);
      await expect(second).rejects.toMatchObject({
        code: 'reservation_exhausted',
        message: 'reservation_exhausted',
      });
      expect(pool.exhausted).toBe(true);
      await expect(pool.reserve('cli')).rejects.toBeInstanceOf(NamePoolExhaustedError);
      expect(handed).toEqual([names.cli]);
    },
  );

  it('records created and cleaned as copies, capped at the injected bound', async () => {
    expect(MAX_RECORDED).toBe(64);
    const pool = createNamePool({ cli: `${PREFIX}cli-x`, helpers: [] }, { maxRecorded: 4 });
    const evidence: OwnedCleanupEvidence = { status: 'verified-absent', id: hex(32) };
    await pool.created('n', hex(32));
    await pool.cleaned(evidence);
    evidence.status = 'failed';
    const view = pool.cleanedList;
    expect(view[0]!.status).toBe('verified-absent');
    view.length = 0;
    view.push({ status: 'failed' });
    expect(pool.cleanedList[0]!.status).toBe('verified-absent');
    pool.createdList.length = 0;
    expect(pool.createdList).toHaveLength(1);
    for (let i = 0; i < 8; i += 1) {
      await pool.created(`n${i}`, hex(32));
      await pool.cleaned({ status: 'unknown' });
    }
    expect(pool.createdList).toHaveLength(4);
    expect(pool.cleanedList).toHaveLength(4);
  });
});

describe('exhausted pool fails closed end to end', () => {
  it('refuses when a second cli reservation is attempted', async () => {
    const reported: string[] = [];
    let secondRuns = 0;
    stubs.runInSandbox.mockImplementation(async (_input, options) => {
      const hooks = options.resources.containers as OwnedSandboxResources['containers'];
      reported.push(await hooks.reserve('cli'));
      await hooks.created(reported[0]!, hex(32));
      secondRuns += 1;
      reported.push(await hooks.reserve('cli'));
      secondRuns += 1;
      return ran();
    });
    const frame = frameOf();
    const result = await runBenchmarkInvocation(frame, await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'reservation_exhausted' });
    expect(reported).toEqual([frame.names.cli]);
    expect(secondRuns).toBe(1);
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    expect(result.created.map((c) => c.name)).toEqual([frame.names.cli]);
    expectValid(result);
  });

  it('refuses a helper reservation on a pool of zero helpers', async () => {
    stubs.runInSandbox.mockImplementation(async (_input, options) => {
      await (options.resources.containers as OwnedSandboxResources['containers']).reserve('helper');
      return ran();
    });
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'reservation_exhausted' });
    expect(result.created).toEqual([]);
    expectValid(result);
  });
});

describe('early refusals touch no docker and no pool', () => {
  const cases: Array<[string, string, (f: RunFrame) => void]> = [
    ['spec_invalid', 'empty command', (f) => void (f.spec.command = '')],
    ['spec_invalid', 'command not a string', (f) => void (f.spec.command = 7)],
    ['spec_invalid', 'args not strings', (f) => void (f.spec.args = ['a', 1])],
    ['spec_invalid', 'args missing', (f) => void delete f.spec.args],
    ['spec_invalid', 'env not an object', (f) => void (f.spec.env = ['a'])],
    ['spec_invalid', 'env value not a string', (f) => void (f.spec.env = { A: 1 })],
    ['steerable_unsupported', 'steerable spec', (f) => void (f.spec.steerable = true)],
    [
      'resource_foreign',
      'cli name without the install prefix',
      (f) => void (f.names.cli = `other-cli-${randomUUID()}`),
    ],
    [
      'resource_foreign',
      'helper name without the install prefix',
      (f) => void (f.names.helpers = [`other-h-${hex(4)}`]),
    ],
    [
      'resource_foreign',
      'cli name with the prefix only in the middle',
      (f) => void (f.names.cli = `x${PREFIX}cli-${randomUUID()}`),
    ],
    [
      'resource_foreign',
      'helper name with the prefix only in the middle',
      (f) => void (f.names.helpers = [`x${PREFIX}h-${hex(4)}`]),
    ],
    [
      'env_poison',
      'a docker client name in the lease env',
      (f) => void (f.leaseEnv = { DOCKER_API_KEY: hex(8) }),
    ],
    [
      'volume_unowned',
      'a wrappers volume not journalled as owned',
      (f) => void (f.resources.owned.volumes = []),
    ],
    [
      'resources_invalid',
      'a mutable image tag',
      (f) => void (f.image = 'haive-cli-sandbox:latest'),
    ],
  ];
  it.each(cases)('%s: %s', async (code, _label, mutate) => {
    const frame = frameOf();
    mutate(frame);
    const reserve = vi.spyOn(
      Object.getPrototypeOf(createNamePool({ cli: 'x', helpers: [] })),
      'reserve',
    );
    const result = await runBenchmarkInvocation(frame, await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code, created: [], cleaned: [] });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expectValid(result);
    reserve.mockRestore();
  });
});

describe('happy path', () => {
  it('executes, writes private out files with matching digests and reports what the sandbox did', async () => {
    const reported = happyMock();
    const frame = frameOf({
      spec: { command: 'tool', args: ['a'], env: { KEEP: '1' }, steerable: false },
    });
    const ctx = await makeCtx();
    const result = await runBenchmarkInvocation(frame, ctx);
    expect(result.status).toBe('executed');
    expectValid(result);
    expect(result.outcome).toMatchObject({ exitCode: 0, termination: 'exit', rawComplete: true });
    expect(result.created).toEqual([{ name: reported[0]!.name, id: reported[0]!.id }]);
    expect(result.cleaned).toEqual([
      {
        status: 'verified-absent',
        id: reported[0]!.id,
        name: reported[0]!.name,
        installId: INSTALL,
      },
    ]);

    const outDir = path.join(ctx.scopeDir, CHILD_OUT_DIR);
    const raw = await readFile(path.join(outDir, CHILD_RAW_FILE));
    const outcomeText = await readFile(path.join(outDir, CHILD_OUTCOME_FILE), 'utf8');
    expect(raw.equals(reported[0]!.bytes)).toBe(true);
    expect(result.outcome!.files.raw).toEqual({ bytes: raw.length, sha256: sha(raw) });
    expect(result.outcome!.files.outcome).toEqual({
      bytes: Buffer.byteLength(outcomeText),
      sha256: sha(outcomeText),
    });
    const parsed = JSON.parse(outcomeText);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.evidence.raw.frames).toEqual([
      { stream: 'stdout', length: reported[0]!.bytes.length },
    ]);
    expect(outcomeText).not.toContain('"type":"Buffer"');
    expect((await stat(outDir)).mode & 0o777).toBe(0o700);
    for (const f of [CHILD_RAW_FILE, CHILD_OUTCOME_FILE]) {
      expect((await stat(path.join(outDir, f))).mode & 0o777).toBe(0o600);
    }

    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    const [input, options] = stubs.runInSandbox.mock.calls[0]!;
    expect(options.networkPolicy).toEqual({ mode: 'none', domains: [], ips: [] });
    expect(options.image).toBe(frame.image);
    expect(options.egressDomains ?? []).toEqual([]);
    expect(options.invocationId).toBeUndefined();
    expect(options.taskId).toBeUndefined();
    expect(input.supervision.installId).toBe(INSTALL);
    expect(input.supervision.maxRawBytes).toBe(frame.limits.maxRawBytes);
    expect(Object.keys(input.supervision.commandEnv).sort()).toEqual([
      'DOCKER_CONFIG',
      'HOME',
      'LANG',
      'PATH',
    ]);
    expect(options.resources.installId).toBe(INSTALL);
    expect(options.resources.liveInstallId).toBe(LIVE);
  });

  it('passes the frame egress domains to the sandbox and keeps [] for a frame without egress', async () => {
    happyMock();
    const network = `${INSTALL}-sandbox-${hex(4)}`;
    const names = [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
    ];
    const frame = frameOf();
    frame.resources.networks = { sandbox: network };
    frame.resources.owned.networks = [network];
    frame.resources.egress = {
      network,
      domains: ['api.example.com', 'b.example.com'],
      proxyEnv: Object.fromEntries(names.map((n) => [n, `http://10.0.0.2:3128`])),
    };
    const result = await runBenchmarkInvocation(frame, await makeCtx());
    expect(result.status).toBe('executed');
    expect(stubs.runInSandbox.mock.calls[0]![1].egressDomains).toEqual([
      'api.example.com',
      'b.example.com',
    ]);
    expect(stubs.runInSandbox.mock.calls[0]![1].networkPolicy).toEqual({
      mode: 'none',
      domains: [],
      ips: [],
    });

    stubs.runInSandbox.mockClear();
    happyMock();
    const plain = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(plain.status).toBe('executed');
    expect(stubs.runInSandbox.mock.calls[0]![1].egressDomains ?? []).toEqual([]);
  });

  it('picks only the commandEnv keys that exist', async () => {
    happyMock();
    const ctx = await makeCtx({ env: { PATH: '/usr/bin', DATABASE_URL: 'x', OTHER: 'y' } });
    await runBenchmarkInvocation(frameOf(), ctx);
    expect(stubs.runInSandbox.mock.calls[0]![0].supervision.commandEnv).toEqual({
      PATH: '/usr/bin',
    });
  });

  it('reports overflow termination when raw output exceeds the cap', async () => {
    stubs.runInSandbox.mockImplementation(async (input, options) => {
      const hooks = options.resources.containers as OwnedSandboxResources['containers'];
      await hooks.reserve('cli');
      input.onOutputBytes?.('stdout', Buffer.alloc(5000, 1));
      return ran();
    });
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(result.status).toBe('executed');
    expect(result.outcome).toMatchObject({ termination: 'overflow', rawComplete: false });
  });
});

const scan = (marker: string, channels: Record<string, string>): string[] =>
  Object.entries(channels)
    .filter(([, text]) => text.includes(marker))
    .map(([name]) => name);

describe('the lease never leaks', () => {
  const writes: string[] = [];
  beforeEach(() => {
    writes.length = 0;
    const grab = (chunk: unknown): boolean => {
      writes.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(grab as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(grab as never);
  });
  afterEach(() => vi.restoreAllMocks());

  async function channelsOf(
    marker: string,
    result: ResultFrame,
    ctx: ExecutorContext,
  ): Promise<Record<string, string>> {
    const channels: Record<string, string> = {
      result: JSON.stringify(result),
      pool: JSON.stringify([result.created, result.cleaned]),
      writes: writes.join(''),
    };
    stubs.runInSandbox.mock.calls.forEach(([input, options], i) => {
      const clone = JSON.parse(JSON.stringify(input));
      if (clone.env) delete clone.env[LEASE_NAME];
      channels[`input${i}`] = JSON.stringify(clone);
      channels[`options${i}`] = JSON.stringify(options);
      channels[`supervision${i}`] = JSON.stringify(input.supervision);
    });
    for (const f of [CHILD_RAW_FILE, CHILD_OUTCOME_FILE]) {
      try {
        channels[f] = (await readFile(path.join(ctx.scopeDir, CHILD_OUT_DIR, f))).toString(
          'latin1',
        );
      } catch {
        // no file on a refused or failed run
      }
    }
    expect(marker.length).toBeGreaterThan(8);
    return channels;
  }

  it('scanner positive controls: the marker planted in each channel is found', async () => {
    const marker = hex(16);
    happyMock();
    const ctx = await makeCtx();
    const result = await runBenchmarkInvocation(frameOf({}, marker), ctx);
    const base = await channelsOf(marker, result, ctx);
    expect(scan(marker, base)).toEqual([]);
    for (const name of Object.keys(base)) {
      expect(scan(marker, { ...base, [name]: `${base[name]}${marker}` })).toEqual([name]);
    }
  });

  it('executed: marker reaches spec.env only', async () => {
    const marker = hex(16);
    happyMock();
    const ctx = await makeCtx();
    const result = await runBenchmarkInvocation(frameOf({}, marker), ctx);
    expect(result.status).toBe('executed');
    expect(stubs.runInSandbox.mock.calls[0]![0].env[LEASE_NAME]).toBe(marker);
    expect(scan(marker, await channelsOf(marker, result, ctx))).toEqual([]);
  });

  it('refused: nothing leaks', async () => {
    const marker = hex(16);
    const ctx = await makeCtx();
    const frame = frameOf({}, marker);
    frame.spec.command = '';
    const result = await runBenchmarkInvocation(frame, ctx);
    expect(result.status).toBe('refused');
    expect(scan(marker, await channelsOf(marker, result, ctx))).toEqual([]);
  });

  it('failed: an error carrying the marker stays out of the code and every channel', async () => {
    const marker = hex(16);
    stubs.runInSandbox.mockImplementation(async (_i, options) => {
      await (options.resources.containers as OwnedSandboxResources['containers']).reserve('cli');
      throw new Error(`boom ${marker}`);
    });
    const ctx = await makeCtx();
    const result = await runBenchmarkInvocation(frameOf({}, marker), ctx);
    expect(result).toMatchObject({ status: 'failed', code: 'invocation_failed' });
    expect(scan(marker, await channelsOf(marker, result, ctx))).toEqual([]);
  });

  it('red control: a mapping that echoes the frame into the code is flagged by the same scan', async () => {
    const marker = hex(16);
    const ctx = await makeCtx();
    const frame = frameOf({}, marker);
    const leaky: ResultFrame = {
      kind: CHILD_RESULT_KIND,
      status: 'failed',
      code: JSON.stringify(frame),
      created: [],
      cleaned: [],
    };
    expect(scan(marker, await channelsOf(marker, leaky, ctx))).toEqual(['result']);
  });
});

describe('never-settling peer', () => {
  const hang = (): void => {
    stubs.runInSandbox.mockImplementation(async (_input, options) => {
      const hooks = options.resources.containers as OwnedSandboxResources['containers'];
      await hooks.reserve('cli');
      await hooks.created('c', hex(32));
      return new Promise(() => {});
    });
  };
  const start = async (ctx: ExecutorContext) => {
    const state = { settled: false };
    const pending = runBenchmarkInvocation(frameOf(), ctx).then((r) => {
      state.settled = true;
      return r;
    });
    for (let i = 0; i < 200 && stubs.runInSandbox.mock.calls.length === 0; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }
    await flush();
    return { pending, state };
  };
  const HARD_MS = TIMEOUT_MS + OWNED_CLEANUP_TIMEOUT_MS + 1000;

  it('returns failed deadline_exceeded at the hard stop and clears its timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let seen: AbortSignal | undefined;
    stubs.runInSandbox.mockImplementation(async (input, options) => {
      seen = input.signal ?? undefined;
      await (options.resources.containers as OwnedSandboxResources['containers']).reserve('cli');
      await (options.resources.containers as OwnedSandboxResources['containers']).created(
        'c',
        hex(32),
      );
      return new Promise(() => {});
    });
    const ctx = await makeCtx({ now: () => Date.now() });
    const { pending, state } = await start(ctx);
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(state.settled).toBe(false);
    const kernelInput = spies.kernelCalls[0]![0];
    const helperOptions = spies.helperCalls[0]![1];
    expect(kernelInput.signal.aborted).toBe(false);
    expect(helperOptions.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(HARD_MS);
    const result = await pending;
    expect(result).toMatchObject({ status: 'failed', code: 'deadline_exceeded' });
    expect(result.created).toEqual([{ name: 'c', id: expect.any(String) }]);
    expect(seen?.aborted).toBe(true);
    expect(kernelInput.signal.aborted).toBe(true);
    expect(helperOptions.signal.aborted).toBe(true);
    expectValid(result);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wires one helper runner to the kernel deadline, supervision and a signal the hard stop aborts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    hang();
    const { pending } = await start(await makeCtx({ now: () => Date.now() }));
    expect(spies.kernelCalls).toHaveLength(1);
    // the executor's own call is first; the spawner (exec-core) builds a later one per spawn
    expect(spies.helperCalls.length).toBeGreaterThanOrEqual(1);
    const kernelInput = spies.kernelCalls[0]![0];
    const [, helperOptions] = spies.helperCalls[0]!;
    expect(helperOptions.deadline).toBe(kernelInput.limits.deadline);
    expect(helperOptions.supervision).toEqual(kernelInput.supervision);
    await vi.advanceTimersByTimeAsync(HARD_MS);
    await pending;
    expect(helperOptions.signal.aborted).toBe(true);
  });

  it('aborting the caller signal aborts the kernel and helper signals', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    hang();
    const abort = new AbortController();
    const { pending } = await start(await makeCtx({ now: () => Date.now(), signal: abort.signal }));
    const kernelInput = spies.kernelCalls[0]![0];
    const helperOptions = spies.helperCalls[0]![1];
    expect(kernelInput.signal.aborted).toBe(false);
    expect(helperOptions.signal.aborted).toBe(false);
    abort.abort();
    expect(kernelInput.signal.aborted).toBe(true);
    expect(helperOptions.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(HARD_MS);
    await pending;
  });

  it('a pre-aborted signal never hangs', async () => {
    happyMock();
    const abort = new AbortController();
    abort.abort();
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx({ signal: abort.signal }));
    expect(['executed', 'refused']).toContain(result.status);
    if (result.status === 'executed') expect(result.outcome!.termination).toBe('cancel');
    expectValid(result);
  });
});

describe('out files', () => {
  it('fails closed when an out file already exists', async () => {
    happyMock();
    const ctx = await makeCtx();
    await mkdir(path.join(ctx.scopeDir, CHILD_OUT_DIR), { mode: 0o700 });
    await writeFile(path.join(ctx.scopeDir, CHILD_OUT_DIR, CHILD_RAW_FILE), 'old');
    const result = await runBenchmarkInvocation(frameOf(), ctx);
    expect(result).toMatchObject({ status: 'failed', code: 'out_write_failed' });
    expect(await readFile(path.join(ctx.scopeDir, CHILD_OUT_DIR, CHILD_RAW_FILE), 'utf8')).toBe(
      'old',
    );
    expectValid(result);
  });
});

describe('mutation-pinned behaviour', () => {
  it('maps a ResourceRefusal thrown by the sandbox to its own code', async () => {
    stubs.runInSandbox.mockImplementation(async (_i, options) => {
      await (options.resources.containers as OwnedSandboxResources['containers']).reserve('cli');
      throw new ResourceRefusal('label_conflict', 'x');
    });
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'label_conflict' });
    expectValid(result);
  });

  it('maps a DockerPrivateEnvRefusedError thrown by the sandbox to env_poison', async () => {
    stubs.runInSandbox.mockImplementation(async (_i, options) => {
      await (options.resources.containers as OwnedSandboxResources['containers']).reserve('cli');
      throw new DockerPrivateEnvRefusedError(['DOCKER_X']);
    });
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'env_poison' });
    expectValid(result);
  });

  it('captures a refusal thrown by the toolchain recheck, which the kernel itself swallows', async () => {
    spies.recheckOverride = async () => {
      throw new ResourceRefusal('network_unowned', 'x');
    };
    happyMock();
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'network_unowned' });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expectValid(result);
  });

  it('fails with no_evidence when the kernel returns an outcome without evidence', async () => {
    spies.kernelOverride = async () => ({ exitCode: 0 });
    const ctx = await makeCtx();
    const result = await runBenchmarkInvocation(frameOf(), ctx);
    expect(result).toMatchObject({ status: 'failed', code: 'no_evidence' });
    await expect(stat(path.join(ctx.scopeDir, CHILD_OUT_DIR))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expectValid(result);
  });

  it('hands the kernel a detached invocation, forbidden fallback, and the frame deadline', async () => {
    happyMock();
    const frame = frameOf();
    const now = (): number => 5000;
    const ctx = await makeCtx({ now });
    const result = await runBenchmarkInvocation(frame, ctx);
    expect(result.status).toBe('executed');
    expect(spies.kernelCalls).toHaveLength(1);
    const input = spies.kernelCalls[0]![0];
    expect(input.invocationId).toBeNull();
    expect(input.fallbackPolicy).toBe('forbid');
    expect(input.limits.timeoutMs).toBe(frame.limits.timeoutMs);
    expect(input.limits.deadline.atMs).toBe(now() + frame.limits.timeoutMs);
    expect(input.limits.deadline.now).toBe(now);
    expect(Object.keys(input.sinks)).toEqual(['chunk']);
  });

  it.each([
    ['happy', false],
    ['invocation_failed', true],
  ])('leaves no timer behind after a %s run', async (_label, fails) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (fails) {
      stubs.runInSandbox.mockImplementation(async (_i, options) => {
        await (options.resources.containers as OwnedSandboxResources['containers']).reserve('cli');
        throw new Error('boom');
      });
    } else {
      happyMock();
    }
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(result.status).toBe(fails ? 'failed' : 'executed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes raw bytes in the order the sandbox reported them', async () => {
    const a = randomBytes(3);
    const b = randomBytes(5);
    const c = randomBytes(7);
    stubs.runInSandbox.mockImplementation(async (input, options) => {
      await (options.resources.containers as OwnedSandboxResources['containers']).reserve('cli');
      input.onOutputBytes?.('stdout', a);
      input.onOutputBytes?.('stderr', b);
      input.onOutputBytes?.('stdout', c);
      return ran();
    });
    const ctx = await makeCtx();
    const result = await runBenchmarkInvocation(frameOf(), ctx);
    expect(result.status).toBe('executed');
    const outDir = path.join(ctx.scopeDir, CHILD_OUT_DIR);
    const raw = await readFile(path.join(outDir, CHILD_RAW_FILE));
    const expected = Buffer.concat([a, b, c]);
    expect(raw.equals(expected)).toBe(true);
    const doc = JSON.parse(await readFile(path.join(outDir, CHILD_OUTCOME_FILE), 'utf8'));
    expect(doc.evidence.raw.frames).toEqual([
      { stream: 'stdout', length: 3 },
      { stream: 'stderr', length: 5 },
      { stream: 'stdout', length: 7 },
    ]);
    expect(result.outcome!.files.raw).toEqual({ bytes: expected.length, sha256: sha(expected) });
  });
});

const egressOf = (f: RunFrame, domains: string[]): void => {
  const network = `${INSTALL}-sandbox-${hex(4)}`;
  f.resources.networks = { sandbox: network };
  f.resources.owned.networks = [network];
  f.resources.egress = {
    network,
    domains,
    proxyEnv: Object.fromEntries(
      ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'].map(
        (n) => [n, 'http://10.0.0.2:3128'],
      ),
    ),
  };
};

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
}
/** The seeded leak scan: every file under the scope, as latin1 text. */
async function scopeText(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const f of await filesUnder(dir)) parts.push((await readFile(f)).toString('latin1'));
  return parts.join('\n');
}

const frameOfBytes = (bytes: Buffer, stream: 'stdout' | 'stderr' = 'stdout') => ({
  stream,
  bytes,
});
const outcomeOf = (
  frames: Array<{ stream: 'stdout' | 'stderr'; bytes: Buffer }>,
  extra: Record<string, unknown> = {},
) => ({
  exitCode: 0,
  rawOutput: null,
  parsedOutput: null,
  errorMessage: null,
  ...extra,
  evidence: {
    raw: { frames, complete: true },
    termination: { cause: 'exit' },
  },
});

describe('the output seal', () => {
  // a value with a quote and a backslash, so its JSON-escaped form differs from the raw one
  const awkward = (): string => `${hex(8)}"${hex(4)}\\${hex(8)}`;

  it('the leak scan finds a planted marker (positive control)', async () => {
    const dir = await freshScope();
    const marker = hex(16);
    await mkdir(path.join(dir, 'out'), { recursive: true });
    await writeFile(path.join(dir, 'out', 'x'), `a${marker}b`);
    expect(await scopeText(dir)).toContain(marker);
    expect(await scopeText(await freshScope())).not.toContain(marker);
  });

  const cases: Array<
    [string, (secret: string) => ReturnType<typeof outcomeOf>, (() => string) | undefined]
  > = [
    [
      'raw frame carries the secret',
      (s) => outcomeOf([frameOfBytes(Buffer.from(`x${s}y`))]),
      undefined,
    ],
    [
      'only errorMessage carries the secret',
      (s) => outcomeOf([frameOfBytes(Buffer.from('clean'))], { errorMessage: `boom ${s}` }),
      undefined,
    ],
    [
      'only rawOutput carries the secret',
      (s) => outcomeOf([frameOfBytes(Buffer.from('clean'))], { rawOutput: s }),
      undefined,
    ],
    [
      'secret split across two raw frames',
      (s) =>
        outcomeOf([
          frameOfBytes(Buffer.from(`pre${s.slice(0, 7)}`)),
          frameOfBytes(Buffer.from(`${s.slice(7)}post`), 'stderr'),
        ]),
      undefined,
    ],
    [
      'JSON-escaped form in errorMessage',
      (s) => outcomeOf([frameOfBytes(Buffer.from('clean'))], { errorMessage: `e ${s}` }),
      awkward,
    ],
    [
      'JSON-escaped form in rawOutput',
      (s) => outcomeOf([frameOfBytes(Buffer.from('clean'))], { rawOutput: `o ${s}` }),
      awkward,
    ],
  ];
  it.each(cases)('seals a file login: writes nothing when the %s', async (_n, build, gen) => {
    const secret = (gen ?? (() => hex(16)))();
    const ctx = await makeCtx();
    spies.kernelOverride = async () => build(secret);
    const result = await runBenchmarkInvocation(frameOf({ leaseSeal: [hex(16), secret] }), ctx);
    expect(result).toMatchObject({ status: 'failed', code: 'secret_in_output' });
    expect(await filesUnder(ctx.scopeDir)).toEqual([]);
  });

  it('keeps a file-login value out of the kernel and writes output without it', async () => {
    const secret = hex(16);
    const ctx = await makeCtx();
    spies.kernelOverride = async () => outcomeOf([frameOfBytes(Buffer.from('clean'))]);
    const result = await runBenchmarkInvocation(frameOf({ leaseSeal: [secret] }), ctx);
    expect(result.status).toBe('executed');
    expect(JSON.stringify(spies.kernelCalls[0]![0].runtime.secrets)).not.toContain(secret);
    expect(await scopeText(ctx.scopeDir)).not.toContain(secret);
  });

  it.each(cases)('fails closed and writes nothing when the %s', async (_n, build, gen) => {
    const secret = (gen ?? (() => hex(16)))();
    const ctx = await makeCtx();
    spies.kernelOverride = async () => build(secret);
    const result = await runBenchmarkInvocation(frameOf({}, secret), ctx);
    expect(result).toMatchObject({ status: 'failed', code: 'secret_in_output' });
    expect(result.outcome).toBeUndefined();
    expectValid(result);
    expect(await filesUnder(ctx.scopeDir)).toEqual([]);
    const seen = [
      JSON.stringify(result),
      JSON.stringify([result.created, result.cleaned]),
      await scopeText(ctx.scopeDir),
    ].join('\n');
    expect(seen).not.toContain(secret);
    expect(seen).not.toContain(JSON.stringify(secret).slice(1, -1));
  });

  it('a clean outcome still executes and its digests match the files', async () => {
    const secret = awkward();
    const ctx = await makeCtx();
    const bytes = randomBytes(24);
    spies.kernelOverride = async () =>
      outcomeOf([frameOfBytes(bytes)], { errorMessage: 'harmless' });
    const result = await runBenchmarkInvocation(frameOf({}, secret), ctx);
    expect(result.status).toBe('executed');
    const outDir = path.join(ctx.scopeDir, CHILD_OUT_DIR);
    const raw = await readFile(path.join(outDir, CHILD_RAW_FILE));
    const text = await readFile(path.join(outDir, CHILD_OUTCOME_FILE), 'utf8');
    expect(raw.equals(bytes)).toBe(true);
    expect(result.outcome!.files.raw).toEqual({ bytes: raw.length, sha256: sha(raw) });
    expect(result.outcome!.files.outcome).toEqual({
      bytes: Buffer.byteLength(text),
      sha256: sha(text),
    });
    expect(await scopeText(ctx.scopeDir)).not.toContain(secret);
  });
});

describe('the endpoint check', () => {
  it('refuses an endpoint outside the egress domains before the kernel, spawner and sandbox', async () => {
    const frame = frameOf({
      spec: {
        command: 'tool',
        args: [],
        env: { ANTHROPIC_BASE_URL: 'http://ollama.internal:11434' },
        steerable: false,
      },
    });
    egressOf(frame, ['*.ollama.com', 'ollama.com']);
    const result = await runBenchmarkInvocation(frame, await makeCtx());
    expect(result).toMatchObject({
      status: 'refused',
      code: 'egress_endpoint_not_allowlisted',
      created: [],
      cleaned: [],
    });
    expect(spies.kernelCalls).toHaveLength(0);
    expect(spies.spawnerCalls).toHaveLength(0);
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expectValid(result);
  });

  it('checks the final environment: a lease variable cannot carry the endpoint past the check', async () => {
    const frame = frameOf({
      spec: {
        command: 'tool',
        args: [],
        env: { ANTHROPIC_BASE_URL: 'https://eu.ollama.com' },
        steerable: false,
      },
      leaseEnv: { ANTHROPIC_BASE_URL: 'http://ollama.internal:11434' },
    });
    egressOf(frame, ['*.ollama.com', 'ollama.com']);
    const result = await runBenchmarkInvocation(frame, await makeCtx());
    expect(result).toMatchObject({
      status: 'refused',
      code: 'egress_endpoint_not_allowlisted',
      created: [],
      cleaned: [],
    });
    expect(spies.kernelCalls).toHaveLength(0);
    expect(spies.spawnerCalls).toHaveLength(0);
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });

  it('passes an allowed endpoint and a frame with no endpoint variable', async () => {
    happyMock();
    const allowed = frameOf({
      spec: {
        command: 'tool',
        args: [],
        env: { ANTHROPIC_BASE_URL: 'https://eu.ollama.com' },
        steerable: false,
      },
    });
    egressOf(allowed, ['*.ollama.com', 'ollama.com']);
    expect((await runBenchmarkInvocation(allowed, await makeCtx())).status).toBe('executed');
    const plain = frameOf();
    egressOf(plain, ['api.example.com']);
    expect((await runBenchmarkInvocation(plain, await makeCtx())).status).toBe('executed');
  });
});

describe('mounts in the run frame', () => {
  const mounted = (): RunFrame => {
    const f = frameOf();
    const bind = f.resources.owned.bindRoots[0]!;
    const vol = `${INSTALL}_auth_${hex(4)}`;
    f.resources.owned.volumes.push(vol);
    f.repo = { source: `${bind}/repos/replay-${hex(4)}`, target: SANDBOX_WORKDIR };
    f.authMounts = [{ source: vol, target: '/home/node/.claude' }];
    return f;
  };

  it('reaches the sandbox as extraMounts: repo rw bind, auth volumes rw kind auth', async () => {
    happyMock();
    const f = mounted();
    const result = await runBenchmarkInvocation(f, await makeCtx());
    expect(result.status).toBe('executed');
    const mounts = stubs.runInSandbox.mock.calls[0]![1].extraMounts;
    expect(mounts).toContainEqual({
      source: f.repo!.source,
      target: SANDBOX_WORKDIR,
      readOnly: false,
    });
    expect(mounts).toContainEqual({
      source: f.authMounts![0]!.source,
      target: f.authMounts![0]!.target,
      readOnly: false,
      kind: 'auth',
    });
  });

  it('refuses a repo source outside owned.bindRoots before any docker call', async () => {
    const f = mounted();
    f.repo!.source = `/etc/${hex(4)}`;
    const result = await runBenchmarkInvocation(f, await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'mount_bind_arbitrary' });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expectValid(result);
  });

  it('refuses a Claude repository mount without an explicit benchmark policy', async () => {
    happyMock();
    const f = mounted();
    f.spec = {
      command: 'claude',
      args: ['-p', 'x'],
      env: {},
      claudeFamily: true,
      steerable: false,
    };
    const result = await runBenchmarkInvocation(f, await makeCtx());
    expect(result).toMatchObject({ status: 'failed', code: 'invocation_failed' });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expectValid(result);
  });

  it('runs a claude-family spec without a repo mount, and a non-claude spec with one, normally', async () => {
    happyMock();
    const bare = frameOf();
    bare.spec = {
      command: 'claude',
      args: ['-p', 'x'],
      env: {},
      claudeFamily: true,
      steerable: false,
    };
    expect((await runBenchmarkInvocation(bare, await makeCtx())).status).toBe('executed');
    expect((await runBenchmarkInvocation(mounted(), await makeCtx())).status).toBe('executed');
  });

  it('refuses an auth volume that is not owned before any docker call', async () => {
    const f = mounted();
    f.authMounts![0]!.source = `${INSTALL}_foreign_${hex(4)}`;
    const result = await runBenchmarkInvocation(f, await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'volume_unowned' });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expectValid(result);
  });

  it('refuses a repo target other than the workdir, before the kernel', async () => {
    const f = mounted();
    f.repo!.target = '/somewhere/else';
    const result = await runBenchmarkInvocation(f, await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'mount_bind_arbitrary' });
    expect(spies.kernelCalls).toHaveLength(0);
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
});

describe('helper reservations', () => {
  it('N helper names allow exactly N helper reservations; the N+1th fails closed', async () => {
    const helpers = [1, 2, 3].map((i) => `${PREFIX}h${i}-${hex(4)}`);
    const pool = createNamePool({ cli: `${PREFIX}cli-${randomUUID()}`, helpers });
    for (const h of helpers) expect(await pool.reserve('helper')).toBe(h);
    expect(pool.exhausted).toBe(false);
    await expect(pool.reserve('helper')).rejects.toBeInstanceOf(NamePoolExhaustedError);
    expect(pool.exhausted).toBe(true);
  });

  it('end to end: the N+1th helper reservation refuses reservation_exhausted', async () => {
    const frame = frameOf({
      names: { cli: `${PREFIX}cli-${randomUUID()}`, helpers: [`${PREFIX}h-${hex(4)}`] },
    });
    stubs.runInSandbox.mockImplementation(async (_i, options) => {
      const hooks = options.resources.containers as OwnedSandboxResources['containers'];
      await hooks.reserve('helper');
      await hooks.reserve('helper');
      return ran();
    });
    const result = await runBenchmarkInvocation(frame, await makeCtx());
    expect(result).toMatchObject({ status: 'refused', code: 'reservation_exhausted' });
  });
});

describe('explicit benchmark project-settings policy', () => {
  it('reaches the Claude sandbox with managed denies and no database lookup', async () => {
    const flag = vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    try {
      stubs.database.mockClear();
      happyMock();
      const ctx = await makeCtx();
      const repo = path.join(ctx.scopeDir, 'repo');
      await mkdir(path.join(repo, '.claude'), { recursive: true });
      await writeFile(path.join(repo, '.claude/settings.json'), '{"hooks":{"SessionStart":[]}}');
      const frame = frameOf({
        projectSettingsPolicy: 'benchmark-managed',
        repo: { source: repo, target: SANDBOX_WORKDIR },
        spec: { command: 'claude', args: ['-p', 'x'], env: {}, claudeFamily: true },
      });
      frame.resources.owned.bindRoots.push(ctx.scopeDir);
      const result = await runBenchmarkInvocation(frame, ctx);
      expect(result.status).toBe('executed');
      const [input] = stubs.runInSandbox.mock.calls[0]!;
      expect(input.args).toEqual([
        '-p',
        'x',
        '--setting-sources',
        'user,project',
        '--settings',
        '/haive/claude-policy/settings.json',
      ]);
      const settings = input.extraFiles.find(
        (f: { containerPath: string }) => f.containerPath === '/haive/claude-policy/settings.json',
      );
      expect(JSON.parse(settings.content)).toEqual({
        permissions: { deny: expect.arrayContaining(['Write(**/.claude/settings.json)']) },
      });
      expect(input.extraFiles).toContainEqual({
        containerPath: SANDBOX_WORKDIR + '/.claude/settings.json',
        content: '',
      });
      expect(stubs.database).not.toHaveBeenCalled();
    } finally {
      flag.mockRestore();
    }
  });
});

describe('the login file is read again after the run', () => {
  const home = `${INSTALL}_authhome_${hex(4)}`;
  const loginFrame = (acquired: string): RunFrame => {
    const f = frameOf({
      leaseSeal: [acquired],
      authMounts: [{ source: home, target: '/home/node/.codex' }],
      leaseSealRead: { file: 'auth.json', name: `${PREFIX}h-${hex(4)}` },
    });
    f.resources.owned.volumes.push(home);
    return f;
  };
  const prints = (stdout: string, over: Record<string, unknown> = {}) => {
    const run = vi.fn(async (_opts: any) => ({ ...ran(), stdout, ...over }));
    spies.helperBase = { run };
    return run;
  };
  const says = (text: string) => {
    spies.kernelOverride = async () => outcomeOf([frameOfBytes(Buffer.from(text))]);
  };

  it.each(['rewritten during the run', 'held at acquire'])(
    'refuses output carrying the token %s',
    async (which) => {
      const [old, fresh] = [hex(16), hex(16)];
      prints(JSON.stringify({ tokens: { access: fresh } }));
      says(`x ${which === 'held at acquire' ? old : fresh} y`);
      const ctx = await makeCtx();
      const result = await runBenchmarkInvocation(loginFrame(old), ctx);
      expect(result).toMatchObject({ status: 'failed', code: 'secret_in_output' });
      expect(await filesUnder(ctx.scopeDir)).toEqual([]);
      expectValid(result);
    },
  );

  it('writes clean output, reading the home read-only without a daemon log', async () => {
    const run = prints(JSON.stringify({ tokens: { access: hex(16) } }));
    says('clean');
    const frame = loginFrame(hex(16));
    const result = await runBenchmarkInvocation(frame, await makeCtx());
    expect(result.status).toBe('executed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toMatchObject({
      mounts: [{ source: home, readOnly: true }],
      network: 'none',
      logDriver: 'none',
      timeoutMs: 30_000,
      maxOutputBytes: 256 * 1024,
      supervision: { containerName: frame.leaseSealRead!.name },
    });
  });

  it.each([
    ['exits non-zero', { exitCode: 5 }, '{}'],
    ['times out', { timedOut: true }, 'x'.repeat(32)],
    ['overflows', { error: 'Docker output exceeded capture limit' }, 'x'.repeat(32)],
    ['prints nothing sealable', {}, '{}'],
  ])('writes no file when the read %s', async (_n, over, stdout) => {
    prints(stdout, over);
    says('clean');
    const ctx = await makeCtx();
    const result = await runBenchmarkInvocation(loginFrame(hex(16)), ctx);
    expect(result).toMatchObject({ status: 'failed', code: 'seal_unavailable' });
    expect(await filesUnder(ctx.scopeDir)).toEqual([]);
    expectValid(result);
  });

  it.each(['old', 'unified'])(
    'seals both refreshed Antigravity tokens (%s selected)',
    async (selected) => {
      const [old, unified] = [hex(24), hex(24)];
      const run = prints(
        `${JSON.stringify({ token: old })}\0${JSON.stringify({ token: unified })}\0`,
      );
      says(`x ${unified} y`);
      const frame = loginFrame(hex(24));
      frame.leaseSealRead!.file = `antigravity-oauth-token${selected === 'unified' ? '-unified' : ''}`;
      const ctx = await makeCtx();
      const result = await runBenchmarkInvocation(frame, ctx);
      expect(result).toMatchObject({ status: 'failed', code: 'secret_in_output' });
      expect(await filesUnder(ctx.scopeDir)).toEqual([]);
      expect(run.mock.calls[0]![0].cmd.join(' ')).toContain('antigravity-oauth-token-unified');
    },
  );

  it.each(['old', 'unified'])(
    'runs the Antigravity seal command over both generated token files (%s printed)',
    async (printed) => {
      const [old, unified] = [hex(24), hex(24)];
      const dir = path.join(root, `agy-seal-${hex(4)}`);
      await mkdir(dir);
      try {
        const files = ['antigravity-oauth-token', 'antigravity-oauth-token-unified'].map((f) =>
          path.join(dir, f),
        );
        await writeFile(files[0]!, JSON.stringify({ token: old }));
        await writeFile(files[1]!, JSON.stringify({ token: unified }));
        spies.helperBase = {
          run: vi.fn(async (opts: any) => ({
            ...ran(),
            stdout: execFileSync(
              'sh',
              opts.cmd.map((arg: string) =>
                arg.startsWith('/seal/') ? path.join(dir, path.basename(arg)) : arg,
              ),
              { encoding: 'utf8' },
            ),
          })),
        };
        says(`x ${printed === 'old' ? old : unified} y`);
        const frame = loginFrame(hex(24));
        frame.leaseSealRead!.file = 'antigravity-oauth-token-unified';
        const ctx = await makeCtx();
        const result = await runBenchmarkInvocation(frame, ctx);
        expect(result).toMatchObject({ status: 'failed', code: 'secret_in_output' });
        expect(await filesUnder(ctx.scopeDir)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('reads nothing for an env login', async () => {
    const run = prints('');
    says('clean');
    const result = await runBenchmarkInvocation(frameOf(), await makeCtx());
    expect(result.status).toBe('executed');
    expect(run).not.toHaveBeenCalled();
  });
});
