vi.mock('./checkout-identity.js', async (original) => {
  const actual = await original<typeof import('./checkout-identity.js')>();
  return {
    ...actual,
    checkoutIdentity: async () => '1:2',
    runnerCheckoutMatches: (container: string, subpath: string, options = {}) =>
      actual.runnerCheckoutMatches(container, subpath, { ...options, identity: '1:2' }),
  };
});
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  exec: vi.fn(),
  down: vi.fn(),
  task: vi.fn(),
  state: vi.fn(),
  snapshot: vi.fn(),
  upload: vi.fn(),
  acquire: vi.fn(),
  caps: vi.fn(),
  weight: vi.fn(),
  release: vi.fn(),
  stale: false,
  held: false,
  /** A task that can still continue: the removal guard applies to its runners. */
  continuing: false,
  owed: undefined as string | null | undefined,
  owe: vi.fn(),
  snapshots: null as { name: string }[] | null,
}));
vi.mock('../repo/database-restore.js', async (original) => ({
  RestoreChanged: (await original<typeof import('../repo/database-restore.js')>()).RestoreChanged,
  durabilityKey: async (_db: unknown, id: string) => id,
  startDatabaseRestore: async () => {},
  recordDatabaseProbeMiss: async () => {},
  pendingDatabaseRestore: async () =>
    h.owed === undefined ? undefined : { eventId: 'receipt', snapshot: h.owed, started: false },
  owedDatabaseRestore: async () => h.owed,
  recordDatabaseRestoreFailure: h.owe,
  oweDatabaseRestore: h.owe,
  settleDatabaseRestore: async () => {
    h.owed = undefined;
  },
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: h.exec }),
    spawn: () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      queueMicrotask(() => child.emit('close', 1));
      return child;
    },
  };
});
// Fixture subpaths name no tree on disk; the mounts have their own tests.
vi.mock('./runner-mounts.js', async (original) => ({
  ...(await original<typeof import('./runner-mounts.js')>()),
  buildRunnerRepoMounts: vi.fn(async () => []),
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/fs-safe')>()),
  lstatNoFollow: vi.fn(async (_anchor: string, rel: string) =>
    rel.includes('db_snapshots/') ? { kind: 'file', stats: { mtimeMs: 1 } } : null,
  ),
  readdirNoFollow: vi.fn(async () => h.snapshots),
  removeNoFollow: vi.fn(async () => false),
}));
vi.mock('../repo/worktree-permissions.js', () => ({
  ensureSandboxWritableTree: vi.fn(async () => {}),
}));
vi.mock('../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: h.task },
      databaseSnapshots: { findFirst: h.snapshot },
      dbUploads: { findFirst: h.upload },
      taskSteps: { findFirst: async () => (h.held ? { id: 'running-step' } : undefined) },
      taskDatabaseStates: { findFirst: h.state },
    },
  }),
}));
vi.mock('./runtime-admission.js', () => ({
  acquireRuntimeSlot: h.acquire,
  markBrowserDesktopDown: h.down,
}));
vi.mock('./runtime-caps.js', () => ({
  RUNTIME_WEIGHT_LABEL: 'haive.runtime.weight.mb',
  resolveRunnerCaps: h.caps,
  resolveRuntimeWeightMb: h.weight,
  buildResourceLimitArgs: vi.fn(),
}));
vi.mock('./docker-runner.js', () => ({ buildMountArgs: () => [] }));

import { LOG_DETAILS_ONLY, serializeError } from '@haive/shared/logger';
import {
  CONFIG_KEYS,
  ConfigUnavailableError,
  configService,
  logger,
  RUNNER_SUBPATH_LABEL,
} from '@haive/shared';
import { DdevRunnerStartError, ensureDdevStarted, runnerHandleForTask } from './ddev-runner.js';
import { bootFailureDetails } from './boot-failure.js';
import { RunnerProbeError } from './runner-probe.js';
import {
  buildRunnerRepoMounts,
  RUNNER_MOUNTS_LABEL,
  RUNNER_MOUNTS_VERSION,
} from './runner-mounts.js';
import { bootFailureReason } from '../queues/runtime-ensure-queue.js';
import { taskRunnerBusy } from './runner-activity.js';

