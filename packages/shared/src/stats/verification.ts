import type { schema } from '@haive/database';
import { GATE_SIGNALS } from '../constants/gate-signals.js';

export type VerificationStamp = NonNullable<
  (typeof schema.tasks.$inferSelect)['verificationStamp']
>;
export type VerificationCheck = keyof VerificationStamp['checks'];
export type VerificationResult = VerificationStamp['checks'][VerificationCheck];

const isAcceptedBlock = (value: unknown): boolean => {
  const block = value as { signal?: unknown; reason?: unknown } | null;
  return (
    typeof block?.signal === 'string' &&
    Object.hasOwn(GATE_SIGNALS, block.signal) &&
    typeof block.reason === 'string' &&
    block.reason.length > 0
  );
};

/** In trailer order. */
export const VERIFICATION_CHECKS = [
  'tests',
  'lint',
  'typecheck',
  'test_management',
  'validation',
  'browser',
  'review',
  'qa',
  'smoke',
] as const satisfies readonly VerificationCheck[];
export const VERIFICATION_RESULTS: readonly VerificationResult[] = [
  'passed',
  'failed',
  'not_run',
  'accepted_risk',
  'stale',
  'none',
];

/** The stored jsonb is never trusted: null unless every field has the expected shape. */
export function parseVerificationStamp(value: unknown): VerificationStamp | null {
  const s = value as Partial<VerificationStamp> | null | undefined;
  if (!s || s.version !== 1 || !Number.isInteger(s.round)) return null;
  if (s.build !== null && typeof s.build !== 'string') return null;
  const checks = s.checks;
  if (!checks || typeof checks !== 'object') return null;
  if (!VERIFICATION_CHECKS.every((name) => VERIFICATION_RESULTS.includes(checks[name])))
    return null;
  const blocks: unknown = s.acceptedBlocks;
  if (blocks !== undefined && !(Array.isArray(blocks) && blocks.every(isAcceptedBlock)))
    return null;
  return s as VerificationStamp;
}

export interface VerificationSummary {
  stamped: number;
  unstamped: number;
  checks: { check: VerificationCheck; counts: Record<VerificationResult, number> }[];
}

export function summarizeVerificationStamps(stamps: readonly unknown[]): VerificationSummary {
  const checks = VERIFICATION_CHECKS.map((check) => ({
    check,
    counts: Object.fromEntries(VERIFICATION_RESULTS.map((result) => [result, 0])) as Record<
      VerificationResult,
      number
    >,
  }));
  let stamped = 0;
  for (const value of stamps) {
    const stamp = parseVerificationStamp(value);
    if (!stamp) continue;
    stamped++;
    for (const row of checks) row.counts[stamp.checks[row.check]]++;
  }
  return { stamped, unstamped: stamps.length - stamped, checks };
}
