import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const services = vi.hoisted(() => ({
  database: vi.fn(() => {
    throw new Error('Forbidden database');
  }),
  redis: vi.fn(() => {
    throw new Error('Forbidden Redis');
  }),
  executor: vi.fn(() => {
    throw new Error('Forbidden model executor');
  }),
  boot: vi.fn(() => {
    throw new Error('Forbidden worker boot import');
  }),
}));
vi.mock('postgres', () => ({ default: services.database }));
vi.mock('ioredis', () => ({ default: services.redis, Redis: services.redis }));
vi.mock('../src/index.js', () => services.boot());
vi.mock('../src/bootstrap.js', () => services.boot());
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  executeByKind: services.executor,
  executeCliSpec: services.executor,
}));

import {
  canonicalJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { RAG_TEXT_CONFIG_SQL } from '@haive/shared/rag';
import {
  CAPTURE_TEXT_CONFIG,
  runCapture,
  type CaptureDeps,
  type CaptureRequest,
} from '../src/benchmark/capture-controller.js';
import { CAPTURE_SOURCE_INVENTORY } from '../src/benchmark/capture-inventory.js';
import {
  CAPTURE_UNIT_IDS,
  decodeAuthoring,
  type CaptureUnitId,
  type LoadedAuthoring,
} from '../src/benchmark/authored-inputs.js';
import { capturePreparedDispatch, promptBytes } from '../src/benchmark/capture.js';
import { deriveTriage } from '../src/benchmark/derive/triage.js';
import type { UnitDerivation } from '../src/benchmark/derive/types.js';
import { captureBenchmarkUnit, dispatchProfile } from '../src/benchmark/prepare-unit.js';
import type { RuntimeEvidence } from '../src/benchmark/runtime-evidence.js';
import { withWorktreeGitBoundary } from '../src/repo/worktree-git-boundary.js';
import { authoredPacket } from './support/benchmark-authoring.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Synthetic',
      '-c',
      'user.email=synthetic@invalid.test',
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
      encoding: 'utf8',
    },
  ).trim();

const BUILD = `commit:${'a'.repeat(40)}`;
const PREP_IMAGE = `sha256:${sha256('prep')}`;
const VERIFY_IMAGE = `sha256:${sha256('verify')}`;
const uuid = '22222222-2222-4222-8222-222222222222';
const evidence: RuntimeEvidence = {
  version: 's4b-runtime-evidence-v1',
  preparationImageId: PREP_IMAGE,
  verificationImageId: VERIFY_IMAGE,
  toolchain: null,
};
const inspectImage = async (id: string) => ({ exists: true, imageId: id });
const attestDeps = { computeStamp: async () => BUILD };

const identityOf = (unitId: string) => ({
  stepId: unitId.startsWith('implement-')
    ? '07-phase-2-implement'
    : unitId === 'plan-expand-c'
      ? '01-plan-build'
      : unitId === 'peer-review-c'
        ? '08c-code-review'
        : '00-triage',
  shape:
    unitId === 'plan-expand-c' || unitId === 'peer-review-c'
      ? ('mining' as const)
      : ('llm' as const),
  agentId:
    unitId === 'plan-expand-c'
      ? `plan-expand-${uuid}-p1`
      : unitId === 'peer-review-c'
        ? 'peer-reviewer'
        : null,
  seat: unitId === 'plan-expand-c' ? 'expand' : unitId === 'peer-review-c' ? 'peer-reviewer' : null,
});

const fakeDetect: Record<string, Record<string, unknown>> = {
  implement: {
    specSummary: '',
    spec: '',
    specView: '',
    sandboxWorkspacePath: '/haive/workdir',
    gateFeedback: '',
    fixContext: null,
    fixIsHuman: false,
    fixMarked: false,
    fixGuidance: '',
    sameCheckRepeat: null,
    priorFixContext: '',
    round: 0,
    planImpact: '',
    browserTesting: false,
  },
  plan: {
    mode: 'from_repo',
    repositoryId: null,
    existingNodeCount: 0,
    hasRoot: false,
    kbFiles: [],
    brief: '',
    repoName: '',
  },
  peer: {
    spec: '',
    implementationFiles: { files: [], total: 0, truncated: false },
    debtBlock: '',
    level: 'none',
    promptDefectCapture: false,
    reviewDimensionIds: [],
  },
};
const fakeDerivation =
  (kind: keyof typeof fakeDetect): UnitDerivation =>
  async () => ({
    detect: structuredClone(fakeDetect[kind]!),
    form: {},
    upstream: {},
    plan:
      kind === 'plan'
        ? { nodes: [{ id: uuid, version: 1 }], targetId: uuid, expectedVersion: 1 }
        : { nodes: [], targetId: null, expectedVersion: null },
    hostPathBindings: [],
    preparationReads: [],
  });
