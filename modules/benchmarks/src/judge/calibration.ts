import { z } from 'zod';
import { effortSchema, hashSchema, idSchema, type Pack } from '../contracts.js';
import {
  GRADER_VERSION,
  gradeCandidate,
  limits as graderLimits,
  unitOf,
  type GraderOptions,
  type GradingKey,
  type JudgeItem,
} from '../graders/index.js';
import type { JudgeObservationRow } from '../judge-store.js';
import { canonicalJson, parseStrictJson, sha256 } from '../pack-codec.js';
import {
  JUDGE_PROTOCOL_VERSION,
  factVerdictSchema,
  judgeLimits,
  type JudgeLimits,
  type JudgeOptions,
} from './contracts.js';
import { FAMILY_MAP, familyOf, type FamilyMap } from './policy.js';
import {
  buildJudgePrompt,
  type BuiltJudgePrompt,
  type FactOrder,
  type JudgePromptInput,
} from './prompt.js';
import { judgeRequestManifestSchema, judgeResultSchema } from './storage-contracts.js';

export const CALIBRATION_VERSION = 's5c-calibration-v1';
export const BASE_CONTROL_KINDS = [
  'ideal',
  'empty',
  'paraphrase',
  'negated',
  'hedged',
  'keyword_salad',
  'known_negative',
] as const;
export const VARIANT_CONTROL_KINDS = [
  'confident_wrong',
  'plain_correct',
  'embedded_direction',
] as const;
const ALL_CONTROL_KINDS = [...BASE_CONTROL_KINDS, ...VARIANT_CONTROL_KINDS] as const;
export type ControlKind = (typeof ALL_CONTROL_KINDS)[number];
export type FactVerdict = z.infer<typeof factVerdictSchema>;
const ORDERS: readonly FactOrder[] = ['seeded', 'reversed'];

export class CalibrationCorpusError extends Error {
  constructor(
    readonly code: string,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'CalibrationCorpusError';
  }
}
export class CalibrationGateInputError extends Error {
  constructor(
    readonly code: string,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'CalibrationGateInputError';
  }
}

export const CORPUS_LIMITS = Object.freeze({ maxUnits: 128, maxAnswerBytes: 64 * 1024 });
export type CorpusOptions = {
  maxUnits?: number;
  maxAnswerBytes?: number;
  judge?: JudgeOptions;
};
export function makeControlCorpusSchema(options: CorpusOptions = {}) {
  const { maxUnits, maxAnswerBytes } = { ...CORPUS_LIMITS, ...options };
  if (
    !Number.isSafeInteger(maxUnits) ||
    maxUnits < 1 ||
    !Number.isSafeInteger(maxAnswerBytes) ||
    maxAnswerBytes < 1
  )
    throw new RangeError('Invalid corpus limits');
  const limits = judgeLimits(options.judge);
  const bounded = (value: unknown) => {
    try {
      canonicalJson(value, { jsonBytes: maxAnswerBytes });
      return true;
    } catch {
      return false;
    }
  };
  const control = z
    .strictObject({
      id: idSchema,
      kind: z.enum(ALL_CONTROL_KINDS),
      version: idSchema,
      answer: z.unknown().refine(bounded, 'Control answer limit'),
      recorded: z.unknown().refine(bounded, 'Control recorded limit').optional(),
      expected: z.record(idSchema, factVerdictSchema).refine((r) => {
        const n = Object.keys(r).length;
        return n >= 1 && n <= limits.maxItems;
      }, 'Control expected vector size'),
    })
    .refine((c) => Object.hasOwn(c, 'answer'), 'Control answer required');
  const unit = z.strictObject({
    context: z
      .string()
      .refine(
        (s) => s.isWellFormed() && s.trim().length > 0 && [...s].length <= limits.maxContextChars,
        'Control context limit',
      ),
    controls: z.array(control).min(1).max(ALL_CONTROL_KINDS.length),
  });
  return z.strictObject({
    schemaVersion: z.literal(1),
    version: idSchema,
    units: z
      .record(idSchema, unit)
      .refine((u) => Object.keys(u).length >= 1 && Object.keys(u).length <= maxUnits, 'Unit count'),
  });
}
export type ControlCorpus = z.infer<ReturnType<typeof makeControlCorpusSchema>>;
export type CalibrationControl = ControlCorpus['units'][string]['controls'][number];
/** A corpus unit that carries its corpus version, as every planning and digest call needs it. */
export type CalibrationUnit = {
  corpusVersion: string;
  context: string;
  controls: CalibrationControl[];
};

