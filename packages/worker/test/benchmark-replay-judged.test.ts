import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { gradeInputSchema, type Grade, type Pack } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { calibrationSlotId, qualify, type JudgedEvidence } from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { BenchmarkStoreError, type JudgeObservationRow } from '@haive/module-benchmarks/store';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { judgedGradeIdentity, type JudgedRowsPort } from '../src/benchmark/grade.js';
import { RUN_MEMBER, publishRunBundle } from '../src/benchmark/run-bundle.js';
import { calibrationSlotId as workerSlotId } from '../src/benchmark/judge-calibration.js';
import {
  ReplayRefusal,
  replayJudgedRun,
  replayRun,
  type ReplayDeps,
} from '../src/benchmark/replay.js';
import { UNIT } from './support/benchmark-judge-calibration-fixture.js';
import {
  ANSWER,
  IDEAL,
  IDENTITY,
  SERVED,
  SMALL,
  authoredPack,
  buildKit,
  groundingVariant,
  judgeConfig,
  mechanicalPack,
  retimed,
  type JudgedKit,
  type Verdict,
  withGenerator,
} from './support/benchmark-judged-replay-fixture.js';

const execCoreCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('../src/queues/cli-exec/exec-core.js', () => {
  execCoreCalls.n++;
  throw new Error('exec-core must never load');
});
vi.mock('../src/benchmark/credential-broker.js', () => {
  execCoreCalls.n++;
  throw new Error('credential-broker must never load');
});

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bench-replay-judged-'));
  made.push(dir);
  return dir;
};

const h = (s: string) => sha256(s);
const with_ = (v: Record<string, Verdict>, patch: Record<string, Verdict>) => ({ ...v, ...patch });

let BASE: Pack;
let WEIGHT: Pack;
let kit: JudgedKit;
let template: { root: string; runId: string; bundleRef: string };
beforeAll(async () => {
  BASE = authoredPack();
  WEIGHT = authoredPack({ weight: 20 });
  kit = buildKit(BASE);
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-replay-judged-template-'));
  const artifacts = await ArtifactStore.open(root);
  const runId = randomUUID();
  const bundleRef = await publishRunBundle(artifacts, {
    runId,
    members: [
      {
        name: RUN_MEMBER.answer,
        bytes: Buffer.from(JSON.stringify(ANSWER)),
        mediaType: 'text/plain',
        complete: true,
      },
    ],
  });
  template = { root, runId, bundleRef };
});
afterAll(async () => {
  if (template) await rm(template.root, { recursive: true, force: true });
});

/** A rows port that answers the two reads, counts them and throws on anything else. */
function rowsPort(rows: readonly JudgeObservationRow[]) {
  const reads = { byId: [] as string[], bySlot: [] as [string, string][] };
  const target = {
    getObservation: async (id: string) => {
      reads.byId.push(id);
      return rows.find((r) => r.id === id) ?? null;
    },
    getObservationBySlot: async (experimentId: string, slotId: string) => {
      reads.bySlot.push([experimentId, slotId]);
      return rows.find((r) => r.experimentId === experimentId && r.slotId === slotId) ?? null;
    },
  };
  const port = new Proxy(target, {
    get(t, prop) {
      if (prop === 'getObservation' || prop === 'getObservationBySlot') return t[prop];
      throw new Error(`rows.${String(prop)} must never be read`);
    },
  }) as JudgedRowsPort;
  return { port, reads };
}

const calibrationRows = () => [...kit.calibration.values()].map((r) => structuredClone(r));

type JudgeReq = { observationIds: readonly [string, string]; calibrationExperimentId?: string };

type RunOptions = { cli?: string | null; name?: string; servedModel?: string | null };

