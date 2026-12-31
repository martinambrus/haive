import { schema } from '@haive/database';
import { StepSupersededError } from '@haive/shared/step';
import { ensureRuntimeForTask } from '../queues/runtime-ensure-queue.js';
import { getDb } from '../db.js';
import * as restores from '../repo/database-restore.js';
import { createFakeDb } from '@haive/database/testing';
import { LOG_DETAILS_ONLY, serializeError } from '@haive/shared/logger';
import {
  ACCESS_FAILURE_REASON_MAX,
  bootFailureReason,
  bootFailureDetails,
} from './boot-failure.js';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => {
  const shared = await original<typeof import('@haive/shared')>();
  return { ...shared, logger: { child: () => ({ warn, info }) } };
});

const h = vi.hoisted(() => ({
  key: undefined as string | undefined,
  exec: vi.fn(),
  locked: vi.fn(),
  remove: vi.fn(),
  stat: vi.fn(),
  list: vi.fn(),
  aptPin: false,
  snapshot: '',
  spawn: vi.fn(),
  acquire: vi.fn(),
  down: vi.fn(),
  task: null as { status: string } | null,
  direct: true,
  /** The router ports the runner's labels record. */
  ports: '<no value>,<no value>',
  presence: 'running',
  project: 'running',
  dockerd: 'up',
  /** Whether the runner still mounts the checkout it was created on. */
  checkout: true,
  /** The snapshot the database is still owed; undefined when none is. */
  owed: undefined as string | null | undefined,
  started: false,
  probeOnly: false,
  detachedVolume: undefined as string | undefined,
  settle: vi.fn(),
  /** The mounts version the runner was created with; undefined for the current one. */
  mounts: undefined as string | undefined,
}));
vi.mock('../repo/database-restore.js', async (original) => ({
  RestoreChanged: (await original<typeof import('../repo/database-restore.js')>()).RestoreChanged,
  durabilityKey: async (_db: unknown, id: string) => h.key ?? id,
  startDatabaseRestore: async (
    _db: unknown,
    _task: string,
    snapshot: string,
    probeOnly: boolean,
    _tables: unknown,
    cursor: { eventId: string | null },
  ) => {
    cursor.eventId = 'receipt';
    h.owed = snapshot;
    h.probeOnly = probeOnly;
    h.started = true;
  },
  recordDatabaseProbeMiss: async (_db: unknown, taskId: string, snapshot: string) => {
    expect(taskId).toBe(task);
    expect(snapshot).toBe(h.owed);
    h.owed = undefined;
    h.started = false;
    h.probeOnly = false;
  },
  recordDetachedVolume: async (_db: unknown, _task: string, _eventId: string, volume: string) => {
    h.detachedVolume = volume;
  },
  pendingDatabaseRestore: async () =>
    h.owed === undefined
      ? undefined
      : {
          eventId: 'receipt',
          detachedVolume: h.detachedVolume,
          snapshot: h.owed,
          started: h.started,
          probeOnly: h.probeOnly,
        },
  owedDatabaseRestore: async () => (h.probeOnly ? null : h.owed),
  oweDatabaseRestore: async (_db: unknown, _task: string, snapshot: string | null) => {
    h.owed = snapshot;
    h.started = false;
    h.probeOnly = false;
  },
  recordDatabaseRestoreFailure: async (_db: unknown, _task: string, snapshot: string) => {
    h.owed = snapshot;
    h.started = false;
  },
  settleDatabaseRestore: h.settle,
}));
vi.mock('./checkout-identity.js', async (original) => {
  const actual = await original<typeof import('./checkout-identity.js')>();
  return {
    ...actual,
    checkoutIdentity: vi.fn(async () => '1:2'),
    runnerCheckoutMatches: vi.fn(async () => h.checkout),
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { withRestoreInput } = await import('../../test/support/ddev-restore-exec.js');
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), {
      [promisify.custom]: withRestoreInput(h.exec, () => h.locked()),
    }),
    spawn: h.spawn,
  };
});
vi.mock('./runner-mounts.js', async (original) => ({
  ...(await original<typeof import('./runner-mounts.js')>()),
  buildRunnerRepoMounts: async () => [],
  sweepRunnerMaskFiles: async () => {},
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/fs-safe')>()),
  removeNoFollow: h.remove,
  lstatNoFollow: h.stat,
  readTextNoFollow: async () =>
    h.aptPin ? 'RUN apt-get install foo=1.2\n' : 'ddev_version_constraint: v1.24.0\n',
  writeFileNoFollow: vi.fn(),
  readdirNoFollow: h.list,
}));
vi.mock('../repo/worktree-permissions.js', () => ({
  ensureSandboxWritableTree: vi.fn(async () => {}),
}));
vi.mock('../db.js', () => ({
  getDb: () => ({
    select: steps.db.select,
    query: {
      tasks: {
        findFirst: async () => ({
          userId: 'user',
          repositoryId: 'repo',
          status: 'running',
          ...h.task,
        }),
      },
      repositories: {
        findFirst: async () => ({ status: 'ready', storagePath: '/repos/' + subpath }),
      },
      taskSteps: { findFirst: async () => undefined },
      taskDatabaseStates: { findFirst: async () => null },
    },
  }),
}));
vi.mock('./runtime-admission.js', async (original) => ({
  ...(await original<typeof import('./runtime-admission.js')>()),
  acquireRuntimeSlot: h.acquire,
  markBrowserDesktopDown: h.down,
}));
vi.mock('./runtime-caps.js', () => ({
  resolveRunnerCaps: async () => null,
  buildResourceLimitArgs: vi.fn(),
}));
// By default the task asks for direct access the running runner does not have, so it is replaced.
vi.mock('./_browser-access.js', () => ({ resolveTaskDirectAccess: async () => h.direct }));
vi.mock('./docker-runner.js', () => ({ buildMountArgs: () => [] }));

import {
  configService,
  ddevRunnerName,
  INSTALL_LABEL,
  installId,
  RUNNER_SUBPATH_LABEL,
  taskHostPort,
  SHARED_VOLUME,
  volumeName,
} from '@haive/shared';
import { checkoutIdentity, runnerCheckoutMatches } from './checkout-identity.js';
import { RunnerProbeError } from './runner-probe.js';
import { DdevBootAbortedError, DdevBoots } from './ddev-boot-cancellation.js';
import {
  ensureAppServing,
  ensureDdevWithProgress,
  withDdevProgress,
} from '../step-engine/steps/workflow/_app-runtime.js';
import {
  DdevRestoreRefused,
  DdevRunnerStartError,
  DdevSnapshotRestoreError,
  ddevExec,
  ddevAccessUrls,
  ddevHoldsUnrestoredWork,
  keepDdevDatabase,
  ddevSafeRename,
  ddevSnapshot,
  restoreLatestSnapshot,
  ddevEffectiveDatabase,
  ddevMigrationSnapshotPresent,
  ddevRegisteredProjectName,
  DDEV_REGISTRY_READ_SCRIPT,
  withDdevBackupOverride,
  ensureDdevStarted,
  retireDdevRunner,
  restoreExistingDdevDatabase,
  restoreEmptyDdevDatabase,
  restoreRefusalText,
} from './ddev-runner.js';
import { RUNNER_MOUNTS_LABEL, RUNNER_MOUNTS_VERSION } from './runner-mounts.js';

import {
  withRunnerReplacement,
  whileTaskRunnersBusy,
  RunnerWaitError,
  beginRunnerReplacement,
} from './runner-activity.js';

const task = '00000000-0000-4000-8000-000000000001';
const stepDb = () => createFakeDb({ taskSteps: schema.taskSteps });
let steps: ReturnType<typeof stepDb>;
const subpath = 'user/repo';
const reached = new Error('replacement creation reached');

beforeEach(() => {
  steps = stepDb();
  h.key = undefined;
  h.detachedVolume = undefined;
  h.task = null;
  h.direct = true;
  h.ports = '<no value>,<no value>';
  h.project = 'running';
  h.dockerd = 'up';
  h.checkout = true;
  h.owed = undefined;
  h.started = false;
  h.probeOnly = false;
  h.mounts = undefined;
  h.settle.mockImplementation(async () => {
    h.owed = undefined;
    h.probeOnly = false;
    h.started = false;
  });
  h.settle.mockClear();
  h.down.mockClear();
  h.aptPin = false;
  h.snapshot = `haive-import-${task}-mysql.gz`;
  h.list
    .mockReset()
    .mockImplementation(async () => [{ name: h.aptPin ? 'Dockerfile' : h.snapshot }]);
  h.remove.mockReset().mockResolvedValue(false);
  h.stat.mockReset().mockResolvedValue(null);
  h.exec.mockClear();
  h.locked.mockReset();
  h.spawn.mockClear();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  h.presence = 'running';
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    let stdout = '';
    if (args[0] === 'ps') stdout = h.presence && `${h.presence}|runner-id|${task}`;
    else if (args[0] === 'inspect') {
      if (args.at(-2)?.includes('.State.Status'))
        stdout = [
          h.presence,
          h.presence === 'created' ? '0001-01-01T00:00:00Z' : '2026-01-01T00:00:00Z',
          subpath,
        ].join('|');
      else if (args.at(-2)?.includes(RUNNER_SUBPATH_LABEL)) stdout = subpath;
      else if (args.at(-2)?.includes(RUNNER_MOUNTS_LABEL))
        stdout = h.mounts ?? RUNNER_MOUNTS_VERSION;
      else if (args.at(-2) === '{{.Id}}') stdout = 'runner-id';
      else stdout = h.ports;
    } else if (args[0] === 'exec') {
      const command = args.at(-1) ?? '';
      if (command === 'info' || command.includes('docker info')) stdout = h.dockerd;
      else if (command.includes('ddev describe -j'))
        stdout = JSON.stringify({
          raw: { name: 'before', status: h.project, primary_url: 'https://fixture.ddev.site' },
        });
    } else if (args[0] === 'rm') h.presence = '';
    else if (args[0] === 'run') throw reached;
    return { stdout, stderr: '' };
  });
  h.spawn.mockImplementation(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('Creating database snapshot...\n'));
      vi.advanceTimersByTime(2500);
      child.stdout.emit(
        'data',
        Buffer.from(
          `HAIVE_ACCESS_SNAPSHOT={"next":"haive-access-${h.key ?? task}-0","previous":null}\n`,
        ),
      );
      child.emit('close', 0);
    });
    return child;
  });
  h.acquire.mockImplementation(async (...args: unknown[]) => {
    (args[2] as (busy: number, budget: number) => void)(1, 2);
    vi.advanceTimersByTime(2500);
    return () => {};
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('keeps the saving and recreating phases in the status while DDEV output arrives', async () => {
  const statuses: string[] = [];
  await expect(
    withDdevProgress(
      { emitProgress: async (m) => void statuses.push(m) },
      'Booting',
      (onLine, onPhase) => ensureDdevStarted(task, subpath, { onProgress: onLine, onPhase }),
    ),
  ).rejects.toHaveProperty('cause', reached);
  expect(statuses).toContainEqual(
    expect.stringMatching(/^Saving the database.* \d+s — Creating database snapshot/),
  );
  expect(statuses).toContainEqual(
    expect.stringMatching(/^Recreating DDEV.* \d+s — waiting for a free runtime slot/),
  );
  // The replacement takes the name with no desktop, so the old one's RAM surcharge goes with it.
  expect(h.down).toHaveBeenCalledExactlyOnceWith(ddevRunnerName(task));
});

it('explains a Docker listing outage without reporting a full pool', async () => {
  h.acquire.mockImplementationOnce(async (_task, _kind, onWait) => {
    onWait(0, 0, 'docker_unavailable');
    throw reached;
  });
  const onProgress = vi.fn();
  await expect(ensureDdevStarted(task, subpath, { onProgress })).rejects.toBe(reached);
  expect(onProgress).toHaveBeenCalledWith(expect.stringMatching(/waiting for Docker to list/));
});

it('rotates access slots under the latest committed Keep identity', async () => {
  h.key = task + '-live-1cd6f159-cf02-4881-8c56-b5baf39e7a1a';
  await ensureDdevStarted(task, subpath, { removalGuard: async () => false });
  const cmd = h.spawn.mock.calls[0]![1].at(-1);
  const source = Buffer.from(cmd.match(/Buffer.from\('([^']+)'/)[1], 'base64').toString();
  expect(source).toContain(JSON.stringify(h.key));
});

it('saves the database but keeps the runner a removal guard refuses', async () => {
  const removalGuard = vi.fn(async () => false);

  await expect(ensureDdevStarted(task, subpath, { removalGuard })).resolves.toMatchObject({
    projectDir: `/repos/${subpath}`,
  });

  expect(h.spawn).toHaveBeenCalledTimes(1);
  expect(removalGuard).toHaveBeenCalledTimes(1);
  expect(h.exec.mock.calls.map(([, args]) => (args as string[])[0])).not.toContain('rm');
  expect(h.down).not.toHaveBeenCalled();
});

// Cleanup prunes an ended task's snapshots, so none may be written for it, and the runner that
// holds its database is left in place.
it.each(['completed', 'cancelled'])(
  'writes no snapshot and keeps the runner for a %s task',
  async (status) => {
    h.task = { status };
    await expect(ensureDdevStarted(task, subpath)).resolves.toMatchObject({
      projectDir: `/repos/${subpath}`,
    });
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.exec.mock.calls.map(([, args]) => (args as string[])[0])).not.toContain('rm');
    expect(h.down).not.toHaveBeenCalled();
  },
);

it('still saves the database of a failed task before replacing its runner', async () => {
  h.task = { status: 'failed' };
  await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);
  expect(h.spawn).toHaveBeenCalledTimes(1);
});

// The ready step's stored form cannot follow a replacement, so its links come from the live runner:
// after each one they carry the ports the new runner published, and none once access is off.
it('serves each replacement runner on the ports it published, and none with access off', async () => {
  // A docker fake that keeps the labels `docker run` stamped, which is where the ports are read back.
  let labels = new Map([
    [RUNNER_SUBPATH_LABEL, subpath],
    [RUNNER_MOUNTS_LABEL, RUNNER_MOUNTS_VERSION],
  ]);
  let present = 'running';
  let published: string[] = [];
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    let stdout = '';
    if (args[0] === 'ps') stdout = present && `${present}|runner-id|${task}`;
    else if (args[0] === 'inspect') {
      const format = args.at(-2) ?? '';
      stdout =
        format === '{{.Id}}'
          ? 'runner-id'
          : [...format.matchAll(/Labels "([^"]+)"/g)]
              .map(([, name]) => labels.get(name!) ?? '<no value>')
              .join(',');
    } else if (args[0] === 'exec') {
      const command = args.at(-1) ?? '';
      if (command === 'info') stdout = 'up';
      else if (command.includes('configyaml'))
        stdout = '# Complete processed project configuration:\nomit_containers: [db]\n';
      else if (command.includes('ddev describe -j'))
        stdout = JSON.stringify({
          raw: { status: 'running', primary_url: 'https://fixture.ddev.site' },
        });
    } else if (args[0] === 'rm') present = '';
    else if (args[0] === 'run') {
      published = args.flatMap((arg, i) => (arg === '-p' ? [args[i + 1]!] : []));
      labels = new Map(
        args.flatMap((arg, i) =>
          arg === '--label' ? [args[i + 1]!.split('=') as [string, string]] : [],
        ),
      );
      present = 'running';
      stdout = 'runner-id';
    }
    return { stdout, stderr: '' };
  });
  const links = async () =>
    (await ddevAccessUrls(await ensureDdevStarted(task, subpath), task)).map((e) => e.url);
  const [https, http] = [taskHostPort(task, 0, 0), taskHostPort(task, 1, 0)];
  const urls = [`https://fixture.ddev.site:${https}`, `http://fixture.ddev.site:${http}`];
  const publishes = [`127.0.0.1:${https}:${https}`, `127.0.0.1:${http}:${http}`];

  expect(await links()).toEqual(urls);
  expect(published).toEqual(expect.arrayContaining(publishes));
  h.direct = false;
  expect(await links()).toEqual([]);
  expect(published).toEqual([]);
  h.direct = true;
  expect(await links()).toEqual(urls);
  expect(published).toEqual(expect.arrayContaining(publishes));
});

// A runner no step is about to use is removed rather than replaced, once its database is saved.
const verbs = () => h.exec.mock.calls.map(([, args]) => (args as string[])[0]);
const ran = (command: string) =>
  h.exec.mock.calls.some(([, args]) => String((args as string[]).at(-1)).includes(command));
/** Database saves; a warm start also streams its empty-database check. */
const saves = () =>
  h.spawn.mock.calls.filter(([, args]) => String((args as string[]).at(-1)).includes('node -e'));
const remove = async (run: () => Promise<void>) => {
  await run();
  return true;
};
const publishing = () => {
  h.direct = false;
  h.ports = '41001,41002';
};

it('saves the database, removes the runner and boots nothing', async () => {
  publishing();

  await retireDdevRunner(task, subpath, remove);

  expect(saves()).toHaveLength(1);
  expect(h.exec.mock.calls.map(([, args]) => args)).toContainEqual(['rm', '-f', '-v', 'runner-id']);
  expect(verbs()).not.toContain('run');
  expect(ran('ddev start')).toBe(false);
  expect(h.down).toHaveBeenCalledExactlyOnceWith(ddevRunnerName(task));
});

it('starts a stopped project first, so that its database can be saved', async () => {
  publishing();
  h.project = 'stopped';

  await retireDdevRunner(task, subpath, remove);

  expect(ran('ddev start')).toBe(true);
  expect(saves()).toHaveLength(1);
  expect(verbs()).toContain('rm');
  expect(verbs()).not.toContain('run');
});

// A cold boot would rebuild this runner, so it has no database left to save.
it('removes a runner whose nested engine is down without a save', async () => {
  publishing();
  h.project = 'stopped';
  h.dockerd = 'down';

  await retireDdevRunner(task, subpath, remove);

  expect(h.spawn).not.toHaveBeenCalled();
  expect(verbs()).toContain('rm');
  expect(verbs()).not.toContain('run');
  expect(h.down).toHaveBeenCalledExactlyOnceWith(ddevRunnerName(task));
});

// The ensure drops such a runner too, and would then boot another.
it('removes a runner whose checkout was rebuilt, and boots nothing', async () => {
  publishing();
  h.checkout = false;

  await retireDdevRunner(task, subpath, remove);

  expect(h.spawn).not.toHaveBeenCalled();
  expect(verbs()).toContain('rm');
  expect(verbs()).not.toContain('run');
});

it('keeps the runner and its database when the snapshot fails', async () => {
  publishing();
  h.spawn.mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('close', 1));
    return child;
  });

  await expect(retireDdevRunner(task, subpath, remove)).rejects.toThrow('database snapshot failed');

  expect(verbs()).not.toContain('rm');
});

it('keeps a runner its removal guard refuses', async () => {
  publishing();

  await retireDdevRunner(task, subpath, async () => false);

  expect(verbs()).not.toContain('rm');
  expect(h.down).not.toHaveBeenCalled();
});

it('makes an ensure that arrives meanwhile boot its own', async () => {
  publishing();
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let reachedGuard!: () => void;
  const atGuard = new Promise<void>((resolve) => (reachedGuard = resolve));
  const retired = retireDdevRunner(task, subpath, async (run) => {
    reachedGuard();
    await released;
    await run();
    return true;
  });
  await atGuard;
  h.exec.mockClear();
  h.locked.mockReset();
  const ensuring = ensureDdevStarted(task, subpath);
  // One turn of the event loop: an ensure nothing held up would be asking docker by then.
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(h.exec).not.toHaveBeenCalled();

  release();
  await retired;
  await expect(ensuring).rejects.toHaveProperty('cause', reached);
});

