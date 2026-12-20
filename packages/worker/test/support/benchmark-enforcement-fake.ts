import { vi } from 'vitest';
// These controller/settlement suites use legacy synthetic preparations. Measurement itself
// is covered with real synthetic inventories by benchmark-enforcement.test.ts.
vi.mock('../../src/benchmark/cohort-enforcement.js', () => ({
  measureForPlan: async () => ({ attested: true }),
  verifyEffectivePlan: () => undefined,
  admitPlan: () => undefined,
  verifyAdmission: async () => undefined,
}));
