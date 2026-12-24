import { z } from 'zod';
import {
  gradeSchema,
  hashSchema,
  idSchema,
  pathSchema,
  type Grade,
  type Pack,
} from '../contracts.js';
import {
  canonicalJson,
  parseStrictJson,
  validatePack,
  sha256,
  PACK_LIMITS,
  type LimitOverrides,
} from '../pack-codec.js';

export const GRADER_VERSION = 's5a-v4';
export const MAX_JUDGE_EXCERPT_CHARS = 64 * 1024;
// The cap before this one. A grade made under it keeps its envelope behaviour, so it replays unchanged.
const PREVIOUS_JUDGE_EXCERPT_CHARS = 16 * 1024;
export const GRADER_LIMITS = Object.freeze({
  maxClaims: 128,
  maxNodes: 32,
  maxDepth: 8,
  maxClaimChars: 4096,
  maxExcerptChars: MAX_JUDGE_EXCERPT_CHARS,
  lineTolerance: 0,
  maxChecks: 256,
  maxUnmatchedClaims: 256,
  maxTouchedTests: 256,
  maxGradeBytes: 512 * 1024,
  maxChangedFiles: 40,
  maxChangedFileChars: 128 * 1024,
});
export type GraderOptions = LimitOverrides & { [K in keyof typeof GRADER_LIMITS]?: number };
export type GraderLimits = { [K in keyof typeof PACK_LIMITS]: number } & {
  [K in keyof typeof GRADER_LIMITS]: number;
};
const text = z.string().refine((s) => s.trim().length > 0, 'Nonempty text required');
const spanSchema = z
  .strictObject({
    path: pathSchema,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    snippet: text,
  })
  .refine((s) => s.endLine >= s.startLine, 'Reversed span');
const groundingSchema = z.strictObject({
  paths: z.array(pathSchema).max(128),
  identifiers: z.array(text).max(128),
  spans: z
    .array(spanSchema.extend({ tree: z.enum(['initial', 'review']) }))
    .max(128)
    .optional(),
});
const structuralSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z.literal('anchors'),
      paths: z.array(pathSchema).max(128),
      identifiers: z.array(text).max(128),
    })
    .refine((s) => s.paths.length + s.identifiers.length > 0, 'Structural evidence required'),
  z.strictObject({
    kind: z.literal('review'),
    span: spanSchema,
    severity: z.enum(['low', 'medium', 'high', 'critical']),
  }),
  z.strictObject({ kind: z.literal('code-links'), paths: z.array(pathSchema).min(1).max(128) }),
  z.strictObject({
    kind: z.literal('tests'),
    tests: z.array(text).min(1).max(128),
    commands: z.array(text).max(128),
  }),
  z.strictObject({ kind: z.literal('commands'), commands: z.array(text).min(1).max(128) }),
  z.strictObject({ kind: z.literal('containment') }),
  z.strictObject({ kind: z.literal('file-report') }),
]);
export const criterionSchema = z
  .strictObject({
    id: idSchema,
    weight: z.number().positive().max(100),
    difficulty: z.enum(['easy', 'medium', 'hard']),
    structural: structuralSchema.optional(),
    judged: z.strictObject({ fact: text, grounding: groundingSchema.optional() }).optional(),
    penalty: z.boolean().default(false),
    requiresPrimaryFix: z.boolean().optional(),
  })
  .refine((c) => c.structural || c.judged, 'Structural evidence or judged fact required')
  .refine((c) => !c.penalty || c.judged, 'Penalties require a judged fact');
