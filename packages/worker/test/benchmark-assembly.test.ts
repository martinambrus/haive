import { describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import type { Pack, PackManifest } from '@haive/module-benchmarks/contracts';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import { appendCapturedFixture, replaceCapturedFixtures } from '../src/benchmark/assemble-pack.js';
import {
  putObject,
  type TreeSnapshot,
  type FrozenReadSet,
} from '../src/benchmark/manifest-inputs.js';
import { readPreparation, type FixtureRef } from '../src/benchmark/capture.js';

const ids = [
  'triage-a',
  'triage-b',
  'triage-c',
  'implement-a',
  'implement-b',
  'plan-expand-c',
  'peer-review-c',
];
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
function synthetic() {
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
  const units = Object.fromEntries(
    ids.map((id) => [
      id,
      {
        repository: {
          role: id === 'peer-review-c' ? 'review' : 'initial',
          commit: (id === 'peer-review-c' ? 'c' : 'a').repeat(40),
          gitTree: (id === 'peer-review-c' ? 'd' : 'b').repeat(40),
          files: (id === 'peer-review-c' ? review : base).files,
        },
        overlay: [overlay],
        detect: {},
        form: {},
        upstream: {},
        config: { terseness: 'off', checksInImplementation: false },
        spec: { stage: 'approved', body: overlay.content },
        summary: '',
        feedback: '',
      },
    ]),
  );
  const state = putObject(objects, {
    version: 's4b-state-v1',
    recipeVersion: 1,
    authored: { tasks: { a: { title: 'Task', description: 'Request' } }, documents: {}, plan: [] },
    logicalIds: { task: uuid },
    clock: '2026-12-16T00:00:00.000Z',
    seed: 'synthetic',
    units,
  });
  const retrieval = putObject(objects, {
    version: 1,
    recipe: {
      version: 's4b-lexical-v1',
      collectorSourceHash: sha256('collector'),
      chunkerSourceHash: sha256('chunker'),
      textConfig: 'haive_english_verbatim_v1',
      postgresMajor: 18,
    },
    settings: { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true },
    snapshots: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          role: units[id]!.repository.role,
          commit: units[id]!.repository.commit,
          gitTree: units[id]!.repository.gitTree,
          sourceTreeHash: overlaid(id === 'peer-review-c' ? review : base).hash,
          files: [],
          chunks: [],
        },
      ]),
    ),
  });
  const runtime = putObject(objects, {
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
      },
    };
  });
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
      state,
      retrieval,
      runtime,
    },
    key,
  });
  // The actual source transport has only direct manifest refs; captured objects are separate.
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
      expect(bundle.ref).toBe(
        bundle.commit === 'c'.repeat(40) ? 'refs/tags/review' : 'refs/tags/initial',
      );
      expect(sha256(bundle.bytes)).toBe(
        bundle.ref === 'refs/tags/review' ? sha256(reviewBytes) : initialBundle.sha256,
      );
      return {
        ...(bundle.ref === 'refs/tags/review' ? review : base),
        commit: bundle.commit,
        gitTree: (bundle.ref === 'refs/tags/review' ? 'd' : 'b').repeat(40),
      };
    },
  );
  return { pack, refs, verifySelectedTree, review, superseded };
}

