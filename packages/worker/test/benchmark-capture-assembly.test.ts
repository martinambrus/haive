import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import { selectContestantBundle } from '@haive/module-benchmarks/contestant-bundle';
import type { Pack, PackManifest } from '@haive/module-benchmarks/contracts';
import {
  assembleCapturePack,
  buildCaptureState,
  putCatalog,
  putSnapshot,
  selectedTreeVerifier,
  type CapturedUnit,
} from '../src/benchmark/capture-assembly.js';
import { CAPTURE_UNIT_IDS, type LoadedAuthoring } from '../src/benchmark/authored-inputs.js';
import {
  putObject,
  type FrozenReadSet,
  type TreeSnapshot,
} from '../src/benchmark/manifest-inputs.js';
import type { FixtureRef } from '../src/benchmark/capture.js';
import { appendCapturedFixture } from '../src/benchmark/assemble-pack.js';
import { readPreparation } from '../src/benchmark/capture.js';
import {
  decodeCaptureRuntime,
  type LexicalCorpus,
  type LexicalSnapshot,
} from '../src/benchmark/payloads.js';

import { emptySnapshot, lexicalIndex } from './support/benchmark-corpus-objects.js';

const ids = [...CAPTURE_UNIT_IDS];
const uuid = '11111111-1111-4111-8111-111111111111';
const image = `sha256:${sha256('inspected')}`;
const provider = {
  id: uuid,
  userId: uuid,
  name: 'codex',
  model: 'synthetic',
  cliVersion: '1',
  effortLevel: null,
  rulesContent: '',
  authMode: 'subscription',
};
const baselineDispatch = {
  provider,
  effortLevel: null,
  steeringRequested: false,
  codexAppServer: null,
};
function snapshot(files: TreeSnapshot['files']): TreeSnapshot {
  const directories = [
    ...new Set(
      files.flatMap((f) =>
        f.path
          .split('/')
          .slice(0, -1)
          .map((_, i) =>
            f.path
              .split('/')
              .slice(0, i + 1)
              .join('/'),
          ),
      ),
    ),
  ].sort();
  const body = { files: [...files].sort((a, b) => (a.path < b.path ? -1 : 1)), directories };
  return { ...body, hash: sha256(canonicalJson(body)) };
}
const roleOf = (id: string) => (id === 'peer-review-c' ? 'review' : 'initial');

