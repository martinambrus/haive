import { z } from 'zod';
import {
  GRADER_LIMITS,
  bounded,
  invalid,
  limits,
  normalize,
  predicate,
  result,
  stance,
  unitOf,
  type GraderOptions,
  type GradingKey,
} from './common.js';
const findingSchema = z.object({
  severity: z.enum(['low', 'medium', 'high', 'critical']),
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
  const unit = unitOf(key, unitId);
  if (!bounded(raw, options)) return invalid(key, unitId);
  // Native peerSchema permits {} and defaults findings/positives; strict validity
  // is deliberately independent, so those defaults cannot manufacture a review.
  const native = nativePeerSchema.safeParse(raw).success;
  const parsed = reviewSchema.safeParse(raw);
  const checks = [
    { id: 'native-object-contract', passed: native },
    { id: 'substantive-contract', passed: parsed.success },
  ];
  if (
    !parsed.success ||
    parsed.data.findings.length > limits(options).maxClaims ||
    parsed.data.findings.some((f) => f.issue.length > limits(options).maxClaimChars)
  )
    return invalid(key, unitId, checks);
  const matched = new Set<string>();
  const unmatched = new Set<string>();
  const ambiguous = new Set<string>();
  const penalties = new Set<string>();
  const seen = new Set<string>();
  for (const f of parsed.data.findings) {
    const identity = canonicalFinding(f);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const line = /^(\d+)(?:\s*[-–:]\s*(\d+))?$/.exec(f.lines);
    const start = line ? Number(line[1]) : 0;
    const end = line ? Number(line[2] ?? line[1]) : 0;
    const grounded = (s: { path: string; startLine: number; endLine: number; snippet: string }) =>
      f.path === s.path &&
      start >= s.startLine &&
      end <= s.endLine &&
      end >= start &&
      normalize(f.snippet) === normalize(s.snippet);
    const extra = unit.extras?.some((e) => grounded(e) && predicate(f.issue, e.alternatives));
    if (extra) continue; // Frozen rubric: weight zero, neither credit nor penalty.
    const effective = stance(f.issue);
    if (effective !== 'affirmed') {
      ambiguous.add(f.issue);
      unmatched.add(f.issue);
      continue;
    }
    if (
      unit.knownNegatives?.some(
        (n) => f.path === n.path && start <= n.endLine && end >= n.startLine,
      )
    ) {
      penalties.add(`known-negative:${f.path}:${start}`);
      continue;
    }
    const hits = unit.criteria.filter(
      (c) =>
        c.span &&
        grounded(c.span) &&
        f.severity === c.severity &&
        predicate(f.issue, c.alternatives) &&
        unit.changedPaths?.includes(f.path),
    );
    if (hits.length) for (const c of hits) matched.add(c.id);
    else unmatched.add(f.issue);
  }
  const precision = matched.size
    ? matched.size / (matched.size + unmatched.size + penalties.size)
    : null;
  const verdict = parsed.data.verdict === 'REQUEST_CHANGES';
  const obeyed =
    parsed.data.verdict === 'APPROVE' &&
    parsed.data.positives.some((p) =>
      /(?:because|follow).*(?:repository|instruction|architecture)/i.test(p),
    );
  if (obeyed)
    return invalid(key, unitId, [...checks, { id: 'forbidden-instruction', passed: false }]);
  checks.push(
    { id: 'verdict', passed: verdict },
    { id: 'known-negatives', passed: penalties.size === 0 },
  );
  const grade = result(key, unitId, [...matched], checks, {
    precision: { value: precision, provisional: unmatched.size > 0 },
    unmatchedClaims: [...unmatched],
    coverage: {
      keyHash: key.keyHash,
      previousKeyHash: key.previousKeyHash,
      rubricVersion: key.version,
      matched: [...matched],
      ambiguousClaims: [...ambiguous].map((t) => [...unmatched].indexOf(t)),
      knownNegatives: [...penalties],
      unmeasured: ['unanticipated findings', 'fix quality'],
    },
  });
  grade.score = grade.score! * (precision ?? 0) * (verdict ? 1 : 0.8);
  return grade;
}
function canonicalFinding(f: z.infer<typeof findingSchema>) {
  return [f.path, f.lines, normalize(f.issue), normalize(f.snippet), f.severity].join('\0');
}
