import { expect, it, vi } from 'vitest';
import * as inventory from '../src/benchmark/cohort-inventory.js';
import { measureInstallation } from '../src/benchmark/cohort-measurement.js';

// The interaction is the installed pnpm closure: synthetic package fixtures cannot prove
// that the real workspace resolves and fits the production inventory bounds.
// Run: BENCHMARK_COHORT_INSTALLATION_TEST=1 pnpm --filter @haive/worker test test/benchmark-cohort-installed.test.ts
// Default bounds are unchanged; the full descriptor scan exceeded 60 s locally.
it.skipIf(process.env.BENCHMARK_COHORT_INSTALLATION_TEST !== '1')(
  'measures all real installation roles with nonempty entries under default bounds',
  async () => {
    const counts = new Map<string, number>();
    const actual = inventory.readInventory;
    const scan = vi.spyOn(inventory, 'readInventory').mockImplementation(async (...args) => {
      expect(args[3]).toBeUndefined();
      const result = await actual(...args);
      counts.set(args[0], result.entries.length);
      return result;
    });
    try {
      const measured = await measureInstallation();
      expect(Object.keys(measured).sort()).toEqual([
        'executionMode',
        'libraries',
        'module',
        'worker',
      ]);
      expect(measured.executionMode).toBe(inventory.EXECUTION_MODE);
      expect([...counts.keys()].sort()).toEqual(['benchmark-module', 'libraries', 'worker']);
      for (const role of ['worker', 'libraries', 'module'] as const)
        expect(measured[role]).toMatch(/^[a-f0-9]{64}$/);
      for (const count of counts.values()) expect(count).toBeGreaterThan(0);
    } finally {
      scan.mockRestore();
    }
  },
  300_000,
);