function build(variant: { collector?: string } = {}) {
  const objects = new Map<string, Buffer>();
  const baseFile = { path: 'old.php', mode: '100644' as const, ...putObject(objects, { base: 1 }) };
  const base = snapshot([baseFile]);
  const review = snapshot([
    { path: 'added.php', mode: '100644', sha256: sha256('review'), bytes: 6 },
  ]);
  const overlay = {
    path: '.haive/spec.md',
    mode: '100644' as const,
    content: 'Authored requirements',
  };
  const overlaid = (tree: TreeSnapshot) =>
    snapshot([
      ...tree.files,
      {
        path: overlay.path,
        mode: overlay.mode,
        sha256: sha256(overlay.content),
        bytes: Buffer.byteLength(overlay.content),
      },
    ]);
  const initialBundle = putObject(objects, { syntheticBundle: 'initial' });
  const reviewBytes = Buffer.from('synthetic review bundle');
  const facts = putObject(objects, {
    review: {
      commit: 'c'.repeat(40),
      bundle: {
        encoding: 'base64',
        data: reviewBytes.toString('base64'),
        bytes: reviewBytes.length,
        sha256: sha256(reviewBytes),
      },
    },
  });
  const empty = putObject(objects, {});
  const key = { facts, tests: empty, ideals: empty, rubric: empty, correctionLog: empty };

  const repository = (id: string) => ({
    role: roleOf(id) as 'initial' | 'review',
    commit: (id === 'peer-review-c' ? 'c' : 'a').repeat(40),
    gitTree: (id === 'peer-review-c' ? 'd' : 'b').repeat(40),
    files: (id === 'peer-review-c' ? review : base).files,
  });
  const corpus: LexicalCorpus = {
    ...lexicalIndex(),
    recipe: {
      ...lexicalIndex().recipe,
      collectorSourceHash: sha256(variant.collector ?? 'collector'),
    },
  } as LexicalCorpus;
  const snapshots = Object.fromEntries(
    ids.map((id) => [
      id,
      putSnapshot(
        objects,
        emptySnapshot(overlaid(id === 'peer-review-c' ? review : base).hash, {
          role: repository(id).role,
          commit: repository(id).commit,
          gitTree: repository(id).gitTree,
        }) as LexicalSnapshot,
      ),
    ]),
  );
  const retrieval = putCatalog(objects, corpus);

  const authored = {
    packId: 'synthetic',
    family: null,
    clock: '2026-12-16T00:00:00.000Z',
    seed: 'synthetic',
    tasks: { a: { title: 'Task', description: 'Request', category: null } },
    documents: {},
    plan: [],
    logicalIds: { task: uuid },
    units: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          task: 'a',
          role: roleOf(id),
          overlay: [overlay],
          spec: { stage: 'approved', body: overlay.content },
          summary: '',
          feedback: '',
          form: {},
        },
      ]),
    ),
  } as unknown as LoadedAuthoring;

  const refs = ids.map((id): FixtureRef => {
    const reads: FrozenReadSet = {
      schemaVersion: 1,
      detect: {},
      form: {},
      upstream: {},
      task: { taskId: uuid, taskStepId: uuid, userId: uuid, round: 0 },
      database: [],
      plan: { nodes: [], targetId: null, expectedVersion: null },
      attachments: [],
      ledger: [],
      guidance: [],
      globalKb: [],
      skills: [],
      personas: {},
      approvals: {},
      rules: { provider: '', injection: false, isolation: false },
      config: { terseness: 'off', checksInImplementation: false },
      retrieval: { mode: 'lexical', corpus: retrieval, settings: { snapshotId: id } },
      runtime: {
        image,
        toolchain: null,
        worktreeGitBoundary: false,
        ragMode: 'internal',
        browser: false,
        ddev: false,
        lsp: false,
        integrations: [],
        customMcp: [],
      },
      seeds: { clock: '2026-12-16T00:00:00.000Z', seed: 'synthetic' },
    };
    const sourceHashes = { 'worker.ts': sha256('source') };
    const preparation = putObject(objects, {
      schemaVersion: 2,
      readSet: reads,
      instructionScans: [],
      sourceHashes,
      treeBefore: overlaid(id === 'peer-review-c' ? review : base),
      provenance: 'public-authored',
      baselineDispatch,
      hostPathBindings: [],
      deliveryHash: sha256('delivery'),
    });
    return {
      packId: 'synthetic',
      objects,
      fixture: {
        unitId: id,
        stepId: id.startsWith('implement-')
          ? '07-phase-2-implement'
          : id === 'plan-expand-c'
            ? '01-plan-build'
            : id === 'peer-review-c'
              ? '08c-code-review'
              : '00-triage',
        shape: id === 'plan-expand-c' || id === 'peer-review-c' ? 'mining' : 'llm',
        agentId:
          id === 'plan-expand-c'
            ? `plan-expand-${uuid}-p1`
            : id === 'peer-review-c'
              ? 'peer-reviewer'
              : null,
        seat: id === 'plan-expand-c' ? 'expand' : id === 'peer-review-c' ? 'peer-reviewer' : null,
        detect: empty,
        form: empty,
        upstream: empty,
        preparation,
        sourcePrompt: empty,
        finalPrompt: empty,
        environment: putObject(objects, {
          nodeVersion: process.version,
          platform: 'linux',
          architecture: process.arch,
          build: 'synthetic',
          cliVersion: '1',
          imageIdentity: image,
        }),
        stepSourceHash: sha256(canonicalJson(sourceHashes)),
        applyMode: id.startsWith('implement-') ? 'isolated-once' : 'none',
        retrievalSnapshot: snapshots[id],
      },
    };
  });
  const captured: CapturedUnit[] = refs.map((ref) => ({
    unitId: ref.fixture.unitId as CapturedUnit['unitId'],
    ref,
    repository: repository(ref.fixture.unitId),
  }));
  const runtime = decodeCaptureRuntime({
    image,
    php: '8.3.0',
    composerLockSha256: sha256('lock'),
    composerPharSha256: sha256('composer'),
    vendorSha256: sha256('vendor'),
    packages: [],
    vendorBytesTracked: false,
    installPolicy: { networkDuringSamples: false, plugins: false, scripts: false },
    capture: {
      preparationImageId: image,
      verificationImageId: image,
      inspectedImageIds: [image],
      toolchain: null,
      baselineDispatch,
      toolPolicy: { browser: false, ddev: false, lsp: false, integrations: [], customMcp: [] },
    },
  });
  const todo = {
    state: putObject(objects, { state: 'TODO_S4b' }),
    retrieval: putObject(objects, { retrieval: 'TODO_S4b' }),
    runtime: putObject(objects, { runtime: 'TODO_S4b' }),
  };
  const superseded = putObject(objects, { supersededCapture: true });
  const manifest = sealManifest({
    schemaVersion: 1,
    packId: 'synthetic',
    topicTags: [],
    stack: [],
    provenance: 'public-authored',
    generator: { kind: 'human', family: null, model: null },
    repository: { commit: 'a'.repeat(40), tree: 'b'.repeat(40), bundleObject: initialBundle },
    inputs: {
      files: base.files,
      fixtures: refs.map((r) => ({
        ...r.fixture,
        preparation: superseded,
        stepSourceHash: '0'.repeat(64),
      })),
      tasks: [empty],
      ...todo,
    },
    key,
  });
  const direct = (m: PackManifest) => {
    const hashes = new Set<string>();
    const visit = (v: unknown) => {
      if (!v || typeof v !== 'object') return;
      if ('sha256' in v && 'bytes' in v) hashes.add(String(v.sha256));
      else Object.values(v).forEach(visit);
    };
    visit(m);
    return new Map([...objects].filter(([h]) => hashes.has(h)));
  };
  const pack: Pack = validatePack({ manifest, objects: direct(manifest) });
  const verifySelectedTree = vi.fn(
    async (bundle: { bytes: Buffer; commit: string; ref: string }) => {
      const isReview = bundle.ref === 'refs/tags/review';
      return {
        ...(isReview ? review : base),
        commit: bundle.commit,
        gitTree: (isReview ? 'd' : 'b').repeat(40),
      };
    },
  );
  return {
    pack,
    authored,
    refs,
    captured,
    corpus,
    runtime,
    verifySelectedTree,
    todo,
    superseded,
    base,
  };
}
type Built = ReturnType<typeof build>;
const state = (b: Built) => buildCaptureState(b.authored, b.captured);
const assemble = (b: Built, over: Partial<Parameters<typeof assembleCapturePack>[0]> = {}) =>
  assembleCapturePack({
    pack: b.pack,
    state: state(b),
    corpus: b.corpus,
    runtime: b.runtime,
    refs: b.refs,
    ctx: { verifySelectedTree: b.verifySelectedTree },
    ...over,
  });
