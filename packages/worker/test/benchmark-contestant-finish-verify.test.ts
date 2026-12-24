import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pack } from '@haive/module-benchmarks/contracts';
import {
  GRADER_VERSION,
  gradeImplementation,
  toGradeDto,
  type GradingKey,
} from '@haive/module-benchmarks/graders';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import {
  createContestant,
  VERIFIER_UNWIRED_RECORD,
  type PreparedVerificationState,
} from '../src/benchmark/contestant-composition.js';
import {
  parseImplementationAnswer,
  reportedFilesOf,
} from '../src/benchmark/implementation-answer.js';
import { snapshotTree, type CandidateTree } from '../src/benchmark/mutation.js';
import type { FinishScope } from '../src/benchmark/observation-port.js';
import { canonicalizePlan, type VerificationPlan } from '../src/benchmark/verify-plan.js';
import { replayRun, type ReplayDeps } from '../src/benchmark/replay.js';
import {
  ownershipLabels,
  resolveIdentity,
  ResourceJournal,
} from '../src/benchmark/resource-owner.js';
import { publishRunBundle, RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import type { ObservationRequest } from '../src/benchmark/run.js';
import type { SettledOutcome } from '../src/benchmark/settlement.js';
import { parseVerifierEvidence } from '../src/benchmark/verifier-evidence.js';
import { fixture } from './support/benchmark-fixture.js';
import { verificationPack } from './support/benchmark-verification-pack.js';
import {
  GRADE_OUTPUT,
  FakeDocker,
  GRADING_KEY,
  cleanRecorded,
  cleanupAll,
  hex,
  materialize,
  php,
  prepare,
  tmp,
  templates,
  useTemplates,
  type Behavior,
} from './support/benchmark-verify-kit.js';

useTemplates();

const restoreModes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const undo of restoreModes.splice(0)) await undo();
  await cleanupAll();
});

const REF_APP = php('reference app');
const FIXED_APP = php('fixed app');
const ANSWER = JSON.stringify({ summary: 'fixed', filesTouched: ['src/App.php'] });
const UNIT = 'impl-a';

interface RigOptions {
  /** Files written over the base tree after `prepare`; null deletes. */
  edits?: Record<string, string>;
  reference?: boolean;
  answer?: string;
  /** Make the reference restore fail. */
  restoreFails?: boolean;
  /** Wire verification (default) or leave it unwired. */
  wired?: boolean;
  lintExtensions?: string[];
}

