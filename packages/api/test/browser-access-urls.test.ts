import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { configService } from '@haive/shared';
import type { AppEnv } from '../src/context.js';
const h = vi.hoisted(() => ({
  task: vi.fn(),
  getJob: vi.fn(),
  add: vi.fn(),
  wait: vi.fn(),
}));
vi.mock('../src/db.js', () => ({
  getDb: () => ({ query: { tasks: { findFirst: h.task } } }),
}));
vi.mock('../src/queues.js', () => ({
  getRuntimeEnsureQueue: () => ({ getJob: h.getJob, add: h.add }),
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

const id = randomUUID();
const post = async (path: string) => {
  const res = await app.request(`/tasks/${id}/${path}`, { method: 'POST' });
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  h.task.mockResolvedValue({ id, directAccess: true });
  h.add.mockResolvedValue({ waitUntilFinished: h.wait });
});

it.each([
  ['access-urls', 'active'],
  ['db-access', 'waiting'],
])('%s joins the %s VNC job and reads its endpoints', async (path, state) => {
  const database = { kind: 'database', label: 'Database', url: 'localhost:3002' };
  const accessUrls = [{ kind: 'localhost', label: 'App', url: 'http://localhost:3001' }, database];
  const waitUntilFinished = vi.fn().mockResolvedValue({ ok: false, mode: 'ddev', accessUrls });
  h.getJob.mockResolvedValueOnce({ getState: async () => state, waitUntilFinished });

  expect(await post(path)).toEqual({
    status: 200,
    body: { enabled: true, accessUrls: path === 'db-access' ? [database] : accessUrls },
  });
  expect(h.getJob).toHaveBeenCalledWith(`ensure-${id}`);
  expect(waitUntilFinished).toHaveBeenCalledOnce();
  expect(h.add).not.toHaveBeenCalled();
});

it('starts an access job if the VNC job finished during lookup', async () => {
  h.getJob.mockResolvedValueOnce({ getState: async () => 'unknown' });
  await post('access-urls');
  expect(h.add).toHaveBeenCalledOnce();
});

describe('access-urls says why no address can come', () => {
  it('a task that publishes nothing is answered without booting its runtime', async () => {
    h.task.mockResolvedValue({ id, directAccess: false });
    h.wait.mockResolvedValue({ ok: true, mode: 'ddev', url: null, accessUrls: [] });

    expect(await post('access-urls')).toEqual({
      status: 200,
      body: { enabled: true, accessUrls: [], unavailable: 'not-published' },
    });
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each(['none', 'host'])('an ensure result of mode %s means there is no app', async (mode) => {
    h.wait.mockResolvedValue({ ok: true, mode, url: null });

    expect(await post('access-urls')).toEqual({
      status: 200,
      body: { enabled: true, accessUrls: [], unavailable: 'no-app' },
    });
  });

  it('passes the URLs of a booted app through', async () => {
    const accessUrls = [{ kind: 'localhost', label: 'Localhost', url: 'http://localhost:1111' }];
    h.wait.mockResolvedValue({ ok: true, mode: 'app-runner', url: null, accessUrls });

    expect(await post('access-urls')).toEqual({
      status: 200,
      body: { enabled: true, accessUrls },
    });
  });

  it('db-access of a VNC task still ensures the runtime', async () => {
    h.task.mockResolvedValue({ id, directAccess: false });
    h.wait.mockResolvedValue({ ok: true, mode: 'ddev', url: null, accessUrls: [] });

    await post('db-access');

    expect(h.add).toHaveBeenCalledOnce();
  });
});

describe('an app that failed to boot', () => {
  const reason = 'the dev server exited with code 1';

  it.each(['access-urls', 'db-access'])('%s says so, with the reason', async (path) => {
    h.wait.mockResolvedValue({
      ok: false,
      mode: 'none',
      url: null,
      bootFailure: { message: reason },
    });

    expect(await post(path)).toEqual({
      status: 200,
      body: { enabled: true, accessUrls: [], unavailable: 'boot-failed', reason },
    });
  });

  it.each(['access-urls', 'db-access'])('%s stays pending when the wait rejects', async (path) => {
    h.wait.mockRejectedValue(new Error('timed out before finishing'));

    expect(await post(path)).toEqual({
      status: 202,
      body: { enabled: true, accessUrls: [], pending: true },
    });
  });
});

describe('Open Mailpit', () => {
  it('says that the app failed to boot, with the reason', async () => {
    const reason = 'ddev start failed: web container exited';
    h.wait.mockResolvedValue({
      ok: false,
      mode: 'none',
      url: null,
      bootFailure: { message: reason },
    });

    expect(await post('open-mailpit')).toEqual({
      status: 200,
      body: { ok: false, unavailable: 'boot-failed', reason },
    });
  });

  it('stays pending when the wait rejects', async () => {
    h.wait.mockRejectedValue(new Error('timed out before finishing'));

    expect(await post('open-mailpit')).toEqual({
      status: 202,
      body: { ok: false, pending: true },
    });
  });

  it('answers 409 for a task without a Mailpit', async () => {
    h.wait.mockResolvedValue({ ok: false, mode: 'app-runner', url: null });

    expect(await post('open-mailpit')).toEqual({
      status: 409,
      body: { ok: false, reason: 'unavailable' },
    });
  });
});
