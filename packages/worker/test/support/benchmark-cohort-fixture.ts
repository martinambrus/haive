import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import { putObject, type FrozenReadSet } from '../../src/benchmark/manifest-inputs.js';
import { readInventory, readInstallationFile } from '../../src/benchmark/cohort-inventory.js';
import type { CohortMeasurementDeps } from '../../src/benchmark/cohort-measurement.js';
import { RECIPE_SOURCE_HASHES } from '../../src/benchmark/recipe-hashes.js';
import { emptySnapshot, lexicalIndex } from './benchmark-corpus-objects.js';
import { runtimeFixture } from './benchmark-runtime-plan-fixture.js';

export const hash = (x: unknown) => sha256(canonicalJson(x));
export const BUILD = `commit:${'c'.repeat(40)}`;
export const PRIVATE = 'private-measurement-marker-917263';
export async function cohortFixture() {
  const s = await runtimeFixture();
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-cohort-'));
  const sourceName = 'packages/worker/src/synthetic.ts';
  const sourceBytes = 'synthetic executing source\n';
  await mkdir(path.join(root, 'packages/worker/src'), { recursive: true });
  await writeFile(path.join(root, sourceName), sourceBytes);
  await writeFile(path.join(root, 'pnpm-lock.yaml'), 'synthetic dependencies\r\n');
  for (const name of ['worker', 'libraries', 'module']) {
    await mkdir(path.join(root, name));
    await writeFile(path.join(root, name, 'runtime.js'), `${name} runtime`);
  }
  const tree = { files: [], directories: [], hash: hash({ files: [], directories: [] }) };
  const index = lexicalIndex();
  index.recipe.collectorSourceHash = RECIPE_SOURCE_HASHES.collector;
  index.recipe.chunkerSourceHash = RECIPE_SOURCE_HASHES.chunker;
  const corpus = putObject(s.pack.objects, index);
  const snapshot = putObject(s.pack.objects, emptySnapshot(tree.hash));
  const reads: FrozenReadSet = {
    schemaVersion: 1,
    detect: {},
    form: {},
    upstream: {},
    task: {
      taskId: '00000000-0000-4000-8000-000000000003',
      taskStepId: '00000000-0000-4000-8000-000000000004',
      userId: s.runtime.contestant.provider.userId,
      round: 0,
    },
    database: [],
    plan: { nodes: [], targetId: null, expectedVersion: null },
    attachments: [],
    ledger: [],
    guidance: [],
    globalKb: [],
    skills: [],
    personas: { reviewer: { body: PRIVATE, rel: 'agents/reviewer.md' } },
    rules: { provider: '', injection: false, isolation: false },
    approvals: { captured: PRIVATE },
    config: { terseness: 'lite', checksInImplementation: false },
    retrieval: { mode: 'lexical', corpus, settings: { snapshotId: 'triage-a' } },
    runtime: {
      image: s.runtime.images.sandbox,
      browser: false,
      ddev: false,
      integrations: [],
      customMcp: [],
      lsp: false,
      worktreeGitBoundary: false,
      ragMode: 'none',
      toolchain: null,
    },
    seeds: { clock: '2026-01-01T00:00:00.000Z', seed: 'cohort' },
  };
  const preparation = {
    schemaVersion: 2 as const,
    readSet: reads,
    instructionScans: [
      {
        provider: 'claude-code',
        rulesFile: 'CLAUDE.md',
        rulesFileMode: 'import',
        namesAgentPath: false,
      },
    ],
    sourceHashes: { [sourceName]: sha256(sourceBytes) },
    treeBefore: tree,
    provenance: 'public-authored',
    baselineDispatch: {
      provider: s.runtime.contestant.provider,
      effortLevel: 'high',
      steeringRequested: false,
      codexAppServer: null,
    },
    hostPathBindings: [],
    deliveryHash: sha256('delivery'),
  };
  let fixture = s.pack.manifest.inputs.fixtures[0]!;
  fixture.detect = putObject(s.pack.objects, reads.detect);
  fixture.form = putObject(s.pack.objects, reads.form);
  fixture.upstream = putObject(s.pack.objects, reads.upstream);
  fixture.retrievalSnapshot = snapshot;
  fixture.environment = putObject(s.pack.objects, {
    nodeVersion: process.version,
    platform: 'linux',
    architecture: process.arch,
    build: `commit:${'b'.repeat(40)}`,
    cliVersion: '2.1.0',
    imageIdentity: s.runtime.images.sandbox,
  });
  fixture.stepSourceHash = hash(preparation.sourceHashes);
  s.pack.manifest.inputs.retrieval = corpus;
  const reseal = () => {
    fixture = s.pack.manifest.inputs.fixtures[0]!;
    fixture.preparation = putObject(s.pack.objects, preparation);
    s.pack.manifest.inputs.fixtures[0] = fixture;
    s.pack.manifest = sealManifest(s.pack.manifest);
    const refs = new Set<string>();
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      if ('sha256' in value && 'bytes' in value) {
        refs.add((value as { sha256: string }).sha256);
        return;
      }
      Object.values(value).forEach(visit);
    };
    visit(s.pack.manifest);
    for (const key of s.pack.objects.keys()) if (!refs.has(key)) s.pack.objects.delete(key);
  };
  reseal();
  const inventory = async () =>
    ({
      executionMode: 'source' as const,
      ...Object.fromEntries(
        await Promise.all(
          ['worker', 'libraries', 'module'].map(async (role) => [
            role,
            (await readInventory(role, 'source', [{ anchor: root, rel: role, logical: role }]))
              .hash,
          ]),
        ),
      ),
    }) as { executionMode: 'source'; worker: string; libraries: string; module: string };
  const deps: CohortMeasurementDeps = {
    inventory,
    buildStamp: async () => BUILD,
    sources: async (names) =>
      Object.fromEntries(
        await Promise.all(
          names.map(async (name) => [
            name,
            sha256((await readInstallationFile(root, name, 4096)).data),
          ]),
        ),
      ),
    dependencyHash: async () =>
      sha256((await readInstallationFile(root, 'pnpm-lock.yaml', 4096)).data),
  };
  return {
    ...s,
    root,
    sourceName,
    preparation,
    reseal,
    deps,
    release: async () => {
      await rm(root, { recursive: true, force: true });
      await rm(s.vendorDir, { recursive: true, force: true });
    },
  };
}