async function world(packs: Pack[] = [BASE], answer: unknown = ANSWER, opts: RunOptions = {}) {
  const root = await tmp();
  await cp(template.root, root, { recursive: true });
  const artifacts = await ArtifactStore.open(root);
  const runId = template.runId;
  const bundleRef =
    answer === ANSWER
      ? template.bundleRef
      : await publishRunBundle(artifacts, {
          runId,
          members: [
            {
              name: RUN_MEMBER.answer,
              bytes: Buffer.from(JSON.stringify(answer)),
              mediaType: 'text/plain',
              complete: true,
            },
          ],
        });
  const primary = packs[0]!.manifest;
  const byKey = new Map(
    packs.map((pack) => [
      pack.manifest.keyHash,
      {
        pack,
        row: {
          packId: pack.manifest.packId,
          inputHash: pack.manifest.inputHash,
          keyHash: pack.manifest.keyHash,
          manifest: pack.manifest,
          artifactRef: `artifact:pack:sha256:${h(pack.manifest.keyHash)}`,
        },
      },
    ]),
  );
  const runRow = {
    id: runId,
    packId: primary.packId,
    inputHash: primary.inputHash,
    keyHash: primary.keyHash,
    snapshot: {
      unitId: UNIT,
      providerSnapshot: opts.name
        ? { name: opts.name }
        : opts.cli === null
          ? {}
          : { cli: opts.cli ?? 'claude' },
    },
    outcome: 'succeeded',
    result: {
      outcome: 'succeeded',
      exclusions: [],
      startedAt: null,
      endedAt: new Date().toISOString(),
      durationMs: null,
      effortDecision: null,
      servedModel: opts.servedModel === undefined ? SERVED : opts.servedModel,
      usage: null,
      cost: null,
      tools: null,
      touchedTests: [],
      artifactRef: bundleRef,
      preApplyHash: null,
      postApplyHash: null,
    },
  };
  const rows: Record<string, unknown>[] = [];
  let tick = 0;
  const appendSpy = vi.fn();
  const store = {
    getRun: async (id: string) => (id === runId ? (runRow as never) : null),
    getPack: async (_p: string, _i: string, kh: string) => (byKey.get(kh)?.row as never) ?? null,
    getGrade: async (r: string, g: string, k: string, i: string) =>
      (rows.find(
        (x) => x.runId === r && x.graderVersion === g && x.keyHash === k && x.replayIdentity === i,
      ) as never) ?? null,
    listGrades: async (r: string, q: { limit: number; cursor?: string }) => {
      const all = rows.filter((x) => x.runId === r);
      const from = q.cursor ? Number(q.cursor) : 0;
      return {
        items: all.slice(from, from + q.limit) as never[],
        nextCursor: from + q.limit < all.length ? String(from + q.limit) : null,
      };
    },
    appendGrade: async (value: unknown) => {
      appendSpy(value);
      const g = gradeInputSchema.parse(value);
      if (
        rows.some(
          (x) =>
            x.runId === g.runId &&
            x.graderVersion === g.graderVersion &&
            x.keyHash === g.keyHash &&
            x.replayIdentity === g.replayIdentity,
        )
      )
        throw new BenchmarkStoreError('grade_exists');
      rows.push({
        runId: g.runId,
        graderVersion: g.graderVersion,
        keyHash: g.keyHash,
        replayIdentity: g.replayIdentity,
        breakdown: g.grade,
        artifactRef: g.artifactRef,
        supersedes: g.supersedes,
        supersededGraderVersion: g.supersedes?.graderVersion ?? null,
        supersededKeyHash: g.supersedes?.keyHash ?? null,
        supersededReplayIdentity: g.supersedes?.replayIdentity ?? null,
        createdAt: String(++tick).padStart(8, '0'),
      });
    },
  };
  const deps: ReplayDeps = {
    store,
    artifacts,
    loadPack: async (loc) => {
      for (const { pack, row } of byKey.values())
        if (artifacts.packLocation(row.artifactRef).rel === loc.rel) return pack;
      throw new Error('absent');
    },
    restoreBase: async () => {
      throw new Error('an answer-only run restores no tree');
    },
    parseAnswer: (_f, text) => JSON.parse(text),
    scratchParent: root,
    builds: { apply: null, parser: 'parser-1', grader: 'grader-1' },
  };
  const base = { runId, graderVersion: GRADER_VERSION };
  return {
    runId,
    rows,
    appendSpy,
    deps,
    plain: (keyHash?: string) => replayRun(deps, { ...base, ...(keyHash ? { keyHash } : {}) }),
    async judged(
      rowSet: readonly JudgeObservationRow[],
      req: { judge?: JudgeReq; keyHash?: string } = {},
    ) {
      const port = rowsPort(rowSet);
      const result = await replayJudgedRun(
        { ...deps, judged: { rows: port.port, judgeOptions: SMALL } },
        { ...base, ...req },
      );
      return { result, reads: port.reads };
    },
    appended: () => appendSpy.mock.calls.map((c) => gradeInputSchema.parse(c[0])),
  };
}

const idsOf = (a: JudgeObservationRow, b: JudgeObservationRow): JudgeReq => ({
  observationIds: [a.id, b.id],
});
const judgedOf = (g: Grade) => (g.coverage as { judged: JudgedEvidence }).judged;

/** One fresh world and one combination of the given votes; rows and ids returned for reuse. */
async function combine(
  a: Record<string, Verdict>,
  b: Record<string, Verdict> = a,
  k: JudgedKit = kit,
  seed?: string,
) {
  const w = await world();
  const [rowA, rowB] = k.candidates(w.runId, a, b, seed);
  const rows = [rowA, rowB, ...[...k.calibration.values()].map((r) => structuredClone(r))];
  const out = await w.judged(rows, { judge: idsOf(rowA, rowB) });
  return { w, rowA, rowB, rows, ...out };
}

