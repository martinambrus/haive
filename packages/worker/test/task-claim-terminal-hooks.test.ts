import { createFakeDb } from '@haive/database/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';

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
    const selection = {
      from: () => selection,
      where: () => selection,
      orderBy: () => selection,
      for: async () => [{ status: 'running' }],
    };
    const tx = {
      select: () => selection,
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

it.each(['running', 'cancelled', 'completed'])(
  'settles only open issues of a %s task under the cancel fence',
  async (status) => {
    const fake = createFakeDb(
      {
        tasks: schema.tasks,
        taskSteps: schema.taskSteps,
        taskEvents: schema.taskEvents,
        taskDagIssues: schema.taskDagIssues,
      },
      { rowLocks: true },
    );
    const taskId = crypto.randomUUID();
    fake.insert(schema.tasks, { id: taskId, status, orchestrationEpoch: 1 });
    const step = fake.insert(schema.taskSteps, { taskId });
    for (const outcome of [
      'running',
      'pending',
      'completed',
      'completed_with_debt',
      'failed_unrecoverable',
    ]) {
      fake.insert(schema.taskDagIssues, { taskId, outcome });
    }
    fake.insert(schema.taskDagIssues, { taskId: crypto.randomUUID(), outcome: 'running' });
    const before = fake.rows(schema.taskDagIssues);
    fake.hooks.beforeUpdate = (table) => {
      if (table !== schema.taskDagIssues) return;
      expect(fake.rowLocked(schema.tasks, taskId)).toBe(true);
      expect(fake.rowLocked(schema.taskSteps, String(step.id))).toBe(true);
    };
    if (status === 'running') {
      fake.hooks.beforeInsert = (table) => {
        if (table === schema.taskEvents) throw new Error('cancel event unavailable');
      };
      await expect(markTaskCancelled(fake.db as never, taskId)).rejects.toThrow(
        'cancel event unavailable',
      );
      expect(fake.rows(schema.tasks)[0]?.status).toBe('running');
      expect(fake.rows(schema.taskDagIssues)).toEqual(before);
      fake.hooks.beforeInsert = null;
    }
    await markTaskCancelled(fake.db as never, taskId);
    const rows = fake.rows(schema.taskDagIssues);
    if (status === 'completed') {
      expect(rows).toEqual(before);
      return;
    }
    expect(rows.slice(2)).toEqual(before.slice(2));
    for (const row of rows.slice(0, 2)) {
      expect(row).toMatchObject({
        outcome: 'failed_unrecoverable',
        resolution: 'skipped',
        reviewStatus: 'skipped',
        errorMessage: 'Task cancelled',
        endedAt: expect.any(Date),
      });
    }
    await markTaskCancelled(fake.db as never, taskId);
    expect(fake.rows(schema.taskDagIssues)).toEqual(rows);
  },
);
