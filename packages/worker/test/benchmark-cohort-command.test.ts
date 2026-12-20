import { readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { BENCH_COMMANDS } from '../src/benchmark/bench-names.js';
import { measureCohort } from '../src/benchmark/cohort-measurement.js';
import { buildRuntimePlan } from '../src/benchmark/runtime-plan.js';
import { parseRuntimeDocument } from '../src/benchmark/runtime-document.js';
import { isExportable } from '../src/benchmark/cohort.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { cohortFixture, PRIVATE } from './support/benchmark-cohort-fixture.js';
import { removeRuntimeTemplate } from './support/benchmark-runtime-plan-fixture.js';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((f) => f()));
});
afterAll(removeRuntimeTemplate);
async function setup() {
  const s = await cohortFixture();
  cleanups.push(s.release);
  const packDir = path.join(s.root, 'pack');
  const runtimeFile = path.join(s.root, 'runtime.json');
  await publishPack(s.pack, { parent: s.root, name: 'pack' }, { private: true });
  await writeFile(runtimeFile, canonicalJson(s.runtime));
  const output: string[] = [];
  const errors: string[] = [];
  const touched: string[] = [];
  const deps: BenchDeps = {
    cohort: s.deps,
    stdout: (line) => output.push(line),
    stderr: (line) => errors.push(line),
  };
  for (const name of [
    'openStore',
    'openRunRuntime',
    'port',
    'loadPack',
    'loadReplay',
    'recoverResources',
    'readSecret',
    'runtimePins',
    'authoring',
  ] as const)
    Object.defineProperty(deps, name, {
      get() {
        touched.push(name);
        throw new Error(PRIVATE);
      },
    });
  const args = [
    'cohort',
    '--pack',
    packDir,
    '--unit',
    'triage-a',
    '--runtime',
    runtimeFile,
    '--vendor-dir',
    s.vendorDir,
  ];
  const invoke = async (extra: string[] = [], given = args) => {
    output.length = 0;
    errors.length = 0;
    const code = await runBenchCommand([...given, ...extra], deps);
    return { code, lines: output.map((l) => JSON.parse(l)), errors: [...errors] };
  };
  const approval = async () => {
    const m = await measureCohort(s.pack, 'triage-a', s.runtime, s.vendorDir, s.deps);
    const runtime = parseRuntimeDocument(s.runtime);
    Object.assign(runtime.judge.profile, m.runtimePins.judge);
    const { plan, planHash } = await buildRuntimePlan(
      s.pack,
      { ...s.input, cohort: m.cohort },
      runtime,
      s.vendorDir,
    );
    const envelope = { plan, planHash, exportable: isExportable(plan.cohort) };
    const planFile = path.join(s.root, 'dry-plan.json');
    await writeFile(planFile, canonicalJson(envelope));
    return { m, envelope, planFile };
  };
  return { ...s, packDir, runtimeFile, args, deps, invoke, touched, approval };
}

