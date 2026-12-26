import { vi } from 'vitest';
import * as runner from '../../src/sandbox/app-runner.js';
import { ensureAppRunnerServing } from '../../src/step-engine/steps/workflow/_app-runtime.js';

export const silentHandle = { taskId: 'task-1', container: 'app', projectDir: '/repos/u/r' };

/** Use the actual rejection so the step controls exercise the contract with the relaunch. */
export async function silentAppFailure() {
  const probe = vi.spyOn(runner, 'waitForPortInRunner').mockResolvedValue(false);
  const launch = vi
    .spyOn(runner, 'launchAppInRunner')
    .mockResolvedValue({ healthy: false, logTail: '' });
  try {
    await ensureAppRunnerServing(
      { taskId: 'task-1', logger: { warn: vi.fn() } as never },
      silentHandle,
      { port: 3000, bootCommand: 'npm run dev' },
    );
  } catch (err) {
    return err;
  } finally {
    probe.mockRestore();
    launch.mockRestore();
  }
  throw new Error('Expected the silent relaunch to fail');
}