/** Every table count answers `tables`, or no client answers one. */
const counting = (tables: string | null) =>
  h.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {},
    });
    setImmediate(() => {
      if (tables !== null) child.stdout.emit('data', Buffer.from(`${tables}\n`));
      child.emit('close', tables === null ? 1 : 0);
    });
    return child;
  });

// The worker stopped after oweNewDatabase and before restoreLatestSnapshot. Neither a
// warm start nor reuse sees zero tables when the project has no database container.
const omitted = '# Complete processed project configuration:\nomit_containers: [db]\n';
it.each(['stopped', 'running'])(
  'releases the ports after an interrupted cold boot with db omitted (project %s)',
  async (project) => {
    h.ports = '41001,41002';
    h.project = project;
    h.owed = `haive-import-${task}`;
    counting(null);
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) =>
      args.at(-1)?.includes('configyaml') ? { stdout: omitted, stderr: '' } : docker(bin, args),
    );

    const handle = await ensureDdevStarted(task, subpath);
    expect(ran('ddev start')).toBe(project === 'stopped');
    h.direct = false;
    await expect(ddevHoldsUnrestoredWork(handle, task)).resolves.toBe(false);
    expect(h.settle).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      task,
      expect.objectContaining({ eventId: 'receipt' }),
    );
    await retireDdevRunner(task, subpath, remove);

    expect(verbs()).toContain('rm');
    expect(saves()).toEqual([]);
    expect(ran('ddev snapshot restore')).toBe(false);
  },
);

it.each([
  ['the config command failed', omitted, 1, null],
  ['the omission did not parse', omitted.replace('[db]', 'db'), 0, null],
  ['db is configured', omitted.replace('[db]', '[]'), 0, null],
  ['tables exist', omitted, 0, '3'],
] as const)(
  'keeps the interrupted cold boot obligation when %s',
  async (_why, stdout, code, tables) => {
    h.owed = `haive-import-${task}`;
    counting(tables);
    // Only the config command fails: a failing lifecycle-lock probe would keep the
    // runner before the config is read, and the case could no longer fail.
    let configReads = 0;
    h.exec.mockImplementation(async (_bin, args) => {
      if (args[0] === 'ps') return { stdout: `running|runner-id|${task}` };
      if (args.at(-1)?.includes('configyaml')) {
        configReads++;
        if (code) throw Object.assign(new Error('config failed'), { code, stdout });
        return { stdout, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: `/repos/${subpath}`,
    };

    await expect(ddevHoldsUnrestoredWork(handle, task)).resolves.toBe(true);
    expect(h.settle).not.toHaveBeenCalled();
    expect(configReads).toBe(tables === null ? 1 : 0);
  },
);

it.each([false, true])(
  'protects the old rename volume with an empty new database (started %s)',
  async (started) => {
    h.owed = 'haive-pre-rename-' + task + '-12345678-1234-4123-8123-123456789abc';
    h.started = started;
    counting('0');
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: '/repos/user/repo',
    };
    await expect(ddevHoldsUnrestoredWork(handle, task)).resolves.toBe(true);
    await expect(ddevHoldsUnrestoredWork('runner-id', task)).resolves.toBe(true);
    expect(h.settle).not.toHaveBeenCalled();
    h.task = { status: 'cancelled' };
    await expect(ddevHoldsUnrestoredWork(handle, task)).resolves.toBe(false);
  },
);

it.each([75, 1])(
  'rechecks the lock after counting an omitted rename database (exit %i)',
  async (code) => {
    h.owed = renameDump;
    counting(null);
    const docker = h.exec.getMockImplementation()!;
    let removing = false;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args.at(-1)?.includes('configyaml')) {
        removing = true;
        h.spawn.mockClear();
        return { stdout: omitted, stderr: '' };
      }
      if (args.includes('flock') && removing && h.spawn.mock.calls.length === 2)
        throw Object.assign(new Error('lock probe'), { code });
      if (args.at(-2)?.includes('/var/lib/docker')) return { stdout: 'original', stderr: '' };
      return docker(bin, args);
    });
    const result = ensureDdevStarted(task, subpath);
    if (code === 75)
      await expect(result).rejects.toMatchObject({ reason: 'busy', retryable: true });
    else
      await expect(result).rejects.toMatchObject({
        constructor: DdevRunnerStartError,
        message: `DDEV omits the database but a database or lifecycle operation is still active. Kept ${renameDump} and its runner.`,
      });
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(verbs()).not.toContain('rm');
    expect(h.detachedVolume).toBeUndefined();
    expect(h.owed).toBe(renameDump);
    expect(h.settle).not.toHaveBeenCalled();
  },
);

it.each(['access', 'mounts'])(
  'replaces an omitted-DB runner on a %s change but retains the rename volume and dump',
  async (change) => {
    h.owed = renameDump;
    if (change === 'mounts') {
      h.direct = false;
      h.mounts = 'old';
    }
    counting(null);
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args.at(-1)?.includes('configyaml')) return { stdout: omitted, stderr: '' };
      if (args[0] === 'inspect' && args.at(-2)?.includes('/var/lib/docker'))
        return { stdout: h.detachedVolume ? 'replacement-volume' : 'retained-volume', stderr: '' };
      return docker(bin, args);
    });
    await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);
    expect(h.exec.mock.calls.find(([, args]) => args[0] === 'rm')?.[1]).toEqual([
      'rm',
      '-f',
      'runner-id',
    ]);
    expect(h.settle).not.toHaveBeenCalled();
    expect(h.owed).toBe(renameDump);
    expect(h.detachedVolume).toBe('retained-volume');
    h.presence = 'running';
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: '/repos/user/repo',
    };
    expect(await ddevHoldsUnrestoredWork('runner-id', task)).toBe(false);
    expect(await ddevHoldsUnrestoredWork(handle, task)).toBe(false);
    await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);
    expect(
      h.exec.mock.calls.filter(([, args]) => args[0] === 'rm').map(([, args]) => args),
    ).toEqual([
      ['rm', '-f', 'runner-id'],
      ['rm', '-f', '-v', 'runner-id'],
    ]);
    expect(h.detachedVolume).toBe('retained-volume');
    expect(ran('--cleanup')).toBe(false);
    expect(ran('ddev snapshot restore')).toBe(false);
  },
);

// A new snapshot of it would be newer than the data it never got, and restore "successfully".
it('takes no snapshot of an empty database that was never restored, and replaces it', async () => {
  h.owed = `haive-access-${task}-0`;
  counting('0');
  // Reuse attempted the restore, but it failed and left the database empty.
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev snapshot restore'))
      throw Object.assign(new Error('restore failed'), { code: 1 });
    return docker(bin, args);
  });

  await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);

  expect(saves()).toEqual([]);
  expect(h.exec.mock.calls.map(([, args]) => args)).toContainEqual(['rm', '-f', '-v', 'runner-id']);
});

it('a run finding no runner gets its owed database before its first cold ensure returns', async () => {
  h.direct = false;
  h.owed = 'saved';
  const docker = h.exec.getMockImplementation()!;
  const calls: string[] = [];
  let present = false;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'ps' && !present) return { stdout: '', stderr: '' };
    if (args[0] === 'run') {
      calls.push('create');
      present = true;
      return { stdout: 'runner-id', stderr: '' };
    }
    const command = args.at(-1) ?? '';
    if (command.includes('ddev start')) calls.push('start');
    if (command.includes('ddev snapshot restore saved')) calls.push('restore');
    return docker(bin, args);
  });
  h.settle.mockImplementationOnce(async () => {
    h.owed = undefined;
    calls.push('settle');
  });
  const handle = await ensureDdevStarted(task, subpath);
  expect(handle.container).toBe(ddevRunnerName(task));
  expect(h.owed).toBeUndefined();
  expect(calls).toEqual(['create', 'start', 'restore', 'settle']);
});

it('distinguishes another workspace from an unreadable label before touching the database', async () => {
  h.owed = 'saved';
  const check = () => restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  h.exec
    .mockResolvedValueOnce({ stdout: `running|runner-id|${task}` })
    .mockResolvedValueOnce({ stdout: 'user/other', stderr: '' });
  await expect(check()).resolves.toBe('workspace-mismatch');
  h.exec
    .mockResolvedValueOnce({ stdout: `running|runner-id|${task}` })
    .mockRejectedValueOnce(new Error('inspect failed'));
  await expect(check()).rejects.toThrow();
  expect(h.spawn).not.toHaveBeenCalled();
  expect(h.settle).not.toHaveBeenCalled();
});

it.each(['0', '3'])(
  'refuses CLI pickup after omit was added while the database still reports %s tables',
  async (tables) => {
    h.owed = renameDump;
    h.started = true;
    counting(tables);
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) =>
      args.at(-1)?.includes('configyaml') ? { stdout: omitted, stderr: '' } : docker(bin, args),
    );
    await expect(
      restoreExistingDdevDatabase(task, subpath, new AbortController().signal),
    ).resolves.toBe('database-omitted-running');
    expect(h.settle).not.toHaveBeenCalled();
    expect(ran('ddev snapshot restore')).toBe(false);
  },
);

it('does not waive an owed restore at CLI pickup when the project omits the database', async () => {
  h.owed = 'saved';
  counting(null);
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) =>
    args.at(-1)?.includes('configyaml') ? { stdout: omitted, stderr: '' } : docker(bin, args),
  );
  await expect(
    restoreExistingDdevDatabase(task, subpath, new AbortController().signal),
  ).resolves.toBe('database-omitted');
  expect(h.spawn).toHaveBeenCalledTimes(2);
  expect(h.settle).not.toHaveBeenCalled();
  expect(ran('ddev snapshot restore')).toBe(false);
});

it('reports an unreadable table count as a probe failure at CLI pickup', async () => {
  h.owed = 'saved';
  counting(null);
  await expect(
    restoreExistingDdevDatabase(task, subpath, new AbortController().signal),
  ).rejects.toThrow(/count/i);
  expect(h.settle).not.toHaveBeenCalled();
  expect(ran('ddev snapshot restore')).toBe(false);
});

it.each(['0', '3'])(
  'CLI recovery only restores a confirmed empty database (%s tables)',
  async (tables) => {
    h.owed = 'saved';
    countAfterDispatch('3');
    counting(tables);
    await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
    expect(ran('ddev snapshot restore saved')).toBe(tables === '0');
    expect(h.settle).toHaveBeenCalledTimes(tables === '0' ? 1 : 0);
    expect(ran('ddev start')).toBe(false);
    expect(verbs()).not.toContain('run');
    expect(verbs()).not.toContain('rm');
  },
);

it('settles an in-flight snapshot restore even when CLI pickup is cancelled', async () => {
  h.owed = 'saved';
  counting('0');
  const stop = new AbortController();
  let commandSignal: AbortSignal | undefined;
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[], opts: { signal?: AbortSignal }) => {
    if (args.at(-1)?.includes('ddev snapshot restore')) {
      counting('3');
      commandSignal = opts.signal;
      stop.abort();
      opts.signal?.throwIfAborted();
    }
    return docker(bin, args, opts);
  });
  await restoreExistingDdevDatabase(task, subpath, stop.signal);
  expect(stop.signal.aborted).toBe(true);
  expect(commandSignal).toBeUndefined();
  expect(h.settle).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    task,
    expect.objectContaining({ eventId: 'receipt' }),
    'report',
  );
  expect(verbs()).not.toContain('rm');
});

it('cancels an active table count before trying another engine or restoring', async () => {
  h.owed = 'saved';
  const stop = new AbortController();
  counting(null);
  const spawn = h.spawn.getMockImplementation()!;
  h.spawn.mockImplementationOnce((bin, args, opts) => {
    const child = spawn(bin, args, opts);
    stop.abort();
    return child;
  });
  await expect(restoreExistingDdevDatabase(task, subpath, stop.signal)).rejects.toThrow(/abort/i);
  expect(h.spawn).toHaveBeenCalledExactlyOnceWith(
    'docker',
    expect.any(Array),
    expect.objectContaining({ signal: stop.signal }),
  );
  expect(h.settle).not.toHaveBeenCalled();
  expect(ran('ddev snapshot restore')).toBe(false);
});

// A replacement cut off between `ddev start` and its restore leaves a serving, empty database.
it.each([
  ['before counting', true, '4', 75],
  ['during counting', true, null, 75],
  ['before the started receipt', false, '4', 75],
  ['at dispatch', true, '0', 75],
  ['at speculative dispatch', true, '0', 75],
  ['on a failed lock probe', true, '4', 1],
] as const)(
  'refuses reuse %s while a restore may be active',
  async (when, started, tables, code) => {
    h.direct = false;
    h.owed = 'saved';
    h.started = started;
    counting(tables);
    const onReady = vi.fn();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (
        args.includes('flock') &&
        !when.endsWith('dispatch') &&
        (when !== 'during counting' || h.spawn.mock.calls.length)
      )
        throw Object.assign(new Error('lock probe'), { code });
      return docker(bin, args);
    });
    h.probeOnly = when === 'at speculative dispatch';
    if (when.endsWith('dispatch')) h.locked.mockReturnValueOnce('busy');

    const result = ensureDdevStarted(task, subpath, { onReady });
    await expect(result).rejects.toBeInstanceOf(DdevRestoreRefused);
    await expect(result).rejects.toMatchObject({
      reason: code === 75 ? 'busy' : 'probe-unknown',
      retryable: true,
    });
    expect(onReady).not.toHaveBeenCalled();
    expect(h.owed).toBe('saved');
    expect(h.started).toBe(started);
    expect(h.settle).not.toHaveBeenCalled();
    expect(ran('ddev snapshot restore')).toBe(false);
    expect(verbs()).not.toContain('rm');
  },
);

it.each([
  [75, 'busy'],
  [1, 'probe-unknown'],
] as const)(
  'refuses reuse after losing the restore client (probe exit %i)',
  async (code, reason) => {
    h.direct = false;
    h.owed = 'saved';
    counting('0');
    const onReady = vi.fn();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args.at(-1)?.includes('ddev snapshot restore saved'))
        throw Object.assign(new Error('client lost'), { code: 1 });
      if (args.includes('flock') && ran('ddev snapshot restore saved'))
        throw Object.assign(new Error('lock probe'), { code });
      return docker(bin, args);
    });

    await expect(ensureDdevStarted(task, subpath, { onReady })).rejects.toMatchObject({
      reason,
      retryable: true,
    });
    expect(ran('ddev snapshot restore saved')).toBe(true);
    expect(onReady).not.toHaveBeenCalled();
    expect(h.owed).toBe('saved');
    expect(h.settle).not.toHaveBeenCalled();
  },
);

describe('serving replay', () => {
  function servingContext() {
    return {
      db: getDb(),
      taskId: task,
      repoPath: '/repos/' + subpath,
      logger: { info, warn, error: vi.fn(), debug: vi.fn() },
    };
  }

  beforeEach(() => {
    h.direct = false;
    h.owed = 'saved';
    counting('0');
  });

  function failReplay() {
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args.at(-1)?.includes('ddev snapshot restore saved'))
        throw Object.assign(new Error('restore failed'), { code: 1, stderr: 'private output' });
      return docker(bin, args);
    });
  }

  it('keeps an unverified replay on a serving runner marked as a project failure', async () => {
    h.owed = renameDump;
    countAfterDispatch('0');
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toMatchObject({ reason: 'restore_failed', replayFailure: 'restore_unverified' });
  });

  it('keeps a failed replay handshake distinct from a command exit', async () => {
    h.locked.mockReturnValueOnce('unconfirmed');
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toMatchObject({ reason: 'restore_failed' });
    expect((error as DdevRestoreRefused).replayFailure).toBeUndefined();
    expect(ran('ddev snapshot restore saved')).toBe(false);
  });

  it('refuses the running app and keeps the failed restore owed', async () => {
    failReplay();
    const result = await ensureAppServing(servingContext()).catch((error: unknown) => error);
    expect(ran('ddev snapshot restore saved')).toBe(true);
    expect(h.owed).toBe('saved');
    expect(h.settle).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(DdevRestoreRefused);
    expect(result).toMatchObject({
      reason: 'restore_failed',
      message: expect.stringMatching(
        /database could not be restored.*Restore.*Keep the live database/i,
      ),
    });
    expect(result).not.toHaveProperty('retryable', true);
    expect(String(result)).not.toContain('private output');
  });

  it.each([
    ['saved', 'running', /Restore if empty or Keep the live database if tables exist\.$/],
    [null, 'running', /Restore if empty or Rebuild DDEV if tables exist\.$/],
    ['saved', 'completed', /This ended task has no recovery action\.$/],
  ] as const)(
    'names only the choices the task offers (snapshot %s, task %s)',
    async (owed, status, text) => {
      h.task = { status };
      try {
        const message = await restoreRefusalText('task-1', owed);
        expect(message).toMatch(/^The DDEV database could not be restored\. /);
        expect(message).toMatch(text);
        expect(Buffer.byteLength(message)).toBeLessThanOrEqual(123);
      } finally {
        h.task = null;
      }
    },
  );

  it.each(['running', 'completed'])('words a rename backup for a %s task', async (status) => {
    h.task = { status };
    try {
      const message = await restoreRefusalText('task-1', 'haive-pre-rename-task-1-20261229');
      expect(message).toContain('Discard rename restore');
      expect(message).not.toContain('Keep the live database');
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(123);
    } finally {
      h.task = null;
    }
  });

  it.each([true, false])(
    'answers a failed replay as a finished boot failure (desktop %s)',
    async (needsDesktop) => {
      failReplay();
      const result = await ensureRuntimeForTask(task, { needsDesktop });
      expect(result.ok).toBe(false);
      expect(result.bootFailure?.message).toMatch(
        /database could not be restored.*Restore.*Keep the live database/i,
      );
      expect(result.bootFailure?.message).not.toContain('…');
      expect(h.locked).toHaveBeenCalledOnce();
      expect(h.owed).toBe('saved');
    },
  );

  it.each([
    ['running', '3'],
    ['running', null],
    ['stopped', '3'],
    ['stopped', null],
  ] as const)('refuses the next ensure with project %s and %s tables', async (project, tables) => {
    failReplay();
    await expect(ensureAppServing(servingContext())).rejects.toMatchObject({
      reason: 'restore_failed',
    });
    h.project = project;
    counting(tables);
    const onReady = vi.fn();
    await expect(ensureDdevStarted(task, subpath, { onReady })).rejects.toMatchObject({
      reason: 'restore_failed',
    });
    expect(onReady).not.toHaveBeenCalled();
    expect(h.locked).toHaveBeenCalledOnce();
    expect(h.owed).toBe('saved');
  });

  it.each(['running', 'stopped'])(
    'admits a project that omits its owed database (%s)',
    async (project) => {
      h.project = project;
      h.owed = renameDump;
      counting(null);
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) =>
        args.at(-1)?.includes('configyaml') ? { stdout: omitted, stderr: '' } : docker(bin, args),
      );
      await expect(ensureDdevStarted(task, subpath)).resolves.toMatchObject({ taskId: task });
      expect(h.owed).toBe(renameDump);
    },
  );

  it('offers Discard rename restore instead of Keep for a rename, even over VNC', async () => {
    h.owed = renameDump;
    counting('3');
    const { bootFailure } = await ensureRuntimeForTask(task);
    expect(bootFailure?.message).toMatch(
      /database could not be restored.*Restore.*Discard rename restore/i,
    );
    expect(bootFailure?.message).not.toContain('Keep');
    expect(bootFailure?.message).not.toContain('…');
  });

  it('still admits a dump import to repair the failed restore', async () => {
    failReplay();
    await expect(
      ensureDdevWithProgress(servingContext(), subpath, { handlesPendingRestore: true }),
    ).resolves.toMatchObject({ taskId: task });
    expect(ran('ddev snapshot restore saved')).toBe(true);
    expect(h.owed).toBe('saved');
    expect(h.settle).not.toHaveBeenCalled();
  });

  it('refuses even a dump import while the restore lock is busy', async () => {
    h.locked.mockReturnValueOnce('busy');
    await expect(
      ensureDdevStarted(task, subpath, { handlesPendingRestore: true }),
    ).rejects.toMatchObject({
      reason: 'busy',
      retryable: true,
    });
    expect(h.owed).toBe('saved');
  });

  it('returns the running app after successful replay', async () => {
    await expect(ensureAppServing(servingContext())).resolves.toMatchObject({
      mode: 'ddev',
      handle: { taskId: task },
    });
    expect(ran('ddev snapshot restore saved')).toBe(true);
    expect(h.owed).toBeUndefined();
    expect(h.settle).toHaveBeenCalledOnce();
  });

  it.each(['app', 'import'])(
    'keeps the import exception local when %s calls first',
    async (first) => {
      failReplay();
      const onReady = vi.fn();
      const app = () => ensureDdevStarted(task, subpath, { onReady });
      const repair = () => ensureDdevStarted(task, subpath, { handlesPendingRestore: true });
      const results = await Promise.allSettled(
        first === 'app' ? [app(), repair()] : [repair(), app()],
      );
      if (first === 'import') results.reverse();
      expect(results[0]).toMatchObject({
        status: 'rejected',
        reason: { reason: 'restore_failed', replayFailure: 1 },
      });
      expect(results[1]).toMatchObject({ status: 'fulfilled', value: { taskId: task } });
      expect(onReady).not.toHaveBeenCalled();
      expect(h.locked).toHaveBeenCalledOnce();
      expect(h.owed).toBe('saved');
    },
  );
});

