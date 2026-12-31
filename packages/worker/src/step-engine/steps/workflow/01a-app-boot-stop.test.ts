import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  ensureAppRunnerStarted: vi.fn(),
  installInRunner: vi.fn(),
  launchAppInRunner: vi.fn(),
}));
vi.mock('../../../sandbox/app-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/app-runner.js')>()),
  ensureAppRunnerStarted: m.ensureAppRunnerStarted,
  installInRunner: m.installInRunner,
  launchAppInRunner: m.launchAppInRunner,
}));

import { withAppRunnerTurn } from '../../../sandbox/app-runner.js';
import { appRunnerName, ConfigUnavailableError } from '@haive/shared';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import { RunnerProbeError } from '../../../sandbox/runner-probe.js';
import { RuntimeSizingError } from '../../../sandbox/runtime-caps.js';
import {
  RuntimeListingError,
  RuntimeSlotAbortedError,
} from '../../../sandbox/runtime-admission.js';
import { TaskCancelledError } from '../../step-definition.js';
import { appBootStep } from './01a-app-boot.js';

const stop = new AbortController();
const emitProgress = vi.fn(async () => {});
const ctx = {
  taskId: 'task-1',
  signal: stop.signal,
  logger: { info: vi.fn(), warn: vi.fn() },
  emitProgress,
} as never;
const args = {
  detected: {
    containerized: true,
    envImageTag: 'img:tag',
    repoSubpath: 'u/r',
    suggestedBootCommand: 'npm run dev',
    suggestedInstallCommand: '',
    suggestedPort: 3000,
    skip: false,
  },
  formValues: {},
  llmOutput: null,
} as never;

