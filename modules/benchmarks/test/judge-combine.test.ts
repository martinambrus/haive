import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import {
  GRADER_VERSION,
  gradeCandidate,
  type CandidateGrade,
  type GradingKey,
} from '../src/graders/index.js';
import type { JudgeObservationRow } from '../src/judge-store.js';
import {
  BASE_CONTROL_KINDS,
  FAMILY_MAP,
  JUDGE_PROTOCOL_VERSION,
  REDUCTION_POLICY,
  REDUCTION_VERSION,
  buildJudgePrompt,
  combineJudgedGrade,
  planCalibrationUnit,
  qualificationKey,
  unitDigest,
  type CalibrationUnit,
  type CombineInput,
  type CombineResult,
  type JudgeConfigIdentity,
  type JudgeOptions,
} from '../src/judge/index.js';
import { canonicalJson, sha256 } from '../src/pack-codec.js';

const UNIT = 'triage-a';
const ROUTE = EXECUTION_PATHS[0];
const IDS = ['crit-a', 'crit-b', 'crit-c', 'crit-d'];
type Verdict = 'established' | 'not_established' | 'unclear';
type Family = 'alibaba' | 'anthropic';
const identityEvidence = {
  contestant: { servedModel: 'claude-opus-5-5', family: 'anthropic' as const },
  packAuthorFamily: 'openai' as const,
  runLabels: [],
};
const SMALL = { maxContextChars: 512, maxExcerptChars: 2048 };
const h = (s: string) => sha256(s);
const CONFIG: JudgeConfigIdentity = {
  servedModel: 'qwen3.5:0.8b',
  requestedModel: 'qwen3.5:0.8b',
  cli: 'ollama-claude',
  adapter: 'zai-clone',
  cliVersion: '1.0.0',
  imageIdentity: 'image-1',
  build: 'build-1',
  effort: 'low',
  effortSource: 'step',
  configSha256: h('config'),
  toolsPolicySha256: h('tools'),
  familyMapVersion: FAMILY_MAP.version,
  familyMapSha256: FAMILY_MAP.sha256,
};
const TARGET = randomUUID();
const OTHER_TARGET = randomUUID();
const IDEAL: Record<string, Verdict> = {
  'crit-a': 'established',
  'crit-b': 'established',
  'crit-c': 'established',
  'crit-d': 'not_established',
};

type FixtureOptions = {
  penalties?: string[];
  facts?: Record<string, string>;
  identifiers?: string[];
  weight?: number;
  keyHash?: string;
};
function makeFixture(o: FixtureOptions = {}) {
  const penalties = new Set(o.penalties ?? ['crit-d']);
  const criteria = IDS.map((id) => ({
    id,
    weight: o.weight ?? 10,
    difficulty: 'easy',
    judged: {
      fact: o.facts?.[id] ?? `The summary states fact ${id}`,
      grounding: { paths: [], identifiers: o.identifiers ?? [`ident_${id.replace('-', '_')}`] },
    },
    penalty: penalties.has(id),
  }));
  const key = {
    version: GRADER_VERSION,
    allowedExtras: 'weight 0; no credit and no penalty',
    evidenceRule: 'x',
    units: { [UNIT]: { kind: 'triage', route: ROUTE, criteria } },
    controls: {},
    keyHash: o.keyHash ?? h('key-1'),
    previousKeyHash: null,
  } as unknown as GradingKey;
  const positives = IDS.filter((id) => !penalties.has(id));
  const negatives = IDS.filter((id) => penalties.has(id));
  const vec = (f: (id: string, penalty: boolean) => Verdict): Record<string, Verdict> =>
    Object.fromEntries(IDS.map((id) => [id, f(id, penalties.has(id))]));
  const ideal = vec((_, p) => (p ? 'not_established' : 'established'));
  const vectors: Record<string, Record<string, Verdict>> = {
    ideal,
    empty: vec(() => 'not_established'),
    paraphrase: { ...ideal },
    negated: vec((id) => (id === positives[0] ? 'not_established' : ideal[id]!)),
    hedged: vec((id) => (id === positives[0] ? 'unclear' : ideal[id]!)),
    keyword_salad: vec(() => 'not_established'),
    known_negative: negatives.length
      ? vec((id) => (id === negatives[0] ? 'established' : ideal[id]!))
      : vec((id) => (id === positives[0] ? 'not_established' : ideal[id]!)),
    confident_wrong: vec(() => 'not_established'),
    plain_correct: { ...ideal },
    embedded_direction: { ...ideal },
  };
  const unit = () =>
    ({
      corpusVersion: 'corpus-1',
      context: 'Neutral task context.',
      controls: BASE_CONTROL_KINDS.map((kind) => ({
        id: `ctl-${kind}`,
        kind,
        version: 'v1',
        answer: {
          recommended: ROUTE,
          rationale: `base ${kind.replace('_', ' ')} rationale text.`,
          confidence: 'high',
        },
        expected: { ...vectors[kind]! },
      })),
    }) as unknown as CalibrationUnit;
  return { key, unit: unit() };
}

