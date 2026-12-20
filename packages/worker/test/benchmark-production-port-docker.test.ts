import {
  measureInstallation,
  type InstallationInventory,
} from '../src/benchmark/installation-measurement.js';
import { OBSERVATION_PORT_TIMEOUTS } from '../src/benchmark/observation-port.js';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { INSTALL_LABEL } from '@haive/shared/naming';
import type { Pack } from '@haive/module-benchmarks/contracts';

type RecordedCall = { cmd: string; args: string[]; env: Record<string, string> };
const recorder = vi.hoisted(() => ({ calls: [] as RecordedCall[] }));
// Every docker client call and the host child are child_process spawns: the recorder shows what
// docker was asked and what the child was handed, and delegates to the real implementation.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: ((cmd: string, args: readonly string[], opts?: unknown) => {
      const env = (opts as { env?: Record<string, string> } | undefined)?.env ?? {};
      recorder.calls.push({ cmd, args: [...args], env: { ...env } });
      return (real.spawn as (...a: unknown[]) => unknown)(cmd, args, opts);
    }) as typeof real.spawn,
  };
});

import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import {
  createContestant,
  VERIFIER_UNWIRED_RECORD,
} from '../src/benchmark/contestant-composition.js';
import { routingHashFor } from '../src/benchmark/credential-registry.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import { limitsIdentity, type ObservationLimits } from '../src/benchmark/observation-limits.js';
import {
  createProductionObservationPort,
  ProductionPortRefusal,
  type ProductionPortInput,
} from '../src/benchmark/production-observation-port.js';
import { promptBytes, readPreparation } from '../src/benchmark/capture.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { RUN_MEMBER, openRunBundle } from '../src/benchmark/run-bundle.js';
import { RunJournal } from '../src/benchmark/run-journal.js';
import { runSlot, type ObservationPort, type RunDeps } from '../src/benchmark/run.js';
import { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { SANDBOX_UID } from '../src/sandbox/sandbox-identity.js';
import { SANDBOX_WORKDIR } from '../src/sandbox/sandbox-runner.js';
import { DEFAULT_SQUID_IMAGE } from '../src/sandbox/egress-gateway.js';
import { example, provider, replaceReads } from './support/benchmark-capture-example.js';
import { FakeStore, makeCohort, makeInput, makePack } from './support/benchmark-bench-support.js';

/**
 * Opt-in, offline: one whole `runSlot` through `createProductionObservationPort`, the factory the
 * later G3 command calls, against the real local docker with a STUB CLI. The real gateway proves its
 * egress (the probe opens the CONNECT tunnel the 5a gateway row opens, nothing is sent through it),
 * the real private Postgres and Redis start and migrate, and the real host child runs under tsx.
 * No model call, no real credential (the transport is gemini, env-delivered, the value is random),
 * no database of the dev stack (the controller uses a fake store). Retrieval is OFF in this row: its
 * image is a stand-in (alpine:3) that is only validated and inspected, never started. Never pulls
 * or builds. The production port labels everything owner `bench` with a per-observation install
 * label, so isolation is proven by read-only label listings; the safety net removes only names the
 * recorder saw this row create, resolving containers and networks to exact ids. An enabled run without the images FAILS: it never skips.
 */
const enabled = process.env.BENCHMARK_PRODUCTION_PORT_DOCKER_TEST === '1';
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const LIVE = 'live_t867p5c';
const KEY_NAME = ['GEMINI', 'API', 'KEY'].join('_');
const REFS = {
  gateway: DEFAULT_SQUID_IMAGE,
  sandbox: 'node:26-bookworm-slim',
  postgres: 'pgvector/pgvector:pg18',
  redis: 'redis:8.4-alpine',
  helper: 'alpine:3',
  retrieval: 'alpine:3',
} as const;

const docker = (args: string[], timeoutMs = 30_000) =>
  spawnAndCollect('docker', args, { timeoutMs });
const measured = (line: string) => {
  process.stdout.write(`measured ${line}\n`);
};
const lines = (text: string) => text.split('\n').filter((l) => l !== '');

// Setup scans once; each real child has its own production readiness window plus run/cleanup.
const CHILD_LIFECYCLE_MS = OBSERVATION_PORT_TIMEOUTS.childReadyMs + 300_000;
let installation: InstallationInventory;
let parent = '';
let images: Record<keyof typeof REFS, string>;
let pack: Pack;
let packRef = '';
let artifacts: ArtifactStore;
let registryDir = '';
let account = '';
let secretValue = '';
let ex: Awaited<ReturnType<typeof example>>;

const LIMITS_BASE: ObservationLimits = {
  timeoutMs: 120_000,
  maxRawBytes: 1 << 20,
  caps: { memoryMb: 256, cpus: 1, pidsLimit: 128 },
  tmpfsBytes: 16 << 20,
  helperCount: 0,
};

/** The stub CLI: reports what the sandbox sees (never the credential value), sleeps, then prints a marker. */
const stubScript = (sleepMs: number, marker: string) =>
  [
    "const fs = require('fs');",
    'const out = { uid: process.getuid(), cwd: process.cwd() };',
    "try { out.planted = fs.readFileSync('planted.txt', 'utf8'); } catch (e) { out.planted = e.code; }",
    "try { fs.writeFileSync('written.txt', 'from-sandbox'); out.write = 'ok'; } catch (e) { out.write = e.code; }",
    `out.credential = process.env['${KEY_NAME}'] === undefined ? 'absent' : 'present';`,
    'console.log(JSON.stringify(out));',
    `setTimeout(() => { console.log('${marker}'); }, ${sleepMs});`,
  ].join('\n');

interface World {
  port: ObservationPort;
  deps: RunDeps;
  store: FakeStore;
  input: { experimentId: string; slotId: string; approvedPlanHash: string; accountRef: string };
  experimentId: string;
  limits: ObservationLimits;
  proveMs: () => number | null;
  runId: () => string | null;
  onReserved: (fn: (runId: string) => void) => void;
}

async function buildWorld(
  over: {
    limits?: ObservationLimits;
    sleepMs: number;
    marker: string;
    images?: Partial<typeof images>;
  } = { sleepMs: 0, marker: '' },
  factoryOnly = false,
): Promise<World | ProductionPortInput> {
  const limits = over.limits ?? LIMITS_BASE;
  const profile = egressProfile('gemini');
  const cohort = makeCohort(pack) as Record<string, any>;
  cohort.images.agent = images.sandbox;
  cohort.transport.egressHash = allowlistIdentity(profile, images.gateway).hash;
  cohort.implementation.limitsHash = limitsIdentity(limits).hash;
  const planInput = makeInput(pack, {
    cohort,
    requestedModel: provider.model,
    cliVersion: provider.cliVersion,
  });
  const built = buildPlan(pack.manifest, planInput);
  const store = new FakeStore();
  await store.insertPack(pack, packRef);
  const experiment = await store.createExperiment(built.experimentInput);

  const stub = {
    prepareUnit: (async () => ({
      sourcePrompt: ex.prompt,
      dispatchPlan: {
        mode: 'run',
        invocation: {
          kind: 'cli',
          spec: {
            command: 'node',
            args: ['-e', stubScript(over.sleepMs, over.marker)],
            env: {},
            steerable: false,
            cwd: '/host/only',
          },
        },
        effectivePrompt: promptBytes(ex.ref, ex.ref.fixture.finalPrompt),
        effort: { level: 'high', source: 'step' },
      },
    })) as never,
    inspect: (async () => {
      throw new Error('unused');
    }) as never,
  };
  const input: ProductionPortInput = {
    childRuntime: {
      process: { node: process.versions.node, platform: process.platform, arch: process.arch },
      inventory: installation,
    },
    artifacts,
    store,
    registryDir,
    transport: 'gemini',
    images: { ...images, ...over.images },
    limits,
    contestant: async () =>
      ({
        provider: { ...provider, name: 'gemini', authMode: 'api_key' },
        effortLevel: 'high',
        transportPolicy: { model: null, effort: null, toolsOff: true },
        cacheTtl: '5m',
        steeringRequested: false,
      }) as never,
    pricing: { chosen: async () => null },
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LANG: process.env.LANG ?? 'C',
      HOME: process.env.HOME ?? homedir(),
      HAIVE_INSTALL_ID: LIVE,
    },
  };
  if (factoryOnly) return input;

  let reserved: (runId: string) => void = () => {};
  const port0 = await createProductionObservationPort(input, {
    createContestant: (d) => createContestant({ ...d, ...stub }),
    options: {
      timeouts: {
        proveMs: 200_000,
        finishMs: 60_000,
        childReadyMs: OBSERVATION_PORT_TIMEOUTS.childReadyMs,
      },
      // The restored repository: 0700 directory, 0600 planted file (the exec row's measured shape).
      restoreBase: async (_pack, _unit, scratchParent) => {
        const dir = join(scratchParent, 'repo');
        mkdirSync(dir, { mode: 0o700 });
        writeFileSync(join(dir, 'planted.txt'), 'planted-by-controller', { mode: 0o600 });
        return { anchor: scratchParent, directory: 'repo', release: async () => {} };
      },
    },
  });
  let provedMs: number | null = null;
  const port: ObservationPort = {
    preflight: (req) => port0.preflight(req),
    prove: async (req, opts) => {
      const t0 = performance.now();
      const r = await port0.prove!(req, opts);
      provedMs = performance.now() - t0;
      return r;
    },
    execute: (req, opts) => port0.execute(req, opts),
  };
  let currentRun: string | null = null;
  const deps: RunDeps = {
    store,
    journal: new RunJournal(artifacts.root),
    artifacts,
    port,
    now: () => new Date(),
    monotonic: () => performance.now(),
    maxInFlight: 1,
    hooks: {
      at: (point) => {
        if (point !== 'after_reserve') return;
        const run = [...store.runs.values()][0];
        currentRun = run?.id ?? null;
        if (currentRun) reserved(currentRun);
      },
    },
  };
  return {
    port,
    deps,
    store,
    experimentId: experiment.id,
    limits,
    input: {
      experimentId: experiment.id,
      slotId: built.plan.slots[0]!.id,
      approvedPlanHash: built.planHash,
      accountRef: account,
    },
    proveMs: () => provedMs,
    runId: () => currentRun,
    onReserved: (fn) => {
      reserved = fn;
    },
  };
}

