import { z } from 'zod';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import {
  GRADER_LIMITS,
  anchorEvidence,
  limits,
  bounded,
  invalid,
  result,
  sourceFields,
  unitOf,
  type GraderOptions,
  type GradingKey,
} from './common.js';

/** Faithful object branch of worker parseTriageOutput; caller supplies parsed output.
 * Raw/fenced text extraction remains the runner's boundary, not a second JSON repairer. */
export function parseNativeTriageObject(raw: unknown) {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.recommended !== 'string' ||
    !(EXECUTION_PATHS as readonly string[]).includes(o.recommended)
  )
    return null;
  const p = o.plan_candidate as Record<string, unknown> | null;
  const parts =
    p && Array.isArray(p.parts)
      ? p.parts.filter((s): s is string => typeof s === 'string' && s.trim() !== '').slice(0, 12)
      : [];
  const reason = p && typeof p.reason === 'string' ? p.reason.trim() : '';
  return {
    recommended: o.recommended,
    rationale: typeof o.rationale === 'string' ? o.rationale : '',
    planCandidate: parts.length >= 2 && reason ? { reason, parts } : null,
  };
}
const strictSchema = z.object({
  recommended: z.enum(EXECUTION_PATHS),
  rationale: z.string().trim().min(1).max(GRADER_LIMITS.maxClaimChars),
  confidence: z.enum(['low', 'medium', 'high']),
});
export function gradeTriage(
  key: GradingKey,
  unitId: string,
  raw: unknown,
  options: GraderOptions = {},
) {
  const unit = unitOf(key, unitId);
  if (!bounded(raw, options)) return invalid(key, unitId, [], options);
  const native = parseNativeTriageObject(raw);
  const strict = strictSchema.safeParse(raw);
  const checks = [
    { id: 'native', passed: native !== null },
    { id: 'strict', passed: strict.success },
    { id: 'classification', passed: native?.recommended === unit.route },
  ];
  if (!strict.success || !native || native.rationale.length > limits(options).maxClaimChars)
    return invalid(key, unitId, checks, options);
  if (native.recommended !== unit.route)
    return result(key, unitId, [], [...checks, { id: 'wrong_route', passed: false }], {
      status: 'graded',
      options,
      multiplier: 0,
      terminalZero: true,
    });
  const matched = unit.criteria
    .filter(
      (c) =>
        c.structural?.kind === 'anchors' &&
        anchorEvidence(native.rationale, c.structural.paths, c.structural.identifiers),
    )
    .map((c) => c.id);
  // The prompt asks for one or two sentences and never for code names: where the judge reads the
  // fact, a missing anchor is reported and does not score.
  const judged = unit.criteria.filter((c) => c.judged && c.structural?.kind === 'anchors');
  checks.push(...judged.map((c) => ({ id: `anchors:${c.id}`, passed: matched.includes(c.id) })));
  return result(key, unitId, matched, checks, {
    options,
    reportOnly: new Set(judged.map((c) => c.id)),
    answer: raw,
    excerpts: Object.fromEntries(
      unit.criteria.map((c) => [c.id, sourceFields(native.rationale, '$.rationale')]),
    ),
    unmatchedClaims: [native.rationale],
  });
}
