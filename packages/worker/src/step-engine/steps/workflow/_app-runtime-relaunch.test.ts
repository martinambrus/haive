import { bootFailureReason } from '../../../sandbox/boot-failure.js';
import { serializeError } from '@haive/shared/logger';
import { randomBytes } from 'node:crypto';
import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A fake runner behind `docker exec`: its filesystem (the install marker) and its app port.
const h = vi.hoisted(() => {
  const state = {
    log: '',
    launchError: '',
    logFailed: false,
    installed: false,
    up: false,
    failInstall: false as boolean | 'cut',
    installOut: '',
    stayDown: false,
    ran: [] as string[],
  };
  const docker = async (_file: string, args: string[]) => {
    const command = args.at(-1)!;
    const out = (stdout: string) => ({ stdout, stderr: '' });
    if (args[0] === 'ps') return out('running|app-id|task-1');
    if (command === 'start-browser-desktop.sh') {
      throw Object.assign(new Error('exit 1'), { code: 1, stderr: state.log });
    }
    if (command.startsWith('curl')) return out(state.up ? 'HAIVE_UP\n' : '');
    if (command.startsWith('test -f')) return out(state.installed ? 'HAIVE_INSTALLED\n' : '');
    if (command.startsWith('touch ')) {
      state.installed = true;
      return out('');
    }
    if (command.includes('nohup')) {
      state.ran.push('boot');
      if (state.launchError)
        throw Object.assign(new Error('exit 1'), { code: 1, stderr: state.launchError });
      state.up = !state.stayDown;
      return out('');
    }
    if (command.endsWith('&& npm ci')) {
      state.ran.push('install');
      if (state.failInstall === 'cut')
        throw Object.assign(new Error('timed out'), {
          code: null,
          killed: true,
          signal: 'SIGTERM',
          stdout: state.installOut,
        });
      if (state.failInstall)
        throw Object.assign(new Error('exit 1'), { code: 1, stdout: state.installOut });
      return out('added 1 package');
    }
    if (command.includes('/tmp/haive-app.log')) {
      if (state.logFailed) throw Object.assign(new Error('read failed'), { stdout: state.log });
      const bytes = Buffer.from(state.log);
      const count = Number(/-c (\d+)/.exec(command)?.[1] ?? bytes.length);
      return out(
        (command.startsWith('tail') ? bytes.subarray(-count) : bytes.subarray(0, count)).toString(),
      );
    }
    throw new Error(`fake runner: unhandled ${command}`);
  };
  return { state, docker, boot: vi.fn() };
});
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }),
  };
});
vi.mock('../../../sandbox/app-runner.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/app-runner.js')>()),
  ensureAppRunnerStarted: vi.fn(async () => ({
    taskId: 'task-1',
    container: 'haive-app-task',
    projectDir: '/repos/u/r',
  })),
}));
vi.mock('./_task-meta.js', async (original) => ({
  ...(await original<typeof import('./_task-meta.js')>()),
  resolveDdevWorkspace: async () => ({ workspace: '/nonexistent', repoSubpath: 'u/r' }),
  loadAppBootOutput: h.boot,
}));
vi.mock('../env-replicate/_shared.js', async (original) => ({
  ...(await original<typeof import('../env-replicate/_shared.js')>()),
  getTaskEnvTemplate: async () => ({ status: 'ready', imageTag: 'img:tag' }),
}));

import {
  ensureAppRunnerStarted,
  launchAppInRunner,
  startBrowserDesktop,
} from '../../../sandbox/app-runner.js';
import { ConfigUnavailableError } from '@haive/shared';
import {
  deferRuntimeRefusal,
  RuntimeAdmissionDeferredError,
} from '../../../sandbox/runtime-wait.js';
import { appBootStep } from './01a-app-boot.js';
import { AppDidNotAnswerError, ensureAppServing } from './_app-runtime.js';

const emitProgress = vi.fn(async () => {});
const warn = vi.fn();
const ctx = {
  db: {} as never,
  taskId: 'task-1',
  repoPath: '/nonexistent',
  logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
  emitProgress,
  throwIfCancelled: () => {},
} as never;

/** Settle a call whose port probes wait on timers, between real reads of the workspace. */
async function settle<T>(call: Promise<T>): Promise<T> {
  let over = false;
  const done = call.finally(() => (over = true));
  while (!over) await vi.advanceTimersByTimeAsync(500);
  return done;
}

const serve = (times = 1) =>
  settle(Promise.all(Array.from({ length: times }, () => ensureAppServing(ctx))));