describe('offline bench cohort command', () => {
  it('registers cohort with the import-free command names', () =>
    expect(BENCH_COMMANDS).toContain('cohort'));
  it('emits a real measurement from a synthetic pack and inventories without execution/store capabilities', async () => {
    const s = await setup();
    const r = await s.invoke();
    expect(r.code).toBe(0);
    expect(r.errors).toEqual([]);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({
      result: 'measured',
      attested: true,
      recipeVersion: 'bench-cohort-v1',
      cohortHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      runtimePins: { judge: { configSha256: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    });
    expect(JSON.stringify(r)).not.toContain(PRIVATE);
    expect(JSON.stringify(r)).not.toContain(s.root);
    expect(s.touched).toEqual([]);
  });
  it('checks a rebuilt dry-plan exactly and never rewrites it', async () => {
    const s = await setup();
    const { planFile, envelope } = await s.approval();
    const before = await readFile(planFile);
    const r = await s.invoke(['--check-plan', planFile]);
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      expect.objectContaining({
        result: 'matched',
        planHash: envelope.planHash,
        cohortHash: envelope.plan.cohortHash,
        attested: true,
      }),
    ]);
    expect(r.lines[0]).not.toHaveProperty('cohort');
    expect(await readFile(planFile)).toEqual(before);
    expect(s.touched).toEqual([]);
  });
  it('reports sorted field paths only for valid but unmeasured plans', async () => {
    const s = await setup();
    const { envelope, planFile } = await s.approval();
    const input = { ...s.input, cohort: structuredClone(envelope.plan.cohort) };
    input.cohort.producer.libraryHash = sha256(PRIVATE);
    input.cohort.frozen.configHash = sha256('wrong');
    const built = await buildRuntimePlan(s.pack, input, envelope.plan.runtime, s.vendorDir);
    await writeFile(
      planFile,
      canonicalJson({ plan: built.plan, planHash: built.planHash, exportable: true }),
    );
    const r = await s.invoke(['--check-plan', planFile]);
    expect(r).toEqual({
      code: 3,
      lines: [
        {
          result: 'refused',
          code: 'cohort_measurement_mismatch',
          paths: ['frozen.configHash', 'producer.libraryHash'],
        },
      ],
      errors: [],
    });
    expect(JSON.stringify(r)).not.toContain(PRIVATE);
    expect(s.touched).toEqual([]);
  });
  it('reports typed judge build/configuration mismatches without trusting them', async () => {
    const s = await setup();
    const { envelope, planFile } = await s.approval();
    const runtime = structuredClone(envelope.plan.runtime!);
    runtime.judge.profile.build = 'unmeasured-private-build';
    runtime.judge.profile.configSha256 = sha256(PRIVATE);
    const built = await buildRuntimePlan(
      s.pack,
      { ...s.input, cohort: envelope.plan.cohort },
      runtime,
      s.vendorDir,
    );
    await writeFile(
      planFile,
      canonicalJson({ plan: built.plan, planHash: built.planHash, exportable: true }),
    );
    const r = await s.invoke(['--check-plan', planFile]);
    expect(r.code).toBe(3);
    expect(r.lines[0]).toMatchObject({
      code: 'cohort_measurement_mismatch',
      paths: expect.arrayContaining([
        'runtime.judge.profile.build',
        'runtime.judge.profile.configSha256',
        'compositionHash',
        'judge.calibrationHash',
      ]),
    });
    expect(JSON.stringify(r)).not.toContain('unmeasured-private-build');
    expect(JSON.stringify(r)).not.toContain(PRIVATE);
  });
  it.each(['hash', 'cohortHash', 'snapshot', 'slot', 'extra', 'exportable'] as const)(
    'refuses a corrupt %s dry-plan before comparison',
    async (kind) => {
      const s = await setup();
      const { envelope, planFile } = await s.approval();
      if (kind === 'hash') envelope.planHash = sha256('wrong');
      if (kind === 'cohortHash') envelope.plan.cohortHash = sha256('wrong');
      if (kind === 'snapshot') envelope.plan.cells[0]!.snapshot.build = PRIVATE;
      if (kind === 'slot') envelope.plan.slots[0]!.id = 'private-slot';
      if (kind === 'extra') Object.assign(envelope, { [PRIVATE]: s.root });
      if (kind === 'exportable') envelope.exportable = false;
      if (kind !== 'hash') envelope.planHash = sha256(canonicalJson(envelope.plan));
      await writeFile(planFile, canonicalJson(envelope));
      const r = await s.invoke(['--check-plan', planFile]);
      expect(r).toEqual({
        code: 3,
        lines: [{ result: 'refused', code: 'plan_invalid' }],
        errors: [],
      });
      expect(s.touched).toEqual([]);
    },
  );
  it.each(['runtime', 'check-plan'] as const)(
    'refuses duplicate JSON keys and links in %s documents without leaking their content',
    async (kind) => {
      const s = await setup();
      const file = kind === 'runtime' ? s.runtimeFile : path.join(s.root, 'invalid-plan.json');
      await writeFile(file, `{"${PRIVATE}":1,"${PRIVATE}":2}`);
      const extra = kind === 'runtime' ? [] : ['--check-plan', file];
      let r = await s.invoke(extra);
      expect(r.code).toBe(3);
      expect(JSON.stringify(r)).not.toContain(PRIVATE);
      const link = path.join(s.root, 'linked.json');
      await symlink(file, link);
      r =
        kind === 'runtime'
          ? await s.invoke(
              [],
              s.args.map((x) => (x === s.runtimeFile ? link : x)),
            )
          : await s.invoke(['--check-plan', link]);
      expect(r.code).toBe(3);
      expect(JSON.stringify(r)).not.toContain(s.root);
    },
  );
  it.each(['pack', 'unit', 'runtime', 'vendor-dir'] as const)('requires --%s', async (flag) => {
    const s = await setup();
    const args = [...s.args];
    const at = args.indexOf(`--${flag}`);
    args.splice(at, 2);
    const r = await s.invoke([], args);
    expect(r.code).toBe(2);
    expect(r.lines).toEqual([]);
    expect(s.touched).toEqual([]);
  });
  it.each(['pack', 'runtime', 'vendor-dir', 'check-plan'] as const)(
    'requires an absolute --%s',
    async (flag) => {
      const s = await setup();
      const args = [...s.args];
      if (flag === 'check-plan') args.push('--check-plan', 'relative');
      else args[args.indexOf(`--${flag}`) + 1] = 'relative';
      expect((await s.invoke([], args)).code).toBe(2);
    },
  );
  it('rejects unknown roots, duplicate flags, malformed units, and propagates codes without private messages', async () => {
    const s = await setup();
    for (const extra of [
      ['--source-root', s.root],
      ['--unit', 'triage-a'],
      ['--recipe', 'old'],
    ])
      expect((await s.invoke(extra)).code).toBe(2);
    const malformed = [...s.args];
    malformed[malformed.indexOf('--unit') + 1] = '../private';
    expect((await s.invoke([], malformed)).code).toBe(2);
    s.deps.cohort!.inventory = async () => {
      throw new Error(PRIVATE + ' ' + s.root);
    };
    const r = await s.invoke();
    expect(r).toEqual({
      code: 3,
      lines: [{ result: 'refused', code: 'cohort_measurement_unavailable' }],
      errors: [],
    });
    expect(s.touched).toEqual([]);
  });
  it('allows diagnostic emission and matching on dirty builds with attested:false', async () => {
    const s = await setup();
    s.deps.cohort!.buildStamp = async () => `tree:${'d'.repeat(40)}`;
    expect((await s.invoke()).lines[0]).toMatchObject({ result: 'measured', attested: false });
    const { planFile } = await s.approval();
    expect((await s.invoke(['--check-plan', planFile])).lines[0]).toMatchObject({
      result: 'matched',
      attested: false,
    });
  });
  it('enforces a small injected document bound', async () => {
    const s = await setup();
    s.deps.cohort!.documentMaxBytes = 8;
    expect(await s.invoke()).toEqual({
      code: 3,
      lines: [{ result: 'refused', code: 'input_unreadable' }],
      errors: [],
    });
    expect(s.touched).toEqual([]);
  });
});
