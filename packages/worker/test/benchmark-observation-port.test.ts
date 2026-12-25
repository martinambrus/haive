import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, chmodSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pack } from '@haive/module-benchmarks/contracts';
import type { ExperimentRow, RunRow } from '@haive/module-benchmarks/store';
import { BrokerRefusal, type Lease } from '../src/benchmark/credential-broker.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import type { ProbeRunner } from '../src/benchmark/egress-probe-runner.js';
import { routingHashFor } from '../src/benchmark/credential-registry.js';
import { limitsIdentity, type ObservationLimits } from '../src/benchmark/observation-limits.js';
import {
  createObservationPort,
  OBSERVATION_PORT_TIMEOUTS,
  OUTCOME_EXPANSION,
  OUTCOME_OVERHEAD_BYTES,
  outcomeReadCap,
  type ObservationPortOptions,
  type PreparedContestant,
} from '../src/benchmark/observation-port.js';
import type { ResourceJournal } from '../src/benchmark/resource-owner.js';
import {
  PROOF_REFUSAL_DETAILS,
  type ObservationRequest,
  type ProofRefusalDetail,
} from '../src/benchmark/run.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import {
  makeCohort,
  makePack,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';
import type { ProbeCheck } from '../src/benchmark/egress-probe.js';
import { drive, pump, reached } from './support/real-io.js';

const reservations = vi.hoisted(() => ({ roles: [] as string[], failAt: null as number | null }));
vi.mock('../src/benchmark/resource-owner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/benchmark/resource-owner.js')>();
  return {
    ...actual,
    containerReservations: (journal: ResourceJournal) => {
      const real = actual.containerReservations(journal);
      return {
        ...real,
        async reserve(role: string) {
          reservations.roles.push(role);
          if (reservations.failAt === reservations.roles.length) throw new Error('reserve failed');
          return real.reserve(role);
        },
      };
    },
  };
});

const hex = (n = 16) => randomBytes(n).toString('hex');
const GATEWAY = `sha256:${hex(32)}`;
const SANDBOX = `sha256:${hex(32)}`;
const PROFILE = egressProfile('claude-code');
const HOST = PROFILE.domains.find((d) => !d.startsWith('*'))!;
const LIMITS: ObservationLimits = {
  timeoutMs: 600_000,
  maxRawBytes: 1 << 20,
  caps: { memoryMb: 512, cpus: 2, pidsLimit: 128 },
  tmpfsBytes: 64 << 20,
  helperCount: 2,
};
const TIMEOUTS = { proveMs: 3_600_000, checkMs: 7_000, leaseMs: 5_000, releaseMs: 4_000 };
const GOOD_LOG =
  [
    `1700000000.100 172.30.1.5 CONNECT ${HOST}:443 200 TCP_TUNNEL`,
    '1700000000.200 172.30.1.5 CONNECT example.com:443 403 TCP_TUNNEL',
  ].join('\n') + '\n';

beforeEach(() => {
  vi.useFakeTimers();
  reservations.roles = [];
  reservations.failAt = null;
});
afterEach(() => {
  vi.useRealTimers();
  removeTempDirs();
});

