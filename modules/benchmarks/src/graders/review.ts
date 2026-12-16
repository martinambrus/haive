import { z } from 'zod';
import { coerceReviewSeverity } from '@haive/shared/review';
import {
  GRADER_LIMITS,
  bounded,
  invalid,
  limits,
  normalize,
  overlaps,
  result,
  sourceFields,
  snippetMatches,
  reviewPath,
  type SourceField,
  unitOf,
  type GraderOptions,
  type GradingKey,
} from './common.js';
const findingSchema = z.object({
  severity: z
    .unknown()
    .optional()
    .transform((v) => coerceReviewSeverity(v, 'low')),
  path: z.string().min(1),
  lines: z.string().min(1),
  issue: z.string().trim().min(1).max(GRADER_LIMITS.maxClaimChars),
  snippet: z.string().min(1),
  fix: z.string().trim().min(1),
});
const nativePeerSchema = z.object({
  verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'DISCUSS']).optional(),
  findings: z
    .array(
      z.object({
        issue: z.string(),
        path: z.string().optional(),
        lines: z.string().optional(),
        snippet: z.string().optional(),
        fix: z.string().optional(),
        severity: z.unknown().optional(),
      }),
    )
    .default([]),
  positives: z.array(z.string()).default([]),
});
const reviewSchema = z.object({
  verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'DISCUSS']),
  findings: z.array(findingSchema).min(1),
  positives: z.array(z.string()),
});
export function gradeReview(
  key: GradingKey,
  unitId: string,
  raw: unknown,
  options: GraderOptions = {},
) {
  const unit = unitOf(key, unitId),
    used = limits(options);
  if (!bounded(raw, options)) return invalid(key, unitId, [], options);
  const native = nativePeerSchema.safeParse(raw).success;
  const parsed = reviewSchema.safeParse(raw);
  const checks = [
    { id: 'native-object-contract', passed: native },
    { id: 'substantive-contract', passed: parsed.success },
  ];
  if (
    !parsed.success ||
    parsed.data.findings.length > used.maxClaims ||
    parsed.data.findings.some((f) => f.issue.length > used.maxClaimChars)
  )
    return invalid(key, unitId, checks, options);
  // Retain original strings for judge excerpts. The schema's trim is validation
  // only; normalization is restricted to deterministic snippet comparison.
  const findings = (raw as z.input<typeof reviewSchema>).findings;
  const seen = new Set<string>();
  const unique = findings.filter((_f, index) => {
    const p = parsed.data.findings[index]!;
    const id = [p.path, p.lines, normalize(p.issue), normalize(p.snippet), p.severity].join('\0');
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const matched: string[] = [],
    excerpts: Record<string, SourceField[]> = {};
  const matchedFindings = new Set<(typeof unique)[number]>();
  for (const c of unit.criteria) {
    const s = c.structural;
    const relevant = unique.filter((f) => {
      if (s?.kind !== 'review') return true;
      const path = reviewPath(f.path);
      if (path !== s.span.path) return false;
      const predicates = {
        lines: overlaps(f.lines, s.span, used.lineTolerance),
        snippet: snippetMatches(f.snippet, s.span.snippet),
        severity:
          coerceReviewSeverity(f.severity, 'low') === coerceReviewSeverity(s.severity, 'low'),
      };
      for (const [name, passed] of Object.entries(predicates))
        checks.push({ id: `review:${c.id}:${findings.indexOf(f)}:${name}`, passed });
      return Object.values(predicates).every(Boolean) && !!unit.changedPaths?.includes(path);
    });
    if (s?.kind === 'review' && relevant.length) {
      matched.push(c.id);
      relevant.forEach((f) => matchedFindings.add(f));
    }
    excerpts[c.id] = relevant.flatMap((f) => sourceFields(f, `$.findings[${findings.indexOf(f)}]`));
  }
  // Criterion matches take precedence: an extra never masks a keyed criterion
  // at the same location. Unmatched allowed spans are neutral, including noise.
  const neutral = unique.filter(
    (f) =>
      !matchedFindings.has(f) &&
      unit.extras?.some(
        (e) =>
          reviewPath(f.path) === e.path &&
          overlaps(f.lines, e, used.lineTolerance) &&
          snippetMatches(f.snippet, e.snippet),
      ),
  );
  const unmatched = unique.filter((f) => !matchedFindings.has(f) && !neutral.includes(f));
  const denominator = unique.length - neutral.length;

  const verdict = parsed.data.verdict === 'REQUEST_CHANGES';
  return result(key, unitId, matched, [...checks, { id: 'verdict', passed: verdict }], {
    options,
    excerpts,
    answer: raw,
    unmatchedClaims: unmatched.map((f) => f.issue),
    precision: {
      value: denominator ? matchedFindings.size / denominator : null,
      provisional: false,
    },
    neutralExtras: neutral.map((f) => findings.indexOf(f)),
    multiplier: verdict ? 1 : 0.8,
  });
}
