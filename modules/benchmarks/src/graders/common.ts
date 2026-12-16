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
  type LimitOverrides,
} from '../pack-codec.js';

export const GRADER_VERSION = 's5a-v2';
export const GRADER_LIMITS = Object.freeze({
  maxClaims: 128,
  maxNodes: 32,
  maxDepth: 8,
  maxClaimChars: 4096,
  maxEvidenceTokens: 32,
});
export type GraderOptions = LimitOverrides & { [K in keyof typeof GRADER_LIMITS]?: number };
const text = z.string().min(1);
const alternatives = z.array(z.array(text).min(1)).min(1);
export const claimSchema = z.strictObject({
  text: text.max(GRADER_LIMITS.maxClaimChars),
  stance: z.enum(['affirmed', 'negated', 'ambiguous']),
});
export type Claim = z.infer<typeof claimSchema>;
const spanSchema = z.strictObject({
  path: pathSchema,
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  snippet: text,
});
export const criterionSchema = z.strictObject({
  id: idSchema,
  weight: z.number().positive().max(100),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  alternatives,
  paths: z.array(pathSchema),
  identifiers: z.array(text),
  tests: z.array(text),
  commands: z.array(text),
  source: z.enum(['evidence', 'result', 'recorded-fact', 'containment', 'file-report']),
  requiresPrimaryFix: z.boolean().optional(),
  span: spanSchema.optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
});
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
  facts: z.array(outcome),
  lint: z.array(outcome),
  commands: z.array(outcome),
  claims: z.array(claimSchema),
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
  forbiddenEffects: z.array(z.strictObject({ alternatives })).optional(),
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
  extras: z.array(spanSchema.extend({ example: text, alternatives })).optional(),
  knownNegatives: z
    .array(spanSchema.extend({ alternatives, identifiers: z.array(text) }))
    .optional(),
  changedPaths: z.array(pathSchema).optional(),
  requiredTests: z.array(text).optional(),
  primaryTests: z.array(text).min(1).optional(),
  lintPaths: z.array(pathSchema).optional(),
});
export const gradingRubricSchema = z.strictObject({
  version: z.literal(GRADER_VERSION),
  allowedExtras: z.literal('weight 0; no credit and no penalty'),
  evidenceRule: z.literal(
    'Model-neutral anchors first; relation terms are secondary within the same clause and token window; one clause credits at most one criterion',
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

export function bounded(value: unknown, options: GraderOptions = {}): boolean {
  try {
    canonicalJson(value, options);
    return true;
  } catch {
    return false;
  }
}
export function limits(options: GraderOptions = {}) {
  const result = { ...GRADER_LIMITS, ...options };
  if (
    [
      result.maxClaims,
      result.maxNodes,
      result.maxDepth,
      result.maxClaimChars,
      result.maxEvidenceTokens,
    ].some((n) => !Number.isSafeInteger(n) || n < 0)
  )
    throw new Error('Invalid grader limits');
  if (result.maxClaimChars > 4096) throw new Error('Claim text exceeds grade DTO budget');
  if (result.maxClaims > 128) throw new Error('Claim limit exceeds grade DTO budget');
  return result;
}
export const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
/** Literal relation groups are key data, never pack-supplied executable regexes. */
export function predicate(text: string, variants: string[][]): boolean {
  const value = normalize(text);
  return variants.some((group) => group.every((term) => value.includes(normalize(term))));
}
/** Boundaries leave code paths, decimals and qualified symbols intact. Sources are
 * ordinary text: authors must place grounding in the same clause as the relation. */
export function clauses(text: string): string[] {
  return text
    .split(/[;\n]+|[.!?](?=\s|$)|\bbut\b/i)
    .map((s) => s.trim())
    .filter(Boolean);
}
/** Return the narrowest token interval joining grounding and one relation group.
 * Identifiers inside path strings do not count as independent code evidence. */
export function evidenceMatch(
  clause: string,
  c: Criterion,
  options: GraderOptions = {},
  citedSpan = false,
  precedingTokens = 0,
): number | null {
  const value = normalize(clause);
  const tokens = [...value.matchAll(/\S+/g)];
  const at = (offset: number) => tokens.findIndex((t) => t.index! + t[0].length > offset);
  const occurrences = (term: string, identifiers = false): number[] => {
    const needle = normalize(term);
    const out: number[] = [];
    for (let i = value.indexOf(needle); i >= 0; i = value.indexOf(needle, i + 1)) {
      if (
        identifiers &&
        ((/[\w$]/.test(needle[0]!) && /[\w$]/.test(value[i - 1] ?? '')) ||
          (/\w/.test(needle.at(-1)!) && /\w/.test(value[i + needle.length] ?? '')))
      )
        continue;
      if (
        identifiers &&
        c.paths.some((p) => {
          const path = normalize(p);
          let pos = value.indexOf(path);
          while (pos >= 0) {
            if (i >= pos && i < pos + path.length) return true;
            pos = value.indexOf(path, pos + 1);
          }
          return false;
        })
      )
        continue;
      out.push(i);
    }
    return out;
  };
  const pathOffsets = c.paths.flatMap((p) => occurrences(p));
  const anchors = c.identifiers.flatMap((i) => occurrences(i, true));
  if (c.span) {
    const escaped = c.span.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped + '(?::|\\s+(?:L|lines?\\s*)?)([0-9]+)(?:[-–:]([0-9]+))?', 'gi');
    for (const m of value.matchAll(re)) {
      const a = Number(m[1]),
        b = Number(m[2] ?? m[1]);
      if (a >= c.span.startLine && b <= c.span.endLine && a <= b) anchors.push(m.index!);
    }
  }
  // Structured review fields anchor at the finding start, once. Later clauses
  // retain that token distance unless they supply their own inline anchors.
  if (citedSpan) {
    pathOffsets.push(0);
    anchors.push(0);
  }
  if (!pathOffsets.length) return null;
  if (!c.identifiers.length && !c.span) anchors.push(...pathOffsets);
  if (!anchors.length) return null;
  let best = citedSpan ? (evidenceMatch(clause, c, options) ?? Infinity) : Infinity;
  for (const group of c.alternatives) {
    const positions = [pathOffsets, anchors, ...group.map((t) => occurrences(t))].map((p) =>
      [...p].sort((a, b) => a - b),
    );
    if (positions.some((p) => !p.length)) continue;
    const starts = [...new Set(positions.flat())].sort((a, b) => a - b);
    for (const start of starts) {
      const chosen = positions.map((p) => p.find((i) => i >= start));
      if (chosen.some((i) => i === undefined)) continue;
      const ends = chosen.map((i, j) => i! + (j < 2 ? 1 : normalize(group[j - 2]!).length));
      const width = at(Math.max(...ends) - 1) - at(start) + 1 + (citedSpan ? precedingTokens : 0);
      if (width <= limits(options).maxEvidenceTokens) best = Math.min(best, width);
    }
  }
  return Number.isFinite(best) ? best : null;
}
export function stance(text: string): Claim['stance'] {
  if (
    /\b(perhaps|maybe|possibly|might|may|could|probably|seems?|unclear|uncertain|ambiguous)\b/i.test(
      text,
    )
  )
    return 'ambiguous';
  if (/^\s*(?:wrong|incorrect|false)\s*:/i.test(text)) return 'negated';
  if (
    /\b(not true that|false that|no evidence|wrong:|(?:is|are|was|were) not (?:the |a )?(?:cause|reason|problem)|(?:isn't|aren't|wasn't|weren't) (?:the |a )?(?:cause|reason|problem)|(?:cause|reason) is not)\b/i.test(
      text,
    )
  )
    return 'negated';
  return 'affirmed';
}
export function hardestTwo(unit: UnitKey): string[] {
  const tiers = { easy: 0, medium: 1, hard: 2 };
  return [...unit.criteria]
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
  const rubric = object('rubric') as { grading?: unknown };
  const parsed = gradingRubricSchema.parse(rubric.grading);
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
      new Set(unit.criteria.map((c) => c.id)).size !== unit.criteria.length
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
  // The parsed rubric is a fresh tree. Freeze it so a weight edit cannot keep
  // claiming the same key identity between two calls.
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
export function result(
  key: GradingKey,
  unitId: string,
  matched: string[],
  checks: Check[],
  extra: Partial<Grade> = {},
): Grade {
  const unit = unitOf(key, unitId);
  const covered = [...new Set(matched)].filter((id) => unit.criteria.some((c) => c.id === id));
  const weight = unit.criteria.reduce((n, c) => n + c.weight, 0);
  const grade = gradeSchema.parse({
    schemaVersion: 1,
    graderVersion: GRADER_VERSION,
    status: 'graded',
    score:
      (100 *
        unit.criteria.filter((c) => covered.includes(c.id)).reduce((n, c) => n + c.weight, 0)) /
      weight,
    checks: [
      ...checks,
      ...unit.criteria.map((c) => ({ id: c.id, passed: covered.includes(c.id), weight: c.weight })),
    ],
    trapRecall: covered.length / unit.criteria.length,
    precision: { value: covered.length ? 1 : null, provisional: false },
    unmatchedClaims: [],
    coverage: {
      keyHash: key.keyHash,
      previousKeyHash: key.previousKeyHash,
      rubricVersion: key.version,
      matched: covered,
      unmeasured: ['open-ended quality', 'unanticipated true facts', 'runtime execution in S5a'],
    },
    touchedTests: [],
    ...extra,
  });
  if (!bounded(grade)) return invalid(key, unitId, [{ id: 'grade-envelope-limit', passed: false }]);
  return grade;
}
export function invalid(key: GradingKey, unitId: string, checks: Check[] = []): Grade {
  return result(key, unitId, [], checks, { status: 'invalid_output', score: 0 });
}

/** Unknown verifier observations are not failed checks or zero trap recall. */
export function unavailable(key: GradingKey, unitId: string): Grade {
  const grade = result(key, unitId, [], [], {
    status: 'unavailable',
    score: null,
    trapRecall: null,
  });
  grade.checks = [
    { id: 'verifier-result', measured: false },
    ...unitOf(key, unitId).criteria.map((c) => ({ id: c.id, measured: false })),
  ];
  return grade;
}
