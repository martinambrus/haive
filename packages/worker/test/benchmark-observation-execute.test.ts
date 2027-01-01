import { CohortRefusal } from '../src/benchmark/cohort.js';
import { ChildLaunchError } from '../src/benchmark/isolated-runtime.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LivePriceRow } from '@haive/shared';
import type { Pack } from '@haive/module-benchmarks/contracts';
import type { ExperimentRow, RunRow } from '@haive/module-benchmarks/store';
import { runResultSchema } from '@haive/module-benchmarks/contracts';
import { BenchmarkStoreError } from '@haive/module-benchmarks/store';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import type { Lease } from '../src/benchmark/credential-broker.js';
import {
  CHILD_RESULT_KIND,
  encodeRunFrame,
  parseRunFrameLine,
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import type { ProbeCheck } from '../src/benchmark/egress-probe.js';
import type { ProbeRunner } from '../src/benchmark/egress-probe-runner.js';
import { outcomeDocument } from '../src/benchmark/observation-executor.js';
import { limitsIdentity, type ObservationLimits } from '../src/benchmark/observation-limits.js';
import { OutcomeInvalidError, parseOutcomeDocument } from '../src/benchmark/observation-outcome.js';
import {
  createObservationPort,
  outcomeReadCap,
  type ObservationPortOptions,
  type PreparedContestant,
} from '../src/benchmark/observation-port.js';
import { ownershipLabels, type ResourceJournal } from '../src/benchmark/resource-owner.js';
import { RunJournal } from '../src/benchmark/run-journal.js';
import {
  runSlot,
  type ObservationEvidence,
  type ObservationRequest,
  type RunDeps,
  type RunStore,
} from '../src/benchmark/run.js';
import type { ExecutionOutcome } from '../src/queues/cli-exec/invocation-contracts.js';
import { SANDBOX_WORKDIR } from '../src/sandbox/sandbox-runner.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import { settle } from '../src/benchmark/settlement.js';
import { resolveTransportPolicy } from '../src/cli-adapters/transport-policy.js';
import { verifyDeliveredPolicy } from '../src/queues/cli-exec/transport-policy-verify.js';
import { chooseLivePrice } from '../src/queues/cli-exec/invocation-cost.js';
import {
  makeCohort,
  makePack,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';
import { drive, pump, reached } from './support/real-io.js';

const readHook = vi.hoisted(() => ({
  hang: null as null | { started: boolean; release?: () => void },
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...actual,
    readFileNoFollow: ((...args: Parameters<typeof actual.readFileNoFollow>) => {
      const h = readHook.hang;
      if (h && !h.started && String(args[1]).endsWith('raw.bin')) {
        h.started = true;
        return new Promise((resolve, reject) => {
          h.release = () => void actual.readFileNoFollow(...args).then(resolve, reject);
        });
      }
      return actual.readFileNoFollow(...args);
    }) as typeof actual.readFileNoFollow,
  };
});

const log = vi.hoisted(() => ({
  events: [] as string[],
  created: [] as Array<[string, string]>,
  cleaned: [] as unknown[],
}));
vi.mock('../src/benchmark/resource-owner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/benchmark/resource-owner.js')>();
  return {
    ...actual,
    containerReservations: (journal: ResourceJournal) => {
      const real = actual.containerReservations(journal);
      return {
        ...real,
        created(name: string, id: string) {
          log.created.push([name, id]);
          log.events.push('fed');
          real.created(name, id);
        },
        cleaned(evidence: never) {
          log.cleaned.push(evidence);
          real.cleaned(evidence);
        },
      };
    },
  };
});

const hex = (n = 16) => randomBytes(n).toString('hex');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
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
const TIMEOUTS = {
  proveMs: 3_600_000,
  checkMs: 7_000,
  leaseMs: 5_000,
  releaseMs: 4_000,
  finishMs: 4_000,
  verifyMs: 2_500,
  childReadyMs: 1_000,
  childCleanupMs: 500,
};
/** The run window, which starts when the child is ready. */
const DEADLINE = LIMITS.timeoutMs + TIMEOUTS.releaseMs;
/** The outer bound: startup, run window and cleanup. */
const SPAN = TIMEOUTS.childReadyMs + DEADLINE + TIMEOUTS.childCleanupMs;
const GOOD_LOG =
  [
    `1700000000.100 172.30.1.5 CONNECT ${HOST}:443 200 TCP_TUNNEL`,
    '1700000000.200 172.30.1.5 CONNECT example.com:443 403 TCP_TUNNEL',
  ].join('\n') + '\n';
const MODEL = 'claude-sonnet-5';

beforeEach(() => {
  vi.useFakeTimers();
  log.events = [];
  log.created = [];
  log.cleaned = [];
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

// ---- a representative child outcome ----
const rawFrames = () => [
  {
    stream: 'stdout' as const,
    bytes: Buffer.from(
      JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '2.1.0' }) +
        '\nthe model said hello\n',
    ),
  },
  { stream: 'stderr' as const, bytes: Buffer.from('a warning\n') },
];
function repOutcome(): {
  outcome: ExecutionOutcome;
  evidence: NonNullable<ExecutionOutcome['evidence']>;
} {
  const frames = rawFrames();
  const evidence = {
    raw: {
      frames,
      retainedBytes: frames.reduce((n, f) => n + f.bytes.length, 0),
      observedBytes: frames.reduce((n, f) => n + f.bytes.length, 0),
      complete: true,
    },
    termination: { cause: 'exit' as const, phase: 'after-create' as const },
    send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
    models: [{ channel: 'served' as const, model: MODEL, source: 'stream-json' as const }],
    cleanup: { status: 'verified-absent' as const },
    cleanupChecks: [],
    cleanupFailures: [],
  };
  const outcome = {
    exitCode: 0,
    rawOutput: 'answer',
    errorMessage: null,
    tokenUsage: {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cacheReadTokens: 10,
      cacheCreationTokens: 5,
    },
    modelIdentity: {
      requested: MODEL,
      served: MODEL,
      billed: [],
      source: 'stream-json',
      match: 'exact',
    },
    toolUsage: {
      source: 'stream',
      coverage: 'full',
      tools: { Read: 2 },
      mcp: [],
      subagents: [],
      skills: { invoked: [], read: [] },
      agents: { assigned: [], read: [] },
      loaded: null,
    },
    evidence,
  } as unknown as ExecutionOutcome;
  return { outcome, evidence };
}

const digest = (b: Buffer | string) => {
  const bytes = typeof b === 'string' ? Buffer.from(b) : b;
  return { bytes: bytes.length, sha256: sha(bytes) };
};

interface OutOpts {
  outcome?: ExecutionOutcome;
  raw?: Buffer;
  /** The outcome document the child writes and digests, in place of the real one. */
  doc?: string;
  /** Bytes put on disk in place of the digested ones (same or different length). */
  onDisk?: { raw?: Buffer; doc?: string };
  link?: 'raw';
  skip?: 'outcome';
}
/** What the real child does: writes <scopeDir>/out/{raw.bin,outcome.json} and reports their digests. */
function executedFrame(scopeDir: string, names: RunFrame['names'], o: OutOpts = {}): ResultFrame {
  const outcome = o.outcome ?? repOutcome().outcome;
  const evidence = outcome.evidence!;
  const raw = o.raw ?? Buffer.concat(evidence.raw.frames.map((f) => f.bytes));
  const doc = o.doc ?? outcomeDocument(outcome, evidence);
  const out = path.join(scopeDir, 'out');
  mkdirSync(out, { mode: 0o700 });
  if (o.link === 'raw') {
    writeFileSync(path.join(scopeDir, 'elsewhere.bin'), raw);
    symlinkSync(path.join(scopeDir, 'elsewhere.bin'), path.join(out, 'raw.bin'));
  } else writeFileSync(path.join(out, 'raw.bin'), o.onDisk?.raw ?? raw, { mode: 0o600 });
  if (o.skip !== 'outcome') {
    writeFileSync(path.join(out, 'outcome.json'), o.onDisk?.doc ?? doc, { mode: 0o600 });
  }
  const id = hex(32);
  return {
    kind: CHILD_RESULT_KIND,
    status: 'executed',
    outcome: {
      exitCode: 0,
      termination: 'exit',
      rawComplete: true,
      files: { outcome: digest(doc), raw: digest(raw) },
    },
    created: [{ name: names.cli, id }],
    cleaned: [{ status: 'verified-absent', id, name: names.cli }],
  };
}
const refusedFrame = (
  names: RunFrame['names'],
  status: 'refused' | 'failed',
  code: string,
): ResultFrame => {
  const id = hex(32);
  return {
    kind: CHILD_RESULT_KIND,
    status,
    code,
    created: [{ name: names.cli, id }],
    cleaned: [{ status: 'verified-absent', id, name: names.cli }],
  };
};

function fakeLease(secret: string, seal: string = hex(24)): Lease {
  const volume = `haive-auth-${hex(6)}`;
  return {
    credentialRef: 'cred_abcdefgh',
    leaseId: 'lease-1',
    ownedVolumes: [volume],
    mounts: [{ source: volume, target: '/home/node/.claude', readOnly: false, kind: 'auth' }],
    delivery: () => ({
      env: Object.assign(Object.create(null), { [`TOK${'EN'}_VALUE`]: secret }),
      privateEnvNames: [`TOK${'EN'}_VALUE`],
    }),
    sealValues: () => [seal],
    toJSON: () => ({ leaseId: 'lease-1' }),
  } as unknown as Lease;
}

const FEED_ON = { autoUpdateEnabled: true, preferredFeed: null };
const priceRow = (source: LivePriceRow['source']): LivePriceRow => ({
  id: `row-${source}`,
  provider: 'claude-code',
  modelKey: MODEL,
  source,
  rates: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 } as never,
  effectiveFrom: new Date('2026-01-01'),
});

