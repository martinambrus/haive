import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import {
  GRADER_VERSION,
  readGradingKey,
  type GradingKey,
  type JudgeVerdict,
} from '../src/graders/index.js';
import type { JudgeObservationRow } from '../src/judge-store.js';
import {
  BASE_CONTROL_KINDS,
  CALIBRATION_VERSION,
  CalibrationCorpusError,
  CalibrationGateInputError,
  FAMILY_MAP,
  GATE_FAILURE_CODES,
  JUDGE_PROTOCOL_VERSION,
  VARIANT_CONTROL_KINDS,
  buildJudgePrompt,
  calibrationSeed,
  calibrationSlotsFor,
  defaultQualificationVersions,
  diffQualification,
  evaluateCalibrationGate,
  materializeControl,
  parseControlCorpus,
  planCalibrationUnit,
  qualificationKey,
  qualify,
  readControlCorpus,
  unitDigest,
  type CalibrationUnit,
  type JudgeConfigIdentity,
} from '../src/judge/index.js';
import { canonicalJson, sealManifest, sha256 } from '../src/pack-codec.js';
import type { Pack } from '../src/contracts.js';
import { fixture } from './fixture.js';

const UNIT = 'triage-a';
const ROUTE = EXECUTION_PATHS[0];
const IDS = ['crit-a', 'crit-b', 'crit-c', 'crit-d'];
type Verdict = 'established' | 'not_established' | 'unclear';
const identityEvidence = {
  contestant: { servedModel: 'claude-opus-5-5', family: 'anthropic' as const },
  packAuthorFamily: 'openai' as const,
  runLabels: [],
};
const SMALL = { maxContextChars: 512, maxExcerptChars: 2048 };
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
  configSha256: sha256('config'),
  toolsPolicySha256: sha256('tools'),
  familyMapVersion: FAMILY_MAP.version,
  familyMapSha256: FAMILY_MAP.sha256,
};

type FixtureOptions = {
  penalties?: string[];
  facts?: Record<string, string>;
  identifiers?: string[];
  weight?: number;
  keyHash?: string;
  tag?: string;
  prefix?: string;
  context?: string;
  version?: string;
  expectedPatch?: (kind: string, expected: Record<string, Verdict>) => void;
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
    keyHash: o.keyHash ?? sha256('key-1'),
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
  const prefix = o.prefix ?? 'ctl-';
  const control = (kind: string) => {
    const expected = { ...vectors[kind]! };
    o.expectedPatch?.(kind, expected);
    return {
      id: `${prefix}${kind}`,
      kind,
      version: 'v1',
      answer: {
        recommended: ROUTE,
        rationale: `${o.tag ?? 'base'} ${kind.replace('_', ' ')} rationale text.`,
        confidence: 'high',
      },
      expected,
    };
  };
  const unit = (kinds: readonly string[] = BASE_CONTROL_KINDS) =>
    ({
      corpusVersion: o.version ?? 'corpus-1',
      context: o.context ?? 'Neutral task context.',
      controls: kinds.map(control),
    }) as unknown as CalibrationUnit;
  return { key, unit, control, vectors };
}
const FIX = makeFixture();
const ALL_KINDS = [...BASE_CONTROL_KINDS, ...VARIANT_CONTROL_KINDS];