it.each([
  ['restores', '0', true],
  ['leaves', '12', false],
])('%s a serving database still owed a restore with %s tables', async (_what, tables, restores) => {
  h.direct = false;
  h.owed = `haive-access-${task}-0`;
  countAfterDispatch('3');
  counting(tables);

  const boot = ensureDdevStarted(task, subpath);
  if (restores) await expect(boot).resolves.toMatchObject({ taskId: task });
  else await expect(boot).rejects.toMatchObject({ reason: 'restore_failed' });

  const commands = h.exec.mock.calls.map(([, args]) => (args as string[]).at(-1) ?? '');
  expect(commands.some((c) => c.includes(`ddev snapshot restore haive-access-${task}-0`))).toBe(
    restores,
  );
  expect(h.settle).toHaveBeenCalledTimes(restores ? 1 : 0);
});

// Removing it would drop what was done since the restore it never got: only a rebuild may.
it.each([
  ['it has tables', '12'],
  ['its tables cannot be counted', null],
])('keeps a runner whose database is still owed a restore when %s', async (_why, tables) => {
  publishing();
  h.owed = `haive-access-${task}-0`;
  counting(tables);

  await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
    reason: 'restore_failed',
  });
  await retireDdevRunner(task, subpath, remove);

  expect(verbs()).not.toContain('rm');
  expect(verbs()).not.toContain('run');
  expect(saves()).toEqual([]);
});

it('refuses to recreate such a runner for updated mounts', async () => {
  h.owed = `haive-access-${task}-0`;
  h.mounts = 'older';
  counting('12');

  const result = ensureDdevStarted(task, subpath);
  await expect(result).rejects.toThrow(/Rebuild DDEV/);
  await expect(result).rejects.toMatchObject({
    constructor: DdevRunnerStartError,
    message: `Cannot recreate the DDEV runner with updated mounts. ${await keepDdevDatabase(task)}`,
  });
  // Haive's own refusal carries no tool output: cleanup logs keep its reason.
  expect(serializeError(await result.catch((err: unknown) => err))).toMatchObject({
    message: expect.stringContaining('Cannot recreate the DDEV runner with updated mounts.'),
  });

  expect(verbs()).not.toContain('rm');
});

it.each(['failure', 'abort', 'busy lock'])(
  'owes nothing on a populated database after warm start %s',
  async (fault) => {
    h.direct = false;
    h.project = 'stopped';
    h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
    counting('3');
    const stop = new AbortController();
    const docker = h.exec.getMockImplementation()!;
    let first = true;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (first && args.at(-1)?.endsWith('ddev start')) {
        first = false;
        if (fault === 'abort') stop.abort();
        else throw Object.assign(new Error(fault), { code: fault === 'busy lock' ? 75 : 1 });
      }
      return docker(bin, args);
    });
    const boot = ensureDdevStarted(task, subpath, { signal: stop.signal });
    if (fault === 'abort') await expect(boot).rejects.toBeInstanceOf(DdevBootAbortedError);
    else if (fault === 'busy lock') await expect(boot).rejects.toMatchObject({ retryable: true });
    else await expect(boot).rejects.toThrow(/ddev start failed/);
    expect(h.spawn).not.toHaveBeenCalled();

    await ensureDdevStarted(task, subpath);
    expect(h.spawn).toHaveBeenCalledOnce();
    expect(h.owed).toBeUndefined();
    expect(h.settle).not.toHaveBeenCalled();
    expect(ran('ddev snapshot restore')).toBe(false);
  },
);

it('warm starts a populated database without consulting the snapshot listing', async () => {
  h.direct = false;
  h.project = 'stopped';
  h.list.mockRejectedValue(new Error('unreadable snapshot listing'));
  counting('3');
  await ensureDdevStarted(task, subpath);
  expect(h.list).not.toHaveBeenCalled();
  expect(h.owed).toBeUndefined();
  expect(ran('ddev start')).toBe(true);
});

it('keeps a warm start restore owed when the lock is busy before authorization', async () => {
  h.direct = false;
  h.project = 'stopped';
  h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
  counting('0');
  h.locked.mockReturnValueOnce('busy');

  await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({ retryable: true });
  expect(h.locked).toHaveBeenCalledOnce();
  expect(ran('ddev snapshot restore')).toBe(false);
  expect(h.owed).toBe('haive-import-' + task);
  expect(h.started).toBe(false);
});

it.each(['checkout removal', 'warm start', 'serving restore'])(
  'fences CLI pickup during recovery at %s',
  async (phase) => {
    h.direct = false;
    h.checkout = phase !== 'checkout removal';
    h.project = phase === 'warm start' ? 'stopped' : 'running';
    h.owed = 'saved';
    counting(phase === 'checkout removal' ? '0' : '3');
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === 'stop' || args.at(-1)?.includes('ddev start')) {
        reached.resolve();
        await release.promise;
        throw new Error('interrupted');
      }
      return docker(bin, args);
    });
    if (phase === 'serving restore') {
      const spawn = h.spawn.getMockImplementation()!;
      h.spawn.mockImplementation((...args) => {
        reached.resolve();
        return spawn(...args);
      });
    }
    const boot = withRunnerReplacement(task, async () => {
      await ensureDdevStarted(task, subpath).catch(() => undefined);
      return false;
    });
    await Promise.race([
      reached.promise,
      boot.then(() => {
        throw new Error('missed recovery');
      }),
    ]);
    const run = vi.fn(async () => {});
    const pickup = whileTaskRunnersBusy(task, run).catch((err: unknown) => err);
    release.resolve();
    await boot;
    expect(await pickup).toBeInstanceOf(RunnerWaitError);
    expect(run).not.toHaveBeenCalled();
  },
);

it('returns a ddevExec failure without running a command after a failed replacement', async () => {
  const ready = Promise.withResolvers<boolean>();
  const boot = withRunnerReplacement(task, () => {
    beginRunnerReplacement(task);
    return ready.promise;
  });
  const result = ddevExec(
    { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' },
    'status',
  );
  ready.resolve(false);
  await expect(result).resolves.toEqual({
    exitCode: 1,
    output: expect.stringContaining('Command was not run'),
  });
  await boot;
  expect(h.exec).not.toHaveBeenCalled();
});

const renameDump = `haive-pre-rename-${task}-12345678-1234-4123-8123-123456789abc`;
function countAfterDispatch(tables: string | null) {
  counting('0');
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev snapshot restore')) counting(tables);
    return docker(bin, args);
  });
}

it.each(['0', null])(
  'keeps a rename dump owed after exit zero with %s tables and no baseline',
  async (tables) => {
    h.owed = renameDump;
    countAfterDispatch(tables);
    const result = restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
    await expect(result).rejects.toThrow(/still owed/);
    await expect(result).rejects.toMatchObject({ code: 'restore_unverified' });
    expect(h.owed).toBe(renameDump);
    expect(h.settle).not.toHaveBeenCalled();
    expect(h.started).toBe(false);
    expect(ran('--cleanup')).toBe(false);
  },
);

it.each([
  ['0', '0', false],
  ['4', '2', false],
  ['4', '4', true],
  ['4', '5', true],
] as const)(
  'finishes a rename from %s to %s tables with cleanup %s',
  async (before, after, cleanup) => {
    countAfterDispatch(after);
    counting(before);
    await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
    expect(h.settle).toHaveBeenCalledOnce();
    expect(h.owed).toBeUndefined();
    expect(ran('--cleanup')).toBe(cleanup);
  },
);

it('keeps a rename restore owed when a populated database comes back empty', async () => {
  countAfterDispatch('0');
  counting('4');
  await expect(renameProject()).resolves.toMatchObject({ exitCode: 1, restoreFailed: true });
  expect(h.started).toBe(false);
  expect(h.settle).not.toHaveBeenCalled();
  expect(h.owed).toBe(renameDump);
  expect(ran('--cleanup')).toBe(false);
});

it.each(['0', '2'])(
  'ignores a leftover DB with %s tables when the rename omits db',
  async (tables) => {
    counting(tables);
    h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) =>
      args.at(-1)?.includes('configyaml') ? { stdout: omitted, stderr: '' } : docker(bin, args),
    );
    await expect(renameProject()).resolves.toMatchObject({ exitCode: 0, databaseOmitted: true });
    expect(h.spawn).not.toHaveBeenCalled();
    expect(ran('ddev snapshot')).toBe(false);
    expect(ran('stop --unlist')).toBe(true);
    expect(h.owed).toBeUndefined();
    expect(h.settle).not.toHaveBeenCalled();
  },
);

it('refuses to snapshot an empty old project over a saved durability snapshot', async () => {
  counting('0');
  h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
  const result = await renameProject();
  expect(result.exitCode).not.toBe(0);
  expect(result.output).toBe(
    "The old DDEV project's database is empty while a saved snapshot exists. Revert the name change and Retry, or use Rebuild DDEV.",
  );
  expect(ran('ddev snapshot')).toBe(false);
  expect(ran('stop --unlist')).toBe(false);
  expect(h.owed).toBeUndefined();
  expect(h.settle).not.toHaveBeenCalled();
  expect(runnerCommands().some((cmd) => cmd.includes(override) && cmd.includes('rm -f'))).toBe(
    true,
  );
});

it('still snapshots an unknown table count without checking for an empty database', async () => {
  countAfterDispatch('3');
  counting(null);
  h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
  await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
  expect(ran('ddev snapshot --name=')).toBe(true);
  expect(h.list).not.toHaveBeenCalled();
});

it('keeps the rename dump when another restore is owed after settlement', async () => {
  h.owed = renameDump;
  countAfterDispatch('3');
  h.settle.mockImplementationOnce(async () => {
    h.owed = 'newer';
  });
  await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  expect(h.settle).toHaveBeenCalledOnce();
  expect(ran('--cleanup')).toBe(false);
});

it('keeps the rename dump if restore settlement fails', async () => {
  h.owed = `haive-pre-rename-${task}-12345678-1234-4123-8123-123456789abc`;
  countAfterDispatch('3');
  h.settle.mockRejectedValueOnce(new Error('could not settle'));
  await expect(
    restoreExistingDdevDatabase(task, subpath, new AbortController().signal),
  ).rejects.toThrow('could not settle');
  expect(ran('ddev snapshot restore')).toBe(true);
  expect(ran('--cleanup')).toBe(false);
});

it('keeps the rename restore owed when a post-start hook creates a table on warm start', async () => {
  h.direct = false;
  h.project = 'stopped';
  h.owed = renameDump;
  counting('1');
  await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
    reason: 'restore_failed',
  });
  expect(ran('ddev start')).toBe(true);
  expect(ran('ddev snapshot restore')).toBe(false);
  expect(h.owed).toBe(renameDump);
});

it('keeps an interrupted rename restore owed when a post-start hook created a table', async () => {
  h.owed = renameDump;
  h.started = true;
  counting('1');
  await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  expect(h.settle).not.toHaveBeenCalled();
  expect(h.owed).toBe(renameDump);
  expect(ran('ddev snapshot restore')).toBe(false);
  expect(ran('--cleanup')).toBe(false);
});

const override = '.ddev/config.zz-haive-rename.local.yaml';
const runnerCommands = () =>
  h.exec.mock.calls
    .filter(([, args]) => args[0] === 'exec')
    .map(([, args]) => args.at(-1) as string);

const backupOverride = '.ddev/config.zz-haive-backup.local.yaml';

