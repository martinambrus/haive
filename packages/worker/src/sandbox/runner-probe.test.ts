import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ exec: vi.fn(), down: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: h.exec }) };
});

vi.mock('./runtime-admission.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./runtime-admission.js')>()),
  markBrowserDesktopDown: h.down,
}));

beforeEach(() => {
  vi.resetModules();
  h.exec.mockReset();
  h.down.mockReset().mockResolvedValue(undefined);
});

const mutations = () =>
  h.exec.mock.calls
    .map(([, args]) => args as string[])
    .filter((args) => !['inspect', 'ps'].includes(args[0]!));

describe('DDEV registry cache liveness', () => {
  beforeEach(() => vi.stubEnv('SANDBOX_NETWORK', ''));
  afterEach(() => vi.unstubAllEnvs());

  it('adopts a live mirror on the configured sandbox network', async () => {
    vi.stubEnv('SANDBOX_NETWORK', 'haive_sandbox');
    const { ensureDdevRegistryCache } = await import('./ddev-runner.js');
    h.exec
      .mockResolvedValueOnce({ stdout: 'running\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ haive_sandbox: {} }), stderr: '' });
    expect(await ensureDdevRegistryCache()).toBe(true);
    expect(h.exec).toHaveBeenCalledTimes(2);
    expect(mutations()).toEqual([]);
    h.exec.mockClear();
    expect(await ensureDdevRegistryCache()).toBe(true);
    expect(h.exec).not.toHaveBeenCalled();
  });

  it.each([
    [
      'daemon failure',
      Object.assign(new Error('daemon down'), {
        code: 1,
        stderr: 'Cannot connect to the Docker daemon',
      }),
    ],
    ['spawn failure', Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' })],
    ['timeout', Object.assign(new Error('inspect timed out'), { killed: true, signal: 'SIGTERM' })],
    ['unexpected successful output', null],
  ])('does not remove or recreate on %s, and retries the next ensure', async (_label, error) => {
    const { ensureDdevRegistryCache } = await import('./ddev-runner.js');
    if (error) h.exec.mockRejectedValueOnce(error);
    else h.exec.mockResolvedValueOnce({ stdout: 'unexpected', stderr: '' });
    h.exec.mockResolvedValue({ stdout: '', stderr: '' });

    await ensureDdevRegistryCache();
    expect(mutations()).toEqual([]);

    h.exec.mockClear().mockResolvedValue({ stdout: 'running\n', stderr: '' });
    await ensureDdevRegistryCache();
    expect(h.exec).toHaveBeenCalledTimes(1);
    expect(mutations()).toEqual([]);
  });

  it('creates a genuinely absent mirror', async () => {
    const { ensureDdevRegistryCache } = await import('./ddev-runner.js');
    h.exec.mockResolvedValue({ stdout: '', stderr: '' });
    await ensureDdevRegistryCache();
    expect(mutations().some((args) => args[0] === 'run')).toBe(true);
  });

  it('adopts a live mirror without removing or recreating it', async () => {
    const { ensureDdevRegistryCache } = await import('./ddev-runner.js');
    h.exec.mockResolvedValue({ stdout: 'running\n', stderr: '' });
    await ensureDdevRegistryCache();
    expect(mutations()).toEqual([]);
  });
});

describe.each(['app', 'ddev'] as const)('%s browser desktop accounting', (kind) => {
  const stop = async () => {
    const runner =
      kind === 'app' ? await import('./app-runner.js') : await import('./ddev-runner.js');
    return runner.stopBrowserDesktop('fixture-task');
  };

  it('retains the surcharge on an unknown liveness read', async () => {
    h.exec.mockRejectedValue(new Error('inspect unavailable'));
    await stop().catch(() => {});
    expect(h.down).not.toHaveBeenCalled();
    expect(mutations()).toEqual([]);
  });

  it('retains the surcharge when stopping a live desktop fails', async () => {
    h.exec
      .mockResolvedValueOnce({ stdout: 'running|runner-id|fixture-task', stderr: '' })
      .mockRejectedValue(new Error('exec failed'));
    await stop();
    expect(h.down).not.toHaveBeenCalled();
  });

  it.each(['running', 'exited'])(
    'clears the surcharge after a confirmed %s running state',
    async (running) => {
      h.exec
        .mockResolvedValueOnce({ stdout: `${running}|runner-id|fixture-task`, stderr: '' })
        .mockImplementation(async () => {
          expect(h.down).not.toHaveBeenCalled();
          return { stdout: '', stderr: '' };
        });
      await stop();
      expect(h.down).toHaveBeenCalledTimes(1);
      expect(mutations()).toHaveLength(running === 'running' ? 1 : 0);
    },
  );
});

describe('optional runner probes', () => {
  const task = '00000000-0000-4000-8000-000000000001';
  const workspace = 'owner/repo';

  it.each(['listing fault', 'absent', 'collision'])(
    'handles %s without running a command',
    async (mode) => {
      const ddev = await import('./ddev-runner.js');
      const app = await import('./app-runner.js');
      const handle = ddev.runnerHandleForTask(task, workspace);
      const appHandle = app.appRunnerHandleForTask(task, workspace);
      if (mode === 'listing fault') h.exec.mockRejectedValue(new Error('docker ps failed'));
      else
        h.exec.mockResolvedValue({
          stdout: mode === 'absent' ? '' : 'running|other-id|00000000-ffff-4fff-8fff-ffffffffffff',
        });

      const commands = [
        () => app.appRunnerExec(appHandle, 'true'),
        () => ddev.runnerExec(handle, 'true'),
        () => ddev.ddevExec(handle, 'describe -j'),
      ];
      const urls = [
        () => app.appRunnerAccessUrls(task, 3000),
        () => ddev.ddevAccessUrls(handle, task),
      ];
      const count = () => ddev.ddevCountTables(handle, null);
      if (mode === 'collision') {
        for (const run of [...commands, ...urls, count])
          await expect(run()).rejects.toThrow(/runner name collision/i);
      } else {
        for (const run of commands) await expect(run()).resolves.toMatchObject({ exitCode: 1 });
        for (const run of urls) await expect(run()).resolves.toEqual([]);
        await expect(count()).resolves.toBeNull();
      }
      expect(mutations()).toEqual([]);
    },
  );

  it('retries the app port after a transient listing fault', async () => {
    const { appRunnerHandleForTask, waitForPortInRunner } = await import('./app-runner.js');
    h.exec
      .mockRejectedValueOnce(new Error('docker ps failed'))
      .mockResolvedValueOnce({ stdout: `running|app-id|${task}` })
      .mockResolvedValueOnce({ stdout: 'HAIVE_UP', stderr: '' });
    vi.useFakeTimers();
    try {
      const ready = expect(
        waitForPortInRunner(appRunnerHandleForTask(task, workspace), 3000, 5000),
      ).resolves.toBe(true);
      await Promise.all([ready, vi.advanceTimersByTimeAsync(2000)]);
      expect(mutations()).toEqual([expect.arrayContaining(['exec', 'app-id'])]);
    } finally {
      vi.useRealTimers();
    }
  });
});