const outcomeOf = (c: ProbeCheck): string => {
  if (c.id.startsWith('pos-')) {
    return { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' }[c.kind]!;
  }
  return { tcp: 'closed', dns: 'unresolved', connect: 'http-403', get: 'http-403' }[c.kind]!;
};

function fakeLease(secret: string, seal: string = hex(24)): Lease {
  return {
    credentialRef: 'cred_abcdefgh',
    leaseId: 'lease-1',
    ownedVolumes: [],
    delivery: () => ({ env: { [`TOK${'EN'}_VALUE`]: secret }, privateEnvNames: [] }),
    sealValues: () => [seal],
    toJSON: () => ({ leaseId: 'lease-1' }),
  } as unknown as Lease;
}

interface Over {
  limits?: ObservationLimits;
  pinLimits?: ObservationLimits;
  transport?: string;
  cohort?: (c: Record<string, any>) => void;
  prepare?: ObservationPortOptions['prepare'];
  restoreBase?: ObservationPortOptions['restoreBase'];
  timeouts?: Partial<typeof TIMEOUTS>;
  callLimits?: ObservationPortOptions['callLimits'];
  checkImpl?: () => Promise<void>;
  acquireImpl?: () => Promise<Lease>;
  finishImpl?: () => Promise<void>;
}

function world(over: Over = {}) {
  const secret = hex(24);
  const events: string[] = [];
  const root = tempDir('bench-port-');
  const fake = new FakeEgressDocker();
  fake.addImage(GATEWAY);
  fake.logsOf = () => ({ stdout: GOOD_LOG });
  const cleanupNames = new Set<string>();
  const cleanupMarked = { done: false };
  const docker: ObservationPortOptions['docker'] = async (args, o) => {
    if (
      !cleanupMarked.done &&
      args.some((a) => [...cleanupNames].some((n) => a === `name=^/${n}$`))
    ) {
      cleanupMarked.done = true;
      events.push('cleanup');
    }
    return fake.port(args, o);
  };
  const probe: ProbeRunner = async (run) => ({
    stdout: run.checks.map((c: ProbeCheck) => `${c.id}\t${outcomeOf(c)}`).join('\n') + '\n',
  });
  const limits = over.limits ?? LIMITS;
  const cohort = makeCohort(makePack()) as Record<string, any>;
  cohort.images.agent = SANDBOX;
  cohort.transport.egressHash = allowlistIdentity(PROFILE, GATEWAY).hash;
  cohort.implementation.limitsHash = limitsIdentity(over.pinLimits ?? LIMITS).hash;
  over.cohort?.(cohort);
  const experiment = { id: randomUUID(), cohort } as unknown as ExperimentRow;
  const run = { id: randomUUID(), snapshot: { unitId: 'triage-a' } } as unknown as RunRow;
  const req: ObservationRequest = {
    experiment,
    run,
    snapshot: run.snapshot,
    accountRef: 'cred_abcdefgh',
    wallMs: 1000,
  };
  const lease = fakeLease(secret);
  const broker = {
    acquireCalls: [] as unknown[],
    finishCalls: [] as Lease[],
    checkCalls: [] as string[],
    atAcquire: null as null | { networks: number; volumes: number; calls: number },
    check: async (ref: string) => {
      broker.checkCalls.push(ref);
      await over.checkImpl?.();
    },
    acquire: async (r: unknown) => {
      broker.acquireCalls.push(r);
      events.push('acquire');
      broker.atAcquire = {
        networks: fake.networks.length,
        volumes: fake.volumes.length,
        calls: fake.calls.length,
      };
      return over.acquireImpl ? over.acquireImpl() : lease;
    },
    finish: async (l: Lease) => {
      broker.finishCalls.push(l);
      events.push('finish');
      await over.finishImpl?.();
    },
  };
  const counters = { prepare: 0, restore: 0, loadPack: 0 };
  const prepared = (): PreparedContestant => ({
    spec: { env: {} },
    prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
    delivery: null,
    effortDecision: null,
    provider: { name: null, authMode: 'api_key', cacheTtl: '5m', modelKey: null },
  });
  const options: ObservationPortOptions = {
    artifactRoot: root,
    liveInstallId: 'live_a',
    transport: over.transport ?? 'claude-code',
    docker,
    broker: broker as never,
    gatewayImageId: GATEWAY,
    sandboxImage: SANDBOX,
    limits,
    callLimits: { sleep: async () => undefined, ...over.callLimits },
    probe,
    loadPack: async () => {
      counters.loadPack += 1;
      return {} as Pack;
    },
    prepare:
      over.prepare ??
      (async () => {
        counters.prepare += 1;
        return prepared();
      }),
    restoreBase:
      over.restoreBase ??
      (async (_pack, _unit, parent) => {
        counters.restore += 1;
        await mkdir(path.join(parent, 'repo'));
        return {
          anchor: parent,
          directory: 'repo',
          release: async () => {
            try {
              const journal = JSON.parse(
                readFileSync(path.join(path.dirname(parent), 'journal.json'), 'utf8'),
              ) as Array<{ kind: string; name: string; role: string }>;
              for (const e of journal) {
                if (e.kind === 'container' && (e.role === 'cli' || e.role === 'helper')) {
                  cleanupNames.add(e.name);
                }
              }
            } catch {
              /* the journal is read only to recognise the scope cleanup */
            }
            events.push('restore.release');
          },
        };
      }),
    timeouts: { ...TIMEOUTS, ...over.timeouts },
  };
  const port = createObservationPort(options);
  const scopes = path.join(root, 'scopes');
  return {
    secret,
    events,
    root,
    scopes,
    fake,
    broker,
    lease,
    req,
    port,
    counters,
    experiment,
    run,
    cleanupNames,
  };
}
type World = ReturnType<typeof world>;

const prove = (w: World, signal?: AbortSignal) => drive(w.port.prove!(w.req, { signal }));
const scopeDirs = (w: World): string[] => {
  try {
    return readdirSync(w.scopes);
  } catch {
    return [];
  }
};

function expectClean(w: World, opts: { acquired: boolean }): void {
  expect(w.fake.isEmpty()).toBe(true);
  expect(scopeDirs(w)).toEqual([]);
  expect(w.broker.finishCalls).toHaveLength(opts.acquired ? 1 : 0);
  if (opts.acquired) expect(w.broker.finishCalls[0]).toBe(w.lease);
  const order = (name: string) => w.events.indexOf(name);
  if (order('restore.release') !== -1 && order('cleanup') !== -1) {
    expect(order('restore.release')).toBeLessThan(order('cleanup'));
  }
}

const scan = (dir: string, needle: string): string[] => {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (readFileSync(p, 'utf8').includes(needle)) hits.push(p);
    }
  };
  walk(dir);
  return hits;
};

