import { z } from 'zod';
import {
  calibrationSourceSchema,
  experimentPolicySchema,
  judgeExecutionProjectionSchema,
  type CalibrationSource,
  type JudgeExecutionProjection,
  type Pack,
} from './contracts.js';
import { canonicalJson, sha256 } from './pack-codec.js';
import { readGradingKey, type GraderOptions } from './graders/index.js';
import {
  CALIBRATION_OBSERVATION_LIMIT,
  assertJudgeEligible,
  JudgeEligibilityError,
  CalibrationCorpusError,
  CalibrationGateInputError,
  type CorpusOptions,
  calibrationSlotId,
  calibrationSlotsFor,
  calibrationUnit,
  FAMILY_MAP,
  familyOf,
  judgeConfigIdentitySchema,
  judgeRequestManifestSchema,
  judgeResultSchema,
  qualify,
  qualificationKey,
  unitDigest,
  readControlCorpus,
  type FamilyMap,
  type JudgeConfigIdentity,
  type JudgeEligibility,
  type JudgeOptions,
} from './judge/index.js';
import type { JudgeObservationRow } from './judge-store.js';
import type { ExperimentRow } from './store.js';

export type CalibrationSourceCode =
  | 'source_invalid'
  | 'target_invalid'
  | 'scope_mismatch'
  | 'experiment_scope_mismatch'
  | 'execution_missing'
  | 'execution_mismatch'
  | 'family_ineligible'
  | 'control_set_incomplete'
  | 'control_set_duplicate'
  | 'control_set_mismatch'
  | 'observation_order_mismatch'
  | 'row_invalid'
  | 'row_scope_mismatch'
  | 'observation_undispatched'
  | 'observation_unfinalized'
  | 'observation_unclean'
  | 'qualification_failed'
  | 'qualification_input_invalid'
  | 'evidence_mismatch'
  | `corpus_${string}`
  | `gate_${string}`;
export type CalibrationSourceResult =
  | { ok: false; code: CalibrationSourceCode }
  | { ok: true; observationIds: string[]; evidenceDigest: string; source: CalibrationSource };

/** Digest of retained evidence, not artifact availability. A2 must authenticate the blobs
 * through its read-only artifact reader before admitting reuse. Each row is hashed separately
 * to keep canonical codec bounds per observation; arrival order cannot change the digest. */
