import type { CalibrationSourceTarget } from '@haive/module-benchmarks/calibration-source';
import { judgeExecutionProjection } from './calibration-source.js';
import type { CalibrationSource, Pack } from '@haive/module-benchmarks/contracts';
import { buildPlan, parsePlanInput } from './bench-plan.js';
import { deriveRuntimeCohort } from './runtime-cohort.js';
import { declarePlanJudgeSlots } from './judge-plan-slots.js';
import type { MutationLimits } from './mutation.js';

/** Derives only content identities. The directory is a locator and never enters the plan. */
export async function buildRuntimePlan(
  pack: Pack,
  rawInput: unknown,
  rawRuntime: unknown,
  vendorDir: string,
  vendorLimits?: Partial<MutationLimits>,
  verify?: (effective: Pick<import('./bench-plan.js').BenchPlan, 'cohort' | 'runtime'>) => void,
  resolveCalibration?: (target: CalibrationSourceTarget) => Promise<CalibrationSource>,
): Promise<ReturnType<typeof buildPlan>> {
  const input = parsePlanInput(rawInput);
  const { cohort, runtime, calibration, policyHash, judging, eligibility } =
    await deriveRuntimeCohort(
      pack,
      { cohort: input.cohort, cell: input },
      rawRuntime,
      vendorDir,
      vendorLimits,
    );
  verify?.({ cohort, runtime });
  const provider = runtime.contestant.provider;
  const effective = {
    ...input,
    cohort,
    imageIdentity: runtime.images.sandbox,
    providerSnapshot: provider,
    admission: {
      aggregate: runtime.admission.aggregate,
      judge: runtime.admission.judge,
      contestantEnvelope: runtime.admission.contestantEnvelope,
      allowUnbounded: runtime.admission.allowUnbounded,
    },
  };
  const preliminary = buildPlan(pack.manifest, { ...effective, calibrationSource: undefined });
  const judgeExecution = judgeExecutionProjection(runtime);
  const calibrationSource = resolveCalibration
    ? await resolveCalibration({
        pack,
        unitId: calibration.unitId,
        config: calibration.config,
        judgePolicyHash: policyHash,
        bindingHash: cohort.judge.bindingHash!,
        execution: judgeExecution,
        eligibility,
        map: runtime.judgingPolicy.familyMap,
        judgeOptions: runtime.judgingPolicy.judgeOptions,
        graderOptions: runtime.judgingPolicy.graderOptions,
        corpusOptions: {
          ...runtime.judgingPolicy.corpus,
          judge: runtime.judgingPolicy.judgeOptions,
        },
      })
    : input.calibrationSource;
  const judgeSlots = declarePlanJudgeSlots(
    calibration,
    preliminary.plan.slots,
    runtime,
    policyHash,
    calibrationSource !== undefined,
  );
  return buildPlan(pack.manifest, effective, {
    document: runtime,
    judgeSlots,
    judging,
    judgeExecution,
    ...(calibrationSource ? { calibrationSource } : {}),
  });
}
