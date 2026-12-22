import {
  GRADER_VERSION,
  combineVerdicts,
  type CandidateGrade,
  type GraderOptions,
  type GradingKey,
  type JudgeVerdict,
} from '../graders/index.js';
import { calibrationSourceSchema, type CalibrationSource } from '../contracts.js';
import { calibrationEvidenceDigest } from '../calibration-evidence.js';
import type { JudgeObservationRow } from '../judge-store.js';
import { canonicalJson, sha256 } from '../pack-codec.js';
import {
  CalibrationCorpusError,
  CalibrationGateInputError,
  judgeConfigIdentitySchema,
  qualify,
  type CalibrationUnit,
} from './calibration.js';
import { makeJudgeReplySchema, type CanonicalFamily, type JudgeOptions } from './contracts.js';
import { FAMILY_MAP, type FamilyMap } from './policy.js';
import { buildJudgePrompt, type BuiltJudgePrompt, type JudgePromptInput } from './prompt.js';
import { reduceObservations } from './reduce.js';
import {
  judgeRequestManifestSchema,
  judgeResultSchema,
  type JudgeRequestManifest,
  type JudgeResult,
} from './storage-contracts.js';

export const REDUCTION_VERSION = 's5c-reduction-v1';
/** What `reduceObservations` and `combineVerdicts` do, as data, so a change of rule changes an identity. */
export const REDUCTION_POLICY = Object.freeze({
  observations: 2,
  agreement: 'unanimous',
  disagreement: 'unclear',
  unclear: 'neutral',
  order: 'seeded',
} as const);

/** `not_pending`: nothing to combine. `observations_invalid`: the two rows are not one finalized, clean,
 * seeded pair for this run. `calibration_mismatch`: the qualification key now is not the one the rows were
 * declared with, or the family map now is not the one they ran under (a semantic constituent changed).
 * `unqualified`: the key matches and the calibration does not pass. `prompt_changed`: the request the stored votes answered is not the request the current evidence makes.
 * `identity_refused`: the reduction or the combination refused the identities. */
export type CombineCode =
  | 'not_pending'
  | 'observations_invalid'
  | 'calibration_mismatch'
  | 'unqualified'
  | 'prompt_changed'
  | 'identity_refused';

export type JudgedEvidence = {
  reductionVersion: string;
  reductionPolicy: typeof REDUCTION_POLICY;
  /** By repeatIndex 0 then 1. */
  observationIds: [string, string];
  calibration: {
    key: string;
    provenanceKeyHash: string;
    corpusVersion: string;
    requests: number;
    pass: boolean;
    sourceExperimentId?: string;
    observationIds?: string[];
    evidenceDigest?: string;
  };
  judge: {
    configuration: JudgeRequestManifest['dispatch'];
    model: string;
    family: CanonicalFamily;
  };
  promptSha256: string;
  verdictSetSha256: string;
};

export type CombineInput = {
  /** The S5a grade for the CURRENT key and the stored output; must be `needs_judge`. */
  pending: CandidateGrade;
  /** The two candidate rows, read from the store. Any caller-supplied verdict would be a hole: only rows count. */
  observations: readonly JudgeObservationRow[];
  /** Everything `qualify` needs to recompute the pass. `unit.context` is the neutral context of the judged request.
   * `rows` are the rows of the calibration slots (a missing row is simply absent, never a pass). */
  calibration: {
    key: GradingKey;
    unit: CalibrationUnit;
    rows: readonly JudgeObservationRow[];
    source?: CalibrationSource;
  };
  identityEvidence: JudgePromptInput['identityEvidence'];
  calibrationLabels?: readonly string[];
  contestantCli: string;
  expectedTargetRunId: string;
  map?: FamilyMap;
  judgeOptions?: JudgeOptions;
  graderOptions?: GraderOptions;
};

export type CombineResult =
  | { ok: true; grade: CandidateGrade; evidence: JudgedEvidence }
  | { ok: false; code: CombineCode; detail?: string };

const refuse = (code: CombineCode, detail?: string): CombineResult => ({
  ok: false,
  code,
  ...(detail === undefined ? {} : { detail }),
});

/** A programming fault is not data: it propagates. Every other throw from the pure modules is a refusal. */
const isFault = (e: unknown): boolean =>
  !(e instanceof Error) ||
  e instanceof TypeError ||
  e instanceof RangeError ||
  e instanceof ReferenceError;

type CleanRow = {
  id: string;
  row: JudgeObservationRow;
  request: JudgeRequestManifest;
  result: JudgeResult;
  identity: NonNullable<JudgeResult['identity']>;
  votes: NonNullable<JudgeResult['votes']>;
  observedModels: string[];
};

