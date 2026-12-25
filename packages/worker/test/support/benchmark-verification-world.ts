import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION, gradeImplementation, toGradeDto } from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { ExperimentRow, RunRow } from '@haive/module-benchmarks/store';
import type { TransportPolicy } from '../../src/cli-adapters/transport-policy.js';
import { ArtifactStore } from '../../src/benchmark/artifacts.js';
import { promptBytes, type FixtureRef } from '../../src/benchmark/capture.js';
import {
  CHILD_RESULT_KIND,
  type ResultFrame,
  type RunFrame,
} from '../../src/benchmark/child-protocol.js';
import { createContestant } from '../../src/benchmark/contestant-composition.js';
import { allowlistIdentity, egressProfile } from '../../src/benchmark/egress-profile.js';
import type { ProbeCheck } from '../../src/benchmark/egress-probe.js';
import type { ProbeRunner } from '../../src/benchmark/egress-probe-runner.js';
import { nativeReplayDeps, parseNativeAnswer } from '../../src/benchmark/native-replay.js';
import { outcomeDocument } from '../../src/benchmark/observation-executor.js';
import { limitsIdentity, type ObservationLimits } from '../../src/benchmark/observation-limits.js';
import {
  createObservationPort,
  type FinishScope,
  type ObservationPortOptions,
} from '../../src/benchmark/observation-port.js';
import type { prepareBenchmarkUnit } from '../../src/benchmark/prepare-unit.js';
import { BENCHMARK_LABEL, type DockerPort } from '../../src/benchmark/resource-owner.js';
import { replayRun, type ReplayDeps } from '../../src/benchmark/replay.js';
import {
  bundleMembers,
  type ObservationEvidence,
  type ObservationRequest,
} from '../../src/benchmark/run.js';
import { publishRunBundle } from '../../src/benchmark/run-bundle.js';
import { VERIFY_ROLE } from '../../src/benchmark/protected-verify.js';
import { canonicalizePlan } from '../../src/benchmark/verify-plan.js';
import { VERIFIER_BUILD } from '../../src/benchmark/verifier-member.js';
import type { ExecutionOutcome } from '../../src/queues/cli-exec/invocation-contracts.js';
import { example, provider } from './benchmark-capture-example.js';
import { makeCohort, makePack } from './benchmark-bench-support.js';
import { FakeEgressDocker } from './benchmark-egress-fake-docker.js';
import { BASE_CANDIDATE, FakeDocker, GRADING_KEY, made, php, tmp } from './benchmark-verify-kit.js';
import { vendorWithPlan, verificationPack, withGradingKey } from './benchmark-verification-pack.js';

const hex = (n = 16) => randomBytes(n).toString('hex');

export const REF_APP = php('reference app');
export const FIXED_APP = php('fixed app');
export const GATEWAY = `sha256:${hex(32)}`;
export const SANDBOX = `sha256:${hex(32)}`;
const PROFILE = egressProfile('claude-code');
const HOST = PROFILE.domains.find((d) => !d.startsWith('*'))!;
const GOOD_LOG =
  [
    `1700000000.100 172.30.1.5 CONNECT ${HOST}:443 200 TCP_TUNNEL`,
    '1700000000.200 172.30.1.5 CONNECT example.com:443 403 TCP_TUNNEL',
  ].join('\n') + '\n';
export const LIMITS: ObservationLimits = {
  timeoutMs: 600_000,
  maxRawBytes: 1 << 20,
  caps: { memoryMb: 512, cpus: 2, pidsLimit: 128 },
  tmpfsBytes: 64 << 20,
  helperCount: 2,
};
export const TIMEOUTS = {
  proveMs: 3_600_000,
  checkMs: 7_000,
  leaseMs: 5_000,
  releaseMs: 4_000,
  finishMs: 4_000,
  verifyMs: 2_500,
  childReadyMs: 1_000,
  childCleanupMs: 500,
};
const MODEL = 'claude-sonnet-5';
export const ANSWER = JSON.stringify({ summary: 'fixed', mutations: { 'src/App.php': FIXED_APP } });
const UNIT_PLAN_SPEC = {
  command: 'codex',
  args: ['exec', '--json'],
  cwd: '/host/only/path',
  env: { LANG: 'C' },
  timeoutMs: 1000,
  stdin: undefined,
};
const TRANSPORT = { model: null, effort: null, toolsOff: true } as unknown as TransportPolicy;