describe('P1 scope', () => {
  it('holds a 0700 scope under a 0700 parent while the proof is held, then removes it', async () => {
    const w = world();
    const out = await prove(w);
    expect(out.ok).toBe(true);
    const names = scopeDirs(w);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^obs-[0-9a-f]{20}$/);
    expect(statSync(path.join(w.scopes, names[0]!)).mode & 0o777).toBe(0o700);
    expect(statSync(w.scopes).mode & 0o777).toBe(0o700);
    if (out.ok) await drive(out.proof.release());
    expectClean(w, { acquired: true });
  });

  it('refuses a scopes parent with a group or other bit before any docker call', async () => {
    const w = world();
    mkdirSync(w.scopes);
    chmodSync(w.scopes, 0o755);
    expect(await prove(w)).toEqual({ ok: false, code: 'store_unreachable' });
    expect(w.fake.calls).toHaveLength(0);
    expect(w.broker.acquireCalls).toHaveLength(0);
    expect(scopeDirs(w)).toEqual([]);
  });
});

describe('P2 order and release', () => {
  it('takes the lease after every docker stage; release finishes the lease, then the restore, then the scope', async () => {
    const w = world();
    const out = await prove(w);
    if (!out.ok) throw new Error(out.code);
    expect(w.broker.acquireCalls).toHaveLength(1);
    expect(w.broker.atAcquire!.networks).toBeGreaterThan(0);
    expect(w.broker.atAcquire!.volumes).toBe(2);
    expect(w.events.indexOf('acquire')).toBeGreaterThanOrEqual(0);
    expect(w.events).not.toContain('finish');
    await drive(out.proof.release());
    expect(w.events.filter((e) => e !== 'acquire')).toEqual([
      'finish',
      'restore.release',
      'cleanup',
    ]);
    expectClean(w, { acquired: true });
    const before = [...w.events];
    await drive(out.proof.release());
    expect(w.events).toEqual(before);
    expect(w.broker.finishCalls).toHaveLength(1);
  });

  const hook =
    (match: (a: string[]) => boolean, action: 'fail' | 'crash' = 'fail') =>
    (w: World) =>
      w.fake.hooks.push({ match, action });
  const networkCreate = (a: string[]) => a[0] === 'network' && a[1] === 'create';
  const volumeCreate = (a: string[]) => a[0] === 'volume' && a[1] === 'create';

  interface Case {
    name: string;
    over?: () => Over;
    inject?: (w: World) => void;
    code: ProofRefusalDetail;
    acquired?: boolean;
    docker?: 'none';
  }
  const reserveFail = (n: number) => () => {
    reservations.failAt = n;
    return {};
  };
  const wrongHash = () => hex(32);
  const CASES: Case[] = [
    { name: 'reserve cli', over: reserveFail(1), code: 'reservation_exhausted' },
    { name: 'reserve helper', over: reserveFail(2), code: 'reservation_exhausted' },
    {
      name: 'restore refusal',
      over: () => ({
        restoreBase: async (_p, _u, parent) => ({
          anchor: parent,
          directory: 'a/b',
          release: async () => undefined,
        }),
      }),
      code: 'store_unreachable',
    },
    {
      name: 'restore throw',
      over: () => ({
        restoreBase: async () => {
          throw new Error('restore failed');
        },
      }),
      code: 'store_unreachable',
    },
    {
      name: 'prepare throw',
      over: () => ({
        prepare: async () => {
          throw new Error('prepare failed');
        },
      }),
      code: 'prepare_failed',
      docker: 'none',
    },
    {
      name: 'app-server pick prepared as exec',
      over: () => ({ transport: 'codex-app-server' }),
      code: 'prepare_failed',
      docker: 'none',
    },
    {
      name: 'exec pick prepared as app-server',
      over: () => ({
        prepare: async () => ({
          spec: { env: {}, outputFormat: 'codex-app-server' },
          prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
          delivery: null,
          effortDecision: null,
          provider: { name: null, authMode: 'api_key', cacheTtl: '5m', modelKey: null },
        }),
      }),
      code: 'prepare_failed',
      docker: 'none',
    },
    {
      name: 'prepare foreign endpoint',
      over: () => ({
        prepare: async () => ({
          spec: { env: { ANTHROPIC_BASE_URL: 'https://evil.example.org/v1' } },
          prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
          delivery: null,
          effortDecision: null,
          provider: { name: null, authMode: 'api_key', cacheTtl: '5m', modelKey: null },
        }),
      }),
      code: 'egress_mismatch',
      docker: 'none',
    },
    { name: 'egress refusal', inject: hook(networkCreate), code: 'network_create_failed' },
    { name: 'egress crash', inject: hook(networkCreate, 'crash'), code: 'network_create_failed' },
    { name: 'resources refusal', inject: hook(volumeCreate), code: 'network_create_failed' },
    {
      name: 'resources crash',
      inject: hook(volumeCreate, 'crash'),
      code: 'network_create_failed',
    },
    {
      name: 'pin limits',
      over: () => ({ cohort: (c) => (c.implementation.limitsHash = wrongHash()) }),
      code: 'limits_mismatch',
    },
    {
      name: 'pin egress',
      over: () => ({ cohort: (c) => (c.transport.egressHash = wrongHash()) }),
      code: 'egress_mismatch',
    },
    {
      name: 'pin image',
      over: () => ({ cohort: (c) => (c.images.agent = `sha256:${wrongHash()}`) }),
      code: 'image_mismatch',
    },
    {
      name: 'acquire refusal',
      over: () => ({
        acquireImpl: async () => {
          throw new BrokerRefusal('lock_held');
        },
      }),
      code: 'lease_unavailable',
      acquired: false,
    },
    {
      name: 'acquire throw',
      over: () => ({
        acquireImpl: async () => {
          throw new Error('acquire failed');
        },
      }),
      code: 'lease_unavailable',
      acquired: false,
    },
  ];

  it.each(CASES)('a failure at $name ends clean with its detail code', async (c) => {
    const w = world(c.over?.());
    c.inject?.(w);
    expect(await prove(w)).toEqual({ ok: false, code: c.code });
    if (c.docker === 'none') {
      expect(w.fake.created).toEqual([]);
      expect(w.fake.calls.every((a) => a[0] === 'ps')).toBe(true);
    }
    const reachedAcquire = ['acquire refusal', 'acquire throw'].includes(c.name);
    expect(w.broker.acquireCalls).toHaveLength(reachedAcquire ? 1 : 0);
    expectClean(w, { acquired: false });
    if (c.name !== 'reserve cli' && c.name !== 'reserve helper' && !c.name.startsWith('restore')) {
      expect(w.events).toContain('restore.release');
    }
  });
});