/** Only a finalized, completed, exclusion-free, seeded candidate row of this run and unit is evidence. */
function readCandidateRow(
  row: JudgeObservationRow,
  unitId: string,
  targetRunId: string,
): CleanRow | string {
  if (row.kind !== 'candidate') return 'kind';
  if (row.outcome === null || row.result === null) return 'not_finalized';
  if (row.dispatchedAt === null || row.endedAt === null) return 'not_dispatched';
  if (row.controlId !== null) return 'control_id';
  const request = judgeRequestManifestSchema.safeParse(row.request);
  const result = judgeResultSchema.safeParse(row.result);
  if (!request.success || !result.success) return 'malformed';
  if (row.outcome !== 'completed' || result.data.outcome !== 'completed') return 'not_completed';
  if (result.data.exclusions.length > 0) return 'exclusions';
  const { identity, votes, observedModels } = result.data;
  if (identity === null || votes === null || observedModels === null) return 'incomplete';
  if (row.targetRunId !== targetRunId) return 'target_run';
  if (row.unitId !== unitId) return 'unit';
  if (row.factOrder !== 'seeded') return 'fact_order';
  if (row.repeatIndex !== identity.repeatIndex) return 'repeat_index';
  const { dispatch } = request.data;
  if (identity.cli !== dispatch.cli || identity.adapter !== dispatch.adapter)
    return 'identity_dispatch';
  return {
    id: row.id,
    row,
    request: request.data,
    result: result.data,
    identity,
    votes,
    observedModels,
  };
}

/** Pure and total over data: it never calls a port and never accepts a verdict, a qualification or an
 * eligibility from the caller. The pass is recomputed by `qualify` from the calibration rows, the judge
 * configuration comes from the stored rows, and the request is rebuilt from the current evidence and must
 * hash to the stored one. */