async function rig(opts: RigOptions = {}) {
  const p = await prepare();
  const repoPath = p.candidate;
  const base: CandidateTree = await snapshotTree(repoPath);
  for (const [rel, text] of Object.entries(opts.edits ?? { 'src/App.php': FIXED_APP })) {
    await mkdir(path.dirname(path.join(repoPath, rel)), { recursive: true });
    await writeFile(path.join(repoPath, rel), text);
  }
  const scopeDir = await tmp('scope');
  const fake = new FakeDocker();
  const journal = new ResourceJournal(
    resolveIdentity(
      { owner: 'finish-test', experiment: randomUUID(), observation: randomUUID() },
      'live_a',
    ),
  );
  // A foreign entry set of the observation scope that a verify-role cleanup must never touch.
  await journal.intend('network', `foreign-net-${hex(4)}`, 'gateway');
  const foreignBox = {
    id: hex(32),
    name: `foreign_${hex(6)}`,
    labels: ownershipLabels(journal.identity, 'gateway'),
  };
  await journal.intend('container', foreignBox.name, 'gateway');
  await journal.created(foreignBox.name, foreignBox.id);
  fake.table.set(foreignBox.name, foreignBox);

  // The canary lane is the run whose scratch root holds the reference tree: told apart by its App.php.
  const docker: typeof fake.port = async (args, options) => {
    if (args[0] === 'run' && fake.refRoot === undefined) {
      for (const arg of args) {
        const root = /src=(.*?\/verify\/[^/,]+)\//.exec(arg)?.[1];
        if (root === undefined) continue;
        try {
          if (readFileSync(path.join(root, 'candidate/src/App.php'), 'utf8') === REF_APP)
            fake.refRoot = root;
        } catch {
          /* not a candidate-bearing root */
        }
        break;
      }
    }
    return fake.port(args, options);
  };

  const restored: { parent: string; released: boolean }[] = [];
  const restoreBase: NonNullable<
    Parameters<typeof createContestant>[0]['verification']
  >['restoreBase'] = async (_pack, _unit, scratchParent) => {
    if (opts.restoreFails) throw new Error('restore unavailable');
    const dir = await mkdtemp(path.join(scratchParent, 'restore-'));
    await cp(templates.candidate, dir, { recursive: true });
    const entry = { parent: scratchParent, released: false };
    restored.push(entry);
    return {
      anchor: dir,
      directory: path.basename(dir),
      release: async () => {
        entry.released = true;
        await rm(dir, { recursive: true, force: true });
      },
    };
  };

  const signals: AbortSignal[] = [];
  const tracked: Promise<unknown>[] = [];
  let abandon!: () => void;
  const gaveUp = new Promise<void>((resolve) => (abandon = resolve));
  let mode: 'run' | 'refuse' = 'run';
  const scope: FinishScope = {
    docker,
    journal,
    scopeDir,
    bounded: async <T>(work: (signal: AbortSignal) => Promise<T>) => {
      if (mode === 'refuse') return { ok: false as const };
      const controller = new AbortController();
      signals.push(controller.signal);
      const run = work(controller.signal);
      tracked.push(run.catch(() => undefined));
      const settled = await Promise.race([
        run.then(
          (value) => ({ ok: true as const, value }),
          () => ({ ok: false as const }),
        ),
        gaveUp.then(() => ({ ok: false as const })),
      ]);
      if (!settled.ok) controller.abort();
      return settled;
    },
  };

  const planSha256 = sha256(Buffer.from(canonicalizePlan(p.plan)));
  const source = {
    plan: p.plan,
    planSha256,
    verifierHash: hex(32),
    image: p.plan.image,
    reference: opts.reference ? { overlay: { 'src/App.php': REF_APP } } : null,
  };
  const verification = {
    image: source.image,
    verifierHash: source.verifierHash,
    source,
    pack: {} as unknown as Pack,
    unitId: UNIT,
    lintExtensions: opts.lintExtensions ?? [],
  } as PreparedVerificationState;
  const contestant = createContestant({
    loadPack: async () => {
      throw new Error('finish never loads a pack');
    },
    contestant: async () => {
      throw new Error('unused');
    },
    ...(opts.wired === false ? {} : { verification: { vendorDir: p.vendor, docker, restoreBase } }),
  });
  const req = {
    run: { id: randomUUID(), snapshot: { unitId: UNIT } },
  } as unknown as ObservationRequest;
  const answer = opts.answer ?? ANSWER;
  const outcome = { rawOutput: answer } as unknown as SettledOutcome;
  const finish = (over: { scope?: FinishScope | null; verification?: boolean } = {}) =>
    contestant.finish(req, {
      outcome,
      repoPath,
      preRunTree: base,
      ...(over.verification === false ? {} : { verification }),
      ...(over.scope === null ? {} : { scope: over.scope ?? scope }),
    });
  return {
    p,
    repoPath,
    base,
    fake,
    journal,
    scope,
    scopeDir,
    verifyDir: path.join(scopeDir, 'verify'),
    signals,
    tracked,
    abandon: () => abandon(),
    refuse: () => (mode = 'refuse'),
    restored,
    planSha256,
    finish,
    foreignBefore: journal.entries().filter((e) => e.role === 'gateway'),
    foreignBox,
  };
}

type Rig = Awaited<ReturnType<typeof rig>>;
type Done = Awaited<ReturnType<Rig['finish']>>;

const evidenceOf = (done: Done) => parseVerifierEvidence(done.verifierEvidence!)!;
const recordOf = (done: Done) => JSON.parse(done.verifier!.toString('utf8'));
const entries = async (dir: string): Promise<string[]> => readdir(dir).catch(() => [] as string[]);

