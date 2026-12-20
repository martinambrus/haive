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
