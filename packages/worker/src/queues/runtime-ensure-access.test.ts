import { beforeEach, describe, expect, it, vi } from 'vitest';

// The ensure job behind the browser and database panels and the VNC bridge: what it answers when a
// part of the bring-up fails. Docker, the database and the runners are stubbed.
const h = vi.hoisted(() => ({
  ensure: vi.fn(),
  warn: vi.fn(),
  ddevDesktop: vi.fn(),
  ddevUrls: vi.fn(),
  ddevExec: vi.fn(),
  appDesktop: vi.fn(),
  appUrls: vi.fn(),
  appExec: vi.fn(),
  dbAccess: vi.fn(),
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ error: vi.fn(), info: vi.fn(), warn: h.warn, debug: vi.fn() }) },
}));
vi.mock('../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: async () => ({ repositoryId: 'repo' }) },
      repositories: { findFirst: async () => ({ storagePath: '/repos/u/r', status: 'ready' }) },
    },
  }),
}));
vi.mock('../step-engine/steps/workflow/_app-runtime.js', () => ({
  classifyRuntime: vi.fn(),
  ensureAppServing: h.ensure,
  resolveDdevDbAccess: h.dbAccess,
}));
vi.mock('../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/ddev-runner.js')>()),
  startBrowserDesktop: h.ddevDesktop,
  ddevAccessUrls: h.ddevUrls,
  runnerExec: h.ddevExec,
}));
vi.mock('../sandbox/app-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/app-runner.js')>()),
  startBrowserDesktop: h.appDesktop,
  appRunnerAccessUrls: h.appUrls,
  appRunnerExec: h.appExec,
}));
import { ensureRuntimeForTask } from './runtime-ensure-queue.js';

const URL_HTTP = { kind: 'ddev-http', label: 'HTTP', url: 'http://p.ddev.site' };
const URL_DB = { kind: 'database', label: 'Database', url: 'mysql://db:db@127.0.0.1:1/db' };
const URL_APP = { kind: 'localhost', label: 'Localhost', url: 'http://localhost:1111' };

const ddev = () =>
  h.ensure.mockResolvedValue({ mode: 'ddev', url: 'http://p.ddev.site', handle: {} });
const appRunner = () =>
  h.ensure.mockResolvedValue({
    mode: 'app-runner',
    url: 'http://localhost:1111',
    handle: {},
    port: 3000,
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.ddevDesktop.mockResolvedValue(undefined);
  h.appDesktop.mockResolvedValue(undefined);
  h.ddevExec.mockResolvedValue({ exitCode: 0, output: '' });
  h.appExec.mockResolvedValue({ exitCode: 0, output: '' });
  h.ddevUrls.mockResolvedValue([URL_HTTP]);
  h.appUrls.mockResolvedValue([URL_APP]);
  h.dbAccess.mockResolvedValue([URL_DB]);
});

describe('a browser desktop that does not come up', () => {
  it('still answers the ddev URLs, and says the desktop is not there', async () => {
    ddev();
    h.ddevDesktop.mockRejectedValue(new Error('browser desktop failed to start: no display'));

    await expect(ensureRuntimeForTask('task')).resolves.toEqual({
      ok: false,
      url: 'http://p.ddev.site',
      mode: 'ddev',
      accessUrls: [URL_HTTP, URL_DB],
    });
    expect(h.ddevExec).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith(
      { taskId: 'task', err: expect.any(Error) },
      'runtime-ensure browser desktop failed to start',
    );
  });

  it('still answers the app-runner URLs', async () => {
    appRunner();
    h.appDesktop.mockRejectedValue(new Error('browser desktop failed to start'));

    await expect(ensureRuntimeForTask('task')).resolves.toEqual({
      ok: false,
      url: 'http://localhost:1111',
      mode: 'app-runner',
      accessUrls: [URL_APP],
    });
    expect(h.appExec).not.toHaveBeenCalled();
  });

  it('says ok when the desktop comes up, even if the navigate fails', async () => {
    appRunner();
    h.appExec.mockRejectedValue(new Error('navigate failed'));

    await expect(ensureRuntimeForTask('task')).resolves.toMatchObject({
      ok: true,
      accessUrls: [URL_APP],
    });
  });
});
