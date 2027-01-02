import { expect, it, vi } from 'vitest';
import { RunnerProbeError } from './runner-probe.js';
import { killTaskDdevRunners } from './ddev-runner.js';
const h = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('./runtime-runner-ownership.js', async (original) => ({
  ...(await original<object>()),
  listOwnedTaskRunnerIds: h.list,
}));
it('classifies a DDEV listing failure as a retryable probe failure', async () => {
  const cause = Object.assign(new Error('listing unavailable'), { code: 'ECONNREFUSED' });
  h.list.mockRejectedValueOnce(cause);
  await expect(killTaskDdevRunners('task')).rejects.toBeInstanceOf(RunnerProbeError);
  expect(h.list).toHaveBeenCalledWith('haive.ddev', 'task');
});