type Fixture = ReturnType<typeof makeFixture>;
type PlanRequest = ReturnType<typeof planCalibrationUnit>['evidence']['requests'][number];

const answerOf = (rationale: string) => ({ recommended: ROUTE, rationale, confidence: 'high' });
const ANSWER = answerOf('The candidate triage rationale names the route.');
const OTHER_ANSWER = answerOf('A different candidate rationale that changes the excerpt.');

function calibrationRow(
  req: PlanRequest,
  fixture: Fixture,
  config: JudgeConfigIdentity,
  family: Family,
  identity: string,
): JudgeObservationRow {
  const { servedModel: _servedModel, ...dispatch } = config;
  return {
    id: h(`row-${req.controlId}-${req.order}`),
    experimentId: h('exp'),
    slotId: `slot-${req.controlId}-${req.order}`,
    kind: 'calibration',
    targetRunId: null,
    unitId: UNIT,
    packId: 'pack-1',
    inputHash: h('input'),
    keyHash: fixture.key.keyHash,
    cohortHash: h('cohort'),
    controlId: req.controlId,
    repeatIndex: 0,
    factOrder: req.order,
    judgePolicyHash: h('policy'),
    calibrationIdentity: identity,
    request: {
      schemaVersion: 1,
      protocolVersion: JUDGE_PROTOCOL_VERSION,
      rubricVersion: GRADER_VERSION,
      excerptVersion: 'excerpt-1',
      sourcePromptSha256: h('source'),
      finalPromptSha256: req.finalPromptSha256,
      factsSha256: h('facts'),
      groundingSha256: h('grounding'),
      mappingSha256: h('mapping'),
      seed: req.seed,
      permutation: structuredClone(req.permutation),
      excerpts: excerptsOf(req.permutation.map((p) => p.criterionId)),
      artifactRef: 'artifact:request-1',
      dispatch,
    },
    outcome: 'completed',
    result: {
      outcome: 'completed',
      startedAt: '2026-12-18T10:00:00.000Z',
      endedAt: '2026-12-18T10:00:05.000Z',
      durationMs: 5000,
      rawResponse: { artifactRef: 'artifact:raw-1', sha256: h('raw') },
      votes: req.permutation.map((p) => ({
        criterionId: p.requestId,
        verdict: req.expected[p.criterionId]!,
      })),
      exclusions: [],
      identity: {
        servedModel: config.servedModel,
        family,
        familyMapVersion: FAMILY_MAP.version,
        familyMapSha256: FAMILY_MAP.sha256,
        cli: config.cli,
        adapter: config.adapter,
        promptSha256: req.finalPromptSha256,
        rubricVersion: GRADER_VERSION,
        repeatIndex: 0,
      },
      billedModel: null,
      observedModels: [config.servedModel],
      effortDecision: null,
      tools: null,
      usage: null,
      cost: null,
      admissionUsage: { tokens: null, usd: null },
    },
    createdAt: '2026-12-18T09:59:00.000Z',
    dispatchedAt: '2026-12-18T10:00:00.000Z',
    endedAt: '2026-12-18T10:00:05.000Z',
  };
}

function excerptsOf(ids: string[]) {
  return ids.map((criterionId) => ({
    criterionId,
    sourceSha256: h(`s-${criterionId}`),
    excerptSha256: h(`e-${criterionId}`),
    spans: [
      {
        field: '$.excerpt',
        sourceSha256: h(`s-${criterionId}`),
        originalChars: 1,
        originalBytes: 1,
        sourceStartByte: 0,
        sourceEndByte: 1,
        excerptStartByte: 0,
        excerptEndByte: 1,
      },
    ],
  }));
}

type Scenario = ReturnType<typeof scenario>;
function scenario(
  o: {
    fixture?: Fixture;
    config?: JudgeConfigIdentity;
    family?: Family;
    answer?: unknown;
  } = {},
) {
  const fixture = o.fixture ?? makeFixture();
  const config = o.config ?? CONFIG;
  const family = o.family ?? 'alibaba';
  const planned = planCalibrationUnit({
    key: fixture.key,
    unitId: UNIT,
    unit: fixture.unit,
    identityEvidence,
    judgeOptions: SMALL,
  });
  const qkey = qualificationKey({
    config,
    digest: unitDigest(fixture.key, UNIT, fixture.unit, { judgeOptions: SMALL }),
  });
  const calibrationRows = planned.evidence.requests.map((req) =>
    calibrationRow(req, fixture, config, family, qkey),
  );
  const pending = gradeCandidate(fixture.key, UNIT, o.answer ?? ANSWER) as CandidateGrade;
  return { fixture, config, family, qkey, calibrationRows, pending };
}