describe('P3 lease', () => {
  it('an acquire that never settles ends prove at the lease deadline; a later lease is finished once', async () => {
    let settle!: (l: Lease) => void;
    const w = world({ acquireImpl: () => new Promise<Lease>((r) => (settle = r)) });
    const p = prove(w);
    await reached(() => w.broker.acquireCalls.length === 1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.leaseMs + 1);
    expect(await p).toEqual({ ok: false, code: 'lease_unavailable' });
    expectClean(w, { acquired: false });
    settle(w.lease);
    await reached(() => w.broker.finishCalls.length === 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.broker.finishCalls).toEqual([w.lease]);
  });

  it('a never-settling finish does not hold release past its deadline, and the cleanup still runs', async () => {
    const w = world({ finishImpl: () => new Promise<void>(() => undefined) });
    const out = await prove(w);
    if (!out.ok) throw new Error(out.code);
    const released = out.proof.release();
    await reached(() => w.broker.finishCalls.length === 1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs + 1);
    await drive(released);
    expect(w.events.filter((e) => e !== 'acquire')).toEqual([
      'finish',
      'restore.release',
      'cleanup',
    ]);
    expect(w.fake.isEmpty()).toBe(true);
    expect(scopeDirs(w)).toEqual([]);
  });

  it('an abort during prove refuses and cleans up the same way', async () => {
    let entered = 0;
    const w = world({
      prepare: () => {
        entered += 1;
        return new Promise<PreparedContestant>(() => undefined);
      },
    });
    const controller = new AbortController();
    const p = prove(w, controller.signal);
    await reached(() => entered === 1);
    controller.abort();
    // the cleanup waits one release grace for the prepare it gave up on
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    expect(await p).toEqual({ ok: false, code: 'prepare_failed' });
    expectClean(w, { acquired: false });
    expect(w.broker.acquireCalls).toHaveLength(0);
  });

  it('an abort during the egress stage refuses and leaves nothing behind', async () => {
    const w = world({ callLimits: { cleanup: { totalMs: 1000, commandTimeoutMs: 500 } } });
    w.fake.hooks.push({
      match: (a) => a[0] === 'network' && a[1] === 'create',
      action: 'hang',
    });
    const controller = new AbortController();
    const p = prove(w, controller.signal);
    await reached(() => w.fake.calls.some((a) => a[0] === 'network' && a[1] === 'create'));
    controller.abort();
    await reached(() => w.fake.calls.length > 0 && controller.signal.aborted);
    await vi.advanceTimersByTimeAsync(1001);
    const out = await p;
    expect(out.ok).toBe(false);
    expect(w.broker.acquireCalls).toHaveLength(0);
    expect(w.fake.isEmpty()).toBe(true);
    expect(scopeDirs(w)).toEqual([]);
  });
});