beforeEach(() => {
  Object.assign(h.state, {
    log: '',
    logFailed: false,
    launchError: '',
    installed: false,
    up: false,
    failInstall: false,
    installOut: '',
    stayDown: false,
  });
  h.state.ran.length = 0;
  h.boot.mockResolvedValue({
    booted: true,
    skipped: false,
    containerized: true,
    runtimeContainer: 'haive-app-task',
    port: 3000,
    bootCommand: 'npm run dev',
    installCommand: 'npm ci',
    appUrl: 'http://localhost:3000',
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => vi.useRealTimers());

it.each([
  { port: null, bootCommand: 'npm run dev' },
  { port: 3000, bootCommand: null },
])('does not assume an incomplete boot record answers (%j)', async (app) => {
  h.boot.mockResolvedValueOnce({
    ...app,
    booted: true,
    containerized: true,
    runtimeContainer: 'app',
  });
  const result = await settle(ensureAppServing(ctx).catch((err: unknown) => err));
  expect(result).toBeInstanceOf(AppDidNotAnswerError);
  expect(h.state.ran).toEqual([]);
});

it('accepts a measured answer even if an old record has no launch command', async () => {
  h.state.up = true;
  h.boot.mockResolvedValueOnce({
    port: 3000,
    bootCommand: null,
    booted: true,
    containerized: true,
    runtimeContainer: 'app',
  });
  await expect(serve()).resolves.toMatchObject([{ mode: 'app-runner' }]);
  expect(h.state.ran).toEqual([]);
});

it('redacts the full app log before keeping its tail', async () => {
  const secret = randomBytes(24).toString('hex');
  h.state.log = 'TOKEN="' + secret.repeat(43) + '"\nGET /health 200\n';
  const { logTail } = await launchAppInRunner(
    { taskId: 'task-1', container: 'haive-app-task', projectDir: '/repos/u/r' },
    'npm run dev',
    3000,
  );
  expect(logTail.includes(secret)).toBe(false);
  expect(logTail).toBe(CREDENTIAL_WITHHELD + '\nGET /health 200\n');
});

it('keeps a failed launch command diagnosis even without an app log', async () => {
  h.state.launchError = 'cannot start shell\nTOKEN=' + randomBytes(24).toString('hex');
  h.state.logFailed = true;
  const launch = launchAppInRunner(
    { taskId: 'task-1', container: 'haive-app-task', projectDir: '/repos/u/r' },
    'npm run dev',
    3000,
    { timeoutMs: 0 },
  );
  expect((await launch).logTail).toBe('cannot start shell\n' + CREDENTIAL_WITHHELD);
});

it('redacts desktop startup errors before shortening them', async () => {
  const secret = randomBytes(24).toString('hex');
  h.state.log = 'TOKEN="' + secret.repeat(22) + '"\nno display';
  const failure = await startBrowserDesktop({
    taskId: 'task-1',
    container: 'haive-app-task',
    projectDir: '/repos/u/r',
  }).catch((err: Error) => err.message);
  expect(
    failure === 'browser desktop failed to start: ' + CREDENTIAL_WITHHELD + '\nno display',
  ).toBe(true);
});

it('discards partial app log reads', async () => {
  h.state.logFailed = true;
  h.state.log = randomBytes(24).toString('hex');
  const { logTail } = await launchAppInRunner(
    { taskId: 'task-1', container: 'haive-app-task', projectDir: '/repos/u/r' },
    'npm run dev',
    3000,
  );
  expect(logTail).toBe('(app log not shown: too large or unreadable)');
});

// What a runner installed outside the repository volume goes with its container, and a replaced
// one (a changed browser access, the reaper, a restart) starts without it.
describe('the dependencies of a replaced app runner', () => {
  it('are installed before the app is booted', async () => {
    await serve();

    expect(h.state.ran).toEqual(['install', 'boot']);
  });

  it('are left alone in a runner that already installed them', async () => {
    h.state.installed = true;

    await serve();

    expect(h.state.ran).toEqual(['boot']);
  });

  it('are left alone while the app answers', async () => {
    h.state.up = true;

    await serve();

    expect(h.state.ran).toEqual([]);
  });

  it('are tried again at the next relaunch after a failed install', async () => {
    h.state.failInstall = true;
    await serve();
    h.state.up = false;
    await serve();

    expect(h.state.ran).toEqual(['install', 'boot', 'install', 'boot']);
    expect(warn).toHaveBeenCalledWith(
      { taskId: 'task-1', installCommand: 'npm ci', exitCode: 1 },
      'dependency install failed',
    );
  });

  it('shows both scrubbed diagnoses when install and launch fail without logging either', async () => {
    h.state.failInstall = true;
    h.state.installOut = 'npm ERR! failed install';
    h.state.stayDown = true;
    h.state.log = 'Starting server\nError: launch failed\nTOKEN=hidden';
    const err = await settle(ensureAppServing(ctx).catch((e: unknown) => e));
    expect(err).toBeInstanceOf(AppDidNotAnswerError);
    const headline = 'The app did not answer after relaunch. npm ERR! failed install';
    expect(bootFailureReason(err)).toBe(headline);
    expect((err as Error).message).toContain(
      headline +
        '\nError: launch failed\nStarting server\nError: launch failed\n' +
        CREDENTIAL_WITHHELD,
    );
    expect((err as Error).message).not.toContain('hidden');
    expect(JSON.stringify([warn.mock.calls, serializeError(err)])).not.toMatch(
      /failed install|launch failed|hidden/,
    );
  });

  it('never quotes install output a timeout cut, which can split a credential', async () => {
    const secret = randomBytes(24).toString('hex');
    h.state.failInstall = 'cut';
    h.state.installOut = 'npm ERR! fetch failed with password="' + secret;
    h.state.stayDown = true;
    const err = await settle(ensureAppServing(ctx).catch((e: unknown) => e));
    expect(err).toBeInstanceOf(AppDidNotAnswerError);
    expect((err as Error).message.includes(secret.slice(0, 16))).toBe(false);
    expect(bootFailureReason(err)).toContain('stopped before it finished');
  });

  it('defers a refusal only until the runner is acquired', async () => {
    const refusal = new ConfigUnavailableError('get');
    vi.mocked(ensureAppRunnerStarted).mockRejectedValueOnce(refusal);
    await expect(ensureAppServing(ctx, deferRuntimeRefusal)).rejects.toBeInstanceOf(
      RuntimeAdmissionDeferredError,
    );

    // The same store error during relaunch must keep the original outcome.
    h.state.installed = true;
    emitProgress.mockResolvedValueOnce(undefined).mockRejectedValueOnce(refusal);
    const failure = await settle(
      ensureAppServing(ctx, deferRuntimeRefusal).catch((err: unknown) => err),
    );
    expect(failure).toBe(refusal);
  });

  it('forwards app runner admission progress to the step', async () => {
    const waiting = new Error('admission refused');
    vi.mocked(ensureAppRunnerStarted).mockImplementationOnce(
      async (_task, _path, _image, _port, opts) => {
        opts?.onProgress?.('waiting for a runtime slot');
        throw waiting;
      },
    );
    await expect(ensureAppServing(ctx)).rejects.toBe(waiting);
    expect(emitProgress).toHaveBeenCalledWith('waiting for a runtime slot');
  });

  it('marks the static line as a heartbeat so a joining job cannot hide the install', async () => {
    emitProgress.mockClear();
    await serve(2);
    const calls = emitProgress.mock.calls as unknown[][];
    // The two callers interleave freely under load: only the install must precede the relaunch.
    expect(calls.filter((call) => call[1] === 'heartbeat')).toEqual([
      ['Ensuring the app-runner is up…', 'heartbeat'],
      ['Ensuring the app-runner is up…', 'heartbeat'],
    ]);
    expect(calls.filter((call) => call[1] !== 'heartbeat')).toEqual([
      ['Installing dependencies in the runner…'],
      ['Relaunching the app inside the runner…'],
    ]);
  });

  it('are installed once when two callers find the app down together', async () => {
    await serve(2);

    expect(h.state.ran).toEqual(['install', 'boot']);
  });

  it('are recorded by 01a, which marks the runner it installed them in', async () => {
    const args = {
      detected: {
        containerized: true,
        envImageTag: 'img:tag',
        repoSubpath: 'u/r',
        suggestedBootCommand: 'npm run dev',
        suggestedInstallCommand: 'npm ci',
        suggestedPort: 3000,
        skip: false,
      },
      formValues: {},
      llmOutput: null,
    } as never;

    const output = await settle(appBootStep.apply(ctx, args));

    expect(output).toMatchObject({ booted: true, installCommand: 'npm ci' });
    expect(h.state.ran).toEqual(['install', 'boot']);
    expect(h.state.installed).toBe(true);
  });
});