const derivations = (): Record<CaptureUnitId, UnitDerivation> => ({
  'triage-a': deriveTriage,
  'triage-b': deriveTriage,
  'triage-c': deriveTriage,
  'implement-a': fakeDerivation('implement'),
  'implement-b': fakeDerivation('implement'),
  'plan-expand-c': fakeDerivation('plan'),
  'peer-review-c': fakeDerivation('peer'),
});

/** Real triage capture/replay; the four units without derivations get consistent fixtures. */
const hybridCapture: NonNullable<CaptureDeps['captureUnit']> = async (args, ctx) => {
  const { unitId } = args.identity;
  if (unitId.startsWith('triage')) return captureBenchmarkUnit(args, ctx);
  const ref = await capturePreparedDispatch(
    {
      ...args.identity,
      packId: args.packId,
      provenance: args.provenance,
      readSet: args.readSet,
      sourcePrompt: `source ${unitId}`,
      adaptedPrompt: withWorktreeGitBoundary(
        `final ${unitId}`,
        args.readSet.runtime.worktreeGitBoundary,
      ),
      sourceHashes: args.sourceHashes,
      treeBefore: args.treeBefore,
      environment: args.environment,
      baselineDispatch: dispatchProfile(ctx),
      hostPathBindings: args.hostPathBindings ?? [],
      deliveryHash: sha256(`delivery ${unitId}`),
    },
    ctx,
  );
  return { ref, prepared: undefined as never };
};
const hybridReplay: NonNullable<CaptureDeps['replayUnit']> = async (ref, ctx) => {
  if (ref.fixture.unitId.startsWith('triage'))
    return (await import('../src/benchmark/prepare-unit.js')).prepareBenchmarkUnit(ref, ctx);
  return { dispatchPlan: { effectivePrompt: promptBytes(ref, ref.fixture.finalPrompt) } } as never;
};

let scratch: string;
let fixturePack: Pack;
let authored: LoadedAuthoring;
let authoring: ReturnType<typeof authoredPacket>['authoring'];
let documents: ReturnType<typeof authoredPacket>['documents'];