const lookupPrices =
  (rows: LivePriceRow[], gate = FEED_ON): NonNullable<ObservationPortOptions['priceLookup']> =>
  async () =>
    chooseLivePrice(rows, gate);

interface Over {
  transport?: string;
  versionStdout?: string;
  startStores?: ObservationPortOptions['startStores'];
  prepared?: (p: PreparedContestant) => PreparedContestant;
  priceLookup?: ObservationPortOptions['priceLookup'];
  finish?: ObservationPortOptions['finish'];
  withoutFinish?: boolean;
  /** Limits in place of LIMITS; the cohort pins their hash, so the port accepts them. */
  limits?: ObservationLimits;
  timeouts?: ObservationPortOptions['timeouts'];
  readLimits?: ObservationPortOptions['readLimits'];
  monotonic?: () => number;
  reportRunFrameSent?: boolean;
}

function world(over: Over = {}) {
  const secret = hex(24);
  const events: string[] = [];
  log.events = events;
  const root = tempDir('bench-exec-');
  const fake = new FakeEgressDocker();
  fake.addImage(GATEWAY);
  fake.logsOf = () => ({
    stdout: GOOD_LOG.replace(
      HOST,
      egressProfile(over.transport ?? 'claude-code').domains.find((d) => !d.startsWith('*'))!,
    ),
  });
  fake.attach = () => ({ stdout: over.versionStdout ?? '1.5.32\n' });
  const docker: ObservationPortOptions['docker'] = (args, o) => fake.port(args, o);
  const probe: ProbeRunner = async (run) => ({
    stdout: run.checks.map((c: ProbeCheck) => `${c.id}\t${outcomeOf(c)}`).join('\n') + '\n',
  });
  const cohort = makeCohort(makePack()) as Record<string, any>;
  cohort.images.agent = SANDBOX;
  cohort.transport.egressHash = allowlistIdentity(
    egressProfile(over.transport ?? 'claude-code'),
    GATEWAY,
  ).hash;
  const limits = over.limits ?? LIMITS;
  cohort.implementation.limitsHash = limitsIdentity(limits).hash;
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
    finishCalls: [] as Lease[],
    check: async () => undefined,
    acquire: async () => {
      events.push('acquire');
      return lease;
    },
    finish: async (l: Lease) => {
      broker.finishCalls.push(l);
      events.push('finish');
    },
  };
  const child = {
    calls: [] as Array<{
      frame: RunFrame;
      ctx: {
        signal: AbortSignal;
        scopeDir: string;
        deadlineMs: number;
        readyMs: number;
        cleanupMs: number;
      };
    }>,
    impl: async (
      frame: RunFrame,
      ctx: Parameters<NonNullable<ObservationPortOptions['runChild']>>[1],
    ): Promise<ResultFrame> => executedFrame(ctx.scopeDir, frame.names),
  };
  const prepared = (): PreparedContestant => ({
    spec: { command: 'claude', args: ['-p'], env: {} },
    prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
    delivery: Buffer.from('d'),
    effortDecision: { level: 'high', source: 'step' } as never,
    provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', modelKey: MODEL },
  });
  const finishArg = { calls: [] as unknown[] };
  const options: ObservationPortOptions = {
    artifactRoot: root,
    liveInstallId: 'live_a',
    transport: over.transport ?? 'claude-code',
    docker,
    broker: broker as never,
    gatewayImageId: GATEWAY,
    sandboxImage: SANDBOX,
    limits,
    callLimits: { sleep: async () => undefined },
    probe,
    loadPack: async () => ({}) as Pack,
    prepare: async () => (over.prepared ? over.prepared(prepared()) : prepared()),
    restoreBase: async (_pack, _unit, parent) => {
      await mkdir(path.join(parent, 'repo'));
      return {
        anchor: parent,
        directory: 'repo',
        release: async () => {
          events.push('restore.release');
        },
      };
    },
    timeouts: { ...TIMEOUTS, ...over.timeouts },
    readLimits: over.readLimits,
    monotonic: over.monotonic,
    runChild: (frame, ctx) => {
      child.calls.push({ frame, ctx });
      if (over.reportRunFrameSent !== false) ctx.onRunFrameSent();
      return child.impl(frame, ctx);
    },
    priceLookup: over.priceLookup,
    startStores: over.startStores,
    finish: over.withoutFinish
      ? undefined
      : (over.finish ??
        (async (...args) => {
          finishArg.calls.push(args);
          return {};
        })),
  };
  const port = createObservationPort(options);
  return {
    secret,
    events,
    root,
    scopes: path.join(root, 'scopes'),
    fake,
    broker,
    lease,
    req,
    port,
    child,
    finishArg,
    options,
  };
}
type World = ReturnType<typeof world>;

async function proven(w: World) {
  const out = await drive(w.port.prove!(w.req, {}));
  if (!out.ok) throw new Error(`prove refused: ${out.code}`);
  // The scope's own gateway was fed during prove; only the child's records are of interest.
  log.created = [];
  log.cleaned = [];
  return out.proof;
}
const settled = <T>(p: Promise<T>) =>
  p.then(
    (v) => ({ v }),
    (e: Error) => ({ e }),
  );
const scopeDir = (w: World): string => {
  const [name] = readdirSync(w.scopes);
  return path.join(w.scopes, name!);
};
const journalNames = (w: World, role: string): string[] =>
  (
    JSON.parse(readFileSync(path.join(scopeDir(w), 'journal.json'), 'utf8')) as Array<{
      kind: string;
      name: string;
      role: string;
    }>
  )
    .filter((e) => e.kind === 'container' && e.role === role)
    .map((e) => e.name);
async function run(w: World): Promise<ObservationEvidence> {
  const proof = await proven(w);
  const ev = await drive(w.port.execute(w.req, { proof }));
  await drive(proof.release());
  return ev;
}
async function thrown(w: World): Promise<string> {
  const proof = await proven(w);
  const r = await drive(settled(w.port.execute(w.req, { proof })));
  await drive(proof.release());
  if (!('e' in r)) throw new Error('execute did not throw');
  return r.e.message;
}

const text = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && (x as { type?: string }).type === 'Buffer'
      ? Buffer.from((x as { data: number[] }).data).toString('utf8')
      : x,
  );
const leaks = (v: unknown, secret: string): boolean => {
  const s = text(v);
  return s.includes(secret) || s.includes(JSON.stringify(secret).slice(1, -1));
};

describe('T891 file-login seal', () => {
  it("the frame carries the lease's seal values, outside the lease env", async () => {
    const w = world();
    await run(w);
    const { frame } = w.child.calls[0]!;
    expect(frame.leaseSeal).toEqual(w.lease.sealValues());
    expect(frame.leaseSeal).toHaveLength(1);
    expect(leaks(frame.leaseEnv, frame.leaseSeal[0]!)).toBe(false);
    expect(frame.leaseSealRead).toBeNull();
  });

  it('a file login names the file and its own container for the read after the run', async () => {
    const w = world();
    Object.assign(w.lease, { sealFile: 'auth.json' });
    await run(w);
    const { frame } = w.child.calls[0]!;
    expect(frame.leaseSealRead).toEqual({ file: 'auth.json', name: expect.any(String) });
    expect([frame.names.cli, ...frame.names.helpers]).not.toContain(frame.leaseSealRead!.name);
  });
});

