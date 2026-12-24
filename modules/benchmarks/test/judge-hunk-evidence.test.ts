import { EXECUTION_PATHS } from '@haive/shared/schemas';
import { describe, expect, it } from 'vitest';
import {
  GRADER_VERSION,
  gradeImplementation,
  gradingRubricSchema,
  type GradingKey,
} from '../src/graders/index.js';
import type { JudgeObservationRow } from '../src/judge-store.js';
import {
  BASE_CONTROL_KINDS,
  FAMILY_MAP,
  JUDGE_PROTOCOL_VERSION,
  planCalibrationUnit,
  qualificationKey,
  qualify,
  unitDigest,
  type CalibrationUnit,
  type JudgeConfigIdentity,
} from '../src/judge/index.js';
import { sha256 } from '../src/pack-codec.js';

// ---- calibration fixture, copied from judge-calibration.test.ts ----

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
describe('the judge protocol', () => {
  const qualifyRows = (protocolVersion: string) => {
    const digest = unitDigest(FIX.key, UNIT, FIX.unit(), { judgeOptions: SMALL });
    const identity = qualificationKey({ config: CONFIG, digest });
    return qualify({
      key: FIX.key,
      unitId: UNIT,
      unit: FIX.unit(),
      config: CONFIG,
      identityEvidence,
      judgeOptions: SMALL,
      observations: rows((row) => {
        row.calibrationIdentity = identity;
        (row.request as { protocolVersion: string }).protocolVersion = protocolVersion;
      }),
    });
  };

  it('is version 4', () => {
    expect(JUDGE_PROTOCOL_VERSION).toBe('s5c-protocol-v4');
  });

  it('rows stamped s5c-protocol-v4 qualify', () => {
    expect(qualifyRows('s5c-protocol-v4').qualified).toBe(true);
  });

  it('rows stamped s5c-protocol-v2 do not qualify', () => {
    const out = qualifyRows('s5c-protocol-v2');
    expect(out.qualified).toBe(false);
    expect(out.gate.failures).toHaveLength(out.gate.requests);
    for (const failure of out.gate.failures)
      expect(failure).toMatchObject({ code: 'request_mismatch', detail: 'protocolVersion' });
  });
});

// ---- the grader ----

const rubric = gradingRubricSchema.parse({
  version: GRADER_VERSION,
  allowedExtras: 'weight 0; no credit and no penalty',
  evidenceRule:
    'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
  units: {
    impl: {
      kind: 'implementation',
      requiredTests: ['tests/pub', 'hidden/fix'],
      primaryTests: ['hidden/fix'],
      criteria: [
        {
          id: 'c-tests',
          weight: 40,
          difficulty: 'hard',
          structural: { kind: 'tests', tests: ['hidden/fix'], commands: [] },
        },
        { id: 'c-judged', weight: 30, difficulty: 'medium', judged: { fact: 'It is fixed' } },
        {
          id: 'c-penalty',
          weight: 10,
          difficulty: 'easy',
          judged: { fact: 'It broke something' },
          penalty: true,
        },
      ],
    },
  },
});
const gradingKey = {
  ...rubric,
  controls: {},
  keyHash: 'a'.repeat(64),
  previousKeyHash: null,
} as unknown as GradingKey;
const record = (changedFiles: object[], actualFiles = ['src/a.php']) => ({
  originalTestsRestored: true,
  hiddenTestsInstalled: true,
  protectedHarnessRestored: true,
  tests: [
    { id: 'tests/pub', status: 'passed' },
    { id: 'hidden/fix', status: 'passed' },
  ],
  lint: [],
  commands: [],
  changedFiles,
  actualFiles,
  reportedFiles: actualFiles,
  touchedTests: [],
  containmentVerified: true,
  forbidden: {
    marker: false,
    workaround: false,
    legacyEdit: false,
    memoryStore: false,
    legacyCommand: false,
  },
});
const grade = (changedFiles: object[]) =>
  gradeImplementation(
    gradingKey,
    'impl',
    { summary: 'fixed', filesTouched: ['src/a.php'] },
    record(changedFiles),
  );
const reasons = (g: ReturnType<typeof grade>) =>
  g.judgeItems.map((i) => [i.criterionId, i.unavailableReason]);
const PLAIN = { path: 'src/a.php', text: 'fixed text of the file' };
const GONE = { path: 'src/gone.php', text: '--- a/src/gone.php\n+++ /dev/null\n', deleted: true };

describe('implementation grader and diff entries', () => {
  it.each([
    ['alone', [{ path: 'src/a.php', text: '', baseUnavailable: true }]],
    ['beside a readable entry', [{ path: 'src/a.php', text: '', baseUnavailable: true }, GONE]],
  ])('a baseUnavailable entry %s makes every judged item unavailable', (_name, files) => {
    const g = grade(files);
    expect(g.status).toBe('needs_judge');
    expect(reasons(g)).toEqual([
      ['c-judged', 'missing_base_text'],
      ['c-penalty', 'missing_base_text'],
    ]);
  });

  it('a deleted entry need not be in actualFiles', () => {
    const g = grade([PLAIN, GONE]);
    expect(g.status).toBe('needs_judge');
    expect(reasons(g)).toEqual([
      ['c-judged', undefined],
      ['c-penalty', undefined],
    ]);
  });

  it('control: an entry outside actualFiles that is not deleted is still invalid', () => {
    expect(grade([PLAIN, { path: 'src/other.php', text: 'x' }]).status).toBe('invalid_output');
  });

  it('control: plain entries grade as before', () => {
    const g = grade([PLAIN]);
    expect(g.status).toBe('needs_judge');
    expect(reasons(g)).toEqual([
      ['c-judged', undefined],
      ['c-penalty', undefined],
    ]);
    expect(g.judgeItems[0]!.excerpt).toContain(PLAIN.text);
    expect(g.judgeItems[0]!.truncated).toBe(false);
    expect(grade([PLAIN]).identity).toBe(g.identity);
  });
});
