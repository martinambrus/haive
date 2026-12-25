import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pack } from '@haive/module-benchmarks/contracts';
import {
  GRADER_VERSION,
  gradeImplementation,
  toGradeDto,
  type RecordedResult,
} from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { replayRun, type ReplayDeps } from '../src/benchmark/replay.js';
import { publishRunBundle, RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import {
  buildVerifierEvidence,
  parseVerifierEvidence,
} from '../src/benchmark/verifier-evidence.js';
import {
  buildVerifierMembers,
  VERIFIER_BUILD,
  type VerifierMembers,
  type VerifierResult,
} from '../src/benchmark/verifier-member.js';
import { validateVerificationPlan, type VerificationPlan } from '../src/benchmark/verify-plan.js';
import {
  buildInvocations,
  verifyDockerArgs,
  type VerifiedRecorded,
} from '../src/benchmark/verify-run.js';
import { fixture } from './support/benchmark-fixture.js';
import { verificationPack } from './support/benchmark-verification-pack.js';
import {
  BASE_CANDIDATE,
  GRADE_OUTPUT,
  GRADING_KEY,
  ID_A,
  ID_B,
  ID_H,
  addReference,
  cleanupAll,
  go,
  goRef,
  hex,
  setup,
  tmp,
  useTemplates,
} from './support/benchmark-verify-kit.js';

useTemplates();
afterEach(cleanupAll);

const PLAN = 'b'.repeat(64);
type Base = Omit<RecordedResult, 'changedFiles'>;
const NO_FORBIDDEN = {
  marker: false,
  workaround: false,
  legacyEdit: false,
  memoryStore: false,
  legacyCommand: false,
};
const verified = (recorded: Base) => recorded as VerifiedRecorded;
const clean = (over: Partial<Base> = {}): VerifiedRecorded =>
  verified({
    originalTestsRestored: true,
    hiddenTestsInstalled: true,
    protectedHarnessRestored: true,
    tests: [ID_A, ID_B, ID_H].map((id) => ({ id, status: 'passed' as const })),
    lint: [{ id: 'src/App.php', status: 'passed' as const }],
    commands: [],
    actualFiles: ['src/App.php'],
    reportedFiles: ['src/App.php'],
    touchedTests: [],
    containmentVerified: true,
    forbidden: NO_FORBIDDEN,
    ...over,
  });
const APP = {
  path: 'src/App.php',
  bytes: Buffer.from(BASE_CANDIDATE['src/App.php']!),
  base: Buffer.from('<?php\n// old\n'),
};
const passed = { status: 'passed', reason: null } as const;
const build = (result: VerifierResult, extra: { planSha256?: string; limits?: object } = {}) =>
  buildVerifierMembers({ result, files: [APP], ...extra });
const evidenceOf = (members: VerifierMembers) => parseVerifierEvidence(members.verifierEvidence)!;
const recordOf = (members: VerifierMembers) =>
  JSON.parse(members.verifier!.toString('utf8')) as RecordedResult;
const gradeOf = (recorded: unknown) =>
  gradeImplementation(GRADING_KEY, 'impl-a', GRADE_OUTPUT, recorded);

describe('buildVerifierMembers', () => {
  it('writes the canonical record and evidence bound to exactly those bytes', () => {
    const members = build({ status: 'ok', recorded: clean() });
    expect(members.verifier!.toString('utf8')).toBe(canonicalJson(recordOf(members)));
    expect(recordOf(members).changedFiles).toEqual([
      {
        path: 'src/App.php',
        text: '--- a/src/App.php\n+++ b/src/App.php\n@@ -1,2 +1,2 @@\n <?php\n-// old\n+// app\n',
      },
    ]);
    expect(evidenceOf(members)).toEqual({
      schemaVersion: 1,
      recordSha256: sha256(members.verifier!),
      verdict: 'ok',
      reason: null,
      canary: { status: 'absent', reason: null },
      candidateFaults: 0,
    });
    expect(gradeOf(recordOf(members)).status).toBe('graded');
  });

  it('carries the plan hash when given and writes no key for it otherwise', () => {
    const result: VerifierResult = { status: 'ok', recorded: clean() };
    expect(evidenceOf(build(result, { planSha256: PLAN })).planSha256).toBe(PLAN);
    const without = build(result).verifierEvidence.toString('utf8');
    expect(Object.keys(JSON.parse(without))).not.toContain('planSha256');
  });

  it('evidence without a plan hash parses and is byte-identical to what was written before it existed', () => {
    const record = Buffer.from('{}');
    const written = buildVerifierEvidence({ verdict: 'ok', record }).toString('utf8');
    expect(written).toBe(
      `{"canary":{"reason":null,"status":"absent"},"candidateFaults":0,"reason":null,"recordSha256":"${sha256(record)}","schemaVersion":1,"verdict":"ok"}`,
    );
    expect(parseVerifierEvidence(Buffer.from(written))).not.toBeNull();
    const withPlan = buildVerifierEvidence({ verdict: 'ok', record, planSha256: PLAN });
    expect(parseVerifierEvidence(withPlan)?.planSha256).toBe(PLAN);
    expect(() => buildVerifierEvidence({ verdict: 'ok', record, planSha256: 'nope' })).toThrow();
    const doc = JSON.parse(written);
    expect(
      parseVerifierEvidence(Buffer.from(JSON.stringify({ ...doc, planSha256: 'nope' }))),
    ).toBeNull();
  });

  it('a candidate fault that made verification impossible writes the tombstone, verdict invalid', () => {
    const members = build({ status: 'invalid', reason: 'unsafe_tree' });
    expect(recordOf(members)).toEqual({
      originalTestsRestored: false,
      hiddenTestsInstalled: false,
      protectedHarnessRestored: false,
      tests: [],
      lint: [],
      commands: [],
      actualFiles: [],
      reportedFiles: [],
      touchedTests: [],
      containmentVerified: false,
      forbidden: NO_FORBIDDEN,
      changedFiles: [],
    });
    expect(evidenceOf(members)).toMatchObject({
      verdict: 'invalid',
      reason: 'unsafe_tree',
      recordSha256: sha256(members.verifier!),
      candidateFaults: 0,
    });
    expect(gradeOf(recordOf(members)).status).toBe('invalid_output');
  });

  it('a harness fault writes no verifier member, only evidence with verdict unavailable', () => {
    const members = build({ status: 'unavailable', reason: 'cleanup_unverified' });
    expect(members.verifier).toBeNull();
    expect(evidenceOf(members)).toMatchObject({
      verdict: 'unavailable',
      reason: 'cleanup_unverified',
      recordSha256: null,
      candidateFaults: 0,
    });
  });

  it('derives the evidence from the record actually written, not from the raw result', () => {
    const faulted = { candidateFaults: 2, evidence: { canary: passed } } as const;
    // A changed file outside actualFiles is the verifier's fault: unavailable, no member, no faults counted.
    const stray = buildVerifierMembers({
      result: { status: 'ok', recorded: clean(), ...faulted },
      files: [{ path: 'src/Other.php', bytes: Buffer.from('x') }],
    });
    expect(stray.verifier).toBeNull();
    expect(evidenceOf(stray)).toMatchObject({
      verdict: 'unavailable',
      reason: 'file_not_actual',
      candidateFaults: 0,
      canary: passed,
    });
    // A record the candidate's own file lists overflowed becomes the tombstone, again with no faults counted.
    const many = Array.from({ length: 30 }, (_, i) => `src/file${i}.php`);
    const base = clean({ actualFiles: many, reportedFiles: many });
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const ownOnly = size({ ...base, actualFiles: [], reportedFiles: [], touchedTests: [] });
    const limit = Math.floor((ownOnly + size(base)) / 2);
    expect(ownOnly).toBeLessThan(limit);
    expect(limit).toBeLessThan(size(base));
    const over = buildVerifierMembers({
      result: { status: 'ok', recorded: base, ...faulted },
      files: [],
      limits: { maxMetadataBytes: limit },
    });
    expect(evidenceOf(over)).toMatchObject({
      verdict: 'invalid',
      reason: 'metadata_too_large',
      candidateFaults: 0,
    });
    expect(recordOf(over).originalTestsRestored).toBe(false);
  });

  it.each([
    ['a passing canary', 'ok', { canary: passed }],
    [
      'a failed canary',
      'unavailable',
      { canary: { status: 'failed', reason: 'tests_not_passed' } },
    ],
    [
      'an unavailable canary',
      'unavailable',
      { canary: { status: 'unavailable', reason: 'no_result' } },
    ],
    ['no canary', 'unavailable', {}],
  ] as const)('candidate faults with %s: verdict %s', (_name, verdict, evidence) => {
    const members = build({ status: 'ok', recorded: clean(), candidateFaults: 2, evidence });
    expect(evidenceOf(members).verdict).toBe(verdict);
    if (verdict === 'ok') {
      expect(evidenceOf(members).candidateFaults).toBe(2);
      expect(members.verifier).not.toBeNull();
    } else {
      expect(evidenceOf(members)).toMatchObject({
        reason: 'canary_not_passed',
        candidateFaults: 0,
      });
      expect(members.verifier).toBeNull();
    }
  });

  it('writes the canary reading the verifier took, and the same bytes for the same input', () => {
    const result: VerifierResult = {
      status: 'unavailable',
      reason: 'aborted',
      evidence: { canary: { status: 'unavailable', reason: 'no_result' } },
    };
    const a = build(result, { planSha256: PLAN });
    expect(evidenceOf(a).canary).toEqual({ status: 'unavailable', reason: 'no_result' });
    expect(build(result, { planSha256: PLAN }).verifierEvidence.equals(a.verifierEvidence)).toBe(
      true,
    );
  });
});

/** A compact replay: one run whose bundle holds the answer and the given verifier members, graded by the real
 * implementation grader through the real `replayRun`. */
async function replay(members: VerifierMembers, plan?: VerificationPlan) {
  const root = await tmp('vm-replay');
  const artifacts = await ArtifactStore.open(root);
  const runId = randomUUID();
  const member = (name: string, bytes: Buffer, mediaType: string) => ({
    name,
    bytes,
    mediaType,
    complete: true,
  });
  const artifactRef = await publishRunBundle(artifacts, {
    runId,
    members: [
      member(RUN_MEMBER.answer, Buffer.from('the answer\n'), 'text/plain'),
      ...(members.verifier
        ? [member(RUN_MEMBER.verifier, members.verifier, 'application/json')]
        : []),
      member(RUN_MEMBER.verifierEvidence, members.verifierEvidence, 'application/json'),
    ],
  });
  const keyHash = hex(32);
  const base = fixture().manifest;
  const manifest = {
    ...base,
    inputHash: 'c'.repeat(64),
    keyHash,
    inputs: { ...base.inputs, fixtures: [{ ...base.inputs.fixtures[0]!, unitId: 'impl-a' }] },
  };
  const pack = (plan === undefined
    ? { manifest, objects: new Map() }
    : verificationPack({ manifest, objects: new Map() } as unknown as Pack, {
        plan,
      })) as unknown as Pack;
  const deps: ReplayDeps = {
    store: {
      getRun: async () =>
        ({
          id: runId,
          packId: manifest.packId,
          inputHash: manifest.inputHash,
          keyHash,
          snapshot: { unitId: 'impl-a' },
          outcome: 'succeeded',
          result: { artifactRef, preApplyHash: null, postApplyHash: null },
        }) as never,
      getPack: async () =>
        ({
          packId: manifest.packId,
          inputHash: manifest.inputHash,
          keyHash,
          manifest: pack.manifest,
          artifactRef: `artifact:pack:sha256:${hex(32)}`,
        }) as never,
      getGrade: async () => null,
      listGrades: async () => ({ items: [], nextCursor: null }),
      appendGrade: async () => undefined,
    },
    artifacts,
    loadPack: async () => pack,
    restoreBase: async () => {
      throw new Error('a unit with applyMode none never restores a tree');
    },
    parseAnswer: () => GRADE_OUTPUT,
    grade: (input) => {
      const graded = gradeImplementation(
        GRADING_KEY,
        'impl-a',
        input.output,
        input.recorded ?? undefined,
      );
      return { grade: toGradeDto(graded), identity: graded.identity };
    },
    scratchParent: root,
    builds: { apply: null, parser: 'parser-1', grader: GRADER_VERSION },
  };
  return replayRun(deps, { runId, graderVersion: GRADER_VERSION });
}
const directGrade = (members: VerifierMembers) =>
  canonicalJson(
    toGradeDto(
      gradeImplementation(
        GRADING_KEY,
        'impl-a',
        GRADE_OUTPUT,
        members.verifier === null ? null : recordOf(members),
      ),
    ),
  );

describe('the writer on what the real verifier returns, read by replay', () => {
  const files = [APP];
  const write = (fx: Awaited<ReturnType<typeof setup>>, result: Parameters<typeof build>[0]) =>
    buildVerifierMembers({ result, files, planSha256: fx.mat.planSha256 });

  it('ok: a complete run is graded', async () => {
    const fx = await setup();
    const result = await go(fx);
    expect(result.status).toBe('ok');
    const members = write(fx, result);
    const res = await replay(members, fx.plan);
    expect(res.status).toBe('appended');
    expect(res.grade.status).toBe('graded');
    expect(canonicalJson(res.grade)).toBe(directGrade(members));
    expect(evidenceOf(members)).toMatchObject({ verdict: 'ok', planSha256: fx.mat.planSha256 });
  });

  it('candidate fault with a passing canary: the failed outcome is graded', async () => {
    const fx = await setup();
    await addReference(fx);
    fx.fake.script = [{}, { exit: 255, report: null }];
    const result = await goRef(fx);
    expect(result).toMatchObject({ status: 'ok', candidateFaults: 1 });
    const members = write(fx, result);
    expect(recordOf(members).tests).toContainEqual({ id: ID_H, status: 'failed' });
    expect(evidenceOf(members)).toMatchObject({
      verdict: 'ok',
      candidateFaults: 1,
      canary: { status: 'passed', reason: null },
    });
    const res = await replay(members, fx.plan);
    expect(res.grade.status).toBe('graded');
    expect(canonicalJson(res.grade)).toBe(directGrade(members));
    const ok = await replay(write(fx, await go(await setup())), fx.plan);
    expect(res.grade.score!).toBeLessThan(ok.grade.score!);
  });

  it('candidate fault without a canary: never failed, graded unavailable', async () => {
    const fx = await setup();
    fx.fake.script = [{}, { exit: 255, report: null }];
    const result = await go(fx);
    expect(result.status).toBe('ok');
    const members = write(fx, result);
    expect(recordOf(members).tests).toContainEqual({ id: ID_H, status: 'unavailable' });
    expect(evidenceOf(members)).toMatchObject({ candidateFaults: 0, canary: { status: 'absent' } });
    const res = await replay(members, fx.plan);
    expect(res.status).toBe('appended');
    expect(res.grade.status).toBe('unavailable');
  });

  it('a candidate fault claimed without a passing canary is written unavailable, never as a document replay refuses', async () => {
    const claim: VerifierResult = {
      status: 'ok',
      recorded: clean({
        tests: [
          { id: ID_A, status: 'passed' },
          { id: ID_B, status: 'passed' },
          { id: ID_H, status: 'failed' },
        ],
      }),
      candidateFaults: 1,
    };
    const written = build(claim);
    const res = await replay(written);
    expect(res.status).toBe('appended');
    expect(res.grade.status).toBe('unavailable');
    expect(written.verifier).toBeNull();

    // The same claim written by hand is what the guard keeps out: replay refuses the whole run for it,
    // and accepts the identical document once the evidence carries a passing canary.
    const record = build({ status: 'ok', recorded: claim.recorded }).verifier!;
    const evidence = (canary?: typeof passed) =>
      buildVerifierEvidence({ verdict: 'ok', candidateFaults: 1, record, canary });
    await expect(replay({ verifier: record, verifierEvidence: evidence() })).rejects.toMatchObject({
      code: 'artifact_corrupt',
    });
    const accepted = await replay({ verifier: record, verifierEvidence: evidence(passed) });
    expect(accepted.grade.status).toBe('graded');
  });

  it('harness fault: no verifier member, evidence says why, the unit is graded unavailable', async () => {
    const fx = await setup();
    await addReference(fx);
    fx.fake.script = [{ onStart: () => void (fx.fake.failListing = true) }];
    const result = await goRef(fx);
    expect(result).toMatchObject({ status: 'unavailable', reason: 'cleanup_unverified' });
    const members = write(fx, result);
    expect(members.verifier).toBeNull();
    expect(evidenceOf(members)).toMatchObject({
      verdict: 'unavailable',
      reason: 'cleanup_unverified',
      recordSha256: null,
      canary: { status: 'passed' },
    });
    const res = await replay(members, fx.plan);
    expect(res.status).toBe('appended');
    expect(res.grade.status).toBe('unavailable');
  });

  it('candidate fault that stops verification: the tombstone is graded invalid_output', async () => {
    const members = build({ status: 'invalid', reason: 'tree_limit' });
    const res = await replay(members);
    expect(res.grade.status).toBe('invalid_output');
    expect(canonicalJson(res.grade)).toBe(directGrade(members));
  });
});

describe('VERIFIER_BUILD', () => {
  const same = (c: string) => c.repeat(64);
  const image = `sha256:${same('1')}`;
  const plan = validateVerificationPlan({
    schemaVersion: 1,
    image,
    restore: { 'tests/FooTest.php': '<?php // foo', 'tests/bootstrap.php': '<?php' },
    protectedDirs: ['tests'],
    hidden: { 'hidden/BarTest.php': '<?php // bar' },
    vendor: { path: 'vendor', treeSha256: same('2') },
    runner: 'vendor/phpunit/phpunit/phpunit',
    lint: ['src/Foo.php'],
    suites: [
      { id: 'public', mount: 'candidate', target: 'tests/FooTest.php', expect: [ID_A] },
      { id: 'hiddenSuite', mount: 'grading', target: 'hidden', expect: [ID_H] },
    ],
    commands: [{ id: 'check', argv: ['vendor/bin/check.php', '--flag'] }],
    forbidden: {},
  });
  const labels = { 'haive.benchmark.owner': 'owner-1', 'haive.install': 'install-1' };
  /** What a verification container is told to do: every invocation's php argv and docker argv. */
  const argv = () =>
    buildInvocations(plan, ['src/Dropped.php'], new Set(['src/Dropped.php'])).map((invocation) => ({
      php: invocation.php,
      docker: verifyDockerArgs({
        name: 'pin-name',
        cidFile: '/scratch/cid',
        image,
        candidate: '/scratch/candidate',
        grading: '/scratch/grading',
        dropped: '/scratch/dropped',
        vendor: '/scratch/vendor',
        report: '/scratch/report/0',
        labels,
        invocation,
      }),
    }));
  const writerOutputs = () => {
    const files = [APP];
    const faults = { candidateFaults: 2, evidence: { canary: passed } } as const;
    const corpus: VerifierResult[] = [
      { status: 'ok', recorded: clean() },
      { status: 'ok', recorded: clean(), evidence: { canary: passed } },
      { status: 'ok', recorded: clean({ tests: [{ id: ID_H, status: 'failed' }] }), ...faults },
      { status: 'ok', recorded: clean({ tests: [{ id: ID_H, status: 'unavailable' }] }) },
      { status: 'ok', recorded: clean(), candidateFaults: 1 },
      { status: 'invalid', reason: 'lint_limit' },
      { status: 'unavailable', reason: 'tree_changed', evidence: { canary: passed } },
    ];
    return corpus.map((result) => {
      const m = buildVerifierMembers({ result, files, planSha256: PLAN });
      return [m.verifier?.toString('utf8') ?? null, m.verifierEvidence.toString('utf8')];
    });
  };

  it('names the members the writer produces and the argv a verification container runs', () => {
    // Bump VERIFIER_BUILD and both digests together on any change to either: the build name enters the
    // cohort identity, so a silent change would pool runs that were verified differently.
    expect(VERIFIER_BUILD).toBe('verifier-v3');
    expect(sha256(canonicalJson(writerOutputs()))).toBe(
      'ec9f40d9266714119a3f573d01009c02c870a0be02e158000de260c3f44aa2d8',
    );
    expect(sha256(canonicalJson(argv()))).toBe(
      'ce452e2486a0069ef9b5997a49a82f1d2ba209aca6e9a4e8a509ad2553acbbef',
    );
  });

  it('the digests react to a change in the output they cover', () => {
    const before = sha256(canonicalJson(argv()));
    expect(sha256(canonicalJson(argv()))).toBe(before);
    expect(
      sha256(canonicalJson(argv().map((a) => ({ ...a, docker: a.docker.slice(1) })))),
    ).not.toBe(before);
    const outputs = writerOutputs();
    expect(sha256(canonicalJson(outputs))).toBe(sha256(canonicalJson(writerOutputs())));
    expect(sha256(canonicalJson(outputs.slice(1)))).not.toBe(sha256(canonicalJson(outputs)));
  });
});

describe('the writer has exactly its production callers', () => {
  const WORKER_SRC = path.join(fileURLToPath(new URL('..', import.meta.url)), 'src');
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(full);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
  const importerPattern = (module: string) =>
    new RegExp(`['"](?:[^'"]*/)?${module}(?:\\.js|\\.ts)?['"]`);
  const importers = (module: string, symbol?: RegExp) =>
    sources(WORKER_SRC).filter((file) => {
      const text = readFileSync(file, 'utf8');
      return importerPattern(module).test(text) || (symbol?.test(text) ?? false);
    });

  it('the scan sees the tree and finds a real importer', () => {
    expect(sources(WORKER_SRC).length).toBeGreaterThan(300);
    expect(importers('verifier-evidence').map((f) => path.basename(f))).toContain('replay.ts');
  });
  it('only the finish composition and the verification source import verifier-member', () => {
    const writer = path.join(WORKER_SRC, 'benchmark/verifier-member.ts');
    const named = /\b(?:buildVerifierMembers|VERIFIER_BUILD)\b/;
    expect(
      importers('verifier-member', named)
        .filter((file) => file !== writer)
        .map((file) => path.basename(file))
        .sort(),
    ).toEqual(['contestant-composition.ts', 'verification-source.ts']);
  });
});