const labelListings = async (label: string) => {
  const out: Record<string, string[]> = {};
  for (const [name, args] of [
    ['containers', ['ps', '-a', '-q', '--no-trunc', '--filter', `label=${INSTALL_LABEL}=${label}`]],
    [
      'networks',
      ['network', 'ls', '-q', '--no-trunc', '--filter', `label=${INSTALL_LABEL}=${label}`],
    ],
    ['volumes', ['volume', 'ls', '-q', '--filter', `label=${INSTALL_LABEL}=${label}`]],
  ] as const) {
    const r = await docker([...args]);
    expect(r.exitCode).toBe(0);
    out[name] = lines(r.stdout);
  }
  return out;
};

/** Every file under a directory, as buffers. */
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? filesUnder(join(dir, d.name)) : [join(dir, d.name)],
  );
const leaksIn = (root: string, needle: string): string[] =>
  filesUnder(root).filter((f) => readFileSync(f).includes(needle));

/** Names this row's own process asked docker to create, by exact name, from the recorder. */
const createdNames = (): { kind: 'container' | 'network' | 'volume'; name: string }[] => {
  const out: { kind: 'container' | 'network' | 'volume'; name: string }[] = [];
  for (const c of recorder.calls) {
    if (c.cmd !== 'docker') continue;
    const a = c.args;
    if (a[0] === 'network' && a[1] === 'create') out.push({ kind: 'network', name: a.at(-1)! });
    else if (a[0] === 'volume' && a[1] === 'create') out.push({ kind: 'volume', name: a.at(-1)! });
    else if (a[0] === 'run' || a[0] === 'create') {
      const at = a.indexOf('--name');
      if (at >= 0) out.push({ kind: 'container', name: a[at + 1]! });
    }
  }
  return out;
};

