import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import type { AppEnv } from '../src/context.js';

const h = vi.hoisted(() => ({ task: vi.fn(), add: vi.fn(), getJob: vi.fn(), getRanges: vi.fn() }));
vi.mock('../src/db.js', () => ({ getDb: () => ({ query: { tasks: { findFirst: h.task } } }) }));
vi.mock('../src/queues.js', () => ({
  getRuntimeEnsureQueue: () => ({ add: h.add, getJob: h.getJob, getRanges: h.getRanges }),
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
  h.getRanges.mockResolvedValue([`ensure-${taskId}`, `ensure-access-${taskId}`]);
  h.task.mockResolvedValue({ id: taskId });
});

describe('GET /tasks/:id/runtime-progress', () => {
  it('returns the running ensure job progress line, cut to 200', async () => {
    h.getJob.mockResolvedValue({ progress: 'x'.repeat(300) });
    expect(await read()).toEqual({ status: 200, body: { message: 'x'.repeat(200) } });
    expect(h.getJob).toHaveBeenCalledWith(`ensure-${taskId}`);
    expect(h.add).not.toHaveBeenCalled();
  });

  const heartbeat = 'Ensuring the DDEV environment is up… 5s — starting containers…';
  it.each([
    ['ensure-access', 'Ensuring the DDEV environment is up… 8s — Creating web container'],
    ['ensure', 'Saving the database… 5s'],
  ])('prefers the live line from %s over the other job’s heartbeat', async (starter, line) => {
    h.getJob.mockImplementation(async (id) => ({
      progress: id === `${starter}-${taskId}` ? line : { heartbeat },
    }));
    expect(await read()).toEqual({ status: 200, body: { message: line } });
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each([
    `ddev-rebuild-${taskId}`,
    `ensure-rebuild-${taskId}-${randomUUID()}`,
    `mailpit-${taskId}-123`,
  ])('T986-66 prefers active output from %s to a heartbeat', async (id) => {
    const other = `mailpit-${randomUUID()}-123`;
    const line = 'Creating web container ' + 'x'.repeat(200);
    h.getRanges.mockResolvedValue([other, `ensure-${taskId}`, id]);
    h.getJob.mockImplementation(async (key) => ({
      progress: key === id ? line : { heartbeat },
    }));
    expect(await read()).toEqual({ status: 200, body: { message: line.slice(0, 200) } });
    expect(h.getRanges).toHaveBeenCalledWith(['active'], 0, -1);
    expect(h.getJob).not.toHaveBeenCalledWith(other);
    expect(h.add).not.toHaveBeenCalled();
  });

  it('T986-66 shows a Mailpit heartbeat alone', async () => {
    const id = `mailpit-${taskId}-123`;
    h.getRanges.mockResolvedValue([id]);
    h.getJob.mockImplementation(async (key) =>
      key === id ? { progress: { heartbeat } } : undefined,
    );
    expect(await read()).toEqual({ status: 200, body: { message: heartbeat } });
  });

  it('shows an app install when VNC joins the access job', async () => {
    const install = 'Installing dependencies in the runner…';
    h.getJob.mockImplementation(async (id) => ({
      progress:
        id === `ensure-${taskId}` ? { heartbeat: 'Ensuring the app-runner is up…' } : install,
    }));
    expect(await read()).toEqual({ status: 200, body: { message: install } });
  });

  it('still shows a heartbeat before there is a phase or output', async () => {
    h.getJob.mockResolvedValue({ progress: { heartbeat } });
    expect(await read()).toEqual({ status: 200, body: { message: heartbeat } });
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
    expect(h.getRanges).not.toHaveBeenCalled();
  });
});
