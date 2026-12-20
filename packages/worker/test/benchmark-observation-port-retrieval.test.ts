import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pack } from '@haive/module-benchmarks/contracts';
import type { ExperimentRow, RunRow } from '@haive/module-benchmarks/store';
import {
  CHILD_RESULT_KIND,
  type ResultFrame,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import type { Lease } from '../src/benchmark/credential-broker.js';
import type { ProbeCheck } from '../src/benchmark/egress-probe.js';
import type { ProbeRunner } from '../src/benchmark/egress-probe-runner.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import { limitsIdentity, type ObservationLimits } from '../src/benchmark/observation-limits.js';
import { outcomeDocument } from '../src/benchmark/observation-executor.js';
import {
  createObservationPort,
  type ObservationPortOptions,
  type PreparedContestant,
} from '../src/benchmark/observation-port.js';
import type { ObservationStores, RetrievalMaterial } from '../src/benchmark/observation-stores.js';
import { startPrivatePostgres } from '../src/benchmark/private-postgres.js';
import { RETRIEVAL_ALIAS, RETRIEVAL_URL } from '../src/benchmark/retrieval-config.js';
import type { ObservationRequest, ProofRefusalDetail } from '../src/benchmark/run.js';
import type { ExecutionOutcome } from '../src/queues/cli-exec/invocation-contracts.js';
import { drive, pump, reached } from './support/real-io.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import {
  makeCohort,
  makePack,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';

const hex = (n = 16) => randomBytes(n).toString('hex');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const GATEWAY = `sha256:${hex(32)}`;
const SANDBOX = `sha256:${hex(32)}`;
const RAG_IMAGE = `sha256:${hex(32)}`;
const PG_IMAGE = `sha256:${hex(32)}`;
const LIVE = 'live_a';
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
  childReadyMs: 5_000,
  childCleanupMs: 3_000,
};
const SMALL = { sleep: async () => undefined };
const MODEL = 'claude-sonnet-5';

