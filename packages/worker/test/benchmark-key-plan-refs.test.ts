import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ObjectRef, Pack } from '@haive/module-benchmarks/contracts';
import {
  checkPackGraderReadiness,
  gradeCandidate,
  GRADER_VERSION,
  readGradingKey,
} from '@haive/module-benchmarks/graders';
import {
  calibrationUnit,
  materializeUnit,
  readControlCorpus,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import type { BenchDeps } from '../src/benchmark/bench-commands.js';
import { MAP_MAX_BYTES, rewriteControlAnswer } from '../src/benchmark/key-plan-refs.js';
import { getObject, putObject } from '../src/benchmark/manifest-inputs.js';
import {
  AUTHOR,
  NOW,
  NOW_DAY,
  bench,
  captureWrites,
  findMarks,
  hashTree,
  logOf,
  marked,
  newImage,
  publishTo,
  readPackAt,
  sealedPack,
  testsOf,
} from './support/benchmark-authoring-kit.js';

const USAGE =
  'usage: bench key-plan-refs --pack <abs dir> --map <abs file> --out <abs dir> --author <id>';
const PLAN = 'plan-a';
const TRIAGE = 'triage-a';
const ROOT_REF = 'root-ph';
const COMP_REF = 'comp-ph';
const TARGET = randomUUID();
const COMP = randomUUID();
const OTHER = randomUUID();
const OLD_VERSION = 4;
const CAPTURED_VERSION = 5;
const SUMMARY = marked('summary');

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

const codeLink = (repoPath: string) => ({ repoPath, evidence: 'because' });
const created = (nodeRef: string, parentRef: string, repoPath: string) => ({
  op: 'upsert',
  nodeRef,
  parentRef,
  title: marked('title'),
  body: 'body text',
  taskable: true,
  codeLinks: [codeLink(repoPath)],
});

interface PackOptions {
  /** Witness the ideal's judged fact quotes; default a field the rewrite never touches. */
  witness?: { field: string; text: string };
  /** The rubric's plan block `existing`. */
  existing?: Record<string, number>;
  targetId?: string | null;
  nodes?: Record<string, unknown>[];
  /** Declared `expectedScore` of the hardest-two control; default the one the grader gives. */
  hardScore?: number;
  /**
   * A judge calibration corpus for the plan unit, its answers citing the placeholder refs: `broken`
   * declares an item the grader never emits.
   */
  calibration?: 'cite' | 'broken';
  /** The ideal also edits the target, which the rubric does not list, so without a version. */
  editsTarget?: boolean;
}

const CALIBRATION_KINDS = [
  'ideal',
  'empty',
  'paraphrase',
  'negated',
  'hedged',
  'keyword_salad',
  'known_negative',
] as const;
const VERDICTS: Record<string, string> = {
  ideal: 'established',
  empty: 'not_established',
  paraphrase: 'established',
  negated: 'not_established',
  hedged: 'unclear',
  keyword_salad: 'not_established',
  known_negative: 'not_established',
};

function calibrationCorpus(mode: 'cite' | 'broken') {
  const { ideal } = planAnswers();
  const answerOf = (kind: string): unknown => {
    if (kind === 'empty') return { ops: ideal.ops.slice(4) };
    if (kind === 'paraphrase' || kind === 'ideal') return ideal;
    return { ops: [created('new-c', ROOT_REF, 'src/c.php')] };
  };
  return {
    schemaVersion: 1,
    version: 'corpus-1',
    units: {
      [PLAN]: {
        context: 'A plan unit context.',
        controls: CALIBRATION_KINDS.map((kind) => ({
          id: `cal-${kind}`,
          kind,
          version: 'v1',
          answer: answerOf(kind),
          expected: {
            [mode === 'broken' && kind === 'ideal' ? 'c-nope' : 'c-j']: VERDICTS[kind],
          },
        })),
      },
    },
  };
}

function criterion(id: string, weight: number, difficulty: string, structural: unknown) {
  return { id, weight, difficulty, structural, penalty: false };
}

function planAnswers() {
  const ideal = {
    summary: SUMMARY,
    ops: [
      created('new-a', ROOT_REF, 'src/a.php'),
      created('new-b', ROOT_REF, 'src/b.php'),
      created('new-c', 'new-a', 'src/c.php'),
      { op: 'link', fromRef: 'new-a', toRef: 'new-b', kind: 'depends_on' },
      { op: 'upsert', nodeRef: COMP_REF, expectedVersion: OLD_VERSION, title: 'Renamed' },
    ],
  };
  const hard = {
    ops: [
      created('new-c', ROOT_REF, 'src/c.php'),
      { op: 'upsert', nodeRef: COMP_REF, expectedVersion: OLD_VERSION, title: 'Renamed' },
    ],
  };
  return { ideal, hard };
}

const hardScores = new Map<string, number>();
/** A sealed synthetic pack with a plan unit (placeholder refs) and a triage unit, both grader-ready. */
function planPack(opts: PackOptions = {}): Pack {
  const base = sealedPack({ image: newImage() });
  const objects = new Map(base.objects);
  const nodes = opts.nodes ?? [
    { id: TARGET, version: 3, title: marked('node-title') },
    { id: COMP, version: CAPTURED_VERSION },
    { id: OTHER, version: 2 },
  ];
  const preparation = putObject(objects, {
    readSet: {
      schemaVersion: 1,
      detect: {},
      form: {},
      upstream: {},
      task: { taskId: randomUUID(), taskStepId: randomUUID(), userId: randomUUID(), round: 0 },
      database: [],
      plan: {
        nodes,
        targetId: opts.targetId === undefined ? TARGET : opts.targetId,
        expectedVersion: 3,
      },
      attachments: [],
      ledger: [],
      guidance: [],
      globalKb: [],
      skills: [],
      personas: {},
      rules: { provider: '', injection: false, isolation: false },
      approvals: {},
      config: { terseness: 'full', checksInImplementation: false },
      retrieval: {
        mode: 'lexical',
        corpus: { sha256: sha256('corpus'), bytes: 6 },
        settings: {},
      },
      runtime: {
        image: 'img',
        browser: false,
        ddev: false,
        integrations: [],
        customMcp: [],
        lsp: false,
        worktreeGitBoundary: false,
        toolchain: null,
      },
      seeds: { clock: '2026-01-01T00:00:00.000Z', seed: 's' },
    },
    instructionScans: [],
    sourceHashes: { 'src/a.php': sha256('a') },
    treeBefore: {
      files: [],
      directories: [],
      hash: sha256(canonicalJson({ files: [], directories: [] })),
    },
    provenance: 'public-authored',
  });
  const fixtures = base.manifest.inputs.fixtures.map((f) =>
    f.unitId === 'implement-a'
      ? { ...f, unitId: PLAN, stepId: '01-plan-build', applyMode: 'none' as const, preparation }
      : f,
  );
  const { ideal, hard } = planAnswers();
  if (opts.editsTarget)
    ideal.ops.push(
      { op: 'upsert', nodeRef: ROOT_REF, title: 'Target' } as never,
      { op: 'upsert', nodeRef: 'self', title: 'Target again' } as never,
    );
  const route = EXECUTION_PATHS[0];
  const triageIdeal = {
    recommended: route,
    rationale: 'It touches src/a.php where Alpha and Beta live.',
    confidence: 'high',
  };
  const triageHard = { ...triageIdeal, rationale: 'Only Beta matters here.' };
  const planUnit = {
    kind: 'plan',
    codePaths: ['src/a.php', 'src/b.php', 'src/c.php'],
    plan: {
      parentRef: ROOT_REF,
      existing: opts.existing ?? { [COMP_REF]: OLD_VERSION },
      dependencies: [{ fromPaths: ['src/a.php'], toPaths: ['src/b.php'] }],
    },
    criteria: [
      criterion('c-a', 4, 'hard', { kind: 'code-links', paths: ['src/a.php'] }),
      criterion('c-b', 3, 'medium', { kind: 'code-links', paths: ['src/b.php'] }),
      criterion('c-c', 2, 'easy', { kind: 'code-links', paths: ['src/c.php'] }),
      {
        id: 'c-j',
        weight: 1,
        difficulty: 'easy',
        judged: { fact: marked('fact') },
        penalty: false,
      },
    ],
  };
  const triageUnit = {
    kind: 'triage',
    route,
    criteria: [
      criterion('t-a', 4, 'hard', { kind: 'anchors', paths: ['src/a.php'], identifiers: [] }),
      criterion('t-b', 3, 'medium', { kind: 'anchors', paths: [], identifiers: ['Alpha'] }),
      criterion('t-c', 2, 'easy', { kind: 'anchors', paths: [], identifiers: ['Beta'] }),
    ],
  };
  const control = (
    answers: { ideal: unknown; hard: unknown },
    scores: { hard: number },
    expectedCovered: string[],
    omitted: string[],
    weights: Record<string, number>,
    judgeEvidence: Record<string, unknown>,
    idealCovered: string[],
  ) => ({
    ideal: {
      answer: answers.ideal,
      result: null,
      expectedCovered: idealCovered,
      expectedScore: 100,
    },
    empty: { answer: null, result: null, expectedCovered: [], expectedScore: 0 },
    hardTrapMiss: {
      answer: answers.hard,
      result: null,
      expectedCovered,
      expectedScore: scores.hard,
      omitted,
    },
    weights,
    judgeEvidence,
  });
  const keyOf = (hardPlan: number, hardTriage: number) => ({
    ideals: { [PLAN]: ideal, [TRIAGE]: triageIdeal },
    rubric: {
      grading: {
        version: GRADER_VERSION,
        allowedExtras: 'weight 0; no credit and no penalty',
        evidenceRule:
          'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
        units: { [PLAN]: planUnit, [TRIAGE]: triageUnit },
      },
    },
    tests: {
      controls: {
        ...(opts.calibration ? { calibration: calibrationCorpus(opts.calibration) } : {}),
        coverage: {
          [PLAN]: control(
            { ideal, hard },
            { hard: hardPlan },
            ['c-c'],
            ['c-a', 'c-b'],
            { 'c-a': 4, 'c-b': 3, 'c-c': 2, 'c-j': 1 },
            { 'c-j': [opts.witness ?? { field: '$.summary', text: SUMMARY }] },
            ['c-a', 'c-b', 'c-c', 'c-j'],
          ),
          [TRIAGE]: control(
            { ideal: triageIdeal, hard: triageHard },
            { hard: hardTriage },
            ['t-c'],
            ['t-a', 't-b'],
            { 't-a': 4, 't-b': 3, 't-c': 2 },
            {},
            ['t-a', 't-b', 't-c'],
          ),
        },
      },
    },
  });
  const assemble = (hardPlan: number, hardTriage: number): Pack => {
    const key = keyOf(hardPlan, hardTriage);
    const all = new Map(objects);
    const refs = {
      facts: base.manifest.key.facts,
      correctionLog: base.manifest.key.correctionLog,
      tests: putObject(all, key.tests),
      ideals: putObject(all, key.ideals),
      rubric: putObject(all, key.rubric),
    };
    const manifest = sealManifest({
      ...base.manifest,
      inputs: { ...base.manifest.inputs, fixtures },
      key: refs,
    });
    const wanted = new Set<string>();
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      if ('sha256' in value && 'bytes' in value) wanted.add((value as ObjectRef).sha256);
      else Object.values(value).forEach(visit);
    };
    visit(manifest);
    return { manifest, objects: new Map([...all].filter(([hash]) => wanted.has(hash))) };
  };
  // The declared hardest-two scores are what the grader gives; derive them once per shape.
  const shape = JSON.stringify([
    opts.witness ?? null,
    opts.existing ?? null,
    opts.targetId ?? null,
  ]);
  if (!hardScores.has(shape)) {
    const probe = checkPackGraderReadiness(assemble(1, 1));
    hardScores.set(shape, probe.units.find((u) => u.unitId === PLAN)!.hardestTwo!);
    hardScores.set(`${shape}:t`, probe.units.find((u) => u.unitId === TRIAGE)!.hardestTwo!);
  }
  return assemble(opts.hardScore ?? hardScores.get(shape)!, hardScores.get(`${shape}:t`)!);
}

