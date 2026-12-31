import { withToolOutput } from '../tool-output-error.js';
import { CREDENTIAL_WITHHELD } from '@haive/shared/credential-scan';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ConfigUnavailableError } from '@haive/shared';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';

// The ensure job behind the browser and database panels and the VNC bridge: what it answers when a
// part of the bring-up fails. Docker, the database and the runners are stubbed.
const h = vi.hoisted(() => ({
  ensure: vi.fn(),
  install: vi.fn(),
  launch: vi.fn(),
  warn: vi.fn(),
  children: [] as unknown[][],
  bootWarn: vi.fn(),
  ddevDesktop: vi.fn(),
  ddevUrls: vi.fn(),
  ddevExec: vi.fn(),
  appDesktop: vi.fn(),
  appUrls: vi.fn(),
  appExec: vi.fn(),
  dbAccess: vi.fn(),
  worker: vi.fn(),
  on: vi.fn(),
}));
vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {
    constructor(_queue: string, run: unknown) {
      h.worker(run);
    }
    on = h.on;
  },
}));
vi.mock('../redis.js', () => ({ getBullRedis: () => ({}) }));
vi.mock('./safe-processor.js', () => ({ safeProcessor: (fn: unknown) => fn }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: {
    child: (...args: unknown[]) => {
      h.children.push(args);
      // The failed-boot logger is the one built with a serializer.
      const warn = (args[1] as { serializers?: unknown } | undefined)?.serializers
        ? (...a: unknown[]) => {
            h.bootWarn(...a);
            return h.warn(...a);
          }
        : h.warn;
      return { error: vi.fn(), info: vi.fn(), warn, debug: vi.fn() };
    },
  },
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
  ensureAppRunnerStarted: async () => ({ container: 'app', projectDir: '/repos/u/r' }),
  isInstalledInRunner: async () => false,
  waitForPortInRunner: async () => false,
  installInRunner: h.install,
  launchAppInRunner: h.launch,
  startBrowserDesktop: h.appDesktop,
  appRunnerAccessUrls: h.appUrls,
  appRunnerExec: h.appExec,
}));
vi.mock('../step-engine/steps/workflow/_task-meta.js', async (original) => ({
  ...(await original<typeof import('../step-engine/steps/workflow/_task-meta.js')>()),
  resolveDdevWorkspace: async () => ({ workspace: '/nonexistent', repoSubpath: 'u/r' }),
  loadAppBootOutput: async () => ({
    booted: true,
    containerized: true,
    runtimeContainer: 'app',
    port: 3000,
    installCommand: 'npm ci',
    bootCommand: 'npm run dev',
  }),
}));
vi.mock('../step-engine/steps/env-replicate/_shared.js', async (original) => ({
  ...(await original<typeof import('../step-engine/steps/env-replicate/_shared.js')>()),
  getTaskEnvTemplate: async () => ({ imageTag: 'img:tag' }),
}));
import {
  BOOT_FAILURE_REASON_MAX,
  bootFailureReason,
  ensureRuntimeForTask,
  startRuntimeEnsureWorker,
} from './runtime-ensure-queue.js';
import { findDdevHealthcheckBreakage } from '../sandbox/ddev-healthcheck-guard.js';
import { serializeError } from '@haive/shared/logger';
import {
  ACCESS_FAILURE_REASON_MAX,
  appOutputFailureReason,
  serializeBootError,
} from '../sandbox/boot-failure.js';
import { findDdevNginxIncludeCollisions } from '../sandbox/ddev-nginx-include-guard.js';
import { findDdevEntrypointBreakage } from '../sandbox/ddev-entrypoint-guard.js';
import { ddevGuardFailure, findDdevBuildBreakage } from '../sandbox/ddev-build-guard.js';
import { findDdevYamlBreakage } from '../sandbox/ddev-config-yaml-guard.js';
import { RunnerProbeError } from '../sandbox/runner-probe.js';
import { TaskCancelledError } from '../step-engine/step-definition.js';

const URL_HTTP = { kind: 'ddev-http', label: 'HTTP', url: 'http://p.ddev.site' };
const URL_DB = { kind: 'database', label: 'Database', url: 'mysql://db:db@127.0.0.1:1/db' };
const URL_APP = { kind: 'localhost', label: 'Localhost', url: 'http://localhost:1111' };

