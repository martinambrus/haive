import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { computeBuildStamp } from '../build-stamp.js';
import type { BenchPlan } from './bench-plan.js';
import {
  assertMeasuredCohort,
  measuredInstallation,
  measureCohort,
  verifyInstallation,
  DEPENDENCY_MAX_BYTES,
  type CohortMeasurement,
  type InstallationInventory,
} from './cohort-measurement.js';
import {
  CohortMeasurementRefusal,
  INSTALLATION_ROOT,
  readInstallationFile,
} from './cohort-inventory.js';
import { parseRuntimeDocument } from './runtime-document.js';
import type { MutationLimits } from './mutation.js';

/** An in-process capability, never an operator receipt. Only admission can issue one. */
export interface CohortAdmission {
  readonly process: BenchPlan['cohort']['process'];
  readonly inventory: InstallationInventory;
}
const admissions = new WeakMap<CohortAdmission, { planHash: string; check: () => Promise<void> }>();

/** No BenchDeps.cohort, caller-selected readers or cached boot stamp can reach enforcement. */
export async function measureForPlan(
  pack: Pack,
  unitId: string,
  rawRuntime: unknown,
  vendorDir: string,
  paid: boolean,
  vendorLimits?: Partial<MutationLimits>,
): Promise<CohortMeasurement> {
  if (rawRuntime === undefined) throw new CohortMeasurementRefusal('runtime_document_missing');
  const runtime = parseRuntimeDocument(rawRuntime);
  return measureCohort(
    pack,
    unitId,
    runtime,
    vendorDir,
    { vendorLimits },
    {
      judgeBuild: runtime.judge.profile.build,
      paid,
    },
  );
}

export const verifyEffectivePlan = assertMeasuredCohort;

export function admitPlan(
  measured: CohortMeasurement,
  plan: BenchPlan,
  planHash: string,
): CohortAdmission {
  verifyEffectivePlan(measured, plan);
  const inventory = measuredInstallation(measured);
  const attested = measured.attested;
  const producer = { ...measured.cohort.producer };
  const admission = Object.freeze({
    process: Object.freeze({ ...plan.cohort.process }),
    inventory: Object.freeze(inventory),
  });
  admissions.set(admission, {
    planHash,
    async check() {
      if (!attested) throw new CohortMeasurementRefusal('build_unattested');
      try {
        await verifyInstallation(inventory);
        const build = await computeBuildStamp({ startDir: INSTALLATION_ROOT });
        const dependency = sha256(
          (await readInstallationFile(INSTALLATION_ROOT, 'pnpm-lock.yaml', DEPENDENCY_MAX_BYTES))
            .data,
        );
        if (build !== producer.build || dependency !== producer.dependencyHash)
          throw new CohortMeasurementRefusal('cohort_measurement_changed');
      } catch (error) {
        if (error instanceof CohortMeasurementRefusal) throw error;
        throw new CohortMeasurementRefusal('cohort_measurement_unavailable');
      }
    },
  });
  return admission;
}

export async function verifyAdmission(
  admission: CohortAdmission | undefined,
  plan: BenchPlan,
  planHash: string,
): Promise<void> {
  const bound = admission && admissions.get(admission);
  if (!bound || bound.planHash !== planHash || sha256(canonicalJson(plan)) !== planHash)
    throw new CohortMeasurementRefusal('cohort_measurement_unavailable');
  await bound.check();
}