describe('fixture sanity', () => {
  it('qualifies the calibration rows and leaves the stored answer pending', () => {
    const out = qualify({
      key: kit.key,
      unitId: UNIT,
      unit: kit.unit,
      config: judgeConfig(),
      identityEvidence: IDENTITY,
      observations: [...kit.calibration.values()],
      expectedKey: kit.qualificationKey,
      judgeOptions: SMALL,
    });
    expect(out).toMatchObject({ qualified: true, keyMatches: true });
    expect(kit.calibration.size).toBe(14);
    expect(kit.pending.status).toBe('needs_judge');
    expect(kit.pending.judgeItems).toHaveLength(4);
  });
});

describe('judged replay: two qualified rows change the grade', () => {
  it('appends the pending grade first, then the combined grade superseding it', async () => {
    const w = await world();
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const rows = [a, b, ...calibrationRows()];
    const pending = await w.judged(rows);
    expect(pending.result.judged).toEqual({ state: 'needs_judge', code: 'no_observations' });
    expect(pending.result.status).toBe('appended');
    expect(pending.result.grade).toMatchObject({ status: 'not_run', score: null });
    expect(pending.reads).toEqual({ byId: [], bySlot: [] });

    const done = await w.judged(rows, { judge: idsOf(a, b) });
    expect(done.result.judged).toEqual({ state: 'combined' });
    expect(done.result.status).toBe('appended');
    expect(done.result.grade.status).toBe('graded');
    expect(typeof done.result.grade.score).toBe('number');
    const [first, second] = w.appended();
    expect(second!.keyHash).toBe(first!.keyHash);
    expect(second!.supersedes).toEqual({
      runId: w.runId,
      graderVersion: GRADER_VERSION,
      keyHash: first!.keyHash,
      replayIdentity: pending.result.gradeIdentity,
    });
    expect(done.result.gradeIdentity).not.toBe(pending.result.gradeIdentity);
    expect(done.reads.byId).toEqual([a.id, b.id]);
    expect(done.reads.bySlot).toHaveLength(14);
    for (const [experimentId, slotId] of done.reads.bySlot) {
      expect(experimentId).toBe(kit.experimentId);
      expect(kit.calibration.has(slotId)).toBe(true);
    }
  });

  it('an established penalty fact deducts', async () => {
    const clean = await combine(IDEAL);
    const penalised = await combine(with_(IDEAL, { 'crit-d': 'established' }));
    expect(clean.result.judged.state).toBe('combined');
    expect(penalised.result.judged.state).toBe('combined');
    expect(penalised.result.grade.score!).toBeLessThan(clean.result.grade.score!);
  });
});

describe('judged replay: unclear', () => {
  it('rows disagreeing on a credited item give no credit, final', async () => {
    const split = await combine(IDEAL, with_(IDEAL, { 'crit-a': 'not_established' }));
    const denied = await combine(with_(IDEAL, { 'crit-a': 'not_established' }));
    const clean = await combine(IDEAL);
    expect(split.result.judged.state).toBe('combined');
    expect(split.result.grade.status).toBe('graded');
    expect(split.result.grade.score!).toBeLessThan(clean.result.grade.score!);
    expect(split.result.grade.score).toBe(denied.result.grade.score);
  });
  it('rows disagreeing on a penalty item give no penalty, final', async () => {
    const split = await combine(IDEAL, with_(IDEAL, { 'crit-d': 'established' }));
    const clean = await combine(IDEAL);
    expect(split.result.judged.state).toBe('combined');
    expect(split.result.grade.status).toBe('graded');
    expect(split.result.grade.score).toBe(clean.result.grade.score);
  });
  it('both rows unclear give no credit and no penalty, final', async () => {
    const unclear = await combine(with_(IDEAL, { 'crit-a': 'unclear', 'crit-d': 'unclear' }));
    const denied = await combine(
      with_(IDEAL, { 'crit-a': 'not_established', 'crit-d': 'not_established' }),
    );
    expect(unclear.result.judged.state).toBe('combined');
    expect(unclear.result.grade.status).toBe('graded');
    expect(unclear.result.grade.score).toBe(denied.result.grade.score);
  });
});