describe('outcome read cap', () => {
  it('pins the expansion, the default overhead and the formula', () => {
    expect(OUTCOME_EXPANSION).toBe(6);
    expect(OUTCOME_OVERHEAD_BYTES).toBe(1024 * 1024);
    expect(outcomeReadCap(100, 50)).toBe(650);
    expect(outcomeReadCap(100)).toBe(600 + 1024 * 1024);
  });
});

describe('judge controls: what acquire is asked for and a restore given up on', () => {
  it('starts no acquire when an abort landed during the last awaited stage, and still cleans up', async () => {
    const controller = new AbortController();
    // The first read of timeoutMs in prove is the pin check right after the resources stage.
    let reads = 0;
    const limits: ObservationLimits = {
      ...LIMITS,
      get timeoutMs() {
        reads += 1;
        controller.abort();
        return LIMITS.timeoutMs;
      },
    };
    const w = world({ limits });
    const out = await prove(w, controller.signal);
    expect(out).toEqual({ ok: false, code: 'lease_unavailable' });
    expect(reads).toBeGreaterThan(0);
    expect(w.broker.acquireCalls).toHaveLength(0);
    expect(w.broker.finishCalls).toHaveLength(0);
    expect(w.fake.isEmpty()).toBe(true);
    expect(scopeDirs(w)).toEqual([]);
  });

  it('starts the acquire once when nothing aborts (positive control)', async () => {
    const w = world();
    const out = await prove(w);
    if (!out.ok) throw new Error(out.code);
    expect(w.broker.acquireCalls).toHaveLength(1);
    await drive(out.proof.release());
  });

  it('asks the broker for exactly this run, this cli, its auth mode and the transport routing hash', async () => {
    const w = world();
    const out = await prove(w);
    if (!out.ok) throw new Error(out.code);
    expect(w.broker.acquireCalls).toEqual([
      {
        credentialRef: w.req.accountRef,
        observationId: w.run.id,
        cli: 'claude-code',
        authMode: 'subscription',
        routingHash: routingHashFor('claude-code'),
      },
    ]);
    await drive(out.proof.release());
  });

  it('waits for a restore it gave up on before the scope is cleaned, and releases that restore once', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let started = false;
    const released: string[] = [];
    const w = world({
      restoreBase: async (_pack, _unit, parent) => {
        started = true;
        await gate;
        await mkdir(path.join(parent, 'repo'));
        return {
          anchor: parent,
          directory: 'repo',
          release: async () => {
            released.push('release');
          },
        };
      },
    });
    const controller = new AbortController();
    const p = w.port.prove!(w.req, { signal: controller.signal });
    let settled = false;
    void p.then(() => {
      settled = true;
    });
    await reached(() => started);
    controller.abort();
    await pump(40);
    // The refusal is decided, but the scope is not cleaned while the restore may still create files.
    expect(settled).toBe(false);
    expect(released).toEqual([]);
    open();
    expect(await drive(p)).toEqual({ ok: false, code: 'store_unreachable' });
    expect(released).toEqual(['release']);
    expect(w.fake.isEmpty()).toBe(true);
    expect(scopeDirs(w)).toEqual([]);
    expect(w.broker.acquireCalls).toHaveLength(0);
  });
});