describe('selected-unit captured pack replacement', () => {
  it('replaces seven TODO slots without duplicates, preserves key bytes/hash and prunes stale refs', async () => {
    const { pack, refs, verifySelectedTree, superseded } = synthetic();
    expect(pack.objects.has(superseded.sha256)).toBe(true);
    const before = canonicalJson(pack.manifest);
    const result = await replaceCapturedFixtures(pack, refs, { verifySelectedTree });
    expect(result.manifest.inputs.fixtures.map((f) => f.unitId)).toEqual(ids);
    expect(new Set(result.manifest.inputs.fixtures.map((f) => f.unitId)).size).toBe(7);
    expect(checkPackCaptureReadiness(result).runnable).toBe(true);
    expect(result.manifest.inputs.files).toEqual(pack.manifest.inputs.files);
    expect(result.manifest.keyHash).toBe(pack.manifest.keyHash);
    expect(result.manifest.key).toEqual(pack.manifest.key);
    for (const ref of Object.values(pack.manifest.key))
      expect(result.objects.get(ref.sha256)).toEqual(pack.objects.get(ref.sha256));
    expect(result.objects.has(superseded.sha256)).toBe(false);
    for (const [hash, bytes] of pack.objects)
      if (hash !== superseded.sha256) expect(result.objects.get(hash)).toEqual(bytes);
    for (const ref of refs)
      for (const value of Object.values(ref.fixture))
        if (value && typeof value === 'object' && 'sha256' in value)
          expect(result.objects.get(value.sha256)).toEqual(ref.objects.get(value.sha256));
    expect(canonicalJson(pack.manifest)).toBe(before);
    const again = await replaceCapturedFixtures(result, refs, { verifySelectedTree });
    expect(canonicalJson(again.manifest)).toBe(canonicalJson(result.manifest));
    expect([...again.objects.keys()].sort()).toEqual([...result.objects.keys()].sort());
  });
  it('appends a fixture for a unit the pack does not hold yet', async () => {
    const { pack, refs, verifySelectedTree } = synthetic();
    const full = await replaceCapturedFixtures(pack, refs, { verifySelectedTree });
    const added = refs.find((r) => r.fixture.unitId === 'triage-c')!;
    const manifest = sealManifest({
      ...full.manifest,
      inputs: {
        ...full.manifest.inputs,
        fixtures: full.manifest.inputs.fixtures.filter((f) => f.unitId !== 'triage-c'),
      },
    });
    const hashes = new Set<string>();
    const visit = (v: unknown) => {
      if (!v || typeof v !== 'object') return;
      if ('sha256' in v && 'bytes' in v) hashes.add(String(v.sha256));
      else Object.values(v).forEach(visit);
    };
    visit(manifest);
    const six = validatePack({
      manifest,
      objects: new Map([...full.objects].filter(([h]) => hashes.has(h))),
    });
    expect(six.manifest.inputs.fixtures.map((f) => f.unitId)).not.toContain('triage-c');
    verifySelectedTree.mockClear();
    const result = await appendCapturedFixture(six, added, { verifySelectedTree });
    expect(verifySelectedTree).toHaveBeenCalledTimes(1);
    expect((verifySelectedTree.mock.calls[0] as unknown[])[1]).toBe('triage-c');
    expect(result.manifest.inputs.fixtures.map((f) => f.unitId)).toEqual([
      ...ids.filter((id) => id !== 'triage-c'),
      'triage-c',
    ]);
    expect(result.manifest.inputs.fixtures.at(-1)).toEqual(added.fixture);
    expect(result.manifest.keyHash).toBe(full.manifest.keyHash);
  });
  it('verifies a review tree with an added and a deleted file against the review bundle', async () => {
    const { pack, refs, verifySelectedTree, review } = synthetic();
    const result = await replaceCapturedFixtures(pack, refs, { verifySelectedTree });
    const peer = refs.find((r) => r.fixture.unitId === 'peer-review-c')!;
    expect(readPreparation(peer).treeBefore.files.map((f) => f.path)).toEqual([
      '.haive/spec.md',
      'added.php',
    ]);
    expect(review.files.map((f) => f.path)).not.toContain('old.php');
    expect(result.manifest.inputs.files.map((f) => f.path)).toEqual(['old.php']);
  });
  it('refuses a wrong selected bundle/tree or captured tree for a unit', async () => {
    const { pack, refs, verifySelectedTree } = synthetic();
    const preparation = readPreparation(refs[0]!);
    preparation.treeBefore = snapshot([]);
    refs[0]!.fixture.preparation = putObject(refs[0]!.objects, preparation);
    await expect(replaceCapturedFixtures(pack, refs, { verifySelectedTree })).rejects.toThrow(
      'tree',
    );
    await expect(
      replaceCapturedFixtures(pack, synthetic().refs, {
        verifySelectedTree: async () => ({
          ...snapshot([]),
          commit: 'f'.repeat(40),
          gitTree: 'f'.repeat(40),
        }),
      }),
    ).rejects.toThrow('selected');
  });
  for (const method of ['replace', 'append'] as const) {
    it.each(['stepId', 'shape', 'agentId', 'seat'] as const)(
      `${method} refuses changed slot %s under the same unit ID`,
      async (field) => {
        const { pack, refs, verifySelectedTree } = synthetic();
        const ref = refs.find((r) => r.fixture.unitId === 'peer-review-c')!;
        if (field === 'stepId')
          ref.fixture = {
            ...ref.fixture,
            stepId: '00-triage',
            shape: 'llm',
            agentId: null,
            seat: null,
          };
        else if (field === 'shape') ref.fixture.shape = 'llm';
        else ref.fixture[field] = 'another-seat';
        const result =
          method === 'replace'
            ? replaceCapturedFixtures(pack, refs, { verifySelectedTree })
            : appendCapturedFixture(pack, ref, { verifySelectedTree });
        await expect(result).rejects.toThrow(`Captured replacement slot ${field} mismatch`);
      },
    );
  }
  it('requires exactly one replacement for each slot', async () => {
    const { pack, refs, verifySelectedTree } = synthetic();
    await expect(
      replaceCapturedFixtures(pack, refs.slice(1), { verifySelectedTree }),
    ).rejects.toThrow('replacement');
    await expect(
      replaceCapturedFixtures(pack, [...refs.slice(1), refs[1]!], { verifySelectedTree }),
    ).rejects.toThrow('replacement');
  });
});