const task = 'recovery-fixture';
const subpath = 'user/repo';
const handle = runnerHandleForTask(task, subpath);
const coldReached = new Error('cold creation reached');
const reply = (stdout = '') => ({ stdout, stderr: '' });
const project = (status = 'running') =>
  JSON.stringify({ raw: { status, primary_url: 'https://fixture.ddev.site' } });
const mutations = () => h.exec.mock.calls.filter(([, args]) => ['rm', 'run'].includes(args[0]));

type Probe = 'identity' | 'presence' | 'workspace' | 'dockerd' | 'describe' | 'warm start';
let failAt: Probe | undefined;
let failure: unknown;
let presence: string;
let label: string;
let dockerd: string;
let status: string;

beforeEach(() => {
  vi.restoreAllMocks();
  h.task
    .mockReset()
    .mockImplementation(async () =>
      h.held || h.continuing
        ? { status: 'running', deadAt: null, repositoryId: h.continuing ? 'repo' : undefined }
        : null,
    );
  h.state.mockReset().mockResolvedValue(null);
  h.snapshot.mockReset();
  h.upload.mockReset();
  h.stale = false;
  h.held = false;
  h.continuing = false;
  h.owed = undefined;
  h.owe.mockReset().mockImplementation(async (_db, _task, snapshot) => {
    h.owed = snapshot;
  });
  h.snapshots = null;
  h.exec.mockReset();
  h.down.mockClear();
  h.acquire.mockReset().mockResolvedValue(h.release);
  h.release.mockReset();
  h.caps.mockReset().mockResolvedValue(null);
  h.weight.mockReset();
  vi.spyOn(configService, 'getFresh').mockResolvedValue('false');
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  failAt = undefined;
  failure = undefined;
  presence = 'running';
  label = subpath;
  dockerd = 'up';
  status = 'running';
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    let probe: Probe | undefined;
    let stdout = '';
    if (args[0] === 'ps') {
      probe = 'presence';
      stdout = presence && `${presence}|runner-id|${task}`;
    } else if (args[0] === 'inspect') {
      if (args.at(-2) === '{{.Id}}') return reply('runner-id');
      if (args.at(-2)?.includes(RUNNER_SUBPATH_LABEL)) {
        probe = 'workspace';
        stdout = label;
      } else if (args.at(-2)?.includes('haive.checkout.identity')) {
        probe = 'identity';
        stdout = h.stale ? '1:3' : '';
      } else if (args.at(-2)?.includes(RUNNER_MOUNTS_LABEL)) stdout = RUNNER_MOUNTS_VERSION;
      else stdout = '<no value>,<no value>';
    } else if (args[0] === 'exec') {
      const command = args.at(-1) ?? '';
      if (presence === '' || presence === 'exited' || (command === 'info' && dockerd === 'down'))
        throw Object.assign(new Error('exec unavailable'), { code: 1 });
      if (command === 'info' || command.includes('docker info')) {
        probe = 'dockerd';
        stdout = dockerd;
      } else if (command.includes('ddev describe -j')) {
        probe = 'describe';
        stdout = project(status);
      } else if (command.endsWith('ddev start')) probe = 'warm start';
    } else if (args[0] === 'run') throw coldReached;
    else if (args[0] === 'rm') presence = '';
    if (probe && probe === failAt) {
      if (failure instanceof Error) throw failure;
      return reply(String(failure));
    }
    return reply(stdout);
  });
});