const scan = (pack: Pack) =>
  [...pack.objects.values()].some((bytes) => bytes.includes('TODO_S4b')) ||
  canonicalJson(pack.manifest).includes('TODO_S4b');

describe('capture state, catalog and pack assembly', () => {
  it('assembles a capture-ready pack deterministically and leaves every other member alone', async () => {
    const b = build();
    expect(scan(b.pack)).toBe(true);
    const before = canonicalJson(b.pack.manifest);
    const result = await assemble(b);
    expect(() => validatePack(result)).not.toThrow();
    expect(checkPackCaptureReadiness(result).runnable).toBe(true);
    expect(scan(result)).toBe(false);
    for (const ref of Object.values(b.todo)) expect(result.objects.has(ref.sha256)).toBe(false);
    expect(result.objects.has(b.superseded.sha256)).toBe(false);
    expect(canonicalJson(b.pack.manifest)).toBe(before);
    const { state: s, retrieval, runtime, fixtures, ...rest } = result.manifest.inputs;
    const {
      state: s0,
      retrieval: r0,
      runtime: rt0,
      fixtures: f0,
      ...rest0
    } = b.pack.manifest.inputs;
    expect(canonicalJson(rest)).toBe(canonicalJson(rest0));
    expect(canonicalJson(result.manifest.key)).toBe(canonicalJson(b.pack.manifest.key));
    expect(result.manifest.keyHash).toBe(b.pack.manifest.keyHash);
    expect(canonicalJson(result.manifest.repository)).toBe(
      canonicalJson(b.pack.manifest.repository),
    );
    expect(result.manifest.inputs.fixtures.map((f) => f.unitId)).toEqual(ids);
    for (const [hash, bytes] of b.pack.objects)
      if (result.objects.has(hash)) expect(result.objects.get(hash)).toEqual(bytes);
    for (const ref of [s, retrieval, runtime]) expect(result.objects.has(ref.sha256)).toBe(true);
    void [s0, r0, rt0, f0, fixtures];
    const again = await assemble(build());
    expect(canonicalJson(again.manifest)).toBe(canonicalJson(result.manifest));
    expect([...again.objects.keys()].sort()).toEqual([...result.objects.keys()].sort());
    for (const [hash, bytes] of result.objects) expect(again.objects.get(hash)).toEqual(bytes);
  });

  it('projects the state from authoring and each unit read set', () => {
    const b = build();
    const s = state(b);
    expect(Object.keys(s.units).sort()).toEqual([...ids].sort());
    expect(s.authored.tasks).toEqual({ a: { title: 'Task', description: 'Request' } });
    expect(s.units['implement-a']!.overlay).toEqual(b.authored.units['implement-a']!.overlay);
    expect(s.units['implement-a']!.detect).toEqual(
      readPreparation(b.refs.find((r) => r.fixture.unitId === 'implement-a')!).readSet.detect,
    );
    expect(s.clock).toBe(b.authored.clock);
  });

  it('putCatalog stores the decoded catalog under the ref every read set carries', () => {
    const b = build();
    const objects = new Map<string, Buffer>();
    const ref = putCatalog(objects, b.corpus);
    expect(ref).toEqual(readPreparation(b.refs[0]!).readSet.retrieval.corpus);
    expect(objects.get(ref.sha256)).toEqual(Buffer.from(canonicalJson(b.corpus)));
    expect(() => putCatalog(objects, { ...b.corpus, snapshots: {} } as never)).toThrow('snapshots');
    expect(() => putCatalog(objects, { ...b.corpus, version: 1 } as never)).toThrow();
  });

  it('putSnapshot stores equal snapshots as one object and refuses a corrupt one', () => {
    const objects = new Map<string, Buffer>();
    const value = emptySnapshot(sha256('tree')) as LexicalSnapshot;
    const a = putSnapshot(objects, value);
    const again = putSnapshot(objects, structuredClone(value));
    const other = putSnapshot(objects, emptySnapshot(sha256('another tree')) as LexicalSnapshot);
    expect(again).toEqual(a);
    expect(other).not.toEqual(a);
    expect(objects.size).toBe(2);
    expect(objects.get(a.sha256)).toEqual(Buffer.from(canonicalJson(value)));
    expect(() => putSnapshot(objects, { ...value, role: 'other' } as never)).toThrow();
    expect(() => putSnapshot(objects, { ...value, unitId: 'triage-a' } as never)).toThrow();
    expect(() => putSnapshot(objects, value, { jsonBytes: 10 })).toThrow('JSON byte limit');
  });

  it('refuses refs built against another catalog, naming the corpus', async () => {
    const b = build();
    const other = build({ collector: 'another collector' });
    await expect(assemble(b, { refs: other.refs })).rejects.toThrow(/corpus/);
    await expect(assemble(b, { corpus: other.corpus })).rejects.toThrow(/corpus/);
  });

  it('refuses a state projection that differs from a read set group', async () => {
    const b = build();
    const s = state(b);
    s.units['triage-a']!.detect = { flipped: true };
    await expect(assemble(b, { state: s })).rejects.toThrow('Mixed selected unit projection');
  });

  it('refuses a unit whose state overlay differs from the captured tree', async () => {
    const b = build();
    const s = state(b);
    s.units['implement-b']!.overlay = [
      { path: '.haive/spec.md', mode: '100644', content: 'Other' },
    ];
    await expect(assemble(b, { state: s })).rejects.toThrow(
      'Captured unit tree differs from selected bundle plus overlay',
    );
  });

  describe('unit set and role', () => {
    it('buildCaptureState refuses a missing, extra, duplicate or wrong-role unit', () => {
      const b = build();
      expect(() => buildCaptureState(b.authored, b.captured.slice(1))).toThrow('authored units');
      const extra = { ...b.captured[0]!, unitId: 'triage-z' as CapturedUnit['unitId'] };
      expect(() => buildCaptureState(b.authored, [...b.captured, extra])).toThrow('authored units');
      expect(() => buildCaptureState(b.authored, [...b.captured.slice(1), b.captured[1]!])).toThrow(
        'authored units',
      );
      const wrong = b.captured.map((c) =>
        c.unitId === 'triage-b'
          ? { ...c, repository: { ...c.repository, role: 'review' as const } }
          : c,
      );
      expect(() => buildCaptureState(b.authored, wrong)).toThrow('role');
      const swapped = b.captured.map((c) =>
        c.unitId === 'triage-b' ? { ...c, ref: b.captured[0]!.ref } : c,
      );
      expect(() => buildCaptureState(b.authored, swapped)).toThrow('another unit');
    });
    it('assembleCapturePack refuses a missing, extra, duplicate or wrong-role unit', async () => {
      const b = build();
      const missing = state(b);
      delete missing.units['triage-c'];
      await expect(assemble(b, { state: missing })).rejects.toThrow('differ from the pack units');
      const extra = state(b);
      extra.units['triage-z'] = extra.units['triage-a']!;
      await expect(assemble(b, { state: extra })).rejects.toThrow('differ from the pack units');
      await expect(assemble(b, { refs: b.refs.slice(1) })).rejects.toThrow(
        'differ from the pack units',
      );
      await expect(assemble(b, { refs: [...b.refs.slice(1), b.refs[1]!] })).rejects.toThrow(
        'differ from the pack units',
      );
      const wrong = state(b);
      wrong.units['triage-b']!.repository.role = 'review';
      await expect(assemble(b, { state: wrong })).rejects.toThrow('Wrong selected bundle');
    });
  });

  it('refuses a runtime whose baseline or toolchain differs from the read set', async () => {
    const b = build();
    const baseline = structuredClone(b.runtime);
    baseline.capture.baselineDispatch.provider.model = 'another-model';
    await expect(assemble(b, { runtime: baseline })).rejects.toThrow('Mixed capture runtime');
    const toolchain = structuredClone(b.runtime);
    toolchain.capture.toolchain = { imageId: image, php: 'absent' };
    await expect(assemble(b, { runtime: toolchain })).rejects.toThrow('Mixed capture runtime');
  });

  it('refuses a verifier that returns a wrong tree or commit', async () => {
    const b = build();
    const verify = (tree: object) => async (bundle: { commit: string }) => ({
      ...snapshot([]),
      ...tree,
      commit: bundle.commit,
      gitTree: 'b'.repeat(40),
    });
    const ctx = (fn: unknown) => ({ ctx: { verifySelectedTree: fn } }) as never;
    await expect(assemble(b, ctx(verify({})))).rejects.toThrow('Wrong selected bundle');
    await expect(
      assemble(
        b,
        ctx(async () => ({ ...b.base, commit: 'f'.repeat(40), gitTree: 'b'.repeat(40) })),
      ),
    ).rejects.toThrow('Wrong selected bundle');
    await expect(
      assemble(
        b,
        ctx(async (x: { commit: string }) => ({
          ...b.base,
          commit: x.commit,
          gitTree: 'f'.repeat(40),
        })),
      ),
    ).rejects.toThrow('Wrong selected bundle');
  });
});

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

