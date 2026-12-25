import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { ensureDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import type { CliCommandSpec } from '../../src/cli-adapters/types.js';
import {
  CHILD_RESULT_KIND,
  type ResultFile,
  type ResultFrame,
  type RunFrame,
} from '../../src/benchmark/child-protocol.js';
import {
  BrokerRefusal,
  type BrokerRefusalCode,
  type Lease,
} from '../../src/benchmark/credential-broker.js';
import type { ProbeCheck } from '../../src/benchmark/egress-probe.js';
import type { ProbeRunner } from '../../src/benchmark/egress-probe-runner.js';
import { egressProfile } from '../../src/benchmark/egress-profile.js';
import {
  buildJudgeSpec,
  type JudgeExecRequest,
  type JudgePreflightRequest,
  type JudgeProfile,
} from '../../src/benchmark/judge-exec.js';
import {
  createJudgePort,
  judgeConfigSha256,
  judgeEgressHash,
  type JudgePortOptions,
} from '../../src/benchmark/judge-port.js';
import { outcomeDocument } from '../../src/benchmark/observation-executor.js';
import type { DockerPort } from '../../src/benchmark/resource-owner.js';
import type { ExecutionOutcome } from '../../src/queues/cli-exec/invocation-contracts.js';
import { tempDir } from './benchmark-bench-support.js';
import {
  FakeEgressDocker,
  type FakeContainer,
  type FakeNetwork,
  type FakeVolume,
} from './benchmark-egress-fake-docker.js';
import { judgeProfile } from './benchmark-judge-evidence-fixture.js';
import { drive, reached } from './real-io.js';

export const hex = (n = 16): string => randomBytes(n).toString('hex');
export const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

export const GATEWAY = `sha256:${hex(32)}`;
export const SANDBOX = `sha256:${hex(32)}`;
export const TRANSPORT = 'claude-code' as const;
export const CLI_VERSION = '2.1.0';
export const REPLY = 'synthetic judge reply';
const HOST = egressProfile(TRANSPORT).domains.find((d) => !d.startsWith('*'))!;

/** Small injected limits: no wait in these tests is longer than a fake-clock jump. */
export const TIMEOUTS = {
  checkMs: 7_000,
  proveMs: 50_000,
  leaseMs: 5_000,
  holdMs: 12_000,
  releaseMs: 4_000,
  childReadyMs: 100,
  childCleanupMs: 200,
};
export const CALL_LIMITS = {
  sleep: async () => undefined,
  commandTimeoutMs: 2_000,
  totalMs: 20_000,
  cleanup: { commandTimeoutMs: 500, totalMs: 2_000 },
};
export const OUTCOME_MAX = 16_384;
export const RUN_LIMITS = { timeoutMs: 600_000, maxOutputBytes: 8_192 };
export const SANDBOX_CAPS = { memoryMb: 512, cpus: 2, pidsLimit: 128 };

const GOOD_LOG =
  [
    `1700000000.100 172.30.1.5 CONNECT ${HOST}:443 200 TCP_TUNNEL`,
    '1700000000.200 172.30.1.5 CONNECT example.com:443 403 TCP_TUNNEL',
  ].join('\n') + '\n';

const outcomeOf = (c: ProbeCheck): string => {
  if (c.id.startsWith('pos-')) {
    return { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' }[c.kind]!;
  }
  return { tcp: 'closed', dns: 'unresolved', connect: 'http-403', get: 'http-403' }[c.kind]!;
};

export { drive, reached };
export const settled = <T>(p: Promise<T>) =>
  p.then(
    (v) => ({ v }),
    (e: unknown) => ({ e }),
  );

/** A promise the test settles by hand: a call the port gave up on that finishes later. */
export function late<T>(): { promise: Promise<T>; settle(v: T): void; fail(e: unknown): void } {
  let settle!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { promise, settle, fail };
}
export const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

// ---- the child ----

export type ChildMode =
  'ok' | 'reject' | 'hang' | 'failed' | 'refused' | 'bad-digest' | 'missing-file' | 'bad-frame';

const digest = (b: Buffer | string): ResultFile => {
  const bytes = typeof b === 'string' ? Buffer.from(b) : b;
  return { bytes: bytes.length, sha256: sha(bytes) };
};

export const initLine = (version: unknown): string =>
  `${JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: version })}\n`;
const replyLine = `${JSON.stringify({ type: 'result', result: REPLY })}\n`;

/** The raw stream and outcome document a real child would write for one judge call. */
export function childOutput(cliId: string): { raw: Buffer; doc: string } {
  const frames = [
    { stream: 'stdout' as const, bytes: Buffer.from(initLine(CLI_VERSION)) },
    { stream: 'stdout' as const, bytes: Buffer.from(replyLine) },
  ];
  const total = frames.reduce((n, f) => n + f.bytes.length, 0);
  const evidence = {
    raw: { frames, retainedBytes: total, observedBytes: total, complete: true },
    termination: { cause: 'exit' as const, phase: 'after-create' as const },
    send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
    models: [
      { channel: 'served' as const, model: 'judge-served-a', source: 'stream-json' as const },
    ],
    cleanup: { status: 'verified-absent' as const, id: cliId },
    cleanupChecks: [],
    cleanupFailures: [],
  };
  const outcome = {
    exitCode: 0,
    rawOutput: REPLY,
    errorMessage: null,
    tokenUsage: {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cacheReadTokens: 10,
      cacheCreationTokens: 5,
    },
    modelIdentity: {
      requested: 'judge-served-a',
      served: 'judge-served-a',
      billed: [],
      source: 'stream-json',
      match: 'exact',
    },
    toolUsage: {
      source: 'stream',
      coverage: 'full',
      tools: {},
      mcp: [],
      subagents: [],
      skills: { invoked: [], read: [] },
      agents: { assigned: [], read: [] },
      loaded: null,
    },
    evidence,
  } as unknown as ExecutionOutcome;
  return {
    raw: Buffer.concat(frames.map((f) => f.bytes)),
    doc: outcomeDocument(outcome, evidence),
  };
}

export interface OutOpts {
  raw?: Buffer;
  /** The outcome document the child digests, in place of the real one. */
  doc?: string;
  /** Bytes put on disk in place of the digested ones. */
  onDisk?: { raw?: Buffer; doc?: string };
  skip?: 'raw' | 'outcome';
}

/** What the real child does: writes <scopeDir>/out/{raw.bin,outcome.json} (0600) and reports their digests. */
export async function executedFrame(
  scopeDir: string,
  names: RunFrame['names'],
  o: OutOpts = {},
): Promise<ResultFrame> {
  const id = hex(32);
  const made = childOutput(id);
  const raw = o.raw ?? made.raw;
  const doc = o.doc ?? made.doc;
  await ensureDirNoFollow(scopeDir, 'out', { mode: 0o700 });
  const options = { mode: 'create-exclusive', fileMode: 0o600 } as const;
  if (o.skip !== 'raw') {
    await writeFileNoFollow(scopeDir, 'out/raw.bin', o.onDisk?.raw ?? raw, options);
  }
  if (o.skip !== 'outcome') {
    await writeFileNoFollow(scopeDir, 'out/outcome.json', o.onDisk?.doc ?? doc, options);
  }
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
export const stoppedFrame = (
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

// ---- the lease ----

/** An env-only lease: one home volume the broker created, mounted as the CLI's auth home. The value is a fresh secret. */
export function fakeLease(secret: string): Lease {
  const volume = `haive-auth-${hex(6)}`;
  const seal = hex(24);
  return {
    credentialRef: 'cred_abcdefgh',
    leaseId: 'lease-1',
    ownedVolumes: [volume],
    mounts: [{ source: volume, target: '/home/node/.claude', readOnly: false, kind: 'auth' }],
    delivery: () => ({
      env: Object.assign(Object.create(null) as Record<string, string>, {
        [`TOK${'EN'}_VALUE`]: secret,
      }),
      privateEnvNames: [`TOK${'EN'}_VALUE`],
    }),
    sealValues: () => [seal],
    toJSON: () => ({ leaseId: 'lease-1' }),
  } as unknown as Lease;
}

// ---- the world ----

export interface JudgeWorldOver {
  /** The delivered prompt; short enough for argv by default. */
  prompt?: string;
  /** Applied to the profile BEFORE the spec, config digest and egress hash are derived from it. */
  profile?: Partial<JudgeProfile>;
  timeouts?: Partial<typeof TIMEOUTS>;
  callLimits?: JudgePortOptions['callLimits'];
  outcomeMaxBytes?: number;
  checkImpl?: () => Promise<void>;
  acquireImpl?: () => Promise<Lease>;
  /** Replaces the broker finish result; the default is a verified finish. */
  finishImpl?: () => Promise<unknown>;
  /** Replaces the lease the broker hands out. */
  lease?: (base: Lease) => Lease;
  withoutRunChild?: boolean;
  childMode?: ChildMode;
  monotonic?: () => number;
  reportRunFrameSent?: boolean;
}

export const SHORT_PROMPT = 'Synthetic judge prompt: decide each fact. Return JSON only.';

/** Everything one test needs: the port, its fakes and one ordered log of every docker stage, broker call and child call. */
export function judgeWorld(over: JudgeWorldOver = {}) {
  const secret = hex(24);
  const events: string[] = [];
  const root = tempDir('bench-judge-port-');
  const fake = new FakeEgressDocker();
  fake.addImage(GATEWAY);
  fake.addImage(SANDBOX);
  fake.logsOf = () => ({ stdout: GOOD_LOG });
  const docker: DockerPort = (args, o) => {
    events.push(`docker:${args.slice(0, args[0] === 'image' ? 3 : 2).join(' ')}`);
    return fake.port(args, o);
  };
  const probe: ProbeRunner = async (run) => ({
    stdout: run.checks.map((c: ProbeCheck) => `${c.id}\t${outcomeOf(c)}`).join('\n') + '\n',
  });

  // The spec comes from the real builder; the profile pins what that spec and the gateway measure.
  const prompt = over.prompt ?? SHORT_PROMPT;
  const promptSha256 = sha256(prompt);
  const base = judgeProfile({
    imageIdentity: SANDBOX,
    limits: { ...RUN_LIMITS },
    credentialRef: 'cred_abcdefgh',
    ...over.profile,
  });
  const spec: CliCommandSpec = buildJudgeSpec({ built: { prompt, promptSha256 }, profile: base });
  const profile: JudgeProfile = {
    ...base,
    configSha256: judgeConfigSha256(spec, promptSha256),
    ...(over.profile && Object.hasOwn(over.profile, 'egressHash')
      ? {}
      : { egressHash: judgeEgressHash(base.transport, GATEWAY) }),
  };
  const req: JudgeExecRequest = {
    observationId: randomUUID(),
    slotId: 'slot-a',
    repeatIndex: 0,
    profile,
    spec,
    promptSha256,
    limits: { ...profile.limits },
  };
  const preflightReq = (): JudgePreflightRequest => ({
    profile: req.profile,
    repeatIndex: 0,
    observationId: null,
  });

  const baseLease = fakeLease(secret);
  const lease = over.lease ? over.lease(baseLease) : baseLease;
  const broker = {
    checkCalls: [] as string[],
    acquireCalls: [] as unknown[],
    finishCalls: [] as Lease[],
    check: async (ref: string) => {
      broker.checkCalls.push(ref);
      events.push('check');
      await over.checkImpl?.();
    },
    acquire: async (r: unknown) => {
      broker.acquireCalls.push(r);
      events.push('acquire');
      return over.acquireImpl ? over.acquireImpl() : lease;
    },
    finish: async (l: Lease) => {
      broker.finishCalls.push(l);
      events.push('finish');
      return over.finishImpl
        ? over.finishImpl()
        : { ok: true as const, carried: false, generation: 1 };
    },
  };

  const child = {
    mode: (over.childMode ?? 'ok') as ChildMode,
    calls: [] as Array<{
      frame: RunFrame;
      ctx: { signal: AbortSignal; scopeDir: string; deadlineMs: number };
      /** Whether the public wrappers directory existed in the scope when the child was called. */
      wrappersDirExisted: boolean;
    }>,
    /** Replace to script a call; the default follows `mode`. */
    run: undefined as
      | undefined
      | ((
          frame: RunFrame,
          ctx: Parameters<NonNullable<JudgePortOptions['runChild']>>[1],
        ) => Promise<ResultFrame>),
    outOpts: {} as OutOpts,
    /** Every frame the child returned, in order. */
    results: [] as ResultFrame[],
  };
  const defaultRun = async (frame: RunFrame, ctx: { scopeDir: string }): Promise<ResultFrame> => {
    switch (child.mode) {
      case 'reject':
        throw new Error(`child exploded ${randomUUID()}`);
      case 'hang':
        return never<ResultFrame>();
      case 'failed':
        return stoppedFrame(frame.names, 'failed', 'invocation_failed');
      case 'refused':
        return stoppedFrame(frame.names, 'refused', 'mount_bind_arbitrary');
      case 'bad-frame':
        return { kind: 'not-a-result' } as never;
      case 'bad-digest':
        return executedFrame(ctx.scopeDir, frame.names, {
          onDisk: { raw: Buffer.alloc(makeRawLength(), 7) },
        });
      case 'missing-file':
        return executedFrame(ctx.scopeDir, frame.names, { skip: 'outcome' });
      default:
        return executedFrame(ctx.scopeDir, frame.names, child.outOpts);
    }
  };

  const options: JudgePortOptions = {
    artifactRoot: root,
    liveInstallId: 'live_a',
    experimentId: randomUUID(),
    docker,
    broker: broker as never,
    gatewayImageId: GATEWAY,
    probe,
    sandbox: { caps: { ...SANDBOX_CAPS }, tmpfsBytes: 64 << 20 },
    callLimits: { ...CALL_LIMITS, ...over.callLimits },
    outcomeMaxBytes: over.outcomeMaxBytes ?? OUTCOME_MAX,
    timeouts: { ...TIMEOUTS, ...over.timeouts },
    monotonic: over.monotonic,
    startStores: async () => ({
      postgres: { id: hex(32), name: 'private-pg' },
      provisionRetrieval: async () => {
        throw new Error('unexpected_retrieval');
      },
      child: {
        databaseUrl: 'postgres://private_role:private_pass@127.0.0.1:55432/private_db',
        redisUrl: 'redis://:private_pass@127.0.0.1:56379',
        launch: {
          db: { database: 'private_db', role: 'private_role', nonce: 'a', startedAt: 'b' },
          redis: { nonce: 'c', runId: 'd', forbiddenPorts: [6379] },
        },
        endpoints: {
          database: { forbidden: [{ host: '127.0.0.1', port: 5432 }], resolve: async () => [] },
          redis: { forbidden: [{ host: '127.0.0.1', port: 6379 }], resolve: async () => [] },
        },
      },
      close: async () => undefined,
    }),
    ...(over.withoutRunChild
      ? {}
      : {
          runChild: (frame, ctx) => {
            if (over.reportRunFrameSent !== false) ctx.onRunFrameSent();
            child.calls.push({
              frame,
              ctx,
              wrappersDirExisted: existsSync(path.join(ctx.scopeDir, 'wrappers')),
            });
            events.push('runChild');
            const running = (child.run ?? defaultRun)(frame, ctx);
            const mark = () => events.push('runChild.settled');
            running.then((r) => {
              child.results.push(r);
              mark();
            }, mark);
            return running;
          },
        }),
  };
  const port = createJudgePort(options);
  const timeouts = { ...TIMEOUTS, ...over.timeouts };
  return {
    secret,
    events,
    root,
    scopes: path.join(root, 'scopes'),
    fake,
    broker,
    lease,
    child,
    req,
    profile,
    spec,
    prompt,
    promptSha256,
    port,
    options,
    timeouts,
    preflightReq,
    deadlineMs: profile.limits.timeoutMs + timeouts.releaseMs,
    spanMs:
      timeouts.childReadyMs +
      profile.limits.timeoutMs +
      timeouts.releaseMs +
      timeouts.childCleanupMs,
    execute: (signal?: AbortSignal) => port.execute(req, { signal }),
  };
}
export type JudgeWorld = ReturnType<typeof judgeWorld>;

/** The length of the digested real stream: other bytes of this length disagree with the digest only by content. */
function makeRawLength(): number {
  return childOutput('x').raw.length;
}

// ---- scans and facts ----

const jsonOf = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && (x as { type?: string }).type === 'Buffer'
      ? Buffer.from((x as { data: number[] }).data).toString('utf8')
      : x,
  );

/** Whether `secret` appears, raw or JSON-escaped, anywhere in `v`. */
export const leaks = (v: unknown, secret: string): boolean => {
  const s = jsonOf(v);
  return s.includes(secret) || s.includes(JSON.stringify(secret).slice(1, -1));
};

/** What the fake docker recorded that could carry a value: every argv, every opts.env, every container env value. */
export const dockerRecord = (fake: FakeEgressDocker) => ({
  argv: fake.calls,
  env: fake.callOpts.map((o) => o?.env ?? null),
  containerEnv: fake.containers.map((c) => c.envValues),
});

/** A `volume create` argv that asks for a host-path-backed volume. */
export const bindBacked = (argv: readonly string[]): boolean =>
  argv[0] === 'volume' &&
  argv[1] === 'create' &&
  argv.some((a) => a === '--driver' || /^(type=none|o=bind|device=)/.test(a));

/** The ids and names the fake docker was asked to remove, by verb. */
export function removalTargets(fake: FakeEgressDocker) {
  const rm = (verb: (a: string[]) => boolean, at: number) =>
    fake.calls.filter(verb).map((a) => a[at]!);
  return {
    containers: rm((a) => a[0] === 'rm' && a[1] === '-f' && a[2] === '-v', 3),
    networks: rm((a) => a[0] === 'network' && a[1] === 'rm', 2),
    volumes: rm((a) => a[0] === 'volume' && a[1] === 'rm', 2),
  };
}

/** What the fake docker created, by kind, as removal targets (a volume is removed by name). */
export function createdTargets(fake: FakeEgressDocker) {
  const of = (kind: 'container' | 'network' | 'volume') =>
    fake.created.filter((c) => c.kind === kind).map((c) => (kind === 'volume' ? c.name : c.id));
  return { containers: of('container'), networks: of('network'), volumes: of('volume') };
}

/** Objects of another owner already on the docker: cleanup must leave every one. */
export function seedForeign(fake: FakeEgressDocker) {
  const network = {
    id: hex(32),
    name: `foreign-net-${hex(4)}`,
    labels: {},
    internal: true,
    options: {},
    index: 90,
  } as FakeNetwork;
  const volume = { id: `foreign-vol-${hex(4)}`, name: '', labels: {}, options: {} } as FakeVolume;
  volume.name = volume.id;
  const container = {
    id: hex(32),
    name: `foreign-ctr-${hex(4)}`,
    argv: [],
    flags: { labels: {} },
    networks: [],
    ips: {},
    running: true,
    envValues: {},
  } as unknown as FakeContainer;
  fake.networks.push(network);
  fake.volumes.push(volume);
  fake.containers.push(container);
  return { network, volume, container };
}

export { BrokerRefusal, type BrokerRefusalCode };