describe('judged replay: missing evidence returns the pending grade', () => {
  type Case = {
    name: string;
    code: string;
    state?: string;
    build: (
      a: JudgeObservationRow,
      b: JudgeObservationRow,
      cal: JudgeObservationRow[],
    ) => {
      rows: JudgeObservationRow[];
      judge?: JudgeReq;
    };
  };
  const failedOutcome = (row: JudgeObservationRow, outcome: 'failed' | 'timed_out') => {
    row.outcome = outcome;
    row.result = {
      ...row.result!,
      outcome,
      rawResponse: null,
      votes: null,
      identity: null,
      observedModels: null,
    };
  };
  const cases: Case[] = [
    {
      name: 'no judge request',
      code: 'no_observations',
      build: (a, b, cal) => ({ rows: [a, b, ...cal] }),
    },
    {
      name: 'an unknown row id',
      code: 'observation_missing',
      build: (a, b, cal) => ({
        rows: [a, b, ...cal],
        judge: { observationIds: [randomUUID(), b.id] },
      }),
    },
    {
      name: 'a malformed row id',
      code: 'observation_missing',
      build: (a, b, cal) => ({ rows: [a, b, ...cal], judge: { observationIds: ['nope', b.id] } }),
    },
    {
      name: 'an unfinalized row',
      code: 'observations_invalid',
      build: (a, b, cal) => {
        a.outcome = null;
        a.result = null;
        return { rows: [a, b, ...cal], judge: idsOf(a, b) };
      },
    },
    {
      name: 'a failed row',
      code: 'observations_invalid',
      build: (a, b, cal) => {
        failedOutcome(a, 'failed');
        return { rows: [a, b, ...cal], judge: idsOf(a, b) };
      },
    },
    {
      name: 'a timed_out row',
      code: 'observations_invalid',
      build: (a, b, cal) => {
        failedOutcome(b, 'timed_out');
        return { rows: [a, b, ...cal], judge: idsOf(a, b) };
      },
    },
    {
      name: 'a row with exclusions',
      code: 'observations_invalid',
      build: (a, b, cal) => {
        a.result!.exclusions = ['judge_excluded'];
        return { rows: [a, b, ...cal], judge: idsOf(a, b) };
      },
    },
    {
      name: 'no calibration rows',
      code: 'unqualified',
      build: (a, b) => ({ rows: [a, b], judge: idsOf(a, b) }),
    },
    {
      name: 'candidate rows stored under protocol v1',
      state: 'rejudge_required',
      code: 'prompt_changed',
      build: (a, b, cal) => {
        for (const row of [a, b])
          (row.request as { protocolVersion: string }).protocolVersion = 's5c-protocol-v1';
        return { rows: [a, b, ...cal], judge: idsOf(a, b) };
      },
    },
    {
      name: 'calibration rows stored under protocol v1',
      code: 'unqualified',
      build: (a, b, cal) => {
        for (const row of cal)
          (row.request as { protocolVersion: string }).protocolVersion = 's5c-protocol-v1';
        return { rows: [a, b, ...cal], judge: idsOf(a, b) };
      },
    },
    {
      name: 'one flipped calibration vote',
      code: 'unqualified',
      build: (a, b, cal) => {
        const vote = cal.find((r) => r.controlId === 'ctl-ideal' && r.factOrder === 'seeded')!
          .result!.votes![0]!;
        vote.verdict = vote.verdict === 'established' ? 'not_established' : 'established';
        return { rows: [a, b, ...cal], judge: idsOf(a, b) };
      },
    },
  ];
  it.each(cases)('$name stays pending with $code and production parity', async (c) => {
    const w = await world();
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const { rows, judge } = c.build(a, b, calibrationRows());
    const plain = await w.plain();
    const { result, reads } = await w.judged(rows, judge ? { judge } : {});
    expect(result.judged).toEqual({ state: c.state ?? 'needs_judge', code: c.code });
    expect(result.grade).toMatchObject({ status: 'not_run', score: null });
    expect(result.status).toBe('unchanged');
    expect(result.gradeIdentity).toBe(plain.gradeIdentity);
    expect(canonicalJson(result.grade)).toBe(canonicalJson(plain.grade));
    expect(reads.byId.length).toBeLessThanOrEqual(2);
    expect(w.appended()).toHaveLength(1);
  });
});