/** A compact replay of one run bundle holding the finish members, graded by the real implementation grader. */
async function replay(
  done: Done,
  plan?: VerificationPlan,
  key: GradingKey = GRADING_KEY,
  output: typeof GRADE_OUTPUT = GRADE_OUTPUT,
) {
  const root = await tmp('finish-replay');
  const artifacts = await ArtifactStore.open(root);
  const runId = randomUUID();
  const member = (name: string, bytes: Buffer, mediaType: string) => ({
    name,
    bytes,
    mediaType,
    complete: !done.incomplete?.includes(name as never),
  });
  const artifactRef = await publishRunBundle(artifacts, {
    runId,
    members: [
      member(RUN_MEMBER.answer, done.answer!, 'text/plain'),
      ...(done.verifier ? [member(RUN_MEMBER.verifier, done.verifier, 'application/json')] : []),
      ...(done.verifierEvidence
        ? [member(RUN_MEMBER.verifierEvidence, done.verifierEvidence, 'application/json')]
        : []),
    ],
  });
  const keyHash = hex(32);
  const baseManifest = fixture().manifest;
  const manifest = {
    ...baseManifest,
    inputHash: 'c'.repeat(64),
    keyHash,
    inputs: {
      ...baseManifest.inputs,
      fixtures: [{ ...baseManifest.inputs.fixtures[0]!, unitId: UNIT }],
    },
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
          snapshot: { unitId: UNIT },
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
    parseAnswer: () => output,
    grade: (input) => {
      const graded = gradeImplementation(key, UNIT, input.output, input.recorded ?? undefined);
      return { grade: toGradeDto(graded), identity: graded.identity };
    },
    scratchParent: root,
    builds: { apply: null, parser: 'parser-1', grader: GRADER_VERSION },
  };
  return replayRun(deps, { runId, graderVersion: GRADER_VERSION });
}

const keepsAnswerAndCandidate = (r: Rig, done: Done) => {
  expect(done.answer).toEqual(Buffer.from(ANSWER));
  expect(done.candidate!.base).toBe(r.base);
  expect([...done.candidate!.blobs.values()]).toEqual([Buffer.from(FIXED_APP)]);
  expect('incomplete' in done).toBe(false);
};