describe('T867 G3 prereq E: observed contestant CLI version', () => {
  const pinned = '2.1.348';
  const stamp = resolveTransportPolicy(
    'claude-code',
    { model: MODEL, effort: 'high', nativeWebDenied: true, toolsOff: false, mcp: 'inherit' },
    { command: 'claude', effortScale: { values: ['high'], max: 'high' } },
  ).stamp;
  const delivered = {
    command: 'claude',
    args: stamp.expected.groups.flatMap((g) => [g.flag, ...g.values]),
    env: stamp.expected.env,
    files: [],
  };
  const policy = verifyDeliveredPolicy(stamp, delivered);

  function streamed(version: string | null): ExecutionOutcome {
    const outcome = repOutcome().outcome;
    const lines = [
      ...(version === null
        ? []
        : [JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: version })]),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'answer' }] },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'answer' }),
    ];
    const bytes = Buffer.from(lines.join('\n') + '\n');
    // Split the init across frames, as a real pipe may; rawOutput remains only the answer.
    outcome.evidence!.raw = {
      frames: [
        { stream: 'stdout', bytes: bytes.subarray(0, 17) },
        { stream: 'stdout', bytes: bytes.subarray(17) },
      ],
      retainedBytes: bytes.length,
      observedBytes: bytes.length,
      complete: true,
    };
    outcome.transportPolicy = policy;
    return outcome;
  }

  function productionWorld(version: string | null) {
    const w = world();
    const outcome = streamed(version);
    w.child.impl = async (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, { outcome });
    return w;
  }

  function settlement(observed: ObservationEvidence) {
    return settle({
      ...observed,
      dispatchedAt: new Date(0).toISOString(),
      endedAt: new Date(1).toISOString(),
      durationMs: 1,
      controllerLost: false,
      cancelRequested: false,
      requested: { model: MODEL, version: pinned, effort: 'high' },
      secretRefused: false,
      artifact: { ref: null, preApplyHash: null, postApplyHash: null },
      touchedTests: [],
      postModelFailure: null,
    });
  }

  it.each([
    ['matching init', pinned, []],
    ['different init', '2.1.349', ['version_mismatch']],
    ['missing init', null, ['environment_unverifiable']],
  ] as const)(
    '%s settles with exactly the expected exclusions',
    async (_name, version, exclusions) => {
      const observed = await run(productionWorld(version));
      const result = settlement(observed);
      expect(result.outcome).toBe('succeeded');
      expect(result.exclusions).toEqual(exclusions);
    },
  );

  it('the production port carries the version from the child stream into evidence', async () => {
    const w = productionWorld(pinned);
    const observed = await run(w);
    expect(w.child.calls).toHaveLength(1);
    expect(observed.outcome?.rawOutput).toBe('answer');
    expect(observed.observedCliVersion).toBe(pinned);
  });

  it.each([
    ['interleaved stderr', 'between', pinned],
    ['a stderr init before the stdout init', 'before', pinned],
    ['a stderr-only init', 'only', null],
  ] as const)('stdout-only version evidence ignores %s', async (_name, placement, expected) => {
    const outcome = streamed(placement === 'only' ? null : pinned);
    const raw = outcome.evidence!.raw;
    const stderr = {
      stream: 'stderr' as const,
      bytes: Buffer.from(
        placement === 'between'
          ? 'a warning\n'
          : JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '9.9.9' }) +
              '\n',
      ),
    };
    raw.frames.splice(placement === 'between' ? 1 : 0, 0, stderr);
    raw.retainedBytes += stderr.bytes.length;
    raw.observedBytes += stderr.bytes.length;
    const w = world();
    w.child.impl = async (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, { outcome });
    const observed = await run(w);
    expect(observed.observedCliVersion).toBe(expected);
    expect(settlement(observed).exclusions).toEqual(
      expected === null ? ['environment_unverifiable'] : [],
    );
  });

  it('policy, coverage and cleanup leave the production-shaped outcome eligible', async () => {
    const observed = await run(productionWorld(pinned));
    // Isolate every non-version gate, even on the unchanged code that drops the version.
    observed.observedCliVersion = pinned;
    expect(observed.outcome?.transportPolicy?.enforcement).toBe('verified');
    expect(observed.outcome?.toolUsage).toMatchObject({ source: 'stream', coverage: 'full' });
    expect(observed.outcome?.evidence).toMatchObject({
      cleanup: { status: 'verified-absent' },
      cleanupFailures: [],
    });
    expect(settlement(observed).exclusions).toEqual([]);

    const noPolicy = structuredClone(observed);
    delete noPolicy.outcome!.transportPolicy;
    expect(settlement(noPolicy).exclusions).toEqual([]); // Full stream coverage suffices.
    noPolicy.outcome!.toolUsage!.coverage = 'partial';
    expect(settlement(noPolicy).exclusions).toEqual(['environment_unverifiable']);

    const unverified = structuredClone(observed);
    unverified.outcome!.transportPolicy!.enforcement = 'unverifiable';
    expect(settlement(unverified).exclusions).toEqual(['environment_unverifiable']);

    const cleanup = structuredClone(observed);
    cleanup.outcome!.evidence!.cleanup = { status: 'failed' };
    expect(settlement(cleanup).outcome).toBe('unknown');
    expect(settlement(cleanup).exclusions).toEqual(['environment_unverifiable']);

    const cleanupFailure = structuredClone(observed);
    cleanupFailure.outcome!.evidence!.cleanupFailures.push('runtime-cleanup');
    expect(settlement(cleanupFailure).exclusions).toEqual(['environment_unverifiable']);
  });

  it('Codex app-server binaryVersion already satisfies the version pin', async () => {
    const observed = await run(productionWorld(null));
    observed.outcome!.codexAppServer = { binaryVersion: pinned, failure: null };
    expect(settlement(observed).exclusions).toEqual([]);
    observed.outcome!.codexAppServer.binaryVersion = '2.1.349';
    expect(settlement(observed).exclusions).toEqual(['version_mismatch']);
  });
});

describe('E1 the frame', () => {
  it('carries exactly what prove reserved and held, and survives the codec', async () => {
    const w = world();
    const proof = await proven(w);
    const ev = await drive(w.port.execute(w.req, { proof }));
    expect(ev.outcome).not.toBeNull();
    expect(w.child.calls).toHaveLength(1);
    const { frame, ctx } = w.child.calls[0]!;
    expect(frame.names.cli).toBe(journalNames(w, 'cli')[0]);
    expect(frame.names.helpers).toEqual(journalNames(w, 'helper'));
    expect(frame.names.helpers).toHaveLength(LIMITS.helperCount);
    expect(frame.image).toBe(SANDBOX);
    expect(frame.limits).toEqual({ timeoutMs: LIMITS.timeoutMs, maxRawBytes: LIMITS.maxRawBytes });
    expect({ ...frame.leaseEnv }).toEqual({ [`TOK${'EN'}_VALUE`]: w.secret });
    // The lease value lives in leaseEnv and nowhere else (positive control: leaseEnv has it).
    expect(leaks({ leaseEnv: frame.leaseEnv }, w.secret)).toBe(true);
    expect(leaks({ ...frame, leaseEnv: undefined }, w.secret)).toBe(false);
    expect(frame.repo).toEqual({
      source: expect.stringMatching(/repo$/),
      target: SANDBOX_WORKDIR,
    });
    const lease = w.lease;
    expect(frame.authMounts).toEqual(
      lease.mounts.map((m) => ({ source: m.source, target: m.target })),
    );
    for (const v of lease.ownedVolumes) expect(frame.resources.owned.volumes).toContain(v);
    expect(frame.resources.owned.volumes.length).toBe(2 + lease.ownedVolumes.length);
    expect(ctx.scopeDir).toBe(scopeDir(w));
    expect(ctx.deadlineMs).toBe(DEADLINE);
    expect([ctx.readyMs, ctx.cleanupMs]).toEqual([TIMEOUTS.childReadyMs, TIMEOUTS.childCleanupMs]);
    const parsed = parseRunFrameLine(encodeRunFrame(frame));
    expect(parsed.ok).toBe(true);
    await drive(proof.release());
    expect(frame.projectSettingsPolicy).toBe('benchmark-managed');
  });
});

describe('E2 single send', () => {
  it('refuses a second execute on the same proof and an unknown proof', async () => {
    const w = world();
    const proof = await proven(w);
    await drive(w.port.execute(w.req, { proof }));
    const again = await drive(settled(w.port.execute(w.req, { proof })));
    expect('e' in again && again.e.message).toBe('execute_twice');
    expect(w.child.calls).toHaveLength(1);
    const stranger = await drive(
      settled(w.port.execute(w.req, { proof: { release: async () => undefined } })),
    );
    expect('e' in stranger && stranger.e.message).toBe('proof_unknown');
    const none = await drive(settled(w.port.execute(w.req, {})));
    expect('e' in none && none.e.message).toBe('proof_unknown');
    expect(w.child.calls).toHaveLength(1);
    await drive(proof.release());
    expect(w.broker.finishCalls).toHaveLength(1);
  });

  it('a prove refusal leaves nothing to execute', async () => {
    const w = world();
    (w.req.experiment.cohort as Record<string, any>).images.agent = `sha256:${hex(32)}`;
    const out = await drive(w.port.prove!(w.req, {}));
    expect(out.ok).toBe(false);
    const r = await drive(settled(w.port.execute(w.req, {})));
    expect('e' in r).toBe(true);
    expect(w.child.calls).toHaveLength(0);
  });
});

describe('E3 refusals', () => {
  it.each([
    ['refused', 'mount_bind_arbitrary', 'child_refused'],
    ['failed', 'invocation_failed', 'child_failed:invocation_failed'],
  ] as const)('%s throws its code and still feeds the scope', async (status, code, message) => {
    const w = world();
    let sent: ResultFrame | undefined;
    w.child.impl = async (frame) => (sent = refusedFrame(frame.names, status, code));
    expect(await thrown(w)).toBe(message);
    expect(log.created).toEqual(sent!.created.map((c) => [c.name, c.id]));
    expect(log.cleaned).toEqual(sent!.cleaned);
    expect(w.broker.finishCalls).toEqual([w.lease]);
    expect(w.fake.isEmpty()).toBe(true);
    expect(readdirSync(w.scopes)).toEqual([]);
    expect(w.events.filter((e) => e === 'finish')).toHaveLength(1);
  });

  it('never echoes a code that is not code shaped, nor the text of a throw', async () => {
    const w = world();
    w.child.impl = async (frame) => refusedFrame(frame.names, 'refused', `Bad Code ${w.secret}`);
    expect(await thrown(w)).toBe('child_result_invalid');
    const v = world();
    v.child.impl = async () => {
      throw new Error(`boom ${v.secret}`);
    };
    const message = await thrown(v);
    expect(message).toBe('child_error');
    expect(leaks(message, v.secret)).toBe(false);
  });
});