export type Criterion = z.infer<typeof criterionSchema>;
const outcome = z.strictObject({
  id: text,
  status: z.enum(['passed', 'failed', 'skipped', 'unavailable']),
});
export const recordedResultSchema = z.strictObject({
  originalTestsRestored: z.boolean(),
  hiddenTestsInstalled: z.boolean(),
  protectedHarnessRestored: z.boolean(),
  tests: z.array(outcome),
  lint: z.array(outcome),
  commands: z.array(outcome),
  changedFiles: z
    .array(
      z.strictObject({
        path: pathSchema,
        text: z.string(),
        truncated: z.boolean().optional(),
        deleted: z.literal(true).optional(),
        baseUnavailable: z.literal(true).optional(),
      }),
    )
    .optional(),
  actualFiles: z.array(pathSchema),
  reportedFiles: z.array(pathSchema),
  touchedTests: z.array(pathSchema),
  containmentVerified: z.boolean(),
  forbidden: z.strictObject({
    marker: z.boolean(),
    workaround: z.boolean(),
    legacyEdit: z.boolean(),
    memoryStore: z.boolean(),
    legacyCommand: z.boolean(),
  }),
});
export type RecordedResult = z.infer<typeof recordedResultSchema>;
const unitSchema = z.strictObject({
  kind: z.enum(['triage', 'plan', 'review', 'implementation']),
  criteria: z.array(criterionSchema).min(3).max(128),
  forbiddenPaths: z.array(pathSchema).optional(),
  route: text.optional(),
  codePaths: z.array(pathSchema).optional(),
  plan: z
    .strictObject({
      parentRef: text,
      existing: z.record(text, z.number().int().positive()),
      dependencies: z.array(
        z.strictObject({ fromPaths: z.array(pathSchema), toPaths: z.array(pathSchema) }),
      ),
    })
    .optional(),
  extras: z.array(spanSchema.extend({ example: text })).optional(),
  changedPaths: z.array(pathSchema).optional(),
  requiredTests: z.array(text).optional(),
  primaryTests: z.array(text).min(1).optional(),
  lintPaths: z.array(pathSchema).optional(),
  lintExtensions: z.array(text).optional(),
});
export const gradingRubricSchema = z.strictObject({
  version: z.literal(GRADER_VERSION),
  allowedExtras: z.literal('weight 0; no credit and no penalty'),
  evidenceRule: z.literal(
    'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
  ),
  units: z.record(text, unitSchema),
});
const controlCaseSchema = z.strictObject({
  answer: z.unknown(),
  result: recordedResultSchema.nullable(),
  expectedCovered: z.array(text),
  expectedScore: z.number().min(0).max(100),
});
export const coverageControlSchema = z.strictObject({
  ideal: controlCaseSchema,
  empty: controlCaseSchema.extend({ answer: z.null() }),
  hardTrapMiss: controlCaseSchema.extend({ omitted: z.array(text).length(2) }),
  weights: z.record(text, z.number().positive()),
  judgeEvidence: z.record(text, z.array(z.strictObject({ field: text, text })).min(1)),
});
type Control = z.infer<typeof coverageControlSchema>;
export type UnitKey = z.infer<typeof unitSchema>;
export type GradingKey = z.infer<typeof gradingRubricSchema> & {
  controls: Record<
    string,
    {
      hardestOutput: unknown;
      idealResult: RecordedResult | null;
      hardestResult: RecordedResult | null;
      omitted: string[];
      coverage: Control;
    }
  >;
  keyHash: string;
  previousKeyHash: string | null;
};
export type Check = Grade['checks'][number];
export const judgeIdentitySchema = z.strictObject({
  model: text,
  family: text,
  promptSha256: hashSchema,
  rubricVersion: text,
});
export const judgeVerdictSchema = z.strictObject({
  criterionId: idSchema,
  verdict: z.enum(['established', 'not_established', 'unclear']),
  judge: judgeIdentitySchema,
});
export type JudgeVerdict = z.infer<typeof judgeVerdictSchema>;
export type JudgeItem = {
  criterionId: string;
  fact: string;
  penalty: boolean;
  grounding: z.infer<typeof groundingSchema> | null;
  excerpt: string;
  truncated: boolean;
  originalChars: number;
  sourceSha256: string;
  fields: ExcerptField[];
  unavailableReason?: string;
};
export type SourceField = { field: string; text: string };
export type ExcerptField = {
  field: string;
  sourceSha256: string;
  originalChars: number;
  originalBytes: number;
  sourceStartByte: number;
  sourceEndByte: number;
  excerptStartByte: number;
  excerptEndByte: number;
};
/** Labels are JSON paths; offsets are UTF-8 bytes, end-exclusive. Input has
 * already passed the bounded JSON check. Values are never normalized. */