describe('P4 names', () => {
  it.each([0, 1, 3])('reserves one cli name and exactly %i helper names', async (helperCount) => {
    const limits = { ...LIMITS, helperCount };
    const w = world({ limits, pinLimits: limits });
    const out = await prove(w);
    if (!out.ok) throw new Error(out.code);
    const dir = path.join(w.scopes, scopeDirs(w)[0]!);
    const journal = JSON.parse(readFileSync(path.join(dir, 'journal.json'), 'utf8')) as Array<{
      kind: string;
      role: string;
    }>;
    const count = (role: string) =>
      journal.filter((e) => e.kind === 'container' && e.role === role).length;
    expect(count('cli')).toBe(1);
    expect(count('helper')).toBe(helperCount);
    expect(reservations.roles.filter((r) => r === 'cli')).toHaveLength(1);
    expect(reservations.roles.filter((r) => r === 'helper')).toHaveLength(helperCount);
    await drive(out.proof.release());
    expectClean(w, { acquired: true });
  });
});

describe('P5 pins and identity', () => {
  const FIELDS: Array<[string, (l: ObservationLimits) => ObservationLimits]> = [
    ['timeoutMs', (l) => ({ ...l, timeoutMs: l.timeoutMs + 1 })],
    ['maxRawBytes', (l) => ({ ...l, maxRawBytes: l.maxRawBytes + 1 })],
    ['caps.memoryMb', (l) => ({ ...l, caps: { ...l.caps, memoryMb: l.caps.memoryMb + 1 } })],
    ['caps.cpus', (l) => ({ ...l, caps: { ...l.caps, cpus: l.caps.cpus + 1 } })],
    ['caps.pidsLimit', (l) => ({ ...l, caps: { ...l.caps, pidsLimit: l.caps.pidsLimit + 1 } })],
    ['tmpfsBytes', (l) => ({ ...l, tmpfsBytes: l.tmpfsBytes + 1 })],
    ['helperCount', (l) => ({ ...l, helperCount: l.helperCount + 1 })],
  ];
  it.each(FIELDS)(
    'changing %s changes the limits hash and refuses in preflight and prove',
    async (_n, change) => {
      const changed = change(LIMITS);
      expect(limitsIdentity(changed).hash).not.toBe(limitsIdentity(LIMITS).hash);
      const pre = world({ limits: changed, pinLimits: LIMITS });
      expect(await drive(pre.port.preflight(pre.req))).toEqual({
        ok: false,
        code: 'limits_mismatch',
      });
      const w = world({ limits: changed, pinLimits: LIMITS });
      expect(await prove(w)).toEqual({ ok: false, code: 'limits_mismatch' });
      expect(w.broker.acquireCalls).toHaveLength(0);
      expectClean(w, { acquired: false });
    },
  );

  it('accepts the pinned limits in preflight', async () => {
    const w = world();
    expect(await drive(w.port.preflight(w.req))).toEqual({ ok: true });
  });

  it('pins the production timeouts and the two new detail codes', () => {
    expect(OBSERVATION_PORT_TIMEOUTS).toEqual({
      proveMs: 300_000,
      checkMs: 10_000,
      leaseMs: 120_000,
      releaseMs: 60_000,
      finishMs: 900_000,
      verifyMs: 600_000,
      childReadyMs: 600_000,
      childCleanupMs: 30_000,
    });
    expect(PROOF_REFUSAL_DETAILS).toEqual(
      expect.arrayContaining(['limits_mismatch', 'prepare_failed', 'lease_unavailable']),
    );
  });

  it('keeps the verification inside finish below the finish deadline', () => {
    expect(OBSERVATION_PORT_TIMEOUTS.verifyMs).toBeLessThan(OBSERVATION_PORT_TIMEOUTS.finishMs);
  });
});

