import { describe, expect, it, vi } from 'vitest';
import { CHECK_RESULT_ROLES } from '@haive/shared/step-outputs';

const flaky = [{ classification: 'flaky' }];
const rows: Record<string, { stepId: string; output: object; detect?: object }> = {
  '08-phase-5-verify': {
    stepId: '08-phase-5-verify',
    output: { test: { ran: true, passed: true }, testReruns: flaky },
    detect: {},
  },
  '08b-test-management': {
    stepId: '08b-test-management',
    output: { action: 'manage', testsPassed: true, testReruns: flaky },
  },
};

// The role read projects a row onto its contract, which does not declare `testReruns`.
vi.mock('../src/step-engine/read-role.js', () => ({
  readRole: vi.fn(async (_ctx: unknown, role: string) => {
    const stepId =
      role === CHECK_RESULT_ROLES.verify
        ? '08-phase-5-verify'
        : role === CHECK_RESULT_ROLES.testManagement
          ? '08b-test-management'
          : null;
    if (!stepId) return { producer: null };
    const { testReruns: _dropped, ...projected } = rows[stepId]!.output as Record<string, unknown>;
    return { producer: { stepId, round: 0, status: 'done' }, projected };
  }),
}));
vi.mock('../src/step-engine/read-check-result.js', () => ({
  checkResultOutput: (read: { projected?: object }) => read.projected ?? {},
}));
vi.mock('../src/step-engine/steps/onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadPreviousStepOutput: vi.fn(async (_db: unknown, _task: string, step: unknown) =>
    typeof step === 'string' ? (rows[step] ?? null) : null,
  ),
}));
vi.mock('../src/step-engine/steps/workflow/_verification-stamps.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadVerificationFreshness: vi.fn(async () => []),
}));

const { loadVerificationStamp } =
  await import('../src/step-engine/steps/workflow/_commit-verification.js');

describe('loadVerificationStamp', () => {
  it('reads filtered reruns from the stored rows, which the role read drops', async () => {
    const warn = vi.fn();
    const stamp = await loadVerificationStamp(
      { db: {}, taskId: 'task', round: 0, logger: { warn } } as never,
      async () => null,
    );
    expect(warn).not.toHaveBeenCalled();
    expect(stamp?.checks).toMatchObject({ tests: 'not_run', test_management: 'not_run' });
  });
});
