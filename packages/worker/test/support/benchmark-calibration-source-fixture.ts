import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { FAMILY_MAP } from '@haive/module-benchmarks/judge';
import { storePolicy } from './benchmark-judge-fixture.js';
import { UNIT } from './benchmark-judge-calibration-fixture.js';
import { authoredPack, buildKit, judgeConfig, SMALL } from './benchmark-judged-replay-fixture.js';

export const execution = {
  schemaVersion: 1 as const,
  transport: 'ollama-claude' as const,
  images: Object.fromEntries(
    ['gateway', 'sandbox', 'retrieval', 'helper', 'postgres', 'redis'].map((name) => [
      name,
      'sha256:' + sha256(name),
    ]),
  ) as Record<'gateway' | 'sandbox' | 'retrieval' | 'helper' | 'postgres' | 'redis', string>,
  limits: { timeoutMs: 1000, maxOutputBytes: 4096 },
  caps: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
  tmpfsBytes: 4096,
};

export function sourceFixture() {
  const pack = authoredPack();
  const config = judgeConfig();
  const kit = buildKit(pack);
  const scope = {
    packId: pack.manifest.packId,
    inputHash: pack.manifest.inputHash,
    keyHash: pack.manifest.keyHash,
    unitId: UNIT,
    qualificationKey: kit.qualificationKey,
    judgePolicyHash: sha256('policy'),
    bindingHash: sha256('binding'),
    familyMapVersion: FAMILY_MAP.version,
    familyMapHash: FAMILY_MAP.sha256,
    judgeConfigHash: sha256(canonicalJson(config)),
  };
  const rows = [...kit.calibration.values()].map((row) => ({
    ...row,
    packId: scope.packId,
    inputHash: scope.inputHash,
    keyHash: scope.keyHash,
  }));
  const judgeSlots = rows.map((row) => ({
    id: row.slotId,
    kind: 'calibration' as const,
    unitId: row.unitId,
    targetSlotId: null,
    controlId: row.controlId,
    repeatIndex: row.repeatIndex,
    order: row.factOrder,
    judgePolicyHash: row.judgePolicyHash,
    calibrationIdentity: row.calibrationIdentity,
    envelope: { tokens: 100, usd: 1 },
  }));
  const experiment = {
    id: kit.experimentId,
    packId: scope.packId,
    inputHash: scope.inputHash,
    keyHash: scope.keyHash,
    cohortHash: sha256('cohort'),
    cohort: {
      judge: {
        policyHash: scope.judgePolicyHash,
        bindingHash: scope.bindingHash,
        calibrationHash: scope.qualificationKey,
        familyMapHash: scope.familyMapHash,
      },
    },
    policy: {
      ...storePolicy([]),
      admission: { ...storePolicy([]).admission, judgeSlots },
      judgeExecution: structuredClone(execution),
    },
    status: 'open' as const,
    createdAt: rows[0]!.createdAt,
    endedAt: null,
  };
  const source = {
    schemaVersion: 1 as const,
    experimentId: kit.experimentId,
    observationIds: rows.map((r) => r.id),
    evidenceDigest: sha256('not-yet-pinned'),
    scope,
    provenance: { keyHash: scope.keyHash },
    execution: structuredClone(execution),
  };
  const target = {
    pack,
    unitId: UNIT,
    config,
    judgePolicyHash: scope.judgePolicyHash,
    bindingHash: scope.bindingHash,
    execution: structuredClone(execution),
    map: FAMILY_MAP,
    judgeOptions: SMALL,
    eligibility: {
      contestant: {
        servedModel: 'claude-opus-5-5',
        cli: 'claude',
        observedModels: ['claude-opus-5-5'],
      },
      packAuthorFamily: 'openai' as const,
    },
  };
  return { source, experiment, rows, target };
}
