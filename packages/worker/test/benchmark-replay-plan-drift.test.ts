import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  gradeInputSchema,
  gradeSchema,
  type Grade,
  type Pack,
} from '@haive/module-benchmarks/contracts';
import {
  GRADER_VERSION,
  gradeImplementation,
  gradingRubricSchema,
  toGradeDto,
  type GradingKey,
} from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { replayRun, type ReplayDeps, type ReplayGradeInput } from '../src/benchmark/replay.js';
import { publishRunBundle, RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import { buildVerifierEvidence } from '../src/benchmark/verifier-evidence.js';
import {
  canonicalizePlan,
  validateVerificationPlan,
  type VerificationPlan,
} from '../src/benchmark/verify-plan.js';
import { fixture } from './support/benchmark-fixture.js';
import { verificationPack } from './support/benchmark-verification-pack.js';
import {
  BAR,
  BOOT,
  FOO,
  GRADE_OUTPUT,
  GRADING_KEY,
  ID_A,
  ID_B,
  ID_H,
  cleanRecorded,
  cleanupAll,
  tmp,
} from './support/benchmark-verify-kit.js';

afterEach(cleanupAll);

const UNIT = 'impl-a';
const BUILDS = { apply: null, parser: 'parser-1', grader: GRADER_VERSION };
const ANSWER = Buffer.from('the answer\n');
const hex = (n = 32) => randomBytes(n).toString('hex');
const planHash = (plan: VerificationPlan) => sha256(Buffer.from(canonicalizePlan(plan)));
const recordBytes = (record: Record<string, unknown> = cleanRecorded()) =>
  Buffer.from(canonicalJson(record));

const structuralOf = (tests: string[]) => [
  {
    id: 'c-tests',
    weight: 40,
    difficulty: 'hard',
    structural: { kind: 'tests', tests, commands: [] },
  },
  { id: 'c-files', weight: 30, difficulty: 'medium', structural: { kind: 'file-report' } },
  { id: 'c-contain', weight: 30, difficulty: 'easy', structural: { kind: 'containment' } },
];
/** The synthetic key with its one unit patched, under another key hash. */
const keyWith = (keyHash: string, unit: Record<string, unknown> = {}): GradingKey => {
  const { controls: _c, keyHash: _k, previousKeyHash: _p, ...rubric } = GRADING_KEY;
  const units = (rubric as unknown as { units: Record<string, Record<string, unknown>> }).units;
  const parsed = gradingRubricSchema.parse({
    ...rubric,
    units: { ...units, [UNIT]: { ...units[UNIT], ...unit } },
  });
  return { ...parsed, controls: {}, keyHash, previousKeyHash: null } as unknown as GradingKey;
};

const PLAN_FIELDS = {
  schemaVersion: 1,
  image: `sha256:${'1'.repeat(64)}`,
  restore: { 'tests/FooTest.php': FOO, 'tests/BarTest.php': BAR, 'tests/bootstrap.php': BOOT },
  protectedDirs: ['tests'],
  hidden: { 'hidden/BarTest.php': '<?php // fixed hidden' },
  vendor: { path: 'vendor', treeSha256: '2'.repeat(64) },
  runner: 'vendor/phpunit/phpunit/phpunit',
  lint: [],
  suites: [
    { id: 'public', mount: 'candidate', target: 'tests', expect: [ID_A, ID_B] },
    { id: 'hidden', mount: 'grading', target: 'hidden', expect: [ID_H] },
  ],
  commands: [],
  forbidden: {},
};
const FIXED_PLAN = validateVerificationPlan(PLAN_FIELDS);
/** A valid plan that is not FIXED_PLAN: only the runner differs. */
const OTHER_PLAN = validateVerificationPlan({
  ...PLAN_FIELDS,
  runner: 'vendor/phpunit/phpunit/other',
});

const basePack = (keyHash: string, applyMode: 'none' | 'isolated-once' = 'none'): Pack => {
  const base = fixture().manifest;
  return {
    manifest: {
      ...base,
      inputHash: 'c'.repeat(64),
      keyHash,
      inputs: {
        ...base.inputs,
        fixtures: [{ ...base.inputs.fixtures[0]!, unitId: UNIT, applyMode }],
      },
    } as unknown as Pack['manifest'],
    objects: new Map(),
  };
};
const withPlan = (keyHash: string, plan: unknown, applyMode: 'none' | 'isolated-once' = 'none') =>
  verificationPack(basePack(keyHash, applyMode), { plan });

interface Stub {
  grade: Grade;
  identity: string;
}
interface Opts {
  /** The plan the run was verified under; its hash goes into the evidence. */
  runPlan?: VerificationPlan;
  evidence?: 'plan' | 'no-plan' | 'none';
  record?: Record<string, unknown>;
  runKey?: string;
  /** The corrected key's pack and grading key. */
  k2?: { pack: Pack; key: GradingKey };
  applyMode?: 'none' | 'isolated-once';
  stub?: Stub;
}

async function world(o: Opts = {}) {
  const root = await tmp('plan-drift');
  const artifacts = await ArtifactStore.open(root);
  const runId = randomUUID();
  const runPlan = o.runPlan ?? FIXED_PLAN;
  const applyMode = o.applyMode ?? 'none';
  const verifier = recordBytes(o.record);
  const evidenceKind = o.evidence ?? 'plan';
  const evidence = buildVerifierEvidence({
    verdict: 'ok',
    record: verifier,
    ...(evidenceKind === 'plan' ? { planSha256: planHash(runPlan) } : {}),
  });
  const member = (name: string, bytes: Buffer, mediaType: string) => ({
    name,
    bytes,
    mediaType,
    complete: true,
  });
  const artifactRef = await publishRunBundle(artifacts, {
    runId,
    members: [
      member(RUN_MEMBER.answer, ANSWER, 'text/plain'),
      member(RUN_MEMBER.verifier, verifier, 'application/json'),
      ...(evidenceKind === 'none'
        ? []
        : [member(RUN_MEMBER.verifierEvidence, evidence, 'application/json')]),
      ...(applyMode === 'isolated-once'
        ? [member(RUN_MEMBER.mutationManifest, Buffer.from('{}'), 'application/json')]
        : []),
    ],
  });
  const runKey = o.runKey ?? hex();
  const k1 = { pack: withPlan(runKey, runPlan, applyMode), key: keyWith(runKey) };
  const k2 = o.k2 ?? { pack: withPlan(hex(), FIXED_PLAN, applyMode), key: keyWith(hex()) };
  const rows = new Map<string, Record<string, unknown>>();
  const packs = new Map<string, Pack>();
  const keys = new Map<string, GradingKey>();
  for (const k of [k1, k2]) {
    const ref = `artifact:pack:sha256:${hex()}`;
    const keyHash = k.pack.manifest.keyHash;
    rows.set(keyHash, {
      packId: k.pack.manifest.packId,
      inputHash: k.pack.manifest.inputHash,
      keyHash,
      manifest: k.pack.manifest,
      artifactRef: ref,
    });
    packs.set(artifacts.packLocation(ref).rel, k.pack);
    keys.set(keyHash, k.key);
  }
  const calls = { grade: 0, append: 0, restore: 0 };
  const appended: Record<string, unknown>[] = [];
  const grades = new Map<string, { breakdown: unknown; artifactRef: string }>();
  const gradeKey = (...parts: string[]) => parts.join('|');
  const deps: ReplayDeps = {
    store: {
      getRun: async () =>
        ({
          id: runId,
          packId: k1.pack.manifest.packId,
          inputHash: k1.pack.manifest.inputHash,
          keyHash: runKey,
          snapshot: { unitId: UNIT },
          outcome: 'succeeded',
          result: { artifactRef, preApplyHash: null, postApplyHash: null },
        }) as never,
      getPack: async (_packId: string, _inputHash: string, keyHash: string) =>
        (rows.get(keyHash) ?? null) as never,
      getGrade: async (id: string, version: string, keyHash: string, identity: string) =>
        (grades.get(gradeKey(id, version, keyHash, identity)) ?? null) as never,
      listGrades: async () => ({
        items: appended.map((g) => ({
          ...g,
          supersededGraderVersion:
            (g.supersedes as { graderVersion: string } | null)?.graderVersion ?? null,
          supersededKeyHash: (g.supersedes as { keyHash: string } | null)?.keyHash ?? null,
          supersededReplayIdentity:
            (g.supersedes as { replayIdentity: string } | null)?.replayIdentity ?? null,
        })) as never[],
        nextCursor: null,
      }),
      appendGrade: async (input: never) => {
        calls.append++;
        const i = input as unknown as Record<string, string> & { grade: unknown };
        appended.push(i);
        grades.set(gradeKey(i.runId!, i.graderVersion!, i.keyHash!, i.replayIdentity!), {
          breakdown: i.grade,
          artifactRef: i.artifactRef!,
        });
      },
    },
    artifacts,
    loadPack: async (location) => packs.get(location.rel)!,
    restoreBase: async () => {
      calls.restore++;
      throw new Error('restore sentinel');
    },
    parseAnswer: () => GRADE_OUTPUT,
    grade: (input: ReplayGradeInput) => {
      calls.grade++;
      if (o.stub) return o.stub;
      const graded = gradeImplementation(
        keys.get(input.pack.manifest.keyHash)!,
        input.unitId,
        input.output,
        input.recorded ?? undefined,
      );
      return { grade: toGradeDto(graded), identity: graded.identity };
    },
    scratchParent: root,
    builds: BUILDS,
  };
  const k2Hash = k2.pack.manifest.keyHash;
  return {
    deps,
    artifacts,
    calls,
    appended,
    runId,
    runKey,
    k2Hash,
    k2,
    verifier,
    evidence,
    hashes: { run: planHash(runPlan) },
    replay: (extra: Record<string, unknown> = {}, keyHash: string | null = k2Hash) =>
      replayRun(deps, {
        runId,
        graderVersion: GRADER_VERSION,
        ...(keyHash === null ? {} : { keyHash }),
        ...extra,
      } as never),
    direct: (key: GradingKey = k2.key) =>
      gradeImplementation(key, UNIT, GRADE_OUTPUT, o.record ?? cleanRecorded()),
  };
}
type World = Awaited<ReturnType<typeof world>>;

const failing = {
  tests: [ID_A, ID_B]
    .map((id) => ({ id, status: 'passed' }))
    .concat([{ id: ID_H, status: 'failed' }]),
};
/** A record whose hidden test failed: the criterion on ID_H is unmatched under K1, matched under a key that asks ID_A. */
const hiddenFailed = cleanRecorded(failing);

const drifted = async (o: Opts = {}) => {
  const k2Hash = hex();
  const k2 = {
    pack: withPlan(k2Hash, OTHER_PLAN),
    key: keyWith(k2Hash, { criteria: structuralOf([ID_A]) }),
  };
  return { p2: OTHER_PLAN, w: await world({ record: hiddenFailed, k2, ...o }) };
};
const refusal = (w: World, extra?: Record<string, unknown>) =>
  w.replay(extra).then(
    () => 'no refusal',
    (e: { code?: string }) => e.code ?? String(e),
  );
const untouched = (w: World) => expect(w.calls).toEqual({ grade: 0, append: 0, restore: 0 });

describe('replay with a corrected key that carries another verification plan', () => {
  it('C1 refuses by default and touches no port', async () => {
    const { w } = await drifted();
    expect(await refusal(w)).toBe('verifier_plan_drift');
    untouched(w);
  });

  it('C2 refuses on an explicit refuse', async () => {
    const { w } = await drifted();
    expect(await refusal(w, { planDrift: 'refuse' })).toBe('verifier_plan_drift');
    untouched(w);
  });

  it('C3 refuses on a mode it does not know', async () => {
    const { w } = await drifted();
    expect(await refusal(w, { planDrift: 'REGRADE' })).toBe('verifier_plan_drift');
    expect(await refusal(w, { planDrift: 'weird' })).toBe('verifier_plan_drift');
    untouched(w);
  });

  it('C4 regrade grades the stored record under the corrected key and flags it', async () => {
    const { p2, w } = await drifted();
    const res = await w.replay({ planDrift: 'regrade' });
    const flag = {
      mode: 'regrade',
      runPlanSha256: planHash(FIXED_PLAN),
      keyPlanSha256: planHash(p2),
    };
    expect(res.status).toBe('appended');
    expect(res.planDrift).toEqual(flag);
    expect(res.grade.coverage?.planDrift).toEqual(flag);
    const plain = toGradeDto(w.direct());
    const { planDrift: _flag, ...rest } = res.grade.coverage as Record<string, unknown>;
    expect(rest).toEqual(plain.coverage ?? {});
    expect({ ...res.grade, coverage: plain.coverage }).toEqual(plain);
    const underK1 = toGradeDto(w.direct(keyWith(w.runKey)));
    expect(plain.score).not.toBe(underK1.score);
    expect(res.grade.score).toBe(plain.score);
  });

  it.each([
    ['no verification section', { section: 'drop' as const }],
    ['an invalid verification section', { section: { replace: { plan: 'x' } } }],
    ['a hidden test that is not the plan', { flipHiddenByte: true }],
    ['a plan image that is not the runtime image', { runtimeImage: `sha256:${'9'.repeat(64)}` }],
  ])('C5 a corrected key with %s', async (_name, patch) => {
    const k2Hash = hex();
    const k2 = {
      pack: verificationPack(basePack(k2Hash), { plan: FIXED_PLAN, ...patch }),
      key: keyWith(k2Hash),
    };
    const refused = await world({ k2 });
    expect(await refusal(refused)).toBe('verifier_plan_drift');
    untouched(refused);
    const w = await world({ k2 });
    const res = await w.replay({ planDrift: 'regrade' });
    expect(res.planDrift).toEqual({
      mode: 'regrade',
      runPlanSha256: planHash(FIXED_PLAN),
      keyPlanSha256: null,
    });
  });

  it('C5 a corrected key whose pack has no key objects at all', async () => {
    const k2Hash = hex();
    const k2 = { pack: basePack(k2Hash), key: keyWith(k2Hash) };
    expect(await refusal(await world({ k2 }))).toBe('verifier_plan_drift');
    const res = await (await world({ k2 })).replay({ planDrift: 'regrade' });
    expect(res.planDrift?.keyPlanSha256).toBeNull();
  });

  const fields = (w: World, gradeIdentity: string, extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    gradeIdentity,
    answerSha256: sha256(ANSWER),
    mutationManifestSha256: null,
    preApplyHash: null,
    postApplyHash: null,
    applyBuild: null,
    parserBuild: BUILDS.parser,
    graderBuild: BUILDS.grader,
    verifierSha256: sha256(w.verifier),
    verifierEvidenceSha256: sha256(w.evidence),
    graderVersion: GRADER_VERSION,
    keyHash: w.k2Hash,
    ...extra,
  });

  it('C6 the drifted identity is the explicit document with the flag, not the one without', async () => {
    const { p2, w } = await drifted();
    const res = await w.replay({ planDrift: 'regrade' });
    const flag = {
      mode: 'regrade',
      runPlanSha256: planHash(FIXED_PLAN),
      keyPlanSha256: planHash(p2),
    };
    const id = w.direct().identity;
    expect(res.gradeIdentity).toBe(sha256(canonicalJson(fields(w, id, { planDrift: flag }))));
    expect(res.gradeIdentity).not.toBe(sha256(canonicalJson(fields(w, id))));
  });

  it('C7 without drift the identity, the grade and the stored replay carry no flag', async () => {
    const keyHash = hex();
    const w = await world({ k2: { pack: withPlan(keyHash, FIXED_PLAN), key: keyWith(keyHash) } });
    const res = await w.replay();
    expect(res.status).toBe('appended');
    expect('planDrift' in res).toBe(false);
    expect(res.grade.coverage?.planDrift).toBeUndefined();
    expect(res.gradeIdentity).toBe(sha256(canonicalJson(fields(w, w.direct().identity))));
    const stored = JSON.parse(
      (await (await w.artifacts.getBundle(res.artifactRef!)).member('replay'))!.toString('utf8'),
    );
    expect('planDrift' in stored).toBe(false);
  });

  it('C7 regrade without drift is the same result as the default mode', async () => {
    const mk = () =>
      world({
        runKey: 'a'.repeat(64),
        k2: { pack: withPlan('b'.repeat(64), FIXED_PLAN), key: keyWith('b'.repeat(64)) },
      });
    const plain = await (await mk()).replay();
    const regrade = await (await mk()).replay({ planDrift: 'regrade' });
    expect(regrade.gradeIdentity).toBe(plain.gradeIdentity);
    expect(canonicalJson(regrade.grade)).toBe(canonicalJson(plain.grade));
    expect('planDrift' in regrade).toBe(false);
  });

  const STUB: Stub = {
    identity: 'identity-fixed',
    grade: {
      schemaVersion: 1,
      graderVersion: 'gv-fixed',
      status: 'not_run',
      score: null,
      checks: [],
      trapRecall: null,
      precision: { value: null, provisional: false },
      unmatchedClaims: [],
      coverage: { gradingStatus: 'needs_judge' },
      touchedTests: [],
    } as Grade,
  };
  const PINNED: Record<string, string> = {
    none: '36383c5bfa101c182f6c1d40c66278265f9e67d40916c65c1d69421d4bf2e55b',
    'no-plan': '2fd6e29c407ea532eed69e5602d9fbada75673fdd24ffca6a49139806507dbbc',
    plan: '5028eacc187a7b7fcecab4f2654f9435eb27753a475db07302b33e1a202c6534',
  };
  it.each(['none', 'no-plan', 'plan'] as const)(
    'C7 pin: the identity of a replay with %s evidence is the one the base wrote',
    async (evidence) => {
      const same = 'a'.repeat(64);
      const w = await world({
        evidence,
        runKey: same,
        k2: { pack: withPlan(same, FIXED_PLAN), key: keyWith(same) },
        stub: STUB,
      });
      w.deps.builds = { apply: null, parser: 'parser-1', grader: 'grader-fixed' };
      const res = await w.replay({ graderVersion: 'gv-fixed' }, null);
      expect(res.gradeIdentity).toBe(PINNED[evidence]);
      expect(res.status).toBe('appended');
    },
  );

  it.each(['no-plan', 'none'] as const)(
    'C8 %s evidence: another plan or none replays as before under both modes',
    async (evidence) => {
      for (const k2Plan of [OTHER_PLAN, null]) {
        for (const mode of [undefined, 'refuse', 'regrade']) {
          const keyHash = hex();
          const k2 = {
            pack: k2Plan === null ? basePack(keyHash) : withPlan(keyHash, k2Plan),
            key: keyWith(keyHash),
          };
          const w = await world({ evidence, k2 });
          const res = await w.replay(mode === undefined ? {} : { planDrift: mode });
          expect(res.status).toBe('appended');
          expect('planDrift' in res).toBe(false);
          expect(res.grade.coverage?.planDrift).toBeUndefined();
        }
      }
    },
  );

  it('C9 an isolated-once unit refuses on drift before any tree is restored', async () => {
    const keyHash = hex();
    const k2 = { pack: withPlan(keyHash, OTHER_PLAN, 'isolated-once'), key: keyWith(keyHash) };
    const w = await world({ applyMode: 'isolated-once', k2 });
    expect(await refusal(w)).toBe('verifier_plan_drift');
    untouched(w);
  });

  it('C10 the regrade path restores nothing for an apply-none unit and the import closure does not reach docker-port', async () => {
    const { w } = await drifted();
    await w.replay({ planDrift: 'regrade' });
    expect(w.calls.restore).toBe(0);
    expect(w.calls.append).toBe(1);

    const dir = path.resolve(import.meta.dirname, '../src/benchmark');
    const seen = new Set<string>();
    const queue = [path.join(dir, 'replay.ts')];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const text = (await readFile(file, 'utf8')).replace(/import\s+type\s[^;]*;/g, '');
      for (const m of text.matchAll(/['"](\.{1,2}\/[^'"\n]+)\.js['"]/g))
        queue.push(path.resolve(path.dirname(file), `${m[1]}.ts`));
    }
    expect(seen.size).toBeGreaterThan(5);
    // The scan reaches what this change added, so an empty result is not a scan that stopped early.
    expect([...seen].map((f) => path.basename(f))).toContain('verification-source.ts');
    expect([...seen].filter((f) => path.basename(f) === 'docker-port.ts')).toEqual([]);
  });

  it('C11 the stored grade is read by the unchanged contract and keeps its top-level keys', async () => {
    const { w } = await drifted();
    const res = await w.replay({ planDrift: 'regrade' });
    const stored = JSON.parse(
      (await (await w.artifacts.getBundle(res.artifactRef!)).member('grade'))!.toString('utf8'),
    );
    expect(stored.coverage.planDrift).toBeDefined();
    expect(gradeSchema.safeParse(stored).success).toBe(true);
    expect(gradeInputSchema.safeParse(w.appended[0]).success).toBe(true);
    expect(Object.keys(stored).sort()).toEqual(Object.keys(toGradeDto(w.direct())).sort());
    expect(Object.keys(w.appended[0]!.grade as object).sort()).toEqual(Object.keys(stored).sort());
  });

  it('C11b the stored replay member records the same flag as the grade', async () => {
    const { w } = await drifted();
    const res = await w.replay({ planDrift: 'regrade' });
    const doc = JSON.parse(
      (await (await w.artifacts.getBundle(res.artifactRef!)).member('replay'))!.toString('utf8'),
    );
    expect(res.planDrift).toBeDefined();
    expect(doc.planDrift).toEqual(res.planDrift);
  });

  it('C12 replaying twice settles on the first grade and still carries the flag', async () => {
    const { w } = await drifted();
    const first = await w.replay({ planDrift: 'regrade' });
    const second = await w.replay({ planDrift: 'regrade' });
    expect(first.status).toBe('appended');
    expect(second.status).toBe('unchanged');
    expect(second.gradeIdentity).toBe(first.gradeIdentity);
    expect(second.planDrift).toEqual(first.planDrift);
    expect(second.planDrift).toBeDefined();
    expect(second.grade.coverage?.planDrift).toEqual(first.planDrift);
    expect(w.calls.append).toBe(1);
  });
});

