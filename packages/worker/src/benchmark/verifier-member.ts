import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { buildVerifierRecord, type Verification } from './grade.js';
import type { ChangedFileInput, GradeInputLimits } from './grade-inputs.js';
import type { CanaryEvidence } from './protected-verify.js';
import { buildVerifierEvidence } from './verifier-evidence.js';

/**
 * Names the verifier's behaviour in the cohort identity. Bump it together with any change to the
 * members `buildVerifierMembers` writes or to the argv of a verification container; the pin test
 * fails until both move together.
 */
export const VERIFIER_BUILD = 'verifier-v3';

/** What `runProtectedVerification` returns, or `verdictOfRefusal` for a candidate tree that could not be
 * materialized. */
export type VerifierResult = Verification & {
  candidateFaults?: number;
  evidence?: { canary?: Pick<CanaryEvidence, 'status' | 'reason'> };
};

export type VerifierMembers = {
  /** The `verifier` member. Null for an `unavailable` verdict, which writes none: replay then grades the
   * unit `unavailable`, where an incomplete marker would make it refuse the whole run. */
  verifier: Buffer | null;
  verifierEvidence: Buffer;
};

/**
 * The two run-bundle members one verification leaves for replay. The evidence follows the record that is
 * actually written, never the raw result: `buildVerifierRecord` can turn an `ok` result into `invalid`
 * (a size bound the candidate's files overflowed) or `unavailable` (a changed file outside `actualFiles`).
 * An `invalid` verdict writes the tombstone, which the grader grades `invalid_output`.
 */
export function buildVerifierMembers(input: {
  result: VerifierResult;
  /** The candidate's added, modified and deleted files, as bytes. */
  files: ChangedFileInput[];
  /** `Materialized.planSha256` of the plan the verification ran under. */
  planSha256?: string;
  limits?: Partial<GradeInputLimits>;
}): VerifierMembers {
  const { result } = input;
  const canary = result.evidence?.canary;
  const evidence = (
    verdict: 'ok' | 'invalid' | 'unavailable',
    reason: string | null,
    record: Buffer | null,
    candidateFaults = 0,
  ) =>
    buildVerifierEvidence({
      verdict,
      reason,
      record,
      candidateFaults,
      canary: canary === undefined ? null : { status: canary.status, reason: canary.reason },
      ...(input.planSha256 === undefined ? {} : { planSha256: input.planSha256 }),
    });
  const unavailable = (reason: string): VerifierMembers => ({
    verifier: null,
    verifierEvidence: evidence('unavailable', reason, null),
  });

  const record = buildVerifierRecord({
    verification: result,
    files: input.files,
    limits: input.limits,
  });
  if (record.status === 'unavailable') return unavailable(record.reason);
  const faults = record.status === 'recorded' ? (result.candidateFaults ?? 0) : 0;
  // A candidate fault is graded `failed` only on the strength of a passing canary, and replay refuses
  // evidence that counts faults without one: that would cost the whole run, not just this unit.
  if (faults > 0 && canary?.status !== 'passed') return unavailable('canary_not_passed');
  const verifier = Buffer.from(canonicalJson(record.recorded));
  return {
    verifier,
    verifierEvidence:
      record.status === 'recorded'
        ? evidence('ok', null, verifier, faults)
        : evidence('invalid', record.reason, verifier),
  };
}