describe('verification inside finish', () => {
  it.each(['unreferenced', 'reference', 'candidate'] as const)(
    'T871-B1: a docker throw in %s preserves the answer and grades unavailable',
    async (lane) => {
      const r = await rig({ reference: lane !== 'unreferenced' });
      if (lane === 'reference') r.fake.canary = [{ throws: true }];
      else r.fake.script = [{ throws: true }];
      const done = await r.finish();
      keepsAnswerAndCandidate(r, done);
      expect(done.verifier ?? null).toBeNull();
      expect(evidenceOf(done)).toMatchObject({ verdict: 'unavailable', reason: 'docker_failed' });
      expect((await replay(done, r.p.plan)).grade.status).toBe('unavailable');
      expect(await entries(r.verifyDir)).toEqual([]);
    },
  );

  it('ok: members written, plan hash bound, answer and candidate intact, replay grades it', async () => {
    const r = await rig();
    const done = await r.finish();
    keepsAnswerAndCandidate(r, done);
    const mat = await materialize(r.p);
    expect(r.planSha256).toBe(mat.planSha256);
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'ok',
      planSha256: mat.planSha256,
      candidateFaults: 0,
    });
    expect(recordOf(done).changedFiles).toEqual([
      {
        path: 'src/App.php',
        text: '--- a/src/App.php\n+++ b/src/App.php\n@@ -1,2 +1,2 @@\n <?php\n-// app\n+// fixed app\n',
      },
    ]);
    expect(recordOf(done).actualFiles).toEqual(['src/App.php']);
    expect(recordOf(done).reportedFiles).toEqual(['src/App.php']);
    expect(done.verifier).not.toEqual(Buffer.from(VERIFIER_UNWIRED_RECORD));
    const res = await replay(done, r.p.plan);
    expect(res.status).toBe('appended');
    expect(res.grade.status).toBe('graded');
  });

  it('a changed file of an extra lint extension of the unit is linted and graded', async () => {
    const files = ['src/App.php', 'src/x.inc'];
    const r = await rig({
      edits: { 'src/App.php': FIXED_APP, 'src/x.inc': php('include') },
      answer: JSON.stringify({ summary: 'fixed', filesTouched: files }),
      lintExtensions: ['.inc'],
    });
    const done = await r.finish();
    expect(recordOf(done).lint).toContainEqual({ id: 'src/x.inc', status: 'passed' });
    const unit = { ...GRADING_KEY.units[UNIT]!, lintExtensions: ['.php', '.inc'] };
    const res = await replay(
      done,
      r.p.plan,
      { ...GRADING_KEY, units: { ...GRADING_KEY.units, [UNIT]: unit } },
      { ...GRADE_OUTPUT, filesTouched: files },
    );
    expect(res.grade.status).toBe('graded');
  });

  it('candidate fault after a passing canary: counted, canary passed, graded failed', async () => {
    const r = await rig({ reference: true });
    r.fake.script = [{}, { exit: 255, report: null }];
    const done = await r.finish();
    keepsAnswerAndCandidate(r, done);
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'ok',
      candidateFaults: 1,
      canary: { status: 'passed', reason: null },
    });
    expect(r.restored).toHaveLength(1);
    expect(r.restored[0]!.released).toBe(true);
    const res = await replay(done, r.p.plan);
    expect(res.grade.status).toBe('graded');
    const okRig = await rig({ reference: true });
    const ok = await replay(await okRig.finish(), okRig.p.plan);
    expect(res.grade.score!).toBeLessThan(ok.grade.score!);
  });

  it('the same fault without a reference grades unavailable', async () => {
    const r = await rig();
    r.fake.script = [{}, { exit: 255, report: null }];
    const done = await r.finish();
    expect(recordOf(done).tests).toContainEqual({
      id: 'hidden/BarTest.php::testH',
      status: 'unavailable',
    });
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'ok',
      candidateFaults: 0,
      canary: { status: 'absent' },
    });
    keepsAnswerAndCandidate(r, done);
    const res = await replay(done, r.p.plan);
    expect(res.status).toBe('appended');
    expect(res.grade.status).toBe('unavailable');
  });

  it('harness fault (docker listing fails): no verifier member, unavailable, answer and candidate kept, scratch kept', async () => {
    const r = await rig();
    r.fake.script = [{ onStart: () => void (r.fake.failListing = true) }];
    const done = await r.finish();
    expect(done.verifier ?? null).toBeNull();
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'unavailable',
      reason: 'cleanup_unverified',
    });
    keepsAnswerAndCandidate(r, done);
    expect((await entries(r.verifyDir)).length).toBeGreaterThan(0);
  });

  it('scratch: removed after an ok run', async () => {
    const r = await rig({ reference: true });
    const done = await r.finish();
    expect(evidenceOf(done).verdict).toBe('ok');
    expect(await entries(r.verifyDir)).toEqual([]);
    expect(r.restored.every((x) => x.released && x.parent === r.verifyDir)).toBe(true);
  });

  it('bounded gives { ok: false }: no verifier member, verification_failed, nothing else lost', async () => {
    const r = await rig();
    r.refuse();
    const done = await r.finish();
    expect(done.verifier ?? null).toBeNull();
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'unavailable',
      reason: 'verification_failed',
    });
    keepsAnswerAndCandidate(r, done);
    expect(r.fake.calls).toEqual([]);
  });

  it('the work throws (the reference cannot be restored): verification_failed, signal aborted, scratch released', async () => {
    const r = await rig({ reference: true, restoreFails: true });
    const done = await r.finish();
    expect(done.verifier ?? null).toBeNull();
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'unavailable',
      reason: 'verification_failed',
    });
    keepsAnswerAndCandidate(r, done);
    expect(r.signals).toHaveLength(1);
    expect(r.signals[0]!.aborted).toBe(true);
    await Promise.all(r.tracked);
    expect(await entries(r.verifyDir)).toEqual([]);
  });

  it('the supervisor hangs and the stub abandons the work: verification_failed, signal aborted', async () => {
    const r = await rig();
    const hang: Behavior = { hang: true, onStart: () => r.abandon() };
    r.fake.script = [hang];
    const done = await r.finish();
    expect(done.verifier ?? null).toBeNull();
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'unavailable',
      reason: 'verification_failed',
    });
    keepsAnswerAndCandidate(r, done);
    expect(r.signals[0]!.aborted).toBe(true);
    await Promise.all(r.tracked);
  });

  it('no scope: scope_unavailable, answer and candidate kept', async () => {
    const r = await rig();
    const done = await r.finish({ scope: null });
    expect(done.verifier ?? null).toBeNull();
    expect(evidenceOf(done)).toMatchObject({ verdict: 'unavailable', reason: 'scope_unavailable' });
    keepsAnswerAndCandidate(r, done);
    expect(r.fake.calls).toEqual([]);
  });

  it('journal: only verify-role entries are created and settled; the foreign gateway ones are untouched', async () => {
    const r = await rig({ reference: true });
    const done = await r.finish();
    expect(evidenceOf(done).verdict).toBe('ok');
    const all = r.journal.entries();
    const verify = all.filter((e) => e.role === 'verify');
    expect(verify.length).toBeGreaterThan(0);
    expect(verify.every((e) => e.status === 'removed')).toBe(true);
    expect(all.filter((e) => e.role === 'gateway')).toEqual(r.foreignBefore);
    expect(all.filter((e) => e.role !== 'verify' && e.role !== 'gateway')).toEqual([]);
    expect(r.fake.table.get(r.foreignBox.name)).toBe(r.foreignBox);
    expect(
      r.fake.calls.some(
        (c) => c.includes(r.foreignBox.id) || c.some((a) => a.includes(r.foreignBox.name)),
      ),
    ).toBe(false);
  });
});

