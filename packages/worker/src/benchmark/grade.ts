import type { RecordedResult } from '@haive/module-benchmarks/graders';
import {
  assembleRecordedResult,
  type ChangedFileInput,
  type GradeInputLimits,
} from './grade-inputs.js';

/** What `assembleRecorded` and `runProtectedVerification` both produce. */
export type Verification =
  | { status: 'ok'; recorded: Omit<RecordedResult, 'changedFiles'> }
  | { status: 'unavailable'; reason: string };

export type VerifierRecord =
  | { status: 'recorded'; recorded: RecordedResult; omitted: number }
  | { status: 'unavailable'; reason: string };

/** The one value the implementation grader consumes. Any verifier-side fault is
 * `unavailable`, which replay stores as null; it is never a partial record the grader
 * would call invalid, and never a guess. A supplied file outside `actualFiles` is a
 * verifier fault too, so it is refused here instead of reaching the grader's invalid branch. */
export function buildVerifierRecord(input: {
  verification: Verification;
  files: ChangedFileInput[];
  limits?: Partial<GradeInputLimits>;
}): VerifierRecord {
  const { verification, files } = input;
  if (verification.status !== 'ok') return { status: 'unavailable', reason: verification.reason };
  const actual = new Set(verification.recorded.actualFiles);
  if (files.some((f) => !actual.has(f.path)))
    return { status: 'unavailable', reason: 'file_not_actual' };
  const assembled = assembleRecordedResult(verification.recorded, files, input.limits);
  if (!assembled.ok) return { status: 'unavailable', reason: assembled.reason };
  return { status: 'recorded', recorded: assembled.result, omitted: assembled.omitted.length };
}