it('reports a failed inspection of the exited runner before resume admission', async () => {
  presence = 'exited';
  h.continuing = true;
  h.owed = 'saved';
  const docker = h.exec.getMockImplementation()!;
  const cause = Object.assign(new Error('docker inspect failed'), { code: 1, stderr: 'failed' });
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'inspect' && args.at(-2)?.includes('.State.Status')) throw cause;
    return docker(bin, args);
  });
  const result = ensureDdevStarted(task, subpath);
  await expect(result).rejects.toBeInstanceOf(DdevRunnerStartError);
  await expect(result).rejects.toMatchObject({ cause, message: cause.message });
  await expect(result).rejects.toSatisfy((error: Error) => LOG_DETAILS_ONLY in error);
  expect(serializeError(cause)).toEqual({ type: 'Error', code: 1 });
  expect(bootFailureDetails(await result.catch((err: unknown) => err))).toEqual({
    reason: 'ddev_inspection_failed',
    container: handle.container,
    exitCode: 1,
  });
  expect(h.acquire).not.toHaveBeenCalled();
  expect(mutations()).toEqual([]);
});

describe('DDEV recovery keeps runners when a probe gave no answer', () => {
  const failures = [
    ['timeout', { killed: true, signal: 'SIGTERM' }],
    ['signal', { code: null, signal: 'SIGKILL' }],
    ['spawn error', { code: 'ENOENT' }],
    ['daemon/exec non-zero', { code: 1 }],
  ] as const;

  describe.each<Probe>(['identity', 'presence', 'workspace', 'dockerd'])('%s', (probe) => {
    it.each(failures)('holds on %s and permits a later ensure', async (_kind, fields) => {
      failAt = probe;
      failure = Object.assign(new Error('arbitrary failure wording'), fields);
      if (probe === 'dockerd') status = 'stopped';

      // Concurrent callers share the failure, then release the boot entry for Retry.
      const results = await Promise.allSettled([
        ensureDdevStarted(task, subpath),
        ensureDdevStarted(task, subpath),
      ]);
      expect(mutations()).toEqual([]);
      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(RunnerProbeError);
          expect(result.reason.retryable).toBe(true);
        }
      }
      expect(h.acquire).not.toHaveBeenCalled();
      expect(taskRunnerBusy(task)).toBe(false);

      failAt = undefined;
      status = 'running';
      await expect(ensureDdevStarted(task, subpath)).resolves.toEqual(handle);
      expect(mutations()).toEqual([]);
      expect(taskRunnerBusy(task)).toBe(false);
    });
  });

  it.each<Probe>(['presence', 'dockerd'])(
    'holds on an invalid successful %s reply',
    async (probe) => {
      failAt = probe;
      failure = 'invalid reply';
      status = 'stopped';
      await expect(ensureDdevStarted(task, subpath)).rejects.toBeInstanceOf(RunnerProbeError);
      expect(mutations()).toEqual([]);
    },
  );

  it.each(failures)(
    'keeps the runner and reports the DDEV output when a warm start fails on %s',
    async (_kind, fields) => {
      status = 'stopped';
      failAt = 'warm start';
      failure = Object.assign(new Error('arbitrary failure wording'), {
        ...fields,
        stdout: 'Failed to start fixture: web container exited\n',
      });
      const err = await ensureDdevStarted(task, subpath).then(
        () => undefined,
        (e: unknown) => e,
      );
      // Not a probe error: the fix loop classifies the step's message, which must carry
      // what DDEV said (cold boot's message has the same shape).
      expect(err).not.toBeInstanceOf(RunnerProbeError);
      expect((err as Error).message).toMatch(/^ddev start failed \(runner .* kept;/);
      expect((err as Error).message).toContain('web container exited');
      expect((err as Error).message).toContain('Rebuild DDEV in the task action menu');
      // The access panels show one line: the cause DDEV printed last, not the message's first.
      expect((err as { bootSummary?: string }).bootSummary).toMatch(
        /web container exited.*Rebuild DDEV starts over/,
      );
      expect(mutations()).toEqual([]);
      expect(taskRunnerBusy(task)).toBe(false);
    },
  );

  it.each([
    ['Bind for 127.0.0.1:32768 failed: port is already allocated', DdevRunnerStartError],
    ['Bind for 127.0.0.1:65535 failed: port is already allocated', DdevRunnerStartError],
    ['Bind for 127.0.0.1:32767 failed: port is already allocated', Error],
    ['Bind for 127.0.0.1:8080 failed: port is already allocated', Error],
    ['Bind for 0.0.0.0:32768 failed: port is already allocated', Error],
    ['Invalid project configuration in .ddev/config.yaml', Error],
    ['Project hook failed: address already in use', Error],
  ] as const)(
    'classifies a later warm start on a running runner (%s)',
    async (stderr, expected) => {
      status = 'stopped';
      failAt = 'warm start';
      failure = Object.assign(new Error('ddev start failed'), { code: 1, stderr });
      const error = await ensureDdevStarted(task, subpath).catch((err: Error) => err);
      expect(error.constructor).toBe(expected);
      // The message carries DDEV output for the person; logs keep only its type and code.
      expect(LOG_DETAILS_ONLY in error).toBe(true);
      expect(error).toMatchObject({
        message: expect.stringContaining(stderr),
        bootSummary: `${stderr}. Runner & DB kept. Rebuild DDEV starts over.`,
      });
      expect(mutations()).toEqual([]);
    },
  );

  it('says a warm start that lost the lock to an earlier DDEV operation is worth retrying', async () => {
    status = 'stopped';
    failAt = 'warm start';
    failure = Object.assign(new Error('arbitrary failure wording'), { code: 75, stdout: '' });

    await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({ retryable: true });
    expect(mutations()).toEqual([]);
  });

  it.each([
    ['fails', () => Object.assign(new Error('describe failed'), { code: 1 })],
    ['answers no status', () => 'not json'],
  ])('warm-starts in place when describe %s and dockerd is up', async (_kind, make) => {
    failAt = 'describe';
    failure = make();
    await expect(ensureDdevStarted(task, subpath)).resolves.toEqual(handle);
    expect(h.exec.mock.calls.some(([, args]) => args.at(-1)?.endsWith('ddev start'))).toBe(true);
    expect(mutations()).toEqual([]);
  });

  it('cold-boots when describe fails and a working exec finds no dockerd', async () => {
    failAt = 'describe';
    failure = Object.assign(new Error('describe failed'), { code: 1 });
    dockerd = 'down';
    await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', coldReached);
    expect(mutations().map(([, args]) => args[0])).toContain('rm');
  });

  it('reuses a serving project without asking dockerd', async () => {
    failAt = 'dockerd';
    failure = Object.assign(new Error('docker info timed out'), { killed: true });
    await expect(ensureDdevStarted(task, subpath)).resolves.toEqual(handle);
    expect(mutations()).toEqual([]);
  });

  it('keeps the runner when both describe and the dockerd exec fail', async () => {
    h.exec.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'ps') return reply(`running|runner-id|${task}`);
      if (args[0] === 'inspect')
        return reply(args.at(-2)?.includes('haive.checkout.identity') ? '' : subpath);
      if (args[0] === 'exec') throw Object.assign(new Error('exec failed'), { code: 1 });
      if (args[0] === 'run') throw coldReached;
      return reply();
    });
    await expect(ensureDdevStarted(task, subpath)).rejects.toBeInstanceOf(RunnerProbeError);
    expect(mutations()).toEqual([]);
  });

  it.each(['absent', 'dockerd down', 'stopped runner', 'different workspace'])(
    'still cold-boots a definite %s and releases admission on failure',
    async (state) => {
      if (state === 'absent') {
        presence = '';
        // An absent runner is decided by the listing; no exec probe is reached.
        failAt = 'dockerd';
        failure = Object.assign(new Error('no runner'), { code: 1 });
        status = 'stopped';
      }
      if (state === 'dockerd down') {
        dockerd = 'down';
        status = 'stopped';
      }
      if (state === 'stopped runner') presence = 'exited';
      if (state === 'different workspace') label = 'user/another-repo';

      await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', coldReached);
      expect(mutations().some(([, args]) => args[0] === 'rm')).toBe(state !== 'absent');
      expect(mutations().map(([, args]) => args[0])).toContain('run');
      expect(h.release).toHaveBeenCalledTimes(1);
      if (state !== 'absent') expect(h.down).toHaveBeenCalledExactlyOnceWith(handle.container);
      expect(taskRunnerBusy(task)).toBe(false);

      presence = 'running';
      label = subpath;
      dockerd = 'up';
      status = 'running';
      failAt = undefined;
      await expect(ensureDdevStarted(task, subpath)).resolves.toEqual(handle);
    },
  );

  it('reuses a serving project and warm-starts a stopped project in place', async () => {
    await expect(ensureDdevStarted(task, subpath)).resolves.toEqual(handle);
    status = 'stopped';
    await expect(ensureDdevStarted(task, subpath)).resolves.toEqual(handle);
    expect(h.exec.mock.calls.some(([, args]) => args.at(-1)?.endsWith('ddev start'))).toBe(true);
    expect(mutations()).toEqual([]);
  });
});