describe('selectedTreeVerifier (real Git bundle)', () => {
  let scratch: string;
  let initial: { bytes: Buffer; commit: string; tree: string };
  let review: { bytes: Buffer; commit: string; tree: string };
  const initialFiles = [
    { path: 'deleted.php', content: '<?php // initially present\n' },
    { path: 'keep.php', content: '<?php // baseline\n' },
  ].map((f) => ({
    path: f.path,
    mode: '100644' as const,
    bytes: Buffer.byteLength(f.content),
    sha256: sha256(f.content),
  }));
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'bench-capture-assembly-'));
    const source = path.join(scratch, 'source');
    await mkdir(source);
    git(source, 'init', '-q');
    await writeFile(path.join(source, 'keep.php'), '<?php // baseline\n');
    await writeFile(path.join(source, 'deleted.php'), '<?php // initially present\n');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'Initial');
    git(source, 'tag', 'initial');
    git(source, 'bundle', 'create', path.join(scratch, 'initial.bundle'), 'refs/tags/initial');
    initial = {
      bytes: await readFile(path.join(scratch, 'initial.bundle')),
      commit: git(source, 'rev-parse', 'HEAD'),
      tree: git(source, 'rev-parse', 'HEAD^{tree}'),
    };
    await rm(path.join(source, 'deleted.php'));
    git(source, 'add', '-A');
    git(source, 'commit', '-qm', 'Review');
    git(source, 'tag', 'review');
    git(source, 'bundle', 'create', path.join(scratch, 'review.bundle'), 'refs/tags/review');
    review = {
      bytes: await readFile(path.join(scratch, 'review.bundle')),
      commit: git(source, 'rev-parse', 'HEAD'),
      tree: git(source, 'rev-parse', 'HEAD^{tree}'),
    };
  });
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  function miniature(tree = initial.tree) {
    const facts = Buffer.from(
      JSON.stringify({
        review: {
          commit: review.commit,
          bundle: {
            encoding: 'base64',
            bytes: review.bytes.length,
            sha256: sha256(review.bytes),
            data: review.bytes.toString('base64'),
          },
        },
      }),
    );
    const ref = { sha256: sha256(initial.bytes), bytes: initial.bytes.length };
    const pack = {
      manifest: {
        packId: 'synthetic-v1',
        generator: { family: null },
        repository: { commit: initial.commit, tree, bundleObject: ref },
        inputs: {
          files: initialFiles,
          fixtures: [{ unitId: 'triage-a' }, { unitId: 'peer-review-c' }],
        },
        key: { facts: { sha256: sha256(facts), bytes: facts.length } },
      },
      objects: new Map([
        [ref.sha256, initial.bytes],
        [sha256(facts), facts],
      ]),
    } as unknown as Pack;
    const authored = {
      packId: 'synthetic-v1',
      family: null,
      repository: {
        initial: { commit: initial.commit, gitTree: tree },
        review: { commit: review.commit, gitTree: review.tree },
      },
      units: {
        'triage-a': { role: 'initial', overlay: [{ path: 'x', mode: '100644', content: 'y' }] },
        'peer-review-c': { role: 'review', overlay: [] },
      },
    } as unknown as LoadedAuthoring;
    return { pack, authored };
  }
  it('returns the bundle tree, ignores the overlay and leaves no verify directory behind', async () => {
    const parent = await mkdtemp(path.join(scratch, 'parent-'));
    const { pack, authored } = miniature();
    const verify = selectedTreeVerifier(pack, authored, { parentAnchor: parent });
    const result = await verify(selectContestantBundle(pack, 'triage-a'), 'triage-a');
    expect(result.commit).toBe(initial.commit);
    expect(result.gitTree).toBe(initial.tree);
    expect(result.files).toEqual(initialFiles);
    expect(await readdir(parent)).toEqual([]);
    const again = await verify(selectContestantBundle(pack, 'triage-a'), 'triage-a');
    expect(again).toEqual(result);
    const peer = await verify(selectContestantBundle(pack, 'peer-review-c'), 'peer-review-c');
    expect(peer.commit).toBe(review.commit);
    expect(peer.files.map((f) => f.path)).toEqual(['keep.php']);
    expect(await readdir(parent)).toEqual([]);
  });
  it('leaves no verify directory behind after a failed restoration', async () => {
    const parent = await mkdtemp(path.join(scratch, 'parent-'));
    const wrong = miniature('e'.repeat(40));
    const verify = selectedTreeVerifier(wrong.pack, wrong.authored, { parentAnchor: parent });
    await expect(
      verify(selectContestantBundle(wrong.pack, 'triage-a'), 'triage-a'),
    ).rejects.toThrow('Selected commit/tree mismatch');
    expect(await readdir(parent)).toEqual([]);
  });
});

