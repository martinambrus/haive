import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
const settings = vi.hoisted(() => ({ real: false }));
export const enforcementFake = settings;
// These controller/settlement suites use legacy synthetic preparations. Measurement itself
// is covered with real synthetic inventories by benchmark-enforcement.test.ts.
vi.mock('../../src/benchmark/cohort-enforcement.js', () => ({
  measureForPlan: async (
    ...args: Parameters<typeof import('../../src/benchmark/cohort-enforcement.js').measureForPlan>
  ) => {
    if (settings.real) {
      const real = await vi.importActual<
        typeof import('../../src/benchmark/cohort-enforcement.js')
      >('../../src/benchmark/cohort-enforcement.js');
      return real.measureForPlan(...args);
    }
    return { attested: true };
  },
  verifyEffectivePlan: () => undefined,
  admitPlan: () => undefined,
  verifyAdmission: async () => undefined,
}));

// Legacy controller fixtures deliberately omit runtime data. Keep their old pure plan
// builder here; production loadPlan always takes the runtime builder after measurement.
vi.mock('../../src/benchmark/runtime-plan.js', async (original) => {
  const actual = await original<typeof import('../../src/benchmark/runtime-plan.js')>();
  return {
    ...actual,
    buildRuntimePlan: async (...args: Parameters<typeof actual.buildRuntimePlan>) => {
      if (args[2] !== undefined && args[2] !== null) return actual.buildRuntimePlan(...args);
      const { buildPlan } = await import('../../src/benchmark/bench-plan.js');
      return buildPlan(args[0].manifest, args[1]);
    },
  };
});

// Legacy controller fixtures still exercise argument validation. Their null runtime is consumed
// only by the fake above; real measurement refuses it and production never admits such a plan.
export function legacyRuntimeArgs(directory: string): string[] {
  const file = path.join(directory, 'legacy-runtime.json');
  writeFileSync(file, 'null');
  return ['--runtime', file, '--vendor-dir', directory];
}