describe('an unreadable candidate does not cost the run its answer', () => {
  const rootUser = process.getuid?.() === 0;
  const unreadable = async (kind: 'file' | 'dir') => {
    const r = await rig({
      edits:
        kind === 'file' ? { 'src/Other.php': php('other') } : { 'lib/Other.php': php('other') },
    });
    const target = path.join(r.repoPath, kind === 'file' ? 'src/Other.php' : 'lib');
    await chmod(target, 0o000);
    restoreModes.push(() => chmod(target, kind === 'file' ? 0o644 : 0o755));
    return r;
  };

  it.skipIf(rootUser).each(['file', 'dir'] as const)(
    'an unreadable %s is the candidate fault: answer and candidate kept, invalid unsafe_tree',
    async (kind) => {
      const r = await unreadable(kind);
      const done = await r.finish();
      expect(done.answer).toEqual(Buffer.from(ANSWER));
      expect(done.candidate!.base).toBe(r.base);
      expect(done.candidate!.result.violations).toEqual([
        { path: kind === 'file' ? 'src/Other.php' : 'lib', code: 'unreadable' },
      ]);
      expect(evidenceOf(done)).toMatchObject({ verdict: 'invalid', reason: 'unsafe_tree' });
      expect(r.fake.calls).toEqual([]);
      const res = await replay(done, r.p.plan);
      expect(res.status).toBe('appended');
      // The grade a candidate fault gets (as a planted link does), never the no-score `unavailable`.
      expect(res.grade.status).toBe('invalid_output');
    },
  );

  it.skipIf(rootUser)(
    'unwired: answer and candidate kept, the unwired record and incomplete marker stay',
    async () => {
      const r = await unreadable('file');
      const done = await r.finish({ verification: false });
      expect(done.answer).toEqual(Buffer.from(ANSWER));
      expect(done.candidate!.result.violations).toEqual([
        { path: 'src/Other.php', code: 'unreadable' },
      ]);
      expect(done.verifier).toEqual(Buffer.from(VERIFIER_UNWIRED_RECORD));
      expect(done.incomplete).toEqual([RUN_MEMBER.verifier]);
    },
  );

  it('a tree past the depth limit is the candidate fault: answer kept, invalid tree_limit', async () => {
    const r = await rig({ edits: { [`${'d/'.repeat(16)}d/x.txt`]: 'x' } });
    const done = await r.finish();
    expect(done.answer).toEqual(Buffer.from(ANSWER));
    expect('candidate' in done).toBe(false);
    expect(evidenceOf(done)).toMatchObject({ verdict: 'invalid', reason: 'tree_limit' });
    expect(r.fake.calls).toEqual([]);
  });

  it('a non-limit read failure stays the harness fault: unavailable candidate_unreadable', async () => {
    const r = await rig();
    await rm(r.repoPath, { recursive: true, force: true });
    await writeFile(r.repoPath, 'not a directory');
    const done = await r.finish();
    expect(done.answer).toEqual(Buffer.from(ANSWER));
    expect('candidate' in done).toBe(false);
    expect(evidenceOf(done)).toMatchObject({
      verdict: 'unavailable',
      reason: 'candidate_unreadable',
    });
    expect(r.fake.calls).toEqual([]);
  });

  it('another violation is unchanged: a symlink still reaches materialization as invalid unsafe_tree', async () => {
    const r = await rig();
    await symlink('src/App.php', path.join(r.repoPath, 'link'));
    const done = await r.finish();
    expect(done.candidate!.result.violations).toEqual([{ path: 'link', code: 'link' }]);
    expect(evidenceOf(done)).toMatchObject({ verdict: 'invalid', reason: 'unsafe_tree' });
  });
});

describe('unwired', () => {
  it('a unit without a verification value keeps the unwired record and the incomplete marker', async () => {
    const r = await rig({ wired: false });
    const done = await r.finish({ verification: false });
    expect(done.verifier).toEqual(Buffer.from(VERIFIER_UNWIRED_RECORD));
    expect(done.incomplete).toEqual([RUN_MEMBER.verifier]);
    expect('verifierEvidence' in done).toBe(false);
    expect(done.candidate).toBeDefined();
    expect(r.fake.calls).toEqual([]);
  });
});