describe('judged replay: the stop codes keep production parity', () => {
  const stopped = async (
    pack: Pack,
    expected: { state: string; code: string },
    opts: RunOptions = {},
  ) => {
    const w = await world([pack], ANSWER, opts);
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const plain = await w.plain();
    const { result } = await w.judged([a, b, ...calibrationRows()], { judge: idsOf(a, b) });
    expect(result.judged).toEqual(expected);
    expect(result.grade).toMatchObject({ status: 'not_run', score: null });
    expect(result.gradeIdentity).toBe(plain.gradeIdentity);
    expect(canonicalJson(result.grade)).toBe(canonicalJson(plain.grade));
  };
  const combinedWith = async (opts: RunOptions) => {
    const w = await world([BASE], ANSWER, opts);
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const { result } = await w.judged([a, b, ...calibrationRows()], { judge: idsOf(a, b) });
    return result.judged;
  };

  it('the contestant cli reaches the combiner: amp is needs_judge/identity_refused', async () => {
    await stopped(BASE, { state: 'needs_judge', code: 'identity_refused' }, { cli: 'amp' });
    await stopped(BASE, { state: 'needs_judge', code: 'identity_refused' }, { name: 'amp' });
  });
  it('a missing cli and an empty cli are combined, the cli becoming unknown', async () => {
    expect(await combinedWith({ cli: null })).toEqual({ state: 'combined' });
    expect(await combinedWith({ cli: '' })).toEqual({ state: 'combined' });
  });

  it('a pack without a calibration member is needs_judge/not_calibratable', async () => {
    await stopped(authoredPack({ corpus: null }), {
      state: 'needs_judge',
      code: 'not_calibratable',
    });
  });
  it('a corpus without the judged unit is needs_judge/not_calibratable', async () => {
    await stopped(authoredPack({ corpusUnit: 'other-unit' }), {
      state: 'needs_judge',
      code: 'not_calibratable',
    });
  });
  it('a corpus missing a base kind is needs_judge/corpus_invalid', async () => {
    await stopped(authoredPack({ kinds: ['ideal'] }), {
      state: 'needs_judge',
      code: 'corpus_invalid',
    });
  });

  it('a human-authored pack is needs_judge/author_family_unavailable', async () => {
    await stopped(withGenerator(BASE, { kind: 'human', family: null, model: null }), {
      state: 'needs_judge',
      code: 'author_family_unavailable',
    });
  });
  it('a model generator with a non-canonical family is needs_judge/author_family_unavailable', async () => {
    await stopped(withGenerator(BASE, { kind: 'model', family: 'not-a-family', model: 'm' }), {
      state: 'needs_judge',
      code: 'author_family_unavailable',
    });
  });
  it('a pack authored by the judge family alibaba is needs_judge/identity_refused', async () => {
    await stopped(withGenerator(BASE, { kind: 'model', family: 'alibaba', model: 'qwen' }), {
      state: 'needs_judge',
      code: 'identity_refused',
    });
  });

  it('an unknown served model is needs_judge/contestant_unknown', async () => {
    await stopped(
      BASE,
      { state: 'needs_judge', code: 'contestant_unknown' },
      { servedModel: 'mystery-model-9' },
    );
  });
  it('a null served model is needs_judge/contestant_unknown', async () => {
    await stopped(
      BASE,
      { state: 'needs_judge', code: 'contestant_unknown' },
      { servedModel: null },
    );
  });

  it('a unit that grades final without a judge is not_applicable and reads nothing', async () => {
    const mech = mechanicalPack(BASE);
    const w = await world([mech]);
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const plain = await w.plain();
    const { result, reads } = await w.judged([a, b, ...calibrationRows()], { judge: idsOf(a, b) });
    expect(plain.grade.status).not.toBe('not_run');
    expect(result.judged).toEqual({ state: 'not_applicable' });
    expect(reads).toEqual({ byId: [], bySlot: [] });
    expect(result.gradeIdentity).toBe(plain.gradeIdentity);
    expect(canonicalJson(result.grade)).toBe(canonicalJson(plain.grade));
  });

  describe('ids', () => {
    const malformed = async (position: 0 | 1) => {
      const w = await world();
      const [a, b] = kit.candidates(w.runId, IDEAL);
      const plain = await w.plain();
      const ids: [string, string] = [a.id, b.id];
      ids[position] = 'not-a-uuid';
      const { result, reads } = await w.judged([a, b, ...calibrationRows()], {
        judge: { observationIds: ids },
      });
      expect(result.judged).toEqual({ state: 'needs_judge', code: 'observation_missing' });
      expect(reads).toEqual({ byId: [], bySlot: [] });
      expect(result.gradeIdentity).toBe(plain.gradeIdentity);
      expect(canonicalJson(result.grade)).toBe(canonicalJson(plain.grade));
    };
    it('a non-uuid first id is needs_judge/observation_missing with no reads', () => malformed(0));
    it('a non-uuid second id is needs_judge/observation_missing with no reads', () => malformed(1));
    it('an unknown run id is refused with the code plain replay refuses with', async () => {
      const w = await world();
      const [a, b] = kit.candidates(w.runId, IDEAL);
      const unknown = randomUUID();
      const refusal = (p: Promise<unknown>) =>
        p.then(
          () => null,
          (err: unknown) => (err instanceof ReplayRefusal ? err.code : err),
        );
      const plainCode = await refusal(
        replayRun(w.deps, { runId: unknown, graderVersion: GRADER_VERSION }),
      );
      const port = rowsPort([a, b, ...calibrationRows()]);
      const judgedCode = await refusal(
        replayJudgedRun(
          { ...w.deps, judged: { rows: port.port, judgeOptions: SMALL } },
          { runId: unknown, graderVersion: GRADER_VERSION, judge: idsOf(a, b) },
        ),
      );
      expect(plainCode).toBe('run_missing');
      expect(judgedCode).toBe(plainCode);
    });
  });

  it('rows named in reverse order give the same grade, grade identity and replay identity', async () => {
    const votes = with_(IDEAL, { 'crit-a': 'unclear' });
    const first = await world();
    const [a, b] = kit.candidates(first.runId, IDEAL, votes);
    const forward = await first.judged([a, b, ...calibrationRows()], { judge: idsOf(a, b) });
    const second = await world();
    const [c, d] = kit.candidates(second.runId, IDEAL, votes);
    c.id = a.id;
    d.id = b.id;
    const reversed = await second.judged([c, d, ...calibrationRows()], {
      judge: { observationIds: [d.id, c.id] },
    });
    expect(forward.result.judged).toEqual({ state: 'combined' });
    expect(reversed.result.judged).toEqual({ state: 'combined' });
    expect(reversed.result.gradeIdentity).toBe(forward.result.gradeIdentity);
    expect(canonicalJson(reversed.result.grade)).toBe(canonicalJson(forward.result.grade));
    expect(second.appended().at(-1)!.replayIdentity).toBe(first.appended().at(-1)!.replayIdentity);
  });
});