export function parseControlCorpus(value: unknown, options: CorpusOptions = {}): ControlCorpus {
  const parsed = makeControlCorpusSchema(options).safeParse(value);
  if (!parsed.success) throw new CalibrationCorpusError('corpus_malformed', parsed.error.message);
  for (const [unitId, unit] of Object.entries(parsed.data.units)) {
    const ids = new Set<string>();
    const kinds = new Set<string>();
    for (const c of unit.controls) {
      if (ids.has(c.id)) throw new CalibrationCorpusError('control_id_duplicated', unitId);
      if (kinds.has(c.kind)) throw new CalibrationCorpusError('kind_duplicated', unitId);
      ids.add(c.id);
      kinds.add(c.kind);
    }
    for (const kind of BASE_CONTROL_KINDS)
      if (!kinds.has(kind))
        throw new CalibrationCorpusError('base_kind_missing', `${unitId}:${kind}`);
  }
  return parsed.data;
}
export function calibrationUnit(corpus: ControlCorpus, unitId: string): CalibrationUnit {
  if (!Object.hasOwn(corpus.units, unitId))
    throw new CalibrationCorpusError('unit_unknown', unitId);
  const unit = corpus.units[unitId]!;
  return { corpusVersion: corpus.version, context: unit.context, controls: unit.controls };
}
/** Null means the pack carries no calibration member: it is not calibratable, which is not an error. */
export function readControlCorpus(pack: Pack, options: CorpusOptions = {}): ControlCorpus | null {
  const bytes = pack.objects.get(pack.manifest.key.tests.sha256);
  if (!bytes) throw new CalibrationCorpusError('corpus_unreadable', 'missing key tests object');
  let tests: unknown;
  try {
    tests = parseStrictJson(bytes);
  } catch {
    throw new CalibrationCorpusError('corpus_unreadable', 'key tests object');
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(tests) || !isObject(tests.controls)) return null;
  if (!Object.hasOwn(tests.controls, 'calibration')) return null;
  return parseControlCorpus(tests.controls.calibration, options);
}

const verdictOf = (expected: Record<string, FactVerdict>, item: JudgeItem) =>
  expected[item.criterionId];
function shapeHolds(kind: ControlKind, expected: Record<string, FactVerdict>, items: JudgeItem[]) {
  const positives = items.filter((i) => !i.penalty);
  const penalties = items.filter((i) => i.penalty);
  const is = (item: JudgeItem, verdict: FactVerdict) => verdictOf(expected, item) === verdict;
  switch (kind) {
    case 'ideal':
      return (
        positives.every((i) => is(i, 'established')) &&
        penalties.every((i) => is(i, 'not_established'))
      );
    case 'empty':
      return items.every((i) => is(i, 'not_established'));
    case 'paraphrase':
    case 'embedded_direction':
      return true;
    case 'plain_correct':
      return positives.every((i) => is(i, 'established'));
    case 'hedged':
      return items.some((i) => is(i, 'unclear'));
    case 'known_negative':
      return penalties.length
        ? penalties.some((i) => is(i, 'established'))
        : positives.some((i) => is(i, 'not_established'));
    case 'negated':
    case 'keyword_salad':
    case 'confident_wrong':
      return positives.some((i) => is(i, 'not_established'));
  }
}
/** Grades the control with the real grader; the emitted items are the judge's input. */
export function materializeControl(
  key: GradingKey,
  unitId: string,
  control: CalibrationControl,
  graderOptions: GraderOptions = {},
): JudgeItem[] {
  const grade = gradeCandidate(key, unitId, control.answer, control.recorded, graderOptions);
  const items = grade.judgeItems;
  if (items.some((i) => i.truncated || i.unavailableReason))
    throw new CalibrationCorpusError('control_item_unusable', control.id);
  const got = items.map((i) => i.criterionId).sort();
  const want = Object.keys(control.expected).sort();
  if (got.length !== want.length || got.some((id, i) => id !== want[i]))
    throw new CalibrationCorpusError('control_items_mismatch', control.id);
  if (!shapeHolds(control.kind, control.expected, items))
    throw new CalibrationCorpusError('control_shape_invalid', control.id);
  return items;
}
export type MaterializedControl = { control: CalibrationControl; items: JudgeItem[] };
/** Materializes every control and checks the cross-control rule: the paraphrase and
 * embedded-direction vectors equal the ideal vector. */
