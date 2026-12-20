import type { Pack } from '@haive/module-benchmarks/contracts';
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
): Promise<ReturnType<typeof buildPlan>> {
  const input = parsePlanInput(rawInput);
  const { cohort, runtime, calibration, policyHash, judging } = await deriveRuntimeCohort(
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
  const preliminary = buildPlan(pack.manifest, effective);
  const judgeSlots = declarePlanJudgeSlots(
    calibration,
    preliminary.plan.slots,
    runtime,
    policyHash,
  );
  return buildPlan(pack.manifest, effective, { document: runtime, judgeSlots, judging });
}