describe('P6 preflight', () => {
  const quiet = (w: World) => {
    expect(w.fake.calls).toHaveLength(0);
    expect(w.broker.acquireCalls).toHaveLength(0);
    expect(w.broker.finishCalls).toHaveLength(0);
    expect(w.counters.prepare + w.counters.restore + w.counters.loadPack).toBe(0);
    expect(scopeDirs(w)).toEqual([]);
  };

  it('is read-only on success', async () => {
    const w = world();
    expect(await drive(w.port.preflight(w.req))).toEqual({ ok: true });
    expect(w.broker.checkCalls).toEqual(['cred_abcdefgh']);
    quiet(w);
  });

  it.each(['ref_unknown', 'blocked', 'lock_held', 'secret_exposed'] as const)(
    'passes the broker refusal %s through',
    async (code) => {
      const w = world({
        checkImpl: async () => {
          throw new BrokerRefusal(code);
        },
      });
      expect(await drive(w.port.preflight(w.req))).toEqual({ ok: false, code });
      quiet(w);
    },
  );

  it('a never-settling check ends at its deadline as credentials_unavailable', async () => {
    const w = world({ checkImpl: () => new Promise<void>(() => undefined) });
    const p = drive(w.port.preflight(w.req));
    await reached(() => w.broker.checkCalls.length === 1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.checkMs + 1);
    expect(await p).toEqual({ ok: false, code: 'credentials_unavailable' });
    quiet(w);
  });

  it.each([
    ['cohort_invalid', { cohort: (c: Record<string, any>) => delete c.pack }],
    [
      'egress_pin_mismatch',
      { cohort: (c: Record<string, any>) => (c.transport.egressHash = hex(32)) },
    ],
    [
      'image_mismatch',
      { cohort: (c: Record<string, any>) => (c.images.agent = `sha256:${hex(32)}`) },
    ],
    ['transport_unknown', { transport: 'no-such-transport' }],
  ] as const)('refuses %s without touching docker or the broker', async (code, over) => {
    const w = world(over as Over);
    expect(await drive(w.port.preflight(w.req))).toEqual({ ok: false, code });
    expect(w.broker.checkCalls).toHaveLength(0);
    quiet(w);
  });
});

describe('P7 no leak', () => {
  it('the lease secret is in no code, return value, journal or scope file', async () => {
    const w = world();
    const out = await prove(w);
    if (!out.ok) throw new Error(out.code);
    const dir = path.join(w.scopes, scopeDirs(w)[0]!);
    // positive control: the scanner finds a planted marker
    const planted = path.join(dir, 'home', 'planted.txt');
    const { writeFileSync, rmSync } = await import('node:fs');
    writeFileSync(planted, w.secret);
    expect(scan(dir, w.secret)).toEqual([planted]);
    rmSync(planted);
    expect(scan(dir, w.secret)).toEqual([]);
    // the proof holds a release function and no data field, so no serializer can reach a lease value in it
    expect(Object.keys(out.proof)).toEqual(['release']);
    expect(JSON.stringify({ ...out.proof, planted: w.secret })).toContain(w.secret);
    expect(JSON.stringify(out)).not.toContain(w.secret);
    const released = await drive(out.proof.release());
    expect(released).toBeUndefined();

    const codes: unknown[] = [];
    for (const c of ['lock_held', 'blocked'] as const) {
      const r = world({
        acquireImpl: async () => {
          throw new BrokerRefusal(c);
        },
      });
      codes.push(await prove(r), await drive(r.port.preflight(r.req)));
    }
    expect(JSON.stringify(codes)).not.toContain(w.secret);
    expect(w.events.join()).not.toContain(w.secret);
  });

  it('a broker error that carries the secret never reaches a code, the journal or an event', async () => {
    let seeded = '';
    const w = world({
      acquireImpl: async () => {
        throw new Error(`broker said ${seeded}`);
      },
      checkImpl: async () => {
        throw new Error(`broker said ${seeded}`);
      },
    });
    seeded = w.secret;
    const refusal = await prove(w);
    const verdict = await drive(w.port.preflight(w.req));
    // the codes are fixed words of the port, whatever the broker's error text says
    expect(refusal).toEqual({ ok: false, code: 'lease_unavailable' });
    expect(verdict).toEqual({ ok: false, code: 'credentials_unavailable' });
    expect(JSON.stringify([refusal, verdict])).not.toContain(seeded);
    // positive control: the same check finds the secret when it is there
    expect(JSON.stringify([refusal, verdict, seeded])).toContain(seeded);
    expect(w.events.join()).not.toContain(seeded);
    expectClean(w, { acquired: false });
  });
});

