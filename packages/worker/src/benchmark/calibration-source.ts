import type {
  CalibrationSource,
  JudgeExecutionProjection,
} from '@haive/module-benchmarks/contracts';
import {
  calibrationEvidenceDigest,
  validateCalibrationSource,
  type CalibrationSourceCode,
  type CalibrationSourceTarget,
} from '@haive/module-benchmarks/calibration-source';
import { readGradingKey } from '@haive/module-benchmarks/graders';
import {
  calibrationSlotsFor,
  calibrationUnit,
  qualificationKey,
  readControlCorpus,
  unitDigest,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { JudgeObservationRow, JudgeStore } from '@haive/module-benchmarks/store';
import { ArtifactRefusal, type ArtifactStore } from './artifacts.js';
import type { RuntimeDocument } from './runtime-document.js';

type CalibrationSetRead = Awaited<ReturnType<JudgeStore['readCalibrationSet']>>;
export type CalibrationReader = Pick<JudgeStore, 'readCalibrationSet'>;
export type CalibrationReuseCode =
  | CalibrationSourceCode
  | Extract<CalibrationSetRead, { ok: false }>['code']
  | 'calibration_store_unavailable'
  | 'calibration_artifacts_required'
  | 'source_choice_mismatch'
  | 'artifact_missing'
  | 'artifact_corrupt'
  | 'artifact_invalid_ref'
  | 'artifact_unavailable';
export class CalibrationReuseRefusal extends Error {
  constructor(readonly code: CalibrationReuseCode) {
    super(code);
    this.name = 'CalibrationReuseRefusal';
  }
}

/** Already represented in the runtime plan hash; retain separately on source policies. */
export function judgeExecutionProjection(runtime: RuntimeDocument): JudgeExecutionProjection {
  return {
    schemaVersion: 1,
    transport: runtime.judge.profile.transport,
    images: structuredClone(runtime.images),
    limits: {
      timeoutMs: runtime.judge.profile.limits.timeoutMs,
      maxOutputBytes: runtime.judge.profile.limits.maxOutputBytes,
    },
    caps: structuredClone(runtime.judge.caps),
    tmpfsBytes: runtime.judge.tmpfsBytes,
  };
}

/** No writes, no availability inferred from the evidence digest, no directory creation. */
export async function authenticateCalibrationArtifacts(
  rows: readonly JudgeObservationRow[],
  artifacts: Pick<ArtifactStore, 'getBlob'>,
): Promise<void> {
  for (const row of rows) {
    try {
      const prompt = await artifacts.getBlob(row.request.artifactRef);
      if (sha256(prompt) !== row.request.finalPromptSha256)
        throw new CalibrationReuseRefusal('artifact_corrupt');
      const response = row.result?.rawResponse;
      if (!response) throw new CalibrationReuseRefusal('artifact_missing');
      if (sha256(await artifacts.getBlob(response.artifactRef)) !== response.sha256)
        throw new CalibrationReuseRefusal('artifact_corrupt');
    } catch (error) {
      if (error instanceof CalibrationReuseRefusal) throw error;
      if (error instanceof ArtifactRefusal) {
        const code = error.code;
        throw new CalibrationReuseRefusal(
          code === 'missing'
            ? 'artifact_missing'
            : code === 'invalid_ref'
              ? 'artifact_invalid_ref'
              : 'artifact_corrupt',
        );
      }
      throw new CalibrationReuseRefusal('artifact_unavailable');
    }
  }
}

/** Load the explicit selection, or revalidate its pinned declaration. All evidence is freshly read. */
export async function loadCalibrationSource(
  reader: CalibrationReader,
  input: {
    source: string | CalibrationSource;
    target: CalibrationSourceTarget;
    artifacts: Pick<ArtifactStore, 'getBlob'>;
  },
): Promise<{ source: CalibrationSource; rows: JudgeObservationRow[] }> {
  const { target } = input;
  const key = readGradingKey(target.pack);
  const corpus = readControlCorpus(target.pack, target.corpusOptions);
  if (!corpus) throw new CalibrationReuseRefusal('qualification_input_invalid');
  const unit = calibrationUnit(corpus, target.unitId);
  const currentKey = qualificationKey({
    config: target.config,
    digest: unitDigest(key, target.unitId, unit, {
      ...(target.judgeOptions ? { judgeOptions: target.judgeOptions } : {}),
      ...(target.graderOptions ? { graderOptions: target.graderOptions } : {}),
    }),
  });
  const experimentId = typeof input.source === 'string' ? input.source : input.source.experimentId;
  const read = await reader.readCalibrationSet({
    experimentId,
    unitId: target.unitId,
    calibrationIdentity: currentKey,
  });
  if (!read.ok) throw new CalibrationReuseRefusal(read.code);
  const positions = calibrationSlotsFor(unit);
  const rows = [...read.rows].sort(
    (a, b) =>
      positions.findIndex((p) => p.controlId === a.controlId && p.order === a.factOrder) -
      positions.findIndex((p) => p.controlId === b.controlId && p.order === b.factOrder),
  );
  const execution = read.experiment.policy.judgeExecution;
  if (!execution) throw new CalibrationReuseRefusal('execution_missing');
  const map = target.map;
  const source: CalibrationSource =
    typeof input.source !== 'string'
      ? input.source
      : {
          schemaVersion: 1,
          experimentId,
          observationIds: rows.map((r) => r.id),
          evidenceDigest: calibrationEvidenceDigest(rows),
          scope: {
            packId: target.pack.manifest.packId,
            inputHash: target.pack.manifest.inputHash,
            keyHash: target.pack.manifest.keyHash,
            unitId: target.unitId,
            qualificationKey: currentKey,
            judgePolicyHash: target.judgePolicyHash,
            bindingHash: target.bindingHash,
            familyMapVersion: map?.version ?? target.config.familyMapVersion,
            familyMapHash: map?.sha256 ?? target.config.familyMapSha256,
            judgeConfigHash: sha256(canonicalJson(target.config)),
          },
          provenance: { keyHash: read.experiment.keyHash },
          execution,
        };
  const validated = validateCalibrationSource({
    source,
    experiment: read.experiment,
    rows,
    target,
  });
  if (!validated.ok) throw new CalibrationReuseRefusal(validated.code);
  await authenticateCalibrationArtifacts(rows, input.artifacts);
  return { source: validated.source, rows };
}