it.each(['stop', 'rm'])(
  'clears the browser surcharge if the runner disappears during checkout %s',
  async (verb) => {
    h.stale = true;
    const docker = h.exec.getMockImplementation()!;
    const failure = new Error('docker operation failed');
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === verb) {
        presence = '';
        throw failure;
      }
      return docker(bin, args);
    });
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevRunnerStartError);
    expect((error as Error).cause).toBe(failure);
    expect(h.down).toHaveBeenCalledExactlyOnceWith(handle.container);
  },
);

it('drops anonymous volumes when repairing an idle DDEV runner mount', async () => {
  h.stale = true;
  await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', coldReached);
  expect(h.exec.mock.calls.map(([, args]) => args)).toContainEqual(['rm', '-v', 'runner-id']);
  expect(h.down).toHaveBeenCalledExactlyOnceWith(handle.container);
});

it.each(['workspace', 'dockerd'])('recovers %s during a running task step', async (failure) => {
  h.held = true;
  if (failure === 'workspace') label = 'user/previous-workspace';
  else {
    status = 'stopped';
    dockerd = 'down';
  }
  await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', coldReached);
});

describe('cold DDEV runner acquisition', () => {
  beforeEach(() => {
    presence = '';
  });

  it.each(['task', 'state', 'snapshot', 'upload'] as const)(
    'attributes the cold boot dump %s read to Haive',
    async (read) => {
      if (read === 'upload') h.task.mockResolvedValueOnce({ dbUploadId: 'upload' });
      if (read === 'snapshot') h.state.mockResolvedValueOnce({ sourceSnapshotId: 'saved' });
      const cause = Object.assign(new Error('query with private values'), {
        params: ['private'],
        code: '08006',
      });
      h[read].mockRejectedValueOnce(cause);
      const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(DdevRunnerStartError);
      expect((error as Error).cause).toBe(cause);
      expect((error as Error).message).toBe('Database operation failed');
      expect(bootFailureReason(error)).toBe('Database operation failed');
      expect(serializeError(error)).toEqual({ type: 'DdevRunnerStartError', code: '08006' });
      if (read === 'task' || read === 'upload') expect(h.state).not.toHaveBeenCalled();
      expect(mutations()).toEqual([]);
    },
  );

  it.each([undefined, { status: 'deleting' }])(
    'attributes an unavailable cold boot snapshot to Haive (case %#)',
    async (snapshot) => {
      h.state.mockResolvedValueOnce({ sourceSnapshotId: 'saved' });
      h.snapshot.mockResolvedValueOnce(snapshot);
      const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(DdevRunnerStartError);
      expect(bootFailureReason(error)).toBe('The selected database snapshot is unavailable');
      expect(mutations()).toEqual([]);
    },
  );

  it.each(['browser', 'task choice', 'database', 'registry', 'caps', 'weight', 'recheck'])(
    'attributes the DDEV runner setting to Haive (%s)',
    async (read) => {
      const cause = new Error('Cannot read ' + read);
      const browser = vi.mocked(configService.getFresh);
      if (read === 'browser' || read === 'recheck') {
        if (read === 'recheck') presence = 'running';
        browser.mockRejectedValueOnce(cause);
      } else if (read === 'task choice') {
        browser.mockResolvedValueOnce('true');
        h.task.mockResolvedValueOnce(null).mockRejectedValueOnce(cause);
      } else if (read === 'caps') h.caps.mockRejectedValueOnce(cause);
      else if (read === 'weight') {
        h.caps.mockResolvedValueOnce({});
        h.weight.mockRejectedValueOnce(cause);
      } else {
        const key =
          read === 'database'
            ? CONFIG_KEYS.DB_DIRECT_ACCESS
            : CONFIG_KEYS.DDEV_REGISTRY_CACHE_ENABLED;
        vi.mocked(configService.getBoolean).mockImplementation(async (name) => {
          if (name === key) throw cause;
          return false;
        });
      }
      const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(DdevRunnerStartError);
      expect((error as Error).cause).toBe(cause);
      expect(bootFailureReason(error)).toBe(cause.message);
      expect(mutations()).toEqual([]);
    },
  );

  it('keeps a configuration outage eligible for runtime deferral', async () => {
    const outage = new ConfigUnavailableError('get');
    vi.mocked(configService.getBoolean).mockRejectedValueOnce(outage);
    await expect(ensureDdevStarted(task, subpath)).rejects.toBe(outage);
  });

  it.each(['image build', 'daemon', 'pull after name conflict', 'port with access off'])(
    'reports a failure of the outer runner (%s) with its cause',
    async (stage) => {
      const stderr =
        stage === 'port with access off'
          ? 'Bind for 127.0.0.1:56102 failed: port is already allocated'
          : 'Docker progress\nDocker failed during ' + stage;
      const cause = Object.assign(new Error('Command failed: docker ' + stage + '\n' + stderr), {
        code: 125,
        cmd: 'docker ' + stage,
        stderr,
      });
      const docker = h.exec.getMockImplementation()!;
      let runs = 0;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (stage === 'image build') {
          if (args[0] === 'image') throw new Error('image missing');
          if (args[0] === 'build') throw cause;
        }
        if (args[0] === 'run') {
          runs++;
          if (stage === 'pull after name conflict' && runs === 1)
            throw new Error('Container name already in use');
          throw cause;
        }
        return docker(bin, args);
      });
      const error = await ensureDdevStarted(task, subpath).catch((err: Error) => err);
      expect(error).toBeInstanceOf(DdevRunnerStartError);
      expect((error as Error).cause).toBe(cause);
      expect.soft((error as Error).message).toBe(cause.message);
      expect(bootFailureReason(error)).toBe(stderr.split('\n')[0]);
      expect(serializeError(error)).toEqual({ type: 'DdevRunnerStartError', code: 125 });
      expect(serializeError(cause)).toEqual({ type: 'Error', code: 125 });
      expect(runs).toBe(stage === 'image build' ? 0 : stage === 'pull after name conflict' ? 2 : 1);
      expect(h.release).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'configures the mirror only when attached (attached=%s)',
    async (attached) => {
      vi.stubEnv('SANDBOX_NETWORK', 'sandbox-test');
      vi.mocked(configService.getBoolean).mockImplementation(
        async (key) => key === CONFIG_KEYS.DDEV_REGISTRY_CACHE_ENABLED,
      );
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args[0] === 'ps' && args.some((a) => a.includes('ddev-registry')))
          return reply('running');
        if (args[0] === 'inspect' && args.at(-1)?.includes('ddev-registry'))
          return reply(JSON.stringify(attached ? { 'sandbox-test': {} } : {}));
        if (
          args[0] === 'network' &&
          args[1] === 'connect' &&
          args.at(-1)?.includes('ddev-registry')
        )
          throw new Error('registry network unavailable');
        if (args[0] === 'run') {
          expect(args.some((a) => a.startsWith('DDEV_REGISTRY_DAEMON_JSON='))).toBe(attached);
          throw coldReached;
        }
        return docker(bin, args);
      });
      try {
        await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
          cause: coldReached,
        });
        expect(h.exec.mock.calls.some(([, args]) => args[0] === 'run')).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('warns and completes boot without removing the runner when network connect fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === 'run') {
        presence = 'running';
        return reply('runner-id');
      }
      if (args[0] === 'ps' && !args.includes('name=^/' + handle.container + '$')) return reply();
      if (args[0] === 'exec' && args.at(-1)?.endsWith('ddev utility configyaml --full-yaml'))
        return reply('# Complete processed project configuration:\nomit_containers: [db]\n');
      if (args[0] === 'network' && args[1] === 'connect')
        throw Object.assign(new Error('private Docker output'), { code: 1 });
      return docker(bin, args);
    });
    vi.stubEnv('SANDBOX_NETWORK', 'sandbox');
    try {
      await expect(ensureDdevStarted(task, subpath)).resolves.toMatchObject(handle);
      expect(warn).toHaveBeenCalledWith(
        {
          cause: { name: 'Error', code: 1 },
          kind: 'ddev',
          id: 'runner-id',
          sandboxNetwork: 'sandbox',
        },
        'runner network connect failed',
      );
      expect(mutations().map(([, args]) => args[0])).toEqual(['run']);
      expect(h.release).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps a repository boundary refusal as a project failure', async () => {
    const cause = new Error('.haive in user/repo is a file or a link');
    vi.mocked(buildRunnerRepoMounts).mockRejectedValueOnce(cause);
    await expect(ensureDdevStarted(task, subpath)).rejects.toBe(cause);
    expect(mutations()).toEqual([]);
  });

  it.each([false, true])('keeps a project mount failure plain (retry = %s)', async (retry) => {
    const cause = Object.assign(new Error('docker run failed'), {
      stderr: 'error mounting volume to rootfs at /repos/user/repo/.git: not a directory',
    });
    const docker = h.exec.getMockImplementation()!;
    let runs = 0;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === 'run') {
        runs++;
        if (retry && runs === 1) throw new Error('Container name already in use');
        throw cause;
      }
      return docker(bin, args);
    });
    await expect(ensureDdevStarted(task, subpath)).rejects.toBe(cause);
    expect(runs).toBe(retry ? 2 : 1);
  });
});

