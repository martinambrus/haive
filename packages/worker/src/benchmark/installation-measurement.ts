import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  CohortMeasurementRefusal,
  resolveInstallation,
  readInventory,
  type ExecutionMode,
  type InventoryLimits,
} from './cohort-inventory.js';
const H = (value: unknown) => sha256(canonicalJson(value));
const unavailable = (): never => {
  throw new CohortMeasurementRefusal('cohort_measurement_unavailable');
};
export interface InstallationInventory {
  executionMode: ExecutionMode;
  worker: string;
  libraries: string;
  module: string;
}
const installationChecks = new WeakMap<InstallationInventory, () => Promise<void>>();
export async function verifyInstallation(inventory: InstallationInventory): Promise<void> {
  const check = installationChecks.get(inventory);
  if (!check) return unavailable();
  await check();
}
export async function measureInstallation(
  limits?: InventoryLimits,
): Promise<InstallationInventory> {
  const installation = await resolveInstallation(limits);
  const [worker, libraries, module] = await Promise.all([
    readInventory('worker', installation.executionMode, installation.worker, limits),
    readInventory('libraries', installation.executionMode, installation.libraries, limits),
    readInventory('benchmark-module', installation.executionMode, installation.module, limits),
  ]);
  const result = {
    executionMode: installation.executionMode,
    worker: worker.hash,
    libraries: libraries.hash,
    module: module.hash,
  };
  installationChecks.set(result, async () => {
    try {
      const current = await resolveInstallation(limits);
      if (H(current) !== H(installation)) throw new Error('changed');
      await Promise.all([
        worker.verifyUnchanged(),
        libraries.verifyUnchanged(),
        module.verifyUnchanged(),
      ]);
    } catch {
      throw new CohortMeasurementRefusal('cohort_measurement_changed');
    }
  });
  await verifyInstallation(result);
  return result;
}

// The production CLI primes this before importing execution/planning modules. A
// retained witness proves that modules loaded afterwards came from the same tree.
let startup: Promise<InstallationInventory> | undefined;
export async function primeInstallation(): Promise<void> {
  startup ??= measureInstallation();
  await startup;
}
export async function installationForAdmission(): Promise<InstallationInventory> {
  if (!startup) return measureInstallation();
  const inventory = await startup;
  await verifyInstallation(inventory);
  return inventory;
}