async function scratchParent() {
  const parent = await mkdtemp(path.join(scratch, 'parent-'));
  return parent;
}
const request = (parent: string, over: Partial<CaptureRequest> = {}): CaptureRequest => ({
  pack: fixturePack,
  authored,
  producerBuild: BUILD,
  runtimeEvidence: evidence,
  provenance: 'public-authored',
  scratchParent: parent,
  derivations: derivations(),
  ...over,
});
const deps = (over: Partial<CaptureDeps> = {}): CaptureDeps => ({
  inspectImage,
  attestDeps,
  captureUnit: vi.fn(hybridCapture) as never,
  replayUnit: hybridReplay,
  ...over,
});
const objectHashes = (p: Pack) => [...p.objects.keys()].sort();

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'bench-ctl-'));
  const source = path.join(scratch, 'source');
  await mkdir(path.join(source, 'src'), { recursive: true });
  git(source, 'init', '-q');
  await writeFile(path.join(source, 'src/index.php'), '<?php // baseline\n');
  await writeFile(path.join(source, 'README.md'), '# Synthetic\n\nA tiny app.\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Initial');
  git(source, 'tag', 'initial');
  const initialTree = git(source, 'rev-parse', 'HEAD^{tree}');
  const initialCommit = git(source, 'rev-parse', 'HEAD');
  git(source, 'bundle', 'create', path.join(scratch, 'initial.bundle'), 'refs/tags/initial');
  await writeFile(path.join(source, 'src/added.php'), '<?php // review addition\n');
  git(source, 'add', '-A');
  git(source, 'commit', '-qm', 'Review');
  git(source, 'tag', 'review');
  const reviewTree = git(source, 'rev-parse', 'HEAD^{tree}');
  const reviewCommit = git(source, 'rev-parse', 'HEAD');
  git(source, 'bundle', 'create', path.join(scratch, 'review.bundle'), 'refs/tags/review');
  const initialBytes = await readFile(path.join(scratch, 'initial.bundle'));
  const reviewBytes = await readFile(path.join(scratch, 'review.bundle'));

  const p = authoredPacket();
  documents = p.documents;
  const objects = new Map<string, Buffer>();
  const put = (value: Buffer | string | object) => {
    const data = Buffer.isBuffer(value)
      ? value
      : Buffer.from(typeof value === 'string' ? value : canonicalJson(value));
    const ref = { sha256: sha256(data), bytes: data.length };
    objects.set(ref.sha256, data);
    return ref;
  };
  const files = [
    ['README.md', '# Synthetic\n\nA tiny app.\n'],
    ['src/index.php', '<?php // baseline\n'],
  ].map(([file, text]) => ({ path: file!, mode: '100644' as const, ...put(text!) }));
  const bundleObject = put(initialBytes);
  const facts = put({
    review: {
      commit: reviewCommit,
      bundle: {
        encoding: 'base64',
        data: reviewBytes.toString('base64'),
        bytes: reviewBytes.length,
        sha256: sha256(reviewBytes),
      },
    },
  });
  const todo = put({ todo: 'TODO_S4b' });
  const { inputHash: _i, keyHash: _k, ...body } = p.pack.manifest;
  const base = p.pack.manifest.inputs.fixtures[0]!;
  const tasks = p.pack.manifest.inputs.tasks;
  for (const [hash, bytes] of p.pack.objects) objects.set(hash, bytes);
  const runtime = put({
    image: VERIFY_IMAGE,
    php: '8.3.0',
    composerLockSha256: sha256('lock'),
    composerPharSha256: sha256('composer'),
    vendorSha256: sha256('vendor'),
    packages: [],
    vendorBytesTracked: false,
    installPolicy: { networkDuringSamples: false, plugins: false, scripts: false },
  });
  const manifest = sealManifest({
    ...body,
    repository: { commit: initialCommit, tree: initialTree, bundleObject },
    inputs: {
      tasks,
      files,
      fixtures: CAPTURE_UNIT_IDS.map((unitId) => ({
        ...base,
        unitId,
        ...identityOf(unitId),
        detect: todo,
        form: todo,
        upstream: todo,
        preparation: todo,
        sourcePrompt: todo,
        finalPrompt: todo,
        environment: todo,
        applyMode: unitId.startsWith('implement-') ? ('isolated-once' as const) : ('none' as const),
      })),
      state: todo,
      retrieval: todo,
      runtime,
    },
    key: { ...body.key, facts },
  });
  const referenced = new Set<string>();
  const visit = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    if ('sha256' in v && 'bytes' in v) referenced.add(String(v.sha256));
    else Object.values(v).forEach(visit);
  };
  visit(manifest);
  for (const hash of [...objects.keys()]) if (!referenced.has(hash)) objects.delete(hash);
  fixturePack = validatePack({ manifest, objects });
  authoring = {
    ...p.authoring,
    repository: {
      initial: { commit: initialCommit, gitTree: initialTree },
      review: { commit: reviewCommit, gitTree: reviewTree },
    },
  };
  authored = decodeAuthoring(authoring, { pack: fixturePack, documents });
}, 60_000);
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe('capture controller', () => {
  it('captures a miniature pack that passes validation and readiness (control 1)', async () => {
    const parent = await scratchParent();
    const d = deps();
    const result = await runCapture(request(parent), d);
    validatePack(result.pack);
    expect(checkPackCaptureReadiness(result.pack).runnable).toBe(true);
    expect(result.units.map((u) => u.unitId)).toEqual([...CAPTURE_UNIT_IDS]);
    for (const [, bytes] of result.pack.objects) expect(bytes.includes('TODO_S4b')).toBe(false);
    expect(result.producer.build).toBe(BUILD);
    expect(await readdir(parent)).toEqual([]);
  }, 120_000);

  it('is byte-identical across two scratch parents (control 2) and idempotent over its own output (control 3)', async () => {
    const a = await runCapture(request(await scratchParent()), deps());
    const b = await runCapture(request(await scratchParent()), deps());
    expect(canonicalJson(a.pack.manifest)).toBe(canonicalJson(b.pack.manifest));
    expect(objectHashes(a.pack)).toEqual(objectHashes(b.pack));
    expect(a.units).toEqual(b.units);
    const again = await runCapture(request(await scratchParent(), { pack: a.pack }), deps());
    expect(canonicalJson(again.pack.manifest)).toBe(canonicalJson(a.pack.manifest));
    expect(objectHashes(again.pack)).toEqual(objectHashes(a.pack));
  }, 240_000);

  it('points every read set at the pack catalog with its own snapshot (control 4)', async () => {
    const { pack } = await runCapture(request(await scratchParent()), deps());
    for (const fixture of pack.manifest.inputs.fixtures) {
      const prep = JSON.parse(pack.objects.get(fixture.preparation.sha256)!.toString());
      expect(prep.readSet.retrieval.corpus).toEqual(pack.manifest.inputs.retrieval);
      expect(prep.readSet.retrieval.settings.snapshotId).toBe(fixture.unitId);
    }
  }, 120_000);

  it('refuses a detect host path that no binding covers (control 5)', async () => {
    const parent = await scratchParent();
    const bad: UnitDerivation = async (input) => {
      const derived = await deriveTriage(input);
      return { ...derived, detect: { ...derived.detect, worktreePath: '/abs/elsewhere' } };
    };
    await expect(
      runCapture(request(parent, { derivations: { ...derivations(), 'triage-a': bad } }), deps()),
    ).rejects.toThrow(/host path binding/i);
    expect(await readdir(parent)).toEqual([]);
  }, 120_000);

  it('refuses a drifting self-replay and leaves nothing behind (control 6)', async () => {
    const parent = await scratchParent();
    const drift: NonNullable<CaptureDeps['replayUnit']> = async () =>
      ({ dispatchPlan: { effectivePrompt: 'another prompt' } }) as never;
    await expect(runCapture(request(parent), deps({ replayUnit: drift }))).rejects.toThrow(
      /replay final prompt drift/,
    );
    expect(await readdir(parent)).toEqual([]);
  }, 120_000);

  it('discards every restoration and closes descriptors when a derivation fails (control 7)', async () => {
    const parent = await scratchParent();
    const fds = () => readdirSync('/proc/self/fd').length;
    const before = fds();
    const failing: UnitDerivation = async () => {
      throw new Error('derivation exploded');
    };
    await expect(
      runCapture(
        request(parent, { derivations: { ...derivations(), 'implement-b': failing } }),
        deps(),
      ),
    ).rejects.toThrow('derivation exploded');
    expect(await readdir(parent)).toEqual([]);
    expect(fds()).toBeLessThanOrEqual(before);
  }, 120_000);

  it('calls captureUnit once per unit and imports only the first-capture entry (control 8)', async () => {
    const d = deps();
    await runCapture(request(await scratchParent()), d);
    expect(d.captureUnit).toHaveBeenCalledTimes(CAPTURE_UNIT_IDS.length);
    const text = await readFile(
      path.join(import.meta.dirname, '../src/benchmark/capture-controller.ts'),
      'utf8',
    );
    expect(text).not.toMatch(/capturePreparedDispatch/);
    expect(text).toMatch(/captureBenchmarkUnit/);
  }, 120_000);

  it('refuses a stale producer before any restoration (control 9)', async () => {
    const parent = await scratchParent();
    const derive = vi.fn(derivations()['triage-a']);
    const d = deps({ attestDeps: { computeStamp: async () => `commit:${'b'.repeat(40)}` } });
    await expect(
      runCapture(request(parent, { derivations: { ...derivations(), 'triage-a': derive } }), d),
    ).rejects.toThrow('Producer build differs');
    expect(derive).not.toHaveBeenCalled();
    expect(d.captureUnit).not.toHaveBeenCalled();
    expect(await readdir(parent)).toEqual([]);
  });

  it('changes the pack identity when one authored byte changes (control 10)', async () => {
    const a = await runCapture(request(await scratchParent()), deps());
    const changed = structuredClone(authored);
    changed.units['triage-a'].overlay[0]!.content += ' ';
    const b = await runCapture(request(await scratchParent(), { authored: changed }), deps());
    expect(b.pack.manifest.inputHash).not.toBe(a.pack.manifest.inputHash);
  }, 240_000);

  it('lists existing, sorted, unique inventory paths including the step modules and dispatcher (control 11)', async () => {
    const root = path.resolve(import.meta.dirname, '../../..');
    expect([...CAPTURE_SOURCE_INVENTORY]).toEqual([...new Set(CAPTURE_SOURCE_INVENTORY)].sort());
    expect(CAPTURE_SOURCE_INVENTORY.length).toBeLessThanOrEqual(256);
    for (const rel of CAPTURE_SOURCE_INVENTORY)
      await expect(readFile(path.join(root, rel))).resolves.toBeInstanceOf(Buffer);
    for (const needle of [
      'steps/workflow/00-triage.ts',
      'steps/workflow/07-phase-2-implement.ts',
      'steps/plan/01-plan-build.ts',
      'steps/workflow/08c-code-review.ts',
      'orchestrator/dispatcher.ts',
    ])
      expect(CAPTURE_SOURCE_INVENTORY.some((p) => p.endsWith(needle))).toBe(true);
  });

  it('pins the production text search configuration it freezes', () => {
    expect(RAG_TEXT_CONFIG_SQL).toContain(CAPTURE_TEXT_CONFIG);
  });

  it('opens no network, database, Redis or executor', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Forbidden network'));
    const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('Forbidden socket');
    });
    try {
      await runCapture(request(await scratchParent()), deps());
      expect(fetch).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      connect.mockRestore();
    }
  }, 120_000);
});
