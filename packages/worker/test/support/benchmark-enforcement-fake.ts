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
      if (args[2] !== undefined) return actual.buildRuntimePlan(...args);
      const { buildPlan } = await import('../../src/benchmark/bench-plan.js');
      return buildPlan(args[0].manifest, args[1]);
    },
  };
});
