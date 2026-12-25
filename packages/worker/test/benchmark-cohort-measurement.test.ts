import { link, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { EARLIER_CHUNKER_SOURCE_HASHES } from '../src/benchmark/recipe-hashes.js';
import { buildCohort } from '../src/benchmark/cohort.js';
import { buildRuntimePlan } from '../src/benchmark/runtime-plan.js';
import { deriveRuntimeCohort } from '../src/benchmark/runtime-cohort.js';
import { measureCohort, assertMeasuredCohort } from '../src/benchmark/cohort-measurement.js';
import { COHORT_RECIPE, COHORT_RECIPE_HASH } from '../src/benchmark/cohort-inventory.js';
import { buildJudgeSpec } from '../src/benchmark/judge-exec.js';
import { judgeConfigSha256 } from '../src/benchmark/judge-port.js';
import { cohortFixture, BUILD, hash, PRIVATE } from './support/benchmark-cohort-fixture.js';
import { removeRuntimeTemplate, runtimeFixture } from './support/benchmark-runtime-plan-fixture.js';
import { parseRuntimeDocument } from '../src/benchmark/runtime-document.js';
import { putObject } from '../src/benchmark/manifest-inputs.js';
// Stabilize the synthetic vendor bytes, image and captured provider IDs for the pre-refactor hash pin.
vi.mock('node:crypto', async (original) => ({
  ...(await original<typeof import('node:crypto')>()),
  randomBytes: (size: number) => Buffer.alloc(size, 0x42),
  randomUUID: () => '00000000-0000-4000-8000-000000000099',
}));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((f) => f()));
});
afterAll(removeRuntimeTemplate);
async function setup() {
  const s = await cohortFixture();
  cleanups.push(s.release);
  return s;
}
const measured = (s: Awaited<ReturnType<typeof setup>>) =>
  measureCohort(s.pack, 'triage-a', s.runtime, s.vendorDir, s.deps);

