import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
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
  readPackDirectory,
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
  type CaptureUnitId,
  type LoadedAuthoring,
} from '../src/benchmark/authored-inputs.js';
import { capturePreparedDispatch, promptBytes } from '../src/benchmark/capture.js';
import * as corpusExport from '../src/benchmark/corpus-export.js';
import { emptySnapshot } from './support/benchmark-corpus-objects.js';
import { deriveTriage } from '../src/benchmark/derive/triage.js';
import type { UnitDerivation } from '../src/benchmark/derive/types.js';
import { captureBenchmarkUnit, dispatchProfile } from '../src/benchmark/prepare-unit.js';
import { publishPack, comparePacks } from '../src/benchmark/publish-pack.js';
import { bench, readPackAt } from './support/benchmark-authoring-kit.js';
import { calCorpus, withCalibrationGradingKey } from './support/benchmark-calibration-authoring.js';
import { writeFile } from 'node:fs/promises';
import { withWorktreeGitBoundary } from '../src/repo/worktree-git-boundary.js';
import {
  attestDeps,
  buildCaptureFixture,
  BUILD,
  evidence,
  identityOf,
  inspectImage,
  uuid,
} from './support/benchmark-capture-fixture.js';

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
const fakeIdentity = {
  implement: { shape: 'llm', agentId: null, seat: null },
  plan: { shape: 'mining', agentId: `plan-expand-${uuid}-p1`, seat: 'expand' },
  peer: { shape: 'mining', agentId: 'peer-reviewer', seat: 'peer-reviewer' },
} as const;
const fakeDerivation =
  (kind: keyof typeof fakeDetect): UnitDerivation =>
  async () => ({
    identity: fakeIdentity[kind as keyof typeof fakeIdentity],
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
      retrievalSnapshot: args.retrievalSnapshot,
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
  ({ fixturePack, authored } = await buildCaptureFixture(scratch));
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

  it('key-calibration output stays capture-fresh under the same producer environment', async () => {
    const captured = await runCapture(request(await scratchParent()), deps());
    const input = withCalibrationGradingKey(captured.pack);
    const parent = await scratchParent();
    await publishPack(input, { parent, name: 'input' });
    const corpusFile = path.join(parent, 'corpus.json');
    await writeFile(corpusFile, JSON.stringify(calCorpus()));
    const out = path.join(parent, 'output');
    const wrote = await bench([
      'key-calibration',
      '--pack',
      path.join(parent, 'input'),
      '--corpus',
      corpusFile,
      '--out',
      out,
      '--author',
      'chain-author',
    ]);
    expect(wrote.code).toBe(0);
    const next = await readPackAt(out);
    const refreshed = await runCapture(request(await scratchParent(), { pack: next }), deps());
    expect(comparePacks(next, refreshed.pack)).toEqual({ same: true, reason: null });
    expect(refreshed.producer.build).toBe(captured.producer.build);
    for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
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
      'orchestrator/fork-point-personas.ts',
      'orchestrator/dispatch-decisions.ts',
      'step-engine/dispatch-request.ts',
      'sandbox/mcp-surface.ts',
      'sandbox/rag-mode.ts',
      'repo/committed-snapshot.ts',
      'cli-adapters/transport-policy.ts',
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

describe('capture slot identity', () => {
  type Slot = { shape: 'llm' | 'mining'; agentId: string | null; seat: string | null };
  const withSlots = (pack: Pack, over: Partial<Record<CaptureUnitId, Partial<Slot>>>): Pack => {
    const { inputHash: _i, keyHash: _k, ...body } = pack.manifest;
    const manifest = sealManifest({
      ...body,
      inputs: {
        ...body.inputs,
        fixtures: body.inputs.fixtures.map((f) => ({ ...f, ...over[f.unitId as CaptureUnitId] })),
      },
    });
    return validatePack({ manifest, objects: pack.objects });
  };
  const slotOf = (p: Pack, unitId: string) => {
    const f = p.manifest.inputs.fixtures.find((x) => x.unitId === unitId)!;
    return { shape: f.shape, agentId: f.agentId, seat: f.seat };
  };
  const canonicalPlan = identityOf('plan-expand-c');
  const canonicalPeer = identityOf('peer-review-c');
  const placeholders: [string, Partial<Record<CaptureUnitId, Slot>>][] = [
    [
      'llm/null/null on both',
      {
        'plan-expand-c': { shape: 'llm', agentId: null, seat: null },
        'peer-review-c': { shape: 'llm', agentId: null, seat: null },
      },
    ],
    [
      'mining peer slot with the draft seat',
      {
        'plan-expand-c': { shape: 'llm', agentId: null, seat: null },
        'peer-review-c': { shape: 'mining', agentId: 'peer-reviewer', seat: 'peer' },
      },
    ],
  ];

  it.each(placeholders)(
    'initializes a placeholder slot (%s) with the derived identity and then recaptures strictly',
    async (_name, over) => {
      const pack = withSlots(fixturePack, over);
      const first = await runCapture(request(await scratchParent(), { pack }), deps());
      expect(slotOf(first.pack, 'plan-expand-c')).toEqual({
        shape: canonicalPlan.shape,
        agentId: canonicalPlan.agentId,
        seat: canonicalPlan.seat,
      });
      expect(slotOf(first.pack, 'peer-review-c')).toEqual({
        shape: canonicalPeer.shape,
        agentId: canonicalPeer.agentId,
        seat: canonicalPeer.seat,
      });
      expect(first.initializedSlots.map((s) => s.unitId)).toEqual(Object.keys(over));
      expect(first.initializedSlots[0]).toEqual({
        unitId: 'plan-expand-c',
        from: over['plan-expand-c'],
        to: slotOf(first.pack, 'plan-expand-c'),
      });
      const again = await runCapture(request(await scratchParent(), { pack: first.pack }), deps());
      expect(again.initializedSlots).toEqual([]);
      expect(canonicalJson(again.pack.manifest)).toBe(canonicalJson(first.pack.manifest));
    },
    240_000,
  );

  it('refuses a valid slot that differs from the derived identity', async () => {
    const other = '33333333-3333-4333-8333-333333333333';
    const pack = withSlots(fixturePack, {
      'plan-expand-c': { agentId: `plan-expand-${other}-p1` },
    });
    await expect(runCapture(request(await scratchParent(), { pack }), deps())).rejects.toThrow(
      /slot identity/i,
    );
  }, 120_000);

  it('refuses a singleton slot with a seat', async () => {
    const pack = withSlots(fixturePack, { 'implement-a': { seat: 'expand' } });
    await expect(runCapture(request(await scratchParent(), { pack }), deps())).rejects.toThrow(
      /slot identity|singleton/i,
    );
  }, 120_000);
});

describe('per-snapshot corpus objects', () => {
  const parseJson = (bytes: Buffer): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(bytes.toString('utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };
  const SNAPSHOT_KEYS = ['chunks', 'commit', 'files', 'gitTree', 'role', 'sourceTreeHash'];
  const isSnapshot = (v: Record<string, unknown> | null) =>
    v !== null && Object.keys(v).sort().join() === SNAPSHOT_KEYS.join();
  const refOf = (f: unknown) =>
    (f as { retrievalSnapshot?: { sha256: string; bytes: number } }).retrievalSnapshot;
  const indexOf = (pack: Pack) =>
    parseJson(pack.objects.get(pack.manifest.inputs.retrieval.sha256)!)!;
  /** unit -> snapshot value, from the per-unit refs (v2) or the index map (v1). */
  const snapshotsOf = (pack: Pack): Record<string, unknown> => {
    const index = indexOf(pack);
    if (index.snapshots) return index.snapshots as Record<string, unknown>;
    return Object.fromEntries(
      pack.manifest.inputs.fixtures.map((f) => [
        f.unitId,
        parseJson(pack.objects.get(refOf(f)!.sha256)!),
      ]),
    );
  };
  it('stores one object per distinct snapshot, shared by units with equal snapshots (control K1)', async () => {
    const { pack } = await runCapture(request(await scratchParent()), deps());
    validatePack(pack);
    const fixtures = pack.manifest.inputs.fixtures;
    for (const f of fixtures) expect(refOf(f), f.unitId).toBeDefined();
    const refs = fixtures.map((f) => refOf(f)!);
    const distinct = new Set(refs.map((r) => r.sha256));
    const snapshotObjects = [...pack.objects.values()].filter((b) => isSnapshot(parseJson(b)));
    expect(snapshotObjects.length).toBe(distinct.size);
    expect(distinct.size).toBeGreaterThanOrEqual(2);
    expect(distinct.size).toBeLessThan(fixtures.length);
    const values = snapshotsOf(pack);
    for (const a of fixtures)
      for (const b of fixtures)
        expect(refOf(a)!.sha256 === refOf(b)!.sha256).toBe(
          canonicalJson(values[a.unitId]) === canonicalJson(values[b.unitId]),
        );
    const index = indexOf(pack);
    expect(Object.keys(index).sort()).toEqual(['recipe', 'settings', 'version']);
    expect(index.version).toBe(2);
  }, 120_000);

  it('captures when the v1 single-object form is too big and every snapshot fits (control K2)', async () => {
    // A padded source file makes each snapshot larger than any other pack object, so a limit exists
    // that admits every object of the v2 form and refuses the v1 form's single object.
    const padded = await buildCaptureFixture(await mkdtemp(path.join(scratch, 'padded-')), {
      sourcePadLines: 120,
    });
    const asked = (parent: string, over: Partial<CaptureRequest> = {}) =>
      request(parent, { pack: padded.fixturePack, authored: padded.authored, ...over });
    const full = await runCapture(asked(await scratchParent()), deps());
    const snapshots = snapshotsOf(full.pack);
    const index = indexOf(full.pack);
    const v1Bytes = Buffer.byteLength(
      canonicalJson({ version: 1, recipe: index.recipe, settings: index.settings, snapshots }),
    );
    const largest = Math.max(
      ...[...full.pack.objects.values()]
        .filter((b) => parseJson(b) !== null && !('snapshots' in parseJson(b)!))
        .map((b) => b.length),
    );
    const maxSnapshotBytes = Math.max(
      ...Object.values(snapshots).map((s) => Buffer.byteLength(canonicalJson(s))),
    );
    expect(largest).toBeGreaterThanOrEqual(maxSnapshotBytes);
    expect(largest + 1).toBeLessThan(v1Bytes);
    const limits = { jsonBytes: largest + 1 };
    const { pack } = await runCapture(asked(await scratchParent()), deps({ limits }));
    validatePack(pack);
    const parent = await scratchParent();
    expect(await publishPack(pack, { parent, name: 'out' })).toBe('published');
    const read = await readPackDirectory(parent, 'out');
    expect(canonicalJson(read.manifest)).toBe(canonicalJson(pack.manifest));
    expect(objectHashes(read)).toEqual(objectHashes(pack));
  }, 240_000);
});

it('enforces injected JSON limits at snapshot insertion independently of the exporter', async () => {
  const content = 'x'.repeat(6000);
  const snapshot = {
    ...emptySnapshot(sha256('tree')),
    files: [{ path: 'a.php', sha256: sha256(content), bytes: content.length, sourceType: 'code' }],
    chunks: [
      {
        id: 'chunk-0',
        sourcePath: 'a.php',
        sectionId: 'file',
        chunkIndex: 0,
        sourceType: 'code',
        content,
        chunkHash: sha256(content),
        metadata: {},
      },
    ],
  };
  const exporter = vi
    .spyOn(corpusExport, 'exportLexicalSnapshot')
    .mockResolvedValue(snapshot as never);
  const captureUnit = vi.fn(async () => {
    throw new Error('capture reached');
  });
  const parent = await scratchParent();
  try {
    await expect(
      runCapture(request(parent), deps({ limits: { jsonBytes: 4096 }, captureUnit })),
    ).rejects.toThrow('JSON byte limit');
    expect(exporter).toHaveBeenCalled();
    expect(captureUnit).not.toHaveBeenCalled();
    expect(await readdir(parent)).toEqual([]);
  } finally {
    exporter.mockRestore();
  }
}, 120_000);