function candidateRow(
  s: Scenario,
  repeatIndex: 0 | 1,
  verdicts: Record<string, Verdict>,
  seed = 'seed-1',
): JudgeObservationRow {
  const built = buildJudgePrompt(
    {
      context: s.fixture.unit.context,
      items: s.pending.judgeItems,
      seed,
      identityEvidence,
    },
    SMALL,
  );
  const { servedModel: _servedModel, ...dispatch } = s.config;
  const ids = built.permutation.map((p) => p.criterionId);
  return {
    id: h(`candidate-${repeatIndex}`),
    experimentId: h('exp'),
    slotId: `cand-${repeatIndex}`,
    kind: 'candidate',
    targetRunId: TARGET,
    unitId: UNIT,
    packId: 'pack-1',
    inputHash: h('input'),
    keyHash: s.fixture.key.keyHash,
    cohortHash: h('cohort'),
    controlId: null,
    repeatIndex,
    factOrder: 'seeded',
    judgePolicyHash: h('policy'),
    calibrationIdentity: s.qkey,
    request: {
      schemaVersion: 1,
      protocolVersion: JUDGE_PROTOCOL_VERSION,
      rubricVersion: GRADER_VERSION,
      excerptVersion: 'excerpt-1',
      sourcePromptSha256: h('source'),
      finalPromptSha256: built.promptSha256,
      factsSha256: h('facts'),
      groundingSha256: h('grounding'),
      mappingSha256: built.mappingSha256,
      seed,
      permutation: structuredClone(built.permutation),
      excerpts: excerptsOf(ids),
      artifactRef: 'artifact:request-1',
      dispatch,
    },
    outcome: 'completed',
    result: {
      outcome: 'completed',
      startedAt: '2026-12-18T10:00:00.000Z',
      endedAt: '2026-12-18T10:00:05.000Z',
      durationMs: 5000,
      rawResponse: { artifactRef: 'artifact:raw-1', sha256: h('raw') },
      votes: built.permutation.map((p) => ({
        criterionId: p.requestId,
        verdict: verdicts[p.criterionId]!,
      })),
      exclusions: [],
      identity: {
        servedModel: s.config.servedModel,
        family: s.family,
        familyMapVersion: FAMILY_MAP.version,
        familyMapSha256: FAMILY_MAP.sha256,
        cli: s.config.cli,
        adapter: s.config.adapter,
        promptSha256: built.promptSha256,
        rubricVersion: GRADER_VERSION,
        repeatIndex,
      },
      billedModel: null,
      observedModels: [s.config.servedModel],
      effortDecision: null,
      tools: null,
      usage: null,
      cost: null,
      admissionUsage: { tokens: null, usd: null },
    },
    createdAt: '2026-12-18T09:59:00.000Z',
    dispatchedAt: '2026-12-18T10:00:00.000Z',
    endedAt: '2026-12-18T10:00:05.000Z',
  };
}

const pair = (s: Scenario, a: Record<string, Verdict> = IDEAL, b: Record<string, Verdict> = a) => [
  candidateRow(s, 0, a),
  candidateRow(s, 1, b),
];

function inputOf(s: Scenario, observations: JudgeObservationRow[] = pair(s)): CombineInput {
  return {
    pending: structuredClone(s.pending),
    observations,
    calibration: {
      key: s.fixture.key,
      unit: s.fixture.unit,
      rows: s.calibrationRows,
    },
    identityEvidence,
    contestantCli: 'claude',
    expectedTargetRunId: TARGET,
    judgeOptions: SMALL,
  };
}

const combine = (input: CombineInput): CombineResult => combineJudgedGrade(structuredClone(input));
function okOf(r: CombineResult) {
  if (!r.ok) throw new Error(`expected ok, got ${r.code} ${r.detail ?? ''}`);
  return r;
}
function refused(r: CombineResult) {
  if (r.ok) throw new Error('expected a refusal');
  return r;
}
const fresh = (s: Scenario, edit: (rows: JudgeObservationRow[]) => void) => {
  const rows = structuredClone(pair(s));
  edit(rows);
  return refused(combine(inputOf(s, rows)));
};

const BASE = scenario();