describe('judged replay: replay twice', () => {
  it('is unchanged the second time with the rows served later in time', async () => {
    const first = await combine(IDEAL);
    const later = first.rows.map(retimed);
    const second = await first.w.judged(later, { judge: idsOf(first.rowA, first.rowB) });
    expect(first.result.status).toBe('appended');
    expect(second.result.status).toBe('unchanged');
    expect(second.result.gradeIdentity).toBe(first.result.gradeIdentity);
    expect(canonicalJson(second.result.grade)).toBe(canonicalJson(first.result.grade));
    expect(first.w.appended()).toHaveLength(1);
  });
});

describe('judged replay: weights-only correction', () => {
  it('re-grades under the new key from the same votes and the same calibration', async () => {
    const w = await world([BASE, WEIGHT]);
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const rows = [a, b, ...calibrationRows()];
    const first = await w.judged(rows, { judge: idsOf(a, b) });
    const second = await w.judged(rows, {
      judge: idsOf(a, b),
      keyHash: WEIGHT.manifest.keyHash,
    });
    expect(WEIGHT.manifest.keyHash).not.toBe(BASE.manifest.keyHash);
    expect(first.result.judged.state).toBe('combined');
    expect(second.result.judged.state).toBe('combined');
    expect(second.result.status).toBe('appended');
    const [one, two] = w.appended();
    expect(two!.keyHash).toBe(WEIGHT.manifest.keyHash);
    expect(two!.supersedes).toEqual({
      runId: w.runId,
      graderVersion: GRADER_VERSION,
      keyHash: BASE.manifest.keyHash,
      replayIdentity: first.result.gradeIdentity,
    });
    const before = judgedOf(one!.grade);
    const after = judgedOf(two!.grade);
    expect(after.observationIds).toEqual(before.observationIds);
    expect(after.verdictSetSha256).toBe(before.verdictSetSha256);
    expect(after.calibration.key).toBe(before.calibration.key);
    expect(after.calibration.provenanceKeyHash).toBe(WEIGHT.manifest.keyHash);
    expect(second.reads.byId).toEqual([a.id, b.id]);
    expect(second.reads.bySlot).toHaveLength(14);
  });
});

describe('judged replay: semantic corrections need a new judgement', () => {
  const run = async (
    packs: Pack[],
    mutate?: (a: JudgeObservationRow, b: JudgeObservationRow) => void,
    answer?: unknown,
  ) => {
    const w = await world(packs, answer);
    const [a, b] = kit.candidates(w.runId, IDEAL);
    mutate?.(a, b);
    const plain = await w.plain(packs[1]?.manifest.keyHash);
    const { result } = await w.judged([a, b, ...calibrationRows()], {
      judge: idsOf(a, b),
      ...(packs[1] ? { keyHash: packs[1].manifest.keyHash } : {}),
    });
    expect(result.judged.state).toBe('rejudge_required');
    expect(result.grade).toMatchObject({ status: 'not_run', score: null });
    expect(result.gradeIdentity).toBe(plain.gradeIdentity);
    expect(canonicalJson(result.grade)).toBe(canonicalJson(plain.grade));
    return result.judged;
  };
  it('fact text', async () => {
    const changed = authoredPack({ facts: { 'crit-a': 'The summary states a different fact' } });
    expect(await run([BASE, changed])).toEqual({
      state: 'rejudge_required',
      code: 'calibration_mismatch',
    });
  });
  it('polarity', async () => {
    const changed = authoredPack({ penalties: ['crit-c'] });
    expect((await run([BASE, changed])).code).toBe('calibration_mismatch');
  });
  it('grounding', async () => {
    const changed = groundingVariant(BASE);
    expect(changed.manifest.keyHash).not.toBe(BASE.manifest.keyHash);
    expect((await run([BASE, changed])).code).toBe('calibration_mismatch');
  });
  it('excerpt', async () => {
    const other = {
      ...ANSWER,
      rationale: 'ident_crit_a and ident_crit_b and ident_crit_c present',
    };
    expect((await run([BASE], undefined, other)).code).toBe('prompt_changed');
  });
  it('rubric version', async () => {
    const out = await run([BASE], (a, b) => {
      a.request.rubricVersion = 'older-rubric';
      b.request.rubricVersion = 'older-rubric';
    });
    expect(out.code).toBe('prompt_changed');
  });
});