beforeEach(() => {
  vi.useFakeTimers();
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

function fakeLease(secret: string): Lease {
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
    toJSON: () => ({ leaseId: 'lease-1' }),
  } as unknown as Lease;
}

// ---- a representative child result, written the way the real child writes it ----
function executedFrame(scopeDir: string, names: RunFrame['names']): ResultFrame {
  const frames = [{ stream: 'stdout' as const, bytes: Buffer.from('the model said hello\n') }];
  const evidence = {
    raw: {
      frames,
      retainedBytes: frames[0]!.bytes.length,
      observedBytes: frames[0]!.bytes.length,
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
      tools: { Read: 1 },
      mcp: [],
      subagents: [],
      skills: { invoked: [], read: [] },
      agents: { assigned: [], read: [] },
      loaded: null,
    },
    evidence,
  } as unknown as ExecutionOutcome;
  const raw = frames[0]!.bytes;
  const doc = outcomeDocument(outcome, evidence);
  const out = path.join(scopeDir, 'out');
  mkdirSync(out, { mode: 0o700 });
  writeFileSync(path.join(out, 'raw.bin'), raw, { mode: 0o600 });
  writeFileSync(path.join(out, 'outcome.json'), doc, { mode: 0o600 });
  const id = hex(32);
  const digest = (b: Buffer | string) => {
    const bytes = typeof b === 'string' ? Buffer.from(b) : b;
    return { bytes: bytes.length, sha256: sha(bytes) };
  };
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

type RunChildCtx = Parameters<NonNullable<ObservationPortOptions['runChild']>>[1];

interface Over {
  /** Retrieval on for the unit (material, pins, image and stores seam all given); default true. */
  retrieval?: boolean;
  transport?: string;
  pins?: boolean;
  material?: boolean;
  imageId?: string | undefined;
  withStores?: boolean;
  addRagImage?: boolean;
  startGate?: Promise<void>;
}

function world(over: Over = {}) {
  const on = over.retrieval ?? true;
  const transport = over.transport ?? 'claude-code';
  const profile = egressProfile(transport);
  const host = profile.domains.find((d) => !d.startsWith('*'))!;
  const goodLog =
    [
      `1700000000.100 172.30.1.5 CONNECT ${host}:443 200 TCP_TUNNEL`,
      '1700000000.200 172.30.1.5 CONNECT example.com:443 403 TCP_TUNNEL',
    ].join('\n') + '\n';
  const secret = hex(24);
  const events: string[] = [];
  const root = tempDir('bench-port-rag-');
  const fake = new FakeEgressDocker();
  fake.addImage(GATEWAY);
  fake.addImage(PG_IMAGE);
  if (over.addRagImage ?? true) fake.addImage(RAG_IMAGE);
  fake.logsOf = () => ({ stdout: goodLog });
  const cleanupNames = new Set<string>();
  const cleanupMarked = { done: false };
  const teardownMarked = { done: false };
  const docker: ObservationPortOptions['docker'] = async (args, o) => {
    if (
      !cleanupMarked.done &&
      args.some((a) => [...cleanupNames].some((n) => a === `name=^/${n}$`))
    ) {
      cleanupMarked.done = true;
      events.push('cleanup');
    }
    if (!teardownMarked.done && args[0] === 'network' && args[1] === 'disconnect') {
      teardownMarked.done = true;
      events.push('retrieval.teardown');
    }
    return fake.port(args, o);
  };
  const probe: ProbeRunner = async (run) => ({
    stdout: run.checks.map((c: ProbeCheck) => `${c.id}\t${outcomeOf(c)}`).join('\n') + '\n',
  });
  const cohort = makeCohort(makePack()) as Record<string, any>;
  cohort.images.agent = SANDBOX;
  cohort.transport.egressHash = allowlistIdentity(profile, GATEWAY).hash;
  cohort.implementation.limitsHash = limitsIdentity(LIMITS).hash;
  if (over.pins ?? on) {
    cohort.retrieval = {
      snapshotHash: hex(32),
      chunkerHash: hex(32),
      indexHash: hex(32),
      textConfig: 'lexical-1',
    };
  }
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
    check: async () => undefined,
    acquire: async (r: unknown) => {
      broker.acquireCalls.push(r);
      events.push('acquire');
      return lease;
    },
    finish: async (l: Lease) => {
      broker.finishCalls.push(l);
      events.push('finish');
    },
  };

  const material: RetrievalMaterial = {
    corpus: { files: [] } as never,
    settings: { lexicalOnly: true, topK: 5 } as never,
    snapshot: { files: [] } as never,
    treeBefore: {} as never,
    repositoryId: randomUUID(),
    lspAvailable: false,
  };
  const childStores = {
    databaseUrl: `postgres://bench:${hex(8)}@bench-pg:5432/bench`,
    redisUrl: `redis://:${hex(8)}@bench-redis:6379`,
    launch: {
      db: { database: 'bench', role: 'bench', nonce: hex(8), startedAt: 't' },
      redis: { nonce: hex(8), runId: 'r', forbiddenPorts: [] as number[] },
    },
    endpoints: {
      database: { forbidden: [], resolve: async () => [] as string[] },
      redis: { forbidden: [], resolve: async () => [] as string[] },
    },
  };
  const stores = { starts: 0, closes: 0, provisioned: [] as RetrievalMaterial[] };
  const startStores: ObservationPortOptions['startStores'] = async (input) => {
    events.push('stores.start');
    stores.starts += 1;
    await over.startGate;
    const pg = await startPrivatePostgres({
      docker: input.docker,
      journal: input.journal,
      image: PG_IMAGE,
      signal: over.startGate ? undefined : input.signal,
      connect: async () =>
        ({ unsafe: async () => [{ x: 1 }], end: async () => undefined }) as never,
      limits: SMALL,
    });
    const made: ObservationStores = {
      postgres: { id: pg.id, name: pg.name },
      provisionRetrieval: async (m) => {
        events.push('stores.provision');
        stores.provisioned.push(m);
        return {
          password: hex(12),
          storeUrl: (a) => `postgres://reader@${a.host}:${a.port}/bench`,
        };
      },
      child: childStores as never,
      close: async () => {
        events.push('stores.close');
        stores.closes += 1;
        await pg.teardown();
      },
    };
    return made;
  };

  const counters = { prepare: 0 };
  const held: { prepared?: PreparedContestant; specBefore?: unknown } = {};
  const prepared = (): PreparedContestant => ({
    spec: { command: 'claude', args: ['-p'], env: {} },
    prompts: { source: Buffer.from('s'), final: Buffer.from('f') },
    delivery: Buffer.from('d'),
    effortDecision: { level: 'high', source: 'step' } as never,
    provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', modelKey: MODEL },
    observedCliVersion: '2.1.0',
    ...((over.material ?? on) ? { retrieval: material } : {}),
  });
  const calls: Array<{ frame: RunFrame; ctx: RunChildCtx }> = [];
  const options: ObservationPortOptions = {
    artifactRoot: root,
    liveInstallId: LIVE,
    transport,
    docker,
    broker: broker as never,
    gatewayImageId: GATEWAY,
    sandboxImage: SANDBOX,
    limits: LIMITS,
    callLimits: { sleep: async () => undefined },
    probe,
    loadPack: async () => ({}) as Pack,
    prepare: async () => {
      counters.prepare += 1;
      held.prepared = prepared();
      held.specBefore = structuredClone(held.prepared.spec);
      return held.prepared;
    },
    restoreBase: async (_pack, _unit, parent) => {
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
    },
    timeouts: TIMEOUTS,
    runChild: async (frame, ctx) => {
      ctx.onRunFrameSent();
      calls.push({ frame, ctx });
      return executedFrame(ctx.scopeDir, frame.names);
    },
    ...(on || over.imageId !== undefined
      ? { retrievalImageId: 'imageId' in over ? over.imageId : RAG_IMAGE }
      : {}),
    ...((over.withStores ?? true) ? { startStores } : {}),
    retrievalLimits: SMALL,
  };
  const port = createObservationPort(options);
  const scopes = path.join(root, 'scopes');
  return {
    secret,
    events,
    fake,
    broker,
    req,
    port,
    scopes,
    stores,
    childStores,
    calls,
    counters,
    held,
    experiment,
    run,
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
const refusedWith = async (w: World): Promise<ProofRefusalDetail | 'ok'> => {
  const out = await prove(w);
  if (out.ok) {
    await drive(out.proof.release());
    return 'ok';
  }
  return out.code;
};
/** prove, execute and release; the child call is read back from `w.calls`. */
async function executeOnce(w: World) {
  const out = await prove(w);
  if (!out.ok) throw new Error(`prove refused: ${out.code}`);
  const evidence = await drive(w.port.execute!(w.req, { proof: out.proof }));
  await drive(out.proof.release());
  return { evidence, call: w.calls[0]! };
}
const NO_CALLS_REFUSAL = async (w: World, code: ProofRefusalDetail) => {
  expect(await refusedWith(w)).toBe(code);
  // Only the scope cleanup's read-only listings of the reserved names: no object was ever created.
  expect(w.fake.calls.every((c) => c[0] === 'ps')).toBe(true);
  expect(w.fake.created).toEqual([]);
  expect(w.broker.acquireCalls).toEqual([]);
  expect(w.stores.starts).toBe(0);
  expect(scopeDirs(w)).toEqual([]);
};

const ragServerOf = (frame: RunFrame) => {
  const files = (frame.spec as { configFiles?: Array<{ containerPath: string; content: string }> })
    .configFiles;
  const config = files?.find((f) => f.content.includes('mcpServers'));
  const parsed = config ? JSON.parse(config.content) : undefined;
  return { files, config, server: parsed?.mcpServers?.['haive-rag'] as any };
};

/** The retrieval container's network N and the id of the first container the fake holds on it. */
const retrievalContainer = (w: World) =>
  w.fake.containers.find((c) => c.flags.aliases.includes(RETRIEVAL_ALIAS));

/**
 * Runs `mutate` once, at the port's own inspect of the observation network after the retrieval container
 * is up: the retrieval scope reads its own store network, never this one.
 */
function atMemberCheck(
  w: World,
  mutate: (retrieval: NonNullable<ReturnType<typeof retrievalContainer>>) => void,
) {
  let done = false;
  w.fake.onCall = (args, fake) => {
    const r = retrievalContainer(w);
    if (done || !r?.running || args[0] !== 'network' || args[1] !== 'inspect') return;
    const n = fake.networks.find((x) => x.id === args[2]);
    if (n?.name !== r.flags.network) return;
    done = true;
    mutate(r);
  };
}
function addForeignOnN(w: World, r: NonNullable<ReturnType<typeof retrievalContainer>>) {
  // Named by a reserved, journalled name so the scope cleanup owns and removes it.
  const journal = JSON.parse(
    readFileSync(path.join(w.scopes, scopeDirs(w)[0]!, 'journal.json'), 'utf8'),
  ) as Array<{ kind: string; name: string; role: string }>;
  const name = journal.find((e) => e.kind === 'container' && e.role === 'helper')!.name;
  const hook = w.fake.onCall;
  w.fake.onCall = undefined;
  void w.fake.port(['create', '--name', name, ...labelArgs(r), '--network', r.flags.network!, 'x']);
  const f = w.fake.containers.find((c) => c.name === name)!;
  void w.fake.port(['start', f.id]);
  w.fake.onCall = hook;
}
const labelArgs = (r: { flags: { labels: Record<string, string> } }) =>
  Object.entries(r.flags.labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);

describe('R1 the observation network holds exactly the gateway and the retrieval container', () => {
  it('passes with exactly those two and releases clean', async () => {
    const w = world();
    const out = await prove(w);
    expect(out.ok).toBe(true);
    const r = retrievalContainer(w)!;
    expect(r).toBeDefined();
    const n = w.fake.networks.find((x) => x.name === r.flags.network)!;
    const listed = JSON.parse((await w.fake.port(['network', 'inspect', n.id])).stdout)[0]
      .Containers;
    expect(Object.keys(listed).sort()).toHaveLength(2);
    if (out.ok) await drive(out.proof.release());
    expect(w.fake.isEmpty()).toBe(true);
    expect(scopeDirs(w)).toEqual([]);
  });

  it('refuses member_set_mismatch for an extra running container, and the scope is cleaned', async () => {
    const w = world();
    atMemberCheck(w, (r) => addForeignOnN(w, r));
    expect(await refusedWith(w)).toBe('member_set_mismatch');
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
  });

  it('refuses member_set_mismatch when the retrieval container is not on the network', async () => {
    const w = world();
    atMemberCheck(w, (r) => {
      r.networks = r.networks.filter((x) => x !== r.flags.network);
    });
    expect(await refusedWith(w)).toBe('member_set_mismatch');
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
  });

  it('refuses member_set_mismatch for an inspect that fails', async () => {
    const w = world();
    atMemberCheck(w, () => undefined);
    w.fake.hooks.push({
      match: (a) =>
        a[0] === 'network' &&
        a[1] === 'inspect' &&
        retrievalContainer(w)?.running === true &&
        w.fake.networks.find((x) => x.id === a[2])?.name === retrievalContainer(w)?.flags.network,
      action: 'fail',
    });
    expect(await refusedWith(w)).toBe('member_set_mismatch');
    expect(w.fake.isEmpty()).toBe(true);
  });
});

describe('R2 the proxy env bypasses the retrieval alias', () => {
  const proxyEnvOf = (call: { frame: RunFrame }) => call.frame.resources.egress!.proxyEnv;
  const entries = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim());

  it('lists the alias as an exact entry of NO_PROXY and no_proxy with retrieval on, and nowhere with it off', async () => {
    const on = await executeOnce(world());
    const env = proxyEnvOf(on.call);
    expect(entries(env.NO_PROXY)).toContain(RETRIEVAL_ALIAS);
    expect(entries(env.no_proxy)).toContain(RETRIEVAL_ALIAS);

    const off = await executeOnce(world({ retrieval: false }));
    const base = proxyEnvOf(off.call);
    expect(JSON.stringify(base)).not.toContain(RETRIEVAL_ALIAS);
    // Retrieval adds only that entry: every other proxy value is the retrieval-off one.
    const strip = (e: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(e).map(([k, v]) => [
          k,
          k.toLowerCase() === 'no_proxy' ? entries(v).filter((x) => x !== RETRIEVAL_ALIAS) : v,
        ]),
      );
    // gateway addresses differ per run (fresh fake daemon is deterministic here: compare the key set and the lists)
    expect(Object.keys(env).sort()).toEqual(Object.keys(base).sort());
    expect(strip(env).NO_PROXY).toEqual(strip(base).NO_PROXY);
    expect(strip(env).no_proxy).toEqual(strip(base).no_proxy);
  });
});

describe('R3 the retrieval image', () => {
  it('refuses image_mismatch for an image the daemon does not have', async () => {
    const w = world({ addRagImage: false });
    expect(await refusedWith(w)).toBe('image_mismatch');
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
  });

  it('refuses prepare_failed for a malformed image id before any docker object', async () => {
    await NO_CALLS_REFUSAL(world({ imageId: 'not-an-image-id' }), 'prepare_failed');
  });

  it('refuses prepare_failed for a missing image id before any docker object', async () => {
    await NO_CALLS_REFUSAL(world({ imageId: undefined }), 'prepare_failed');
  });

  it('refuses prepare_failed for a missing startStores before any docker object', async () => {
    await NO_CALLS_REFUSAL(world({ withStores: false }), 'prepare_failed');
  });
});

describe('R4 the delivery', () => {
  it('reaches the frame as a copy and appears in no published member', async () => {
    const w = world();
    const { evidence, call } = await executeOnce(w);
    const { files, config, server } = ragServerOf(call.frame);
    expect(call.frame.spec.args).toContain('--mcp-config');
    expect(config).toBeDefined();
    expect(config!.content).toContain(RETRIEVAL_URL);
    expect(server.env.RAG_API_URL).toBe(RETRIEVAL_URL);
    const token = server.env.RAG_TASK_TOKEN as string;
    expect(token.length).toBeGreaterThan(0);
    expect(files!.length).toBeGreaterThanOrEqual(2);

    // The frozen prepared bytes are untouched, and the frame's spec is a copy of them.
    expect(w.held.prepared!.spec).toEqual(w.held.specBefore);
    expect(call.frame.spec).not.toBe(w.held.prepared!.spec);
    expect(w.held.prepared!.delivery!.toString()).toBe('d');

    const published = {
      delivery: evidence.delivery,
      prompts: evidence.prompts,
      isolation: evidence.isolation,
      evidenceJson: evidence.evidenceJson,
    };
    const text = (v: unknown): string =>
      JSON.stringify(v, (_k, x) =>
        x && typeof x === 'object' && (x as { type?: string }).type === 'Buffer'
          ? Buffer.from((x as { data: number[] }).data).toString('utf8')
          : x,
      );
    // Positive control: the same scan does find the token in the frame's spec.
    expect(text(call.frame.spec)).toContain(token);
    expect(text(published)).not.toContain(token);
    expect(text(published)).not.toContain(RETRIEVAL_URL);
    expect(text(published)).not.toContain(RETRIEVAL_ALIAS);
    expect(evidence.delivery!.toString()).toBe('d');
  });

  it('names the retrieval image in the isolation and evidence only when retrieval is on', async () => {
    const on = await executeOnce(world());
    expect(JSON.parse(on.evidence.isolation!.toString()).retrieval).toEqual({ image: RAG_IMAGE });
    expect((on.evidence.evidenceJson as Record<string, unknown>).retrievalImage).toBe(RAG_IMAGE);
    const off = await executeOnce(world({ retrieval: false }));
    expect('retrieval' in JSON.parse(off.evidence.isolation!.toString())).toBe(false);
    expect('retrievalImage' in (off.evidence.evidenceJson as Record<string, unknown>)).toBe(false);
  });

  it('the token outlives startup, the run window and cleanup', async () => {
    const w = world();
    const startSec = Math.floor(Date.now() / 1000);
    const { call } = await executeOnce(w);
    const token = ragServerOf(call.frame).server.env.RAG_TASK_TOKEN as string;
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as {
      exp: number;
    };
    const spanMs =
      TIMEOUTS.childReadyMs + LIMITS.timeoutMs + TIMEOUTS.releaseMs + TIMEOUTS.childCleanupMs;
    expect(exp).toBeGreaterThanOrEqual(startSec + Math.ceil(spanMs / 1000) + 300);
  });

  it('delivers nothing with retrieval off', async () => {
    const w = world({ retrieval: false, withStores: false });
    const { call } = await executeOnce(w);
    expect(call.frame.spec).toEqual(w.held.specBefore);
    expect(call.ctx.stores).toBeUndefined();
  });
});

describe('R5 a CLI that cannot take the retrieval config', () => {
  it('refuses prepare_failed for codex-exec before any docker object, lease or store', async () => {
    await NO_CALLS_REFUSAL(world({ transport: 'codex-exec' }), 'prepare_failed');
  });
});

describe('R6 the cohort pins and the prepared material agree', () => {
  it('refuses prepare_failed when the cohort pins retrieval and prepare gave no material', async () => {
    await NO_CALLS_REFUSAL(world({ pins: true, material: false }), 'prepare_failed');
  });
  it('refuses prepare_failed when prepare gave material and the cohort pins none', async () => {
    await NO_CALLS_REFUSAL(world({ pins: false, material: true }), 'prepare_failed');
  });
});

describe('R7 the stores lifecycle', () => {
  it('starts after the egress proof and before the retrieval scope, and closes once on release', async () => {
    const w = world();
    const out = await prove(w);
    expect(out.ok).toBe(true);
    expect(w.stores.starts).toBe(1);
    const i = (name: string) => w.events.indexOf(name);
    expect(i('stores.start')).toBeGreaterThan(-1);
    expect(i('stores.provision')).toBeGreaterThan(i('stores.start'));
    expect(w.stores.closes).toBe(0);
    expect(w.stores.provisioned).toHaveLength(1);
    if (out.ok) await drive(out.proof.release());
    expect(w.stores.closes).toBe(1);
    // Release order: lease, retrieval teardown, stores, restore, scope cleanup.
    expect(i('finish')).toBeGreaterThan(-1);
    expect(i('retrieval.teardown')).toBeGreaterThan(i('finish'));
    expect(i('stores.close')).toBeGreaterThan(i('retrieval.teardown'));
    expect(i('restore.release')).toBeGreaterThan(i('stores.close'));
    expect(i('cleanup')).toBeGreaterThan(i('restore.release'));
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('starts the stores only after the egress proof read its access log', async () => {
    const w = world();
    const out = await prove(w);
    expect(out.ok).toBe(true);
    const proofRead = w.fake.calls.findIndex((a) => a[0] === 'exec' && a[2] === 'cat');
    const postgresRun = w.fake.calls.findIndex((a) => a[0] === 'run');
    expect(proofRead).toBeGreaterThan(-1);
    expect(postgresRun).toBeGreaterThan(proofRead);
    if (out.ok) await drive(out.proof.release());
  });

  it('closes the stores exactly once after a refusal that follows their start', async () => {
    const w = world({ addRagImage: false });
    expect(await refusedWith(w)).toBe('image_mismatch');
    expect(w.stores.starts).toBe(1);
    expect(w.stores.closes).toBe(1);
    expect(w.events.indexOf('stores.close')).toBeLessThan(w.events.indexOf('restore.release'));
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('tears the retrieval scope down before the stores close on a member refusal', async () => {
    const w = world();
    atMemberCheck(w, (r) => addForeignOnN(w, r));
    expect(await refusedWith(w)).toBe('member_set_mismatch');
    expect(w.stores.closes).toBe(1);
    expect(w.events.indexOf('retrieval.teardown')).toBeGreaterThan(-1);
    expect(w.events.indexOf('retrieval.teardown')).toBeLessThan(w.events.indexOf('stores.close'));
    expect(w.events.indexOf('stores.close')).toBeLessThan(w.events.indexOf('restore.release'));
  });

  it('closes a start the stop gave up on when it settles late, once', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const w = world({ startGate: gate });
    const abort = new AbortController();
    const proving = w.port.prove!(w.req, { signal: abort.signal });
    await reached(() => w.stores.starts === 1);
    abort.abort();
    await pump(1);
    open();
    const out = await drive(proving);
    expect(out).toEqual({ ok: false, code: 'store_unreachable' });
    expect(w.stores.closes).toBe(1);
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('starts no stores when no seam is given and retrieval is off', async () => {
    const w = world({ retrieval: false, withStores: false });
    const out = await prove(w);
    expect(out.ok).toBe(true);
    expect(w.stores.starts).toBe(0);
    if (out.ok) await drive(out.proof.release());
    expect(w.fake.isEmpty()).toBe(true);
  });
});

describe('R8 what reaches the child', () => {
  it('passes home, identity and the child stores, and no lease value', async () => {
    const w = world();
    const { call } = await executeOnce(w);
    const { ctx } = call;
    expect(ctx.home).toBe(path.join(ctx.scopeDir, 'home'));
    expect(ctx.identity).toEqual(
      observationIdentity({ experiment: w.experiment.id, observation: w.run.id }, LIVE),
    );
    expect(ctx.stores).toBe(w.childStores);
    const text = JSON.stringify({ home: ctx.home, identity: ctx.identity, stores: ctx.stores });
    expect(text).not.toContain(w.secret);
    // Positive control: the lease value is in the frame's leaseEnv.
    expect(JSON.stringify(call.frame.leaseEnv)).toContain(w.secret);
  });
});