describe('boot panels', () => {
  const cause = 'line 5: mapping key "php_version" already defined at line 3';
  const config = '.ddev/config.yaml';

  async function failedStart(
    output: string,
    cold = false,
    expected = output,
    type: typeof DdevRunnerStartError = Error,
  ) {
    status = 'stopped';
    if (cold) presence = '';
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      // A started runner is listed by name, as the cold boot re-checks it (T998).
      if (args[0] === 'run') {
        presence = 'running';
        return reply('container-id');
      }
      const command = args.at(-1) ?? '';
      if (args[0] === 'exec' && command.endsWith('ddev start'))
        throw Object.assign(new Error('failed'), { code: 1, stderr: output });
      if (cold && args[0] === 'exec') return reply(command.includes('docker info') ? 'up' : '');
      return docker(bin, args);
    });
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect((error as Error).constructor).toBe(type);
    expect((error as Error).message).toContain(expected);
    if (expected !== output) expect((error as Error).message).not.toContain(output);
    return bootFailureReason(error);
  }

  it.each([
    [32768, DdevRunnerStartError],
    [8080, Error],
  ] as const)('classifies a loopback port clash on cold boot (%i)', async (port, type) => {
    const clash = `Bind for 127.0.0.1:${port} failed: port is already allocated`;
    expect(await failedStart(clash, true, clash, type)).toBe(clash);
  });

  it.each([false, true])(
    'keeps the duplicate key and file through VNC (cold = %s)',
    async (cold) => {
      const output =
        `Failed to start project(s): ${handle.projectDir}/${config} exists but cannot be read. ` +
        `It may be invalid due to a syntax error: yaml: unmarshal errors:${cold ? '\n  ' : ' '}${cause}`;
      const reason = await failedStart(output, cold);
      expect(reason).toContain(config);
      expect(reason).toContain(cause);
      expect(reason).not.toContain(handle.projectDir);
      expect(reason.length).toBeLessThanOrEqual(200);
      if (cold) expect(reason).not.toContain('kept');
      else expect(reason).toBe(`${config}: ${cause}. Runner & DB kept. Rebuild DDEV starts over.`);
      expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
    },
  );

  it('keeps a failed project import hook as a cold start diagnosis', async () => {
    const output = 'post-start hook failed: ddev import-db failed: invalid SQL';
    expect(await failedStart(output, true)).toBe(output);
  });

  it.each([12, 123])(
    'keeps the full warm-start hint in the VNC frame for line %i',
    async (line) => {
      const detail = cause.replace('line 5', `line ${line}`);
      const reason = await failedStart(
        `Failed to start project(s): ${handle.projectDir}/${config} exists but cannot be read. ` +
          `It may be invalid due to a syntax error: yaml: unmarshal errors: ${detail}`,
      );
      expect(reason).toContain(
        `${config}: line ${line}: mapping key "php_version" already defined`,
      );
      expect(reason).toMatch(/Runner & DB kept\. Rebuild DDEV starts over\.$/);
      expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
    },
  );

  it('reserves the whole hint when a multibyte cause overflows the VNC frame', async () => {
    const reason = await failedStart(`failed: ${'🧪'.repeat(30)}`);
    expect(reason).toMatch(/^failed: 🧪+… Runner & DB kept\. Rebuild DDEV starts over\.$/u);
    expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
  });

  it('does not recover a filename from another checkout or expose a credential', async () => {
    const other = await failedStart(
      `Failed to start project(s): /repos/user/other/${config} exists but cannot be read: yaml: ${cause}`,
    );
    expect(other).toContain(`[path]: ${cause}`);
    const password = randomBytes(16).toString('hex');
    const reason = await failedStart(
      `connect postgres://admin:${password}@db.local/app`,
      false,
      'content withheld by secret policy.',
    );
    expect(reason).toContain('content withheld by secret policy.');
    expect(reason).not.toContain(password);
  });

  it('reserves the warm rebuild advice and only shows paths under the runner project', async () => {
    const reason = await failedStart(
      `open ${handle.projectDir}/src/main.php:5 from /other/private: ${'detail '.repeat(30)}`,
    );
    expect(reason).toContain('src/main.php:5 from [path]');
    expect(reason).toContain('Rebuild DDEV starts over');
    expect(reason.length).toBeLessThanOrEqual(200);
  });
});