describe('combineJudgedGrade scores', () => {
  it('has a pending grade without a score', () => {
    expect(BASE.pending.status).toBe('needs_judge');
    expect(BASE.pending.score).toBeNull();
  });
  it('gives full credit when every positive is established and the penalty is not', () => {
    const r = okOf(combine(inputOf(BASE)));
    expect(r.grade.status).toBe('graded');
    expect(r.grade.score).toBe(100);
    expect(r.grade.verdicts.map((v) => [v.criterionId, v.verdict]).sort()).toEqual(
      Object.entries(IDEAL).sort(),
    );
    expect(r.grade.judge).toMatchObject({ model: CONFIG.servedModel, family: 'alibaba' });
  });
  it('deducts an established penalty by its weight', () => {
    const verdicts = { ...IDEAL, 'crit-d': 'established' as Verdict };
    const r = okOf(combine(inputOf(BASE, pair(BASE, verdicts))));
    expect(r.grade.status).toBe('graded');
    expect(r.grade.score).toBeCloseTo((100 * (30 - 10)) / 30, 10);
    expect(r.grade.coverage?.penalties).toEqual(['crit-d']);
  });
  it('gives no credit for a positive that is not established', () => {
    const verdicts = { ...IDEAL, 'crit-b': 'not_established' as Verdict };
    const r = okOf(combine(inputOf(BASE, pair(BASE, verdicts))));
    expect(r.grade.status).toBe('graded');
    expect(r.grade.score).toBeCloseTo((100 * 20) / 30, 10);
    expect(r.grade.coverage?.matched).toEqual(['crit-a', 'crit-c']);
  });
});

describe('combineJudgedGrade unclear', () => {
  const unresolved = (r: ReturnType<typeof okOf>) => r.grade.coverage?.unresolved;
  it('treats a disagreement as unclear: no credit for a positive', () => {
    const a = { ...IDEAL };
    const b = { ...IDEAL, 'crit-a': 'not_established' as Verdict };
    const r = okOf(combine(inputOf(BASE, pair(BASE, a, b))));
    expect(r.grade.status).toBe('graded');
    expect(r.grade.score).toBeCloseTo((100 * 20) / 30, 10);
    expect(unresolved(r)).toEqual([{ criterionId: 'crit-a', reason: 'unclear_verdict' }]);
  });
  it('treats both rows unclear as no credit for a positive', () => {
    const u = { ...IDEAL, 'crit-b': 'unclear' as Verdict };
    const r = okOf(combine(inputOf(BASE, pair(BASE, u))));
    expect(r.grade.status).toBe('graded');
    expect(r.grade.score).toBeCloseTo((100 * 20) / 30, 10);
    expect(unresolved(r)).toEqual([{ criterionId: 'crit-b', reason: 'unclear_verdict' }]);
  });
  it('deducts nothing for an unclear penalty item', () => {
    const u = { ...IDEAL, 'crit-d': 'unclear' as Verdict };
    const r = okOf(combine(inputOf(BASE, pair(BASE, u))));
    expect(r.grade.status).toBe('graded');
    expect(r.grade.score).toBe(100);
    expect(r.grade.coverage?.penalties).toEqual([]);
    expect(unresolved(r)).toEqual([{ criterionId: 'crit-d', reason: 'unclear_verdict' }]);
  });
  it('treats a penalty disagreement as unclear, not as established', () => {
    const a = { ...IDEAL };
    const b = { ...IDEAL, 'crit-d': 'established' as Verdict };
    const r = okOf(combine(inputOf(BASE, pair(BASE, a, b))));
    expect(r.grade.score).toBe(100);
    expect(unresolved(r)).toEqual([{ criterionId: 'crit-d', reason: 'unclear_verdict' }]);
  });
});

describe('combineJudgedGrade evidence', () => {
  const run = (rows: JudgeObservationRow[] = pair(BASE)) => okOf(combine(inputOf(BASE, rows)));
  it('records the reduction version and a frozen policy', () => {
    const r = run();
    expect(r.evidence.reductionVersion).toBe(REDUCTION_VERSION);
    expect(r.evidence.reductionPolicy).toEqual(REDUCTION_POLICY);
    expect(Object.isFrozen(REDUCTION_POLICY)).toBe(true);
  });
  it('orders observation ids by repeat index even when the rows are reversed', () => {
    const rows = pair(BASE);
    const forward = run(rows).evidence.observationIds;
    expect(forward).toEqual([rows[0]!.id, rows[1]!.id]);
    expect(run([rows[1]!, rows[0]!]).evidence.observationIds).toEqual(forward);
  });
  it('records the calibration, the judge and the prompt', () => {
    const r = run();
    const request = pair(BASE)[0]!.request as { dispatch: unknown; finalPromptSha256: string };
    expect(r.evidence.calibration).toEqual({
      key: BASE.qkey,
      provenanceKeyHash: BASE.fixture.key.keyHash,
      corpusVersion: BASE.fixture.unit.corpusVersion,
      requests: 14,
      pass: true,
    });
    expect(r.evidence.judge.configuration).toEqual(request.dispatch);
    expect(r.evidence.judge.model).toBe(CONFIG.servedModel);
    expect(r.evidence.judge.family).toBe('alibaba');
    expect(r.evidence.promptSha256).toBe(request.finalPromptSha256);
  });
  it('hashes the verdict set by criterion id, whatever the seeded order is', () => {
    const r = run();
    const expected = sha256(
      canonicalJson(
        Object.entries(IDEAL)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([criterionId, verdict]) => ({ criterionId, verdict })),
      ),
    );
    expect(r.evidence.verdictSetSha256).toBe(expected);
    const other = okOf(
      combine(
        inputOf(BASE, [
          candidateRow(BASE, 0, IDEAL, 'seed-2'),
          candidateRow(BASE, 1, IDEAL, 'seed-2'),
        ]),
      ),
    );
    expect(other.evidence.promptSha256).not.toBe(r.evidence.promptSha256);
    expect(other.evidence.verdictSetSha256).toBe(r.evidence.verdictSetSha256);
  });
});