let implement: Awaited<ReturnType<typeof example>> | undefined;
/** The frozen implementation unit, built once per file (call it from a `beforeAll`, before fake timers). */
export async function implementExample() {
  implement ??= await example('07-phase-2-implement');
  return implement;
}

const outcomeOf = (c: ProbeCheck): string => {
  if (c.id.startsWith('pos-')) {
    return { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' }[c.kind]!;
  }
  return { tcp: 'closed', dns: 'unresolved', connect: 'http-403', get: 'http-403' }[c.kind]!;
};

const digest = (b: Buffer | string) => {
  const bytes = typeof b === 'string' ? Buffer.from(b) : b;
  return { bytes: bytes.length, sha256: sha256(bytes) };
};

/** What the real child does: writes <scopeDir>/out/{raw.bin,outcome.json} and reports their digests. */
function executedFrame(scopeDir: string, names: RunFrame['names'], answer: string): ResultFrame {
  const frames = [{ stream: 'stdout' as const, bytes: Buffer.from(answer) }];
  const bytes = frames[0]!.bytes.length;
  const evidence = {
    raw: { frames, retainedBytes: bytes, observedBytes: bytes, complete: true },
    termination: { cause: 'exit' as const, phase: 'after-create' as const },
    send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
    models: [{ channel: 'served' as const, model: MODEL, source: 'stream-json' as const }],
    cleanup: { status: 'verified-absent' as const },
    cleanupChecks: [],
    cleanupFailures: [],
  };
  const outcome = {
    exitCode: 0,
    rawOutput: answer,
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
  const raw = Buffer.from(answer);
  const doc = outcomeDocument(outcome, evidence);
  const out = path.join(scopeDir, 'out');
  mkdirSync(out, { mode: 0o700 });
  writeFileSync(path.join(out, 'raw.bin'), raw, { mode: 0o600 });
  writeFileSync(path.join(out, 'outcome.json'), doc, { mode: 0o600 });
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

function fakeLease(secret: string) {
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
    sealValues: () => [],
    toJSON: () => ({ leaseId: 'lease-1' }),
  };
}

export interface WorldOptions {
  /** Wire a reference (the health canary): an overlay written over the restored base. */
  reference?: boolean;
  /** Replaces the whole pack section; see `verificationPack`. */
  pack?: Partial<Parameters<typeof verificationPack>[1]>;
  /** Files the model writes into the repository (default: src/App.php); the answer lists the same. */
  edits?: Record<string, string>;
  /** Leave `deps.verification` out of the contestant. */
  unwired?: boolean;
  /** The verify image is not present locally. */
  imageAbsent?: boolean;
  /** Writes into the vendor directory after the plan pinned its hash. */
  mutateVendor?: (dir: string) => void;
  /** Mutates the cohort the experiment pins. */
  cohort?: (cohort: Record<string, any>, plan: { image: string; planSha256: string }) => void;
  /** Port timeouts over TIMEOUTS. */
  timeouts?: ObservationPortOptions['timeouts'];
  /** Fails the restore that verification asks for (the one under `<scope>/verify`). */
  verifyRestoreFails?: boolean;
  /** The model's own span, in ms of the injected clock. */
  modelMs?: number;
}

/** The verifier hash a cohort pins, computed here and not through `verifierHashOf`. */
export const pinnedVerifierHash = (planSha256: string): string =>
  sha256(canonicalJson({ build: VERIFIER_BUILD, planSha256 }));

/** One synthetic world: a real port and a real contestant over fake docker, fake child and fake restore. */
export async function verificationWorld(opts: WorldOptions = {}) {
  const ex = await implementExample();
  const { vendorDir, plan } = await vendorWithPlan();
  made.push(vendorDir);
  opts.mutateVendor?.(vendorDir);
  const planSha256 = sha256(Buffer.from(canonicalizePlan(plan)));
  const edits = opts.edits ?? { 'src/App.php': FIXED_APP };

  const f = ex.ref.fixture;
  const base: Pack = {
    manifest: {
      packId: ex.ref.packId,
      inputHash: 'c'.repeat(64),
      keyHash: hex(32),
      inputs: { fixtures: [f] },
    },
    objects: ex.ref.objects,
  } as unknown as Pack;
  const pack = withGradingKey(
    verificationPack(base, {
      plan,
      reference: opts.reference ? { overlay: { 'src/App.php': REF_APP } } : null,
      ...opts.pack,
    }),
  );

  const secret = hex(24);
  const events: string[] = [];
  const root = await tmp('verw-root');
  const egress = new FakeEgressDocker();
  egress.addImage(GATEWAY);
  if (!opts.imageAbsent) egress.addImage(plan.image);
  egress.logsOf = () => ({ stdout: GOOD_LOG });
  const verify = new FakeDocker();

  // Canary lane: the run whose scratch root holds the reference tree, told apart by its App.php.
  const verifyPort: DockerPort = async (args, options) => {
    if (args[0] === 'run' && verify.refRoot === undefined) {
      for (const arg of args) {
        const scratch = /src=(.*?\/verify\/[^/,]+)\//.exec(arg)?.[1];
        if (scratch === undefined) continue;
        try {
          if (readFileSync(path.join(scratch, 'candidate/src/App.php'), 'utf8') === REF_APP)
            verify.refRoot = scratch;
        } catch {
          /* not a candidate-bearing root */
        }
        break;
      }
    }
    return verify.port(args, options);
  };
  /** Holds every verify-side `rm` until opened. */
  const rmGate: { open: boolean; waiters: (() => void)[]; armed: boolean } = {
    open: true,
    waiters: [],
    armed: false,
  };
  const knownToVerify = (args: string[]): boolean => {
    const rows = [...verify.table.values()];
    const filter = args.includes('--filter') ? args[args.indexOf('--filter') + 1]! : '';
    const name = /^name=\^\/(.*)\$$/.exec(filter)?.[1];
    const id = filter.startsWith('id=') ? filter.slice(3) : undefined;
    if (name !== undefined) return rows.some((b) => b.name === name);
    if (id !== undefined) return rows.some((b) => b.id === id);
    const target = args[0] === 'rm' ? args.at(-1) : args[3];
    return rows.some((b) => b.id === target);
  };
  const docker: DockerPort = async (args, options) => {
    const verifyRun =
      args[0] === 'run' &&
      args.some(
        (a, i) => args[i - 1] === '--label' && a === `${BENCHMARK_LABEL.role}=${VERIFY_ROLE}`,
      );
    if (verifyRun) return verifyPort(args, options);
    if (['ps', 'rm', 'inspect'].includes(args[0]!) && knownToVerify(args)) {
      if (args[0] === 'rm' && !rmGate.open)
        await new Promise<void>((resolve) => rmGate.waiters.push(resolve));
      return verifyPort(args, options);
    }
    // The contestant asks `image inspect --format F <ref>`; the egress fake reads `image inspect <ref> --format F`.
    if (args[0] === 'image' && args[1] === 'inspect' && args[2] === '--format')
      return egress.port(['image', 'inspect', args[4]!, '--format', args[3]!], options);
    return egress.port(args, options);
  };
  const closeRmGate = () => {
    rmGate.open = false;
  };
  const openRmGate = () => {
    rmGate.open = true;
    for (const resolve of rmGate.waiters.splice(0)) resolve();
  };

  /** Holds the restore verification asks for, which ignores the abort signal, until opened. */
  const restoreGate: { held: boolean; waiters: (() => void)[] } = { held: false, waiters: [] };
  const restored: { parent: string; released: boolean }[] = [];
  const restoreBase: NonNullable<ReplayDeps['restoreBase']> = async (_pack, _unit, parent) => {
    if (opts.verifyRestoreFails && path.basename(parent) === 'verify')
      throw new Error('restore unavailable');
    if (restoreGate.held && path.basename(parent) === 'verify')
      await new Promise<void>((resolve) => restoreGate.waiters.push(resolve));
    const dir = path.join(parent, `replay-${randomUUID()}`);
    for (const [rel, text] of Object.entries(BASE_CANDIDATE)) {
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), text);
    }
    const entry = { parent, released: false };
    restored.push(entry);
    return {
      anchor: dir,
      directory: path.basename(dir),
      release: async () => {
        entry.released = true;
        await rm(dir, { recursive: true, force: true });
      },
    };
  };

  const snapshot = {
    unitId: f.unitId,
    sourcePromptHash: f.sourcePrompt.sha256,
    finalPromptHash: f.finalPrompt.sha256,
    requestedModel: provider.model,
    effort: 'high',
    effortSource: 'step',
    cliVersion: provider.cliVersion,
  };
  const dispatchPlan = {
    mode: 'run',
    invocation: { kind: 'cli', spec: { ...UNIT_PLAN_SPEC } },
    effectivePrompt: promptBytes(ex.ref as FixtureRef, f.finalPrompt),
    effort: { level: 'high', source: 'step' },
  };
  const real = createContestant({
    loadPack: async () => pack,
    contestant: async () => ({
      provider,
      effortLevel: 'high',
      transportPolicy: TRANSPORT,
      cacheTtl: '5m' as const,
      steeringRequested: false,
    }),
    sourceAnchor: '/anchor',
    prepareUnit: (async () => ({
      sourcePrompt: ex.prompt,
      dispatchPlan,
    })) as unknown as typeof prepareBenchmarkUnit,
    inspect: (async () => {
      throw new Error('unused');
    }) as never,
    ...(opts.unwired ? {} : { verification: { vendorDir, docker, restoreBase } }),
  });
  const finishes: { scope?: FinishScope }[] = [];
  const contestant = {
    // The frozen example retrieves; the port's retrieval wiring is not under test here.
    prepare: async (...args: Parameters<typeof real.prepare>) => ({
      ...(await real.prepare(...args)),
      retrieval: null,
    }),
    finish: (...args: Parameters<typeof real.finish>) => {
      finishes.push({ scope: args[1].scope });
      return real.finish(...args);
    },
  };

  const cohort = makeCohort(makePack()) as Record<string, any>;
  cohort.images.agent = SANDBOX;
  cohort.images.verifier = plan.image;
  cohort.implementation.verifierHash = pinnedVerifierHash(planSha256);
  cohort.transport.egressHash = allowlistIdentity(PROFILE, GATEWAY).hash;
  cohort.implementation.limitsHash = limitsIdentity(LIMITS).hash;
  opts.cohort?.(cohort, { image: plan.image, planSha256 });
  const experiment = { id: randomUUID(), cohort } as unknown as ExperimentRow;
  const run = { id: randomUUID(), snapshot } as unknown as RunRow;
  const req: ObservationRequest = {
    experiment,
    run,
    snapshot: run.snapshot,
    accountRef: 'cred_abcdefgh',
    wallMs: 1000,
  };

  const lease = fakeLease(secret);
  const broker = {
    finishCalls: [] as unknown[],
    acquires: 0,
    check: async () => undefined,
    acquire: async () => {
      broker.acquires += 1;
      events.push('acquire');
      return lease;
    },
    finish: async (l: unknown) => {
      broker.finishCalls.push(l);
      events.push('finish');
    },
  };
  const probe: ProbeRunner = async (r) => ({
    stdout: r.checks.map((c: ProbeCheck) => `${c.id}\t${outcomeOf(c)}`).join('\n') + '\n',
  });
  let clock = 0;
  const childCalls: RunFrame[] = [];
  const options: ObservationPortOptions = {
    artifactRoot: root,
    liveInstallId: 'live_a',
    transport: 'claude-code',
    docker,
    broker: broker as never,
    gatewayImageId: GATEWAY,
    sandboxImage: SANDBOX,
    limits: LIMITS,
    callLimits: { sleep: async () => undefined },
    probe,
    loadPack: async () => pack,
    prepare: contestant.prepare as never,
    finish: contestant.finish as never,
    restoreBase,
    timeouts: { ...TIMEOUTS, ...opts.timeouts },
    monotonic: () => clock,
    runChild: async (frame, ctx) => {
      ctx.onRunFrameSent();
      childCalls.push(frame);
      const repo = frame.repo;
      if (!repo) throw new Error('the frame carries no repository');
      for (const [rel, text] of Object.entries(edits)) {
        mkdirSync(path.dirname(path.join(repo.source, rel)), { recursive: true });
        writeFileSync(path.join(repo.source, rel), text);
      }
      clock += opts.modelMs ?? 0;
      return executedFrame(ctx.scopeDir, frame.names, ANSWER);
    },
  };
  const port = createObservationPort(options);
  return {
    plan,
    planSha256,
    pack,
    req,
    port,
    root,
    scopes: path.join(root, 'scopes'),
    egress,
    verify,
    broker,
    events,
    restored,
    restoreBase,
    finishes,
    childCalls,
    advanceClock: (ms: number) => {
      clock += ms;
    },
    closeRmGate,
    openRmGate,
    rmWaiting: () => rmGate.waiters.length,
    dockerCalls: () => egress.calls.length + verify.calls.length,
    holdVerifyRestore: () => {
      restoreGate.held = true;
    },
    restoreWaiting: () => restoreGate.waiters.length,
    openVerifyRestore: () => {
      restoreGate.held = false;
      for (const resolve of restoreGate.waiters.splice(0)) resolve();
    },
  };
}
export type VerificationWorld = Awaited<ReturnType<typeof verificationWorld>>;