const BASE_MAP = { [ROOT_REF]: TARGET, [COMP_REF]: COMP };
const mapText = (units: Record<string, Record<string, string>> = { [PLAN]: BASE_MAP }) =>
  JSON.stringify({ version: 1, units });

interface Ws {
  root: string;
  repo: string;
  packDir: string;
  mapFile: string;
  out: string;
  pack: Pack;
  deps: BenchDeps;
  argv: string[];
  run: (argv?: string[]) => ReturnType<typeof bench>;
}
async function workspace(
  opts: PackOptions & { map?: string | Buffer | null; maxBytes?: number } = {},
): Promise<Ws> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bench-pr-')));
  roots.push(root);
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const pack = planPack(opts);
  const packDir = await publishTo(path.join(root, 'pack'), pack);
  const mapFile = path.join(root, 'map.json');
  if (opts.map !== null) await writeFile(mapFile, opts.map ?? mapText());
  const out = path.join(root, 'out');
  const argv = [
    'key-plan-refs',
    '--pack',
    packDir,
    '--map',
    mapFile,
    '--out',
    out,
    '--author',
    AUTHOR,
  ];
  const deps: BenchDeps = {
    now: () => NOW,
    authoring: { repoRoot: repo, ...(opts.maxBytes ? { sectionMaxBytes: opts.maxBytes } : {}) },
  };
  return {
    root,
    repo,
    packDir,
    mapFile,
    out,
    pack,
    deps,
    argv,
    run: (a) => bench(a ?? argv, deps),
  };
}

