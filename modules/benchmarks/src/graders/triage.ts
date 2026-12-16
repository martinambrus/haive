import { z } from 'zod';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import { gradeAnswerKey } from './answer-key.js';
import {
  GRADER_LIMITS,
  bounded,
  invalid,
  result,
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
  if (!bounded(raw, options)) return invalid(key, unitId);
  const native = parseNativeTriageObject(raw);
  const strict = strictSchema.safeParse(raw);
  const checks = [
    { id: 'native', passed: native !== null },
    { id: 'strict', passed: strict.success },
    { id: 'classification', passed: native?.recommended === unit.route },
  ];
  if (!strict.success || !native) return invalid(key, unitId, checks);
  if (native.recommended !== unit.route)
    return result(key, unitId, [], [...checks, { id: 'wrong_route', passed: false }]);
  const grade = gradeAnswerKey(
    key,
    unitId,
    [{ text: strict.data.rationale, stance: 'affirmed' }],
    options,
  );
  grade.checks.unshift(...checks);
  return grade;
}