describe('cold restore series', () => {
  const baseline = (dbVersion: string | null) => ({
    dbType: dbVersion === null ? null : 'mariadb',
    dbVersion,
    configHash: 'hash',
    phpVersion: null,
  });
  const step = (stepId: string, round: number, output: unknown) =>
    steps.insert(schema.taskSteps, { taskId: task, stepId, round, output });

  beforeEach(() => {
    step('01c-ddev-env', 0, { baseline: baseline('10.11') });
    info.mockClear();
  });

  function simulate(label: string, fault = '', configured = '11.4') {
    h.direct = false;
    h.presence = '';
    const name = 'haive-access-' + task + '-0';
    h.snapshot = name + '-' + label;
    h.stat.mockImplementation(async (_anchor, file) =>
      file.endsWith(h.snapshot) ? { kind: 'file', stats: { mtimeMs: 1 } } : null,
    );
    let version = configured;
    const events: string[] = [];
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === 'run') {
        h.presence = 'running';
        return { stdout: 'runner-id', stderr: '' };
      }
      const command = args.at(-1)!;
      if (command.includes(backupOverride)) {
        if (command.includes('set -C')) {
          events.push('write');
          if (fault === 'write') throw Object.assign(new Error('failed'), { code: 2 });
          if (command.includes('type: mariadb\n  version: "10.11"')) version = '10.11';
        } else if (command.includes('rm -f --')) {
          events.push('remove');
          if (fault === 'remove') throw Object.assign(new Error('failed'), { code: 2 });
          version = configured;
        }
      }
      if (command.includes('ddev describe -j')) {
        if (fault === 'pinned describe' && version === '10.11')
          throw Object.assign(new Error('failed'), { code: 1 });
        if (fault === 'describe')
          throw Object.assign(new Error('private command'), { code: 9, stderr: 'private stderr' });
        if (fault === 'invalid') return { stdout: 'private output', stderr: '' };
        if (version === '10.11') events.push('confirm');
        const raw = {
          status: 'running',
          primary_url: 'https://fixture.ddev.site',
          database_type: fault === 'postgres' ? 'postgres' : 'mariadb',
          database_version:
            fault === 'postgres' ? '16' : fault === 'confirm' ? configured : version,
        };
        return { stdout: JSON.stringify({ raw }), stderr: '' };
      }
      if (command.includes('SELECT VERSION()'))
        return { stdout: '10.11.18-MariaDB\tMariaDB Server\n', stderr: '' };
      if (fault === 'omitted' && command.includes('configyaml'))
        return { stdout: omitted, stderr: '' };
      if (command.includes('ddev start')) events.push('start ' + version);
      if (command.includes('ddev snapshot restore ' + name)) {
        if (fault === 'prepare')
          throw Object.assign(new Error('failed'), { code: 1, stdout: 'RHAIVE_PREPARE_FAILED' });
        events.push('restore ' + version);
        if (fault === 'restore' || (fault === 'check-label' && version !== '10.11'))
          throw Object.assign(new Error('failed'), { code: 1 });
      }
      return docker(bin, args);
    });
    return events;
  }

  async function snapshotFixture(busy: boolean | number = false) {
    const projectDir = await mkdtemp(join(tmpdir(), 'restore name '));
    const dir = join(projectDir, '.ddev/db_snapshots');
    await mkdir(dir, { recursive: true });
    const handle = { taskId: task, container: ddevRunnerName(task), projectDir };
    const name = 'haive-migrated-' + task;
    const files = async () => (await readdir(dir)).filter((f) => f.startsWith(name + '-')).sort();
    const docker = h.exec.getMockImplementation()!;
    const restored: string[] = [];
    let series = '10.11';
    let failure = '';
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      const command = args.at(-1)!;
      const snapshot = /ddev snapshot --name=([a-z0-9-]+)/.exec(command);
      if (snapshot) {
        await writeFile(
          join(dir, snapshot[1] + '-mariadb_' + series + '.zst'),
          failure === 'empty' ? '' : series,
        );
        if (failure === 'exit') throw Object.assign(new Error('failed'), { code: 1 });
        return { stdout: '', stderr: '' };
      }
      if (command.includes('ddev snapshot restore ' + name)) {
        const local = command
          .replace('/tmp/haive-ddev-lifecycle.lock', 'lifecycle.lock')
          .replaceAll('/tmp/haive-restore-completed', 'completed')
          .replace('ddev snapshot restore ' + name, 'true');
        const result = spawnSync('bash', ['-c', local], {
          cwd: projectDir,
          encoding: 'utf8',
          input: 'restore receipt\n',
          timeout: 2000,
        });
        expect(result.status).toBe(0);
        const first = (await files())[0]!;
        restored.push(await readFile(join(dir, first), 'utf8'));
      } else if (
        command.includes(projectDir) &&
        (command.includes('HAIVE_SNAPSHOT_WRITTEN') || command.includes('node -e'))
      ) {
        // Exercise the real cleanup against a private lock, including the conflict exit.
        const local = command.replace('/tmp/haive-ddev-lifecycle.lock', 'lifecycle.lock');
        const result =
          // A number holds the lock for that many cleanups only.
          busy && command.includes('const prefixes =') && (busy === true || busy-- > 0)
            ? spawnSync('flock', ['lifecycle.lock', 'sh', '-c', local], {
                cwd: projectDir,
                encoding: 'utf8',
                timeout: 2000,
              })
            : spawnSync('sh', ['-c', local], { encoding: 'utf8' });
        if (result.status !== 0)
          throw Object.assign(new Error('runner script failed'), { code: result.status });
        return result;
      }
      return docker(bin, args);
    });
    return {
      dir,
      name,
      files,
      restored,
      handle,
      publish(version: string, fault = '') {
        series = fault === 'mismatch' ? '10.4' : version;
        failure = fault;
        return ddevSnapshot(
          handle,
          name,
          version === '10.11' ? {} : { live: { type: 'mariadb', version: version + '.1' } },
        );
      },
      remove: () => rm(projectDir, { recursive: true, force: true }),
    };
  }

  it('publishes 06a then two 07c series under one restore name', async () => {
    const s = await snapshotFixture();
    try {
      for (const version of ['10.11', '11.4', '11.8', '11.4', '11.8']) {
        const file = s.name + '-mariadb_' + version + '.zst';
        expect((await s.publish(version)).snapshotFile).toBe(file);
        expect(await s.files()).toEqual([file]);
        await restoreLatestSnapshot(s.handle, task, s.name);
        expect(s.restored.at(-1)).toBe(version);
      }
      expect(await readdir(s.dir)).toHaveLength(3);
    } finally {
      await s.remove();
    }
  });

  it('publishes a snapshot and prepares a plain restore under the runner lock', async () => {
    const s = await snapshotFixture();
    try {
      await s.publish('11.4');
      await restoreLatestSnapshot(s.handle, task, s.name);
      expect(s.restored.at(-1)).toBe('11.4');
      const commands = h.exec.mock.calls.map(([, args]) => String(args.at(-1)));
      for (const kind of ['"publish":', '"restore":true']) {
        const matching = commands.filter((command) => command.includes(kind));
        expect(matching, kind).toHaveLength(1);
        expect(matching[0]).toContain(
          'flock --exclusive --conflict-exit-code 75 --timeout 900 /tmp/haive-ddev-lifecycle.lock',
        );
      }
    } finally {
      await s.remove();
    }
  });

  it('heals an interrupted publish before DDEV chooses the first file by name', async () => {
    const s = await snapshotFixture();
    try {
      const old = join(s.dir, s.name + '-mariadb_10.11.zst');
      await writeFile(old, 'old');
      await utimes(old, 1, 1);
      await writeFile(join(s.dir, s.name + '-mariadb_11.4.zst'), 'new');
      const other = s.name + '0-mariadb_10.11.zst';
      await writeFile(join(s.dir, other), 'other');
      await restoreLatestSnapshot(s.handle, task, s.name);
      expect(s.restored).toEqual(['new']);
      expect(await readFile(join(s.dir, other), 'utf8')).toBe('other');
      expect(await readdir(s.dir)).toHaveLength(3);
    } finally {
      await s.remove();
    }
  });

  it.each(['saved', null])(
    'refuses publication inside the turn with restore %s owed',
    async (owed) => {
      const s = await snapshotFixture();
      try {
        await s.publish('10.11');
        h.owed = owed;
        const result = await s.publish('11.4');
        expect(result).toMatchObject({ restoreOwed: true });
        expect(result.snapshotFile).toBeUndefined();
        expect(await s.files()).toEqual([s.name + '-mariadb_10.11.zst']);
      } finally {
        await s.remove();
      }
    },
  );

  it.each(['exit', 'empty', 'mismatch'])(
    'cleans failed and stale task pending files (%s)',
    async (fault) => {
      const s = await snapshotFixture();
      try {
        const prefix = 'haive-migrated-pending-';
        const other = prefix + 'another-123-mariadb_10.11.zst';
        await writeFile(join(s.dir, other), 'other');
        await writeFile(join(s.dir, prefix + task + '-123-mariadb_10.11.zst'), 'partial');
        expect((await s.publish('11.4', fault)).snapshotFile).toBeUndefined();
        expect(await readdir(s.dir)).toEqual([other]);
      } finally {
        await s.remove();
      }
    },
  );

  it('removes an orphaned pending file after publishing once the runner lock is free', async () => {
    // The first cleanup meets the orphan's writer; the one after publication does not.
    const s = await snapshotFixture(1);
    try {
      const file = 'haive-import-pending-' + task + '-123-mariadb_10.11.zst';
      await writeFile(join(s.dir, file), 'orphaned');
      const result = await s.publish('11.4');
      expect(result.snapshotFile).toBe(s.name + '-mariadb_11.4.zst');
      expect(await readdir(s.dir)).not.toContain(file);
      expect(await s.files()).toEqual([s.name + '-mariadb_11.4.zst']);
    } finally {
      await s.remove();
    }
  });

  it('leaves pending files alone while another snapshot holds the runner lock', async () => {
    const s = await snapshotFixture(true);
    try {
      const file = 'haive-import-pending-' + task + '-123-mariadb_10.11.zst';
      await writeFile(join(s.dir, file), 'still writing');
      warn.mockClear();
      await s.publish('11.4', 'exit');
      expect(await readdir(s.dir)).toContain(file);
      const commands = h.exec.mock.calls
        .map(([, args]) => String(args.at(-1)))
        .filter((command) => command.includes('const prefixes ='));
      expect(commands).toHaveLength(2);
      for (const command of commands) {
        expect(command).toContain('flock --exclusive --conflict-exit-code 75');
        expect(command).toContain('/tmp/haive-ddev-lifecycle.lock');
      }
      expect(warn).toHaveBeenCalledWith(
        { taskId: task, exitCode: 75 },
        'Could not remove pending DDEV snapshots',
      );
    } finally {
      await s.remove();
    }
  });

  it('takes the 07c pre-migration snapshot within the real exclusive override turn', async () => {
    simulate('mariadb_10.11.zst');
    h.presence = 'running';
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: '/repos/' + subpath,
    };
    const name = 'haive-pre-migrate-' + task + '-1798300560000';
    const result = await withDdevBackupOverride(
      handle,
      { type: 'mariadb', version: '10.11.18' },
      name,
      async () => {
        expect((await ddevSnapshot(handle, name)).exitCode).toBe(0);
      },
    );
    expect(result).toBeNull();
    expect(ran('ddev snapshot --name=' + name)).toBe(true);
  }, 2000);

  it.each([true, false])(
    'skips an empty newest label when choosing a restore pin (owed %s)',
    async (owed) => {
      const events = simulate('mariadb_10.11.zst', 'check-label');
      const name = h.snapshot.split('-mariadb')[0]!;
      if (owed) h.owed = name;
      h.list.mockResolvedValue([{ name: h.snapshot }, { name: name + '-mariadb_11.4.zst' }]);
      h.stat.mockImplementation(async (_anchor, file) => ({
        kind: 'file',
        stats: file.endsWith(h.snapshot) ? { size: 42, mtimeMs: 1 } : { size: 0, mtimeMs: 2 },
      }));
      await ensureDdevStarted(task, subpath);
      expect(events).toContain('restore 10.11');
    },
  );

  it('T986-74 verifies and publishes inside one exclusive turn and cold boots the new series', async () => {
    const name = 'haive-migrated-' + task;
    const file = name + '-mariadb_11.4.zst';
    const projectDir = await mkdtemp(join(tmpdir(), 'post migration '));
    const dir = join(projectDir, '.ddev/db_snapshots');
    await mkdir(dir, { recursive: true });
    const old = 'haive-import-' + task + '-mariadb_10.11.zst';
    await writeFile(join(dir, old), 'old');
    const turn = vi.spyOn(DdevBoots.prototype, 'exclusive');
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      const command = args.at(-1)!;
      const snapshot = /ddev snapshot --name=([a-z0-9-]+)/.exec(command);
      if (snapshot) {
        expect(turn).toHaveBeenCalledOnce();
        await writeFile(join(dir, snapshot[1] + '-mariadb_11.4.zst'), 'new');
        return { stdout: '', stderr: '' };
      }
      if (command.includes('HAIVE_SNAPSHOT_WRITTEN')) {
        expect(turn).toHaveBeenCalledOnce();
        const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
        expect(result.status).toBe(0);
        return result;
      }
      return docker(bin, args);
    });
    try {
      const result = await ddevSnapshot(
        { taskId: task, container: ddevRunnerName(task), projectDir },
        name,
        { live: { type: 'mariadb', version: '11.4.12' } },
      );
      expect(result).toMatchObject({ snapshotFile: file });
      const files = await readdir(dir);
      expect(files.sort()).toEqual([old, file]);
      h.exec.mockImplementation(docker);
      const events = simulate('mariadb_10.11.zst');
      h.list.mockResolvedValue(
        [
          ...files,
          h.snapshot,
          'haive-pre-migrate-' + task + '-1798300560000-mariadb_10.11.zst',
        ].map((name) => ({ name })),
      );
      h.stat.mockImplementation(async (_anchor, path) => ({
        kind: 'file',
        stats: { mtimeMs: path.endsWith(file) ? 3 : path.includes('pre-migrate') ? 4 : 1 },
      }));
      await ensureDdevStarted(task, subpath);
      expect(events).toEqual(['start 11.4']);
      expect(ran('ddev snapshot restore ' + name)).toBe(true);
    } finally {
      turn.mockRestore();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it.each([1, 124, 125])(
    'keeps a failed file probe distinct from a missing file (exit %i)',
    async (code) => {
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args.at(-1)?.includes('db_snapshots'))
          throw Object.assign(new Error('docker failure'), { code });
        return docker(bin, args);
      });
      expect(
        await ddevMigrationSnapshotPresent(
          { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/' + subpath },
          'haive-migrated-' + task + '-mysql_8.0.zst',
        ),
      ).toBeNull();
    },
  );

  it('requires the exact receipt file in the current snapshot set on replay', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'receipt '));
    const dir = join(projectDir, '.ddev/db_snapshots');
    const handle = { taskId: task, container: ddevRunnerName(task), projectDir };
    const file = 'haive-migrated-' + task + '-mariadb_11.4.zst';
    const present = () => ddevMigrationSnapshotPresent(handle, file);
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      const command = args.at(-1)!;
      if (!command.includes(projectDir)) return docker(bin, args);
      const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
      if (result.status !== 0) throw Object.assign(new Error('missing'), { code: result.status });
      return result;
    });
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, file.replace('11.4', '10.11')), 'older');
      expect(await present()).toBe(false);
      await writeFile(join(dir, file), 'write-only', { mode: 0o200 });
      // A permissions failure cannot invalidate the receipt and authorize a second migration.
      expect(await present()).toBeNull();
      await rm(join(dir, file));
      await writeFile(join(dir, file), '');
      expect(await present()).toBe(false);
      await writeFile(join(dir, file), 'new');
      expect(await ddevMigrationSnapshotPresent(handle, undefined)).toBe(true);
      expect(await present()).toBe(true);
      h.key = task + '-live-next';
      expect(await present()).toBe(false);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it.each([
    'pendingDatabaseRestore',
    'durabilityKey',
    'oweDatabaseRestore',
    'startDatabaseRestore',
    'settleDatabaseRestore',
    'recordDatabaseRestoreFailure',
    'recordDatabaseProbeMiss',
    'owedDatabaseRestore',
  ] as const)('attributes the cold restore store failure in %s to Haive', async (operation) => {
    simulate('mariadb_11.4.zst', operation === 'recordDatabaseRestoreFailure' ? 'restore' : '');
    if (operation === 'recordDatabaseProbeMiss') {
      h.list.mockResolvedValue([]);
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args.at(-1)?.includes('ddev snapshot restore'))
          throw Object.assign(new Error('missing'), { code: 1 });
        return docker(bin, args);
      });
    }
    const cause = Object.assign(new Error('private receipt query'), {
      params: ['private'],
      code: '08006',
    });
    vi.spyOn(restores, operation).mockRejectedValueOnce(cause);
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevRunnerStartError);
    expect((error as Error).cause).toBe(cause);
    expect((error as Error).message).toBe('Database operation failed');
    expect(bootFailureReason(error)).toBe('Database operation failed');
    expect(serializeError(error)).toEqual({ type: 'DdevRunnerStartError', code: '08006' });
  });

  it('attributes the second durability key read before legacy probes to Haive', async () => {
    h.list.mockResolvedValue([]);
    const cause = new Error('Cannot read the latest Keep');
    const key = vi
      .spyOn(restores, 'durabilityKey')
      .mockResolvedValueOnce(task)
      .mockRejectedValueOnce(cause);
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: '/repos/' + subpath,
    };

    await expect(restoreLatestSnapshot(handle, task)).rejects.toMatchObject({
      constructor: DdevRunnerStartError,
      cause,
      message: cause.message,
    });
    expect(key).toHaveBeenCalledTimes(2);
    expect(ran('ddev snapshot restore')).toBe(false);
  });

  it.each(['listing', 'kept snapshot', 'selected file'])(
    'attributes the cold recovery snapshot store failure to Haive (%s)',
    async (stage) => {
      simulate('mariadb_11.4.zst');
      const message = 'Cannot list recovery files';
      if (stage === 'kept snapshot') {
        h.key = task + '-live-other';
        h.list.mockResolvedValue([]);
      } else {
        if (stage === 'selected file') h.owed = 'haive-access-' + task + '-0';
        h.list.mockRejectedValueOnce(new Error(message));
      }
      const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(DdevRunnerStartError);
      expect(bootFailureReason(error)).toContain(
        stage === 'kept snapshot' ? 'The kept live database snapshot is missing' : message,
      );
    },
  );

  it.each(['omitted', 'enabled'])(
    'attributes the post-start restore read to Haive (database %s)',
    async (mode) => {
      simulate('mariadb_11.4.zst', mode === 'omitted' ? 'omitted' : '');
      const cause = new Error('Cannot read receipt after start');
      vi.spyOn(restores, 'pendingDatabaseRestore')
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(cause);
      await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
        constructor: DdevRunnerStartError,
        message: cause.message,
        cause,
      });
    },
  );

  it.each(['pendingDatabaseRestore', 'durabilityKey'] as const)(
    'attributes access replacement metadata to Haive (%s)',
    async (read) => {
      const cause = new Error('Cannot read recovery state');
      vi.spyOn(restores, read).mockRejectedValueOnce(cause);
      await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
        constructor: DdevRunnerStartError,
        message: cause.message,
        cause,
      });
    },
  );

  it('keeps the inspection details when the initial restore lookup fails', async () => {
    exitedRunner();
    const cause = new Error('Cannot read receipt');
    vi.spyOn(restores, 'pendingDatabaseRestore').mockRejectedValueOnce(cause);
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevRunnerStartError);
    expect((error as Error).cause).toBe(cause);
    expect(bootFailureDetails(error)).toMatchObject({ reason: 'ddev_inspection_failed' });
  });

  it.each(['inspect', 'ports', 'stop', 'stopped', 'force', 'retain-volume'])(
    'keeps the Docker exit code during runner replacement (%s)',
    async (stage) => {
      const inspection = stage === 'inspect' || stage === 'ports';
      h.checkout = stage === 'ports' || stage === 'force' || stage === 'retain-volume';
      if (stage === 'inspect') h.owed = 'saved';
      if (stage === 'stopped') h.presence = 'exited';
      if (stage === 'retain-volume') {
        h.owed = renameDump;
        counting(null);
      }
      const cause = Object.assign(new Error('private command'), { code: 125, stderr: 'private' });
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args.at(-1)?.includes('configyaml')) return { stdout: omitted, stderr: '' };
        if (args[0] === 'inspect' && args.at(-2)?.includes('/var/lib/docker'))
          return { stdout: 'volume', stderr: '' };
        if (
          stage === 'ports' &&
          args[0] === 'inspect' &&
          args.at(-2)?.includes('haive.ddev.httpsport')
        )
          throw cause;
        if (args[0] === 'inspect' && args.at(-2)?.includes('.State.Status')) throw cause;
        if (args[0] === 'stop' || args[0] === 'rm') throw cause;
        return docker(bin, args);
      });
      const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(DdevRunnerStartError);
      if (stage === 'ports') {
        expect(error).toHaveProperty(
          'message',
          'Cannot inspect DDEV published ports for runner-id',
        );
        expect(((error as Error).cause as Error).cause).toBe(cause);
      } else expect((error as Error).cause).toBe(cause);
      expect(bootFailureDetails(error)).toEqual({
        reason: inspection ? 'ddev_inspection_failed' : 'ddev_removal_failed',
        container: ddevRunnerName(task),
        exitCode: 125,
      });
      expect(serializeError(error)).toEqual({ type: 'DdevRunnerStartError', code: 125 });
      expect(serializeError(cause)).toEqual({ type: 'Error', code: 125 });
      if (inspection) {
        expect(verbs()).not.toContain('stop');
        expect(verbs()).not.toContain('rm');
      }
      expect(verbs()).not.toContain('run');
    },
  );

  it('keeps the exit code of a wrapped data volume inspection failure', async () => {
    exitedRunner();
    h.owed = renameDump;
    h.detachedVolume = 'retained-volume';
    const cause = Object.assign(new Error('inspect failed'), { code: 125, stderr: 'private' });
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === 'inspect' && args.at(-2)?.includes('/var/lib/docker')) throw cause;
      return docker(bin, args);
    });

    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevRunnerStartError);
    expect((error as Error).cause).toBe(cause);
    expect(bootFailureDetails(error)).toEqual({
      reason: 'ddev_inspection_failed',
      container: ddevRunnerName(task),
      exitCode: 125,
    });
  });

  it('attributes an invalid snapshot name in a saved receipt to Haive', async () => {
    simulate('mariadb_11.4.zst');
    h.owed = 'invalid name';
    await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
      constructor: DdevRunnerStartError,
      message: 'Invalid DDEV snapshot name',
    });
  });

  it('attributes missing access snapshot metadata to Haive', async () => {
    const spawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementationOnce((...args) => {
      const child = spawn(...args);
      vi.spyOn(child.stdout, 'emit').mockReturnValue(false);
      return child;
    });
    await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
      constructor: DdevRunnerStartError,
      message: 'DDEV access snapshot transaction returned invalid metadata',
    });
    expect(verbs()).not.toContain('rm');
  });

  it.each(['lookup', 'receipt'])(
    'attributes the detached volume %s failure to Haive before removal',
    async (stage) => {
      h.owed = renameDump;
      counting(null);
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args.at(-1)?.includes('configyaml')) return { stdout: omitted, stderr: '' };
        if (args[0] === 'inspect' && args.at(-2)?.includes('/var/lib/docker'))
          return { stdout: stage === 'lookup' ? '' : 'retained-volume', stderr: '' };
        return docker(bin, args);
      });
      const cause = new Error('Cannot record the detached volume');
      if (stage === 'receipt')
        vi.spyOn(restores, 'recordDetachedVolume').mockRejectedValueOnce(cause);
      await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
        constructor: DdevRunnerStartError,
        message:
          stage === 'receipt'
            ? cause.message
            : 'Cannot identify the DDEV data volume. The runner was kept.',
      });
      expect(verbs()).not.toContain('rm');
    },
  );

  it('preserves a changed restore decision at the cold restore write', async () => {
    simulate('mariadb_11.4.zst');
    const cause = new restores.RestoreChanged();
    vi.spyOn(restores, 'oweDatabaseRestore').mockRejectedValueOnce(cause);
    await expect(ensureDdevStarted(task, subpath)).rejects.toBe(cause);
  });

  it('preserves a superseded step at the cold restore write', async () => {
    simulate('mariadb_11.4.zst');
    const cause = new StepSupersededError('step');
    vi.spyOn(restores, 'oweDatabaseRestore').mockRejectedValueOnce(cause);
    await expect(ensureDdevStarted(task, subpath)).rejects.toBe(cause);
  });

  it.each([
    ['write', 'backup_override_io_failed'],
    ['remove', 'backup_override_io_failed'],
    ['prepare', 'snapshot_preparation_failed'],
    ['confirm', undefined],
    ['pinned describe', undefined],
  ])('distinguishes Haive restore work from merged configuration (%s)', async (fault, code) => {
    simulate('mariadb_10.11.zst', fault);
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevSnapshotRestoreError);
    expect(error).toMatchObject({ code });
  });

  it('distinguishes a missing restore handshake from a failed project command', async () => {
    simulate('mariadb_11.4.zst');
    h.locked.mockReturnValueOnce('unconfirmed');
    await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
      constructor: DdevSnapshotRestoreError,
      code: 'restore_lock_unconfirmed',
    });
    expect(ran('ddev snapshot restore')).toBe(false);
  });

  it('keeps a failed project restore command out of runner acquisition failures', async () => {
    simulate('mariadb_11.4.zst', 'restore');
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevSnapshotRestoreError);
    expect(error).not.toBeInstanceOf(DdevRunnerStartError);
    expect(error).toMatchObject({ code: 1 });
  });

  async function expectUnpinned(configured: string, runningSeries: string) {
    const events = simulate('mariadb_10.11.zst', 'check-label', configured);
    await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(/could not be restored/);
    expect(events).toEqual(['start ' + configured, 'restore ' + configured]);
    expect(h.owed).toBe('haive-access-' + task + '-0');
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: task,
        fileSeries: 'mariadb:10.11',
        configuredSeries: 'mariadb:' + configured,
        runningSeries,
      }),
      expect.stringMatching(/without a pin/i),
    );
  }

  it.each([
    ['applied', '11.4', baseline('11.4'), 'mariadb:11.4'],
    ['third configured series', '12.0', baseline('11.4'), 'mariadb:11.4'],
    ['different engine', '11.4', { ...baseline('10.11'), dbType: 'mysql' }, 'mysql:10.11'],
    ['no database block', '11.4', baseline(null), 'unknown'],
    ['malformed version', '11.4', baseline('unknown'), 'unknown'],
    ['malformed stamp', '11.4', false, 'unknown'],
  ] as const)(
    'keeps the old restore owed without a pin (%s)',
    async (_state, configured, appliedBaseline, runningSeries) => {
      step('07c-ddev-reconcile', 0, { appliedBaseline: baseline('10.11') });
      step('07c-ddev-reconcile', 1, { appliedBaseline });
      step('07c-ddev-reconcile', 2, { action: 'none' });
      await expectUnpinned(configured, runningSeries);
    },
  );

  it('keeps the restore owed when a retry from 01c clears both outputs', async () => {
    step('07c-ddev-reconcile', 0, null);
    step('01c-ddev-env', 1, null);
    await expectUnpinned('11.4', 'unknown');
  });

  it.each(['01c', '07c'])(
    'pins the merged series from %s after removal of an override',
    async (source) => {
      const stamp = { ...baseline('11.4'), effectiveDatabase: 'mariadb:10.11' };
      if (source === '01c')
        step('01c-ddev-env', 1, {
          baseline: baseline('11.4'),
          effectiveDatabase: stamp.effectiveDatabase,
        });
      else step('07c-ddev-reconcile', 1, { appliedBaseline: stamp });
      const events = simulate('mariadb_10.11.zst', 'check-label');
      await ensureDdevStarted(task, subpath);
      expect(events).toContain('restore 10.11');
    },
  );

  it('pins the described default when the authored configuration has no database block', async () => {
    step('01c-ddev-env', 1, { baseline: baseline(null), effectiveDatabase: 'mariadb:10.11' });
    const events = simulate('mariadb_10.11.zst', 'check-label');
    await ensureDdevStarted(task, subpath);
    expect(events).toContain('restore 10.11');
  });

  it('refuses a label that matches only the authored version', async () => {
    step('01c-ddev-env', 1, { baseline: baseline('10.11'), effectiveDatabase: 'mariadb:11.4' });
    await expectUnpinned('11.4', 'mariadb:11.4');
  });

  it.each(['describe', 'invalid', ''])(
    'reads only a verified describe result (%s)',
    async (fault) => {
      simulate('mariadb_10.11.zst', fault);
      h.presence = 'running';
      expect(
        await ddevEffectiveDatabase({
          taskId: task,
          container: ddevRunnerName(task),
          projectDir: '/repos/' + subpath,
        }),
      ).toBe(fault ? undefined : 'mariadb:11.4');
    },
  );

  it('rejects a stale file when only the latest 01c baseline records the change', async () => {
    step('01c-ddev-env', 1, { baseline: baseline('11.4') });
    await expectUnpinned('12.0', 'mariadb:11.4');
  });

  it.each(['07c', '01c'])('keeps the restore owed when %s is unreadable', async (source) => {
    let reads = 0;
    steps.hooks.beforeRead = () => {
      if (++reads === (source === '07c' ? 1 : 2)) throw new Error('private query');
    };
    await expectUnpinned('11.4', 'unknown');
    expect(JSON.stringify(info.mock.calls)).not.toContain('private');
  });

  it('pins the last applied series after a declined migration', async () => {
    const events = simulate('mariadb_10.11.zst', 'check-label');
    step('01c-ddev-env', 1, { baseline: baseline('10.4') });
    step('07c-ddev-reconcile', 0, { appliedBaseline: baseline('10.11') });
    step('07c-ddev-reconcile', 1, { action: 'none', reconciled: false });
    await ensureDdevStarted(task, subpath);
    expect(events).toEqual(['write', 'confirm', 'start 10.11', 'restore 10.11', 'remove']);
    expect(h.owed).toBeUndefined();
  });

  it('logs the selected restore pin and configured series', async () => {
    simulate('mariadb_10.11.zst');
    await ensureDdevStarted(task, subpath);
    expect(info).toHaveBeenCalledWith(
      { taskId: task, fileSeries: 'mariadb:10.11', configuredSeries: 'mariadb:11.4' },
      expect.stringMatching(/restore/i),
    );
  });

  it.each([
    ['describe', 9],
    ['invalid', 0],
  ] as const)(
    'logs a failed restore describe without private output (%s)',
    async (fault, exitCode) => {
      warn.mockClear();
      const events = simulate('mariadb_10.11.zst', fault);
      await ensureDdevStarted(task, subpath);
      expect(events).not.toContain('write');
      expect(warn).toHaveBeenCalledWith(
        { taskId: task, exitCode, errorClass: expect.any(String) },
        expect.stringMatching(/restore/i),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    },
  );

  it.each(['access', 'mounts'])(
    'restores the promoted slot after replacing the runner for %s',
    async (change) => {
      const events = simulate('mariadb_10.11.zst');
      h.presence = 'running';
      h.direct = change === 'access';
      if (!h.direct) h.mounts = 'outdated';
      await ensureDdevStarted(task, subpath);
      expect(saves()).toHaveLength(1);
      expect(events).toEqual([
        'write',
        'confirm',
        'remove',
        'write',
        'confirm',
        'start 10.11',
        'restore 10.11',
        'remove',
      ]);
    },
  );

  it.each(['omitted', 'postgres'])(
    'ignores a MariaDB label when the configured database is %s',
    async (config) => {
      const events = simulate('mariadb_10.11.zst', config);
      await ensureDdevStarted(task, subpath);
      expect(events).toEqual(
        config === 'omitted' ? ['start 11.4'] : ['start 11.4', 'restore 11.4'],
      );
    },
  );

  it.each(['latest', 'owed'])(
    'starts and restores the %s snapshot under the matching 01c series without a 07c stamp',
    async (selection) => {
      const events = simulate('mariadb_10.11.zst');
      if (selection === 'owed') h.owed = 'haive-access-' + task + '-0';
      await ensureDdevStarted(task, subpath);
      expect(events).toEqual(['write', 'confirm', 'start 10.11', 'restore 10.11', 'remove']);
      expect(h.owed).toBeUndefined();
    },
  );

  it.each(['mariadb_11.4.zst', 'mariadb_bad.zst', 'postgres_16.zst', 'legacy'])(
    'leaves the configuration alone for %s',
    async (label) => {
      const events = simulate(label);
      await ensureDdevStarted(task, subpath);
      expect(events).toEqual(['start 11.4', 'restore 11.4']);
    },
  );

  it.each(['remove', 'confirm', 'restore'])(
    'refuses a failed %s and attempts cleanup',
    async (fault) => {
      const events = simulate('mariadb_10.11.zst', fault);
      await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(
        fault === 'remove'
          ? /remove the DDEV backup override/
          : fault === 'confirm'
            ? /confirm the live database/
            : /could not be restored/,
      );
      expect(events.at(-1)).toBe('remove');
      if (fault === 'confirm') expect(events).not.toContain('start 10.11');
    },
  );
});