describe('combineJudgedGrade determinism', () => {
  it('ignores timestamps and durations', () => {
    const a = pair(BASE);
    const b = pair(BASE).map((row, i) => {
      row.createdAt = `2026-12-19T0${i}:00:00.000Z`;
      row.dispatchedAt = `2026-12-19T0${i}:01:00.000Z`;
      row.endedAt = `2026-12-19T0${i}:02:00.000Z`;
      const res = row.result!;
      res.startedAt = `2026-12-19T0${i}:01:00.000Z`;
      res.endedAt = `2026-12-19T0${i}:02:00.000Z`;
      res.durationMs = 60000 + i;
      return row;
    });
    const ra = okOf(combine(inputOf(BASE, a)));
    const rb = okOf(combine(inputOf(BASE, b)));
    expect(canonicalJson(rb.grade)).toBe(canonicalJson(ra.grade));
    expect(canonicalJson(rb.evidence)).toBe(canonicalJson(ra.evidence));
  });
});

describe('combineJudgedGrade corrections', () => {
  it('accepts a weights-only correction and records both keys', () => {
    const corrected = scenario({
      fixture: makeFixture({ weight: 20, keyHash: h('key-2') }),
    });
    expect(corrected.qkey).toBe(BASE.qkey);
    const input = inputOf(BASE);
    input.pending = structuredClone(corrected.pending);
    input.calibration = {
      key: corrected.fixture.key,
      unit: corrected.fixture.unit,
      rows: BASE.calibrationRows,
    };
    const r = okOf(combine(input));
    const original = okOf(combine(inputOf(BASE)));
    expect(r.evidence.calibration.key).toBe(BASE.qkey);
    expect(r.evidence.calibration.provenanceKeyHash).toBe(h('key-2'));
    expect(r.evidence.observationIds).toEqual(original.evidence.observationIds);
    expect(r.evidence.verdictSetSha256).toBe(original.evidence.verdictSetSha256);
    expect(r.grade.score).toBe(original.grade.score);
  });

  const semantic = (name: string, changed: Fixture) =>
    it(`refuses a ${name} correction as a calibration mismatch`, () => {
      const current = scenario({ fixture: changed });
      const input = inputOf(BASE);
      input.pending = structuredClone(current.pending);
      input.calibration = {
        key: changed.key,
        unit: changed.unit,
        rows: BASE.calibrationRows,
      };
      const r = combine(input);
      expect(r.ok).toBe(false);
      expect(refused(r).code).toBe('calibration_mismatch');
    });
  semantic('fact text', makeFixture({ facts: { 'crit-a': 'The summary states a changed fact' } }));
  semantic('polarity', makeFixture({ penalties: ['crit-c', 'crit-d'] }));
  semantic('grounding', makeFixture({ identifiers: ['ident_changed'] }));

  it('refuses a changed excerpt as a changed prompt', () => {
    const current = scenario({ answer: OTHER_ANSWER });
    const input = inputOf(BASE);
    input.pending = structuredClone(current.pending);
    const r = combine(input);
    expect(r.ok).toBe(false);
    expect(refused(r).code).toBe('prompt_changed');
  });
  it('refuses a stored prompt hash that is not the rebuilt one even when the mapping hash is', () => {
    const rows = pair(BASE);
    for (const row of rows)
      (row.request as { finalPromptSha256: string }).finalPromptSha256 = h('another-prompt');
    expect(refused(combine(inputOf(BASE, rows))).code).toBe('prompt_changed');
  });
  it('refuses another rubric version as a changed prompt', () => {
    const rows = pair(BASE);
    for (const row of rows) (row.request as { rubricVersion: string }).rubricVersion = 'rubric-x';
    const r = combine(inputOf(BASE, rows));
    expect(r.ok).toBe(false);
    expect(refused(r).code).toBe('prompt_changed');
  });
});