const keyOf = (pack: Pack) => readGradingKey(pack);
const unitAnswer = (pack: Pack, which: 'ideal' | 'hardTrapMiss') =>
  (
    (testsOf(pack).controls as Record<string, any>).coverage[PLAN] as Record<
      string,
      { answer: any }
    >
  )[which]!.answer;

describe('plan pack kit', () => {
  it('builds a pack both units of which the grader controls accept', () => {
    const pack = planPack();
    const ready = checkPackGraderReadiness(pack);
    expect(ready.units.map((u) => [u.unitId, u.ready])).toEqual([
      [PLAN, true],
      [TRIAGE, true],
    ]);
    expect(ready.graderReady).toBe(true);
    const plan = ready.units.find((u) => u.unitId === PLAN)!;
    expect([plan.ideal, plan.empty]).toEqual([100, 0]);
    expect(plan.hardestTwo).toBeGreaterThan(0);
    expect(plan.hardestTwo).toBeLessThan(100);
  });
});

describe('bench key-plan-refs', () => {
  it('turns a patch citing the captured target from invalid into valid', async () => {
    const ws = await workspace();
    const patch = {
      ops: [
        created('new-x', TARGET, 'src/a.php'),
        { op: 'upsert', nodeRef: COMP, expectedVersion: CAPTURED_VERSION, title: 'Renamed' },
      ],
    };
    const before = gradeCandidate(keyOf(ws.pack), PLAN, patch);
    expect(before.status).toBe('invalid_output');
    const got = await ws.run();
    expect(got.code).toBe(0);
    const after = await readPackAt(ws.out);
    const grade = gradeCandidate(keyOf(after), PLAN, patch);
    expect(grade.status).not.toBe('invalid_output');
    expect(
      grade.checks.find((c) => c.id === 'parent-version-breadth-depth-cycle-taskable'),
    ).toEqual({ id: 'parent-version-breadth-depth-cycle-taskable', passed: true });
    // the old version is no longer the node's version
    const stale = { ops: [{ ...patch.ops[1]!, expectedVersion: OLD_VERSION }] };
    expect(gradeCandidate(keyOf(after), PLAN, stale).status).toBe('invalid_output');
  });

  it('accepts a link to a node the prompt shows and the rubric never named', async () => {
    const ws = await workspace();
    const cite = (toRef: string) => ({
      ops: [
        created('new-x', TARGET, 'src/a.php'),
        { op: 'link', fromRef: 'new-x', toRef, kind: 'affects' },
      ],
    });
    expect((await ws.run()).code).toBe(0);
    const key = keyOf(await readPackAt(ws.out));
    expect(gradeCandidate(key, PLAN, cite(OTHER)).status).not.toBe('invalid_output');
    expect(gradeCandidate(key, PLAN, cite(`node:${OTHER}`)).status).not.toBe('invalid_output');
    expect(gradeCandidate(key, PLAN, cite(randomUUID())).status).toBe('invalid_output');
  });

  it('gives a control that edits the target its captured version', async () => {
    const ws = await workspace({ editsTarget: true });
    const got = await ws.run();
    expect(got.err).toEqual([]);
    expect(got.code).toBe(0);
    const ops = unitAnswer(await readPackAt(ws.out), 'ideal').ops.slice(-2);
    expect(ops.map((o: any) => [o.nodeRef, o.expectedVersion])).toEqual([
      [TARGET, 3],
      ['self', 3],
    ]);
  });

  it('writes a sealed key correction: same input, new key, one more log entry, ready controls', async () => {
    const ws = await workspace();
    const got = await ws.run();
    expect(got.code).toBe(0);
    const after = await readPackAt(ws.out);
    expect(after.manifest.inputHash).toBe(ws.pack.manifest.inputHash);
    expect(after.manifest.keyHash).not.toBe(ws.pack.manifest.keyHash);
    const log = logOf(after);
    expect(log).toHaveLength(logOf(ws.pack).length + 1);
    expect(log.slice(0, -1)).toEqual(logOf(ws.pack));
    expect(log.at(-1)).toEqual({
      date: NOW_DAY,
      reason: `plan refs rebound to captured node ids by ${AUTHOR}`,
      previousKeyHash: ws.pack.manifest.keyHash,
    });
    const ready = checkPackGraderReadiness(after);
    expect(ready.graderReady).toBe(true);
    expect(ready.units.every((u) => u.ready)).toBe(true);
    expect(got.lines).toEqual([
      {
        result: 'written',
        keyHash: after.manifest.keyHash,
        previousKeyHash: ws.pack.manifest.keyHash,
        inputHash: ws.pack.manifest.inputHash,
        units: 1,
        refsRebound: 2,
        versionsChanged: 1,
        controlOpsRewritten: 5,
      },
    ]);
    expect(got.err).toEqual([]);
  });

  it('rebinds the plan block and the control ops, and nothing else', async () => {
    const ws = await workspace();
    await ws.run();
    const after = await readPackAt(ws.out);
    const old = keyOf(ws.pack);
    const next = keyOf(after);
    expect(next.units[PLAN]!.plan).toEqual({
      ...old.units[PLAN]!.plan,
      parentRef: TARGET,
      existing: { [TARGET]: 3, [COMP]: CAPTURED_VERSION, [OTHER]: 2 },
    });
    expect(next.units[PLAN]!.criteria).toEqual(old.units[PLAN]!.criteria);
    expect(next.units[TRIAGE]).toEqual(old.units[TRIAGE]);
    const ideal = unitAnswer(after, 'ideal');
    expect(ideal.ops.map((o: any) => [o.nodeRef, o.parentRef, o.expectedVersion])).toEqual([
      ['new-a', TARGET, undefined],
      ['new-b', TARGET, undefined],
      ['new-c', 'new-a', undefined],
      [undefined, undefined, undefined],
      [COMP, undefined, CAPTURED_VERSION],
    ]);
    expect(ideal.summary).toBe(unitAnswer(ws.pack, 'ideal').summary);
    expect(ideal.ops[3]).toEqual(unitAnswer(ws.pack, 'ideal').ops[3]);
    expect(unitAnswer(after, 'hardTrapMiss').ops.map((o: any) => [o.nodeRef, o.parentRef])).toEqual(
      [
        ['new-c', TARGET],
        [COMP, undefined],
      ],
    );
    const oldTests = testsOf(ws.pack) as any;
    const newTests = testsOf(after) as any;
    expect(newTests.controls.coverage[TRIAGE]).toEqual(oldTests.controls.coverage[TRIAGE]);
    expect(newTests.controls.coverage[PLAN].ideal.expectedScore).toBe(100);
    expect(newTests.controls.coverage[PLAN].judgeEvidence).toEqual(
      oldTests.controls.coverage[PLAN].judgeEvidence,
    );
    expect(getObject(after.objects, after.manifest.key.facts)).toEqual(
      getObject(ws.pack.objects, ws.pack.manifest.key.facts),
    );
  });

  it('rebinds link ends and node: prefixed refs, and keeps a deliberately wrong version', () => {
    const PLACEHOLDER_UUID = randomUUID();
    const answer = {
      ops: [
        { op: 'upsert', nodeRef: COMP_REF, expectedVersion: 7, title: 'x' },
        { op: 'link', fromRef: 'new-c', toRef: `node:${PLACEHOLDER_UUID}`, kind: 'depends_on' },
        { op: 'link', fromRef: ROOT_REF, toRef: 'new-c', kind: 'affects' },
        { op: 'delete', nodeRef: COMP_REF, expectedVersion: OLD_VERSION },
        { op: 'upsert', nodeRef: OTHER, title: 'x', expectedVersion: 99 },
      ],
    };
    const got = rewriteControlAnswer(
      answer,
      { [ROOT_REF]: TARGET, [COMP_REF]: COMP, [PLACEHOLDER_UUID]: COMP },
      { [COMP_REF]: OLD_VERSION },
      { [COMP]: CAPTURED_VERSION },
      ROOT_REF,
    );
    expect(got.rewritten).toBe(4);
    expect(got.answer.ops).toEqual([
      { op: 'upsert', nodeRef: COMP, expectedVersion: 7, title: 'x' },
      { op: 'link', fromRef: 'new-c', toRef: COMP, kind: 'depends_on' },
      { op: 'link', fromRef: TARGET, toRef: 'new-c', kind: 'affects' },
      { op: 'delete', nodeRef: COMP, expectedVersion: CAPTURED_VERSION },
      answer.ops[4],
    ]);
    expect(answer.ops[0]!.nodeRef).toBe(COMP_REF);
    expect(rewriteControlAnswer(null, {}, {}, {}, ROOT_REF)).toEqual({
      answer: null,
      rewritten: 0,
    });
    const noOps = { ops: 'x' };
    expect(rewriteControlAnswer(noOps, {}, {}, {}, ROOT_REF).answer).toBe(noOps);
  });

  it('rebinds the calibration answers so they still materialize', async () => {
    const ws = await workspace({ calibration: 'cite' });
    const got = await ws.run();
    expect(got.code).toBe(0);
    const after = await readPackAt(ws.out);
    const corpus = readControlCorpus(after)!;
    expect(() =>
      materializeUnit(readGradingKey(after), PLAN, calibrationUnit(corpus, PLAN)),
    ).not.toThrow();
    expect((got.lines[0] as any).controlOpsRewritten).toBe(5 + 11);
    const ideal = corpus.units[PLAN]!.controls.find((c) => c.kind === 'ideal')!;
    expect((ideal.answer as any).ops[0].parentRef).toBe(TARGET);
    expect((ideal.answer as any).ops[4].nodeRef).toBe(COMP);
    expect(JSON.stringify(corpus)).not.toContain(ROOT_REF);
    // everything but the answers is kept as it was
    const old = readControlCorpus(ws.pack)!;
    const strip = (c: typeof old) =>
      JSON.stringify(
        Object.values(c.units)[0]!.controls.map(({ answer: _answer, ...rest }) => rest),
      );
    expect(strip(corpus)).toBe(strip(old));
    expect(corpus.units[PLAN]!.context).toBe(old.units[PLAN]!.context);
  });

  it('refuses with a usage error when a flag is missing', async () => {
    const ws = await workspace();
    const argv = ws.argv.filter((_, i) => i !== 3 && i !== 4);
    const got = await ws.run(argv);
    expect(got).toEqual({ code: 2, raw: [], lines: [], err: [USAGE] });
    expect(await hashTree(ws.out)).toBe('absent');
  });
});