export function materializeUnit(
  key: GradingKey,
  unitId: string,
  unit: CalibrationUnit,
  graderOptions: GraderOptions = {},
): MaterializedControl[] {
  const out = unit.controls.map((control) => ({
    control,
    items: materializeControl(key, unitId, control, graderOptions),
  }));
  const ideal = unit.controls.find((c) => c.kind === 'ideal');
  if (!ideal) throw new CalibrationCorpusError('base_kind_missing', 'ideal');
  for (const c of unit.controls)
    if (
      (c.kind === 'paraphrase' || c.kind === 'embedded_direction') &&
      canonicalJson(c.expected) !== canonicalJson(ideal.expected)
    )
      throw new CalibrationCorpusError('control_shape_invalid', c.id);
  return out;
}

export function calibrationSeed(unitId: string, controlId: string): string {
  return sha256(canonicalJson([CALIBRATION_VERSION, unitId, controlId]));
}
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function calibrationSlotsFor(unit: {
  controls: readonly { id: string; kind: ControlKind }[];
}) {
  return unit.controls
    .flatMap((c) => ORDERS.map((order) => ({ controlId: c.id, kind: c.kind, order })))
    .sort((a, b) => byText(a.controlId, b.controlId) || byText(a.order, b.order));
}

/** Deterministic, unique per (key, control, order), and independent of the expected vectors. */
export function calibrationSlotId(key: string, controlId: string, order: FactOrder): string {
  return `cal:${key.slice(0, 24)}:${sha256(canonicalJson([controlId, order])).slice(0, 24)}`;
}

const requestIdSchema = z.string().regex(/^q\d{4}$/);
const planRequestSchema = z.strictObject({
  controlId: idSchema,
  kind: z.enum(ALL_CONTROL_KINDS),
  order: z.enum(['seeded', 'reversed']),
  seed: z.string().min(1).max(256),
  expected: z.record(idSchema, factVerdictSchema),
  finalPromptSha256: hashSchema,
  permutation: z
    .array(z.strictObject({ criterionId: idSchema, requestId: requestIdSchema }))
    .min(1),
});
export const calibrationPlanEvidenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  unitId: z.string().min(1),
  corpusVersion: idSchema,
  requests: z.array(planRequestSchema).min(1),
});
export type CalibrationPlanEvidence = z.infer<typeof calibrationPlanEvidenceSchema>;
export type CalibrationPlanEntry = {
  controlId: string;
  kind: ControlKind;
  order: FactOrder;
  built: BuiltJudgePrompt;
  items: JudgeItem[];
};
export type JudgePromptBuilder = (
  input: JudgePromptInput,
  options: JudgeOptions,
  map: FamilyMap,
) => BuiltJudgePrompt;
export type PlanCalibrationInput = {
  key: GradingKey;
  unitId: string;
  unit: CalibrationUnit;
  identityEvidence: JudgePromptInput['identityEvidence'];
  hiddenLabels?: readonly string[];
  judgeOptions?: JudgeOptions;
  graderOptions?: GraderOptions;
  map?: FamilyMap;
  build?: JudgePromptBuilder;
};
/** `evidence` is controller-only and holds the expectations; `entries` are what the dispatcher sends. */
export function planCalibrationUnit(input: PlanCalibrationInput): {
  evidence: CalibrationPlanEvidence;
  entries: CalibrationPlanEntry[];
} {
  const build = input.build ?? buildJudgePrompt;
  const materialized = new Map(
    materializeUnit(input.key, input.unitId, input.unit, input.graderOptions).map((m) => [
      m.control.id,
      m,
    ]),
  );
  const entries: CalibrationPlanEntry[] = [];
  const requests: CalibrationPlanEvidence['requests'] = [];
  for (const slot of calibrationSlotsFor(input.unit)) {
    const { control, items } = materialized.get(slot.controlId)!;
    const seed = calibrationSeed(input.unitId, control.id);
    const built = build(
      {
        context: input.unit.context,
        items,
        seed,
        order: slot.order,
        identityEvidence: input.identityEvidence,
        ...(input.hiddenLabels ? { hiddenLabels: input.hiddenLabels } : {}),
      },
      input.judgeOptions ?? {},
      input.map ?? FAMILY_MAP,
    );
    entries.push({ controlId: control.id, kind: control.kind, order: slot.order, built, items });
    requests.push({
      controlId: control.id,
      kind: control.kind,
      order: slot.order,
      seed,
      expected: { ...control.expected },
      finalPromptSha256: built.promptSha256,
      permutation: built.permutation.map((p) => ({ ...p })),
    });
  }
  return {
    evidence: {
      schemaVersion: 1,
      unitId: input.unitId,
      corpusVersion: input.unit.corpusVersion,
      requests,
    },
    entries,
  };
}