describe('judged replay: refusals', () => {
  const refused = async (
    mutate: (a: JudgeObservationRow, b: JudgeObservationRow, cal: JudgeObservationRow[]) => void,
  ) => {
    const w = await world();
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const cal = calibrationRows();
    mutate(a, b, cal);
    const { result } = await w.judged([a, b, ...cal], { judge: idsOf(a, b) });
    expect(result.grade).toMatchObject({ status: 'not_run', score: null });
    return result.judged;
  };
  it('an unqualified calibration is needs_judge/unqualified', async () => {
    const out = await refused((_a, _b, cal) => {
      for (const v of cal.find((r) => r.controlId === 'ctl-ideal' && r.factOrder === 'seeded')!
        .result!.votes!)
        v.verdict = 'unclear';
    });
    expect(out).toEqual({ state: 'needs_judge', code: 'unqualified' });
  });
  it('rows declared under another key are rejudge_required/calibration_mismatch', async () => {
    const out = await refused((a, b) => {
      a.calibrationIdentity = h('another-key');
      b.calibrationIdentity = h('another-key');
    });
    expect(out).toEqual({ state: 'rejudge_required', code: 'calibration_mismatch' });
  });
  it('a reversed row is needs_judge/observations_invalid', async () => {
    const out = await refused((a) => {
      a.factOrder = 'reversed';
    });
    expect(out).toEqual({ state: 'needs_judge', code: 'observations_invalid' });
  });
  it('a row of another run is needs_judge/observations_invalid', async () => {
    const out = await refused((_a, b) => {
      b.targetRunId = randomUUID();
    });
    expect(out).toEqual({ state: 'needs_judge', code: 'observations_invalid' });
  });
  it('rows with different request bytes are needs_judge/observations_invalid', async () => {
    const out = await refused((_a, b) => {
      b.request.excerptVersion = 'excerpt-2';
    });
    expect(out).toEqual({ state: 'needs_judge', code: 'observations_invalid' });
  });
});

describe('judged replay: identity and stored bytes', () => {
  const asBase = (
    rows: JudgeObservationRow[],
    base: [JudgeObservationRow, JudgeObservationRow],
  ) => {
    rows[0]!.id = base[0].id;
    rows[1]!.id = base[1].id;
  };
  const identityOf = async (
    mutate?: (rows: [JudgeObservationRow, JudgeObservationRow]) => void,
    k: JudgedKit = kit,
    seed?: string,
    base?: [JudgeObservationRow, JudgeObservationRow],
  ) => {
    const w = await world();
    const pair = k.candidates(w.runId, IDEAL, IDEAL, seed);
    if (base) asBase(pair, base);
    mutate?.(pair);
    const { result } = await w.judged([...pair, ...[...k.calibration.values()]], {
      judge: idsOf(pair[0], pair[1]),
    });
    expect(result.judged.state).toBe('combined');
    return { identity: result.gradeIdentity, pair };
  };
  it('differs with the judge configuration, the seed and the vote pair, not otherwise', async () => {
    const base = await identityOf();
    const again = await identityOf(undefined, kit, undefined, base.pair);
    expect(again.identity).toBe(base.identity);
    const other = buildKit(BASE, ANSWER, judgeConfig({ cliVersion: '2.0.0' }));
    const config = await identityOf(undefined, other, undefined, base.pair);
    expect(config.identity).not.toBe(base.identity);
    const seed = await identityOf(undefined, kit, 'seed-2', base.pair);
    expect(seed.identity).not.toBe(base.identity);
    const flipped = await identityOf(
      ([a, b]) => {
        for (const row of [a, b])
          for (const v of row.result!.votes!)
            v.verdict = v.verdict === 'established' ? 'unclear' : v.verdict;
      },
      kit,
      undefined,
      base.pair,
    );
    expect(flipped.identity).not.toBe(base.identity);
  });
  it('judgedGradeIdentity changes with the reduction version and the reduction policy', async () => {
    const { result } = await combine(IDEAL);
    const evidence = judgedOf(result.grade);
    const base = judgedGradeIdentity('grade-identity', evidence);
    expect(judgedGradeIdentity('grade-identity', structuredClone(evidence))).toBe(base);
    expect(judgedGradeIdentity('other', evidence)).not.toBe(base);
    expect(
      judgedGradeIdentity('grade-identity', { ...evidence, reductionVersion: 'next' }),
    ).not.toBe(base);
    expect(
      judgedGradeIdentity('grade-identity', {
        ...evidence,
        reductionPolicy: { ...evidence.reductionPolicy, disagreement: 'first' } as never,
      }),
    ).not.toBe(base);
  });
  it('the stored grade carries both observations in repeat order, the calibration and the reduction', async () => {
    const w = await world();
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const { result } = await w.judged([a, b, ...calibrationRows()], {
      judge: { observationIds: [b.id, a.id] },
    });
    expect(result.judged.state).toBe('combined');
    const stored = w.appended().at(-1)!;
    const judged = judgedOf(stored.grade);
    expect(judged.observationIds).toEqual([a.id, b.id]);
    expect(judged.calibration).toMatchObject({
      key: kit.qualificationKey,
      provenanceKeyHash: BASE.manifest.keyHash,
      requests: 14,
      pass: true,
    });
    expect(typeof judged.reductionVersion).toBe('string');
    expect(judged.reductionVersion.length).toBeGreaterThan(0);
    expect(canonicalJson(stored.grade)).toBe(canonicalJson(result.grade));
  });
});

