import { z } from 'zod';
import { gradeSchema } from '@haive/module-benchmarks/contracts';
import {
  gradeCandidate,
  readGradingKey,
  toGradeDto,
  type RecordedResult,
} from '@haive/module-benchmarks/graders';
import {
  CalibrationCorpusError,
  calibrationSlotId,
  calibrationSlotsFor,
  calibrationUnit,
  canonicalFamilySchema,
  combineJudgedGrade,
  familyOf,
  readControlCorpus,
  type CanonicalFamily,
  type FamilyMap,
  type JudgeOptions,
  type JudgedEvidence,
  type CombineCode,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { JudgeObservationRow, JudgeStore } from '@haive/module-benchmarks/store';
import {
  assembleRecordedResult,
  type ChangedFileInput,
  type GradeInputLimits,
  isDeletion,
} from './grade-inputs.js';
import type { VerifiedRecorded } from './verify-run.js';
import type { JudgedReplayRequest, ReplayGradeInput, ReplayGraded } from './replay.js';
import { CANDIDATE_SEED_RECIPE, type JudgingPolicy } from './judging-policy.js';

/** What `assembleRecorded` and `runProtectedVerification` both produce. `invalid` is the verifier
 * saying the candidate's own files made a verification impossible (overflow, unsafe tree). */
export type Verification =
  | { status: 'ok'; recorded: VerifiedRecorded }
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
  if (files.some((f) => !isDeletion(f) && !actual.has(f.path)))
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

export type JudgedState = 'not_applicable' | 'needs_judge' | 'rejudge_required' | 'combined';
export type JudgedCode =
  | CombineCode
  | 'no_observations'
  | 'observation_missing'
  | 'calibration_unreadable'
  | 'corpus_invalid'
  | 'not_calibratable'
  | 'contestant_unknown'
  | 'author_family_unavailable'
  | 'context_mismatch';
export type JudgedOutcome =
  | { state: 'not_applicable' | 'combined'; code?: never }
  | { state: 'needs_judge' | 'rejudge_required'; code: JudgedCode };

export function judgedReplayAction(
  outcome: JudgedOutcome,
): 'complete' | 'refused' | 'approved_unsent_slots_only' | 'new_approved_plan_required' {
  if (outcome.state === 'combined' || outcome.state === 'not_applicable') return 'complete';
  const code = outcome.code;
  if (code === undefined) return 'refused';
  switch (code) {
    case 'no_observations':
    case 'observation_missing':
      return 'approved_unsent_slots_only';
    case 'prompt_changed':
    case 'calibration_mismatch':
    case 'context_mismatch':
      return 'new_approved_plan_required';
    case 'corpus_invalid':
    case 'not_calibratable':
    case 'author_family_unavailable':
    case 'contestant_unknown':
    case 'identity_refused':
    case 'unqualified':
    case 'calibration_unreadable':
    case 'observations_invalid':
    case 'not_pending':
      return 'refused';
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}
/** The only two reads a judged replay makes; a port with anything else is not handed in. */
export type JudgedRowsPort = Pick<JudgeStore, 'getObservation' | 'getObservationBySlot'>;

/** The grade identity of a combined grade: the S5a identity plus every constituent of the judged evidence. */
export const judgedGradeIdentity = (baseIdentity: string, evidence: JudgedEvidence): string =>
  sha256(canonicalJson({ schemaVersion: 1, base: baseIdentity, judged: evidence }));

const uuid = z.uuid();
/** A semantic constituent changed, so the stored votes can never be reused. */
const REJUDGE_CODES: ReadonlySet<string> = new Set(['prompt_changed', 'calibration_mismatch']);

/** A grade port for `replayRun`: it recomputes the pending S5a grade and, only when two stored judge rows and
 * their calibration rows qualify, combines them. It reads rows and nothing else, and never throws for stored data. */
export function createJudgedGrade(deps: {
  rows: JudgedRowsPort;
  run: { id: string; servedModel: string | null; cli: string; slotId?: string };
  judge?: JudgedReplayRequest['judge'];
  map?: FamilyMap;
  judgeOptions?: JudgeOptions;
  policy?: JudgingPolicy;
  contextBindingHash?: string;
}): { grade: (input: ReplayGradeInput) => Promise<ReplayGraded>; outcome(): JudgedOutcome } {
  const map = deps.policy?.familyMap ?? deps.map;
  const judgeOptions = deps.policy?.judgeOptions ?? deps.judgeOptions;
  let outcome: JudgedOutcome = { state: 'not_applicable' };
  const grade = async (input: ReplayGradeInput): Promise<ReplayGraded> => {
    outcome = { state: 'not_applicable' };
    const graderOptions = deps.policy?.graderOptions ?? input.graderOptions;
    const key = readGradingKey(input.pack);
    const candidate = gradeCandidate(
      key,
      input.unitId,
      input.output,
      (input.recorded ?? undefined) as RecordedResult | undefined,
      graderOptions,
    );
    const pending: ReplayGraded = { grade: toGradeDto(candidate), identity: candidate.identity };
    if (candidate.status !== 'needs_judge') return pending;
    const stop = (
      code: JudgedCode,
      state: 'needs_judge' | 'rejudge_required' = 'needs_judge',
    ): ReplayGraded => {
      outcome = { state, code };
      return pending;
    };

    const { judge } = deps;
    if (!judge) return stop('no_observations');
    const [idA, idB] = judge.observationIds;
    if (!uuid.safeParse(idA).success || !uuid.safeParse(idB).success)
      return stop('observation_missing');
    const experimentId = judge.calibrationExperimentId;
    if (experimentId !== undefined && !uuid.safeParse(experimentId).success)
      return stop('calibration_unreadable');
    const rowA = await deps.rows.getObservation(idA);
    if (!rowA) return stop('observation_missing');
    const rowB = await deps.rows.getObservation(idB);
    if (!rowB) return stop('observation_missing');

    let corpus;
    try {
      corpus = readControlCorpus(
        input.pack,
        deps.policy ? { ...deps.policy.corpus, judge: deps.policy.judgeOptions } : {},
      );
    } catch (err) {
      if (err instanceof CalibrationCorpusError) return stop('corpus_invalid');
      throw err;
    }
    if (corpus === null || !Object.hasOwn(corpus.units, input.unitId))
      return stop('not_calibratable');
    const unit = calibrationUnit(corpus, input.unitId);
    if (
      deps.policy &&
      deps.contextBindingHash !== undefined &&
      sha256(canonicalJson({ context: unit.context, seedRecipe: CANDIDATE_SEED_RECIPE })) !==
        deps.contextBindingHash
    )
      return stop('context_mismatch', 'rejudge_required');

    const servedModel = deps.run.servedModel;
    let family: CanonicalFamily;
    try {
      if (typeof servedModel !== 'string') return stop('contestant_unknown');
      family = familyOf(servedModel, map);
    } catch {
      return stop('contestant_unknown');
    }
    const generator = input.pack.manifest.generator;
    const author =
      generator.kind === 'model' ? canonicalFamilySchema.safeParse(generator.family) : null;
    if (!author?.success) return stop('author_family_unavailable');
    if (deps.policy && !deps.run.slotId) return stop('identity_refused');

    const calibrationExperiment = experimentId ?? rowA.experimentId;
    const calibrationRows: JudgeObservationRow[] = [];
    for (const slot of calibrationSlotsFor(unit)) {
      const row = await deps.rows.getObservationBySlot(
        calibrationExperiment,
        calibrationSlotId(rowA.calibrationIdentity, slot.controlId, slot.order),
      );
      if (row) calibrationRows.push(row);
    }

    const res = combineJudgedGrade({
      pending: candidate,
      observations: [rowA, rowB],
      calibration: {
        key,
        unit,
        rows: calibrationRows,
        ...(judge.calibrationSource ? { source: judge.calibrationSource } : {}),
      },
      identityEvidence: {
        contestant: { servedModel, family },
        packAuthorFamily: author.data,
        runLabels: deps.policy
          ? [deps.run.id, deps.run.slotId!, ...deps.policy.labels.additional]
          : [],
      },
      contestantCli: deps.run.cli,
      expectedTargetRunId: deps.run.id,
      ...(map ? { map } : {}),
      ...(judgeOptions ? { judgeOptions } : {}),
      ...(graderOptions ? { graderOptions } : {}),
      ...(deps.policy ? { calibrationLabels: deps.policy.labels.calibration } : {}),
    });
    if (!res.ok)
      return stop(res.code, REJUDGE_CODES.has(res.code) ? 'rejudge_required' : 'needs_judge');

    const dto = toGradeDto(res.grade);
    outcome = { state: 'combined' };
    return {
      grade: gradeSchema.parse({ ...dto, coverage: { ...dto.coverage, judged: res.evidence } }),
      identity: judgedGradeIdentity(res.grade.identity, res.evidence),
      supersedesPending: true,
    };
  };
  return { grade, outcome: () => outcome };
}