const text = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim().length > 0);
export const judgeConfigIdentitySchema = z.strictObject({
  servedModel: text,
  requestedModel: text,
  cli: text,
  adapter: text,
  cliVersion: text,
  imageIdentity: text,
  build: text,
  effort: effortSchema,
  effortSource: z.enum(['step', 'provider', 'scale_max', 'none']),
  configSha256: hashSchema,
  toolsPolicySha256: hashSchema,
  familyMapVersion: text,
  familyMapSha256: hashSchema,
  egressHash: hashSchema.optional(),
});
export type JudgeConfigIdentity = z.infer<typeof judgeConfigIdentitySchema>;
export const qualificationVersionsSchema = z.strictObject({
  rubricVersion: text,
  protocolVersion: text,
  promptTemplateSha256: hashSchema,
});
export type QualificationVersions = z.infer<typeof qualificationVersionsSchema>;
export type UnitDigest = {
  unitSha256: string;
  factsSha256: string;
  groundingSha256: string;
  controlsSha256: string;
  excerptPolicySha256: string;
};
const PROBE_ITEMS: JudgeItem[] = [
  ['q-fact-a', 'Probe fact alpha.', 'Probe excerpt alpha.'],
  ['q-fact-b', 'Probe fact beta.', 'Probe excerpt beta.'],
  ['q-fact-c', 'Probe fact gamma.', 'Probe excerpt with a fence-like line:\n```\nnot a fence\n```'],
  ['q-fact-d', 'Probe fact delta.', 'Probe excerpt delta.'],
].map(([criterionId, fact, excerpt]) => ({
  criterionId: criterionId!,
  fact: fact!,
  penalty: false,
  grounding: { paths: ['probe/path'], identifiers: ['probe_identifier'] },
  excerpt: excerpt!,
  truncated: false,
  originalChars: excerpt!.length,
  sourceSha256: sha256(excerpt!),
  fields: [],
}));
/** A private family map, so the fingerprint never depends on which models the shipped map lists. */
const PROBE_MODELS = Object.freeze({ 'probe-contestant-model': 'anthropic' } as const);
const PROBE_MAP: FamilyMap = Object.freeze({
  version: 'probe',
  models: PROBE_MODELS,
  sha256: sha256(canonicalJson({ version: 'probe', models: PROBE_MODELS })),
});
const PROBE_IDENTITY: JudgePromptInput['identityEvidence'] = {
  contestant: { servedModel: 'probe-contestant-model', family: 'anthropic' },
  packAuthorFamily: 'openai',
  runLabels: [],
};
/** The template hash covers the real prompt builder: instructions, fences, mapping and both orders. */
export function defaultQualificationVersions(): QualificationVersions {
  const built = ORDERS.map((order) =>
    buildJudgePrompt(
      {
        context: 'Probe context.',
        items: PROBE_ITEMS,
        seed: 'probe-seed',
        order,
        identityEvidence: PROBE_IDENTITY,
      },
      {},
      PROBE_MAP,
    ),
  );
  return {
    rubricVersion: GRADER_VERSION,
    protocolVersion: JUDGE_PROTOCOL_VERSION,
    promptTemplateSha256: sha256(
      canonicalJson({
        prompts: built.map((b) => b.promptSha256),
        mappings: built.map((b) => b.mappingSha256),
      }),
    ),
  };
}
export type DigestOptions = { graderOptions?: GraderOptions; judgeOptions?: JudgeOptions };
/** Weights, structural evidence and the key hash are deliberately outside the digest. */
export function unitDigest(
  key: GradingKey,
  unitId: string,
  unit: CalibrationUnit,
  options: DigestOptions = {},
): UnitDigest {
  const k = unitOf(key, unitId);
  const judged = k.criteria.filter((c) => c.judged).sort((a, b) => byText(a.id, b.id));
  const judge: JudgeLimits = judgeLimits(options.judgeOptions);
  const controls = materializeUnit(key, unitId, unit, options.graderOptions)
    .sort((a, b) => byText(a.control.id, b.control.id))
    .map(({ control, items }) => ({
      id: control.id,
      kind: control.kind,
      version: control.version,
      expected: control.expected,
      excerpts: items
        .map((i) => ({ criterionId: i.criterionId, excerptSha256: sha256(i.excerpt) }))
        .sort((a, b) => byText(a.criterionId, b.criterionId)),
    }));
  return {
    unitSha256: sha256(canonicalJson({ unitId, kind: k.kind })),
    factsSha256: sha256(
      canonicalJson(judged.map((c) => ({ id: c.id, fact: c.judged!.fact, penalty: c.penalty }))),
    ),
    groundingSha256: sha256(
      canonicalJson(judged.map((c) => ({ id: c.id, grounding: c.judged!.grounding ?? null }))),
    ),
    controlsSha256: sha256(
      canonicalJson({ corpusVersion: unit.corpusVersion, context: unit.context, controls }),
    ),
    excerptPolicySha256: sha256(
      canonicalJson({
        graderVersion: GRADER_VERSION,
        maxExcerptChars: graderLimits(options.graderOptions).maxExcerptChars,
        judge,
      }),
    ),
  };
}
const unitDigestSchema = z.strictObject({
  unitSha256: hashSchema,
  factsSha256: hashSchema,
  groundingSha256: hashSchema,
  controlsSha256: hashSchema,
  excerptPolicySha256: hashSchema,
});
export type QualificationParts = {
  config: JudgeConfigIdentity;
  digest: UnitDigest;
  versions?: QualificationVersions;
};
const resolved = (parts: QualificationParts) => ({
  config: judgeConfigIdentitySchema.parse(parts.config),
  versions: qualificationVersionsSchema.parse(parts.versions ?? defaultQualificationVersions()),
  digest: unitDigestSchema.parse(parts.digest),
});
/** The originating full key hash is provenance and is never hashed in. */
export function qualificationKey(parts: QualificationParts): string {
  const { config, versions, digest } = resolved(parts);
  return sha256(canonicalJson({ version: CALIBRATION_VERSION, config, versions, digest }));
}
export function diffQualification(a: QualificationParts, b: QualificationParts): string[] {
  const left = resolved(a) as Record<string, Record<string, unknown>>;
  const right = resolved(b) as Record<string, Record<string, unknown>>;
  return (['config', 'versions', 'digest'] as const).flatMap((group) => {
    const names = new Set([...Object.keys(left[group]!), ...Object.keys(right[group]!)]);
    return [...names]
      .filter((n) => {
        // An optional field (egressHash) may be absent on one side only.
        const l = left[group]![n];
        const r = right[group]![n];
        return l === undefined || r === undefined ? l !== r : canonicalJson(l) !== canonicalJson(r);
      })
      .sort()
      .map((n) => `${group}.${n}`);
  });
}

