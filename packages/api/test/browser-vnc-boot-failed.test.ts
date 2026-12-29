import { createServer, type Server } from 'node:http';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installBrowserVncWebSocket } from '../src/routes/browser-vnc.js';

const TASK = '11111111-2222-3333-4444-555555555555';
const REPO = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const mocks = vi.hoisted(() => ({
  wait: vi.fn(),
  warn: vi.fn(),
  tasks: vi.fn(),
  probe: vi.fn(),
  epoch: null as string | null,
}));

vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ info: vi.fn(), error: vi.fn(), warn: mocks.warn }) },
}));
vi.mock('../src/db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findMany: mocks.tasks, findFirst: async () => ({ id: TASK, repositoryId: REPO }) },
      repositories: { findFirst: async () => ({ status: 'ready' }) },
    },
  }),
}));
vi.mock('../src/redis.js', () => ({ getRedis: () => ({ get: async () => mocks.epoch }) }));
vi.mock('../src/queues.js', () => ({
  getRuntimeEnsureQueue: () => ({ add: async () => ({ waitUntilFinished: mocks.wait }) }),
  getRuntimeEnsureQueueEvents: () => ({}),
}));
vi.mock('../src/lib/upgrade-auth.js', async (original) => ({
  ...(await original<typeof import('../src/lib/upgrade-auth.js')>()),
  authenticateUpgrade: async () => ({
    userId: 'owner',
    session: { revoked: false, accept: () => true },
  }),
}));
// No desktop is reachable, so every upgrade runs the ensure job.
vi.mock('node:net', () => ({
  default: {
    connect: () => {
      mocks.probe();
      const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
      queueMicrotask(() => socket.emit('error', new Error('desktop offline')));
      return socket;
    },
  },
}));

let server: Server;

beforeEach(async () => {
  mocks.wait.mockReset();
  mocks.tasks.mockReset().mockResolvedValue([{ id: TASK }]);
  mocks.probe.mockClear();
  mocks.epoch = null;
  server = createServer();
  installBrowserVncWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function connect(): Promise<{ code: number; reason: string } | { status: number }> {
  const { port } = server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/browser-vnc/${TASK}`);
  return new Promise((resolve, reject) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    ws.on('unexpected-response', (req, res) => {
      resolve({ status: res.statusCode! });
      req.destroy();
    });
    ws.on('error', reject);
  });
}

const failedBoot = (message: string) => ({
  ok: false,
  mode: 'none',
  url: null,
  bootFailure: { message },
});

it('closes with 4430 and the reason when the app failed to boot', async () => {
  mocks.wait.mockResolvedValue(failedBoot('web exited'));
  expect(await connect()).toEqual({ code: 4430, reason: 'web exited' });
});

it('cuts a long multibyte reason to what a close frame holds', async () => {
  mocks.wait.mockResolvedValue(failedBoot('é'.repeat(200)));
  const result = await connect();
  expect(result).toEqual({ code: 4430, reason: `${'é'.repeat(60)}…` });
  expect(Buffer.byteLength((result as { reason: string }).reason)).toBeLessThanOrEqual(123);
});

it('T986U round 2 logs only the task ID, error class and code for a failed VNC wait', async () => {
  mocks.warn.mockClear();
  mocks.wait.mockRejectedValue(
    Object.assign(new Error('private command'), { code: 'EIO', stderr: 'secret' }),
  );
  expect(await connect()).toEqual({ status: 503 });
  expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
    { taskId: TASK, cause: { name: 'Error', code: 'EIO' } },
    'runtime ensure for VNC did not complete in time',
  );
});

it('answers 503 when the wait does not finish', async () => {
  mocks.wait.mockRejectedValue(new Error('timed out'));
  expect(await connect()).toEqual({ status: 503 });
});

it('answers 503 for a result that is not ok and not a failed boot', async () => {
  mocks.wait.mockResolvedValue({ ok: false, mode: 'none', url: null });
  expect(await connect()).toEqual({ status: 503 });
});

it('refuses a failed boot of a checkout replaced during the wait', async () => {
  mocks.wait.mockImplementation(async () => {
    mocks.epoch = 'replaced';
    return failedBoot('web exited');
  });
  expect(await connect()).toEqual({ status: 409 });
});

it('refuses a runner name collision before even probing VNC', async () => {
  mocks.tasks.mockResolvedValue([{ id: TASK }, { id: '11111111-0000-4000-8000-000000000000' }]);
  expect(await connect()).toMatchObject({
    code: 4430,
    reason: expect.stringMatching(/runner name collision/i),
  });
  expect(mocks.probe).not.toHaveBeenCalled();
  expect(mocks.wait).not.toHaveBeenCalled();
});

it('rechecks the prefix after a cold boot before probing again', async () => {
  mocks.wait.mockImplementation(async () => {
    mocks.tasks.mockResolvedValue([{ id: TASK }, { id: '11111111-0000-4000-8000-000000000000' }]);
    return { ok: true };
  });
  expect(await connect()).toMatchObject({
    code: 4430,
    reason: expect.stringMatching(/runner name collision/i),
  });
  expect(mocks.probe).toHaveBeenCalledTimes(2);
});