// A boot that fails after the runner exists can leave its database up and empty.
it('records the snapshot a new database is owed before it starts DDEV', async () => {
  presence = '';
  h.snapshots = [{ name: `haive-import-${task}-postgres_17.zst` }];
  const real = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'run') {
      presence = 'running';
      return reply('container-id');
    }
    const command = args.at(-1) ?? '';
    if (args[0] === 'exec' && command.endsWith('ddev start'))
      throw Object.assign(new Error('failed'), { code: 1, stdout: '', stderr: 'boot failed' });
    if (args[0] === 'exec') return reply(command.includes('docker info') ? 'up' : '');
    return real(bin, args);
  });

  await expect(ensureDdevStarted(task, subpath)).rejects.toThrow('ddev start failed');

  expect(h.owe).toHaveBeenCalledWith(expect.anything(), task, `haive-import-${task}`, undefined, {
    eventId: null,
  });
});

it('removes its new runner on a nested dockerd timeout with an earlier restore owed', async () => {
  presence = '';
  // The guard applies only to a task that can continue. An ended task would pass it anyway.
  h.continuing = true;
  h.owed = 'saved';
  dockerd = 'down';
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'run') {
      presence = 'running';
      return reply('new-id');
    }
    return docker(bin, args);
  });
  vi.useFakeTimers();
  try {
    // Gate 2 keeps this machine failure out of the implementer's diagnosis by its class.
    const result = expect(ensureDdevStarted(task, subpath)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DdevRunnerStartError && err.message.includes('nested dockerd did not start'),
    );
    await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
    expect(mutations().map(([, args]) => args)).toContainEqual(['rm', '-f', '-v', 'new-id']);
    expect(h.down).toHaveBeenCalledWith(handle.container);
    expect(h.down.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      h.exec.mock.invocationCallOrder.at(-1)!,
    );
    expect(h.owed).toBe('saved');
  } finally {
    vi.useRealTimers();
  }
});