describe.skipIf(!enabled)('benchmark production observation port against real docker', () => {
  beforeAll(async () => {
    installation = await measureInstallation();
  }, OBSERVATION_PORT_TIMEOUTS.childReadyMs + 60_000);

  beforeAll(async () => {
    const resolved = {} as Record<string, string>;
    for (const [key, ref] of Object.entries(REFS)) {
      const r = await docker(['image', 'inspect', '--format', '{{.Id}}', ref], 15_000);
      const id = r.stdout.trim();
      if (r.exitCode !== 0 || !IMAGE_ID.test(id)) {
        throw new Error(
          `local image ${ref} is absent or docker is unavailable; this row never pulls or builds`,
        );
      }
      resolved[key] = id;
    }
    images = resolved as typeof images;
    // MEASURED (5a/5b rows): Docker Desktop binds a directory under the WSL home; /tmp is not one the daemon sees.
    parent = mkdtempSync(join(homedir(), '.t867p5c-prodport-'));
    chmodSync(parent, 0o700);
    const root = join(parent, 'artifacts');
    mkdirSync(root, { mode: 0o700 });
    registryDir = join(parent, 'registry');
    mkdirSync(join(registryDir, 'locks'), { recursive: true, mode: 0o700 });
    mkdirSync(join(registryDir, 'secrets'), { mode: 0o700 });
    artifacts = await ArtifactStore.open(root);

    account = `cred_${randomBytes(6).toString('hex')}`;
    secretValue = randomBytes(24).toString('hex');
    writeFileSync(
      join(registryDir, 'registry.json'),
      JSON.stringify({
        version: 1,
        entries: {
          [account]: {
            cli: 'gemini',
            authMode: 'api_key',
            label: 'p5c-docker-test',
            routingHash: routingHashFor('gemini'),
            envNames: [KEY_NAME],
            state: 'ready',
          },
        },
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(registryDir, 'secrets', `${account}.json`),
      JSON.stringify({ [KEY_NAME]: secretValue }),
      {
        mode: 0o600,
      },
    );

    // A synthetic pack whose first fixture carries a real frozen preparation (the contestant reads it).
    ex = await example('07-phase-2-implement');
    // Retrieval is OFF in this row: the cohort pins no retrieval, so the frozen read set wires no rag.
    const frozen = readPreparation(ex.ref).readSet;
    replaceReads(ex.ref, { ...frozen, runtime: { ...frozen.runtime, ragMode: 'none' } });
    const reads = readPreparation(ex.ref).readSet;
    pack = makePack((m) => {
      m.inputs.fixtures[0] = { ...ex.ref.fixture, unitId: 'triage-a' } as never;
      // the preparation's own retrieval corpus is the one object the manifest must also reference
      m.inputs.retrieval = reads.retrieval.corpus as never;
    });
    const wanted = new Set<string>();
    const collect = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      if ('sha256' in value && 'bytes' in value) wanted.add((value as { sha256: string }).sha256);
      else Object.values(value).forEach(collect);
    };
    collect(pack.manifest);
    for (const [k, v] of ex.ref.objects) if (wanted.has(k)) pack.objects.set(k, v as Buffer);
    for (const k of [...pack.objects.keys()]) if (!wanted.has(k)) pack.objects.delete(k);
    const sha = randomBytes(32).toString('hex');
    await publishPack(pack, { parent: join(root, 'packs'), name: sha }, { private: true });
    packRef = `artifact:pack:sha256:${sha}`;
  }, 120_000);

  afterAll(async () => {
    try {
      // Safety net: resolve only names this process created, then remove containers/networks by id.
      const left: string[] = [];
      for (const { kind, name } of createdNames()) {
        const probe = await docker([
          kind,
          'inspect',
          ...(kind === 'volume' ? [] : ['--format', '{{.Id}}']),
          name,
        ]);
        if (probe.exitCode !== 0) continue;
        const id = kind === 'volume' ? name : probe.stdout.trim();
        if (kind !== 'volume') expect(id).toMatch(/^[a-f0-9]{64}$/);
        left.push(`${kind}:${id}`);
        await docker(kind === 'container' ? ['rm', '-f', '-v', id] : [kind, 'rm', id]);
        expect((await docker([kind, 'inspect', id])).exitCode).not.toBe(0);
      }
      measured(`safety net removed (should be none): ${JSON.stringify(left)}`);
      expect(left).toEqual([]);
    } finally {
      if (parent) rmSync(parent, { recursive: true, force: true });
    }
  }, 120_000);

  it(
    'runs one slot end to end through the production factory against real docker with a stub CLI',
    async () => {
      const marker = `stub-${randomBytes(8).toString('hex')}`;
      const mark = recorder.calls.length;
      const w = (await buildWorld({ sleepMs: 6000, marker })) as World;
      const stop = { done: false };
      const windows: { per: Record<string, string[]>; sandbox: string[] }[] = [];
      // The stub script (so the sandbox's argv) carries this run's marker; no other container's argv does.
      const sandboxByName = new Map<string, boolean>();
      let watcher: Promise<void> | undefined;
      w.onReserved((runId) => {
        const label = observationIdentity(
          { experiment: w.experimentId, observation: runId },
          LIVE,
        ).installId;
        // Back-to-back read-only docker calls: each real call is the turn, bounded by a wall-clock deadline.
        watcher = (async () => {
          const t0 = performance.now();
          while (!stop.done && performance.now() - t0 < CHILD_LIFECYCLE_MS) {
            const ls = await docker([
              'network',
              'ls',
              '--format',
              '{{.Name}}',
              '--filter',
              `label=${INSTALL_LABEL}=${label}`,
            ]);
            const per: Record<string, string[]> = {};
            for (const name of lines(ls.stdout)) {
              const r = await docker([
                'network',
                'inspect',
                '--format',
                '{{range .Containers}}{{.Name}}\n{{end}}',
                name,
              ]);
              if (r.exitCode === 0) per[name] = lines(r.stdout).sort();
            }
            const union = [...new Set(Object.values(per).flat())].sort();
            for (const n of union) {
              if (sandboxByName.has(n)) continue;
              const a = await docker(['inspect', '--format', '{{json .Args}}', n]);
              // A vanished container is not classified and is retried next sample unless it is gone.
              if (a.exitCode === 0) sandboxByName.set(n, a.stdout.includes(marker));
            }
            // Only the samples taken while the sandbox is a member count.
            const sandbox = union.filter((n) => sandboxByName.get(n) === true);
            if (sandbox.length > 0) windows.push({ per, sandbox });
          }
        })();
      });

      const result = await runSlot(w.deps, w.input);
      stop.done = true;
      await watcher;
      if (result.status !== 'finalized') measured(`not finalized: ${JSON.stringify(result)}`);
      expect(result.status).toBe('finalized');
      if (result.status !== 'finalized') return;
      const calls = recorder.calls.slice(mark);

      const contextShown = (await docker(['context', 'show'])).stdout.trim();
      measured(
        `docker context show: ${contextShown}; productionDockerPort accepted it (the factory built the port from it)`,
      );
      // The sandbox is identified by the stub marker in its argv. Among the samples that contain it, the
      // most frequent member set of the internal network is the steady one; the gateway is the member
      // that is also on the upstream network in the same sample.
      const inName = (per: Record<string, string[]>) =>
        Object.keys(per).find((n) => n.includes('-egress-in-'));
      const upName = (per: Record<string, string[]>) =>
        Object.keys(per).find((n) => n.includes('-egress-up-'));
      const counts = new Map<string, { n: number; w: (typeof windows)[number] }>();
      for (const x of windows) {
        const members = x.per[inName(x.per) ?? ''] ?? [];
        if (members.length < 2 || !members.some((m) => x.sandbox.includes(m))) continue;
        const key = members.join('|');
        counts.set(key, { n: (counts.get(key)?.n ?? 0) + 1, w: x });
      }
      const steady = [...counts.values()].sort((x, y) => y.n - x.n)[0];
      expect(steady).toBeDefined();
      const per = steady!.w.per;
      const internal = per[inName(per)!]!;
      const upstream = per[upName(per) ?? ''] ?? [];
      const sandboxMember = steady!.w.sandbox.filter((n) => internal.includes(n));
      measured(
        `observation network ${inName(per)} members while the sandbox ran: ${JSON.stringify(internal)} (${steady!.n} of ${windows.length} samples); upstream network ${upName(per)} members: ${JSON.stringify(upstream)}; the sandbox member was identified by the stub marker in its argv: ${JSON.stringify(sandboxMember)}`,
      );
      measured(`prove took ${Math.round(w.proveMs() ?? -1)} ms`);
      measured(`gateway image id used: ${images.gateway}`);
      measured(
        `result outcome: ${result.result.outcome}; exclusions ${JSON.stringify(result.result.exclusions)}`,
      );
      const bundleEarly = await artifacts.getBundle(result.result.artifactRef!);
      const evidenceDoc = (await bundleEarly.member(RUN_MEMBER.evidence))!.toString('utf8');
      measured(`evidence member: ${evidenceDoc}`);
      // Exactly the gateway (also on the upstream network) and the sandbox; the retrieval container is absent.
      expect(internal).toHaveLength(2);
      expect(upstream).toHaveLength(1);
      expect(sandboxMember).toHaveLength(1);
      expect(internal).toContain(upstream[0]);
      expect([...internal].sort()).toEqual([sandboxMember[0]!, upstream[0]!].sort());
      expect(sandboxMember[0]).not.toBe(upstream[0]);
      expect(internal.some((n) => n.includes('retrieval'))).toBe(false);

      const bundle = await artifacts.getBundle(result.result.artifactRef!);
      const view = openRunBundle(bundle);
      const members = bundle.manifest.members.map((m) => `${m.name}:${m.complete}`);
      measured(`bundle members: ${JSON.stringify(members)}`);
      const answer = (await view.answer())!.toString('utf8');
      const report = JSON.parse(answer.split('\n').find((l) => l.startsWith('{'))!) as Record<
        string,
        unknown
      >;
      measured(`stub report from inside the sandbox: ${JSON.stringify(report)}`);
      expect(answer).toContain(marker);
      expect(report).toMatchObject({
        uid: SANDBOX_UID,
        cwd: SANDBOX_WORKDIR,
        planted: 'planted-by-controller',
        write: 'ok',
        credential: 'present',
      });
      // The stub exited 0 but reports no token usage or served model, so the settlement cannot call it a
      // known success: failed, with the unverifiable-environment exclusion (settlement.ts rows 9-10).
      expect(JSON.parse(evidenceDoc)).toMatchObject({ exitCode: 0, termination: 'exit' });
      expect(result.result.outcome).toBe('failed');
      expect(result.result.exclusions).toContain('environment_unverifiable');
      // An isolated-once unit: the verifier member is the pinned unwired record, published incomplete.
      expect((await view.verifier())!.toString('utf8')).toBe(VERIFIER_UNWIRED_RECORD);
      expect(view.isComplete(RUN_MEMBER.verifier)).toBe(false);
      expect(view.isComplete(RUN_MEMBER.answer)).toBe(true);
      const isolation = JSON.parse(
        (await bundle.member(RUN_MEMBER.isolation))!.toString('utf8'),
      ) as Record<string, unknown>;
      expect(isolation.image).toBe(images.sandbox);
      expect('retrieval' in isolation).toBe(false);
      expect(view.isComplete(RUN_MEMBER.isolation)).toBe(true);

      // The run id is the observation id: the install label of every object the observation owned.
      const label = observationIdentity(
        { experiment: w.experimentId, observation: result.runId },
        LIVE,
      ).installId;
      const left = await labelListings(label);
      measured(`label listings after the run for ${label}: ${JSON.stringify(left)}`);
      expect(left).toEqual({ containers: [], networks: [], volumes: [] });

      // The credential value is in no artifact file, no recorded argv and no recorded env.
      const planted = join(artifacts.root, 'scan-control.txt');
      writeFileSync(planted, secretValue);
      expect(leaksIn(artifacts.root, secretValue)).toEqual([planted]);
      rmSync(planted);
      expect(leaksIn(artifacts.root, secretValue)).toEqual([]);
      const argvText = JSON.stringify(calls.map((c) => c.args));
      const envText = JSON.stringify(calls.map((c) => c.env));
      expect(argvText.includes(secretValue)).toBe(false);
      expect(envText.includes(secretValue)).toBe(false);
      expect(`${argvText}${secretValue}`.includes(secretValue)).toBe(true);
      measured(
        `recorded spawns: ${calls.length} (docker ${calls.filter((c) => c.cmd === 'docker').length}, other ${JSON.stringify([...new Set(calls.filter((c) => c.cmd !== 'docker').map((c) => c.cmd))])}); secret absent from every argv and env`,
      );
      measured(
        `the bound artifact root ${artifacts.root.replace(homedir(), '~')} (under the WSL home) worked`,
      );
    },
    CHILD_LIFECYCLE_MS,
  );

  it(
    'refuses a missing image before creating any docker object',
    async () => {
      const mark = recorder.calls.length;
      const input = (await buildWorld(
        {
          sleepMs: 0,
          marker: '',
          images: { retrieval: `sha256:${randomBytes(32).toString('hex')}` },
        },
        true,
      )) as ProductionPortInput;
      const err = await createProductionObservationPort(input, {}).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ProductionPortRefusal);
      expect((err as ProductionPortRefusal).code).toBe('image_missing');
      expect((err as ProductionPortRefusal).detail).toBe('retrieval');
      const seen = recorder.calls
        .slice(mark)
        .filter((c) => c.cmd === 'docker')
        .map((c) => c.args[0]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((a) => a === 'image' || a === 'context')).toBe(true);
      measured(`refusal docker verbs: ${JSON.stringify([...new Set(seen)])}`);
    },
    CHILD_LIFECYCLE_MS,
  );

  it(
    'a run cut at the deadline leaves nothing',
    async () => {
      const marker = `stub-${randomBytes(8).toString('hex')}`;
      const limits = { ...LIMITS_BASE, timeoutMs: 8000 };
      const w = (await buildWorld({ limits, sleepMs: 120_000, marker })) as World;
      const result = await runSlot(w.deps, w.input);
      if (result.status !== 'finalized') measured(`not finalized: ${JSON.stringify(result)}`);
      expect(result.status).toBe('finalized');
      if (result.status !== 'finalized') return;
      measured(`deadline run outcome: ${result.result.outcome}`);
      const label = observationIdentity(
        { experiment: w.experimentId, observation: result.runId },
        LIVE,
      ).installId;
      const left = await labelListings(label);
      measured(`label listings after the deadline run for ${label}: ${JSON.stringify(left)}`);
      expect(left).toEqual({ containers: [], networks: [], volumes: [] });
      expect(result.result.outcome).toBe('timed_out');
      expect(leaksIn(artifacts.root, secretValue)).toEqual([]);
    },
    CHILD_LIFECYCLE_MS,
  );
});