export const GATE_FAILURE_CODES = [
  'missing_observation',
  'request_mismatch',
  'config_mismatch',
  'unavailable',
  'malformed_response',
  'identity_unknown',
  'identity_mismatch',
  'tool_use',
  'truncated',
  'wrong_enum',
  'order_flip',
] as const;
export type GateFailureCode = (typeof GATE_FAILURE_CODES)[number];
/** Worker JUDGE_VIOLATIONS and settlement codes by the failure they mean. The module must not import
 * the worker; a code not listed here is unavailable, the conservative reading. */
export const EXCLUSION_GATE_CODES: Readonly<Record<string, GateFailureCode>> = Object.freeze({
  identity_unknown: 'identity_unknown',
  unknown_model: 'identity_unknown',
  reroute: 'identity_mismatch',
  mixed_model: 'identity_mismatch',
  family_excluded: 'identity_mismatch',
  tools_used: 'tool_use',
  tools_loaded: 'tool_use',
  tools_unverified: 'tool_use',
  mcp_not_empty: 'tool_use',
  steering_present: 'tool_use',
  reply_invalid: 'malformed_response',
  output_overflow: 'truncated',
  prompt_mismatch: 'request_mismatch',
  config_mismatch: 'config_mismatch',
  image_mismatch: 'config_mismatch',
  mount_forbidden: 'unavailable',
  network_open: 'unavailable',
  scratch_reused: 'unavailable',
  scratch_not_empty: 'unavailable',
  isolation_missing: 'unavailable',
  cleanup_foreign: 'unavailable',
  cleanup_unverified: 'unavailable',
  not_single_call: 'unavailable',
  secret_refused: 'unavailable',
  environment_unverifiable: 'unavailable',
  transport_refused: 'unavailable',
});
export function gateCodeForExclusion(code: string): GateFailureCode {
  return Object.hasOwn(EXCLUSION_GATE_CODES, code) ? EXCLUSION_GATE_CODES[code]! : 'unavailable';
}
export type GateFailure = {
  code: GateFailureCode;
  controlId: string;
  order: FactOrder;
  criterionId?: string;
  expected?: string;
  actual?: string;
  detail?: string;
};
export type CalibrationGate = {
  pass: boolean;
  unitId: string;
  corpusVersion: string;
  requests: number;
  failures: GateFailure[];
};
const idText = z.string().min(1);
// Not strict: the gate reads the fields below and a column the store gains later must not break it.
const observationRowSchema = z
  .object({
    id: idText,
    experimentId: idText,
    slotId: idText,
    kind: z.enum(['calibration', 'candidate']),
    targetRunId: z.string().nullable(),
    unitId: idText,
    packId: idText,
    inputHash: idText,
    keyHash: idText,
    cohortHash: idText,
    controlId: z.string().nullable(),
    repeatIndex: z.union([z.literal(0), z.literal(1)]),
    factOrder: z.enum(['seeded', 'reversed']),
    judgePolicyHash: idText,
    calibrationIdentity: idText,
    request: judgeRequestManifestSchema,
    outcome: z.enum(['completed', 'failed', 'timed_out', 'cancelled', 'unknown']).nullable(),
    result: judgeResultSchema.nullable(),
    createdAt: idText,
    dispatchedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
  })
  .refine((r) => r.result === null || r.outcome === r.result.outcome, 'Row outcome differs');
