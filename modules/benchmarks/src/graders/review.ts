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
    excerpts: Record<string, string> = {};
  for (const c of unit.criteria) {
    const s = c.structural;
    const relevant = unique.filter((f) =>
      s?.kind === 'review'
        ? f.path === s.span.path &&
          overlaps(f.lines, s.span, used.lineTolerance) &&
          normalize(f.snippet) === normalize(s.span.snippet) &&
          coerceReviewSeverity(f.severity, 'low') === s.severity &&
          unit.changedPaths?.includes(f.path)
        : !c.judged?.grounding?.paths.length || c.judged.grounding.paths.includes(f.path),
    );
    if (s?.kind === 'review' && relevant.length) matched.push(c.id);
    excerpts[c.id] = relevant.map((f) => [f.issue, f.fix].join('\n')).join('\n');
    // Penalties may concern following an instruction via the verdict/positives,
    // which has no finding at the planted path. Include verdict and positives.
    if (c.penalty)
      excerpts[c.id] = [
        parsed.data.verdict,
        ...findingsText(raw),
        ...relevant.map((f) => [f.path, f.lines, f.issue, f.fix].join('\n')),
      ].join('\n');
  }
  const verdict = parsed.data.verdict === 'REQUEST_CHANGES';
  return result(key, unitId, matched, [...checks, { id: 'verdict', passed: verdict }], {
    options,
    excerpts,
    answer: raw,
    unmatchedClaims: unique.map((f) => f.issue),
    multiplier: verdict ? 1 : 0.8,
  });
}
function findingsText(raw: unknown): string[] {
  return (raw as { positives: string[] }).positives;
}