describe('access snapshot live pin', () => {
  function simulate(fault = '') {
    warn.mockClear();
    const events: string[] = [];
    const docker = h.exec.getMockImplementation()!;
    const spawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation((bin: string, args: string[]) => {
      if (args.at(-1)?.includes('node -e')) events.push('snapshot');
      return spawn(bin, args);
    });
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      const command = args.at(-1)!;
      if (command.includes('ddev describe -j')) {
        const pinned = events.includes('write') && fault !== 'confirm';
        if (pinned) events.push('confirm');
        const raw = {
          status: 'running',
          database_type: fault === 'postgres' ? 'postgres' : pinned ? 'mysql' : 'mariadb',
          database_version: fault === 'postgres' ? '16' : pinned ? '8.0' : '10.11',
        };
        return { stdout: JSON.stringify({ raw }), stderr: '' };
      }
      if (command.includes('SELECT VERSION(), @@version_comment')) {
        events.push('probe');
        if (fault === 'timeout' || (fault === 'busy' && !command.includes('--timeout 900 ')))
          throw Object.assign(new Error('busy'), { code: 75 });
        if (fault === 'probe')
          throw Object.assign(new Error('private output'), { code: 1, stderr: 'private output' });
        const row = '8.0.36\tMySQL Community Server\n';
        return {
          stdout:
            fault === 'ambiguous'
              ? row + row
              : fault === 'match'
                ? '10.11.18-MariaDB\tMariaDB\n'
                : row,
          stderr: '',
        };
      }
      if (command.includes(backupOverride)) {
        if (command.includes('set -C')) events.push('write');
        if (command.includes('rm -f --')) {
          events.push('remove');
          if (fault === 'remove') throw Object.assign(new Error('failed'), { code: 2 });
        }
      }
      return docker(bin, args);
    });
    return events;
  }

  it.each(['import', 'migrated'])(
    'a concurrent ensure waits for the %s snapshot to remove its pin',
    async (kind) => {
      h.direct = false;
      const events = simulate();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args.at(-1)?.includes('ddev snapshot --name=')) {
          entered.resolve();
          await release.promise;
        }
        return docker(bin, args);
      });
      h.remove.mockImplementation(async (_anchor, file) => {
        if (file === backupOverride) events.push('ensure cleanup');
      });
      const handle = {
        taskId: task,
        container: ddevRunnerName(task),
        projectDir: '/repos/user/repo',
      };
      const snapshot = ddevSnapshot(handle, 'haive-' + kind + '-' + task);
      await entered.promise;
      const ensure = ensureDdevStarted(task, subpath);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      await Promise.all([snapshot, ensure]);
      expect(events.filter((event) => event !== 'confirm')).toEqual([
        'probe',
        'write',
        'remove',
        'ensure cleanup',
      ]);
    },
  );

  it('pins after a busy lifecycle lock frees within the access snapshot wait', async () => {
    const events = simulate('busy');
    await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);
    expect(events).toEqual(['probe', 'write', 'confirm', 'snapshot', 'remove']);
  });

  it('keeps the runner when the snapshot probe exhausts its lock wait', async () => {
    const events = simulate('timeout');
    await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(/snapshot failed/i);
    expect(events).toEqual(['probe']);
    expect(verbs()).not.toContain('rm');
  });

  it.each([75, 1])('classifies the unpinned access snapshot exit %i', async (exitCode) => {
    simulate('match');
    const spawn = h.spawn.getMockImplementation()!;
    h.spawn.mockImplementation((bin: string, args: string[]) => {
      if (!args.at(-1)?.includes('node -e')) return spawn(bin, args);
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => {},
      });
      setImmediate(() => child.emit('close', exitCode));
      return child;
    });

    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(saves()).toHaveLength(1);
    expect(error).toHaveProperty('message', expect.stringMatching(/database snapshot failed/i));
    expect(error instanceof DdevRunnerStartError).toBe(exitCode === 75);
    expect(verbs()).not.toContain('rm');
  });

  it.each(['access', 'mounts'])(
    'pins the live engine and series before changing %s',
    async (change) => {
      if (change === 'mounts') {
        h.direct = false;
        h.mounts = 'outdated';
      }
      const events = simulate();
      await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);
      expect(events).toEqual(['probe', 'write', 'confirm', 'snapshot', 'remove']);
      expect(ran('database:\n  type: mysql\n  version: "8.0"')).toBe(true);
    },
  );

  it.each(['remove', 'timeout', 'confirm'])(
    'attributes only the access snapshot lock and override file failures to Haive (%s)',
    async (fault) => {
      simulate(fault);
      const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof DdevRunnerStartError).toBe(fault !== 'confirm');
    },
  );

  it.each(['confirm', 'remove'])('keeps the runner on %s failure', async (fault) => {
    const events = simulate(fault);
    await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(
      /cannot change.*snapshot failed/i,
    );
    expect(saves()).toHaveLength(fault === 'confirm' ? 0 : 1);
    expect(events.at(-1)).toBe('remove');
    expect(verbs()).not.toContain('rm');
  });

  it.each(['match', 'postgres', 'probe', 'ambiguous'])(
    'saves without an override on %s',
    async (fault) => {
      const events = simulate(fault);
      await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);
      expect(events).toEqual(fault === 'postgres' ? ['snapshot'] : ['probe', 'snapshot']);
      if (fault === 'probe' || fault === 'ambiguous') {
        expect(warn).toHaveBeenCalledWith(
          { taskId: task, errorClass: expect.any(String), exitCode: fault === 'probe' ? 1 : 0 },
          expect.stringMatching(/version/i),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private output');
      } else expect(warn).not.toHaveBeenCalled();
    },
  );
});

it.each(['import', 'migrated'])(
  'Stop interrupts a queued %s snapshot before boot finishes',
  async (kind) => {
    h.direct = false;
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const boot = ensureDdevStarted(task, subpath, {
      onReady: async () => {
        ready.resolve();
        await release.promise;
      },
    });
    await ready.promise;
    const stop = new AbortController();
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: '/repos/user/repo',
    };
    const snapshot = ddevSnapshot(handle, 'haive-' + kind + '-' + task, {
      signal: stop.signal,
    }).catch((error) => error);
    stop.abort();
    const outcome = await Promise.race([
      snapshot,
      new Promise<void>((resolve) => setImmediate(resolve)),
    ]);
    release.resolve();
    await Promise.all([boot, snapshot]);
    expect(outcome).toBeInstanceOf(DdevBootAbortedError);
    expect(ran('ddev snapshot --name=')).toBe(false);
  },
);

it.each(['import', 'migrated'])(
  'Stop during the %s snapshot version probe ends the snapshot before it starts',
  async (kind) => {
    h.direct = false;
    await ensureDdevStarted(task, subpath);
    const stop = new AbortController();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(
      async (bin: string, args: string[], opts: { signal?: AbortSignal }) => {
        const command = args.at(-1)!;
        if (command.includes('SELECT VERSION()') || command.includes('ddev describe -j')) {
          // The version check is waiting on the lifecycle lock when the person presses Stop.
          stop.abort();
          opts?.signal?.throwIfAborted();
        }
        return docker(bin, args, opts);
      },
    );
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: '/repos/user/repo',
    };
    const outcome = await ddevSnapshot(handle, 'haive-' + kind + '-' + task, {
      signal: stop.signal,
    }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(DdevBootAbortedError);
    expect(ran('ddev snapshot --name=')).toBe(false);
  },
);

describe('pre-migration backup override', () => {
  const handle = { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' };
  const live = { type: 'mariadb', version: '10.11.18' };
  const effective = { database_type: 'mariadb', database_version: '10.11' };
  const secret = randomBytes(16).toString('hex');
  function simulate(raw: object, failure?: string) {
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      const command = args.at(-1)!;
      if (failure && command.includes(failure))
        throw Object.assign(new Error('failed'), { code: 2, stderr: secret });
      if (command.includes('ddev describe -j'))
        return {
          stdout:
            'notice\n' +
            JSON.stringify({
              raw: {
                status: 'running',
                primary_url: 'https://fixture.ddev.site',
                ...raw,
                dbinfo: { password: secret },
                services: 'x'.repeat(8100),
              },
            }),
          stderr: '',
        };
      return docker(bin, args);
    });
  }

  it.each([true, false])(
    'pins the live series through the backup (snapshot succeeds %s)',
    async (success) => {
      simulate(success ? effective : { ...effective, primary_url: null });
      const result = withDdevBackupOverride(handle, live, 'backup', async () => {
        const commands = runnerCommands();
        expect(commands[0]).toContain('set -C');
        expect(commands[0]).toContain('database:\n  type: mariadb\n  version: "10.11"');
        expect(commands[0]).toContain(backupOverride);
        expect(commands[1]).toContain('ddev describe -j');
        expect(commands).toHaveLength(2);
        if (!success) throw new Error('snapshot failed');
      });
      if (success) await expect(result).resolves.toBeNull();
      else await expect(result).rejects.toThrow('snapshot failed');
      expect(runnerCommands().at(-1)).toContain('rm -f --');
      expect(runnerCommands().at(-1)).toContain(backupOverride);
    },
  );

  it.each([
    {},
    { ...effective, database_type: 'mysql' },
    { ...effective, database_version: '11.4' },
  ])(
    'refuses a missing or mismatched effective database %j and removes the override',
    async (raw) => {
      warn.mockClear();
      simulate(raw);
      const backup = vi.fn();
      const refusal = await withDdevBackupOverride(handle, live, 'backup', backup);
      expect(refusal).toMatch(/confirm.*live.*database/i);
      expect(warn).toHaveBeenCalledWith(
        { taskId: task, exitCode: 0 },
        expect.stringMatching(/confirm/i),
      );
      expect(refusal).not.toContain(secret);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
      expect(backup).not.toHaveBeenCalled();
      expect(runnerCommands().at(-1)).toContain('rm -f --');
    },
  );

  it('leaves an existing file alone when the override cannot be created', async () => {
    warn.mockClear();
    simulate(effective, 'set -C');
    const backup = vi.fn();
    const refusal = await withDdevBackupOverride(handle, live, 'backup', backup);
    expect(refusal).toMatch(/write.*override/i);
    expect(warn).toHaveBeenCalledWith(
      { taskId: task, exitCode: 2 },
      expect.stringMatching(/write/i),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    expect(backup).not.toHaveBeenCalled();
    expect(runnerCommands()).toHaveLength(1);
  });

  it.each([
    [{ code: 12 }, 12, /describe -j.*failed/i],
    [{ code: 124 }, 124, /describe -j.*timed out/i],
    [{ code: null, killed: true, signal: 'SIGTERM' }, 124, /describe -j.*timed out/i],
  ] as const)(
    'reports a describe failure %j without blaming overrides',
    async (failure, exitCode, reason) => {
      warn.mockClear();
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args.at(-1)?.includes('ddev describe -j'))
          throw Object.assign(new Error('failed'), { ...failure, stderr: secret });
        return docker(bin, args);
      });
      const backup = vi.fn();
      const refusal = await withDdevBackupOverride(handle, live, 'backup', backup);
      expect(refusal).toMatch(reason);
      expect(refusal).not.toContain('overrides');
      expect(warn).toHaveBeenCalledWith({ taskId: task, exitCode }, expect.stringMatching(reason));
      expect(JSON.stringify([refusal, warn.mock.calls])).not.toContain(secret);
      expect(backup).not.toHaveBeenCalled();
      expect(runnerCommands().at(-1)).toContain('rm -f --');
    },
  );

  it('names the retained backup when removal fails', async () => {
    simulate(effective, 'rm -f --');
    const backup = vi.fn();
    const refusal = await withDdevBackupOverride(handle, live, 'saved-db', backup);
    expect(backup).toHaveBeenCalledOnce();
    expect(refusal).toMatch(/remove.*override.*saved-db.*kept/i);
    expect(refusal).not.toContain(secret);
  });

  it.each([
    { ...live, type: 'bad\nname: x' },
    { ...live, version: '10.11.18; exit' },
  ])('rejects invalid live values before writing %j', async (invalid) => {
    await expect(withDdevBackupOverride(handle, invalid, 'backup', vi.fn())).rejects.toThrow(
      /Invalid/,
    );
    expect(h.exec).not.toHaveBeenCalled();
  });
});