/** Publishes the evidence the port returned as `runSlot` would, then grades it through the real `replayRun`. */
export async function gradeThroughReplay(w: VerificationWorld, ev: ObservationEvidence) {
  const dir = await tmp('verw-replay');
  const artifacts = await ArtifactStore.open(dir);
  const built = bundleMembers(ev);
  const runId = w.req.run!.id;
  const artifactRef = await publishRunBundle(artifacts, { runId, members: built.members });
  const manifest = w.pack.manifest;
  const keyHash = manifest.keyHash;
  const deps: ReplayDeps = {
    store: {
      getRun: async () =>
        ({
          id: runId,
          packId: manifest.packId,
          inputHash: manifest.inputHash,
          keyHash,
          snapshot: w.req.snapshot,
          outcome: 'succeeded',
          result: {
            artifactRef,
            preApplyHash: built.preApplyHash,
            postApplyHash: ev.postApplyHash ?? null,
          },
        }) as never,
      getPack: async () =>
        ({
          packId: manifest.packId,
          inputHash: manifest.inputHash,
          keyHash,
          manifest,
          artifactRef: `artifact:pack:sha256:${hex(32)}`,
        }) as never,
      getGrade: async () => null,
      listGrades: async () => ({ items: [], nextCursor: null }),
      appendGrade: async () => undefined,
    },
    artifacts,
    loadPack: async () => w.pack,
    restoreBase: w.restoreBase,
    ...nativeReplayDeps(),
    parseAnswer: parseNativeAnswer,
    grade: (input) => {
      const graded = gradeImplementation(
        GRADING_KEY,
        'impl-a',
        input.output,
        input.recorded ?? undefined,
      );
      return { grade: toGradeDto(graded), identity: graded.identity };
    },
    scratchParent: dir,
    builds: { apply: null, parser: nativeReplayDeps().builds!.parser, grader: GRADER_VERSION },
  };
  const result = await replayRun(deps, { runId, graderVersion: GRADER_VERSION });
  const bundle = await artifacts.getBundle(artifactRef);
  return { result, bundle, members: built.members };
}