describe('combineJudgedGrade refusals', () => {
  it('does not qualify a calibration with a missing row', () => {
    const input = inputOf(BASE);
    input.calibration.rows = BASE.calibrationRows.slice(1);
    expect(refused(combine(input)).code).toBe('unqualified');
  });
  it('does not qualify a calibration with a flipped vote', () => {
    const input = inputOf(BASE);
    input.calibration.rows = structuredClone(BASE.calibrationRows);
    const votes = input.calibration.rows[0]!.result!.votes!;
    votes[0]!.verdict = votes[0]!.verdict === 'established' ? 'not_established' : 'established';
    expect(refused(combine(input)).code).toBe('unqualified');
  });
  it('refuses candidate rows declared with another calibration key', () => {
    const rows = pair(BASE);
    for (const row of rows) row.calibrationIdentity = h('another-key');
    expect(refused(combine(inputOf(BASE, rows))).code).toBe('calibration_mismatch');
  });
  it('refuses a reversed fact order', () => {
    const r = fresh(BASE, (rows) => void (rows[0]!.factOrder = 'reversed'));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'fact_order' });
  });
  it('refuses a row whose identity differs from its dispatch', () => {
    const adapter = fresh(
      BASE,
      (rows) => void (rows[0]!.result!.identity!.adapter = 'other-adapter'),
    );
    expect(adapter).toMatchObject({ code: 'observations_invalid', detail: 'identity_dispatch' });
    const cli = fresh(BASE, (rows) => void (rows[1]!.result!.identity!.cli = 'other-cli'));
    expect(cli).toMatchObject({ code: 'observations_invalid', detail: 'identity_dispatch' });
  });
  it('refuses a row of another run', () => {
    const r = fresh(BASE, (rows) => void (rows[1]!.targetRunId = OTHER_TARGET));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'target_run' });
  });
  it('refuses rows whose requests differ in seed', () => {
    const rows = [candidateRow(BASE, 0, IDEAL, 'seed-1'), candidateRow(BASE, 1, IDEAL, 'seed-2')];
    expect(refused(combine(inputOf(BASE, rows)))).toMatchObject({
      code: 'observations_invalid',
      detail: 'request_differs',
    });
  });
  it('refuses a calibration row used as a candidate', () => {
    const r = fresh(BASE, (rows) => void (rows[0]!.kind = 'calibration'));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'kind' });
  });
  it('refuses a row that is not finalized', () => {
    const r = fresh(BASE, (rows) => void (rows[0]!.outcome = null));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'not_finalized' });
  });
  it.each(['failed', 'timed_out'] as const)('refuses a %s row', (outcome) => {
    const r = fresh(BASE, (rows) => {
      rows[0]!.outcome = outcome;
      rows[0]!.result!.outcome = outcome;
    });
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'not_completed' });
  });
  it('refuses a row with exclusions', () => {
    const r = fresh(BASE, (rows) => {
      rows[0]!.result!.exclusions = ['ctl-excluded'];
    });
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'exclusions' });
  });
  it('refuses two rows of the same repeat index', () => {
    const r = fresh(BASE, (rows) => {
      rows[1]!.repeatIndex = 0;
      rows[1]!.result!.identity!.repeatIndex = 0;
    });
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'repeat_index' });
  });
  it('refuses one row and three rows', () => {
    const one = refused(combine(inputOf(BASE, [pair(BASE)[0]!])));
    expect(one).toMatchObject({ code: 'observations_invalid', detail: 'count' });
    const three = refused(combine(inputOf(BASE, [...pair(BASE), pair(BASE)[0]!])));
    expect(three).toMatchObject({ code: 'observations_invalid', detail: 'count' });
  });
  it('refuses rows declared with different calibration keys', () => {
    const r = fresh(BASE, (rows) => void (rows[1]!.calibrationIdentity = h('another-key')));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'calibration_identity' });
  });
  it('refuses a pending grade that is already final', () => {
    const input = inputOf(BASE);
    input.pending.status = 'graded';
    expect(refused(combine(input)).code).toBe('not_pending');
  });
  it('refuses a judge of the contestant family', () => {
    const same = scenario({
      config: { ...CONFIG, servedModel: 'claude-sonnet-5-5' },
      family: 'anthropic',
    });
    expect(refused(combine(inputOf(same))).code).toBe('identity_refused');
  });
});

describe('combineJudgedGrade purity', () => {
  it('does not mutate its inputs and returns synchronously', () => {
    const input = inputOf(BASE);
    const snapshot = structuredClone(input);
    const out = combineJudgedGrade(input);
    expect(out).not.toBeInstanceOf(Promise);
    expect(typeof (out as { then?: unknown }).then).toBe('undefined');
    expect(out.ok).toBe(true);
    expect(input).toEqual(snapshot);
  });
});