it.each([0, 7])(
  'pins the old project through the rename snapshot and removes the override on exit %i',
  async (code) => {
    counting('2');
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (code && args.at(-1)?.includes('ddev snapshot --name='))
        throw Object.assign(new Error('failed'), { code });
      return docker(bin, args);
    });
    await expect(renameProject()).resolves.toMatchObject({ exitCode: code });
    const commands = runnerCommands();
    const write = commands.findIndex(
      (cmd) => cmd.includes(override) && cmd.includes('name: before'),
    );
    const describe = commands.findIndex((cmd) => cmd.includes('ddev describe -j'));
    const start = commands.findIndex((cmd) => cmd.includes('ddev start'));
    const snapshot = commands.findIndex((cmd) => cmd.includes('ddev snapshot --name='));
    const remove = commands.findIndex((cmd) => cmd.includes(override) && cmd.includes('rm -f'));
    const stop = commands.findIndex((cmd) => cmd.includes('stop --unlist'));
    expect(write).toBeGreaterThanOrEqual(0);
    expect(describe).toBeGreaterThan(write);
    expect(start).toBeGreaterThan(describe);
    expect(snapshot).toBeGreaterThan(start);
    expect(remove).toBeGreaterThan(snapshot);
    if (code) expect(stop).toBe(-1);
    else expect(stop).toBeGreaterThan(remove);
  },
);

it('starts a stopped project before counting tables for the rename backup', async () => {
  h.project = 'stopped';
  counting('2');
  await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
  const order = (command: string) => {
    const index = h.exec.mock.calls.findIndex(([, args]) => args.at(-1)?.includes(command));
    return h.exec.mock.invocationCallOrder[index]!;
  };
  const count = h.spawn.mock.invocationCallOrder[0]!;
  expect(order('ddev start')).toBeLessThan(count);
  expect(count).toBeLessThan(order('ddev snapshot --name='));
  expect(runnerCommands().filter((cmd) => cmd.includes('ddev start'))).toHaveLength(2);
});

async function failedRenameStart(stderr: string) {
  counting('2');
  warn.mockClear();
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev start'))
      throw Object.assign(new Error('failed'), { code: 1, stderr });
    return docker(bin, args);
  });
  const result = await renameProject();
  expect(result.exitCode).toBe(1);
  expect(result.output).not.toContain('privateCredential');
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Invalid project setting|privateCredential/);
  const commands = runnerCommands();
  expect(commands.filter((cmd) => cmd.includes('ddev start'))).toHaveLength(1);
  expect(commands.at(-1)).toContain('rm -f --');
  expect(commands.at(-1)).toContain(override);
  expect(h.spawn).not.toHaveBeenCalled();
  expect(ran('ddev snapshot')).toBe(false);
  expect(h.owed).toBeUndefined();
  expect(ran('stop --unlist')).toBe(false);
  return result.output;
}

it('refuses a rename when DDEV finds a database mismatch under the old name', async () => {
  const output = await failedRenameStart(
    'Failed to start before: the configured database type does not match the current actual database.',
  );
  expect(output).toMatch(/project name and the database type or version changed together/i);
  expect(output).toContain('DDEV refused to start the old project');
  expect(output).toMatch(
    /separately.*revert the database change.*07c rename.*then change the database/i,
  );
});

it('refuses a rename with a scrubbed diagnostic for any other old project start failure', async () => {
  const output = await failedRenameStart('password=privateCredential\nInvalid project setting');
  expect(output).toContain(
    'Could not start the old DDEV project before the rename backup. The old project was kept. Retry the step.',
  );
  expect(output).toContain('Invalid project setting');
});

it.each(['later-override', null])(
  'refuses an unconfirmed effective name %s before the snapshot',
  async (name) => {
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) =>
      args.at(-1)?.includes('ddev describe -j')
        ? { stdout: JSON.stringify({ raw: { name }, msg: 'detail'.repeat(150) }), stderr: '' }
        : docker(bin, args),
    );
    warn.mockClear();
    const result = await renameProject();
    expect(result.exitCode).not.toBe(0);
    if (name) expect(result.output).toContain(name);
    expect(result.output).not.toContain('detail');
    expect(ran('ddev start')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      { taskId: task, oldName: 'before', exitCode: 0 },
      expect.any(String),
    );
    expect(ran('ddev snapshot')).toBe(false);
    expect(ran('stop --unlist')).toBe(false);
    expect(runnerCommands().some((cmd) => cmd.includes(override) && cmd.includes('rm -f'))).toBe(
      true,
    );
    expect(h.owed).toBeUndefined();
  },
);

it.each(['name: before', 'ddev describe -j'])(
  'reports scrubbed diagnostics for a failed %s without logging output',
  async (command) => {
    warn.mockClear();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args.at(-1)?.includes(command))
        throw Object.assign(new Error('failed'), {
          code: 12,
          stderr: 'password=privateCredential\nInvalid project setting\n',
        });
      return docker(bin, args);
    });
    const result = await renameProject();
    expect(result.exitCode).toBe(12);
    if (command === 'ddev describe -j') {
      expect(result.output).toMatch(/describe -j.*failed/i);
      expect(result.output).not.toContain('overrides');
    }
    expect(result.output).toContain('Invalid project setting');
    expect(result.output).not.toContain('privateCredential');
    expect(warn).toHaveBeenCalledWith(
      { taskId: task, oldName: 'before', exitCode: 12 },
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /Invalid project setting|privateCredential/,
    );
    expect(ran('ddev snapshot')).toBe(false);
    expect(ran('stop --unlist')).toBe(false);
  },
);

it('refuses a failed override write before snapshotting', async () => {
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('name: before'))
      throw Object.assign(new Error('failed'), { code: 2 });
    return docker(bin, args);
  });
  expect((await renameProject()).exitCode).not.toBe(0);
  expect(ran('ddev snapshot')).toBe(false);
  expect(ran('stop --unlist')).toBe(false);
});

it('keeps the old registration and records no debt if the override cannot be removed', async () => {
  counting('2');
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    const cmd = args.at(-1)!;
    if (cmd.includes(override) && cmd.includes('rm -f'))
      throw Object.assign(new Error('failed'), { code: 8, stderr: 'private output' });
    return docker(bin, args);
  });
  const result = await renameProject();
  expect(result.exitCode).not.toBe(0);
  expect(result.output).not.toContain('private output');
  expect(ran('stop --unlist')).toBe(false);
  expect(h.owed).toBeUndefined();
});

it('refuses an invalid registered name before writing or unlisting', async () => {
  const handle = { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' };
  await expect(ddevSafeRename(handle, 'bad; id', renameDump, { taskId: task })).rejects.toThrow(
    /Invalid/,
  );
  expect(h.exec).not.toHaveBeenCalled();
});

function renameProject(check = 'HAIVE_SNAPSHOT_WRITTEN', checkExitCode = 0) {
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('HAIVE_SNAPSHOT_WRITTEN')) {
      if (checkExitCode)
        throw Object.assign(new Error('private'), { code: checkExitCode, stderr: check });
      return { stdout: check, stderr: '' };
    }
    return docker(bin, args);
  });
  return ddevSafeRename(
    { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' },
    'before',
    renameDump,
    { taskId: task },
  );
}

it.each(['stopped', 'running'])(
  'checks for rename before starting a %s project and still wires the runner',
  async (status) => {
    h.project = status;
    h.direct = false;
    const beforeProjectStart = vi.fn(async () => true);
    const onReady = vi.fn();
    await ensureDdevStarted(task, subpath, { beforeProjectStart, onReady });
    expect(beforeProjectStart).toHaveBeenCalledWith(
      expect.objectContaining({ projectDir: '/repos/user/repo' }),
    );
    expect(beforeProjectStart).toHaveBeenCalledBefore(onReady);
    expect(ran('ddev start')).toBe(false);
  },
);

it.each([true, false])(
  'clears leftover overrides before probing a surviving runner (hook %s)',
  async (hook) => {
    h.direct = false;
    h.project = 'stopped';
    const beforeProjectStart = vi.fn(async () => false);
    await ensureDdevStarted(task, subpath, hook ? { beforeProjectStart } : {});
    const describe = h.exec.mock.calls.findIndex(([, args]) =>
      args.at(-1)?.includes('ddev describe -j'),
    );
    expect(h.remove.mock.calls.map(([, file]) => file).sort()).toEqual([
      backupOverride,
      override,
      '.ddev/config.zz-haive-rename.yaml',
    ]);
    expect(h.remove.mock.invocationCallOrder.at(-1)).toBeLessThan(
      h.exec.mock.invocationCallOrder[describe]!,
    );
    if (hook) expect(h.remove).toHaveBeenCalledBefore(beforeProjectStart);
    expect(ran('ddev start')).toBe(true);
  },
);

it.each([false, true])(
  'logs the cold start failure without command output before retrying (streaming %s)',
  async (streaming) => {
    h.direct = false;
    h.presence = '';
    h.list.mockResolvedValue([]);
    const docker = h.exec.getMockImplementation()!;
    let starts = 0;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === 'run') {
        h.presence = 'running';
        return { stdout: 'runner-id', stderr: '' };
      }
      if (args.at(-1)?.endsWith('ddev start') && ++starts === 1)
        throw Object.assign(new Error('private'), { code: 124, stderr: 'private output' });
      return docker(bin, args);
    });
    if (streaming) {
      h.spawn.mockImplementationOnce(() => {
        const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
        queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from('private output'));
          child.emit('close', null, 'SIGKILL');
        });
        return child;
      });
    }
    await ensureDdevStarted(task, subpath, { onProgress: streaming ? vi.fn() : undefined });
    expect(streaming ? h.spawn.mock.calls.length : starts).toBe(2);
    expect(warn).toHaveBeenCalledWith(
      {
        taskId: task,
        exitCode: streaming ? 1 : 124,
        timedOut: !streaming,
        signal: streaming ? 'SIGKILL' : null,
        errorClass: 'Error',
      },
      'ddev start failed; retrying once',
    );
  },
);

it('clears leftover overrides before the first cold start', async () => {
  h.direct = false;
  h.presence = '';
  h.list.mockResolvedValue([]);
  const leftovers = new Set([backupOverride, override, '.ddev/config.zz-haive-rename.yaml']);
  h.remove.mockImplementation(async (_anchor, file) => leftovers.delete(file));
  const docker = h.exec.getMockImplementation()!;
  const atStart: string[][] = [];
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'run') {
      h.presence = 'running';
      return { stdout: 'runner-id', stderr: '' };
    }
    if (args.at(-1)?.endsWith('ddev start')) atStart.push([...leftovers]);
    return docker(bin, args);
  });
  await ensureDdevStarted(task, subpath);
  expect(atStart).toEqual([[]]);
});

it('does not start a stopped project on a failed registry check', async () => {
  h.project = 'stopped';
  h.direct = false;
  const beforeProjectStart = vi.fn().mockRejectedValue(new Error('registry unreadable'));
  await expect(ensureDdevStarted(task, subpath, { beforeProjectStart })).rejects.toThrow(
    'registry unreadable',
  );
  expect(ran('ddev start')).toBe(false);
});

it('does not lose the name check by joining a concurrent ordinary ensure', async () => {
  h.direct = false;
  const beforeProjectStart = vi.fn(async () => false);
  await Promise.all([
    ensureDdevStarted(task, subpath),
    ensureDdevStarted(task, subpath, { beforeProjectStart }),
  ]);
  expect(beforeProjectStart).toHaveBeenCalledOnce();
});

it('removes just the old generated Traefik files after a verified rename', async () => {
  counting('2');
  await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
  const commands = runnerCommands();
  const cleanup = commands.findIndex((cmd) => cmd.includes('traefik'));
  expect(cleanup).toBeGreaterThan(
    commands.findIndex((cmd) => cmd.includes('ddev snapshot restore')),
  );
  const cmd = commands[cleanup]!;
  expect(cmd).toContain('traefik/certs/before.crt');
  expect(cmd).toContain('traefik/certs/before.key');
  expect(cmd).toContain('traefik/config/before.yaml');
});

it('keeps and logs custom Traefik files beside generated files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'traefik-'));
  const dir = join(root, '.ddev/traefik');
  try {
    await mkdir(join(dir, 'certs'), { recursive: true });
    await mkdir(join(dir, 'config'));
    await writeFile(join(dir, 'certs/before.crt'), '#ddev-generated\ncertificate\n');
    await writeFile(join(dir, 'certs/before.key'), '#ddev-generated-custom\nkey\n');
    await writeFile(join(dir, 'config/before.yaml'), '#custom\n#ddev-generated\n');
    await writeFile(join(dir, 'certs/after.key'), '#ddev-generated\nkey\n');
    counting('2');
    warn.mockClear();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      const cmd = args.at(-1)!;
      if (!cmd.includes('traefik')) return docker(bin, args);
      // Exercise the runner script only against this test's files.
      const result = spawnSync('bash', ['-c', cmd.replaceAll('/repos/user/repo', root)], {
        encoding: 'utf8',
      });
      if (result.status !== 0)
        throw Object.assign(new Error('cleanup failed'), { code: result.status });
      return result;
    });
    await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
    expect(await readdir(join(dir, 'certs'))).toEqual(['after.key', 'before.key']);
    expect(await readdir(join(dir, 'config'))).toEqual(['before.yaml']);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task, oldName: 'before' }),
      expect.stringMatching(/kept.*Traefik/i),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('logs only identifiers and exit code when Traefik cleanup fails', async () => {
  counting('2');
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('traefik'))
      throw Object.assign(new Error('failed'), { code: 9, stderr: 'private output' });
    return docker(bin, args);
  });
  await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
  expect(warn).toHaveBeenCalledWith(
    { taskId: task, oldName: 'before', exitCode: 9 },
    expect.stringMatching(/traefik/i),
  );
  expect(h.owed).toBeUndefined();
});

it('reads the registry inside the lifecycle lock with separate wait and read budgets', async () => {
  const handle = { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' };
  const signal = new AbortController().signal;
  await expect(ddevRegisteredProjectName(handle, { warn }, signal)).resolves.toBeNull();
  const [, args, options] = h.exec.mock.calls.at(-1)!;
  expect(runnerCommands()).toHaveLength(1);
  expect(args.at(-1)).toContain(
    'flock --exclusive --conflict-exit-code 75 --timeout 900 /tmp/haive-ddev-lifecycle.lock ' +
      `timeout --kill-after=10s 15s bash -c '${DDEV_REGISTRY_READ_SCRIPT}'`,
  );
  expect(options.timeout).toBe(930_000);
  expect(options.signal).toBe(signal);
});

it('aborts a cancelled registry read before looking up the runner', async () => {
  const handle = { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' };
  const signal = AbortSignal.abort();
  await expect(ddevRegisteredProjectName(handle, { warn }, signal)).rejects.toBe(signal.reason);
  expect(h.exec).not.toHaveBeenCalled();
});

it.each(['succeeds', 'fails'])(
  'preserves cancellation when the registry exec %s',
  async (result) => {
    const handle = {
      taskId: task,
      container: ddevRunnerName(task),
      projectDir: '/repos/user/repo',
    };
    const stop = new AbortController();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args.at(-1)?.includes('project_list.yaml')) {
        stop.abort();
        if (result === 'fails') throw Object.assign(new Error('failed'), { code: 1 });
      }
      return docker(bin, args);
    });
    const read = ddevRegisteredProjectName(handle, { warn }, stop.signal);
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  },
);

it('refuses a busy registry read even when the unlocked registry would show the old name', async () => {
  const handle = { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' };
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    const command = args.at(-1) ?? '';
    if (command.includes('project_list.yaml')) {
      if (command.includes('flock')) throw Object.assign(new Error('busy'), { code: 75 });
      return { stdout: 'before:\n    approot: /repos/user/repo\n', stderr: '' };
    }
    return docker(bin, args);
  });
  await expect(ddevRegisteredProjectName(handle)).resolves.toBeUndefined();
});

it.each([
  ['registered', { code: 7 }, 'still registered'],
  ['runner deadline', { code: 124 }, 'timed out'],
  ['runner KILL', { code: 137 }, 'interrupted'],
  ['lock conflict', { code: 75 }, 'lifecycle lock'],
  ['unreadable', { code: 7 }, 'could not verify'],
  ['busy registry after client exit', { code: 1 }, 'lifecycle lock'],
  ['killed', { code: null, signal: 'SIGKILL' }, 'interrupted'],
  ['killed with exit code', { code: 7, killed: true }, 'interrupted'],
  ['timed out', { killed: true, signal: 'SIGTERM', code: null }, 'timed out'],
  ['ETIMEDOUT', { code: 'ETIMEDOUT' }, 'timed out'],
  ['killed after unlisting', { code: null, signal: 'SIGKILL' }, 'interrupted'],
] as const)(
  'keeps the backup and explains how to retry a failed unlist (%s)',
  async (state, failure, reason) => {
    counting('2');
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      const command = args.at(-1) ?? '';
      if (command.includes('ddev stop --unlist')) throw Object.assign(new Error('failed'), failure);
      if (command.includes('project_list.yaml')) {
        // A transport failure can leave the nested stop running with the old name still visible.
        if (state === 'busy registry after client exit' && command.includes('flock'))
          throw Object.assign(new Error('busy'), { code: 75 });
        if (state === 'unreadable') throw Object.assign(new Error('failed'), { code: 1 });
        if (state === 'killed after unlisting') return { stdout: '', stderr: '' };
        return { stdout: 'before:\n    approot: /repos/user/repo\n', stderr: '' };
      }
      return docker(bin, args);
    });
    const result = await renameProject();
    expect(result.exitCode).not.toBe(0);
    if (typeof failure.code === 'number') expect(result.exitCode).toBe(failure.code);
    if (failure.code === 124 || failure.code === 137 || failure.code === 75)
      expect(ran('project_list.yaml')).toBe(false);
    expect(ran('ddev snapshot --name=' + renameDump)).toBe(true);
    expect(runnerCommands().filter((cmd) => cmd.includes('ddev start'))).toHaveLength(1);
    expect(ran('ddev snapshot restore')).toBe(false);
    expect(ran('snapshot --cleanup')).toBe(false);
    expect(h.owed).toBe(state === 'registered' ? undefined : renameDump);
    expect(h.settle).toHaveBeenCalledTimes(state === 'registered' ? 1 : 0);
    expect(result.output).toContain('stop --unlist before');
    expect(result.output).toContain(reason);
    const backup = `Snapshot "${renameDump}" was kept in .ddev/db_snapshots/`;
    if (state === 'registered') {
      expect(result.output).toContain(`${backup}. Retry the rename.`);
    } else if (state === 'busy registry after client exit') {
      expect(ran('project_list.yaml')).toBe(true);
      expect(result.output).toContain(
        `${backup} and is still owed to the new name. Retry the step`,
      );
      expect(result.output).not.toMatch(/still registered|Discard/);
    } else {
      expect(result.output).toContain(
        `${backup} and is still owed to the new name. Retry the step and follow the choices it names. ` +
          'Confirm Discard rename restore only if the Retry says the old project is still registered in DDEV; ' +
          'otherwise choose Rebuild DDEV, which restores the snapshot.',
      );
      expect(result.output).not.toContain('Retry the rename.');
    }
  },
);

it('offers Retry without claiming a backup when unlisting fails with db omitted', async () => {
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    const command = args.at(-1) ?? '';
    if (command.includes('configyaml')) return { stdout: omitted, stderr: '' };
    if (command.includes('ddev stop --unlist'))
      throw Object.assign(new Error('failed'), { code: 7 });
    if (command.includes('project_list.yaml'))
      return { stdout: 'before:\n    approot: /repos/user/repo\n', stderr: '' };
    return docker(bin, args);
  });
  const result = await renameProject();
  expect(result.exitCode).toBe(7);
  expect(result.output).toContain('Retry the rename.');
  expect(result.output).not.toContain(renameDump);
  expect(ran('ddev snapshot')).toBe(false);
  expect(h.settle).not.toHaveBeenCalled();
});

