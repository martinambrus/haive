import {
  bounded,
  claimSchema,
  anchorEvidence,
  invalid,
  limits,
  result,
  unitOf,
  type GraderOptions,
  type GradingKey,
} from './common.js';

/** Raw claims are evidence for a later judge. Code anchors can establish only
 * the structural check explicitly requested by the key, never factual meaning. */
export function gradeAnswerKey(
  key: GradingKey,
  unitId: string,
  raw: unknown,
  options: GraderOptions = {},
) {
  const used = limits(options);
  if (!bounded(raw, options) || !Array.isArray(raw) || raw.length > used.maxClaims)
    return invalid(key, unitId, [], options);
  const claims: string[] = [];
  for (const value of raw) {
    const parsed = claimSchema.safeParse(value);
    if (!parsed.success || parsed.data.text.length > used.maxClaimChars)
      return invalid(key, unitId, [], options);
    claims.push(parsed.data.text);
  }
  if (!claims.length) return invalid(key, unitId, [], options);
  const text = claims.join('\n');
  const unit = unitOf(key, unitId);
  const matched = unit.criteria
    .filter(
      (c) =>
        c.structural?.kind === 'anchors' &&
        anchorEvidence(text, c.structural.paths, c.structural.identifiers),
    )
    .map((c) => c.id);
  return result(key, unitId, matched, [], {
    options,
    excerpts: Object.fromEntries(unit.criteria.map((c) => [c.id, text])),
    unmatchedClaims: claims,
  });
}