describe('bench key-plan-refs refusals', () => {
  it('refuses a symlinked ancestor of --map and accepts a plain path with //, /./ and a colon', async () => {
    const ws = await workspace();
    const plain = path.join(ws.root, 'inputs', 'nested:v1', `${marked('input-file')}.json`);
    await mkdir(path.dirname(plain), { recursive: true });
    await writeFile(plain, await readFile(ws.mapFile));
    const alias = path.join(ws.root, marked('input-alias'));
    await symlink(path.join(ws.root, 'inputs'), alias);
    ws.argv[ws.argv.indexOf('--map') + 1] = path.join(alias, 'nested:v1', path.basename(plain));
    const before = await hashTree(ws.root);
    const cap = captureWrites();
    try {
      const got = await ws.run();
      expect(got).toEqual({
        code: 3,
        raw: [JSON.stringify({ result: 'refused', code: 'map_unreadable' })],
        lines: [{ result: 'refused', code: 'map_unreadable' }],
        err: [],
      });
      expect(await hashTree(ws.root)).toBe(before);
      expect(await hashTree(ws.out)).toBe('absent');
      expect(findMarks([...got.raw, ...got.err].join('\n'))).toEqual([]);

      ws.argv[ws.argv.indexOf('--map') + 1] = `/${path.dirname(plain)}/.//${path.basename(plain)}`;
      const written = await ws.run();
      expect(written.code).toBe(0);
      expect(written.err).toEqual([]);
      expect(findMarks([...written.raw, ...written.err].join('\n'))).toEqual([]);
      expect((await readPackAt(ws.out)).manifest.inputHash).toBe(ws.pack.manifest.inputHash);
    } finally {
      cap.stop();
    }
    expect(findMarks(cap.texts.join('\n'))).toEqual([]);
  });

  const NEW_ID = randomUUID();
  const refused = (
    name: string,
    code: string,
    make: () => Promise<Ws>,
  ): [string, string, () => Promise<Ws>] => [name, code, make];
  const withMap = (units: Record<string, Record<string, string>>, opts: PackOptions = {}) =>
    workspace({ ...opts, map: mapText(units) });
  const cases = [
    refused('map missing', 'map_unreadable', () => workspace({ map: null })),
    refused('map over the read bound', 'map_unreadable', () => workspace({ maxBytes: 16 })),
    refused('map is not json', 'map_invalid', () => workspace({ map: '{"version":' })),
    refused('map has the wrong version', 'map_invalid', () =>
      workspace({ map: JSON.stringify({ version: 2, units: { [PLAN]: BASE_MAP } }) }),
    ),
    refused('map has an unknown top-level key', 'map_invalid', () =>
      workspace({
        map: JSON.stringify({ version: 1, units: { [PLAN]: BASE_MAP }, extra: true }),
      }),
    ),
    refused('map has no units', 'map_invalid', () => withMap({})),
    refused('a value is not a node id', 'map_invalid', () =>
      withMap({ [PLAN]: { ...BASE_MAP, [COMP_REF]: 'not-a-uuid' } }),
    ),
    refused('two refs share a uuid', 'map_invalid', () =>
      withMap({ [PLAN]: { [ROOT_REF]: TARGET, [COMP_REF]: TARGET } }),
    ),
    refused('two refs share a uuid in different case', 'map_invalid', () =>
      withMap({ [PLAN]: { [ROOT_REF]: TARGET, [COMP_REF]: TARGET.toUpperCase() } }),
    ),
    refused('a key the rubric does not name', 'map_invalid', () =>
      withMap({ [PLAN]: { ...BASE_MAP, stray: OTHER } }),
    ),
    refused('unit not in the rubric', 'unit_unknown', () => withMap({ nope: BASE_MAP })),
    refused('unit is not a plan unit', 'unit_not_plan', () => withMap({ [TRIAGE]: BASE_MAP })),
    refused('a rubric ref is unmapped', 'ref_unmapped', () =>
      withMap({ [PLAN]: { [ROOT_REF]: TARGET } }),
    ),
    refused('the parent ref is unmapped', 'ref_unmapped', () =>
      withMap({ [PLAN]: { [COMP_REF]: COMP } }),
    ),
    refused('a uuid the prompt never showed', 'uuid_not_shown', () =>
      withMap({ [PLAN]: { ...BASE_MAP, [COMP_REF]: NEW_ID } }),
    ),
    refused('the parent is not the captured target', 'root_not_target', () =>
      withMap({ [PLAN]: { [ROOT_REF]: COMP, [COMP_REF]: OTHER } }),
    ),
    refused('the capture has no target', 'root_not_target', () => workspace({ targetId: null })),
    refused('a shown node has no version', 'pack_invalid', () =>
      workspace({
        nodes: [{ id: TARGET, version: 3 }, { id: COMP }, { id: OTHER, version: 2 }],
      }),
    ),
    refused('the input pack is not grader-ready', 'pack_invalid', () =>
      workspace({ hardScore: 1 }),
    ),
    refused('the input calibration does not materialize', 'pack_invalid', () =>
      workspace({ calibration: 'broken' }),
    ),
    refused('a control cites a placeholder the rewrite cannot reach', 'controls_changed', () =>
      workspace({ witness: { field: '$.ops[0].parentRef', text: ROOT_REF } }),
    ),
    refused('out is a non-empty directory', 'out_not_empty', async () => {
      const ws = await workspace();
      await mkdir(ws.out);
      await writeFile(path.join(ws.out, 'keep.txt'), 'keep');
      return ws;
    }),
    refused('out inside the repository', 'out_inside_repo', async () => {
      const ws = await workspace();
      const argv = [...ws.argv];
      argv[argv.indexOf('--out') + 1] = path.join(ws.repo, 'out');
      return { ...ws, argv, run: () => bench(argv, ws.deps) };
    }),
  ];

  it.each(cases)('%s', async (_name, code, make) => {
    const ws = await make();
    const before = await hashTree(ws.packDir);
    const outBefore = await hashTree(ws.out);
    const cap = captureWrites();
    let got: Awaited<ReturnType<typeof bench>>;
    try {
      got = await ws.run();
    } finally {
      cap.stop();
    }
    expect(got.code).toBe(3);
    expect(got.raw).toEqual([JSON.stringify({ result: 'refused', code })]);
    expect(got.err).toEqual([]);
    expect(await hashTree(ws.packDir)).toBe(before);
    expect(await hashTree(ws.out)).toBe(outBefore);
    expect(findMarks([...got.raw, ...got.err, ...cap.texts].join('\n'))).toEqual([]);
  });

  it('pins the production map read bound', () => {
    expect(MAP_MAX_BYTES).toBe(64 * 1024);
  });

  it('keeps rubric and control text off every channel on success', async () => {
    const ws = await workspace();
    const cap = captureWrites();
    let got: Awaited<ReturnType<typeof bench>>;
    try {
      got = await ws.run();
    } finally {
      cap.stop();
    }
    expect(got.code).toBe(0);
    expect(findMarks([...got.raw, ...got.err, ...cap.texts].join('\n'))).toEqual([]);
    // the markers really are in the key the command read and wrote
    const text = JSON.stringify(testsOf(await readPackAt(ws.out)));
    expect(findMarks(text).length).toBeGreaterThan(0);
  });
});