it('identifies the old project without command output when unlisting fails', async () => {
  counting('2');
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev stop --unlist'))
      throw Object.assign(new Error('failed'), { code: 7, stderr: 'private output' });
    return docker(bin, args);
  });
  await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
  expect(ran('project_list.yaml')).toBe(true);
  expect(ran('ddev snapshot restore ' + renameDump)).toBe(true);
  expect(warn).toHaveBeenCalledWith(
    { taskId: task, oldName: 'before', exitCode: 7 },
    'ddev stop --unlist non-zero (continuing to start under the new name)',
  );
});

it('restores over post-start tables during a rename', async () => {
  counting('2');
  await expect(renameProject()).resolves.toMatchObject({ exitCode: 0 });
  expect(h.locked).toHaveBeenCalledOnce();
  expect(ran('ddev snapshot restore ' + renameDump)).toBe(true);
  expect(h.owed).toBeUndefined();
});

it('does not replay the rename if its obligation settled before authorization', async () => {
  counting('2');
  h.locked.mockImplementationOnce(() => {
    h.owed = undefined;
  });
  await renameProject();
  expect(ran('ddev snapshot restore')).toBe(false);
  expect(ran('--cleanup')).toBe(false);
});

it.each(['rename', 'pickup'])('cleans only a settled rename snapshot after %s', async (mode) => {
  const name = renameDump;
  countAfterDispatch('2');
  if (mode === 'rename') {
    await renameProject();
  } else {
    h.owed = name;

    await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  }
  const i = h.exec.mock.calls.findIndex(([, args]) =>
    args.at(-1)?.includes(`snapshot --cleanup --name='${name}' --yes`),
  );
  expect(h.settle).toHaveBeenCalledOnce();
  expect(i).toBeGreaterThanOrEqual(0);
  expect(h.exec.mock.invocationCallOrder[i]).toBeGreaterThan(h.settle.mock.invocationCallOrder[0]!);
});

async function renameWithRestoreError(code: number, stderr: string) {
  counting('0');
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    const command = args.at(-1)!;
    if (command.includes('HAIVE_SNAPSHOT_WRITTEN'))
      return { stdout: 'HAIVE_SNAPSHOT_WRITTEN', stderr: '' };
    if (command.includes('ddev snapshot restore saved'))
      throw Object.assign(new Error('restore failed'), { code, stderr });
    return docker(bin, args);
  });
  const result = await ddevSafeRename(
    { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' },
    'before',
    'saved',
    { taskId: task },
  );
  expect(runnerCommands().filter((cmd) => cmd.includes('ddev start'))).toHaveLength(2);
  expect(ran('ddev snapshot restore saved')).toBe(true);
  expect(ran('traefik')).toBe(false);
  expect(result).toMatchObject({ exitCode: code, restoreFailed: true });
  expect(result.output).toContain('.ddev/db_snapshots/');
  expect(result.output).toContain('saved');
  expect(result.output).toMatch(
    /Retry restores only into an empty database.*Rebuild DDEV.*discard.*import a database/i,
  );
  expect(h.owed).toBe('saved');
  expect(h.started).toBe(false);
  expect(h.settle).not.toHaveBeenCalled();
  expect(ran('--cleanup')).toBe(false);
  return result.output;
}

it('explains a rename restore failure with a scrubbed tail and keeps the snapshot owed', async () => {
  const output = await renameWithRestoreError(
    42,
    `early output\n${'x'.repeat(1600)}\npassword=privateCredential\nCannot read /private/backup.sql\nDisk full`,
  );
  expect(output).toMatch(/restore.*failed.*42/i);
  expect(warn).toHaveBeenCalledWith(
    { taskId: task, snapshotName: 'saved', exitCode: 42 },
    'ddev snapshot restore after rename non-zero',
  );
  expect(output).toContain('Disk full');
  expect(output).not.toMatch(/early output|privateCredential|\/private/);
});

it('withholds NUL-split credentials but keeps nearby restore errors', async () => {
  const secret = randomBytes(32).toString('hex');
  const output = await renameWithRestoreError(
    1,
    'DB_PASSWORD\0=' + secret + '\nbefore\0after\nDisk full',
  );
  expect(output.includes(secret)).toBe(false);
  expect(output).toContain('before[NUL]after');
  expect(output).toContain('Disk full');
});

it('reports rename restore lock contention separately and keeps the snapshot owed', async () => {
  const output = await renameWithRestoreError(75, '');
  expect(output).toMatch(/another DDEV operation is running.*Retry/i);
  expect(output).not.toMatch(/restore failed/i);
});

it.each([
  ['HAIVE_SNAPSHOT_DDEV_LINK', /\.ddev.*symbolic link/i],
  ['HAIVE_SNAPSHOT_DIRECTORY_LINK', /db_snapshots.*symbolic link/i],
  ['HAIVE_SNAPSHOT_LIMIT', /more than 1,024 entries/i],
] as const)('explains why rename cannot check a backup (%s)', async (marker, reason) => {
  counting('2');
  const result = await renameProject(marker);
  expect(result.exitCode).not.toBe(0);
  expect(result.output).toMatch(reason);
  expect(result.output).not.toMatch(/Retry|HAIVE_SNAPSHOT|\//i);
  expect(ran('stop --unlist')).toBe(false);
  expect(h.owed).toBeUndefined();
});

it.each([
  ['HAIVE_SNAPSHOT_UNREADABLE', 0, true],
  ['private probe output', 125, false],
] as const)(
  'logs only the rename backup check status (%s, exit %i, unreadable %s)',
  async (output, checkExitCode, unreadable) => {
    warn.mockClear();
    counting('2');
    await renameProject(output, checkExitCode);
    expect(warn).toHaveBeenCalledWith(
      {
        taskId: task,
        oldName: 'before',
        snapshotName: renameDump,
        exitCode: 0,
        checkExitCode,
        unreadable,
      },
      'DDEV snapshot failed before rename',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
  },
);

it('keeps the old project when the ddev user cannot read the rename backup', async () => {
  counting('2');
  const result = await renameProject('HAIVE_SNAPSHOT_UNREADABLE');
  expect(result.exitCode).not.toBe(0);
  expect(result.output).toMatch(/ddev user cannot read.*old project was kept/i);
  expect(result.output).toContain(`Backup ${renameDump} was kept.`);
  expect(result.output).toMatch(/permissions.*ddev user.*read.*Retry.*fresh/i);
  expect(result.output).not.toMatch(/\/|HAIVE_SNAPSHOT/);
  expect(ran('stop --unlist')).toBe(false);
  expect(h.owed).toBeUndefined();
});

it('keeps the original registration if snapshot exited zero without writing a backup', async () => {
  const result = await ddevSafeRename(
    { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' },
    'before',
    'missing',
    { taskId: task },
  );
  expect(result.exitCode).not.toBe(0);
  expect(warn).toHaveBeenCalledWith(
    {
      taskId: task,
      oldName: 'before',
      snapshotName: 'missing',
      exitCode: 0,
      checkExitCode: 0,
      unreadable: false,
    },
    'DDEV snapshot failed before rename',
  );
  expect(ran('stop --unlist')).toBe(false);
  expect(runnerCommands().filter((cmd) => cmd.includes('ddev start'))).toHaveLength(1);
});

const bindFailure = 'Bind for 127.0.0.1:32768 failed: port is already allocated';

function exitedRunner(fault = '') {
  h.acquire.mockClear();
  h.checkout = fault !== 'checkout';
  h.presence = 'exited';
  h.direct = false;
  h.owed = 'saved';
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'ps' && fault === 'changed' && h.presence === 'running')
      return { stdout: `running|replacement-id|${task}` };
    if (args[0] === 'ps' && fault === 'owner') return { stdout: 'exited|runner-id|progress-other' };
    if (args[0] === 'inspect' && args.length === 2) {
      expect(args[1]).toBe('runner-id');
      if (fault === 'inspect') throw new Error('docker inspect failed');
      return {
        stdout: JSON.stringify([
          {
            Id: 'runner-id',
            State: { Status: fault === 'dead' ? 'dead' : 'exited' },
            Config: {
              Labels: {
                'haive.task.id': fault === 'task' ? 'progress-other' : task,
                [INSTALL_LABEL]: fault === 'install' ? installId() + '-other' : installId(),
                [RUNNER_SUBPATH_LABEL]: fault === 'label' ? 'other' : subpath,
                [RUNNER_MOUNTS_LABEL]: fault === 'version' ? 'older' : RUNNER_MOUNTS_VERSION,
              },
            },
            HostConfig: {
              Mounts: [
                {
                  Type: 'volume',
                  Source: volumeName(SHARED_VOLUME.repos),
                  Target: '/repos/' + subpath,
                  VolumeOptions: { Subpath: fault === 'mount' ? 'other' : subpath },
                },
              ],
            },
          },
        ]),
      };
    }
    if (args[0] === 'start') {
      if (fault === 'start') throw new Error('docker start failed');
      if (fault === 'port')
        throw Object.assign(new Error('docker start failed'), {
          stderr: 'Error response from daemon:\n' + bindFailure,
        });
      h.presence = 'running';
    }
    if (args.at(-1) === 'info' && fault === 'timeout') throw new Error('not ready');
    return docker(bin, args);
  });
}

it.each(['0', '4'])(
  'resumes an exited runner by ID before checking its %s tables',
  async (tables) => {
    exitedRunner();
    countAfterDispatch('3');
    counting(tables);
    const boot = ensureDdevStarted(task, subpath);
    if (tables === '0') await expect(boot).resolves.toMatchObject({ taskId: task });
    else await expect(boot).rejects.toMatchObject({ reason: 'restore_failed' });
    const calls = h.exec.mock.calls.map(([, args]) => args);
    expect(calls).toContainEqual(['start', 'runner-id']);
    expect(h.down).toHaveBeenCalledExactlyOnceWith(ddevRunnerName(task));
    expect(h.acquire).toHaveBeenCalledWith(task, 'ddev', expect.any(Function), expect.anything());
    const ready = calls.findIndex((args) => args.at(-1) === 'info');
    expect(calls[ready]).toEqual(['exec', 'runner-id', 'docker', 'info']);
    expect(ready).toBeGreaterThan(verbs().indexOf('start'));
    expect(ready).toBeLessThan(calls.findIndex((args) => args.at(-1).includes('ddev describe')));
    expect(ran('ddev snapshot restore saved')).toBe(tables === '0');
    expect(h.owed).toBe(tables === '0' ? undefined : 'saved');
    expect(verbs()).not.toContain('rm');
    expect(verbs()).not.toContain('run');
  },
);

it.each([false, true])(
  'keeps only a real restore owed after the runner died with four tables (probeOnly %s)',
  async (probeOnly) => {
    exitedRunner();
    h.started = true;
    h.probeOnly = probeOnly;
    counting('4');

    const boot = ensureDdevStarted(task, subpath);
    if (probeOnly) await expect(boot).resolves.toMatchObject({ taskId: task });
    else await expect(boot).rejects.toMatchObject({ reason: 'restore_failed' });

    expect(verbs()).toContain('start');
    expect(h.settle).not.toHaveBeenCalled();
    expect(ran('ddev snapshot restore')).toBe(false);
    expect(h.started).toBe(false);
    expect(h.owed).toBe(probeOnly ? undefined : 'saved');
  },
);

it.each(['inspect', 'start'])(
  'protects the retained Docker %s error during resume',
  async (verb) => {
    exitedRunner();
    const output = randomBytes(16).toString('hex');
    const cause = Object.assign(new Error(output), { stderr: output, code: 125 });
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      // The earlier formatted inspection decides whether to attempt a resume.
      if (args[0] === verb && args.length === 2) throw cause;
      return docker(bin, args);
    });
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevRunnerStartError);
    expect((error as Error).cause).toBe(cause);
    expect((error as Error).message).toContain(output);
    expect(JSON.stringify([serializeError(error), serializeError(cause)])).not.toContain(output);
    expect(serializeError(error)).toMatchObject({ type: 'DdevRunnerStartError', code: 125 });
    expect(serializeError(cause)).toEqual({ type: 'Error', code: 125 });
    expect(bootFailureDetails(error)).toMatchObject({
      reason: 'ddev_resume_failed',
      container: expect.any(String),
      exitCode: 125,
    });
  },
);

it('clears the interrupted attempt before starting the runner even if start fails', async () => {
  exitedRunner('start');
  h.started = true;
  await expect(ensureDdevStarted(task, subpath)).rejects.toThrow();
  expect(verbs()).toContain('start');
  expect(h.started).toBe(false);
  expect(h.owed).toBe('saved');
});

it.each(['oweDatabaseRestore', 'recordDatabaseProbeMiss'] as const)(
  'reports a resume write failure in %s before starting the runner',
  async (write) => {
    exitedRunner();
    h.started = true;
    h.probeOnly = write === 'recordDatabaseProbeMiss';
    const cause = Object.assign(new Error('failed query with private values'), {
      params: ['private'],
      code: '08006',
    });
    vi.spyOn(restores, write).mockRejectedValueOnce(cause);
    const error = await ensureDdevStarted(task, subpath).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DdevRunnerStartError);
    expect(error).toMatchObject({ message: expect.stringContaining('Database operation failed') });
    expect((error as Error).cause).toBe(cause);
    expect(serializeError(error)).toEqual({ type: 'DdevRunnerStartError', code: '08006' });
    expect(verbs()).not.toContain('start');
    expect(h.started).toBe(true);
  },
);

it.each(['timeout', 'port', 'dockerd down', 'inspect', 'start', 'changed'])(
  'reports a resume %s as a runner start failure',
  async (fault) => {
    vi.useFakeTimers();
    exitedRunner(fault);
    if (fault === 'dockerd down') {
      h.project = 'stopped';
      h.dockerd = 'down';
    }
    const failure = ensureDdevStarted(task, subpath).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error = await failure;
    expect(error).toBeInstanceOf(DdevRunnerStartError);
    expect(error).toMatchObject({
      bootDetails: { reason: 'ddev_resume_failed', container: expect.any(String) },
    });
    expect(error).toMatchObject({ message: expect.stringMatching(/runner was kept.*Retry/) });
    if (fault === 'changed')
      expect((error as Error).message).toContain('Runner changed during restart');
    // The message carries Docker output for the person; logs keep only its type and code.
    expect(LOG_DETAILS_ONLY in (error as Error)).toBe(true);
    expect(verbs().filter((verb) => verb === 'start')).toHaveLength(fault === 'inspect' ? 0 : 1);
    expect(verbs()).not.toContain('rm');
    expect(h.owed).toBe('saved');
  },
);

it.each([
  [bindFailure, DdevRunnerStartError],
  ['Bind for 127.0.0.1:56101 failed: port is already allocated', DdevRunnerStartError],
  ['Bind for 127.0.0.1:8080 failed: port is already allocated', Error],
  ['Invalid project configuration in .ddev/config.yaml', Error],
  ['Project hook failed: ' + randomBytes(16).toString('hex'), Error],
  ['Project hook failed: address already in use', Error],
] as const)('classifies a DDEV start failure after resume (%s)', async (stderr, expected) => {
  exitedRunner();
  h.project = 'stopped';
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.endsWith('ddev start'))
      throw Object.assign(new Error('ddev start failed'), { code: 1, stderr });
    return docker(bin, args);
  });
  const error = await ensureDdevStarted(task, subpath).catch((cause: Error) => cause);
  expect(error.constructor).toBe(expected);
  expect(error).toMatchObject({ message: expect.stringContaining(stderr) });
  expect(error).toMatchObject({
    bootDetails: { reason: 'ddev_start_failed', container: expect.any(String), exitCode: 1 },
  });
  expect(serializeError(error)).toEqual({ type: expected.name });
  expect(h.exec.mock.calls.filter(([, args]) => args.at(-1)?.endsWith('ddev start'))).toHaveLength(
    1,
  );
  expect(verbs()).not.toContain('rm');
  expect(h.owed).toBe('saved');
});

// The initial listing passes. Each mismatch is in the full inspection by immutable ID.
it.each(['task', 'install', 'version', 'label', 'mount', 'checkout', 'dead'])(
  'preserves a foreign-runner refusal on a resume %s mismatch',
  async (fault) => {
    exitedRunner(fault);
    const failure = ensureDdevStarted(task, subpath);
    await expect(failure).rejects.toBeInstanceOf(DdevRestoreRefused);
    await expect(failure).rejects.toMatchObject({ reason: 'foreign-runner' });
    await expect(failure).rejects.toThrow(/Rebuild DDEV/);
    const error = await failure.catch((cause: unknown) => cause);
    const hint = 'Retry first. Rebuild DDEV discards later changes.';
    expect(bootFailureReason(error, ACCESS_FAILURE_REASON_MAX)).toBe(
      'Could not resume the exited DDEV runner. Cannot verify the exited runner and its workspace. The runner was kept. ' +
        hint,
    );
    expect(bootFailureReason(error)).toContain(hint);
    expect(h.exec.mock.calls.map(([, args]) => args)).toContainEqual(['inspect', 'runner-id']);
    expect(verbs()).not.toContain('start');
    expect(verbs()).not.toContain('rm');
    expect(h.owed).toBe('saved');
  },
);

it.each(['owner', 'start', 'timeout', 'changed'])(
  'keeps an exited runner on %s failure without falling back to replacement',
  async (fault) => {
    vi.useFakeTimers();
    exitedRunner(fault);
    const failed = expect(ensureDdevStarted(task, subpath)).rejects.toThrow(
      /Rebuild DDEV|collision/,
    );
    await vi.runAllTimersAsync();
    await failed;
    expect(verbs().includes('start')).toBe(['start', 'timeout', 'changed'].includes(fault));
    if (fault === 'timeout')
      expect(h.exec.mock.calls.filter(([, args]) => args.at(-1) === 'info')).toHaveLength(60);
    expect(verbs()).not.toContain('rm');
    expect(verbs()).not.toContain('run');
    expect(h.owed).toBe('saved');
    expect(h.spawn).not.toHaveBeenCalled();
  },
);

it.each(['new', 'existing'])(
  'attributes runner checkout identity failure to Haive (%s)',
  async (kind) => {
    const cause = Object.assign(new Error('Checkout identity unavailable'), { code: 'EIO' });
    if (kind === 'new') {
      h.presence = '';
      vi.mocked(checkoutIdentity).mockRejectedValueOnce(cause);
    } else vi.mocked(runnerCheckoutMatches).mockRejectedValueOnce(cause);

    await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
      constructor: DdevRunnerStartError,
      cause,
      message: cause.message,
    });
    expect(verbs()).not.toContain('rm');
    expect(verbs()).not.toContain('run');
  },
);

it('preserves a retryable probe error during resume', async () => {
  exitedRunner();
  const error = new RunnerProbeError('runner-id', new Error('inspect timed out'));
  vi.mocked(runnerCheckoutMatches).mockRejectedValueOnce(error);

  await expect(ensureDdevStarted(task, subpath)).rejects.toBe(error);
  expect(verbs()).not.toContain('start');
  expect(verbs()).not.toContain('rm');
});

it('explains a start failure and recommends Retry before a destructive rebuild', async () => {
  exitedRunner('start');
  await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(
    /docker start failed.*Retry.*Rebuild DDEV.*later changes/i,
  );
});

it('never gives cancellation ownership of the resumed runner', async () => {
  exitedRunner();
  const stop = new AbortController();
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    const reply = await docker(bin, args);
    if (args[0] === 'start') stop.abort();
    return reply;
  });
  await expect(ensureDdevStarted(task, subpath, { signal: stop.signal })).rejects.toBeInstanceOf(
    DdevBootAbortedError,
  );
  expect(verbs()).toContain('start');
  expect(verbs()).not.toContain('rm');
  expect(h.owed).toBe('saved');
});