it('enforces injected JSON limits when reading a replacement snapshot', async () => {
  const b = build();
  const pack = await assemble(b);
  const ref = b.refs[0]!;
  const preparation = readPreparation(ref);
  const f = preparation.treeBefore.files.find((f) => f.path === '.haive/spec.md')!;
  const content = 'x'.repeat(100_000);
  const snapshot = {
    ...emptySnapshot(preparation.treeBefore.hash, {
      role: 'initial',
      commit: 'a'.repeat(40),
      gitTree: 'b'.repeat(40),
    }),
    files: [{ path: f.path, sha256: f.sha256, bytes: f.bytes, sourceType: 'code' }],
    chunks: [
      {
        id: 'chunk-0',
        sourcePath: f.path,
        sectionId: 'file',
        chunkIndex: 0,
        sourceType: 'code',
        content,
        chunkHash: sha256(content),
        metadata: {},
      },
    ],
  };
  const objects = new Map(ref.objects);
  const retrievalSnapshot = putObject(objects, snapshot);
  const replacement = { ...ref, objects, fixture: { ...ref.fixture, retrievalSnapshot } };
  const jsonBytes = Math.max(...[...pack.objects.values()].map((b) => b.length)) + 1;
  expect(retrievalSnapshot.bytes).toBeGreaterThan(jsonBytes);
  await expect(
    appendCapturedFixture(pack, replacement, { verifySelectedTree: b.verifySelectedTree }),
  ).resolves.toBeDefined();
  await expect(
    appendCapturedFixture(pack, replacement, {
      verifySelectedTree: b.verifySelectedTree,
      limits: { jsonBytes },
    }),
  ).rejects.toThrow('JSON byte limit');
});
