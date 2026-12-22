import { judgeSlotSchema, type ExperimentInput } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { declareCalibrationSlots, type CalibrationPlan } from './judge-calibration.js';
import type { RuntimeDocument } from './runtime-document.js';

export type PlannedJudgeSlot = NonNullable<
  ExperimentInput['policy']['admission']
>['judgeSlots'][number];

export function declarePlanJudgeSlots(
  calibration: CalibrationPlan,
  contestantSlots: { id: string }[],
  runtime: RuntimeDocument,
  judgePolicyHash: string,
  reuseCalibration = false,
): PlannedJudgeSlot[] {
  return [
    ...(reuseCalibration
      ? []
      : declareCalibrationSlots(calibration, {
          judgePolicyHash,
          envelope: runtime.admission.calibrationEnvelope,
        })),
    ...contestantSlots.flatMap((slot) =>
      ([0, 1] as const).map((repeatIndex) =>
        judgeSlotSchema.parse({
          id:
            'candidate:' +
            sha256(canonicalJson({ slotId: slot.id })).slice(0, 24) +
            ':' +
            repeatIndex,
          kind: 'candidate',
          unitId: calibration.unitId,
          targetSlotId: slot.id,
          controlId: null,
          repeatIndex,
          order: 'seeded',
          judgePolicyHash,
          calibrationIdentity: calibration.key,
          envelope: runtime.admission.candidateEnvelope,
        }),
      ),
    ),
  ];
}