const ddev = () =>
  h.ensure.mockResolvedValue({
    mode: 'ddev',
    url: 'http://p.ddev.site',
    handle: { container: 'runner-1' },
  });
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

describe('desktop demand', () => {
  it.each([
    ['ddev', ddev, h.ddevDesktop, h.ddevExec, [URL_HTTP, URL_DB]],
    ['app-runner', appRunner, h.appDesktop, h.appExec, [URL_APP]],
  ] as const)(
    'serves %s links without a desktop and still handles a VNC request',
    async (_mode, setup, start, navigate, accessUrls) => {
      setup();
      await expect(ensureRuntimeForTask('task', { needsDesktop: false })).resolves.toMatchObject({
        ok: false,
        accessUrls,
      });
      expect(start).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();

      await expect(ensureRuntimeForTask('task', { needsDesktop: true })).resolves.toMatchObject({
        ok: true,
      });
      expect(start).toHaveBeenCalledOnce();
      expect(navigate).toHaveBeenCalledOnce();
    },
  );

  it('never signals a desktop for a host runtime', async () => {
    h.ensure.mockResolvedValue({ mode: 'host', url: null });
    await expect(ensureRuntimeForTask('task')).resolves.toMatchObject({ ok: false });
  });
});

describe('a browser desktop that does not come up', () => {
  it('T986U-87a limits failed job diagnostics to IDs, class and code', () => {
    startRuntimeEnsureWorker();
    const [, failed] = h.on.mock.calls.find(([event]) => event === 'failed')!;
    const err = Object.assign(new Error('private command'), {
      code: 127,
      stderr: 'private stderr',
    });
    failed({ id: 'job', data: { taskId: 'task' } }, err);
    expect(h.warn).toHaveBeenCalledWith(
      { jobId: 'job', taskId: 'task', cause: { name: 'Error', code: 127 } },
      'runtime-ensure job failed',
    );
  });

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
      {
        taskId: 'task',
        container: 'runner-1',
        reason: 'desktop_start_failed',
        cause: { name: 'Error' },
      },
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
    h.appExec.mockRejectedValue(
      Object.assign(new Error('navigate failed'), { code: 'EIO', stderr: 'private stderr' }),
    );

    await expect(ensureRuntimeForTask('task')).resolves.toMatchObject({
      ok: true,
      accessUrls: [URL_APP],
    });
    expect(h.warn).toHaveBeenCalledWith(
      { taskId: 'task', cause: { name: 'Error', code: 'EIO' } },
      'runtime-ensure browser navigate failed (panel unaffected)',
    );
  });
});