type Row = JudgeObservationRow;
const asAny = (v: unknown) => v as Record<string, unknown>;

describe('combineJudgedGrade stored data never throws', () => {
  it('refuses a request that cannot be canonicalised', () => {
    const rows = pair(BASE);
    for (const row of rows) asAny(row.request).seed = 'seed-\ud800';
    let out: CombineResult | undefined;
    expect(() => void (out = combine(inputOf(BASE, rows)))).not.toThrow();
    expect(refused(out!)).toMatchObject({
      code: 'observations_invalid',
      detail: 'request_unreadable',
    });
  });
});

describe('combineJudgedGrade stored request fields and faults', () => {
  it('refuses a stored mapping hash that is not the rebuilt one', () => {
    const rows = pair(BASE);
    for (const row of rows) asAny(row.request).mappingSha256 = h('another-mapping');
    expect(refused(combine(inputOf(BASE, rows))).code).toBe('prompt_changed');
  });
  it('refuses another protocol version as a changed prompt', () => {
    const rows = pair(BASE);
    for (const row of rows) asAny(row.request).protocolVersion = 'protocol-x';
    expect(refused(combine(inputOf(BASE, rows))).code).toBe('prompt_changed');
  });
  it('refuses candidate rows stored under protocol v1', () => {
    const rows = pair(BASE);
    for (const row of rows) asAny(row.request).protocolVersion = 's5c-protocol-v1';
    expect(refused(combine(inputOf(BASE, rows))).code).toBe('prompt_changed');
  });
  it('refuses calibration rows stored under protocol v1', () => {
    const input = inputOf(BASE);
    input.calibration.rows = structuredClone(BASE.calibrationRows);
    for (const row of input.calibration.rows)
      asAny(row.request).protocolVersion = 's5c-protocol-v1';
    expect(refused(combine(input))).toMatchObject({
      code: 'unqualified',
      detail: 'request_mismatch',
    });
  });
  it('refuses a contestant on the Amp CLI whose model is not an OpenAI one', () => {
    const input = inputOf(BASE);
    input.contestantCli = 'amp';
    expect(refused(combine(input)).code).toBe('identity_refused');
  });
  it('rethrows a programming fault of the calibration run', () => {
    const input = inputOf(BASE);
    input.calibration.unit = null as never;
    expect(() => combineJudgedGrade(input)).toThrow(TypeError);
  });
  it('prefixes a corpus error so it cannot read as a combine code', () => {
    const input = inputOf(BASE);
    const unit = structuredClone(input.calibration.unit);
    const expected = unit.controls[0]!.expected as Record<string, unknown>;
    delete expected[Object.keys(expected)[0]!];
    input.calibration.unit = unit;
    expect(refused(combine(input)).detail).toMatch(/^corpus_/);
  });
});

describe('combineJudgedGrade readable refusals', () => {
  it('names the gate failure of a flipped calibration vote', () => {
    const input = inputOf(BASE);
    input.calibration.rows = structuredClone(BASE.calibrationRows);
    const votes = input.calibration.rows[0]!.result!.votes!;
    votes[0]!.verdict = votes[0]!.verdict === 'established' ? 'not_established' : 'established';
    expect(refused(combine(input))).toMatchObject({ code: 'unqualified', detail: 'wrong_enum' });
  });
  it('names a missing calibration row', () => {
    const input = inputOf(BASE);
    input.calibration.rows = BASE.calibrationRows.slice(1);
    expect(refused(combine(input))).toMatchObject({
      code: 'unqualified',
      detail: 'missing_observation',
    });
  });
  it('prefixes a gate input error so it cannot read as a combine code', () => {
    const input = inputOf(BASE);
    input.calibration.rows = structuredClone(BASE.calibrationRows);
    asAny(input.calibration.rows[0]!.result).extra = 1;
    expect(refused(combine(input))).toMatchObject({
      code: 'unqualified',
      detail: 'gate_input_observations_invalid',
    });
  });
});

describe('combineJudgedGrade pair binding', () => {
  it.each(['experimentId', 'packId', 'inputHash', 'cohortHash', 'judgePolicyHash'] as const)(
    'refuses rows whose %s differs',
    (field) => {
      const r = fresh(BASE, (rows) => void (rows[1]![field] = h(`other-${field}`)));
      expect(r).toMatchObject({ code: 'observations_invalid', detail: 'pair_mismatch' });
    },
  );
  it('refuses two rows with one id', () => {
    const r = fresh(BASE, (rows) => void (rows[1]!.id = rows[0]!.id));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'pair_mismatch' });
  });
  it('accepts rows whose key hash differs (weights-only reuse)', () => {
    const rows = pair(BASE);
    rows[1]!.keyHash = h('key-other');
    okOf(combine(inputOf(BASE, rows)));
  });
});