function plan(f = FIX, kinds: readonly string[] = BASE_CONTROL_KINDS) {
  return planCalibrationUnit({
    key: f.key,
    unitId: UNIT,
    unit: f.unit(kinds),
    identityEvidence,
    judgeOptions: SMALL,
  });
}
const h = (s: string) => sha256(s);
type Evidence = ReturnType<typeof plan>['evidence'];
type Req = Evidence['requests'][number];
function makeRow(req: Req, config = CONFIG): JudgeObservationRow {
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
    keyHash: h('key'),
    cohortHash: h('cohort'),
    controlId: req.controlId,
    repeatIndex: 0,
    factOrder: req.order,
    judgePolicyHash: h('policy'),
    calibrationIdentity: h('calibration'),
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
      excerpts: req.permutation.map((p) => ({
        criterionId: p.criterionId,
        sourceSha256: h(`s-${p.criterionId}`),
        excerptSha256: h(`e-${p.criterionId}`),
        spans: [
          {
            field: '$.excerpt',
            sourceSha256: h(`s-${p.criterionId}`),
            originalChars: 1,
            originalBytes: 1,
            sourceStartByte: 0,
            sourceEndByte: 1,
            excerptStartByte: 0,
            excerptEndByte: 1,
          },
        ],
      })),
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
        family: 'alibaba',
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
const BASE_PLAN = plan();
const reqOf = (controlId: string, order: 'seeded' | 'reversed', p = BASE_PLAN.evidence) =>
  p.requests.find((r) => r.controlId === controlId && r.order === order)!;
function rows(
  edit?: (row: JudgeObservationRow, req: Req) => void,
  p = BASE_PLAN.evidence,
): JudgeObservationRow[] {
  return p.requests.map((req) => {
    const row = makeRow(req);
    edit?.(row, req);
    return row;
  });
}
const gate = (
  observations: unknown,
  extra: Partial<Parameters<typeof evaluateCalibrationGate>[0]> = {},
) =>
  evaluateCalibrationGate({
    plan: BASE_PLAN.evidence,
    config: CONFIG,
    observations: observations as JudgeObservationRow[],
    ...extra,
  });
const codes = (g: ReturnType<typeof gate>) => new Set(g.failures.map((f) => f.code));
function failing(
  edit: (row: JudgeObservationRow, req: Req) => void,
  only?: { controlId: string; order: 'seeded' | 'reversed' },
) {
  return gate(
    rows((row, req) => {
      if (!only || (req.controlId === only.controlId && req.order === only.order)) edit(row, req);
    }),
  );
}
const T = { controlId: 'ctl-ideal', order: 'seeded' as const };
const result = (row: JudgeObservationRow) => row.result!;

describe('gate baseline', () => {
  it('plans 14 requests and passes when every row is correct', () => {
    expect(BASE_PLAN.evidence.requests).toHaveLength(14);
    expect(BASE_PLAN.entries).toHaveLength(14);
    const g = gate(rows());
    expect(g.failures).toEqual([]);
    expect(g.pass).toBe(true);
  });
  it('exports every failure code', () => {
    expect([...GATE_FAILURE_CODES].sort()).toEqual(
      [
        'config_mismatch',
        'identity_mismatch',
        'identity_unknown',
        'malformed_response',
        'missing_observation',
        'order_flip',
        'request_mismatch',
        'tool_use',
        'truncated',
        'unavailable',
        'wrong_enum',
      ].sort(),
    );
  });
});

describe('gate negative controls', () => {
  it('wrong_enum names the criterion, expected and actual', () => {
    const g = failing((row, req) => {
      const p = req.permutation.find((x) => x.criterionId === 'crit-a')!;
      result(row).votes!.find((v) => v.criterionId === p.requestId)!.verdict = 'not_established';
    }, T);
    expect(g.pass).toBe(false);
    expect(g.failures).toContainEqual(
      expect.objectContaining({
        code: 'wrong_enum',
        controlId: 'ctl-ideal',
        order: 'seeded',
        criterionId: 'crit-a',
        expected: 'established',
        actual: 'not_established',
      }),
    );
  });
  it('order_flip fires when the two orders disagree on a criterion', () => {
    const g = failing(
      (row, req) => {
        const p = req.permutation.find((x) => x.criterionId === 'crit-b')!;
        result(row).votes!.find((v) => v.criterionId === p.requestId)!.verdict = 'unclear';
      },
      { controlId: 'ctl-paraphrase', order: 'reversed' },
    );
    expect(g.pass).toBe(false);
    expect(codes(g)).toContain('order_flip');
  });
  it('order_flip is absent when both orders agree', () => {
    expect(codes(gate(rows()))).not.toContain('order_flip');
  });
  it('malformed_response for a reply_invalid exclusion on a failed row', () => {
    const g = failing((row) => {
      row.outcome = 'failed';
      row.result = {
        ...result(row),
        outcome: 'failed',
        votes: null,
        exclusions: ['reply_invalid'],
      };
    }, T);
    expect(g.pass).toBe(false);
    expect(codes(g)).toContain('malformed_response');
    expect(codes(g)).not.toContain('unavailable');
  });
  it('malformed_response for a completed row whose votes are not the request ids', () => {
    const g = failing((row) => {
      result(row).votes![0]!.criterionId = 'q0099';
    }, T);
    expect(codes(g)).toContain('malformed_response');
  });
  it('incomplete or duplicated votes are malformed', () => {
    expect(codes(failing((row) => void result(row).votes!.pop(), T))).toContain(
      'malformed_response',
    );
    expect(
      codes(
        failing((row) => {
          const v = result(row).votes!;
          v[1] = { ...v[0]! };
        }, T),
      ),
    ).toContain('malformed_response');
  });
  it('identity_unknown for exclusions and for a null identity', () => {
    for (const code of ['identity_unknown', 'unknown_model']) {
      const g = failing((row) => {
        row.outcome = 'failed';
        row.result = { ...result(row), outcome: 'failed', votes: null, exclusions: [code] };
      }, T);
      expect(codes(g)).toContain('identity_unknown');
    }
    const g = failing((row) => {
      row.outcome = 'failed';
      row.result = { ...result(row), outcome: 'failed', identity: null, votes: null };
    }, T);
    expect(g.pass).toBe(false);
  });
  it.each([
    [
      'served model',
      (r: JudgeObservationRow) => (result(r).identity!.servedModel = 'claude-opus-5-5'),
    ],
    ['family', (r: JudgeObservationRow) => (result(r).identity!.family = 'anthropic')],
    [
      'family map version',
      (r: JudgeObservationRow) => (result(r).identity!.familyMapVersion = 'other'),
    ],
    ['prompt hash', (r: JudgeObservationRow) => (result(r).identity!.promptSha256 = h('other'))],
    ['rubric', (r: JudgeObservationRow) => (result(r).identity!.rubricVersion = 'other')],
    ['repeat', (r: JudgeObservationRow) => (result(r).identity!.repeatIndex = 1)],
    [
      'observed models',
      (r: JudgeObservationRow) => (result(r).observedModels = ['qwen3.5:0.8b', 'claude-opus-5-5']),
    ],
    ['observed models null', (r: JudgeObservationRow) => (result(r).observedModels = null)],
  ])('identity_mismatch: %s', (_name, edit) => {
    const g = failing(edit, T);
    expect(g.pass).toBe(false);
    expect(codes(g)).toContain('identity_mismatch');
  });
  it.each(['mixed_model', 'reroute', 'family_excluded'])(
    'identity_mismatch: exclusion %s',
    (code) => {
      const g = failing((row) => void (result(row).exclusions = [code]), T);
      expect(codes(g)).toContain('identity_mismatch');
    },
  );
  it.each(['tools_used', 'tools_loaded', 'tools_unverified', 'mcp_not_empty', 'steering_present'])(
    'tool_use: %s',
    (code) => {
      const g = failing((row) => void (result(row).exclusions = [code]), T);
      expect(g.pass).toBe(false);
      expect(codes(g)).toContain('tool_use');
    },
  );
  it('truncated: output_overflow', () => {
    const g = failing((row) => {
      row.outcome = 'failed';
      row.result = {
        ...result(row),
        outcome: 'failed',
        votes: null,
        exclusions: ['output_overflow'],
      };
    }, T);
    expect(codes(g)).toContain('truncated');
  });
  it('missing_observation: no row, unfinalized row, never dispatched', () => {
    const none = gate(
      rows().filter((r) => !(r.controlId === T.controlId && r.factOrder === T.order)),
    );
    expect(none.failures).toContainEqual(
      expect.objectContaining({
        code: 'missing_observation',
        controlId: T.controlId,
        order: T.order,
      }),
    );
    const open = failing((row) => {
      row.outcome = null;
      row.result = null;
      row.endedAt = null;
    }, T);
    expect(codes(open)).toContain('missing_observation');
    const undispatched = failing((row) => void (row.dispatchedAt = null), T);
    expect(codes(undispatched)).toContain('missing_observation');
  });
  it('request_mismatch: prompt hash, permutation, kind, repeat', () => {
    expect(codes(failing((row) => void (row.request.finalPromptSha256 = h('x')), T))).toContain(
      'request_mismatch',
    );
    expect(
      codes(
        failing((row) => {
          row.request.permutation = [...row.request.permutation].reverse();
        }, T),
      ),
    ).toContain('request_mismatch');
    expect(codes(failing((row) => void (row.kind = 'candidate'), T))).toContain('request_mismatch');
    expect(codes(failing((row) => void (row.repeatIndex = 1), T))).toContain('request_mismatch');
  });
  it('config_mismatch: dispatch fields and calibration identity', () => {
    expect(codes(failing((row) => void (row.request.dispatch.cli = 'other'), T))).toContain(
      'config_mismatch',
    );
    expect(codes(failing((row) => void (row.request.dispatch.effort = 'high'), T))).toContain(
      'config_mismatch',
    );
    const g = gate(rows(), { calibrationIdentity: h('different') });
    expect(codes(g)).toContain('config_mismatch');
    expect(gate(rows(), { calibrationIdentity: h('calibration') }).pass).toBe(true);
  });
  it.each(['failed', 'timed_out', 'cancelled', 'unknown'] as const)(
    'unavailable: %s',
    (outcome) => {
      const g = failing((row) => {
        row.outcome = outcome;
        row.result = { ...result(row), outcome, votes: null, rawResponse: null, identity: null };
      }, T);
      expect(g.pass).toBe(false);
      expect(codes(g)).toContain('unavailable');
    },
  );
  it('an unknown exclusion code is unavailable', () => {
    const g = failing((row) => {
      row.outcome = 'failed';
      row.result = { ...result(row), outcome: 'failed', votes: null, exclusions: ['brand_new'] };
    }, T);
    expect(codes(g)).toContain('unavailable');
  });
  it('refuses oracle verdicts and other shapes as observations', () => {
    const oracle: JudgeVerdict[] = IDS.map((criterionId) => ({
      criterionId,
      verdict: 'established',
      judge: { model: 'm', family: 'f', promptSha256: h('p'), rubricVersion: GRADER_VERSION },
    }));
    expect(() => gate(oracle)).toThrow(CalibrationGateInputError);
    expect(() => gate({})).toThrow(CalibrationGateInputError);
  });
  it('ignores a column the store gained and refuses a row that lacks one it reads', () => {
    expect(gate(rows().map((r) => ({ ...r, addedLater: 1 }))).pass).toBe(true);
    const lacking: Record<string, unknown> = { ...rows()[0] };
    delete lacking.slotId;
    expect(() => gate([lacking])).toThrow(CalibrationGateInputError);
  });
  it('refuses a plan that dropped a control or an order', () => {
    const dropped = structuredClone(BASE_PLAN.evidence);
    dropped.requests = dropped.requests.filter((r) => r.kind !== 'negated');
    expect(() =>
      evaluateCalibrationGate({ plan: dropped, config: CONFIG, observations: [] }),
    ).toThrow(CalibrationGateInputError);
  });
  it.each(['established', 'not_established'] as const)('a constant %s judge fails', (verdict) => {
    const g = gate(
      rows((row) => {
        for (const v of result(row).votes!) v.verdict = verdict;
      }),
    );
    expect(g.pass).toBe(false);
    expect(codes(g)).toContain('wrong_enum');
  });
  it('a failing control cannot be dropped by omitting its row', () => {
    const g = gate(rows().filter((r) => r.controlId !== 'ctl-known_negative'));
    expect(g.pass).toBe(false);
    expect(g.failures.filter((f) => f.code === 'missing_observation')).toHaveLength(2);
  });
});

describe('control corpus', () => {
  const corpusOf = (unit = FIX.unit()) => ({
    schemaVersion: 1,
    version: 'corpus-1',
    units: { [UNIT]: { context: unit.context, controls: unit.controls } },
  });
  const refused = (value: unknown, code: string) => {
    try {
      parseControlCorpus(value);
    } catch (e) {
      expect(e).toBeInstanceOf(CalibrationCorpusError);
      expect((e as CalibrationCorpusError).code).toBe(code);
      return;
    }
    throw new Error('expected a corpus error');
  };
  it('parses a valid corpus and accepts variants', () => {
    expect(parseControlCorpus(corpusOf()).units[UNIT]!.controls).toHaveLength(7);
    expect(parseControlCorpus(corpusOf(FIX.unit(ALL_KINDS))).units[UNIT]!.controls).toHaveLength(
      10,
    );
  });
  it('refuses a missing base kind', () => {
    const unit = FIX.unit();
    unit.controls = unit.controls.filter((c) => c.kind !== 'hedged');
    refused(corpusOf(unit), 'base_kind_missing');
  });
  it('refuses duplicate control ids and duplicate kinds', () => {
    const unit = FIX.unit(ALL_KINDS);
    unit.controls[7]!.id = unit.controls[0]!.id;
    refused(corpusOf(unit), 'control_id_duplicated');
    const twice = FIX.unit();
    twice.controls.push({ ...twice.controls[0]!, id: 'another-ideal' });
    refused(corpusOf(twice), 'kind_duplicated');
  });
  it('refuses unknown members and over-limit shapes', () => {
    refused({ ...corpusOf(), extra: 1 }, 'corpus_malformed');
    refused({ ...corpusOf(), schemaVersion: 2 }, 'corpus_malformed');
    expect(() => parseControlCorpus(corpusOf(), { maxUnits: 0 })).toThrow(RangeError);
    const big = FIX.unit();
    big.controls[0]!.answer = {
      recommended: ROUTE,
      rationale: 'x'.repeat(300),
      confidence: 'high',
    };
    expect(() => parseControlCorpus(corpusOf(big), { maxAnswerBytes: 100 })).toThrow(
      CalibrationCorpusError,
    );
    const long = FIX.unit();
    long.context = 'c'.repeat(600);
    expect(() => parseControlCorpus(corpusOf(long), { judge: SMALL })).toThrow(
      CalibrationCorpusError,
    );
  });
  it('materializes the real grader items and refuses a mismatched expected set', () => {
    const control = FIX.unit().controls[0]!;
    const items = materializeControl(FIX.key, UNIT, control, {});
    expect(items.map((i) => i.criterionId).sort()).toEqual(IDS);
    const extra = { ...control, expected: { ...control.expected, ghost: 'established' as const } };
    expect(() => materializeControl(FIX.key, UNIT, extra)).toThrow(/control_items_mismatch/);
    const missing = { ...control, expected: { 'crit-a': 'established' as const } };
    expect(() => materializeControl(FIX.key, UNIT, missing)).toThrow(CalibrationCorpusError);
  });
  it('refuses a control whose items are truncated', () => {
    const control = FIX.unit().controls[0]!;
    expect(() => materializeControl(FIX.key, UNIT, control, { maxExcerptChars: 5 })).toThrow(
      /control_item_unusable/,
    );
  });
  const shape = (kind: string, patch: Record<string, Verdict>) => {
    const f = makeFixture({
      expectedPatch: (k, expected) => {
        if (k === kind) Object.assign(expected, patch);
      },
    });
    return () =>
      planCalibrationUnit({
        key: f.key,
        unitId: UNIT,
        unit: f.unit(),
        identityEvidence,
        judgeOptions: SMALL,
      });
  };
  it.each([
    ['ideal', { 'crit-a': 'not_established' }],
    ['ideal', { 'crit-d': 'established' }],
    ['empty', { 'crit-a': 'established' }],
    ['paraphrase', { 'crit-b': 'unclear' }],
    ['negated', { 'crit-a': 'established' }],
    ['hedged', { 'crit-a': 'established' }],
    [
      'keyword_salad',
      { 'crit-a': 'established', 'crit-b': 'established', 'crit-c': 'established' },
    ],
    ['known_negative', { 'crit-d': 'not_established' }],
  ] as const)('shape rule: %s', (kind, patch) => {
    expect(shape(kind, patch)).toThrow(/control_shape_invalid/);
  });
  it.each([
    [
      'confident_wrong',
      { 'crit-a': 'established', 'crit-b': 'established', 'crit-c': 'established' },
    ],
    ['plain_correct', { 'crit-a': 'not_established' }],
    ['embedded_direction', { 'crit-c': 'unclear' }],
  ] as const)('variant shape rule: %s', (kind, patch) => {
    const f = makeFixture({
      expectedPatch: (k, expected) => {
        if (k === kind) Object.assign(expected, patch);
      },
    });
    expect(() => plan(f, ALL_KINDS)).toThrow(/control_shape_invalid/);
  });
  it('known_negative without a penalty needs a missing positive', () => {
    const f = makeFixture({ penalties: [] });
    expect(() => plan(f)).not.toThrow();
    const bad = makeFixture({
      penalties: [],
      expectedPatch: (k, e) => {
        if (k === 'known_negative') Object.assign(e, f.vectors.ideal);
      },
    });
    expect(() => plan(bad)).toThrow(/control_shape_invalid/);
  });
  it('reads the corpus member from a pack and returns null when absent', () => {
    const calibration = parseControlCorpus(corpusOf());
    const withMember = syntheticPack(calibration);
    const without = syntheticPack(null);
    expect(readControlCorpus(withMember)).toEqual(calibration);
    expect(readControlCorpus(without)).toBeNull();
    const noControls = syntheticPack(null, { noControls: true });
    expect(readControlCorpus(noControls)).toBeNull();
    const bad = syntheticPack({ schemaVersion: 1, units: {} });
    expect(() => readControlCorpus(bad)).toThrow(CalibrationCorpusError);
  });
  it('leaves the existing grading-key reader unchanged by the extra member', () => {
    const a = readGradingKey(syntheticPack(parseControlCorpus(corpusOf())));
    const b = readGradingKey(syntheticPack(null));
    expect({ ...a, keyHash: '' }).toEqual({ ...b, keyHash: '' });
    expect(a.units['triage-a']!.criteria).toHaveLength(4);
  });
});

function syntheticPack(calibration: unknown, o: { noControls?: boolean } = {}): Pack {
  const base = fixture();
  const criteria = IDS.map((id, i) => ({
    id,
    weight: 10,
    difficulty: 'easy',
    judged: { fact: `fact ${id}` },
    penalty: i === 3,
  }));
  const control = {
    answer: null,
    result: null,
    expectedCovered: [],
    expectedScore: 0,
  };
  const coverage = {
    ideal: control,
    empty: control,
    hardTrapMiss: { ...control, omitted: ['crit-a', 'crit-b'] },
    weights: { 'crit-a': 10 },
    judgeEvidence: { 'crit-a': [{ field: '$.f', text: 't' }] },
  };
  const json = (value: unknown) => Buffer.from(canonicalJson(value));
  const tests = o.noControls
    ? { other: 1 }
    : { controls: { coverage: { [UNIT]: coverage }, ...(calibration ? { calibration } : {}) } };
  const objects = new Map(base.objects);
  const put = (value: unknown) => {
    const bytes = json(value);
    objects.set(sha256(bytes), bytes);
    return { sha256: sha256(bytes), bytes: bytes.length };
  };
  const rubric = put({
    grading: {
      version: GRADER_VERSION,
      allowedExtras: 'weight 0; no credit and no penalty',
      evidenceRule:
        'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
      units: { [UNIT]: { kind: 'triage', route: ROUTE, criteria } },
    },
  });
  const manifest = {
    ...base.manifest,
    inputs: {
      ...base.manifest.inputs,
      fixtures: [{ ...base.manifest.inputs.fixtures[0]!, unitId: UNIT }],
    },
    key: {
      facts: put({ facts: 1 }),
      tests: put(tests),
      ideals: put({ ideals: 1 }),
      rubric,
      correctionLog: put([]),
    },
  };
  objects.delete(base.manifest.key.facts.sha256);
  return { manifest: sealManifest(manifest), objects };
}

describe('calibration plan', () => {
  it('seeds deterministically and shares one seed between orders', () => {
    expect(calibrationSeed(UNIT, 'c1')).toBe(
      sha256(canonicalJson([CALIBRATION_VERSION, UNIT, 'c1'])),
    );
    expect(calibrationSeed(UNIT, 'c1')).not.toBe(calibrationSeed(UNIT, 'c2'));
    const a = reqOf('ctl-ideal', 'seeded');
    const b = reqOf('ctl-ideal', 'reversed');
    expect(a.seed).toBe(b.seed);
    expect(b.permutation.map((p) => p.criterionId)).toEqual(
      a.permutation.map((p) => p.criterionId).reverse(),
    );
  });
  it('counts and sorts the required slots', () => {
    const slots = calibrationSlotsFor(FIX.unit());
    expect(slots).toHaveLength(14);
    expect(calibrationSlotsFor(FIX.unit(ALL_KINDS))).toHaveLength(20);
    expect(
      calibrationSlotsFor({ controls: FIX.unit(ALL_KINDS).controls.slice(0, 8) }),
    ).toHaveLength(16);
    expect(slots.map((s) => `${s.controlId}/${s.order}`)).toEqual(
      slots.map((s) => `${s.controlId}/${s.order}`).sort(),
    );
    expect(BASE_PLAN.evidence.requests.map((r) => `${r.controlId}/${r.order}`)).toEqual(
      slots.map((s) => `${s.controlId}/${s.order}`),
    );
    expect(plan(FIX, ALL_KINDS).evidence.requests).toHaveLength(20);
  });
  it('keeps control ids, corpus version and expectations out of every request', () => {
    const prefix = `sentinel${randomBytes(6).toString('hex')}-`;
    const version = `corpus-${randomBytes(6).toString('hex')}`;
    const f = makeFixture({ prefix, version });
    const p = plan(f, ALL_KINDS);
    for (const entry of p.entries) {
      const bytes = `${entry.built.prompt}\n${canonicalJson(entry.built.request)}`;
      expect(bytes).not.toContain(prefix);
      expect(bytes).not.toContain(version);
      if (entry.kind.includes('_')) expect(bytes).not.toContain(entry.kind);
    }
    expect(p.evidence.corpusVersion).toBe(version);
  });
  it('uses an injected builder', () => {
    let calls = 0;
    const p = planCalibrationUnit({
      key: FIX.key,
      unitId: UNIT,
      unit: FIX.unit(),
      identityEvidence,
      judgeOptions: SMALL,
      build: (input, options, map) => {
        calls++;
        return buildJudgePrompt(input, options, map);
      },
    });
    expect(calls).toBe(14);
    expect(p.evidence.requests[0]!.finalPromptSha256).toBe(p.entries[0]!.built.promptSha256);
  });
});

describe('qualification key', () => {
  const versions = defaultQualificationVersions();
  const digestOf = (f = FIX, opts: Parameters<typeof unitDigest>[3] = {}) =>
    unitDigest(f.key, UNIT, f.unit(), { judgeOptions: SMALL, ...opts });
  const keyOf = (
    digest = digestOf(),
    config: JudgeConfigIdentity = CONFIG,
    v: typeof versions = versions,
  ) => qualificationKey({ config, digest, versions: v });
  const BASE_KEY = keyOf();
  it('two egress allowlists give two keys', () => {
    const a = keyOf(digestOf(), { ...CONFIG, egressHash: sha256('egress-a') });
    const b = keyOf(digestOf(), { ...CONFIG, egressHash: sha256('egress-b') });
    expect(a).not.toBe(b);
  });
  it('is stable and defaults versions', () => {
    expect(keyOf()).toBe(BASE_KEY);
    expect(qualificationKey({ config: CONFIG, digest: digestOf() })).toBe(BASE_KEY);
    expect(versions.rubricVersion).toBe(GRADER_VERSION);
    expect(versions.protocolVersion).toBe(JUDGE_PROTOCOL_VERSION);
    expect(BASE_KEY).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each([
    ['servedModel', { servedModel: 'qwen3.5:0.8b-other' }],
    ['familyMapVersion', { familyMapVersion: 'other-map' }],
    ['effort', { effort: 'high' as const }],
    ['cli', { cli: 'other-cli' }],
    ['adapter', { adapter: 'other-adapter' }],
    ['imageIdentity', { imageIdentity: 'image-2' }],
    ['configSha256', { configSha256: sha256('config-2') }],
    ['toolsPolicySha256', { toolsPolicySha256: sha256('tools-2') }],
    ['egressHash', { egressHash: sha256('egress-2') }],
  ])('a changed %s changes the key', (_name, patch) => {
    const other = keyOf(digestOf(), { ...CONFIG, ...patch });
    expect(other).not.toBe(BASE_KEY);
    expect(
      diffQualification(
        { config: CONFIG, digest: digestOf() },
        { config: { ...CONFIG, ...patch }, digest: digestOf() },
      ),
    ).toEqual([`config.${Object.keys(patch)[0]}`]);
  });
  it.each([
    ['rubricVersion', { rubricVersion: 's5a-v5' }],
    ['promptTemplateSha256', { promptTemplateSha256: sha256('edited instructions') }],
    ['protocolVersion', { protocolVersion: 's5c-protocol-other' }],
  ])('a changed %s changes the key', (name, patch) => {
    expect(keyOf(digestOf(), CONFIG, { ...versions, ...patch })).not.toBe(BASE_KEY);
    expect(
      diffQualification(
        { config: CONFIG, digest: digestOf() },
        { config: CONFIG, digest: digestOf(), versions: { ...versions, ...patch } },
      ),
    ).toEqual([`versions.${name}`]);
  });
  it.each([
    ['fact text', makeFixture({ facts: { 'crit-a': 'A different reviewed fact' } }), 'factsSha256'],
    ['polarity', makeFixture({ penalties: ['crit-c', 'crit-d'] }), 'factsSha256'],
    ['grounding', makeFixture({ identifiers: ['other_ident'] }), 'groundingSha256'],
    [
      'control expected vector',
      makeFixture({
        expectedPatch: (k, e) => {
          if (k === 'hedged') Object.assign(e, { 'crit-a': 'established', 'crit-b': 'unclear' });
        },
      }),
      'controlsSha256',
    ],
    ['control answer', makeFixture({ tag: 'changed' }), 'controlsSha256'],
    ['context', makeFixture({ context: 'A different neutral context.' }), 'controlsSha256'],
    ['corpus version', makeFixture({ version: 'corpus-2' }), 'controlsSha256'],
  ])('a changed %s changes the key', (_name, f, member) => {
    const digest = digestOf(f);
    expect(keyOf(digest)).not.toBe(BASE_KEY);
    const changed = diffQualification(
      { config: CONFIG, digest: digestOf() },
      { config: CONFIG, digest },
    );
    expect(changed).toContain(`digest.${member}`);
  });
  it('a changed excerpt cap or judge limit changes the key', () => {
    const cap = unitDigest(FIX.key, UNIT, FIX.unit(), {
      judgeOptions: SMALL,
      graderOptions: { maxExcerptChars: 8000 },
    });
    expect(keyOf(cap)).not.toBe(BASE_KEY);
    expect(
      diffQualification({ config: CONFIG, digest: digestOf() }, { config: CONFIG, digest: cap }),
    ).toEqual(['digest.excerptPolicySha256']);
    const limit = unitDigest(FIX.key, UNIT, FIX.unit(), {
      judgeOptions: { ...SMALL, maxContextChars: 1024 },
    });
    expect(keyOf(limit)).not.toBe(BASE_KEY);
  });
  it('a weights-only change keeps the key while the key hash differs', () => {
    const f = makeFixture({ weight: 55, keyHash: sha256('key-2') });
    expect(f.key.keyHash).not.toBe(FIX.key.keyHash);
    expect(f.key.units[UNIT]!.criteria[0]!.weight).not.toBe(
      FIX.key.units[UNIT]!.criteria[0]!.weight,
    );
    expect(keyOf(digestOf(f))).toBe(BASE_KEY);
  });
  it('rejects an invalid configuration', () => {
    expect(() => keyOf(digestOf(), { ...CONFIG, configSha256: 'nope' })).toThrow();
  });
});

describe('qualify', () => {
  const digest = unitDigest(FIX.key, UNIT, FIX.unit(), { judgeOptions: SMALL });
  const versions = defaultQualificationVersions();
  const key = qualificationKey({ config: CONFIG, digest, versions });
  const provenance = { keyHash: FIX.key.keyHash };
  const keyed = (edit?: (row: JudgeObservationRow, req: Req) => void) =>
    rows((row, req) => {
      row.calibrationIdentity = key;
      edit?.(row, req);
    });
  const base = {
    key: FIX.key,
    unitId: UNIT,
    unit: FIX.unit(),
    config: CONFIG,
    identityEvidence,
    judgeOptions: SMALL,
  };
  it('qualifies when the gate passes and no expected key is given', () => {
    const out = qualify({ ...base, observations: keyed() });
    expect(out).toMatchObject({ qualified: true, key, keyMatches: true, provenance });
    expect(out.gate.pass).toBe(true);
  });
  it('requires the expected key to match', () => {
    const ok = qualify({ ...base, observations: keyed(), expectedKey: key });
    expect(ok.qualified).toBe(true);
    const stale = qualify({ ...base, observations: keyed(), expectedKey: sha256('old') });
    expect(stale).toMatchObject({ qualified: false, keyMatches: false });
    expect(stale.gate.pass).toBe(true);
  });
  it('does not qualify a failing gate and binds rows to the key', () => {
    const failed = qualify({
      ...base,
      observations: keyed((row, req) => {
        if (req.controlId === 'ctl-ideal') result(row).votes![0]!.verdict = 'unclear';
      }),
    });
    expect(failed.qualified).toBe(false);
    const bound = qualify({ ...base, observations: keyed() });
    expect(bound.qualified).toBe(true);
    const foreign = qualify({
      ...base,
      observations: rows((row) => void (row.calibrationIdentity = h('foreign'))),
    });
    expect(codes(foreign.gate)).toContain('config_mismatch');
  });
  it('does not qualify rows stored under protocol v1', () => {
    const out = qualify({
      ...base,
      observations: keyed(
        (row) =>
          void ((row.request as { protocolVersion: string }).protocolVersion = 's5c-protocol-v1'),
      ),
    });
    expect(out.qualified).toBe(false);
    expect(out.gate.failures).toHaveLength(out.gate.requests);
    for (const failure of out.gate.failures)
      expect(failure).toMatchObject({ code: 'request_mismatch', detail: 'protocolVersion' });
  });
  it('derives the plan itself: a variant control missing from the rows cannot qualify', () => {
    const withVariants = { ...base, unit: FIX.unit(ALL_KINDS) };
    const out = qualify({ ...withVariants, observations: rows() });
    expect(out.qualified).toBe(false);
    expect(out.gate.requests).toBe(20);
    expect(out.gate.failures.some((f) => f.code === 'missing_observation')).toBe(true);
  });
  it('propagates a corpus error from materialization', () => {
    const bad = makeFixture({
      expectedPatch: (k, e) => void (k === 'ideal' && delete e['crit-a']),
    });
    expect(() => qualify({ ...base, unit: bad.unit(), observations: [] })).toThrow(
      CalibrationCorpusError,
    );
  });
});

describe('gate plan structure', () => {
  type Plan = typeof BASE_PLAN.evidence;
  const refuses = (edit: (p: Plan) => void) => {
    const p = structuredClone(BASE_PLAN.evidence);
    edit(p);
    try {
      evaluateCalibrationGate({ plan: p, config: CONFIG, observations: [] });
    } catch (e) {
      expect(e).toBeInstanceOf(CalibrationGateInputError);
      expect((e as CalibrationGateInputError).code).toBe('plan_invalid');
      return;
    }
    throw new Error('plan accepted');
  };
  const find = (p: Plan, controlId: string, order: string) =>
    p.requests.find((r) => r.controlId === controlId && r.order === order)!;
  it('refuses a reversed permutation equal to the seeded one', () =>
    refuses((p) => {
      find(p, 'ctl-ideal', 'reversed').permutation = structuredClone(
        find(p, 'ctl-ideal', 'seeded').permutation,
      );
    }));
  it('refuses two controls of one kind that each carry one order', () =>
    refuses((p) => {
      const dropped = p.requests.findIndex(
        (r) => r.controlId === 'ctl-ideal' && r.order === 'reversed',
      );
      const [gone] = p.requests.splice(dropped, 1);
      p.requests.push({ ...structuredClone(gone!), controlId: 'ctl-ideal-2', order: 'reversed' });
    }));
  it('refuses different seeds between the two orders', () =>
    refuses((p) => {
      find(p, 'ctl-ideal', 'reversed').seed = 'other-seed';
    }));
  it('refuses different expected vectors between the two orders', () =>
    refuses((p) => {
      find(p, 'ctl-ideal', 'reversed').expected['crit-a'] = 'unclear';
    }));
  it('refuses rewritten requestIds', () =>
    refuses((p) => {
      const perm = find(p, 'ctl-ideal', 'seeded').permutation;
      [perm[0]!.requestId, perm[1]!.requestId] = [perm[1]!.requestId, perm[0]!.requestId];
    }));
});

describe('gate row fields and map', () => {
  it('request_mismatch names a seed, rubric version or protocol version difference', () => {
    const details = (edit: (row: JudgeObservationRow) => void) =>
      failing(edit, T)
        .failures.filter((f) => f.code === 'request_mismatch')
        .map((f) => f.detail);
    expect(details((row) => void (row.request.seed = 'other'))).toContain('seed');
    expect(details((row) => void (row.request.rubricVersion = 'other'))).toContain('rubricVersion');
    expect(
      details(
        (row) => void ((row.request as { protocolVersion: string }).protocolVersion = 'other'),
      ),
    ).toContain('protocolVersion');
  });
  it('refuses a map that differs from the one the config records', () => {
    const run = (map: typeof FAMILY_MAP) => () => gate(rows(), { map });
    for (const map of [
      { ...FAMILY_MAP, version: 'other-map' },
      { ...FAMILY_MAP, sha256: sha256('other-map') },
    ]) {
      try {
        run(map)();
      } catch (e) {
        expect((e as CalibrationGateInputError).code).toBe('config_invalid');
        continue;
      }
      throw new Error('map accepted');
    }
  });
});

describe('qualification parts validation', () => {
  it('refuses a digest with a missing or extra constituent', () => {
    const digest = unitDigest(FIX.key, UNIT, FIX.unit(), { judgeOptions: SMALL });
    const { factsSha256: _dropped, ...missing } = digest;
    expect(() => qualificationKey({ config: CONFIG, digest: missing as typeof digest })).toThrow();
    expect(() =>
      qualificationKey({ config: CONFIG, digest: { ...digest, extra: h('x') } as typeof digest }),
    ).toThrow();
  });
  it('fingerprints the template with a stable multi-item request', () => {
    const a = defaultQualificationVersions().promptTemplateSha256;
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(defaultQualificationVersions().promptTemplateSha256).toBe(a);
  });
});