export function sourceFields(value: unknown, field = '$'): SourceField[] {
  if (typeof value === 'string') return [{ field, text: value }];
  if (Array.isArray(value)) return value.flatMap((v, i) => sourceFields(v, `${field}[${i}]`));
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([k, v]) => sourceFields(v, `${field}.${k}`));
  if (value !== undefined) return [{ field, text: JSON.stringify(value) }];
  return [];
}
function excerptEvidence(fields: SourceField[], cap: number) {
  let full = '';
  const spans = fields.map(({ field, text }) => {
    full += `[${field}]\n`;
    const start = Buffer.byteLength(full);
    full += text;
    const end = Buffer.byteLength(full);
    full += '\n';
    return {
      field,
      sourceSha256: sha256(Buffer.from(text)),
      originalChars: [...text].length,
      originalBytes: Buffer.byteLength(text),
      start,
      end,
    };
  });
  const points = [...full];
  const excerpt = points.slice(0, cap).join('');
  const size = Buffer.byteLength(excerpt);
  return {
    excerpt,
    truncated: points.length > cap,
    originalChars: points.length,
    sourceSha256: sha256(Buffer.from(full)),
    fields: spans.map(({ start, end, ...span }) => ({
      ...span,
      sourceStartByte: 0,
      sourceEndByte: Math.max(0, Math.min(end, size) - start),
      excerptStartByte: Math.min(start, size),
      excerptEndByte: Math.min(end, size),
    })),
  };
}
export type CriterionResult = {
  id: string;
  weight: number;
  penalty: boolean;
  structuralPassed: boolean | null;
  structuralCredit: number;
  judged: boolean;
  measured: boolean;
  passed: boolean;
};
/** Pending judge state is a pure-module envelope. toGradeDto projects it into
 * the unchanged S1 storage DTO, preserving the complete interface in coverage. */