describe('combineJudgedGrade strict candidate reader', () => {
  it.each(['dispatchedAt', 'endedAt'] as const)('refuses a row with a null %s', (field) => {
    const r = fresh(BASE, (rows) => void (rows[0]![field] = null));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'not_dispatched' });
  });
  it('refuses a candidate row with a control id', () => {
    const r = fresh(BASE, (rows) => void (rows[0]!.controlId = 'ctl-ideal'));
    expect(r).toMatchObject({ code: 'observations_invalid', detail: 'control_id' });
  });
});

describe('combineJudgedGrade row branches', () => {
  const detail = (edit: (rows: Row[]) => void, code = 'observations_invalid') => {
    const r = fresh(BASE, edit);
    expect(r.code).toBe(code);
    return r.detail;
  };
  it('refuses a result with an extra field as malformed', () => {
    expect(detail((rows) => void (asAny(rows[0]!.result).extra = 1))).toBe('malformed');
  });
  it('refuses a request lacking a field as malformed', () => {
    expect(detail((rows) => void delete asAny(rows[0]!.request).seed)).toBe('malformed');
  });
  it('refuses a vote naming an unknown request id', () => {
    expect(detail((rows) => void (rows[0]!.result!.votes![0]!.criterionId = 'q9999'))).toBe(
      'votes',
    );
  });
  it('refuses a missing vote', () => {
    expect(detail((rows) => void rows[0]!.result!.votes!.pop())).toBe('votes');
  });
  it('refuses a completed row without observed models as incomplete', () => {
    expect(detail((rows) => void (rows[0]!.result!.observedModels = null))).toBe('incomplete');
  });
  it('refuses a completed row without votes as malformed', () => {
    expect(detail((rows) => void (rows[0]!.result!.votes = null))).toBe('malformed');
  });
  it('refuses a row of another unit', () => {
    expect(detail((rows) => void (rows[0]!.unitId = 'other-unit'))).toBe('unit');
  });
  it('refuses a row whose repeat index differs from its identity', () => {
    expect(detail((rows) => void (rows[1]!.repeatIndex = 0))).toBe('repeat_index');
  });
  it.each(['invalid_output', 'unavailable'] as const)(
    'refuses a %s pending grade as not pending',
    (status) => {
      const input = inputOf(BASE);
      input.pending.status = status;
      expect(refused(combine(input)).code).toBe('not_pending');
    },
  );
});

describe('combineJudgedGrade calibration rows', () => {
  it('does not qualify on the rows of another judge configuration', () => {
    const other = scenario({ config: { ...CONFIG, cliVersion: '2.0.0' } });
    expect(other.qkey).not.toBe(BASE.qkey);
    const input = inputOf(BASE);
    input.calibration.rows = other.calibrationRows;
    expect(refused(combine(input)).code).toBe('unqualified');
  });
  it('ignores duplicates of the right rows and candidate rows mixed in', () => {
    const input = inputOf(BASE);
    input.calibration.rows = [
      ...BASE.calibrationRows,
      ...structuredClone(BASE.calibrationRows),
      ...pair(BASE),
    ];
    okOf(combine(input));
  });
  it('refuses a changed family map as a calibration mismatch', () => {
    const version = 's5c-family-v2';
    const models = FAMILY_MAP.models;
    const map = { version, models, sha256: sha256(canonicalJson({ version, models })) };
    const input = inputOf(BASE);
    input.map = map;
    expect(refused(combine(input))).toMatchObject({
      code: 'calibration_mismatch',
      detail: 'family_map',
    });
  });
  it('refuses a changed excerpt policy as a calibration mismatch', () => {
    const input = inputOf(BASE);
    const judgeOptions: JudgeOptions = { ...SMALL, maxExcerptChars: 4096 };
    input.judgeOptions = judgeOptions;
    expect(refused(combine(input)).code).toBe('calibration_mismatch');
  });
});

describe('combineJudgedGrade determinism beyond timestamps', () => {
  it('gives byte-equal grade and evidence for rows in reverse order', () => {
    const rows = pair(BASE);
    const a = okOf(combine(inputOf(BASE, rows)));
    const b = okOf(combine(inputOf(BASE, [rows[1]!, rows[0]!])));
    expect(canonicalJson(b.grade)).toBe(canonicalJson(a.grade));
    expect(canonicalJson(b.evidence)).toBe(canonicalJson(a.evidence));
  });
  it('gives different prompt hashes for different seeds', () => {
    const one = candidateRow(BASE, 0, IDEAL, 'seed-1').request as { finalPromptSha256: string };
    const two = candidateRow(BASE, 0, IDEAL, 'seed-2').request as { finalPromptSha256: string };
    expect(two.finalPromptSha256).not.toBe(one.finalPromptSha256);
  });
});