describe('an app that fails to boot', () => {
  const failure = (message: string) => ({
    ok: false,
    url: null,
    mode: 'none',
    bootFailure: { message },
  });
  const reason = async (err: unknown, needsDesktop = false) => {
    h.ensure.mockRejectedValue(err);
    return (await ensureRuntimeForTask('task', { needsDesktop })).bootFailure!.message;
  };

  describe('a recorded app in a replacement runner', () => {
    beforeEach(async () => {
      const runtime = await vi.importActual<
        typeof import('../step-engine/steps/workflow/_app-runtime.js')
      >('../step-engine/steps/workflow/_app-runtime.js');
      h.ensure.mockImplementationOnce(runtime.ensureAppServing);
      h.install.mockResolvedValue({ exitCode: 0, output: '' });
      h.launch.mockResolvedValue({ healthy: false, logTail: '' });
    });

    it.each(['install', 'launch'] as const)('keeps project files in %s errors', async (phase) => {
      h[phase].mockRejectedValueOnce(
        Object.assign(new Error('exec failed'), {
          stderr: 'open /repos/u/r/src/main.js:7 from /host/private',
        }),
      );
      expect(await ensureRuntimeForTask('task')).toEqual(failure('open src/main.js:7 from [path]'));
    });

    it.each([
      [
        { killed: true, signal: 'SIGTERM' },
        { reason: 'timed_out', signal: 'SIGTERM' },
      ],
      [
        { killed: false, signal: 'SIGTERM' },
        { reason: 'signal', signal: 'SIGTERM' },
      ],
      [{ code: 23 }, { reason: 'nonzero_exit', exitCode: 23 }],
    ])('logs the runner and relaunch command failure %j', async (termination, expected) => {
      h.launch.mockRejectedValueOnce(
        Object.assign(new Error('private command'), termination, { stderr: 'private output' }),
      );
      await ensureRuntimeForTask('task');
      const { err, ...fields } = h.bootWarn.mock.calls[0]![0];
      expect(fields).toEqual({ taskId: 'task', container: 'app', ...expected });
      expect(JSON.stringify(serializeBootError(err))).not.toContain('private');
    });

    it('retains the class and code of a marked relaunch cause without its text', async () => {
      const cause = withToolOutput(Object.assign(new TypeError('private output'), { code: 23 }));
      h.launch.mockRejectedValueOnce(cause);
      expect(await ensureRuntimeForTask('task')).toEqual(failure('private output'));
      const { err } = h.bootWarn.mock.calls[0]![0];
      for (const serialize of [serializeBootError, serializeError]) {
        const logged = serialize(err);
        expect(logged).toMatchObject({
          type: 'AppRelaunchError',
          cause: { name: 'TypeError', code: 23 },
        });
        expect(JSON.stringify(logged)).not.toContain('private output');
      }
    });

    it('logs termination details and sanitized aggregate members for a relaunch', async () => {
      const secret = randomBytes(24).toString('hex');
      const cmd = 'launch ' + secret;
      const member = Object.assign(new Error('Command failed: ' + cmd), {
        cmd,
        killed: true,
        signal: 'SIGTERM',
        stderr: 'TOKEN=' + secret,
        spawnargs: [secret],
      });
      const cause = Object.assign(
        new AggregateError([member, 'TOKEN=' + secret], 'launch failed'),
        {
          killed: false,
          signal: null,
        },
      );
      cause.errors.push(cause);
      h.launch.mockRejectedValueOnce(cause);
      h.bootWarn.mockClear();
      expect(await ensureRuntimeForTask('task')).toEqual(failure('launch failed'));
      const { err } = h.bootWarn.mock.calls[0]![0];
      for (const serialize of [serializeBootError, serializeError]) {
        const logged = serialize(err);
        expect(JSON.stringify(logged).includes(secret)).toBe(false);
        expect(JSON.stringify(logged)).not.toContain('stderr');
        expect(logged).toMatchObject({
          cause: {
            killed: false,
            signal: null,
            errors: [
              {
                killed: true,
                signal: 'SIGTERM',
                name: 'Error',
              },
              CREDENTIAL_WITHHELD,
              '[circular]',
            ],
          },
        });
      }
    });

    it('keeps the relaunch cause and redacts it in both loggers', async () => {
      const secret = randomBytes(24).toString('hex');
      const cmd = 'docker exec app launch ' + secret;
      const inner = Object.assign(new Error('spawn failed: ' + secret), { cmd: secret });
      const cause = Object.assign(new Error('Command failed: ' + cmd, { cause: inner }), {
        cmd,
        stderr: 'missing dependency\nTOKEN=' + secret,
        spawnargs: [secret],
      });
      h.launch.mockRejectedValueOnce(cause);
      h.bootWarn.mockClear();
      expect(await ensureRuntimeForTask('task')).toEqual(failure('missing dependency'));
      const { err } = h.bootWarn.mock.calls[0]![0];
      expect(err.cause === cause).toBe(true);
      for (const serialize of [serializeBootError, serializeError]) {
        const logged = JSON.stringify(serialize(err));
        expect(logged.includes(secret)).toBe(false);
        expect(logged).not.toMatch(/stderr|missing dependency|spawn failed/);
        expect(JSON.parse(logged)).toMatchObject({
          type: 'AppRelaunchError',
          cause: { name: 'Error' },
        });
      }
    });

    it.each([
      [
        'install',
        'npm ERR! missing dependency\nnpm ERR! see npm log',
        'npm ERR! missing dependency',
      ],
      ['launch', 'Error: module missing\n    at startup', 'Error: module missing'],
      ['launch', 'starting\nport already in use\n   \n', 'port already in use'],
    ])('selects a diagnostic after a %s banner (%s)', async (phase, detail, expected) => {
      const output = 'Welcome to the development server\n' + detail;
      if (phase === 'install') h.install.mockResolvedValueOnce({ exitCode: 1, output });
      else h.launch.mockResolvedValueOnce({ healthy: false, logTail: output });
      const result = await ensureRuntimeForTask('task');
      expect(result.bootFailure?.message).toContain(expected);
    });

    it.each(['install', 'launch'])(
      'explains a silent app with scrubbed %s output',
      async (phase) => {
        const output = 'open /repos/u/r/src/main.js:7 from /host/private';
        if (phase === 'install') h.install.mockResolvedValueOnce({ exitCode: 1, output });
        else h.launch.mockResolvedValueOnce({ healthy: false, logTail: output });
        const result = await ensureRuntimeForTask('task');
        expect(result.bootFailure?.message).toContain('open src/main.js:7 from [path]');
        expect(h.launch).toHaveBeenCalledOnce();
      },
    );

    it.each(['install', 'launch'])(
      'withholds credentials in %s output for a silent app',
      async (phase) => {
        const secret = randomBytes(24).toString('hex');
        const output = 'npm error TOKEN=' + secret;
        // 08a receives this reason before the panel scrubs the message again.
        expect(appOutputFailureReason(output, '/repos/u/r') === CREDENTIAL_WITHHELD).toBe(true);
        if (phase === 'install') h.install.mockResolvedValueOnce({ exitCode: 1, output });
        else h.launch.mockResolvedValueOnce({ healthy: false, logTail: output });
        const result = await ensureRuntimeForTask('task');
        expect(result.bootFailure?.message.includes(secret)).toBe(false);
        expect(result.bootFailure?.message).toContain(CREDENTIAL_WITHHELD);
      },
    );

    it('keeps retryable relaunch failures pending', async () => {
      const error = new RunnerProbeError('app', new Error('no daemon'));
      h.launch.mockRejectedValueOnce(error);
      await expect(ensureRuntimeForTask('task')).rejects.toBe(error);
    });

    it.each([true, false])(
      'reports no URL when the app never answers (desktop %s)',
      async (needsDesktop) => {
        const result = await ensureRuntimeForTask('task', { needsDesktop });
        expect(h.launch).toHaveBeenCalledOnce();
        expect(result).toEqual(failure(expect.stringContaining('did not answer')));
        expect(h.bootWarn).toHaveBeenCalledWith(
          expect.objectContaining({ container: 'app', reason: 'app_unresponsive' }),
          expect.any(String),
        );
        expect(h.appDesktop).not.toHaveBeenCalled();
        expect(h.appUrls).not.toHaveBeenCalled();
      },
    );
  });

  it('logs the DDEV operation and runner independently of the boot message', async () => {
    const err = withToolOutput(
      Object.assign(new Error('private output'), {
        bootDetails: { reason: 'ddev_start_failed', container: 'runner-1', exitCode: 23 },
      }),
    );
    expect(await reason(err)).toBe('private output');
    expect(h.bootWarn).toHaveBeenCalledWith(
      { taskId: 'task', container: 'runner-1', reason: 'ddev_start_failed', exitCode: 23, err },
      expect.any(String),
    );
  });

  it('is a finished result with the reason, and is logged', async () => {
    const err = new Error('the dev server exited with code 1\nsecond line');
    h.ensure.mockRejectedValue(err);

    await expect(ensureRuntimeForTask('task')).resolves.toEqual(
      failure('the dev server exited with code 1'),
    );
    expect(h.warn).toHaveBeenCalledWith(
      { taskId: 'task', err },
      'runtime-ensure: the app failed to boot',
    );
  });

  it('keeps the exit code without the command or its output', () => {
    const cmd = 'docker run -e A=b image';
    const err = Object.assign(new Error('Command failed: ' + cmd), {
      cmd,
      code: 23,
      stdout: 'migrated /var/www/html/app',
      stderr: 'first\nlater /host/private\npostgres://admin:secret@db/app',
    });
    const logged = serializeBootError(err) as Record<string, unknown>;
    expect(logged).toEqual({ type: 'Error', code: 23, reason: 'nonzero_exit', exitCode: 23 });
    expect(JSON.stringify(logged)).not.toContain(cmd);
  });

  it('distinguishes an output limit from a timeout kill', () => {
    const err = Object.assign(new Error('private command'), {
      cmd: 'private command',
      killed: true,
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      stderr: 'private output',
    });
    expect(serializeBootError(err)).toEqual({
      type: 'Error',
      reason: 'output_limit',
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    });
  });

  it('withholds a spawn argument list and a colour-wrapped credential', () => {
    const secret = 'DB_PASSWORD=' + randomBytes(18).toString('base64url');
    const err = Object.assign(new Error('spawn docker ENOENT'), {
      spawnargs: ['run', '-e', secret, 'img'],
      stderr: `\u001b[31m${secret}\u001b[0m`,
    });
    const logged = serializeBootError(err) as Record<string, unknown>;
    expect(logged).toEqual({ type: 'Error', reason: 'spawn_failed' });
    expect(JSON.stringify(logged)).not.toContain(secret);
  });

  it('logs a failed boot through the serializer above', async () => {
    expect(
      h.children.some(
        ([, options]) =>
          (options as { serializers?: { err?: unknown } } | undefined)?.serializers?.err ===
          serializeBootError,
      ),
    ).toBe(true);
    h.bootWarn.mockClear();
    h.ensure.mockRejectedValue(new Error('the dev server exited with code 1'));
    await ensureRuntimeForTask('task');
    expect(h.bootWarn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task' }),
      'runtime-ensure: the app failed to boot',
    );
  });

  it('reads stderr rather than the command line, with host paths scrubbed', async () => {
    const err = Object.assign(new Error('Command failed: docker run ...'), {
      stderr:
        '\n\u001b[31mdocker: Error response from daemon: x /var/lib/haive/repos/u/r\u001b[0m\n',
    });

    expect(await reason(err)).toBe('docker: Error response from daemon: x [path]');
  });

  it('takes the line the thrower chose over the message', async () => {
    const err = Object.assign(new Error('ddev start failed: Network created\nlast line'), {
      bootSummary: 'ddev start failed: web container exited',
    });

    expect(await reason(err)).toBe('ddev start failed: web container exited');
  });

  it('never shows the command line of an exec error that says nothing', async () => {
    const err = Object.assign(new Error('Command failed: docker run -e A=b image'), {
      cmd: 'docker run -e A=b image',
      stderr: '',
    });

    expect(await reason(err)).toBe('A command failed or timed out without saying why.');
  });

  it.each([
    [
      'a mount spec',
      'bad mount haive_repos:/var/lib/haive/repos/u/r',
      'bad mount haive_repos: [path]',
    ],
    ['a file URL', 'at file:///var/lib/haive/repos/u/r/index.js', 'at [path]'],
  ])('scrubs a path inside %s', async (_name, message, expected) => {
    expect(await reason(new Error(message))).toBe(expected);
  });

  it('keeps a web address whole', async () => {
    expect(await reason(new Error('cannot reach http://p.ddev.site:8080/health'))).toBe(
      'cannot reach http://p.ddev.site:8080/health',
    );
  });

  it('keeps the message when stderr is only blank lines', async () => {
    const err = Object.assign(new Error('docker daemon not reachable'), { stderr: '\n \n' });

    expect(await reason(err)).toBe('docker daemon not reachable');
  });

  it('scrubs a path that a colour code touches', async () => {
    const err = new Error('cannot read \u001b[31m/var/lib/haive/repos/u/r\u001b[0m');

    expect(await reason(err)).toBe('cannot read [path]');
  });

  it('withholds a line that holds a credential', async () => {
    const password = randomBytes(12).toString('hex');

    const message = await reason(new Error(`connect postgres://admin:${password}@db.local/app`));

    expect(message).toBe('content withheld by secret policy.');
  });

  it.each(['config.yaml', 'docker-compose.redis.yaml'])(
    'keeps the YAML file, parser cause and fix together for %s',
    async (name) => {
      const content = '\n'.repeat(13) + 'exec: '.padEnd(142) + "echo 'WARN: failed'";
      const finding = findDdevYamlBreakage([{ name, content }])!;
      const message = await reason(ddevGuardFailure(finding));

      expect(message).toContain(`.ddev/${name} at line 14, column 143`);
      expect(message).toContain('Nested mappings are not allowed in compact mappings');
      expect(message).toContain('Wrap the whole command in double quotes.');
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(ACCESS_FAILURE_REASON_MAX);

      const vnc = await reason(ddevGuardFailure(finding), true);
      expect(vnc).toContain(' at line 14, column 143: ');
      expect(vnc).toContain('Wrap the whole command in double quotes.');
      expect(Buffer.byteLength(vnc)).toBeLessThanOrEqual(BOOT_FAILURE_REASON_MAX);
    },
  );

  it.each([
    [
      'a: |\n    \n  x',
      'Block scalars with more-indented leading empty lines must use an explicit indentation indicator',
    ],
    [`a: |${'r'.repeat(60)}\n  x`, 'Block scalar header includes extra characters'],
  ])('shortens the parser cause before a normal file name for %s', (content, cause) => {
    const name = 'docker-compose.redis.yaml';
    const finding = findDdevYamlBreakage([{ name, content }])!;
    expect(finding.problem).toContain(cause);
    const message = bootFailureReason(ddevGuardFailure(finding), ACCESS_FAILURE_REASON_MAX);
    expect(message).toContain(`.ddev/${name} at line`);
    expect(message).toContain(cause.slice(0, 30));
    expect(message).toContain('Wrap the whole command in double quotes.');
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(ACCESS_FAILURE_REASON_MAX);
  });

  it('keeps the location and fix when both file and cause are oversized', () => {
    const name = `config.${'long-'.repeat(30)}local.yaml`;
    const content = `a: |${'r'.repeat(160)}\n  x`;
    const finding = findDdevYamlBreakage([{ name, content }])!;
    const message = bootFailureReason(ddevGuardFailure(finding), ACCESS_FAILURE_REASON_MAX);
    expect(message).toContain('.ddev/config.');
    expect(message).toContain(' at line 1, column 5: Block scalar');
    expect(message).toContain('Wrap the whole command in double quotes.');
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(ACCESS_FAILURE_REASON_MAX);
  });

  it('still keeps the fix when a YAML file name alone would crowd it out', async () => {
    const name = `config.${'long-'.repeat(30)}local.yaml`;
    const finding = findDdevYamlBreakage([{ name, content: "exec: echo 'WARN: failed'" }])!;
    const message = await reason(ddevGuardFailure(finding));
    expect(message).toContain('.ddev/config.');
    expect(message).toContain('line 1');
    expect(message).toContain('Wrap the whole command in double quotes.');
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(ACCESS_FAILURE_REASON_MAX);
  });

  it.each([
    ['apt-get install curl', 'apt-get needs root', 'webimage_extra_packages.'],
    ['exit 1', 'exit', 'Let the script finish successfully.'],
    ['touch /x\nsudo chown www-data /x', 'touch', 'Only create the path if it is missing.'],
  ])('keeps the script, line, cause and fix for %s', async (command, cause, hint) => {
    const name = 'install-dependencies.sh';
    const finding = findDdevEntrypointBreakage([{ name, content: `#!/bin/bash\n${command}` }])!;
    const message = await reason(ddevGuardFailure(finding));
    expect(message).toContain(`.ddev/web-entrypoint.d/${name} at line 2`);
    expect(message).toContain(cause);
    expect(message).toContain(hint);
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(ACCESS_FAILURE_REASON_MAX);
  });

  it.each([
    ['nginx', 'nginx_full'],
    ['apache', 'apache'],
  ])('explains how to restore the %s health check', (family, dir) => {
    const name = `${family}-site.conf`;
    const finding = findDdevHealthcheckBreakage({
      webserverType: `${family}-fpm`,
      confs: [{ name, content: 'custom' }],
    })!;
    const message = bootFailureReason(ddevGuardFailure(finding), ACCESS_FAILURE_REASON_MAX);
    expect(message).toContain(`Move custom rules to .ddev/${family}/<project>.conf`);
    expect(message).toContain(`Delete .ddev/${dir}/${name} so DDEV regenerates it.`);
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(ACCESS_FAILURE_REASON_MAX);
  });

  it.each([
    [
      findDdevBuildBreakage([{ name: 'Dockerfile', content: 'RUN apk add curl' }]),
      'Use apt-get to install Debian packages.',
    ],
    [
      findDdevNginxIncludeCollisions({
        siteConfs: [
          {
            name: 'site.conf',
            content: 'server {\nlocation / {\n}\ninclude /mnt/ddev_config/nginx/*.conf;\n}',
          },
        ],
        snippets: [{ name: 'shared.conf', content: 'location / {\n}' }],
      }),
      'Declare each nginx location only once.',
    ],
  ] as const)('keeps the other DDEV guard hints whole: %s', (finding, hint) => {
    const message = bootFailureReason(ddevGuardFailure(finding!), ACCESS_FAILURE_REASON_MAX);
    expect(message).toContain(hint);
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(ACCESS_FAILURE_REASON_MAX);
  });

  it('keeps the fix when shortening a long parser cause after scrubbing', () => {
    const err = ddevGuardFailure({
      problem: 'invalid YAML',
      advice: 'Quote it.',
      bootSummary: {
        file: 'x.yaml',
        at: ' at line 2',
        cause: 'bad /root/file followed by more detail',
        hint: 'Quote it.',
      },
    });
    expect(bootFailureReason(err, 41)).toBe('x.yaml at line 2: bad [path]… Quote it.');
  });

  it('caps a very long line at its limit, the ellipsis included', () => {
    const message = bootFailureReason(new Error('boot '.repeat(10)), 12);

    expect(Buffer.byteLength(message)).toBe(12);
    expect(message.endsWith('\u2026')).toBe(true);
  });

  it('fits a VNC close and keeps the longer reason for the access panels', async () => {
    expect(BOOT_FAILURE_REASON_MAX).toBe(123);
    expect(ACCESS_FAILURE_REASON_MAX).toBe(200);
    const hint = 'Runner & DB kept. Rebuild DDEV starts over.';
    const err = Object.assign(new Error('é'.repeat(75) + '. ' + hint), { bootHint: hint });
    expect(await reason(err)).toBe(err.message);
    const vnc = await reason(err, true);
    expect(vnc).toBe('é'.repeat(38) + '… ' + hint);
    expect(Buffer.byteLength(vnc)).toBe(123);
  });

  it('has a reason even when the error says nothing', async () => {
    expect(await reason(new Error(''))).toBe('The app did not start.');
  });

  it.each([
    ['a checkout that is not open', new CheckoutUnavailableError()],
    ['a runner that cannot be probed', new RunnerProbeError('runner', new Error('no daemon'))],
    ['a configuration store that is down', new ConfigUnavailableError('get')],
    ['a cancelled task', new TaskCancelledError()],
    ['a bound query error', Object.assign(new Error('query failed'), { params: ['x'] })],
  ])('still rejects for %s', async (_name, err) => {
    h.ensure.mockRejectedValue(err);

    await expect(ensureRuntimeForTask('task')).rejects.toBe(err);
  });
});

describe('Open Mailpit on an app that fails to boot', () => {
  const openMailpit = () => {
    startRuntimeEnsureWorker();
    const run = h.worker.mock.calls.at(-1)![0] as (job: unknown) => Promise<unknown>;
    return run({ name: 'navigate-mailpit', data: { taskId: 'task', userId: 'owner' } });
  };

  it('is a finished result with the reason', async () => {
    h.ensure.mockRejectedValue(new Error('the dev server exited with code 1'));

    await expect(openMailpit()).resolves.toEqual({
      ok: false,
      url: null,
      mode: 'none',
      bootFailure: { message: 'the dev server exited with code 1' },
    });
  });

  it('still rejects for a runner that cannot be probed', async () => {
    const err = new RunnerProbeError('runner', new Error('no daemon'));
    h.ensure.mockRejectedValue(err);

    await expect(openMailpit()).rejects.toBe(err);
  });
});