describe('shared runtime-cohort derivation', () => {
  it('keeps unchanged runtime and approval hashes byte-identical', async () => {
    const s = await runtimeFixture();
    cleanups.push(async () => {
      const { rm } = await import('node:fs/promises');
      await rm(s.vendorDir, { recursive: true, force: true });
    });
    const planned = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    expect({ planHash: planned.planHash, cohortHash: planned.plan.cohortHash }).toEqual({
      planHash: '78656ec39f0b4d877a5962604e273f25ac42754f8289f15ba91142df3b6486bd',
      cohortHash: 'd65a4b160db19ab23afd04d59f29bcc0e70a1418e432db39c7ff680dfb20000e',
    });
    // Only the evidence cap moved these: the previous cap, stated, still gives the previous hashes.
    const capped: any = structuredClone(s.runtime);
    capped.judgingPolicy.judgeOptions = { maxExcerptChars: 16384 };
    capped.judgingPolicy.graderOptions = { maxExcerptChars: 16384 };
    const before = await buildRuntimePlan(s.pack, s.input, capped, s.vendorDir);
    expect({ planHash: before.planHash, cohortHash: before.plan.cohortHash }).toEqual({
      planHash: '41c49e96effd56fe5ea788299b03041ebce6fef1cb5c1414ebd85188a7d902ba',
      cohortHash: 'fa024025d552e1798cfca0c25ee9183693efceba4a73351c87b9010650e510c0',
    });
    const derived = await deriveRuntimeCohort(
      s.pack,
      { cohort: s.input.cohort },
      s.runtime,
      s.vendorDir,
    );
    expect(derived.cohort).toEqual(planned.plan.cohort);
    expect(derived.runtime).toEqual(planned.plan.runtime);
  });
});
describe('cohort measurement', () => {
  it('uses the production source-reader hardlink refusal in synthetic fixtures', async () => {
    const s = await setup();
    await link(path.join(s.root, s.sourceName), path.join(s.root, 'source-alias'));
    await expect(s.deps.sources!([s.sourceName])).rejects.toThrow();
    await expect(measured(s)).rejects.toMatchObject({ code: 'cohort_measurement_unavailable' });
  });

  it('measures all captured groups and execution facts without exposing private data', async () => {
    const s = await setup();
    const m = await measured(s);
    const p = s.preparation;
    expect(m.recipeVersion).toBe(COHORT_RECIPE.version);
    expect(m.recipeHash).toBe(COHORT_RECIPE_HASH);
    expect(m.cohortHash).toBe(buildCohort(m.cohort).hash);
    expect(m.attested).toBe(true);
    expect(m.cohort.producer).toMatchObject({
      build: BUILD,
      sourceHash: hash(p.sourceHashes),
      dependencyHash: sha256('synthetic dependencies\r\n'),
    });
    expect(m.cohort.portable).toMatchObject({
      treeHash: hash({ files: [], directories: [] }),
      readSetHash: hash(p.readSet),
      stateHash: s.pack.manifest.inputs.state.sha256,
    });
    for (const group of ['config', 'rules', 'approvals', 'personas'] as const)
      expect(m.cohort.frozen[`${group}Hash`]).toBe(hash(p.readSet[group]));
    expect(m.cohort.frozen.instructionScanHash).toBe(hash(p.instructionScans));
    expect(m.cohort.process).toEqual({
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
    });
    expect(m.cohort.retrieval).toEqual({
      snapshotHash: null,
      chunkerHash: null,
      indexHash: null,
      textConfig: null,
    });
    expect(m.runtimePins.judge.build).toBe(BUILD);
    const built = {
      prompt: 'Neutral configuration probe.',
      promptSha256: sha256('Neutral configuration probe.'),
    };
    const config = judgeConfigSha256(
      buildJudgeSpec({ built, profile: parseRuntimeDocument(s.runtime).judge.profile }),
      built.promptSha256,
    );
    expect(m.runtimePins.judge.configSha256).toBe(config);
    expect(JSON.stringify(m)).not.toContain(PRIVATE);
    expect(JSON.stringify(m)).not.toContain(s.root);
    const runtime = parseRuntimeDocument(s.runtime);
    Object.assign(runtime.judge.profile, m.runtimePins.judge);
    const derived = await deriveRuntimeCohort(s.pack, { cohort: m.cohort }, runtime, s.vendorDir);
    expect(m.cohort).toEqual(derived.cohort);
    expect(m.cohort.producer.build).not.toBe(`commit:${'b'.repeat(40)}`);
  });
  it.each([40, 64])('attests a clean commit with a %i-character object id', async (length) => {
    const s = await setup();
    s.deps.buildStamp = async () => `commit:${'a'.repeat(length)}`;
    expect((await measured(s)).attested).toBe(true);
  });
  it.each(['recipeVersion', 'recipeHash'] as const)(
    'refuses an unsupported %s receipt',
    async (key) => {
      const s = await setup();
      const result = await measured(s);
      result[key] = 'unsupported';
      expect(() => assertMeasuredCohort(result, { cohort: result.cohort })).toThrowError(
        expect.objectContaining({ code: 'cohort_recipe_unsupported' }),
      );
    },
  );
  it.each(['tree:dirty', 'release:1.0.0', 'unknown', 'commit:short'])(
    'emits %s as unattested',
    async (build) => {
      const s = await setup();
      s.deps.buildStamp = async () => build;
      expect(await measured(s)).toMatchObject({
        attested: false,
        cohort: { producer: { build } },
        runtimePins: { judge: { build } },
      });
    },
  );
  it.each(['worker', 'libraries', 'module'] as const)(
    'moves runtime role pins for changed %s bytes with the same build and constants',
    async (role) => {
      const s = await setup();
      const a = await measured(s);
      await writeFile(path.join(s.root, role, 'runtime.js'), 'changed compiled bytes');
      const b = await measured(s);
      expect(a.cohort.producer.build).toBe(b.cohort.producer.build);
      for (const field of ['adapterHash'] as const)
        expect(a.cohort.producer[field]).not.toBe(b.cohort.producer[field]);
      for (const field of ['applyHash', 'parserHash', 'graderHash'] as const)
        expect(a.cohort.implementation[field]).not.toBe(b.cohort.implementation[field]);
      expect(a.cohort.transport.acceptanceHash).not.toBe(b.cohort.transport.acceptanceHash);
    },
  );
  it('uses the captured config rather than provider or live configuration', async () => {
    const s = await setup();
    const a = await measured(s);
    s.preparation.readSet.config.terseness = 'ultra';
    s.reseal();
    const b = await measured(s);
    expect(b.cohort.frozen.configHash).not.toBe(a.cohort.frozen.configHash);
    expect(b.cohort.frozen.rulesHash).toBe(a.cohort.frozen.rulesHash);
    expect(b.cohort.producer.libraryHash).toBe(a.cohort.producer.libraryHash);
  });
  it('checks current sources against capture and never echoes a source path', async () => {
    const s = await setup();
    await writeFile(path.join(s.root, s.sourceName), PRIVATE);
    await expect(measured(s)).rejects.toMatchObject({
      code: 'cohort_measurement_mismatch',
      paths: ['producer.sourceHash'],
      message: 'cohort_measurement_mismatch',
    });
  });
  it('refuses moving installations, locks and build stamps', async () => {
    const s = await setup();
    const real = s.deps.inventory!;
    const inv = await real();
    s.deps.inventory = vi
      .fn()
      .mockResolvedValueOnce(inv)
      .mockResolvedValue({ ...inv, worker: sha256('changed') });
    await expect(measured(s)).rejects.toMatchObject({ code: 'cohort_measurement_changed' });
    s.deps.inventory = real;
    s.deps.buildStamp = vi.fn().mockResolvedValueOnce(BUILD).mockResolvedValue('tree:changed');
    await expect(measured(s)).rejects.toMatchObject({ code: 'cohort_measurement_changed' });
    s.deps.buildStamp = async () => BUILD;
    s.deps.dependencyHash = vi
      .fn()
      .mockResolvedValueOnce(sha256('one'))
      .mockResolvedValue(sha256('two'));
    await expect(measured(s)).rejects.toMatchObject({ code: 'cohort_measurement_changed' });
  });
  it('derives retrieval-on pins from the selected packed corpus and checks its recipe', async () => {
    const s = await setup();
    s.runtime.retrieval = true;
    s.runtime.contestant.transportPolicy.mcp = 'inherit';
    s.preparation.readSet.runtime.ragMode = 'internal';
    s.reseal();
    const m = await measured(s);
    expect(m.cohort.retrieval.snapshotHash).toBe(
      s.pack.manifest.inputs.fixtures[0]!.retrievalSnapshot!.sha256,
    );
    expect(m.cohort.retrieval.indexHash).toBe(s.pack.manifest.inputs.retrieval.sha256);
    const index = JSON.parse(
      s.pack.objects.get(s.pack.manifest.inputs.retrieval.sha256)!.toString(),
    );
    expect(m.cohort.retrieval.chunkerHash).toBe(index.recipe.chunkerSourceHash);
    expect(m.cohort.retrieval.textConfig).toBe(index.recipe.textConfig);
    index.recipe.chunkerSourceHash = sha256('incompatible');
    const ref = putObject(s.pack.objects, index);
    s.pack.manifest.inputs.retrieval = ref;
    s.preparation.readSet.retrieval.corpus = ref;
    s.reseal();
    await expect(measured(s)).rejects.toMatchObject({ code: 'cohort_measurement_unavailable' });
  });
  it('accepts a corpus captured with the pre-T919 chunker and records its own hash', async () => {
    const earlier = '13fd30be087b0971e69c98be3606c9cbefab5b3c15471af8a34539ad003d9631';
    const s = await setup();
    s.runtime.retrieval = true;
    s.runtime.contestant.transportPolicy.mcp = 'inherit';
    s.preparation.readSet.runtime.ragMode = 'internal';
    const index = JSON.parse(
      s.pack.objects.get(s.pack.manifest.inputs.retrieval.sha256)!.toString(),
    );
    index.recipe.chunkerSourceHash = earlier;
    const ref = putObject(s.pack.objects, index);
    s.pack.manifest.inputs.retrieval = ref;
    s.preparation.readSet.retrieval.corpus = ref;
    s.reseal();
    const m = await measured(s);
    expect(m.cohort.retrieval.chunkerHash).toBe(earlier);
    const list = EARLIER_CHUNKER_SOURCE_HASHES as Set<string>;
    list.delete(earlier);
    try {
      await expect(measured(s)).rejects.toMatchObject({ code: 'cohort_measurement_unavailable' });
    } finally {
      list.add(earlier);
    }
  });
  it.each([
    ['internal', false],
    ['none', true],
  ] as const)(
    'refuses a runtime retrieval flag that disagrees with the captured mode %s',
    async (mode, retrieval) => {
      const s = await setup();
      s.runtime.retrieval = retrieval;
      if (retrieval) s.runtime.contestant.transportPolicy.mcp = 'inherit';
      s.preparation.readSet.runtime.ragMode = mode;
      s.reseal();
      await expect(measured(s)).rejects.toMatchObject({ code: 'runtime_mismatch' });
    },
  );
  it('reports every measured leaf mismatch by sorted schema field paths only', async () => {
    const s = await setup();
    const m = await measured(s);
    const runtime = parseRuntimeDocument(s.runtime);
    Object.assign(runtime.judge.profile, m.runtimePins.judge);
    const visit = (v: unknown, p: string[] = []): string[][] =>
      v !== null && typeof v === 'object'
        ? Object.entries(v).flatMap(([k, x]) => visit(x, [...p, k]))
        : [p];
    const leaves = visit(m.cohort).filter((p) => p.join('.') !== 'schemaVersion');
    for (const p of leaves) {
      const cohort = structuredClone(m.cohort);
      let node: any = cohort;
      for (const k of p.slice(0, -1)) node = node[k];
      const k = p.at(-1)!;
      const old = node[k];
      node[k] =
        old === null
          ? sha256('different')
          : k === 'shape'
            ? 'mining'
            : typeof old === 'string'
              ? old.startsWith('sha256:')
                ? `sha256:${sha256('different')}`
                : /^[a-f0-9]{64}$/.test(old)
                  ? sha256('different')
                  : `${old}-different`
              : old;
      // All-or-none blocks and mining identity require coherent schema-valid alterations.
      if (p[0] === 'retrieval')
        Object.assign(cohort.retrieval, {
          snapshotHash: sha256('s'),
          chunkerHash: sha256('c'),
          indexHash: sha256('i'),
          textConfig: 'simple',
        });
      if (p.join('.') === 'fixture.shape') {
        cohort.fixture.agentId = 'agent';
        cohort.fixture.seat = 'seat';
      }
      if (p[0] === 'judge')
        for (const key of Object.keys(cohort.judge))
          (cohort.judge as any)[key] = sha256('different');
      let error: any;
      try {
        assertMeasuredCohort(m, { cohort, runtime });
      } catch (e) {
        error = e;
      }
      expect(error, p.join('.')).toMatchObject({ code: 'cohort_measurement_mismatch' });
      expect(error.paths).toContain(p.join('.'));
      expect(error.paths).toEqual([...error.paths].sort());
      expect(JSON.stringify(error)).not.toContain(PRIVATE);
    }
    for (const key of ['build', 'configSha256', 'egressHash'] as const) {
      const r = structuredClone(runtime);
      r.judge.profile[key] = key === 'build' ? 'tree:other' : sha256('different');
      expect(() => assertMeasuredCohort(m, { cohort: m.cohort, runtime: r })).toThrow(
        expect.objectContaining({ paths: [`runtime.judge.profile.${key}`] }),
      );
    }
  });
});