describe('reportedFilesOf', () => {
  const rows: [string, string, string[]][] = [
    [
      'filesTouched',
      JSON.stringify({ summary: 's', filesTouched: ['a.php', 'src/b.php'] }),
      ['a.php', 'src/b.php'],
    ],
    [
      'mutations keys',
      JSON.stringify({ summary: 's', mutations: { 'a.php': 'x', 'c/d.php': 'y' } }),
      ['a.php', 'c/d.php'],
    ],
    [
      'fenced JSON',
      `Here you go\n\`\`\`json\n${JSON.stringify({ summary: 's', filesTouched: ['a.php'] })}\n\`\`\`\n`,
      ['a.php'],
    ],
    ['garbage', 'no json here', []],
    ['empty filesTouched', JSON.stringify({ summary: 's', filesTouched: [] }), []],
    ['an unsafe path', JSON.stringify({ summary: 's', filesTouched: ['../x'] }), []],
    ['no summary', JSON.stringify({ filesTouched: ['a.php'] }), []],
    ['empty string', '', []],
  ];

  it.each(rows)('%s', (_name, answer, expected) => {
    expect(reportedFilesOf(answer)).toEqual(expected);
  });

  it.each(rows)('parity with the grader: %s', (_name, answer, expected) => {
    const output = parseImplementationAnswer(answer);
    const grade = (files: string[]) =>
      gradeImplementation(
        GRADING_KEY,
        UNIT,
        output,
        cleanRecorded({ actualFiles: files, reportedFiles: files }),
      );
    const filesCheck = (files: string[]) =>
      (grade(files) as unknown as { checks: { id: string; passed?: boolean }[] }).checks.find(
        (c) => c.id === 'actual-reported-files',
      );
    if (expected.length === 0) {
      expect(grade(['src/App.php']).status).toBe('invalid_output');
      return;
    }
    expect(filesCheck(reportedFilesOf(answer))?.passed).toBe(true);
    expect(filesCheck([...reportedFilesOf(answer), 'extra.php'])?.passed).toBe(false);
  });
});

describe('finish records diffs against the restored base', () => {
  const rows = (text: string) => text.replace(/\n$/, '').split('\n');
  const APP_DIFF = [
    '--- a/src/App.php',
    '+++ b/src/App.php',
    '@@ -1,2 +1,2 @@',
    ' <?php',
    '-// app',
    '+// fixed app',
  ];

  it('a modified file is a diff entry', async () => {
    const r = await rig();
    const done = await r.finish();
    expect(evidenceOf(done).verdict).toBe('ok');
    const [entry, ...more] = recordOf(done).changedFiles;
    expect(more).toEqual([]);
    expect(entry.path).toBe('src/App.php');
    expect(rows(entry.text)).toEqual(APP_DIFF);
    expect(await entries(r.verifyDir)).toEqual([]);
  });

  it('an added file is a diff from /dev/null', async () => {
    const r = await rig({ edits: { 'src/New.php': 'new\n' } });
    const done = await r.finish();
    const [entry] = recordOf(done).changedFiles;
    expect(rows(entry.text)).toEqual([
      '--- /dev/null',
      '+++ b/src/New.php',
      expect.stringMatching(/^@@ -0,0 \+1(,1)? @@$/),
      '+new',
    ]);
  });

  it('a removed file is a deleted entry outside actualFiles, and replay grades the run', async () => {
    const r = await rig();
    await rm(path.join(r.repoPath, 'composer.json'));
    const done = await r.finish();
    expect(evidenceOf(done).verdict).toBe('ok');
    const record = recordOf(done);
    expect(record.actualFiles).toEqual(['src/App.php']);
    const gone = record.changedFiles.find((f: { path: string }) => f.path === 'composer.json');
    expect(gone).toMatchObject({ deleted: true });
    expect(rows(gone.text)).toEqual(['--- a/composer.json', '+++ /dev/null']);
    expect((await replay(done, r.p.plan)).grade.status).toBe('graded');
  });

  it('a failed base restore without a reference leaves baseUnavailable entries, verification ok', async () => {
    const r = await rig({ restoreFails: true });
    const done = await r.finish();
    keepsAnswerAndCandidate(r, done);
    expect(evidenceOf(done).verdict).toBe('ok');
    expect(recordOf(done).changedFiles).toEqual([
      { path: 'src/App.php', text: '', baseUnavailable: true },
    ]);
    expect(await entries(r.verifyDir)).toEqual([]);
  });
});
