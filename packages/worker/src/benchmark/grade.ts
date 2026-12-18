import type { RecordedResult } from '@haive/module-benchmarks/graders';
import {
  assembleRecordedResult,
  type ChangedFileInput,
  type GradeInputLimits,
} from './grade-inputs.js';

/** What `assembleRecorded` and `runProtectedVerification` both produce. `invalid` is the verifier
 * saying the candidate's own files made a verification impossible (overflow, unsafe tree). */
export type Verification =
  | { status: 'ok'; recorded: Omit<RecordedResult, 'changedFiles'> }
  | { status: 'invalid'; reason: string }
  | { status: 'unavailable'; reason: string };

/** `invalid` carries a tombstone `recorded` that the unchanged grader grades `invalid_output`
 * through its integrity gate (nothing was restored, installed or contained, no outcome exists). */
export type VerifierRecord =
  | { status: 'recorded'; recorded: RecordedResult; omitted: number }
  | { status: 'invalid'; reason: string; recorded: RecordedResult }
  | { status: 'unavailable'; reason: string };

const NO_FORBIDDEN = Object.freeze({
  marker: false,
  workaround: false,
  legacyEdit: false,
  memoryStore: false,
  legacyCommand: false,
});

/** A fresh tombstone per call: the caller serializes it, and nothing shares a mutable record. */
function candidateFaultRecord(): RecordedResult {
  return {
    originalTestsRestored: false,
    hiddenTestsInstalled: false,
    protectedHarnessRestored: false,
    tests: [],
    lint: [],
    commands: [],
    actualFiles: [],
    reportedFiles: [],
    touchedTests: [],
    containmentVerified: false,
    forbidden: { ...NO_FORBIDDEN },
    changedFiles: [],
  };
}

const invalidRecord = (reason: string): VerifierRecord => ({
  status: 'invalid',
  reason,
  recorded: candidateFaultRecord(),
});

/** The one value the implementation grader consumes. Any verifier-side fault is
 * `unavailable`, which replay stores as null; it is never a partial record the grader
 * would call invalid, and never a guess. A supplied file outside `actualFiles` is a
 * verifier fault too, so it is refused here instead of reaching the grader's invalid branch.
 * A fault the candidate's own files caused is `invalid` (the grade is never silently null). */
export function buildVerifierRecord(input: {
  verification: Verification;
  files: ChangedFileInput[];
  limits?: Partial<GradeInputLimits>;
}): VerifierRecord {
  const { verification, files } = input;
  if (verification.status === 'invalid') return invalidRecord(verification.reason);
  if (verification.status !== 'ok') return { status: 'unavailable', reason: verification.reason };
  const actual = new Set(verification.recorded.actualFiles);
  if (files.some((f) => !actual.has(f.path)))
    return { status: 'unavailable', reason: 'file_not_actual' };
  const assembled = assembleRecordedResult(verification.recorded, files, input.limits);
  if (!assembled.ok) {
    // Over a size bound: the candidate caused it when the record still assembles without the
    // arrays only candidate files fill; one that does not is the plan's or the verifier's own.
    // The plan owns one outcome per test id: the report can repeat an entry, so only the first counts.
    if (assembled.reason === 'metadata_too_large' || assembled.reason === 'record_too_large') {
      const seen = new Set<string>();
      const planOwned = {
        ...verification.recorded,
        tests: verification.recorded.tests.filter(
          (test) => !seen.has(test.id) && seen.add(test.id),
        ),
        actualFiles: [],
        reportedFiles: [],
        touchedTests: [],
      };
      if (assembleRecordedResult(planOwned, [], input.limits).ok)
        return invalidRecord(assembled.reason);
    }
    return { status: 'unavailable', reason: assembled.reason };
  }
  return { status: 'recorded', recorded: assembled.result, omitted: assembled.omitted.length };
}