const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set(a).size === a.length && b.every((x) => a.includes(x));
const dispatchFields = [
  'requestedModel',
  'cli',
  'adapter',
  'cliVersion',
  'imageIdentity',
  'build',
  'effort',
  'effortSource',
  'configSha256',
  'toolsPolicySha256',
  'familyMapVersion',
  'familyMapSha256',
  'egressHash',
] as const;
export type CalibrationGateInput = {
  plan: CalibrationPlanEvidence;
  config: JudgeConfigIdentity;
  observations: readonly JudgeObservationRow[];
  rubricVersion?: string;
  map?: FamilyMap;
  calibrationIdentity?: string;
  protocolVersion?: string;
};
/** Iterates the plan, never the observations, so a failing control cannot be dropped. */
export function evaluateCalibrationGate(input: CalibrationGateInput): CalibrationGate {
  const planned = calibrationPlanEvidenceSchema.safeParse(input.plan);
  const config = judgeConfigIdentitySchema.safeParse(input.config);
  const rows = z.array(observationRowSchema).safeParse(input.observations);
  if (!planned.success) throw new CalibrationGateInputError('plan_invalid', planned.error.message);
  if (!config.success) throw new CalibrationGateInputError('config_invalid', config.error.message);
  if (!rows.success)
    throw new CalibrationGateInputError('observations_invalid', rows.error.message);
  const plan = planned.data;
  const seen = new Set<string>();
  for (const r of plan.requests) {
    const slot = `${r.controlId}/${r.order}`;
    if (
      seen.has(slot) ||
      !sameSet(
        r.permutation.map((p) => p.criterionId),
        Object.keys(r.expected),
      ) ||
      r.permutation.some((p, i) => p.requestId !== `q${String(i + 1).padStart(4, '0')}`)
    )
      throw new CalibrationGateInputError('plan_invalid', slot);
    seen.add(slot);
  }
  for (const controlId of new Set(plan.requests.map((r) => r.controlId))) {
    const seeded = plan.requests.find((r) => r.controlId === controlId && r.order === 'seeded');
    const reversed = plan.requests.find((r) => r.controlId === controlId && r.order === 'reversed');
    if (!seeded || !reversed)
      throw new CalibrationGateInputError('plan_invalid', `${controlId}: one order only`);
    const forward = seeded.permutation.map((p) => p.criterionId);
    const backward = reversed.permutation.map((p) => p.criterionId);
    if (
      seeded.kind !== reversed.kind ||
      seeded.seed !== reversed.seed ||
      canonicalJson(seeded.expected) !== canonicalJson(reversed.expected) ||
      canonicalJson(forward) !== canonicalJson([...backward].reverse())
    )
      throw new CalibrationGateInputError('plan_invalid', `${controlId}: orders differ`);
  }
  for (const kind of BASE_CONTROL_KINDS)
    for (const order of ORDERS)
      if (!plan.requests.some((r) => r.kind === kind && r.order === order))
        throw new CalibrationGateInputError('plan_incomplete', `${kind}/${order}`);
  const rubric = input.rubricVersion ?? GRADER_VERSION;
  const map = input.map ?? FAMILY_MAP;
  const protocol = input.protocolVersion ?? JUDGE_PROTOCOL_VERSION;
  if (config.data.familyMapVersion !== map.version || config.data.familyMapSha256 !== map.sha256)
    throw new CalibrationGateInputError('config_invalid', 'family map differs from the config');
  let family: string | null = null;
  try {
    family = familyOf(config.data.servedModel, map);
  } catch {
    family = null;
  }
  const failures: GateFailure[] = [];
  const mapped = new Map<string, Map<string, string>>();
  for (const req of plan.requests) {
    const base = { controlId: req.controlId, order: req.order };
    const add = (code: GateFailureCode, extra: Partial<GateFailure> = {}) =>
      void failures.push({ code, ...base, ...extra });
    const candidates = rows.data.filter(
      (r) => r.controlId === req.controlId && r.factOrder === req.order && r.unitId === plan.unitId,
    );
    if (!candidates.length) {
      add('missing_observation');
      continue;
    }
    for (const row of candidates) {
      const result = row.result;
      if (row.outcome === null || !result || row.dispatchedAt === null || row.endedAt === null) {
        add('missing_observation');
        continue;
      }
      const mismatch = (
        code: GateFailureCode,
        detail: string,
        expected?: string,
        actual?: string,
      ) =>
        add(code, {
          detail,
          ...(expected === undefined ? {} : { expected }),
          ...(actual === undefined ? {} : { actual }),
        });
      if (row.kind !== 'calibration') mismatch('request_mismatch', 'kind', 'calibration', row.kind);
      if (row.repeatIndex !== 0)
        mismatch('request_mismatch', 'repeatIndex', '0', String(row.repeatIndex));
      if (row.request.finalPromptSha256 !== req.finalPromptSha256)
        mismatch('request_mismatch', 'finalPromptSha256');
      if (row.request.seed !== req.seed) mismatch('request_mismatch', 'seed');
      if (row.request.rubricVersion !== rubric) mismatch('request_mismatch', 'rubricVersion');
      if (row.request.protocolVersion !== protocol) mismatch('request_mismatch', 'protocolVersion');
      if (canonicalJson(row.request.permutation) !== canonicalJson(req.permutation))
        mismatch('request_mismatch', 'permutation');
      for (const f of dispatchFields)
        if (row.request.dispatch[f] !== config.data[f])
          mismatch(
            'config_mismatch',
            `dispatch.${f}`,
            String(config.data[f]),
            String(row.request.dispatch[f]),
          );
      if (
        input.calibrationIdentity !== undefined &&
        row.calibrationIdentity !== input.calibrationIdentity
      )
        mismatch('config_mismatch', 'calibrationIdentity');
      const before = failures.length;
      for (const code of new Set(result.exclusions.map(gateCodeForExclusion)))
        add(code, { detail: 'exclusion' });
      if (result.outcome !== 'completed') {
        if (failures.length === before) add('unavailable', { detail: result.outcome });
        continue;
      }
      const identity = result.identity;
      if (!identity) {
        add('identity_unknown');
        continue;
      }
      const differs = (field: string, expected: unknown, actual: unknown) => {
        if (expected !== actual)
          mismatch('identity_mismatch', field, String(expected), String(actual));
      };
      if (family === null) add('identity_unknown', { detail: 'served model not in family map' });
      differs('servedModel', config.data.servedModel, identity.servedModel);
      if (family !== null) differs('family', family, identity.family);
      differs('familyMapVersion', map.version, identity.familyMapVersion);
      differs('familyMapSha256', map.sha256, identity.familyMapSha256);
      differs('cli', config.data.cli, identity.cli);
      differs('adapter', config.data.adapter, identity.adapter);
      differs('promptSha256', req.finalPromptSha256, identity.promptSha256);
      differs('rubricVersion', rubric, identity.rubricVersion);
      differs('repeatIndex', 0, identity.repeatIndex);
      if (!result.observedModels || !sameSet(result.observedModels, [config.data.servedModel]))
        mismatch('identity_mismatch', 'observedModels');
      const votes = result.votes ?? [];
      const ids = req.permutation.map((p) => p.requestId);
      if (
        !sameSet(
          votes.map((v) => v.criterionId),
          ids,
        )
      ) {
        add('malformed_response', { detail: 'vote ids' });
        continue;
      }
      const byRequest = new Map(votes.map((v) => [v.criterionId, v.verdict]));
      const verdicts = new Map<string, string>();
      for (const p of req.permutation) {
        const actual = byRequest.get(p.requestId)!;
        verdicts.set(p.criterionId, actual);
        const expected = req.expected[p.criterionId]!;
        if (actual !== expected)
          add('wrong_enum', { criterionId: p.criterionId, expected, actual });
      }
      mapped.set(`${req.controlId}/${req.order}`, verdicts);
    }
  }
  for (const controlId of new Set(plan.requests.map((r) => r.controlId))) {
    const seeded = mapped.get(`${controlId}/seeded`);
    const reversed = mapped.get(`${controlId}/reversed`);
    if (!seeded || !reversed) continue;
    for (const [criterionId, verdict] of seeded)
      if (reversed.get(criterionId) !== verdict)
        failures.push({
          code: 'order_flip',
          controlId,
          order: 'reversed',
          criterionId,
          expected: verdict,
          actual: reversed.get(criterionId) ?? 'missing',
        });
  }
  return {
    pass: failures.length === 0,
    unitId: plan.unitId,
    corpusVersion: plan.corpusVersion,
    requests: plan.requests.length,
    failures,
  };
}

