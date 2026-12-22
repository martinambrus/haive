import { z } from 'zod';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { hashSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { buildPlan, type BenchPlan } from './bench-plan.js';
import { isExportable } from './cohort.js';
import { CohortMeasurementRefusal } from './cohort-inventory.js';
import { buildRuntimePlan } from './runtime-plan.js';
import type { MutationLimits } from './mutation.js';

export const COHORT_DOCUMENT_MAX_BYTES = 1024 * 1024;
const envelopeSchema = z.strictObject({
  plan: z.record(z.string(), z.unknown()),
  planHash: hashSchema,
  calibration: z.unknown().optional(),
  exportable: z.boolean(),
  attested: z.boolean().optional(),
});

/** Rebuild the entire dry-plan envelope, including its cell snapshots, slots and effective runtime.
 * A self-consistent caller hash alone is insufficient. Neither the file nor the plan is rewritten.
 */
export async function readCohortPlan(
  pack: Pack,
  raw: unknown,
  vendorDir: string,
  vendorLimits?: Partial<MutationLimits>,
) {
  try {
    const envelope = envelopeSchema.parse(raw);
    const plan = envelope.plan as unknown as BenchPlan;
    if (!Array.isArray(plan.cells) || plan.cells.length !== 1) throw new Error('shape');
    const cell = plan.cells[0]!.snapshot;
    const input = {
      schemaVersion: plan.schemaVersion,
      ...(plan.calibrationSource ? { calibrationSource: plan.calibrationSource } : {}),
      cohort: plan.cohort,
      providerRef: plan.providerRef,
      requestedModel: cell.requestedModel,
      effort: cell.effort,
      effortSource: cell.effortSource,
      cliVersion: cell.cliVersion,
      imageIdentity: cell.imageIdentity,
      providerSnapshot: cell.providerSnapshot,
      k: plan.k,
      limits: plan.limits,
      admission: plan.admission,
    };
    const rebuilt =
      plan.runtime === undefined
        ? buildPlan(pack.manifest, input)
        : await buildRuntimePlan(pack, input, plan.runtime, vendorDir, vendorLimits);
    if (
      canonicalJson(rebuilt.plan) !== canonicalJson(plan) ||
      rebuilt.planHash !== envelope.planHash ||
      envelope.exportable !== isExportable(rebuilt.plan.cohort)
    )
      throw new Error('binding');
    return { plan: rebuilt.plan, planHash: rebuilt.planHash };
  } catch {
    throw new CohortMeasurementRefusal('plan_invalid');
  }
}
