import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { AppEnv } from '../src/context.js';

const h = vi.hoisted(() => ({ task: vi.fn(), add: vi.fn(), getJob: vi.fn() }));
vi.mock('../src/db.js', () => ({ getDb: () => ({ query: { tasks: { findFirst: h.task } } }) }));
vi.mock('../src/queues.js', () => ({
  getRuntimeEnsureQueue: () => ({ add: h.add, getJob: h.getJob }),
  getRuntimeEnsureQueueEvents: vi.fn(),
}));
import { browserAccessRoutes } from '../src/routes/tasks/browser-access.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  c.set('userId', 'owner');
  await next();
});
app.onError(errorHandler);
app.route('/tasks', browserAccessRoutes);

const taskId = randomUUID();
const read = async () => {
  const res = await app.request(`/tasks/${taskId}/runtime-progress`);
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  vi.clearAllMocks();
  h.task.mockResolvedValue({ id: taskId });
});

describe('GET /tasks/:id/runtime-progress', () => {
  it('returns the running ensure job progress line, cut to 200', async () => {
    h.getJob.mockResolvedValue({ progress: 'x'.repeat(300) });
    expect(await read()).toEqual({ status: 200, body: { message: 'x'.repeat(200) } });
    expect(h.getJob).toHaveBeenCalledWith(`ensure-${taskId}`);
    expect(h.add).not.toHaveBeenCalled();
  });

  it('reads access progress even when a joining VNC job has no line', async () => {
    h.getJob.mockImplementation(async (id) => ({
      progress: id === `ensure-access-${taskId}` ? 'Starting DDEV' : 0,
    }));
    expect(await read()).toEqual({ status: 200, body: { message: 'Starting DDEV' } });
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each([
    ['no job', () => h.getJob.mockResolvedValue(undefined)],
    ['a numeric progress', () => h.getJob.mockResolvedValue({ progress: 0 })],
    ['an empty progress', () => h.getJob.mockResolvedValue({ progress: '' })],
    ['a queue error', () => h.getJob.mockRejectedValue(new Error('redis gone'))],
  ])('answers null for %s and enqueues nothing', async (_name, arrange) => {
    arrange();
    expect(await read()).toEqual({ status: 200, body: { message: null } });
    expect(h.add).not.toHaveBeenCalled();
  });

  it('refuses a task the user does not own without reading the queue', async () => {
    h.task.mockResolvedValue(undefined);
    expect((await read()).status).toBe(404);
    expect(h.getJob).not.toHaveBeenCalled();
  });
});