describe('C13 what the real grader gives a stored record under a corrected key', () => {
  const ABSENT = 'hidden/ZedTest.php::testZ';
  const under = async (unit: Record<string, unknown>) => {
    const keyHash = hex();
    const k2 = { pack: withPlan(keyHash, OTHER_PLAN), key: keyWith(keyHash, unit) };
    const res = await (await world({ k2 })).replay({ planDrift: 'regrade' });
    return {
      status: res.grade.status,
      score: res.grade.score,
      notPassed: res.grade.checks.filter((c) => !c.passed).map((c) => c.id),
    };
  };
  it('a required test the stored outcomes lack', async () => {
    expect(await under({ requiredTests: [ID_A, ID_B, ID_H, ABSENT] })).toEqual({
      status: 'invalid_output',
      score: 0,
      notPassed: ['c-tests', 'c-files', 'c-contain', 'original-and-hidden-harness'],
    });
  });
  it('that test only as a primary test', async () => {
    expect(await under({ primaryTests: [ABSENT] })).toEqual({
      status: 'graded',
      score: 100,
      notPassed: ['primary-fix'],
    });
  });
  it('that test as a primary test, with a criterion that needs the primary fix', async () => {
    const gated = structuralOf([ID_H]).map((c) =>
      c.id === 'c-tests' ? { ...c, requiresPrimaryFix: true } : c,
    );
    expect(await under({ primaryTests: [ABSENT], criteria: gated })).toEqual({
      status: 'graded',
      score: 60,
      notPassed: ['c-tests', 'primary-fix'],
    });
  });
  it('that test only in a criterion structural tests', async () => {
    expect(await under({ criteria: structuralOf([ABSENT]) })).toEqual({
      status: 'graded',
      score: 60,
      notPassed: ['c-tests'],
    });
  });
});