// The launch is best-effort and records booted:false on a failure; a Stop is not a failure, and the
// step runner tells it apart only by `instanceof TaskCancelledError`.
describe('01a-app-boot app-runner launch', () => {
  beforeEach(() => {
    m.ensureAppRunnerStarted.mockReset();
    m.installInRunner.mockReset();
    m.launchAppInRunner.mockReset();
  });

  /** A step context whose Stop is `signal`, and an apply with a dependency install to run. */
  const stoppable = (signal: AbortSignal) =>
    ({
      ...(ctx as object),
      signal,
      throwIfCancelled: () => {
        if (signal.aborted) throw new TaskCancelledError();
      },
    }) as never;
  const installing = {
    ...(args as object),
    detected: {
      ...(args as { detected: object }).detected,
      suggestedInstallCommand: 'npm ci',
    },
  } as never;
  const outcomeOf = (signal: AbortSignal) =>
    appBootStep.apply(stoppable(signal), installing).then(
      () => null,
      (e: unknown) => e,
    );

  it('keeps routes and container paths in sanitized install and app logs', async () => {
    m.ensureAppRunnerStarted.mockResolvedValue({ container: 'c', projectDir: '/repos/u/r' });
    m.installInRunner.mockResolvedValue({
      exitCode: 0,
      output: '\u001b[33minstalled in /usr/local/lib\u001b[0m\npostgres://admin:secret@db/app',
    });
    m.launchAppInRunner.mockResolvedValue({
      healthy: false,
      logTail:
        "GET /api/users 200\nCannot find module '/usr/local/lib/app.js'\nfrom /host-fs/private",
    });
    const res = await appBootStep.apply(stoppable(stop.signal), installing);
    expect(res.output).toBe(
      'install:\ninstalled in /usr/local/lib\ncontent withheld by secret policy.\n\n' +
        "app log:\nGET /api/users 200\nCannot find module '/usr/local/lib/app.js'\nfrom [path]",
    );
  });

  it('launches nothing after a Stop during the install', async () => {
    const stop = new AbortController();
    m.ensureAppRunnerStarted.mockResolvedValue({ container: 'c-install', projectDir: '/p' });
    m.installInRunner.mockImplementation(async () => {
      stop.abort();
      return { exitCode: 0, output: '' };
    });

    expect(await outcomeOf(stop.signal)).toBeInstanceOf(TaskCancelledError);
    expect(m.installInRunner).toHaveBeenCalledTimes(1);
    expect(m.launchAppInRunner).not.toHaveBeenCalled();
  });

  it('installs nothing after a Stop while it waited for the runner', async () => {
    const stop = new AbortController();
    let release!: () => void;
    void withAppRunnerTurn('c-turn', () => new Promise<void>((resolve) => (release = resolve)));
    let asked!: () => void;
    const asking = new Promise<void>((resolve) => (asked = resolve));
    m.ensureAppRunnerStarted.mockImplementation(async () => {
      asked();
      return { container: 'c-turn', projectDir: '/p' };
    });

    const outcome = outcomeOf(stop.signal);
    await asking;
    stop.abort();
    release();

    expect(await outcome).toBeInstanceOf(TaskCancelledError);
    expect(m.installInRunner).not.toHaveBeenCalled();
  });

  it('hands the step signal to the runner ensure and lets a Stop out as a cancel', async () => {
    m.ensureAppRunnerStarted.mockImplementationOnce(async (_task, _path, _image, _port, opts) => {
      opts.onProgress('waiting for a runtime slot');
      throw new RuntimeSlotAbortedError('task-1');
    });

    const err = await appBootStep.apply(ctx, args).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err, 'the Stop was recorded as a failed launch').toBeInstanceOf(TaskCancelledError);
    expect(m.ensureAppRunnerStarted).toHaveBeenCalledWith('task-1', 'u/r', 'img:tag', 3000, {
      onProgress: expect.any(Function),
      signal: stop.signal,
    });
    expect(emitProgress).toHaveBeenCalledWith('waiting for a runtime slot');
  });

  it('logs the runner and the signal without exposing the failed command', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    m.ensureAppRunnerStarted.mockRejectedValueOnce(
      Object.assign(new Error('private command'), { signal: 'SIGKILL', stderr: 'private output' }),
    );
    await appBootStep.apply({ ...(ctx as object), logger } as never, args);
    expect(logger.warn).toHaveBeenCalledWith(
      {
        taskId: 'task-1',
        container: appRunnerName('task-1'),
        name: 'Error',
        reason: 'signal',
        signal: 'SIGKILL',
      },
      'app-runner launch failed',
    );
  });

  it('shows only the app-runner project file and scrubbed stderr on launch failure', async () => {
    m.ensureAppRunnerStarted.mockRejectedValueOnce(
      Object.assign(new Error('Command failed: docker run ...'), {
        cmd: 'docker run ...',
        stderr: 'open file:///repos/u/r/src/main.ts:7 from /host/private',
      }),
    );
    const res = await appBootStep.apply(ctx, args);
    expect(res.output).toBe('app-runner launch failed: open src/main.ts:7 from [path]');
  });

  it('keeps multiline launch diagnostics beyond the panel summary up to the step limit', async () => {
    m.ensureAppRunnerStarted.mockRejectedValueOnce(
      Object.assign(new Error('Command failed: docker run ...'), {
        cmd: 'docker run ...',
        bootSummary: 'daemon error',
        stderr:
          'daemon error\nopen /host/private\npostgres://admin:secret@db/app\n' + 'x'.repeat(2001),
      }),
    );
    const res = await appBootStep.apply(ctx, args);
    expect(res.output).toBe(
      'app-runner launch failed: daemon error\nopen [path]\ncontent withheld by secret policy.\n'.padEnd(
        2000,
        'x',
      ),
    );
  });

  it('keeps the exec diagnosis without stderr and omits the echoed command', async () => {
    const cmd = 'docker run -e A=b image';
    m.ensureAppRunnerStarted.mockRejectedValueOnce(
      Object.assign(new Error('spawn docker ETIMEDOUT\ncheck /host/private'), { cmd, stderr: '' }),
    );
    const res = await appBootStep.apply(ctx, args);
    expect(res.output).toBe('app-runner launch failed: spawn docker ETIMEDOUT\ncheck [path]');
  });

  it('uses the fallback when the exec error only echoes its command', async () => {
    const cmd = 'docker run -e A=b image';
    m.ensureAppRunnerStarted.mockRejectedValueOnce(
      Object.assign(new Error(`Command failed: ${cmd}\n`), { cmd, stderr: '' }),
    );
    const res = await appBootStep.apply(ctx, args);
    expect(res.output).toBe(
      'app-runner launch failed: A command failed or timed out without saying why.',
    );
  });

  it.each([
    new CheckoutUnavailableError(),
    new RuntimeSizingError('unreadable sizing'),
    new RuntimeListingError('listing failed'),
    new ConfigUnavailableError('get'),
  ])('propagates admission refusal for retry: %s', async (error) => {
    m.ensureAppRunnerStarted.mockRejectedValueOnce(error);
    await expect(appBootStep.apply(ctx, args)).rejects.toMatchObject({ cause: error });
    expect(m.launchAppInRunner).not.toHaveBeenCalled();
  });

  it('records an unreadable runner probe as a failed boot without retrying admission', async () => {
    m.ensureAppRunnerStarted.mockRejectedValueOnce(new RunnerProbeError('app', new Error()));
    await expect(appBootStep.apply(ctx, args)).resolves.toMatchObject({
      booted: false,
      output: expect.stringContaining('Cannot determine whether runner app'),
    });
  });

  it('records a bound query failure without exposing the query', async () => {
    m.ensureAppRunnerStarted.mockRejectedValueOnce(
      Object.assign(new Error('private query'), { params: ['private'] }),
    );
    await expect(appBootStep.apply(ctx, args)).resolves.toMatchObject({
      booted: false,
      output: 'app-runner launch failed: Database operation failed',
    });
  });

  it.each([
    Object.assign(new Error('launch interrupted'), { retryable: true }),
    new ConfigUnavailableError('get'),
  ])('does not repeat a launch on a retryable launch error: %s', async (error) => {
    m.ensureAppRunnerStarted.mockResolvedValue({ container: 'c', projectDir: '/p' });
    m.launchAppInRunner.mockRejectedValueOnce(error);
    await expect(appBootStep.apply(stoppable(stop.signal), args)).resolves.toMatchObject({
      booted: false,
    });
    expect(m.launchAppInRunner).toHaveBeenCalledOnce();
  });

  it('still records any other launch failure as booted:false', async () => {
    m.ensureAppRunnerStarted.mockRejectedValueOnce(new Error('docker unavailable'));

    const res = await appBootStep.apply(ctx, args);

    expect(res).toMatchObject({
      booted: false,
      output: 'app-runner launch failed: docker unavailable',
    });
  });

  it('logs the launch recipe and failed install for operators', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    m.ensureAppRunnerStarted.mockResolvedValue({ container: 'c', projectDir: '/repos/u/r' });
    m.installInRunner.mockResolvedValue({ exitCode: 1, output: '' });
    m.launchAppInRunner.mockResolvedValue({ healthy: true, logTail: '' });
    await appBootStep.apply({ ...(stoppable(stop.signal) as object), logger } as never, installing);
    expect(logger.info).toHaveBeenCalledWith(
      { bootCommand: 'npm run dev', port: 3000, repoSubpath: 'u/r' },
      'launching app in per-task app-runner',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      { installCommand: 'npm ci', exitCode: 1 },
      'dependency install failed',
    );
  });
});
