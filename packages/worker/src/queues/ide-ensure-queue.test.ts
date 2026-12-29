import { expect, it, vi } from 'vitest';
import { startIdeEnsureWorker } from './ide-ensure-queue.js';

const h = vi.hoisted(() => ({ on: vi.fn(), warn: vi.fn() }));
vi.mock('bullmq', () => ({
  Worker: class {
    on = h.on;
  },
}));
vi.mock('../redis.js', () => ({ getBullRedis: () => ({}) }));
vi.mock('../sandbox/ide-runner.js', () => ({}));
vi.mock('../sandbox/ide-settings.js', () => ({}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn: h.warn }) },
}));

it('T986U-8 logs only IDs, class and code for an IDE ensure failure', () => {
  startIdeEnsureWorker();
  const [, failed] = h.on.mock.calls.find(([event]) => event === 'failed')!;
  failed(
    { id: 'job', data: { taskId: 'task' } },
    Object.assign(new Error('private command'), { code: 127, stderr: 'private stderr' }),
  );
  expect(h.warn).toHaveBeenCalledWith(
    { jobId: 'job', taskId: 'task', cause: { name: 'Error', code: 127 } },
    'ide-ensure job failed',
  );
});