export function calibrationEvidenceDigest(rows: readonly JudgeObservationRow[]): string {
  const identities = rows
    .map((row) => ({
      id: row.id,
      sha256: sha256(
        canonicalJson({
          id: row.id,
          slotId: row.slotId,
          controlId: row.controlId,
          factOrder: row.factOrder,
          calibrationIdentity: row.calibrationIdentity,
          judgePolicyHash: row.judgePolicyHash,
          request: {
            finalPromptSha256: row.request.finalPromptSha256,
            artifactRef: row.request.artifactRef,
            dispatch: {
              requestedModel: row.request.dispatch.requestedModel,
              cli: row.request.dispatch.cli,
              adapter: row.request.dispatch.adapter,
              cliVersion: row.request.dispatch.cliVersion,
              imageIdentity: row.request.dispatch.imageIdentity,
              build: row.request.dispatch.build,
              effort: row.request.dispatch.effort,
              effortSource: row.request.dispatch.effortSource,
              configSha256: row.request.dispatch.configSha256,
              toolsPolicySha256: row.request.dispatch.toolsPolicySha256,
              familyMapVersion: row.request.dispatch.familyMapVersion,
              familyMapSha256: row.request.dispatch.familyMapSha256,
              ...(row.request.dispatch.egressHash === undefined
                ? {}
                : { egressHash: row.request.dispatch.egressHash }),
            },
          },
          result:
            row.result === null
              ? null
              : {
                  outcome: row.result.outcome,
                  identity:
                    row.result.identity === null
                      ? null
                      : {
                          servedModel: row.result.identity.servedModel,
                          family: row.result.identity.family,
                          familyMapVersion: row.result.identity.familyMapVersion,
                          familyMapSha256: row.result.identity.familyMapSha256,
                          cli: row.result.identity.cli,
                          adapter: row.result.identity.adapter,
                          promptSha256: row.result.identity.promptSha256,
                          rubricVersion: row.result.identity.rubricVersion,
                          repeatIndex: row.result.identity.repeatIndex,
                        },
                  rawResponse:
                    row.result.rawResponse === null
                      ? null
                      : {
                          artifactRef: row.result.rawResponse.artifactRef,
                          sha256: row.result.rawResponse.sha256,
                        },
                },
        }),
      ),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha256(
    canonicalJson(
      { schemaVersion: 1, observations: identities },
      {},
      {
        '/observations': CALIBRATION_OBSERVATION_LIMIT,
      },
    ),
  );
}

export interface CalibrationSourceTarget {
  pack: Pack;
  unitId: string;
  config: JudgeConfigIdentity;
  judgePolicyHash: string;
  bindingHash: string;
  execution: JudgeExecutionProjection;
  eligibility: Pick<JudgeEligibility, 'contestant' | 'packAuthorFamily'>;
  map?: FamilyMap;
  judgeOptions?: JudgeOptions;
  graderOptions?: GraderOptions;
  corpusOptions?: CorpusOptions;
}
const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
const uuid = z.uuid();
const fail = (code: CalibrationSourceCode): CalibrationSourceResult => ({ ok: false, code });
function qualificationRefusal(error: unknown): CalibrationSourceResult {
  // Retain only typed codes, never corpus/request/response bodies or error text.
  if (error instanceof CalibrationCorpusError) return fail(`corpus_${error.code}`);
  if (error instanceof CalibrationGateInputError) return fail(`gate_${error.code}`);
  throw error;
}

/** Pure scope/completeness checks around the ONE existing qualification gate. No cached pass,
 * discovery, paid fallback, clock expiry, store mutation or full-cohort equality. */
export function validateCalibrationSource(input: {
  source: unknown;
  experiment: ExperimentRow;
  rows: readonly JudgeObservationRow[];
  target: CalibrationSourceTarget;
}): CalibrationSourceResult {
  const parsed = calibrationSourceSchema.safeParse(input.source);
  if (!parsed.success) return fail('source_invalid');
  const source = parsed.data;
  const { target, experiment, rows } = input;
  const map = target.map ?? FAMILY_MAP;
  const config = judgeConfigIdentitySchema.safeParse(target.config);
  const execution = judgeExecutionProjectionSchema.safeParse(target.execution);
  if (!config.success || !execution.success) return fail('target_invalid');
  const c = config.data;
  try {
    // Use observed evidence and the current map, including the Amp rule.
    assertJudgeEligible(
      {
        ...target.eligibility,
        judge: { servedModel: c.servedModel, cli: c.cli, observedModels: [c.servedModel] },
      },
      map,
    );
    if (
      target.pack.manifest.generator.kind !== 'model' ||
      target.pack.manifest.generator.family !== target.eligibility.packAuthorFamily
    )
      return fail('family_ineligible');
  } catch (error) {
    if (error instanceof JudgeEligibilityError) return fail('family_ineligible');
    throw error;
  }
  let key, unit, positions, currentQualificationKey;
  try {
    key = readGradingKey(target.pack);
    const corpus = readControlCorpus(target.pack, target.corpusOptions);
    if (!corpus) return fail('qualification_input_invalid');
    unit = calibrationUnit(corpus, target.unitId);
    positions = calibrationSlotsFor(unit);
    currentQualificationKey = qualificationKey({
      config: c,
      digest: unitDigest(key, target.unitId, unit, {
        ...(target.judgeOptions ? { judgeOptions: target.judgeOptions } : {}),
        ...(target.graderOptions ? { graderOptions: target.graderOptions } : {}),
      }),
    });
  } catch (error) {
    return qualificationRefusal(error);
  }
  const scope = source.scope;
  const p = target.pack.manifest;
  if (
    scope.packId !== p.packId ||
    scope.inputHash !== p.inputHash ||
    scope.keyHash !== p.keyHash ||
    scope.qualificationKey !== currentQualificationKey ||
    scope.unitId !== target.unitId ||
    scope.judgePolicyHash !== target.judgePolicyHash ||
    scope.bindingHash !== target.bindingHash ||
    scope.familyMapVersion !== map.version ||
    scope.familyMapHash !== map.sha256 ||
    scope.judgeConfigHash !== sha256(canonicalJson(c)) ||
    source.provenance.keyHash !== p.keyHash
  )
    return fail('scope_mismatch');
  if (!same(source.execution, execution.data)) return fail('execution_mismatch');
  const policy = experimentPolicySchema.safeParse(experiment.policy);
  if (!policy.success) return fail('experiment_scope_mismatch');
  if (!policy.data.judgeExecution) return fail('execution_missing');
  if (!same(policy.data.judgeExecution, source.execution)) return fail('execution_mismatch');
  const cohort = z
    .object({
      judge: z.object({
        policyHash: z.string(),
        bindingHash: z.string(),
        calibrationHash: z.string(),
        familyMapHash: z.string(),
      }),
    })
    .safeParse(experiment.cohort);
  if (
    experiment.id !== source.experimentId ||
    experiment.packId !== scope.packId ||
    experiment.inputHash !== scope.inputHash ||
    experiment.keyHash !== scope.keyHash ||
    !cohort.success ||
    cohort.data.judge.policyHash !== scope.judgePolicyHash ||
    cohort.data.judge.bindingHash !== scope.bindingHash ||
    cohort.data.judge.calibrationHash !== scope.qualificationKey ||
    cohort.data.judge.familyMapHash !== scope.familyMapHash
  )
    return fail('experiment_scope_mismatch');
  if (
    new Set(rows.map((r) => r.id)).size !== rows.length ||
    new Set(rows.map((r) => `${r.controlId}/${r.factOrder}`)).size !== rows.length
  )
    return fail('control_set_duplicate');
  if (rows.length < positions.length || source.observationIds.length < positions.length)
    return fail('control_set_incomplete');
  if (rows.length !== positions.length || source.observationIds.length !== positions.length)
    return fail('control_set_mismatch');
  const declared =
    policy.data.admission?.judgeSlots.filter(
      (s) =>
        s.kind === 'calibration' &&
        s.unitId === scope.unitId &&
        s.calibrationIdentity === scope.qualificationKey,
    ) ?? [];
  if (declared.length !== positions.length) return fail('control_set_mismatch');
  for (let i = 0; i < positions.length; i++) {
    const row = rows[i]!;
    const position = positions[i]!;
    const slot = calibrationSlotId(scope.qualificationKey, position.controlId, position.order);
    if (
      !uuid.safeParse(row.id).success ||
      !judgeRequestManifestSchema.safeParse(row.request).success ||
      (row.result !== null && !judgeResultSchema.safeParse(row.result).success)
    )
      return fail('row_invalid');
    if (
      row.experimentId !== source.experimentId ||
      row.packId !== scope.packId ||
      row.inputHash !== scope.inputHash ||
      row.keyHash !== scope.keyHash ||
      row.unitId !== scope.unitId ||
      row.judgePolicyHash !== scope.judgePolicyHash ||
      row.calibrationIdentity !== scope.qualificationKey ||
      row.cohortHash !== experiment.cohortHash
    )
      return fail('row_scope_mismatch');
    if (row.id !== source.observationIds[i]) return fail('observation_order_mismatch');
    if (
      row.kind !== 'calibration' ||
      row.targetRunId !== null ||
      row.repeatIndex !== 0 ||
      row.controlId !== position.controlId ||
      row.factOrder !== position.order ||
      row.slotId !== slot ||
      !declared.some(
        (s) =>
          s.id === slot &&
          s.controlId === row.controlId &&
          s.order === row.factOrder &&
          s.repeatIndex === 0 &&
          s.judgePolicyHash === scope.judgePolicyHash,
      )
    )
      return fail('control_set_mismatch');
    if (row.dispatchedAt === null) return fail('observation_undispatched');
    if (row.outcome === null || row.result === null || row.endedAt === null)
      return fail('observation_unfinalized');
    if (
      row.outcome !== 'completed' ||
      row.result.outcome !== 'completed' ||
      row.result.exclusions.length
    )
      return fail('observation_unclean');
  }
  try {
    const result = qualify({
      key,
      unitId: target.unitId,
      unit,
      config: c,
      identityEvidence: {
        contestant: {
          servedModel: target.eligibility.contestant.servedModel,
          family: familyOf(target.eligibility.contestant.servedModel, map),
        },
        packAuthorFamily: target.eligibility.packAuthorFamily,
        runLabels: [],
      },
      observations: rows,
      expectedKey: scope.qualificationKey,
      map,
      ...(target.judgeOptions ? { judgeOptions: target.judgeOptions } : {}),
      ...(target.graderOptions ? { graderOptions: target.graderOptions } : {}),
    });
    if (!result.keyMatches) return fail('scope_mismatch');
    if (!result.qualified) return fail('qualification_failed');
    const evidenceDigest = calibrationEvidenceDigest(rows);
    if (evidenceDigest !== source.evidenceDigest) return fail('evidence_mismatch');
    return { ok: true, source, observationIds: [...source.observationIds], evidenceDigest };
  } catch (error) {
    return qualificationRefusal(error);
  }
}