describe('E4 deadline', () => {
  it('ends at the deadline, still feeds the late result and waits for it in cleanup', async () => {
    const w = world();
    const proof = await proven(w);
    let late!: (r: ResultFrame) => void;
    w.child.impl = () => new Promise<ResultFrame>((resolve) => (late = resolve));
    let state: 'pending' | 'done' = 'pending';
    const call = settled(w.port.execute(w.req, { proof }));
    void call.then(() => (state = 'done'));
    await reached(() => w.child.calls.length === 1);
    // The outer race starts at the send and covers startup, the run window and cleanup.
    await vi.advanceTimersByTimeAsync(SPAN - 1);
    expect(state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const r = await call;
    expect('e' in r && r.e.message).toBe('child_deadline');
    expect(w.child.calls[0]!.ctx.signal.aborted).toBe(true);
    expect(log.created).toEqual([]);

    const releasing = proof.release();
    let released = false;
    void releasing.then(() => (released = true));
    // The child may still hold the lease's volumes: the lease is not finished while its call is pending.
    await pump(40);
    expect(w.events).not.toContain('finish');
    expect(released).toBe(false);
    late(refusedFrame(w.child.calls[0]!.frame.names, 'refused', 'resource_foreign'));
    await drive(releasing);
    expect(log.created).toHaveLength(1);
    expect(w.events.indexOf('fed')).toBeGreaterThan(-1);
    expect(w.events.indexOf('fed')).toBeLessThan(w.events.indexOf('finish'));
    expect(w.fake.isEmpty()).toBe(true);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it('ends at an abort', async () => {
    const w = world();
    const proof = await proven(w);
    w.child.impl = () => new Promise<ResultFrame>(() => undefined);
    const ctl = new AbortController();
    const call = settled(w.port.execute(w.req, { proof, signal: ctl.signal }));
    await reached(() => w.child.calls.length === 1);
    ctl.abort();
    const r = await drive(call);
    expect('e' in r && r.e.message).toBe('child_aborted');
    expect(w.child.calls[0]!.ctx.signal.aborted).toBe(true);
    // A child that never settles holds the lease finish and the cleanup for the release bound only.
    const armed = vi.getTimerCount();
    const releasing = proof.release();
    // The release bound is armed once the scope's work gives up on the child: only then may time move.
    await reached(() => vi.getTimerCount() > armed);
    expect(w.events).not.toContain('finish');
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    await drive(releasing);
    expect(w.broker.finishCalls).toHaveLength(1);
    expect(w.events.indexOf('finish')).toBeLessThan(w.events.indexOf('restore.release'));
  });
});

describe('E5 out files', () => {
  const cases: Array<[string, OutOpts, string]> = [
    [
      'a raw file that differs from its digest',
      { onDisk: { raw: Buffer.from('x'.repeat(31)) } },
      'out_digest_mismatch',
    ],
    [
      'a raw file of the digested length with other bytes',
      { onDisk: { raw: Buffer.alloc(31, 7) } },
      'out_digest_mismatch',
    ],
    [
      'an outcome document that differs from its digest',
      { onDisk: { doc: '{}' } },
      'out_digest_mismatch',
    ],
    ['a symlinked raw file', { link: 'raw' }, 'out_unreadable'],
    ['a missing outcome file', { skip: 'outcome' }, 'out_unreadable'],
  ];
  it.each(cases)('throws on %s', async (_name, o, message) => {
    const w = world();
    w.child.impl = async (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, o);
    expect(await thrown(w)).toBe(message);
    expect(w.broker.finishCalls).toHaveLength(1);
  });

  it('throws on a raw file one byte over the cap, and the production cap is unchanged', async () => {
    const maxRawBytes = 64;
    const raw = Buffer.alloc(maxRawBytes + 1, 1);
    expect(raw.length).toBeLessThan(1024);
    const w = world({ limits: { ...LIMITS, maxRawBytes } });
    w.child.impl = async (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, { raw });
    expect(await thrown(w)).toBe('out_too_large');
    expect(w.broker.finishCalls).toHaveLength(1);
    expect(LIMITS.maxRawBytes).toBe(1 << 20);
  });

  it('caps the outcome document by maxRawBytes and the injected overhead', async () => {
    const { outcome, evidence } = repOutcome();
    const base = outcomeDocument(outcome, evidence);
    const maxRawBytes = 100;
    const overhead = Math.max(0, Buffer.byteLength(base) + 10 - 6 * maxRawBytes);
    const cap = outcomeReadCap(maxRawBytes, overhead);
    expect(cap).toBeGreaterThanOrEqual(Buffer.byteLength(base) + 10);
    expect(cap).toBeLessThan(4096);
    const padded = (n: number) => base + ' '.repeat(n - Buffer.byteLength(base));
    const attempt = async (raw: number, doc: string) => {
      const w = world({
        limits: { ...LIMITS, maxRawBytes: raw },
        readLimits: { outcomeOverheadBytes: overhead },
      });
      w.child.impl = async (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, { doc });
      return w;
    };
    const ok = await attempt(maxRawBytes, padded(cap));
    expect((await run(ok)).outcome).not.toBeNull();
    expect(await thrown(await attempt(maxRawBytes, padded(cap + 1)))).toBe('out_too_large');
    // the same document is accepted once maxRawBytes grows the cap
    const grown = await attempt(maxRawBytes + 1, padded(cap + 1));
    expect((await run(grown)).outcome).not.toBeNull();
  });

  it('maps a clean pair onto the settled outcome', async () => {
    const w = world();
    const ev = await run(w);
    const { outcome, evidence } = repOutcome();
    expect(ev.outcome).toEqual({ ...outcome, evidence });
    expect(ev.outcome!.evidence!.raw.frames.map((f) => f.bytes.toString())).toEqual(
      rawFrames().map((f) => f.bytes.toString()),
    );
  });

  it('round-trips synthetic Muse usage-label evidence', () => {
    const { outcome, evidence } = repOutcome();
    evidence.models = [{ channel: 'billed', model: 'usage-label', source: 'muse-code-jsonl' }];
    const raw = Buffer.concat(evidence.raw.frames.map((f) => f.bytes));
    expect(parseOutcomeDocument(outcomeDocument(outcome, evidence), raw).evidence?.models).toEqual(
      evidence.models,
    );
  });

  it('round-trips outcomeDocument through parseOutcomeDocument', () => {
    const { outcome, evidence } = repOutcome();
    const raw = Buffer.concat(evidence.raw.frames.map((f) => f.bytes));
    const back = parseOutcomeDocument(outcomeDocument(outcome, evidence), raw);
    expect(back).toEqual({
      exitCode: 0,
      rawOutput: 'answer',
      errorMessage: null,
      tokenUsage: outcome.tokenUsage,
      modelIdentity: outcome.modelIdentity,
      toolUsage: outcome.toolUsage,
      evidence,
    });
    expect(back.evidence!.cleanup).toEqual({ status: 'verified-absent' });
    expect(back.evidence!.raw.frames).toHaveLength(2);
  });

  const without = (path: string[]) => {
    const { outcome, evidence } = repOutcome();
    const doc = JSON.parse(outcomeDocument(outcome, evidence));
    let at = doc;
    for (const k of path.slice(0, -1)) at = at[k];
    delete at[path.at(-1)!];
    return JSON.stringify(doc);
  };
  const withValue = (path: string[], value: unknown) => {
    const { outcome, evidence } = repOutcome();
    const doc = JSON.parse(outcomeDocument(outcome, evidence));
    let at = doc;
    for (const k of path.slice(0, -1)) at = at[k];
    at[path.at(-1)!] = value;
    return JSON.stringify(doc);
  };
  const malformed: Array<[string, string]> = [
    ['no exitCode', without(['exitCode'])],
    ['no rawOutput', without(['rawOutput'])],
    ['no errorMessage', without(['errorMessage'])],
    ['no evidence.termination', without(['evidence', 'termination'])],
    ['a string termination', withValue(['evidence', 'termination'], 'exit')],
    ['an unknown termination cause', withValue(['evidence', 'termination', 'cause'], 'vanished')],
    ['no evidence.raw.complete', without(['evidence', 'raw', 'complete'])],
    ['no evidence.send', without(['evidence', 'send'])],
    ['no evidence.models', without(['evidence', 'models'])],
    [
      'a model with an unknown channel',
      withValue(['evidence', 'models'], [{ channel: 'x', model: 'm', source: 'stream-json' }]),
    ],
    ['no evidence.cleanupChecks', without(['evidence', 'cleanupChecks'])],
    ['no evidence.cleanupFailures', without(['evidence', 'cleanupFailures'])],
    ['an unknown cleanup failure', withValue(['evidence', 'cleanupFailures'], ['other'])],
    ['an unknown cleanup status', withValue(['evidence', 'cleanup'], { status: 'gone' })],
    ['a string exitCode', withValue(['exitCode'], '0')],
    ['a string token count', withValue(['tokenUsage', 'inputTokens'], '1')],
    ['a tool usage without coverage', without(['toolUsage', 'coverage'])],
    ['a tool usage without skills', without(['toolUsage', 'skills'])],
    ['an unknown top-level key', withValue(['extra'], 1)],
    ['an unknown evidence key', withValue(['evidence', 'extra'], 1)],
    ['no evidence at all', without(['evidence'])],
    ['the empty shape', JSON.stringify({ evidence: { raw: { frames: [] } } })],
  ];
  const rawOf = () => Buffer.concat(repOutcome().evidence.raw.frames.map((f) => f.bytes));
  it.each(malformed)('refuses %s with outcome_invalid', (_name, doc) => {
    expect(() => parseOutcomeDocument(doc, rawOf())).toThrow(OutcomeInvalidError);
  });
  it('accepts the unmodified document (positive control)', () => {
    const { outcome, evidence } = repOutcome();
    expect(() => parseOutcomeDocument(outcomeDocument(outcome, evidence), rawOf())).not.toThrow();
  });
  it.each(malformed)(
    'execute throws outcome_invalid, never reaching settlement, on %s',
    async (_n, doc) => {
      const w = world();
      // The empty shape carries no frames, so its raw file is empty to match.
      const raw = doc.includes('"frames":[]') ? Buffer.alloc(0) : undefined;
      w.child.impl = async (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, { doc, raw });
      expect(await thrown(w)).toBe('outcome_invalid');
      expect(w.broker.finishCalls).toHaveLength(1);
    },
  );

  it('refuses documents that are not outcomes', () => {
    const { outcome, evidence } = repOutcome();
    const raw = Buffer.concat(evidence.raw.frames.map((f) => f.bytes));
    const doc = JSON.parse(outcomeDocument(outcome, evidence));
    const withFrames = (frames: unknown) =>
      JSON.stringify({
        ...doc,
        evidence: { ...doc.evidence, raw: { ...doc.evidence.raw, frames } },
      });
    const bad = [
      'not json',
      '[]',
      'null',
      JSON.stringify({ ...doc, evidence: undefined }),
      withFrames([{ stream: 'stdin', length: 3 }]),
      withFrames([{ stream: 'stdout', length: -1 }]),
      withFrames([{ stream: 'stdout', length: 1.5 }]),
      withFrames([{ stream: 'stdout', length: 3 }]),
      withFrames([{ stream: 'stdout', length: raw.length + 1 }]),
    ];
    for (const d of bad) expect(() => parseOutcomeDocument(d, raw)).toThrow('outcome_invalid');
  });

  it('checks raw Antigravity labels at the child boundary', () => {
    const { outcome, evidence } = repOutcome();
    const raw = Buffer.concat(evidence.raw.frames.map((f) => f.bytes));
    const doc = JSON.parse(outcomeDocument(outcome, evidence));
    const withLabels = (rawLabels: unknown) =>
      JSON.stringify({
        ...doc,
        modelIdentity: { ...doc.modelIdentity, rawLabels },
      });
    expect(() => parseOutcomeDocument(withLabels(['Gemini Neon (High)']), raw)).not.toThrow();
    expect(() => parseOutcomeDocument(withLabels([7]), raw)).toThrow('outcome_invalid');
    expect(() => parseOutcomeDocument(withLabels('Gemini Neon (High)'), raw)).toThrow(
      'outcome_invalid',
    );
  });
});

describe('E6 evidence', () => {
  it('T871-G live and settlement use the plan model when served is absent', async () => {
    const lookup = vi.fn(async (_provider: string, modelKey: string) => ({
      ...priceRow('manual'),
      modelKey,
    }));
    const w = world({
      priceLookup: lookup,
      prepared: (p) => ({ ...p, provider: { ...p.provider, modelKey: 'provider-default' } }),
    });
    w.req.snapshot.requestedModel = MODEL;
    const { outcome, evidence } = repOutcome();
    outcome.modelIdentity = { ...outcome.modelIdentity!, served: null, requested: 'cli-default' };
    w.child.impl = async (frame, ctx) =>
      executedFrame(ctx.scopeDir, frame.names, { doc: outcomeDocument(outcome, evidence) });
    const observed = await run(w);
    const result = settle({
      ...observed,
      dispatchedAt: new Date(0).toISOString(),
      endedAt: new Date(1).toISOString(),
      durationMs: 1,
      controllerLost: false,
      cancelRequested: false,
      requested: { model: MODEL, version: null, effort: null },
      secretRefused: false,
      artifact: { ref: null, preApplyHash: null, postApplyHash: null },
      touchedTests: [],
      postModelFailure: null,
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith('claude-code', MODEL);
    expect(result.cost).toMatchObject({ cost: { modelKey: MODEL, source: 'manual' } });
    expect(observed.provider.chosen?.modelKey).toBe(MODEL);
  });

  it('T871-G live gate treats a zero price as missing', async () => {
    const row = priceRow('manual');
    row.rates = {
      inputRate: 0,
      outputRate: 0,
      cacheReadRate: 0,
      cacheWriteRate: 0,
      cacheWrite1hRate: 0,
    };
    const w = world({ priceLookup: async () => row });
    expect((await run(w)).provider.chosen).toBeNull();
  });

  it('maps every member and keeps the isolation facts free of names and paths', async () => {
    const w = world({ priceLookup: lookupPrices([priceRow('litellm')]) });
    const proof = await proven(w);
    const dir = scopeDir(w);
    const ev = await drive(w.port.execute(w.req, { proof }));
    const { frame } = w.child.calls[0]!;
    expect(ev.observedCliVersion).toBe('2.1.0');
    expect(ev.effortDecision).toEqual({ level: 'high', source: 'step' });
    expect(ev.prompts).toEqual({ source: Buffer.from('s'), final: Buffer.from('f') });
    expect(ev.delivery).toEqual(Buffer.from('d'));
    expect([ev.answer, ev.parse, ev.candidate, ev.apply, ev.postApplyHash]).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(ev.provider).toEqual({
      name: 'claude-code',
      authMode: 'api_key',
      cacheTtl: '5m',
      chosen: priceRow('litellm'),
    });
    const files = {
      rawSha256: ev.evidenceJson.files && (ev.evidenceJson.files as any).rawSha256,
      outcomeSha256: (ev.evidenceJson.files as any).outcomeSha256,
    };
    expect(ev.evidenceJson).toEqual({
      schema: 1,
      status: 'executed',
      exitCode: 0,
      termination: 'exit',
      rawComplete: true,
      files,
      limitsHash: limitsIdentity(LIMITS).hash,
    });
    expect(files.rawSha256).toBe(sha(readFileSync(path.join(dir, 'out', 'raw.bin'))));
    expect(files.outcomeSha256).toBe(sha(readFileSync(path.join(dir, 'out', 'outcome.json'))));

    const iso = JSON.parse(ev.isolation!.toString('utf8'));
    expect(iso.network).toEqual({
      mode: 'gateway',
      internal: true,
      hostAddress: expect.stringMatching(/^(inhibited|present)$/),
      allowlistHash: allowlistIdentity(PROFILE, GATEWAY).hash,
    });
    expect(iso.image).toBe(SANDBOX);
    expect(iso.limitsHash).toBe(limitsIdentity(LIMITS).hash);
    expect(iso.helperCount).toBe(2);
    expect(iso.mounts).toEqual([
      { kind: 'bind', target: SANDBOX_WORKDIR },
      { kind: 'volume', target: '/home/node/.claude' },
    ]);
    expect(iso.containers.created).toEqual(log.created.map(([, id]) => id));
    expect(iso.containers.created).toHaveLength(1);
    expect(iso.containers.removed).toEqual(iso.containers.created);
    const isoText = ev.isolation!.toString('utf8');
    for (const forbidden of [
      w.secret,
      frame.repo!.source,
      dir,
      w.root,
      ...w.lease.ownedVolumes,
      frame.resources.wrappers.volume,
      frame.resources.npmCacheVolume,
      frame.names.cli,
    ]) {
      expect(isoText).not.toContain(forbidden);
    }
    // positive control: the scan would find a planted name
    expect(`${isoText}${w.lease.ownedVolumes[0]}`).toContain(w.lease.ownedVolumes[0]);
    await drive(proof.release());
  });

  it('chooses the price for (provider name, model key)', async () => {
    const asked: unknown[][] = [];
    const rows = [priceRow('litellm'), priceRow('manual')];
    const w = world({
      priceLookup: async (...a) => (asked.push(a), chooseLivePrice(rows, FEED_ON)),
    });
    const ev = await run(w);
    expect(asked).toEqual([['claude-code', MODEL]]);
    expect(ev.provider.chosen!.source).toBe('manual');
  });

  it('takes manual rows only when automatic updates are off', async () => {
    const off = { autoUpdateEnabled: false, preferredFeed: null };
    const only = world({ priceLookup: lookupPrices([priceRow('litellm')], off) });
    expect((await run(only)).provider.chosen).toBeNull();
    const both = world({
      priceLookup: lookupPrices([priceRow('litellm'), priceRow('manual')], off),
    });
    expect((await run(both)).provider.chosen!.source).toBe('manual');
    const on = world({ priceLookup: lookupPrices([priceRow('litellm')]) });
    expect((await run(on)).provider.chosen!.source).toBe('litellm');
  });

  it('prices nothing, and never throws, when the price lookup fails or hangs', async () => {
    const failing = world({
      priceLookup: async () => {
        throw new Error('db down');
      },
    });
    expect((await run(failing)).provider.chosen).toBeNull();
    let asked = false;
    const hanging = world({
      priceLookup: () => {
        asked = true;
        return new Promise(() => undefined);
      },
    });
    const proof = await proven(hanging);
    const call = hanging.port.execute(hanging.req, { proof });
    await reached(() => asked);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.checkMs);
    expect((await drive(call)).provider.chosen).toBeNull();
    await drive(proof.release());
  });

  it('spreads what finish returns, gives it the outcome and repo, and reports its failure as incomplete', async () => {
    const w = world({
      finish: async () => ({
        answer: Buffer.from('a'),
        parse: Buffer.from('{}'),
        postApplyHash: 'h'.repeat(64),
        verifier: Buffer.from('v'),
      }),
    });
    const ev = await run(w);
    expect(ev.answer).toEqual(Buffer.from('a'));
    expect(ev.parse).toEqual(Buffer.from('{}'));
    expect(ev.postApplyHash).toBe('h'.repeat(64));
    expect(ev.verifier).toEqual(Buffer.from('v'));
    expect(ev.incomplete).toBeUndefined();

    const seen: unknown[] = [];
    const watching = world({
      finish: async (_req, ctx) => (seen.push(ctx), {}),
    });
    await run(watching);
    expect(seen).toEqual([
      {
        outcome: expect.objectContaining({ exitCode: 0 }),
        repoPath: expect.stringMatching(/repo$/),
        preRunTree: null,
        verification: null,
        scope: expect.objectContaining({ docker: expect.any(Function) }),
      },
    ]);

    const none = await run(world({ withoutFinish: true }));
    expect([none.answer, none.parse, none.apply, none.candidate]).toEqual([null, null, null, null]);

    const broken = world({
      finish: async () => {
        throw new Error(`nope ${'x'}`);
      },
    });
    const bad = await run(broken);
    expect(bad.outcome).not.toBeNull();
    expect(bad.incomplete).toEqual(['answer', 'parse', 'apply', 'verifier', 'verifier.evidence']);
  });
});

describe('a given-up out file read', () => {
  it('is waited for before the scope cleanup lists docker objects', async () => {
    const hook: NonNullable<typeof readHook.hang> = { started: false };
    readHook.hang = hook;
    try {
      const w = world();
      const proof = await proven(w);
      const call = settled(w.port.execute(w.req, { proof }));
      await reached(() => hook.started);
      await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
      const r = await drive(call);
      expect('e' in r && r.e.message).toBe('out_unreadable');
      const before = w.fake.calls.length;
      const releasing = proof.release();
      let released = false;
      void releasing.then(() => (released = true));
      await pump(40);
      expect(w.fake.calls.length).toBe(before);
      expect(released).toBe(false);
      hook.release!();
      await drive(releasing);
      expect(w.fake.calls.length).toBeGreaterThan(before);
      expect(readdirSync(w.scopes)).toEqual([]);
    } finally {
      readHook.hang = null;
    }
  });
});

describe('E7 leak scan', () => {
  it('finds a planted value (positive control)', () => {
    const s = hex(12);
    expect(leaks({ a: Buffer.from(`x${s}`) }, s)).toBe(true);
    expect(leaks({ a: JSON.stringify(`"${s}`) }, s)).toBe(true);
    expect(leaks({ a: 'clean' }, s)).toBe(false);
  });

  it('keeps the lease value out of every member, message, result and the journal', async () => {
    const w = world({ priceLookup: lookupPrices([priceRow('litellm')]) });
    const proof = await proven(w);
    const ev = await drive(w.port.execute(w.req, { proof }));
    expect(leaks(ev, w.secret)).toBe(false);
    const journal = readFileSync(path.join(scopeDir(w), 'journal.json'), 'utf8');
    expect(leaks(journal, w.secret)).toBe(false);
    expect(readFileSync(path.join(scopeDir(w), 'out', 'outcome.json'), 'utf8')).not.toContain(
      w.secret,
    );
    const released = await drive(proof.release());
    expect(released).toBeUndefined();

    for (const make of [
      () => async (f: RunFrame) => refusedFrame(f.names, 'failed', 'invocation_failed'),
      (v: World) => async () => {
        throw new Error(`boom ${v.secret} ${JSON.stringify(v.secret)}`);
      },
    ]) {
      const x = world();
      x.child.impl = make(x) as never;
      const message = await thrown(x);
      expect(leaks(message, x.secret)).toBe(false);
    }
  });
});

describe('judge controls: single send under concurrency, given-up finish, version fallback', () => {
  it('two executes started in the same tick send exactly once', async () => {
    const w = world();
    const proof = await proven(w);
    const a = settled(w.port.execute(w.req, { proof }));
    const b = settled(w.port.execute(w.req, { proof }));
    const results = await drive(Promise.all([a, b]));
    const failed = results.filter((r): r is { e: Error } => 'e' in r);
    expect(failed.map((r) => r.e.message)).toEqual(['execute_twice']);
    expect(w.child.calls).toHaveLength(1);
    await drive(proof.release());
    expect(w.broker.finishCalls).toHaveLength(1);
  });

  it('a finish the port gave up on is waited for before the lease and the scope are finished', async () => {
    let settleFinish!: () => void;
    let asked = false;
    const w = world({
      finish: () => {
        asked = true;
        return new Promise((resolve) => (settleFinish = () => resolve({})));
      },
    });
    const proof = await proven(w);
    const call = w.port.execute(w.req, { proof });
    await reached(() => asked);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    const ev = await drive(call);
    expect(ev.incomplete).toEqual(['answer', 'parse', 'apply', 'verifier', 'verifier.evidence']);
    const releasing = proof.release();
    let released = false;
    void releasing.then(() => (released = true));
    await pump(40);
    expect(w.events).not.toContain('finish');
    expect(released).toBe(false);
    settleFinish();
    await drive(releasing);
    expect(w.events.filter((e) => e !== 'acquire' && e !== 'fed')).toEqual([
      'finish',
      'restore.release',
    ]);
    expect(w.fake.isEmpty()).toBe(true);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it('a finish that never settles holds the release for its bound only', async () => {
    let asked = false;
    const w = world({
      finish: () => {
        asked = true;
        return new Promise(() => undefined);
      },
    });
    const proof = await proven(w);
    const call = w.port.execute(w.req, { proof });
    await reached(() => asked);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    await drive(call);
    const armed = vi.getTimerCount();
    const releasing = proof.release();
    // The release bound is armed once the scope's work gives up on the child: only then may time move.
    await reached(() => vi.getTimerCount() > armed);
    expect(w.events).not.toContain('finish');
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    await drive(releasing);
    expect(w.broker.finishCalls).toHaveLength(1);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it('bounds finish by finishMs, not by the release bound', async () => {
    let asked = false;
    const w = world({
      timeouts: { finishMs: 9_000, releaseMs: 4_000 },
      finish: () => {
        asked = true;
        return new Promise(() => undefined);
      },
    });
    const proof = await proven(w);
    const call = w.port.execute(w.req, { proof });
    let done = false;
    void call.then(() => (done = true));
    await reached(() => asked);
    await vi.advanceTimersByTimeAsync(4_001);
    await pump(40);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(4_999);
    const ev = await drive(call);
    expect(ev.incomplete).toEqual(['answer', 'parse', 'apply', 'verifier', 'verifier.evidence']);
    const releasing = proof.release();
    await vi.advanceTimersByTimeAsync(4_000);
    await drive(releasing);
  });

  it('never substitutes an answer or prepared pin for missing stream version evidence', async () => {
    const w = world();
    const outcome = repOutcome().outcome;
    // Parsed answer text is not the raw CLI stream, even if it quotes an init record.
    outcome.rawOutput = JSON.stringify({
      type: 'system',
      subtype: 'init',
      claude_code_version: '2.1.0',
    });
    const bytes = Buffer.from('answer without init\n');
    outcome.evidence!.raw = {
      frames: [{ stream: 'stdout', bytes }],
      retainedBytes: bytes.length,
      observedBytes: bytes.length,
      complete: true,
    };
    w.child.impl = async (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, { outcome });
    expect((await run(w)).observedCliVersion).toBeNull();
  });
});

describe('R1 controls: a released proof and approved prices', () => {
  it('refuses an execute on a proof that was already released: no child call, one lease finish', async () => {
    const w = world();
    const proof = await proven(w);
    await drive(proof.release());
    const r = await drive(settled(w.port.execute(w.req, { proof })));
    expect('e' in r && r.e.message).toBe('proof_released');
    expect(w.child.calls).toHaveLength(0);
    expect(w.broker.finishCalls).toHaveLength(1);
  });

  it('prices nothing without an approved price lookup', async () => {
    expect((await run(world())).provider.chosen).toBeNull();
    const approved = world({ priceLookup: lookupPrices([priceRow('litellm')]) });
    expect((await run(approved)).provider.chosen!.source).toBe('litellm');
  });
});

describe('E8 runSlot with the real port', () => {
  const PLAN = sha('plan');
  /** The least store runSlot needs: one experiment, one slot, rows in memory. */
  function slotStore(w: World, onDispatch: () => void, version: string | null = '2.1.0') {
    const experimentId = randomUUID();
    let tick = 0;
    const stamp = () => new Date(Date.UTC(2026, 0, 1) + ++tick * 1000).toISOString();
    const snapshot = {
      stepId: 'step-1',
      fixtureId: 'fixture-1',
      unitId: 'triage-a',
      agentId: null,
      seat: null,
      build: 'build-1',
      sourceHash: sha('s'),
      sourcePromptHash: sha('sp'),
      finalPromptHash: sha('fp'),
      fixtureHash: sha('fx'),
      providerSnapshot: {},
      requestedModel: MODEL,
      effort: 'high',
      effortSource: 'step',
      cliVersion: version,
      imageIdentity: null,
    };
    const policy = {
      cells: [{ id: 'cell-1', snapshot }],
      slots: [{ id: 'slot-1', cellId: 'cell-1', phase: 'main', runIndex: 0 }],
      limits: { maxCalls: 1, wallMs: 60_000 },
      graderVersion: 'g1',
      admission: {
        schemaVersion: 1,
        planHash: PLAN,
        aggregate: { calls: 1, tokens: null, usd: null },
        judge: { calls: 0, tokens: null, usd: null },
        contestantEnvelope: { tokens: 1000, usd: 1 },
        judgeSlots: [],
      },
    };
    const runs = new Map<string, Record<string, any>>();
    const copy = (r: Record<string, any> | undefined) => (r ? { ...r } : null);
    const store = {
      runs,
      experimentId,
      async getExperiment(id: string) {
        if (id !== experimentId) return null;
        return {
          id,
          packId: 'pack-1',
          inputHash: sha('in'),
          keyHash: sha('key'),
          cohort: w.req.experiment.cohort,
          cohortHash: sha('c'),
          policy,
          status: 'open',
          createdAt: stamp(),
          endedAt: null,
        } as never;
      },
      async getPack() {
        return {
          packId: 'pack-1',
          inputHash: sha('in'),
          keyHash: sha('key'),
          manifest: { packId: 'pack-1' },
          artifactRef: `artifact:pack:sha256:${sha('pack')}`,
        } as never;
      },
      async reserveRun(_e: string, slotId: string) {
        if ([...runs.values()].some((r) => r.slotId === slotId))
          throw new BenchmarkStoreError('slot_taken');
        const row = {
          id: randomUUID(),
          experimentId,
          slotId,
          phase: 'main',
          runIndex: 0,
          packId: 'pack-1',
          inputHash: sha('in'),
          keyHash: sha('key'),
          cohortHash: sha('c'),
          snapshot,
          dispatchedAt: null,
          outcome: null,
          result: null,
          createdAt: stamp(),
          endedAt: null,
        };
        runs.set(row.id, row);
        return { ...row } as never;
      },
      async markRunDispatched(id: string) {
        const row = runs.get(id)!;
        row.dispatchedAt = stamp();
        onDispatch();
        return { ...row } as never;
      },
      async getRunBySlot(_e: string, slotId: string) {
        return copy([...runs.values()].find((r) => r.slotId === slotId)) as never;
      },
      async getRun(id: string) {
        return copy(runs.get(id)) as never;
      },
      async listUnfinalizedRuns() {
        return [...runs.values()].filter((r) => r.outcome === null).map((r) => ({ ...r })) as never;
      },
      async finalizeRun(id: string, value: unknown) {
        const result = runResultSchema.parse(value);
        const row = runs.get(id)!;
        row.outcome = result.outcome;
        row.result = result;
        row.endedAt = result.endedAt;
        return { ...row } as never;
      },
      async finishExperiment() {},
    };
    return store;
  }

  async function slot(w: World, version: string | null = '2.1.0') {
    const store = slotStore(w, () => w.events.push('dispatch'), version);
    let n = 0;
    let m = 0;
    const deps: RunDeps = {
      store: store as unknown as RunStore,
      journal: new RunJournal(w.root),
      artifacts: await ArtifactStore.open(w.root),
      port: w.port,
      loadPack: async () => ({ packId: 'pack-1' }) as never,
      now: () => new Date(Date.UTC(2026, 0, 2) + (n += 1000)),
      monotonic: () => (m += 7),
    };
    const done = await drive(
      runSlot(deps, {
        experimentId: store.experimentId,
        slotId: 'slot-1',
        approvedPlanHash: PLAN,
        accountRef: w.req.accountRef,
      }),
    );
    return { store, done, deps };
  }

  it.each([
    ['pinned failed', '1.5.32', '', false],
    ['pinned matching', '1.5.32', '1.5.32\n', true],
    ['unpinned failed', null, '', true],
  ] as const)('probe admission: %s', async (_label, version, stdout, dispatch) => {
    const w = world({
      transport: 'antigravity',
      versionStdout: stdout,
      prepared: (p) => ({ ...p, spec: { command: 'agy', args: [], env: {} } }),
    });
    const { store, done, deps } = await slot(w, version);
    const row = [...store.runs.values()][0]!;
    expect(w.child.calls).toHaveLength(dispatch ? 1 : 0);
    expect(w.events.includes('dispatch')).toBe(dispatch);
    if (!dispatch) {
      expect(done).toMatchObject({
        status: 'refused',
        code: 'proof_refused',
        detail: 'prepare_failed',
      });
      expect(row.dispatchedAt).toBeNull();
      expect(row.outcome).toBeNull();
      expect(w.events).not.toContain('acquire');
      w.fake.attach = () => ({ stdout: '1.5.32\n' });
      const resumed = await drive(
        runSlot(deps, {
          experimentId: store.experimentId,
          slotId: 'slot-1',
          approvedPlanHash: PLAN,
          accountRef: w.req.accountRef,
        }),
      );
      expect(resumed.status).toBe('finalized');
      expect(store.runs.size).toBe(1);
      expect([...store.runs.values()][0]!.dispatchedAt).not.toBeNull();
      expect(w.child.calls).toHaveLength(1);
    }
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('prove, stamp, execute, release, publish, finalize: the lease is taken before the stamp and finished once', async () => {
    const w = world({ priceLookup: lookupPrices([priceRow('litellm')]) });
    const { store, done } = await slot(w);
    expect(done.status).toBe('finalized');
    if (done.status !== 'finalized') return;
    expect(done.result.artifactRef).toMatch(/^artifact:/);
    expect(w.child.calls).toHaveLength(1);
    expect(w.broker.finishCalls).toEqual([w.lease]);
    const at = (e: string) => w.events.indexOf(e);
    expect(at('acquire')).toBeGreaterThan(-1);
    expect(at('acquire')).toBeLessThan(at('dispatch'));
    expect(at('dispatch')).toBeLessThan(at('finish'));
    expect(at('finish')).toBeLessThan(at('restore.release'));
    expect([...store.runs.values()].map((r) => r.outcome)).toEqual([done.result.outcome]);
    expect(w.fake.isEmpty()).toBe(true);
    expect(readdirSync(w.scopes)).toEqual([]);
    // The published bundle and the journal never carry the lease value.
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)],
      );
    const files = walk(w.root);
    expect(files.length).toBeGreaterThan(3);
    const holding = (list: string[]) => list.filter((f) => readFileSync(f).includes(w.secret));
    expect(holding(files)).toEqual([]);
    // Positive control: the same scan finds the value in a planted file.
    const planted = path.join(tempDir('bench-plant-'), 'planted.bin');
    writeFileSync(planted, Buffer.from(`x${w.secret}y`));
    expect(holding([...files, planted])).toEqual([planted]);
  });

  it.each(['runtime_mismatch', 'child_refused', 'child_ready_timeout'] as const)(
    'execute preserves %s without child text',
    async (code) => {
      const w = world();
      w.child.impl = async () => {
        throw code === 'runtime_mismatch'
          ? new CohortRefusal(code, ['process.node'])
          : new ChildLaunchError(code, 'private text');
      };
      expect(await thrown(w)).toBe(code);
      expect(w.broker.finishCalls).toEqual([w.lease]);
    },
  );

  it('a refused child still finishes the lease once and finalizes the run without an artifact', async () => {
    const w = world();
    w.child.impl = async (frame) => refusedFrame(frame.names, 'refused', 'mount_bind_arbitrary');
    const { store, done } = await slot(w);
    expect(done).toMatchObject({ status: 'refused', code: 'child_refused' });
    expect(w.broker.finishCalls).toEqual([w.lease]);
    expect(w.fake.isEmpty()).toBe(true);
    expect(readdirSync(w.scopes)).toEqual([]);
    const [row] = [...store.runs.values()];
    expect(row!.outcome).not.toBeNull();
    expect(row!.result.artifactRef).toBeNull();
  });
});

describe('T867 5c-2c finish seams', () => {
  const VERIFIER = `sha256:${hex(32)}`;
  const VHASH = hex(32);
  const pinned = (w: World) => {
    const c = w.req.experiment.cohort as Record<string, any>;
    c.images.verifier = VERIFIER;
    c.implementation.verifierHash = VHASH;
  };
  const withVerification =
    (v: { image: string; verifierHash: string } | undefined) =>
    (p: PreparedContestant): PreparedContestant => ({ ...p, verification: v });

  it.each([
    ['another image', { image: `sha256:${hex(32)}`, verifierHash: VHASH }, 'image_mismatch'],
    ['another hash', { image: VERIFIER, verifierHash: hex(32) }, 'prepare_failed'],
  ])('a prepared verification with %s is refused before any docker object', async (_n, v, code) => {
    const w = world({ prepared: withVerification(v) });
    pinned(w);
    const out = await drive(w.port.prove!(w.req, {}));
    expect(out).toEqual({ ok: false, code });
    expect(w.fake.calls.filter((c) => c.includes('create') || c[0] === 'run')).toEqual([]);
    expect(w.events).not.toContain('acquire');
  });

  it('a matching or absent verification proceeds', async () => {
    const match = world({ prepared: withVerification({ image: VERIFIER, verifierHash: VHASH }) });
    pinned(match);
    const first = await drive(match.port.prove!(match.req, {}));
    expect(first.ok).toBe(true);
    if (first.ok) await drive(first.proof.release());
    const absent = world();
    pinned(absent);
    const second = await drive(absent.port.prove!(absent.req, {}));
    expect(second.ok).toBe(true);
    if (second.ok) await drive(second.proof.release());
  });

  it('finish gets the verification and a scope on the port docker and the scope dir', async () => {
    const seen: Array<Record<string, any>> = [];
    const live: string[] = [];
    const v = { image: VERIFIER, verifierHash: VHASH };
    let w!: World;
    w = world({
      prepared: withVerification(v),
      finish: async (_req, ctx) => (seen.push(ctx as never), live.push(scopeDir(w)), {}),
    });
    pinned(w);
    await run(w);
    expect(seen[0]!.verification).toEqual(v);
    expect(seen[0]!.scope.scopeDir).toBe(live[0]);
    expect(typeof seen[0]!.scope.journal.entries).toBe('function');
    expect(typeof seen[0]!.scope.docker).toBe('function');
    await seen[0]!.scope.docker(['info']);
    expect(w.fake.calls.at(-1)).toEqual(['info']);
  });

  it('bounded: a work that never settles ends at verifyMs, is told to stop, and the cleanup waits for it', async () => {
    let signal!: AbortSignal;
    let settleWork!: () => void;
    let boundedResult: unknown;
    let finishReturned = false;
    const w = world({
      finish: async (_req, ctx) => {
        const r = await ctx.scope!.bounded(
          (s) =>
            new Promise<void>((resolve) => {
              signal = s;
              settleWork = resolve;
            }),
        );
        boundedResult = r;
        finishReturned = true;
        return { answer: Buffer.from('a') };
      },
    });
    const proof = await proven(w);
    const call = w.port.execute(w.req, { proof });
    await reached(() => signal !== undefined);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.verifyMs - 1);
    expect(finishReturned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const ev = await drive(call);
    expect(boundedResult).toEqual({ ok: false });
    expect(signal.aborted).toBe(true);
    expect(ev.answer).toEqual(Buffer.from('a'));
    expect(ev.incomplete).toBeUndefined();
    const releasing = proof.release();
    let released = false;
    void releasing.then(() => (released = true));
    await pump(40);
    expect(released).toBe(false);
    expect(w.events).not.toContain('finish');
    settleWork();
    await drive(releasing);
    expect(w.events).toContain('finish');
  });

  it('bounded: a throwing work and a run-signal abort both give { ok: false }', async () => {
    const results: unknown[] = [];
    const w = world({
      finish: async (_req, ctx) => {
        results.push(
          await ctx.scope!.bounded(async () => {
            throw new Error('nope');
          }),
        );
        return {};
      },
    });
    await run(w);
    expect(results).toEqual([{ ok: false }]);

    const ac = new AbortController();
    let signal!: AbortSignal;
    let aborted: unknown;
    const w2 = world({
      finish: async (_req, ctx) => {
        aborted = await ctx.scope!.bounded(
          (s) =>
            new Promise<void>(() => {
              signal = s;
            }),
        );
        return {};
      },
    });
    const proof = await proven(w2);
    const call = w2.port.execute(w2.req, { proof, signal: ac.signal });
    await reached(() => signal !== undefined);
    ac.abort();
    await drive(call).catch(() => undefined);
    expect(aborted).toEqual({ ok: false });
    expect(signal.aborted).toBe(true);
    const releasing = proof.release();
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    await drive(releasing);
  });

  it('stamps the model duration before finish, on the injected clock', async () => {
    let clock = 1_000;
    const w = world({
      monotonic: () => clock,
      finish: async () => {
        clock += 100_000;
        return {};
      },
    });
    w.child.impl = async (frame, ctx) => {
      clock += 5_000;
      return executedFrame(ctx.scopeDir, frame.names);
    };
    const ev = await run(w);
    expect(ev.durationMs).toBe(5_000);
  });

  it('model duration excludes startup before the run frame is sent', async () => {
    let clock = 0;
    const w = world({ monotonic: () => clock, reportRunFrameSent: false });
    w.child.impl = async (frame, ctx) => {
      clock += 300_000;
      ctx.onRunFrameSent();
      clock += 5_000;
      return executedFrame(ctx.scopeDir, frame.names);
    };
    expect((await run(w)).durationMs).toBe(5_000);
  });

  it('refuses model evidence without a run-frame-sent notification', async () => {
    let clock = 0;
    const w = world({ monotonic: () => clock, reportRunFrameSent: false });
    w.child.impl = async (frame, ctx) => {
      clock += 305_000;
      return executedFrame(ctx.scopeDir, frame.names);
    };
    const proof = await proven(w);
    try {
      await expect(drive(w.port.execute(w.req, { proof }))).rejects.toThrow(
        'child_run_timing_missing',
      );
    } finally {
      await drive(proof.release());
    }
  });
});

it('T871-1 includes a private-store container whose scope removal is unverified', async () => {
  let storeId = '';
  const w = world({
    startStores: async ({ journal, docker, identity }) => {
      const name = `${identity.installId}-cli-${randomUUID()}`;
      await journal.intend('container', name, 'postgres');
      const labels = Object.entries(ownershipLabels(identity, 'postgres')).flatMap(([k, v]) => [
        '--label',
        `${k}=${v}`,
      ]);
      const created = await docker(['create', '--name', name, ...labels, SANDBOX]);
      storeId = created.stdout.trim();
      await journal.created(name, storeId);
      return { close: async () => undefined } as never;
    },
  });
  w.fake.hooks.push({ match: (a) => a[0] === 'rm' && a.at(-1) === storeId, action: 'fail' });
  const evidence = await run(w);
  const isolation = JSON.parse(evidence.isolation!.toString());
  expect(isolation.containers.created).toContain(storeId);
  expect(isolation.containers.removed).not.toContain(storeId);
  w.fake.hooks.length = 0;
  await w.fake.port(['rm', '-f', '-v', storeId]);
});

describe('contestant version probe integration', () => {
  function agy(stdout = '1.5.32\n') {
    const w = world({
      transport: 'antigravity',
      versionStdout: stdout,
      prepared: (p) => ({ ...p, spec: { command: 'agy', args: [], env: {} } }),
    });
    w.child.impl = async (frame, ctx) => {
      const o = repOutcome().outcome;
      o.evidence!.raw = {
        frames: [{ stream: 'stdout', bytes: Buffer.from('answer') }],
        retainedBytes: 6,
        observedBytes: 6,
        complete: true,
      };
      return executedFrame(ctx.scopeDir, frame.names, { outcome: o });
    };
    return w;
  }
  it.each(['cancel', 'deadline'])(
    'preserves %s during the version probe as prepare_failed',
    async (kind) => {
      const w = world({
        transport: 'antigravity',
        timeouts: { proveMs: 1_000 },
        prepared: (p) => ({ ...p, spec: { command: 'agy', args: [], env: {} } }),
      });
      const controller = new AbortController();
      const hook = {
        match: (a: string[]) => a[0] === 'start' && a.includes('-a'),
        action: 'late' as const,
        release: undefined as (() => void) | undefined,
      };
      w.fake.hooks.push(hook);
      const running = w.port.prove!(w.req, { signal: controller.signal });
      await reached(() => !!hook.release);
      if (kind === 'cancel') controller.abort();
      else await vi.advanceTimersByTimeAsync(1_001);
      hook.release!();
      const result = await drive(running);
      if (result.ok) await drive(result.proof.release());
      expect(result).toEqual({ ok: false, code: 'prepare_failed' });
      expect(w.events).not.toContain('acquire');
      expect(w.child.calls).toEqual([]);
      expect(w.fake.isEmpty()).toBe(true);
    },
  );
  function versionExclusions(observed: ObservationEvidence) {
    return settle({
      ...observed,
      dispatchedAt: new Date(0).toISOString(),
      endedAt: new Date(1).toISOString(),
      durationMs: 1,
      controllerLost: false,
      cancelRequested: false,
      requested: { model: MODEL, version: '1.5.32', effort: 'high' },
      secretRefused: false,
      artifact: { ref: null, preApplyHash: null, postApplyHash: null },
      touchedTests: [],
      postModelFailure: null,
    }).exclusions.filter((e) => e === 'environment_unverifiable' || e === 'version_mismatch');
  }
  it.each([
    ['matching', '1.5.32\n', []],
    ['different', '1.5.33\n', ['version_mismatch']],
    ['missing', '', ['environment_unverifiable']],
    ['malformed', 'version 1.5.32\n', ['environment_unverifiable']],
    ['oversized', '1'.repeat(254) + '.5.32\n', ['environment_unverifiable']],
  ] as const)('%s probe retains version settlement', async (_label, stdout, expected) => {
    const w = agy(stdout);
    const observed = await run(w);
    expect(versionExclusions(observed)).toEqual(expected);
    expect(w.child.calls[0]!.frame.image).toBe(SANDBOX);
    expect(w.fake.isEmpty()).toBe(true);
  });
  it.each(['nonzero', 'timeout', 'overflow'])('%s probe remains unverifiable', async (kind) => {
    const w = agy();
    w.fake.rewrite = (a, r) =>
      a[0] !== 'start' || !a.includes('-a')
        ? r
        : {
            ...r,
            exitCode: kind === 'nonzero' ? 1 : r.exitCode,
            timedOut: kind === 'timeout',
            outputLimited: kind === 'overflow',
          };
    const observed = await run(w);
    expect(versionExclusions(observed)).toEqual(['environment_unverifiable']);
    expect(w.fake.isEmpty()).toBe(true);
  });
  it('holds a measured agy version in the proof and publishes it with the executed image', async () => {
    const w = agy();
    const proof = await proven(w);
    try {
      expect(w.fake.calls.some((a) => a[0] === 'create' && a.includes('--version'))).toBe(true);
      const ev = await drive(w.port.execute(w.req, { proof }));
      expect(ev.observedCliVersion).toBe('1.5.32');
      expect(ev.evidenceJson.cliVersionProbe).toMatchObject({
        version: '1.5.32',
        image: SANDBOX,
        exitCode: 0,
        outputSha256: createHash('sha256').update('1.5.32\n').digest('hex'),
      });
      expect(w.child.calls[0]!.frame.image).toBe(SANDBOX);
    } finally {
      await drive(proof.release());
    }
    expect(w.fake.isEmpty()).toBe(true);
  });
  it('dispatches the proven image even if the caller changes its option after proof', async () => {
    const w = agy();
    const proof = await proven(w);
    try {
      w.options.sandboxImage = `sha256:${'b'.repeat(64)}`;
      const observed = await drive(w.port.execute(w.req, { proof }));
      expect(w.child.calls[0]!.frame.image).toBe(SANDBOX);
      expect(observed.observedCliVersion).toBe('1.5.32');
      expect(observed.evidenceJson.cliVersionProbe).toMatchObject({ image: SANDBOX });
    } finally {
      await drive(proof.release());
    }
    expect(w.fake.isEmpty()).toBe(true);
  });
  it.each(['claude-code', 'codex-exec', 'codex-app-server'])(
    '%s follows its existing path without a probe',
    async (transport) => {
      const w = world({
        transport,
        prepared: (p) => ({
          ...p,
          spec: {
            ...p.spec,
            ...(transport === 'codex-app-server' ? { outputFormat: 'codex-app-server' } : {}),
          },
        }),
      });
      const observed = await run(w);
      expect(observed.observedCliVersion).toBe('2.1.0');
      expect(observed.evidenceJson).not.toHaveProperty('cliVersionProbe');
      expect(w.fake.calls.some((a) => a.includes('--version'))).toBe(false);
      expect(w.fake.isEmpty()).toBe(true);
    },
  );
});
