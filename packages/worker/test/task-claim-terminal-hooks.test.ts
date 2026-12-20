import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const h = vi.hoisted(() => ({ release: vi.fn() }));
vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  requestTaskClaimRelease: h.release,
}));
import {
  markTaskCompleted,
  markTaskCancelled,
  markTaskFailed,
  setContainerCleanupRunner,
} from '../src/queues/task-queue.js';

afterEach(() => {
  h.release.mockReset();
  setContainerCleanupRunner(null);
});

for (const status of ['completed', 'cancelled', 'failed'] as const) {
  it(`the worker ${status} path requests release only after its terminal commit`, async () => {
    const commit = Promise.withResolvers<void>();
    let committed = false;
    const released = new Error('release observed: stop before resource teardown');
    const observations: unknown[] = [];
    h.release.mockImplementation((pool, taskId) => {
      observations.push({ pool, taskId, committed });
      throw released;
    });
    setContainerCleanupRunner(async () => {
      throw new Error('teardown reached without release');
    });
    const returning = async () => {
      await commit.promise;
      committed = true;
      return [{ id: 'task' }];
    };
    const tx = {
      select: () => ({
        from: () => ({ where: () => ({ for: async () => [{ status: 'running' }] }) }),
      }),
      update: () => ({ set: () => ({ where: async () => {} }) }),
      insert: () => ({ values: async () => {} }),
    };
    const db = {
      update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
      transaction: async (fn: (value: unknown) => Promise<unknown>) => {
        const result = await fn(tx);
        await commit.promise;
        committed = true;
        return result;
      },
    } as unknown as Database;
    const pending = (
      status === 'completed'
        ? markTaskCompleted(db, 'task', { epoch: 0 })
        : status === 'cancelled'
          ? markTaskCancelled(db, 'task')
          : markTaskFailed(db, 'task', 'fixture failure')
    ).catch((error: unknown) => error);
    try {
      await Promise.resolve();
      expect(h.release).not.toHaveBeenCalled();
    } finally {
      commit.resolve();
    }
    expect(await pending).toBe(released);
    expect(observations).toEqual([{ pool: db, taskId: 'task', committed: true }]);
  });
}