describe('judged replay: calibration experiment', () => {
  it('reads the calibration rows from the given experiment', async () => {
    const experiment = randomUUID();
    const w = await world();
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const cal = calibrationRows().map((r) => ({ ...r, experimentId: experiment }));
    const rows = [a, b, ...cal];
    const ok = await w.judged(rows, {
      judge: { ...idsOf(a, b), calibrationExperimentId: experiment },
    });
    expect(ok.result.judged).toEqual({ state: 'combined' });
    expect(ok.reads.bySlot).toHaveLength(14);
    for (const [experimentId, slotId] of ok.reads.bySlot) {
      expect(experimentId).toBe(experiment);
      expect(kit.calibration.has(slotId)).toBe(true);
    }
    const w2 = await world();
    const [c, d] = kit.candidates(w2.runId, IDEAL);
    const without = await w2.judged([c, d, ...cal], { judge: idsOf(c, d) });
    expect(without.result.judged).toEqual({ state: 'needs_judge', code: 'unqualified' });
    expect(without.reads.bySlot.every(([e]) => e === kit.experimentId)).toBe(true);
  });
  it('an invalid experiment id is needs_judge/calibration_unreadable', async () => {
    const w = await world();
    const [a, b] = kit.candidates(w.runId, IDEAL);
    const { result, reads } = await w.judged([a, b, ...calibrationRows()], {
      judge: { ...idsOf(a, b), calibrationExperimentId: 'not-a-uuid' },
    });
    expect(result.judged).toEqual({ state: 'needs_judge', code: 'calibration_unreadable' });
    expect(reads.bySlot).toEqual([]);
  });
});

describe('judged replay: zero calls', () => {
  const forbidden =
    /(^|\/)(judge-exec|judge-admission|judge-calibration|judge-request|credential-broker|exec-core)\.[jt]s$/;
  const specsOf = (text: string) => {
    const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
    const specs: string[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        specs.push(node.moduleSpecifier.text);
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0])
      )
        specs.push(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return specs;
  };
  const closure = async (entries: string[]) => {
    const seen = new Set<string>();
    const reached: string[] = [];
    const queue = [...entries];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      reached.push(file);
      const text = await readFile(file, 'utf8');
      for (const spec of specsOf(text))
        if (spec.startsWith('.'))
          queue.push(path.resolve(path.dirname(file), spec).replace(/\.js$/, '.ts'));
    }
    return reached;
  };
  it('the relative import closure of replay.ts and grade.ts reaches no executor, broker or judge dispatcher', async () => {
    const dir = path.join(__dirname, '../src/benchmark');
    const reached = await closure([
      path.join(dir, 'replay.ts'),
      path.join(dir, 'grade.ts'),
      path.join(dir, 'replay-routing.ts'),
    ]);
    expect(reached.length).toBeGreaterThan(5);
    expect(reached.filter((f) => forbidden.test(f))).toEqual([]);
  });
  it('negative: the scan follows a chain to a forbidden file and refuses an unreadable one', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'judged-scan-'));
    try {
      await writeFile(path.join(dir, 'a.ts'), "import { b } from './b.js';\nexport const a = b;\n");
      await writeFile(
        path.join(dir, 'b.ts'),
        "export { x } from './judge-exec.js';\nexport const b = 1;\n",
      );
      await writeFile(path.join(dir, 'judge-exec.ts'), 'export const x = 1;\n');
      const reached = await closure([path.join(dir, 'a.ts')]);
      expect(reached.filter((f) => forbidden.test(f))).toEqual([path.join(dir, 'judge-exec.ts')]);
      await writeFile(path.join(dir, 'c.ts'), "import './missing.js';\n");
      await expect(closure([path.join(dir, 'c.ts')])).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(forbidden.test('/x/src/queues/cli-exec/exec-core.ts')).toBe(true);
    expect(forbidden.test('/x/src/benchmark/judge-store-port.ts')).toBe(false);
  });
  it('the worker re-export of calibrationSlotId is the module function', () => {
    const sample = [h('key'), 'ctl-ideal', 'seeded'] as const;
    expect(workerSlotId(...sample)).toBe(calibrationSlotId(...sample));
    expect(workerSlotId(sample[0], 'ctl-empty', 'reversed')).toBe(
      calibrationSlotId(sample[0], 'ctl-empty', 'reversed'),
    );
  });
  afterAll(() => {
    expect(execCoreCalls.n).toBe(0);
  });
});