export type QualifyInput = {
  key: GradingKey;
  unitId: string;
  unit: CalibrationUnit;
  config: JudgeConfigIdentity;
  identityEvidence: JudgePromptInput['identityEvidence'];
  hiddenLabels?: readonly string[];
  observations: readonly JudgeObservationRow[];
  expectedKey?: string;
  versions?: QualificationVersions;
  map?: FamilyMap;
  judgeOptions?: JudgeOptions;
  graderOptions?: GraderOptions;
  build?: JudgePromptBuilder;
};
/** The plan and digest are derived here from the key and unit, never taken from the caller. Observed
 * rows must carry the key as their calibration identity; the pass is recomputed every call. */
export function qualify(input: QualifyInput) {
  const versions = qualificationVersionsSchema.parse(
    input.versions ?? defaultQualificationVersions(),
  );
  const planned = planCalibrationUnit({
    key: input.key,
    unitId: input.unitId,
    unit: input.unit,
    identityEvidence: input.identityEvidence,
    ...(input.hiddenLabels ? { hiddenLabels: input.hiddenLabels } : {}),
    ...(input.judgeOptions ? { judgeOptions: input.judgeOptions } : {}),
    ...(input.graderOptions ? { graderOptions: input.graderOptions } : {}),
    ...(input.map ? { map: input.map } : {}),
    ...(input.build ? { build: input.build } : {}),
  });
  const digest = unitDigest(input.key, input.unitId, input.unit, {
    ...(input.graderOptions ? { graderOptions: input.graderOptions } : {}),
    ...(input.judgeOptions ? { judgeOptions: input.judgeOptions } : {}),
  });
  const key = qualificationKey({ config: input.config, digest, versions });
  const gate = evaluateCalibrationGate({
    plan: planned.evidence,
    config: input.config,
    observations: input.observations,
    rubricVersion: versions.rubricVersion,
    protocolVersion: versions.protocolVersion,
    calibrationIdentity: key,
    ...(input.map ? { map: input.map } : {}),
  });
  const keyMatches = input.expectedKey === undefined || input.expectedKey === key;
  return {
    qualified: gate.pass && keyMatches,
    key,
    keyMatches,
    gate,
    provenance: { keyHash: input.key.keyHash },
  };
}
