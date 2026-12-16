import type { Grade } from '../contracts.js';
import {
  bounded,
  claimSchema,
  clauses,
  invalid,
  limits,
  evidenceMatch,
  result,
  stance,
  unitOf,
  type Claim,
  type Criterion,
  type GraderOptions,
  type GradingKey,
} from './common.js';

export function assessClaims(criteria: Criterion[], claims: Claim[], options: GraderOptions = {}) {
  const matched = new Set<string>();
  const unmatched = new Set<string>();
  const ambiguous: string[] = [];
  const negated: string[] = [];
  for (const original of claims)
    for (const text of clauses(original.text)) {
      const claim = { ...original, text };
      const effective = claim.stance === 'affirmed' ? stance(claim.text) : claim.stance;
      if (effective !== 'affirmed') {
        (effective === 'ambiguous' ? ambiguous : negated).push(claim.text);
        unmatched.add(claim.text);
        continue;
      }
      const hits = criteria
        .map((c) => ({ c, width: evidenceMatch(claim.text, c, options) }))
        .filter((hit): hit is { c: Criterion; width: number } => hit.width !== null)
        .sort((a, b) => a.width - b.width || (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0));
      if (!hits.length) unmatched.add(claim.text);
      else matched.add(hits[0]!.c.id);
    }
  return { matched: [...matched], unmatched: [...unmatched], ambiguous, negated };
}
/** Claims need a relationship and grounding, never a trap id or keyword alone. */
export function gradeAnswerKey(
  key: GradingKey,
  unitId: string,
  raw: unknown,
  options: GraderOptions = {},
): Grade {
  const unit = unitOf(key, unitId);
  if (!bounded(raw, options) || !Array.isArray(raw) || raw.length > limits(options).maxClaims)
    return invalid(key, unitId);
  const claims: Claim[] = [];
  for (const value of raw) {
    const parsed = claimSchema.safeParse(value);
    if (!parsed.success || parsed.data.text.length > limits(options).maxClaimChars)
      return invalid(key, unitId);
    claims.push(parsed.data);
  }
  const a = assessClaims(unit.criteria, claims, options);
  const precision = a.matched.length
    ? a.matched.length / (a.matched.length + a.unmatched.length)
    : null;
  return result(key, unitId, a.matched, [], {
    precision: { value: precision, provisional: a.unmatched.length > 0 },
    unmatchedClaims: a.unmatched,
    coverage: {
      keyHash: key.keyHash,
      previousKeyHash: key.previousKeyHash,
      rubricVersion: key.version,
      matched: a.matched,
      ambiguousClaims: a.ambiguous.map((t) => a.unmatched.indexOf(t)),
      negatedClaims: a.negated.map((t) => a.unmatched.indexOf(t)),
      unmeasured: ['unanticipated true facts', 'prose quality'],
    },
  });
}