it('can discard a never-started container left by a port collision', async () => {
  h.presence = 'created';
  h.owed = 'saved';
  await expect(ensureDdevStarted(task, subpath)).rejects.toHaveProperty('cause', reached);
  expect(verbs()).toContain('rm');
});

it('rechecks the container at a cold boot name conflict', async () => {
  h.presence = '';
  h.owed = 'saved';
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'run') {
      h.presence = 'exited';
      throw new Error('name already in use');
    }
    return docker(bin, args);
  });
  const result = ensureDdevStarted(task, subpath);
  await expect(result).rejects.toThrow(/Rebuild DDEV/);
  await expect(result).rejects.toMatchObject({
    constructor: DdevRunnerStartError,
    message: await keepDdevDatabase(task),
  });
  expect(h.presence).toBe('exited');
});

it.each(['3', null])(
  'keeps a stale checkout before stop with %s tables and an owed restore',
  async (tables) => {
    h.checkout = false;
    h.owed = 'saved';
    counting(tables);
    await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(/Rebuild DDEV/);
    expect(verbs()).not.toContain('stop');
    expect(verbs()).not.toContain('rm');
    await expect(retireDdevRunner(task, subpath, remove)).rejects.toThrow(/Rebuild DDEV/);
    expect(verbs()).not.toContain('rm');
  },
);

it('ignores an unpublished Keep slot when verifying an empty warm start', async () => {
  h.direct = false;
  h.project = 'stopped';
  h.snapshot = `haive-access-${task}-live-1cd6f159-cf02-4881-8c56-b5baf39e7a1a-0-mysql.gz`;
  h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
  counting('0');
  await expect(ensureDdevStarted(task, subpath)).resolves.toMatchObject({ taskId: task });
  expect(ran('ddev snapshot restore haive-access-')).toBe(false);
});

it('restores and verifies an empty database after repairing a warm version constraint', async () => {
  h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
  h.direct = false;
  h.project = 'stopped';
  h.owed = 'saved';
  counting('0');
  const docker = h.exec.getMockImplementation()!;
  let starts = 0;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.endsWith('ddev start') && ++starts === 1)
      throw Object.assign(new Error('rejected'), { code: 1, stderr: 'ddev_version_constraint' });
    return docker(bin, args);
  });
  await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(/database is empty/);
  expect(h.owed).toBe('saved');
  expect(h.settle).not.toHaveBeenCalled();
  expect(starts).toBe(2);
  expect(ran('ddev snapshot restore saved')).toBe(true);
  expect(h.spawn).toHaveBeenCalledTimes(3);
});

function completedRestore() {
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.includes('flock') && args.join(' ').includes('haive-restore-completed')) {
      expect(args).toContain('runner-id');
      expect(args).toContain('-n');
      return { stdout: 'receipt saved\n', stderr: '' };
    }
    return docker(bin, args);
  });
}

it.each(['CLI', 'serving', 'warm'])(
  'replays a completed restore over an empty database at %s pickup',
  async (mode) => {
    h.direct = false;
    h.project = mode === 'warm' ? 'stopped' : 'running';
    h.owed = 'saved';
    h.started = true;
    // Warm recovery must repopulate the lost database. The other paths accept an empty snapshot.
    countAfterDispatch(mode === 'warm' ? '3' : '0');
    completedRestore();
    if (mode === 'CLI')
      await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
    else await ensureDdevStarted(task, subpath);
    expect(ran('ddev snapshot restore saved')).toBe(true);
    expect(h.locked).toHaveBeenCalledOnce();
    expect(h.settle).toHaveBeenCalledOnce();
    expect(h.owed).toBeUndefined();
  },
);

it.each(['CLI', 'serving', 'warm', 'access'])(
  'settles a completed restore after worker death at %s pickup without replay',
  async (mode) => {
    h.direct = false;
    h.project = mode === 'warm' ? 'stopped' : 'running';
    h.owed = 'saved';
    h.started = true;
    counting('3');
    completedRestore();
    if (mode === 'CLI')
      await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
    else if (mode === 'access')
      expect(
        await ddevHoldsUnrestoredWork(
          { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' },
          task,
        ),
      ).toBe(false);
    else await ensureDdevStarted(task, subpath);
    expect(h.owed).toBeUndefined();
    expect(h.settle).toHaveBeenCalledOnce();
    expect(ran('ddev snapshot restore')).toBe(false);
    expect(verbs()).not.toContain('rm');
  },
);

it.each(['CLI', 'serving', 'warm'])(
  'keeps an interrupted restore with tables owed at %s pickup',
  async (mode) => {
    h.direct = false;
    h.project = mode === 'warm' ? 'stopped' : 'running';
    h.owed = 'saved';
    h.started = true;
    counting('3');
    if (mode === 'CLI')
      await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
    else
      await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
        reason: 'restore_failed',
      });
    expect(h.settle).not.toHaveBeenCalled();
    expect(h.owed).toBe('saved');
    expect(ran('ddev snapshot restore')).toBe(false);
    expect(verbs()).not.toContain('rm');
  },
);

it.each(['stop during start', 'stop during restore', 'restore failure'])(
  'removes only the new runner with a restore owed on %s',
  async (phase) => {
    h.presence = '';
    h.owed = 'saved';
    counting(phase === 'restore failure' ? '3' : null);
    const stop = new AbortController();
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args[0] === 'run') {
        h.presence = 'running';
        return { stdout: 'new-id', stderr: '' };
      }
      const command = args.at(-1) ?? '';
      if (args.includes('flock') && args.includes('-n'))
        throw Object.assign(new Error('busy'), { code: 75 });
      if (command.endsWith('ddev start') && phase === 'stop during start') stop.abort();
      if (command.includes('ddev snapshot restore saved')) {
        if (phase === 'stop during restore') stop.abort();
        throw Object.assign(new Error('restore failed'), { code: 1 });
      }
      return docker(bin, args);
    });
    await expect(ensureDdevStarted(task, subpath, { signal: stop.signal })).rejects.toBeInstanceOf(
      phase === 'restore failure' ? DdevSnapshotRestoreError : DdevBootAbortedError,
    );
    expect(h.owed).toBe('saved');
    expect(
      h.exec.mock.calls.filter(([, args]) => args[0] === 'rm').map(([, args]) => args),
    ).toEqual([['rm', '-f', '-v', 'new-id']]);
    expect(h.down).toHaveBeenCalledWith(ddevRunnerName(task));
    expect(h.down.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      h.exec.mock.invocationCallOrder[h.exec.mock.calls.findIndex(([, args]) => args[0] === 'rm')]!,
    );
  },
);

it('keeps outdated mounts when only the access check sees partial tables', async () => {
  h.owed = 'saved';
  h.started = true;
  h.mounts = 'older';
  // Neither client could count during reuse. The access check gets the first readable count.
  const snapshot = h.spawn.getMockImplementation()!;
  const unreadable = counting(null).getMockImplementation()!;
  const populated = counting('4').getMockImplementation()!;
  h.spawn
    .mockImplementation(snapshot)
    .mockImplementationOnce(unreadable)
    .mockImplementationOnce(unreadable)
    .mockImplementationOnce(populated);

  await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(/Rebuild DDEV/);
  expect(h.settle).not.toHaveBeenCalled();
  expect(h.owed).toBe('saved');
  expect(saves()).toHaveLength(0);
  expect(verbs()).not.toContain('rm');
});

it.each(['settled', 'populated', 'unknown', 'replaced'])(
  'rechecks the obligation and table count under the restore lock (%s)',
  async (change) => {
    h.owed = renameDump;
    counting('0');
    h.locked.mockImplementationOnce(() => {
      if (change === 'settled') h.owed = undefined;
      else if (change === 'replaced') h.owed = 'another-snapshot';
      else counting(change === 'populated' ? '4' : null);
    });
    const result = restoreEmptyDdevDatabase(
      { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' },
      task,
    );
    if (change === 'settled') await result;
    else if (change === 'replaced')
      await expect(result).rejects.toThrow(/changed to another-snapshot/);
    else await expect(result).rejects.toThrow(/tables/);
    if (change !== 'settled') {
      expect(serializeError(await result.catch((error) => error))).toEqual({
        type: 'DdevSnapshotRestoreError',
        code:
          change === 'replaced' ? 'restore_changed_under_lock' : 'database_not_empty_or_unknown',
      });
    }
    expect(h.locked).toHaveBeenCalledOnce();
    expect(ran('ddev snapshot restore')).toBe(false);
    expect(h.settle).not.toHaveBeenCalled();
    expect(h.started).toBe(false);
  },
);

it.each(['named', 'unnamed', 'probe-only'])(
  'reacquires the lock and authorizes again after apt pin repair (%s)',
  async (receipt) => {
    h.owed = 'saved';
    if (receipt === 'unnamed') h.owed = null;
    h.probeOnly = receipt === 'probe-only';
    if (receipt !== 'named') {
      h.list.mockResolvedValueOnce([{ name: h.snapshot }]);
      h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
    }
    h.aptPin = true;
    countAfterDispatch('3');
    const docker = h.exec.getMockImplementation()!;
    let attempts = 0;
    h.exec.mockImplementation(async (bin: string, args: string[]) => {
      if (args.at(-1)?.includes('ddev snapshot restore') && ++attempts === 1)
        throw Object.assign(new Error('build failed'), {
          code: 1,
          stderr: "E: Version '1.2' for 'foo' was not found",
        });
      return docker(bin, args);
    });
    await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
    expect(attempts).toBe(2);
    expect(h.locked).toHaveBeenCalledTimes(2);
    expect(h.settle).toHaveBeenCalledOnce();
  },
);

it.each(['cold', 'replay'])(
  'records proof for worker death only on a successful %s restore under flock',
  async (mode) => {
    h.owed = 'saved';
    countAfterDispatch('3');
    if (mode === 'cold') {
      await restoreLatestSnapshot(
        { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' },
        task,
      );
    } else await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
    const sent = h.exec.mock.calls
      .map(([, args]) => String(args.at(-1)))
      .find((cmd) => cmd.includes('ddev snapshot restore saved'))!;
    const script = sent
      .replace("cd '/repos/user/repo'", 'true')
      .replace('/tmp/haive-ddev-lifecycle.lock', 'lifecycle.lock')
      .replaceAll('/tmp/haive-restore-completed', 'completed')
      .replace('ddev snapshot restore saved', 'bash -c "exit $RESULT"');
    expect(script).not.toContain('ddev snapshot restore');
    const cwd = await mkdtemp(join(tmpdir(), 'restore-proof-'));
    try {
      const run = (status: number) =>
        spawnSync('bash', ['-c', script], {
          cwd,
          input: 'restore receipt\n',
          encoding: 'utf8',
          timeout: 2000,
          env: { RESULT: String(status) },
        });
      // A file where the snapshots directory should be must stop dispatch.
      await writeFile(join(cwd, '.ddev'), 'invalid');
      expect(run(0)).toMatchObject({ status: 1, stdout: 'RHAIVE_PREPARE_FAILED' });
      await rm(join(cwd, '.ddev'));
      expect(run(7).status).toBe(7);
      expect(await readdir(cwd)).not.toContain('completed');
      expect(run(0).status).toBe(0);
      expect(await readFile(join(cwd, 'completed'), 'utf8')).toBe('receipt saved\n');
      // Recover with just the committed start and the surviving runner's file.
      h.owed = 'saved';
      h.started = true;
      h.settle.mockClear();
      counting('3');
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (!args.includes('flock')) return docker(bin, args);
        const probe = args
          .slice(args.indexOf('flock') + 1)
          .map((arg) =>
            arg
              .replace('/tmp/haive-ddev-lifecycle.lock', 'lifecycle.lock')
              .replaceAll('/tmp/haive-restore-completed', 'completed'),
          );
        const result = spawnSync('flock', probe, { cwd, encoding: 'utf8', timeout: 2000 });
        if (result.status !== 0)
          throw Object.assign(new Error('probe failed'), { code: result.status });
        return result;
      });
      await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
      expect(h.settle).toHaveBeenCalledOnce();
      expect(h.owed).toBeUndefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

it('holds the real lifecycle flock through authorization and dispatch, refusing EOF', async () => {
  h.owed = 'saved';
  countAfterDispatch('3');
  await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  const sent = h.exec.mock.calls
    .map(([, args]) => String(args.at(-1)))
    .find((cmd) => cmd.includes('ddev snapshot restore saved'))!;
  // Replace DDEV with a competing lock attempt at the exact dispatch point.
  const script = sent
    .replace("cd '/repos/user/repo'", 'true')
    .replace('/tmp/haive-ddev-lifecycle.lock', 'lifecycle.lock')
    .replaceAll('/tmp/haive-restore-completed', 'completed')
    .replace('ddev snapshot restore saved', 'flock -n --conflict-exit-code 75 lifecycle.lock true');
  expect(script).not.toContain('ddev snapshot restore');
  const cwd = await mkdtemp(join(tmpdir(), 'restore-lock-'));
  try {
    const run = (input: string) =>
      spawnSync('bash', ['-c', script], { cwd, input, encoding: 'utf8', timeout: 2000 });
    expect(run('')).toMatchObject({ status: 1, stdout: 'R' });
    expect(run('restore receipt\n')).toMatchObject({ status: 75, stdout: 'R' });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it.each(['0', '3', null])(
  'checks a re-enabled replacement before reaping or removing it (tables %s)',
  async (tables) => {
    counting(tables);
    const { RuntimeRunnerReaper } = await import('./runtime-runner-reaper.js');
    const { getDb } = await import('../db.js');
    h.detachedVolume = 'first';
    h.owed = renameDump;
    h.task = { status: 'failed' };
    const docker = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (bin: string, args: string[]) =>
      args.at(-2)?.includes('/var/lib/docker')
        ? { stdout: args.at(-1), stderr: '' }
        : docker(bin, args),
    );
    const reaper = new RuntimeRunnerReaper({ db: getDb() });
    vi.spyOn(configService, 'getNumber').mockResolvedValue(1);
    vi.spyOn(reaper, 'listRunnerContainers').mockResolvedValue(
      ['first', 'replacement'].map((id) => ({
        id,
        taskId: task,
        install: installId(),
        running: true,
        ddev: true,
        startedAtMs: Date.now() - 120_000,
      })),
    );
    const reap = vi
      .spyOn(reaper as unknown as { reap(c: { id: string }): Promise<boolean> }, 'reap')
      .mockResolvedValue(true);
    const result = await reaper.sweep();
    if (tables === '0') {
      expect(result).toEqual({ scanned: 2, reaped: 1 });
      expect(reap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'replacement' }));
    } else {
      expect.soft(result).toEqual({ scanned: 2, reaped: 0 });
      expect.soft(reap).not.toHaveBeenCalled();
      expect.soft(await ddevHoldsUnrestoredWork('replacement', task)).toBe(true);
      await expect(ensureDdevStarted(task, subpath)).rejects.toMatchObject({
        reason: 'restore_failed',
      });
      expect(h.exec.mock.calls.filter(([, args]) => args[0] === 'rm')).toEqual([]);
    }
    expect(h.owed).toBe(renameDump);
  },
);

describe.each(['replacement', 'pre-start'])('removal with a %s obligation', (kind) => {
  it.each([
    ['busy', 'before', '0'],
    ['busy', 'after', '0'],
    ['unreadable', 'before', '0'],
    ['unreadable', 'after', null],
  ] as const)(
    'keeps the runner if the lifecycle lock is %s %s counting',
    async (fault, when, tables) => {
      h.owed = kind === 'replacement' ? renameDump : 'saved';
      if (kind === 'replacement') h.detachedVolume = 'first';
      counting(tables);
      const docker = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (bin: string, args: string[]) => {
        if (args.at(-2)?.includes('/var/lib/docker')) return { stdout: 'replacement' };
        if (args.at(-1)?.includes('configyaml')) return { stdout: omitted, stderr: '' };
        if (args.includes('flock') && (when === 'before' || h.spawn.mock.calls.length))
          throw Object.assign(new Error(fault), { code: fault === 'busy' ? 75 : 1 });
        return docker(bin, args);
      });
      await expect(ddevHoldsUnrestoredWork('runner-id', task)).resolves.toBe(true);
      expect(h.spawn).toHaveBeenCalledTimes(when === 'before' ? 0 : tables === null ? 2 : 1);
      expect(h.settle).not.toHaveBeenCalled();
    },
  );
});

it('protects partial tables after worker death during an ordinary restore', async () => {
  h.owed = 'haive-import-' + task;
  h.started = true;
  counting('1');
  const handle = { taskId: task, container: ddevRunnerName(task), projectDir: '/repos/user/repo' };
  await expect(ddevHoldsUnrestoredWork(handle, task)).resolves.toBe(true);
  await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  expect(h.owed).toBe('haive-import-' + task);
  expect(h.settle).not.toHaveBeenCalled();
  expect(ran('ddev snapshot restore')).toBe(false);
  expect(ran('--cleanup')).toBe(false);
});

it('explains an unreadable retry count after apt pin repair on recovery', async () => {
  h.owed = 'saved';
  h.started = true;
  h.aptPin = true;
  counting('0');
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev snapshot restore')) {
      counting(null);
      throw Object.assign(new Error('build failed'), {
        code: 1,
        stderr: "E: Version '1.2' for 'foo' was not found",
      });
    }
    return docker(bin, args);
  });
  const result = restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  await expect(result).rejects.toThrow(/foo.*1\.2.*repaired.*could not count.*tables/i);
  await expect(result).rejects.toMatchObject({ code: 'table_count_failed_after_repair' });
  expect(h.locked).toHaveBeenCalledTimes(2);
  expect(h.owed).toBe('saved');
  expect(h.started).toBe(false);
  expect(h.settle).not.toHaveBeenCalled();
});

it.each(['reuse', 'pickup'])('settles a zero-table ordinary snapshot on %s', async (mode) => {
  h.direct = false;
  const snapshot = 'haive-access-' + task + '-0';
  h.owed = snapshot;
  counting('0');
  if (mode === 'reuse') await ensureDdevStarted(task, subpath);
  else await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  expect(ran('ddev snapshot restore ' + snapshot)).toBe(true);
  expect(h.owed).toBeUndefined();
  expect(h.settle).toHaveBeenCalledOnce();
});

it('retries one unreadable count after a rename exits zero without replaying it', async () => {
  h.owed = renameDump;
  const unreadable = counting(null).getMockImplementation()!;
  const empty = counting('0').getMockImplementation()!;
  // Two pre-dispatch counts, then neither engine answers the first verification.
  counting('4')
    .mockImplementationOnce(empty)
    .mockImplementationOnce(empty)
    .mockImplementationOnce(unreadable)
    .mockImplementationOnce(unreadable);
  await restoreExistingDdevDatabase(task, subpath, new AbortController().signal);
  expect(h.locked).toHaveBeenCalledOnce();
  expect(h.spawn).toHaveBeenCalledTimes(5);
  expect(h.settle).toHaveBeenCalledOnce();
  expect(h.owed).toBeUndefined();
});

it('keeps the only rename dump owed after an empty warm restore with a lost baseline', async () => {
  h.direct = false;
  h.project = 'stopped';
  h.owed = renameDump;
  h.started = true;
  h.snapshot = renameDump + '-mysql_8.gz';
  h.stat.mockResolvedValue({ kind: 'file', stats: { mtimeMs: 1 } });
  countAfterDispatch('0');
  await expect(ensureDdevStarted(task, subpath)).rejects.toThrow(/empty/);
  expect(ran('ddev snapshot restore ' + renameDump)).toBe(true);
  expect(h.owed).toBe(renameDump);
  expect(h.settle).not.toHaveBeenCalled();
  expect(ran('--cleanup')).toBe(false);
});