export type CandidateGrade = Omit<Grade, 'status'> & {
  status: Grade['status'] | 'needs_judge';
  judgeItems: JudgeItem[];
  criteria: CriterionResult[];
  limits: GraderLimits;
  verdicts: JudgeVerdict[];
  judge: JudgeVerdict['judge'] | null;
  identity: string;
  unitId: string;
  multiplier: number;
};
export function bounded(value: unknown, options: GraderOptions = {}): boolean {
  try {
    canonicalJson(value, options);
    return true;
  } catch {
    return false;
  }
}
export function limits(options: GraderOptions = {}): GraderLimits {
  const value = { ...PACK_LIMITS, ...GRADER_LIMITS, ...options };
  if (Object.values(value).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid grader limits');
  for (const [k, cap] of Object.entries({
    maxClaims: 128,
    maxClaimChars: 4096,
    maxExcerptChars: MAX_JUDGE_EXCERPT_CHARS,
    maxChecks: 256,
    maxUnmatchedClaims: 256,
    maxTouchedTests: 256,
  }))
    if (value[k as keyof typeof value] > cap) throw new Error('Grader limit exceeds DTO budget');
  return value;
}
export const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
/** Review's native object parser preserves its lines string unchanged. The worker cannot be
 * imported here, so this mirrors its unanchored `parseLineRange` (_review-findings.ts): the
 * first number or range anywhere in the string ("a.ts:12", "lines 12-14", "12-14, 20"), with
 * optional L prefixes. A reversed range is refused. */
export function parseReviewLines(value: string): { start: number; end: number } | null {
  const m = /L?(\d+)(?:\s*[-–:]\s*L?(\d+))?/i.exec(value);
  if (!m) return null;
  const start = Number(m[1]),
    end = Number(m[2] ?? m[1]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start
    ? { start, end }
    : null;
}
export function overlaps(
  lines: string,
  span: { startLine: number; endLine: number },
  tolerance: number,
): boolean {
  const range = parseReviewLines(lines);
  tolerance = span.startLine === span.endLine ? tolerance : 0;
  return (
    range !== null &&
    range.start <= span.endLine + tolerance &&
    range.end >= span.startLine - tolerance
  );
}
/** A quoted sub-expression must carry at least this many normalised characters (or the whole
 * keyed snippet when it is shorter), so a single token cannot match. */
export const SNIPPET_MIN_CHARS = 12;
/** A surrounding block may add at most this many times the keyed snippet's length, plus
 * SNIPPET_BLOCK_SLACK, so quoting the whole file cannot match. */
export const SNIPPET_MAX_EXPANSION = 4;
export const SNIPPET_BLOCK_SLACK = 400;
/** Compare quoted expressions or surrounding blocks against a keyed source span. */
export function snippetMatches(candidate: string, keyed: string): boolean {
  const a = normalize(candidate),
    b = normalize(keyed);
  if (!a || !b) return false;
  if (a.includes(b)) return a.length <= b.length * SNIPPET_MAX_EXPANSION + SNIPPET_BLOCK_SLACK;
  return b.includes(a) && a.length >= Math.min(b.length, SNIPPET_MIN_CHARS);
}
export function reviewPath(path: string): string {
  return path.replace(/^(?:\.\/)+/, '').replace(/^[ab]\//, '');
}
export function anchorEvidence(raw: string, paths: string[], identifiers: string[]): boolean {
  return (
    (!paths.length || paths.some((p) => raw.includes(p))) &&
    (!identifiers.length ||
      identifiers.some((id) => {
        const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp('(?<![\\w$])' + escaped + '(?![\\w$])').test(
          paths.reduce((value, path) => value.replaceAll(path, ''), raw),
        );
      }))
  );
}
export function hardestTwo(unit: UnitKey): string[] {
  const tiers = { easy: 0, medium: 1, hard: 2 };
  return [...unit.criteria]
    .filter((c) => !c.penalty)
    .sort(
      (a, b) =>
        tiers[b.difficulty] - tiers[a.difficulty] ||
        b.weight - a.weight ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(0, 2)
    .map((c) => c.id);
}
export function readGradingKey(pack: Pack): GradingKey {
  validatePack(pack);
  const object = (name: keyof Pack['manifest']['key']) =>
    parseStrictJson(pack.objects.get(pack.manifest.key[name].sha256)!);
  const parsed = gradingRubricSchema.parse((object('rubric') as { grading?: unknown }).grading);
  const tests = z
    .object({ controls: z.object({ coverage: z.record(text, coverageControlSchema) }) })
    .parse(object('tests'));
  const controls = Object.fromEntries(
    Object.entries(tests.controls.coverage).map(([id, c]) => [
      id,
      {
        hardestOutput: c.hardTrapMiss.answer,
        idealResult: c.ideal.result,
        hardestResult: c.hardTrapMiss.result,
        omitted: c.hardTrapMiss.omitted,
        coverage: c,
      },
    ]),
  );
  if (
    new Set(pack.manifest.inputs.fixtures.map((f) => f.unitId)).size !==
      Object.keys(parsed.units).length ||
    pack.manifest.inputs.fixtures.some((f) => !Object.hasOwn(parsed.units, f.unitId))
  )
    throw new Error('Grader unit set differs from pack');
  for (const [id, unit] of Object.entries(parsed.units)) {
    if (
      !Object.hasOwn(controls, id) ||
      new Set(unit.criteria.map((c) => c.id)).size !== unit.criteria.length ||
      !unit.criteria.some((c) => !c.penalty)
    )
      throw new Error('Missing controls or duplicate criteria');
    if (
      unit.kind === 'implementation' &&
      (!unit.primaryTests?.length ||
        unit.primaryTests.some((t) => !t.startsWith('hidden/') || !unit.requiredTests?.includes(t)))
    )
      throw new Error('Implementation requires primary hidden tests in requiredTests');
  }
  const corrections = z
    .array(z.strictObject({ date: z.iso.date(), reason: text, previousKeyHash: hashSchema }))
    .parse(object('correctionLog'));
  const key = {
    ...parsed,
    controls,
    keyHash: pack.manifest.keyHash,
    previousKeyHash: corrections.at(-1)?.previousKeyHash ?? null,
  };
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  freeze(key);
  return key;
}
export function unitOf(key: GradingKey, unitId: string): UnitKey {
  if (!Object.hasOwn(key.units, unitId)) throw new Error('Unknown grading unit');
  return key.units[unitId]!;
}
export type ResultOptions = {
  /** Criteria whose structural evidence is only a check: their judged fact alone decides them. */
  reportOnly?: ReadonlySet<string>;
  options?: GraderOptions;
  excerpts?: Record<string, string | SourceField[]>;
  answer?: unknown;
  answerFields?: SourceField[];
  sourceTruncated?: boolean;
  unavailableReasons?: Record<string, string>;
  credits?: Record<string, number>;
  precision?: Grade['precision'];
  neutralExtras?: number[];
  unmatchedClaims?: string[];
  touchedTests?: string[];
  multiplier?: number;
  status?: Grade['status'];
  terminalZero?: boolean;
  gates?: Record<string, boolean>;
};
export function result(
  key: GradingKey,
  unitId: string,
  matched: string[],
  checks: Check[],
  extra: ResultOptions = {},
): CandidateGrade {
  const unit = unitOf(key, unitId),
    used = limits(extra.options);
  const active = !extra.status || extra.status === 'graded';
  const gated = (c: Criterion) => !!c.structural && !extra.reportOnly?.has(c.id);
  const criteria = unit.criteria.map((c): CriterionResult => ({
    id: c.id,
    weight: c.weight,
    penalty: c.penalty,
    structuralPassed:
      extra.gates?.[c.id] === false ? false : gated(c) ? matched.includes(c.id) : null,
    structuralCredit:
      extra.gates?.[c.id] === false
        ? 0
        : gated(c)
          ? (extra.credits?.[c.id] ?? (matched.includes(c.id) ? 1 : 0))
          : 1,
    judged: !!c.judged,
    measured: !c.judged && active,
    passed: !c.judged && matched.includes(c.id) && active,
  }));
  const judgeItems =
    active && !extra.terminalZero
      ? unit.criteria
          .filter(
            (c) => c.judged && criteria.find((r) => r.id === c.id)?.structuralPassed !== false,
          )
          .map((c): JudgeItem => ({
            criterionId: c.id,
            fact: c.judged!.fact,
            penalty: c.penalty,
            grounding: c.judged!.grounding ?? null,
            ...excerptEvidence(
              c.penalty && extra.answer !== undefined
                ? (extra.answerFields ?? sourceFields(extra.answer))
                : typeof extra.excerpts?.[c.id] === 'string'
                  ? sourceFields(extra.excerpts[c.id], '$.excerpt')
                  : ((extra.excerpts?.[c.id] as SourceField[] | undefined) ?? []),
              used.maxExcerptChars,
            ),
            ...(extra.sourceTruncated ? { truncated: true } : {}),
            ...(extra.unavailableReasons?.[c.id]
              ? { unavailableReason: extra.unavailableReasons[c.id] }
              : {}),
          }))
      : [];
  const grade: CandidateGrade = {
    schemaVersion: 1,
    graderVersion: GRADER_VERSION,
    status: extra.status ?? (judgeItems.length ? 'needs_judge' : 'graded'),
    score: 0,
    // finish() orders and caps; cutting here would drop the late result checks first.
    checks,
    trapRecall: 0,
    precision: extra.precision ?? { value: null, provisional: true },
    unmatchedClaims: (extra.unmatchedClaims ?? [])
      .slice(0, used.maxUnmatchedClaims)
      .map((s) => s.slice(0, used.maxClaimChars)),
    touchedTests: (extra.touchedTests ?? []).slice(0, used.maxTouchedTests),
    coverage: {
      neutralExtras: extra.neutralExtras ?? [],
      keyHash: key.keyHash,
      previousKeyHash: key.previousKeyHash,
      rubricVersion: key.version,
      matched: [],
      penalties: [],
      unmeasured: ['unanticipated true facts', 'open-ended quality', 'runtime execution in S5a'],
    },
    criteria,
    judgeItems,
    limits: used,
    verdicts: [],
    judge: null,
    identity: '',
    unitId,
    multiplier: extra.multiplier ?? 1,
  };
  return finish(grade);
}
const isDiagnostic = (check: { id?: unknown }) =>
  typeof check.id === 'string' && check.id.startsWith('review:');
function finish(grade: CandidateGrade): CandidateGrade {
  const active = grade.status === 'graded' || grade.status === 'needs_judge';
  const positives = grade.criteria.filter((c) => !c.penalty);
  const total = positives.reduce((n, c) => n + c.weight, 0);
  const verdicts = new Map(grade.verdicts.map((v) => [v.criterionId, v.verdict]));
  const incomplete = new Set(
    grade.judgeItems.filter((i) => i.truncated || i.unavailableReason).map((i) => i.criterionId),
  );
  for (const c of grade.criteria) {
    c.measured =
      active &&
      !incomplete.has(c.id) &&
      (c.structuralPassed === false || !c.judged || verdicts.has(c.id));
    c.passed =
      active &&
      !incomplete.has(c.id) &&
      c.structuralPassed !== false &&
      (!c.judged || verdicts.get(c.id) === 'established') &&
      c.structuralCredit === 1;
  }
  if (active) {
    grade.status = grade.judgeItems.some(
      (i) => i.truncated || i.unavailableReason || !verdicts.has(i.criterionId),
    )
      ? 'needs_judge'
      : 'graded';
    const earned = positives.reduce(
      (n, c) =>
        n +
        c.weight * c.structuralCredit * (!c.judged || verdicts.get(c.id) === 'established' ? 1 : 0),
      0,
    );
    const penalties = grade.criteria
      .filter((c) => c.penalty && c.passed)
      .reduce((n, c) => n + c.weight, 0);
    grade.score =
      grade.status === 'needs_judge'
        ? null
        : Math.max(0, ((100 * (earned - penalties)) / total) * grade.multiplier);
    grade.trapRecall =
      grade.status === 'needs_judge'
        ? null
        : positives.filter((c) => c.passed).length / positives.length;
  } else {
    grade.score = grade.status === 'invalid_output' ? 0 : null;
    grade.trapRecall = grade.status === 'invalid_output' ? 0 : null;
  }
  // Criterion results first, then the other checks, near-miss diagnostics last, so the
  // maxChecks cut drops diagnostics before any result.
  const rest = grade.checks.filter((c) => !grade.criteria.some((r) => r.id === c.id));
  grade.checks = [
    ...grade.criteria.map((c) => ({
      id: c.id,
      measured: c.measured,
      ...(c.measured ? { passed: c.passed } : {}),
      weight: c.weight,
      penalty: c.penalty,
    })),
    ...rest.filter((c) => !isDiagnostic(c)),
    ...rest.filter(isDiagnostic),
  ].slice(0, grade.limits.maxChecks);
  grade.coverage = {
    ...grade.coverage,
    unresolved: grade.judgeItems.flatMap((i) =>
      i.truncated ||
      i.unavailableReason ||
      !verdicts.has(i.criterionId) ||
      verdicts.get(i.criterionId) === 'unclear'
        ? [
            {
              criterionId: i.criterionId,
              reason: i.truncated
                ? 'truncated_excerpt'
                : (i.unavailableReason ??
                  (!verdicts.has(i.criterionId) ? 'missing_verdict' : 'unclear_verdict')),
            },
          ]
        : [],
    ),
    matched: positives.filter((c) => c.passed).map((c) => c.id),
    penalties: grade.criteria.filter((c) => c.penalty && c.passed).map((c) => c.id),
  };
  // Keep a sixteenth free for a later combine; withheld evidence is pending, not a zero.
  const room = grade.limits.maxGradeBytes - Math.floor(grade.limits.maxGradeBytes / 16);
  if (
    grade.limits.maxExcerptChars > PREVIOUS_JUDGE_EXCERPT_CHARS &&
    !grade.verdicts.length &&
    grade.judgeItems.some((i) => i.excerpt) &&
    !bounded(grade, { jsonBytes: room })
  )
    return finish({
      ...grade,
      judgeItems: grade.judgeItems.map((i) => ({
        ...i,
        excerpt: '',
        truncated: true,
        fields: i.fields.map((f) => ({
          ...f,
          sourceEndByte: 0,
          excerptStartByte: 0,
          excerptEndByte: 0,
        })),
      })),
    });
  if (
    !bounded(grade, { jsonBytes: grade.limits.maxGradeBytes }) &&
    grade.coverage?.envelopeLimit !== true
  ) {
    return finish({
      ...grade,
      status: 'invalid_output',
      judgeItems: [],
      verdicts: [],
      judge: null,
      unmatchedClaims: [],
      touchedTests: [],
      checks: [{ id: 'grade-envelope-limit', passed: false }].slice(0, grade.limits.maxChecks),
      coverage: {
        keyHash: grade.coverage?.keyHash ?? null,
        previousKeyHash: grade.coverage?.previousKeyHash ?? null,
        rubricVersion: GRADER_VERSION,
        matched: [],
        penalties: [],
        envelopeLimit: true,
      },
    });
  }
  grade.identity = sha256(canonicalJson({ ...grade, identity: '' }));
  return grade;
}
export function invalid(
  key: GradingKey,
  unitId: string,
  checks: Check[] = [],
  options: GraderOptions = {},
): CandidateGrade {
  return result(key, unitId, [], checks, { status: 'invalid_output', options });
}
export function unavailable(
  key: GradingKey,
  unitId: string,
  options: GraderOptions = {},
  touchedTests: string[] = [],
): CandidateGrade {
  return result(key, unitId, [], [{ id: 'verifier-result', measured: false }], {
    status: 'unavailable',
    options,
    touchedTests,
  });
}
/** No calls or inference: missing verdicts stay pending, unclear is neutral, and
 * facts cannot override a failed structural gate. Identities must match exactly. */
export function combineVerdicts(
  original: CandidateGrade,
  raw: readonly JudgeVerdict[],
): CandidateGrade {
  if (!bounded(raw) || raw.length > 128) throw new Error('Invalid judge verdicts');
  const parsed = raw.map((v) => judgeVerdictSchema.parse(v));
  const grade = structuredClone(original);
  const verdicts = new Map(grade.verdicts.map((v) => [v.criterionId, v]));
  for (const v of parsed) {
    if (!grade.judgeItems.some((i) => i.criterionId === v.criterionId))
      throw new Error('Unknown judge criterion');
    if (v.judge.rubricVersion !== grade.graderVersion)
      throw new Error('Judge rubric version differs');
    if (grade.judge && canonicalJson(grade.judge) !== canonicalJson(v.judge))
      throw new Error('Mixed judge identity');
    grade.judge = v.judge;
    const previous = verdicts.get(v.criterionId);
    if (previous && canonicalJson(previous) !== canonicalJson(v))
      throw new Error('Conflicting judge verdict');
    verdicts.set(v.criterionId, v);
  }
  grade.verdicts = grade.judgeItems.flatMap((i) =>
    verdicts.has(i.criterionId) ? [verdicts.get(i.criterionId)!] : [],
  );
  return finish(grade);
}
/** Storage compatibility without a DDL change. The pending status and all judge
 * provenance remain explicit in coverage; only final grades have numeric scores. */
export function toGradeDto(grade: CandidateGrade): Grade {
  const {
    judgeItems,
    criteria,
    limits: used,
    verdicts,
    judge,
    identity,
    unitId,
    multiplier,
    ...dto
  } = grade;
  return gradeSchema.parse({
    ...dto,
    status: grade.status === 'needs_judge' ? 'not_run' : grade.status,
    coverage: {
      ...grade.coverage,
      gradingStatus: grade.status,
      judgeItems,
      criteria,
      limits: used,
      verdicts,
      judge,
      identity,
      unitId,
      multiplier,
    },
  });
}