export function combineJudgedGrade(input: CombineInput): CombineResult {
  const { pending } = input;
  const map = input.map ?? FAMILY_MAP;
  if (pending.status !== 'needs_judge' || pending.judgeItems.length === 0)
    return refuse('not_pending');

  if (input.observations.length !== 2) return refuse('observations_invalid', 'count');
  const clean: CleanRow[] = [];
  for (const row of input.observations) {
    const read = readCandidateRow(row, pending.unitId, input.expectedTargetRunId);
    if (typeof read === 'string') return refuse('observations_invalid', read);
    clean.push(read);
  }
  const ordered = [...clean].sort((a, b) => a.identity.repeatIndex - b.identity.repeatIndex);
  const [first, second] = ordered as [CleanRow, CleanRow];
  if (first.identity.repeatIndex !== 0 || second.identity.repeatIndex !== 1)
    return refuse('observations_invalid', 'repeat_index');
  const [a, b] = [first, second];
  if (
    a.id === b.id ||
    a.row.experimentId !== b.row.experimentId ||
    a.row.packId !== b.row.packId ||
    a.row.inputHash !== b.row.inputHash ||
    a.row.cohortHash !== b.row.cohortHash ||
    a.row.judgePolicyHash !== b.row.judgePolicyHash
  )
    return refuse('observations_invalid', 'pair_mismatch');
  let sameRequest: boolean;
  try {
    sameRequest = canonicalJson(a.request) === canonicalJson(b.request);
  } catch (e) {
    if (isFault(e)) throw e;
    return refuse('observations_invalid', 'request_unreadable');
  }
  if (!sameRequest) return refuse('observations_invalid', 'request_differs');
  if (first.row.calibrationIdentity !== second.row.calibrationIdentity)
    return refuse('observations_invalid', 'calibration_identity');

  const config = judgeConfigIdentitySchema.safeParse({
    servedModel: first.identity.servedModel,
    ...first.request.dispatch,
  });
  if (!config.success) return refuse('identity_refused', 'config');
  let qualification: ReturnType<typeof qualify>;
  try {
    qualification = qualify({
      key: input.calibration.key,
      unitId: pending.unitId,
      unit: input.calibration.unit,
      config: config.data,
      identityEvidence:
        input.calibrationLabels === undefined
          ? input.identityEvidence
          : { ...input.identityEvidence, runLabels: input.calibrationLabels },
      observations: input.calibration.rows,
      expectedKey: first.row.calibrationIdentity,
      map,
      ...(input.judgeOptions ? { judgeOptions: input.judgeOptions } : {}),
      ...(input.graderOptions ? { graderOptions: input.graderOptions } : {}),
    });
  } catch (e) {
    if (e instanceof CalibrationGateInputError)
      return e.code === 'config_invalid'
        ? refuse('calibration_mismatch', 'family_map')
        : refuse('unqualified', `gate_input_${e.code}`);
    if (e instanceof CalibrationCorpusError) return refuse('unqualified', `corpus_${e.code}`);
    if (isFault(e)) throw e;
    return refuse('unqualified', 'plan_refused');
  }
  if (!qualification.keyMatches) return refuse('calibration_mismatch');
  if (!qualification.qualified) return refuse('unqualified', qualification.gate.failures[0]?.code);

  const source = input.calibration.source;
  if (source) {
    if (!calibrationSourceSchema.safeParse(source).success)
      return refuse('calibration_mismatch', 'source_evidence');
    const rows = input.calibration.rows;
    if (
      source.scope.qualificationKey !== first.row.calibrationIdentity ||
      source.scope.packId !== first.row.packId ||
      source.scope.inputHash !== first.row.inputHash ||
      source.scope.unitId !== pending.unitId ||
      source.scope.judgePolicyHash !== first.row.judgePolicyHash ||
      source.scope.judgeConfigHash !== sha256(canonicalJson(config.data)) ||
      source.observationIds.length !== rows.length ||
      rows.some(
        (r) =>
          r.experimentId !== source.experimentId ||
          r.packId !== source.scope.packId ||
          r.inputHash !== source.scope.inputHash ||
          r.keyHash !== source.scope.keyHash ||
          r.unitId !== source.scope.unitId ||
          r.judgePolicyHash !== source.scope.judgePolicyHash,
      ) ||
      new Set(rows.map((r) => r.id)).size !== rows.length ||
      source.observationIds.some((id) => !rows.some((r) => r.id === id)) ||
      calibrationEvidenceDigest(rows) !== source.evidenceDigest
    )
      return refuse('calibration_mismatch', 'source_evidence');
  }

  let built: BuiltJudgePrompt;
  try {
    built = buildJudgePrompt(
      {
        context: input.calibration.unit.context,
        items: pending.judgeItems,
        seed: first.request.seed,
        identityEvidence: input.identityEvidence,
      },
      input.judgeOptions ?? {},
      map,
    );
  } catch (e) {
    if (isFault(e)) throw e;
    return refuse('prompt_changed', 'prompt_refused');
  }
  const stored = first.request;
  if (
    stored.rubricVersion !== GRADER_VERSION ||
    built.protocolVersion !== stored.protocolVersion ||
    built.promptSha256 !== stored.finalPromptSha256 ||
    built.mappingSha256 !== stored.mappingSha256 ||
    canonicalJson(built.permutation) !== canonicalJson(stored.permutation)
  )
    return refuse('prompt_changed');

  const replySchema = makeJudgeReplySchema(
    built.request.items.map((item) => item.criterionId),
    built.limits,
  );
  for (const r of ordered)
    if (!replySchema.safeParse({ verdicts: r.votes }).success)
      return refuse('observations_invalid', 'votes');

  let verdicts: JudgeVerdict[];
  try {
    verdicts = reduceObservations(
      built,
      ordered.map((r) => ({
        identity: r.identity,
        observedModels: r.observedModels,
        reply: { verdicts: r.votes },
      })),
      {
        judge: {
          servedModel: first.identity.servedModel,
          cli: first.request.dispatch.cli,
          observedModels: first.observedModels,
        },
        contestant: {
          servedModel: input.identityEvidence.contestant.servedModel,
          cli: input.contestantCli,
          observedModels: [input.identityEvidence.contestant.servedModel],
        },
        packAuthorFamily: input.identityEvidence.packAuthorFamily,
      },
      map,
    );
  } catch (e) {
    if (isFault(e)) throw e;
    return refuse('identity_refused');
  }

  let grade: CandidateGrade;
  try {
    grade = combineVerdicts(pending, verdicts);
  } catch (e) {
    if (isFault(e)) throw e;
    return refuse('identity_refused', 'combine');
  }
  if (grade.status !== 'graded') return refuse('observations_invalid', 'incomplete');

  return {
    ok: true,
    grade,
    evidence: {
      reductionVersion: REDUCTION_VERSION,
      reductionPolicy: REDUCTION_POLICY,
      observationIds: [first.id, second.id],
      calibration: {
        key: qualification.key,
        provenanceKeyHash: qualification.provenance.keyHash,
        corpusVersion: qualification.gate.corpusVersion,
        requests: qualification.gate.requests,
        pass: qualification.gate.pass,
        ...(source
          ? {
              sourceExperimentId: source.experimentId,
              observationIds: [...source.observationIds],
              evidenceDigest: source.evidenceDigest,
            }
          : {}),
      },
      judge: {
        configuration: structuredClone(first.request.dispatch),
        model: first.identity.servedModel,
        family: first.identity.family,
      },
      promptSha256: built.promptSha256,
      verdictSetSha256: sha256(
        canonicalJson(
          verdicts
            .map(({ criterionId, verdict }) => ({ criterionId, verdict }))
            .sort((a, b) => (a.criterionId < b.criterionId ? -1 : 1)),
        ),
      ),
    },
  };
}