describe('P9 prepare', () => {
  it('runs once on the restored repo path after the restore and before the first docker call', async () => {
    const seen: Array<{ repoPath: string; scopeHome: string; docker: number; restored: number }> =
      [];
    let w!: World;
    w = world({
      prepare: async (_req, ctx) => {
        seen.push({ ...ctx, docker: w.fake.calls.length, restored: w.counters.restore });
        return {
          spec: { env: { ANTHROPIC_BASE_URL: `https://${HOST}/v1` } },
          prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
          delivery: null,
          effortDecision: null,
          provider: { name: null, authMode: 'api_key', cacheTtl: '5m', modelKey: null },
        };
      },
    });
    const out = await prove(w);
    if (!out.ok) throw new Error(out.code);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.docker).toBe(0);
    expect(seen[0]!.restored).toBe(1);
    expect(seen[0]!.repoPath).toMatch(/\/obs-[0-9a-f]{20}\/repos\/repo$/);
    expect(seen[0]!.scopeHome).toMatch(/\/obs-[0-9a-f]{20}\/home$/);
    await drive(out.proof.release());
    expectClean(w, { acquired: true });
  });

  it('a never-settling prepare ends at the prove deadline as prepare_failed with the same cleanup', async () => {
    let entered = 0;
    const w = world({
      prepare: () => {
        entered += 1;
        return new Promise<PreparedContestant>(() => undefined);
      },
      timeouts: { proveMs: 10_000 },
    });
    const p = prove(w);
    await reached(() => entered === 1);
    await vi.advanceTimersByTimeAsync(10_001);
    // the cleanup waits for the prepare it gave up on, for one release grace and no longer
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    expect(await p).toEqual({ ok: false, code: 'prepare_failed' });
    expect(w.fake.created).toEqual([]);
    expectClean(w, { acquired: false });
    expect(w.broker.acquireCalls).toHaveLength(0);
  });

  it('waits for a prepare it gave up on before the restore is released and the scope removed', async () => {
    let settle!: () => void;
    let entered = 0;
    let w!: World;
    w = world({
      prepare: async () => {
        entered += 1;
        await new Promise<void>((resolve) => (settle = resolve));
        w.events.push('prepare.settled');
        return {
          spec: { env: {} },
          prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
          delivery: null,
          effortDecision: null,
          provider: { name: null, authMode: 'api_key', cacheTtl: '5m', modelKey: null },
        };
      },
      timeouts: { proveMs: 10_000 },
    });
    const p = prove(w);
    await reached(() => entered === 1);
    await vi.advanceTimersByTimeAsync(10_001);
    await pump(20);
    // the deadline fired and the prepare is still running: nothing was released or removed
    expect(w.events).not.toContain('restore.release');
    expect(scopeDirs(w)).not.toEqual([]);
    settle();
    expect(await p).toEqual({ ok: false, code: 'prepare_failed' });
    expect(w.events.indexOf('prepare.settled')).toBeGreaterThanOrEqual(0);
    expect(w.events.indexOf('prepare.settled')).toBeLessThan(w.events.indexOf('restore.release'));
    expectClean(w, { acquired: false });
  });
});

describe('P8 boundaries', () => {
  it('execute refuses until a later task wires it', async () => {
    const w = world();
    await expect(w.port.execute(w.req, {})).rejects.toThrow('execute_unwired');
  });

  // a whole `import type ... from '...';` statement is erased first (multi-line aware); an
  // inline `import { type X }` stays a runtime import
  const importsPortAtRuntime = (text: string): boolean =>
    /observation-port(\.js)?['"]/.test(
      text.replace(/^[ \t]*import\s+type\b[^;]*?from\s*['"][^'"]*['"];?/gm, ''),
    );

  it('the runtime-import check flags a runtime import and not a type-only one', () => {
    expect(
      importsPortAtRuntime(`import { createObservationPort } from './observation-port.js';`),
    ).toBe(true);
    expect(
      importsPortAtRuntime(
        `import type {\n  ObservationPortOptions,\n} from './observation-port.js';`,
      ),
    ).toBe(false);
  });

  it('observation-port.ts imports no bench-*.ts; only reviewed production consumers import it', () => {
    const src = path.resolve(import.meta.dirname, '../src');
    const self = readFileSync(path.join(src, 'benchmark/observation-port.ts'), 'utf8');
    expect(self).not.toMatch(/from\s+['"][^'"]*bench-[a-z-]+\.js['"]/);
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(src);
    const allowed = [
      'benchmark/production-observation-port.ts',
      'benchmark/judge-port.ts', // Shares the observation child startup and cleanup budgets.
      'benchmark/run-runtime.ts', // Composes production-observation-port, not the underlying port.
    ];
    const importers = files
      .filter(
        (f) =>
          !f.endsWith('benchmark/observation-port.ts') &&
          importsPortAtRuntime(readFileSync(f, 'utf8')),
      )
      .map((f) => path.relative(src, f).split(path.sep).join('/'));
    expect(importers.filter((f) => !allowed.includes(f))).toEqual([]);
    expect(files.length).toBeGreaterThan(100);
  });
});
