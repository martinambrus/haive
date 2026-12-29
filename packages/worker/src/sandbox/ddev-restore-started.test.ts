import { schema } from '@haive/database';
import {
  INSTALL_LABEL,
  installId,
  RUNNER_SUBPATH_LABEL,
  volumeName,
  SHARED_VOLUME,
} from '@haive/shared';
import { RUNNER_MOUNTS_LABEL, RUNNER_MOUNTS_VERSION } from './runner-mounts.js';
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => {
  const shared = await original<typeof import('@haive/shared')>();
  return { ...shared, logger: { child: () => ({ warn, info: vi.fn() }) } };
});

type Restore = {
  snapshot: string | null;
  restored: boolean;
  started?: boolean;
  renameTables?: number;
  outcome?: string;
  durabilityKey?: string;
  probe?: 'started' | 'miss';
};
const h = vi.hoisted(() => ({
  absent: false,
  running: true,
  files: [] as string[],
  snapshotSize: 100,
  snapshotMode: 0o600,
  snapshotBusy: false,
  leavePending: false,
  kept: undefined as Restore | undefined,
  atSnapshot: vi.fn(),
  remove: vi.fn(),
  afterInsert: vi.fn(),
  eventId: 'event',
  last: undefined as Restore | undefined,
  atDispatch: undefined as Restore | undefined,
  atSettlement: vi.fn(),
  tables: '4' as string | null,
  locked: false,
  failed: false,
  stopped: false,
  inspect: vi.fn(),
  exec: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  removeNoFollow: h.remove,
  readTextNoFollow: async () => 'RUN apt-get install foo=1.2\n',
  writeFileNoFollow: vi.fn(),
  readdirNoFollow: async () => h.files.map((name) => ({ name })),
  lstatNoFollow: async (_anchor: string, rel: string) => {
    const file = rel.includes('db_snapshots/');
    return {
      kind: file ? 'file' : 'directory',
      stats: {
        uid: 1000,
        gid: 1000,
        mode: file ? h.snapshotMode : 0o700,
        size: h.snapshotSize,
        mtimeMs: rel.includes('-live-') ? 1 : 100,
      },
    };
  },
}));
vi.mock('dockerode', () => ({
  default: class {
    getContainer = () => ({ inspect: h.inspect });
    getExec = () => ({ inspect: async () => ({ Running: true, OpenStdout: true }) });
  },
}));
vi.mock('../orchestrator/pause.js', () => ({ hasLiveCliInvocation: async () => false }));
vi.mock('./checkout-identity.js', async (original) => ({
  ...(await original<object>()),
  runnerCheckoutMatches: async () => true,
}));
vi.mock('../db.js', () => ({
  getDb: () => ({
    transaction(fn: (tx: unknown) => unknown) {
      return fn(this);
    },
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          for: async () => (table === schema.tasks ? [taskRow] : h.stopped ? [] : [stepRow]),
        }),
      }),
    }),
    query: {
      tasks: { findFirst: async () => ({ status: 'running', repositoryId: 'repo' }) },
      taskSteps: { findFirst: async () => undefined },
      taskEvents: {
        findFirst: async ({ columns }: { columns: { id?: boolean } }) =>
          columns.id ? h.last && { id: h.eventId, payload: h.last } : h.kept && { payload: h.kept },
      },
    },
    insert: () => ({
      values: async (row: { id: string; payload: Restore }) => {
        if (row.payload.restored) h.atSettlement();
        h.eventId = row.id;
        h.last = row.payload;
        if (row.payload.outcome === 'keep_live') {
          h.kept = row.payload;
          h.afterInsert();
        }
      },
    }),
  }),
}));
vi.mock('./runner-probe.js', async (original) => ({
  ...(await original<typeof import('./runner-probe.js')>()),
  findTaskRunner: async () => (h.absent ? null : { id: 'immutable', running: h.running }),
  taskRunnerId: vi.fn(
    async ({ container, pinnedId }: { container: string; pinnedId?: string }) =>
      pinnedId ?? container,
  ),
}));
vi.mock('node:child_process', async (original) => {
  const { withRestoreInput } = await import('../../test/support/ddev-restore-exec.js');
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), {
      [promisify.custom]: withRestoreInput(h.exec, undefined, () => h.eventId),
    }),
    spawn: h.spawn,
  };
});

import { taskRunnerId } from './runner-probe.js';
import {
  ddevSnapshot,
  keepDdevDatabase,
  resolveDdevRestore,
  restoreRunnerBusy,
  ddevHoldsUnrestoredWork,
  restoreEmptyDdevDatabase,
  restoreLatestSnapshot,
} from './ddev-runner.js';

const handle = { taskId: 'task', container: 'runner', projectDir: '/repos/user/project' };
const started = { snapshot: 'saved', restored: false, started: true };
beforeEach(() => {
  vi.clearAllMocks();
  h.inspect.mockReset().mockResolvedValue({ ExecIDs: [] });

  h.kept = undefined;
  h.remove.mockImplementation(async (_anchor: string, rel: string) => {
    h.files = h.files.filter((file) => rel !== '.ddev/db_snapshots/' + file);
    return true;
  });
  h.absent = false;
  h.running = true;
  h.files = [];
  h.snapshotSize = 100;
  h.snapshotMode = 0o600;
  h.snapshotBusy = false;
  h.leavePending = false;
  h.eventId = 'event';
  h.last = { ...started };
  h.atDispatch = undefined;
  h.stopped = h.locked = h.failed = false;
  h.tables = '4';
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    const command = args.join(' ');
    if (command.includes('haive-access-pending-') && command.includes('const prefixes =')) {
      if (h.locked) throw Object.assign(new Error('busy'), { code: 75 });
      h.files = h.files.filter((file) => !file.startsWith('haive-access-pending-'));
    }
    if (command.includes('flock -n') && h.locked)
      throw Object.assign(new Error('busy'), { code: 75 });
    if (command.includes('ddev snapshot restore')) {
      h.atDispatch = h.last;
      if (h.failed) throw Object.assign(new Error('failed'), { code: 1 });
    }
    return { stdout: '', stderr: '' };
  });
  h.spawn.mockImplementation((_bin: string, args: string[] = []) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {},
    });
    setImmediate(() => {
      const program = args.at(-1)?.match(/Buffer.from\('([a-zA-Z0-9+/=]+)'/);
      if (program) {
        const source = Buffer.from(program[1]!, 'base64').toString();
        const key = source.match(/const taskId = "([^"]+)"/)?.[1];
        h.atSnapshot(args, key, h.last);
        if (h.snapshotBusy) {
          child.emit('close', 75);
          return;
        }
        const next = 'haive-access-' + key + '-0';
        if (!h.failed) h.files.push(next + '-mysql_8.gz');
        else if (h.leavePending) h.files.push('haive-access-pending-' + key + '-mysql_8.gz');
        child.stdout.emit(
          'data',
          Buffer.from('HAIVE_ACCESS_SNAPSHOT=' + JSON.stringify({ next, previous: null }) + '\n'),
        );
        child.emit('close', h.failed ? 1 : 0);
        return;
      }
      if (h.tables !== null) child.stdout.emit('data', Buffer.from(h.tables + '\n'));
      child.emit('close', h.tables === null ? 1 : 0);
    });
    return child;
  });
});

it('records the started restore before dispatch and clears that evidence on a known failure', async () => {
  h.last = undefined;
  h.failed = true;
  await expect(restoreLatestSnapshot(handle, 'task', 'saved')).rejects.toThrow(
    'could not be restored',
  );
  expect(h.atDispatch).toMatchObject(started);
  expect(h.last).toMatchObject({ snapshot: 'saved', restored: false });
  expect(h.last).not.toMatchObject({ started: true });
});

it('retains the pre-rename count through failure and keeps a smaller restore on retry', async () => {
  const snapshot = 'haive-pre-rename-task-12345678-1234-4123-8123-123456789abc';
  h.last = { snapshot, restored: false, renameTables: 5 };
  h.failed = true;
  await expect(restoreLatestSnapshot(handle, 'task')).rejects.toThrow('could not be restored');
  expect(h.atDispatch?.renameTables).toBe(5);
  expect(h.last?.renameTables).toBe(5);
  h.failed = false;
  await restoreLatestSnapshot(handle, 'task');
  expect(h.last?.restored).toBe(true);
  expect(h.exec.mock.calls.some(([, args]) => args.join(' ').includes('--cleanup'))).toBe(false);
});

function completedRestore(proof: string, onRead?: () => void) {
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.includes('flock') && args.join(' ').includes('haive-restore-completed')) {
      onRead?.();
      return { stdout: proof, stderr: '' };
    }
    return docker(bin, args);
  });
}

it.each(['older saved\n', 'event different\n', 'event saved\nextra'])(
  'rejects mismatched restore proof %j after worker death',
  async (proof) => {
    completedRestore(proof);
    await restoreEmptyDdevDatabase(handle, 'task');
    expect(h.last).toEqual(started);
    expect(h.atDispatch).toBeUndefined();
  },
);

it('checks the event again when the same snapshot is requested during recovery after worker death', async () => {
  completedRestore('event saved\n', () => {
    h.eventId = 'newer';
  });
  await expect(restoreEmptyDdevDatabase(handle, 'task')).rejects.toMatchObject({
    code: 'stale_restore',
  });
  expect(h.last).toEqual(started);
});

it('keeps a completed restore owed after worker death with an unreadable count', async () => {
  h.tables = null;
  completedRestore('event saved\n');
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.last).toEqual(started);
  expect(h.atDispatch).toBeUndefined();
});

it('replays a completed restore with a fresh event when the database has no tables', async () => {
  h.tables = '0';
  completedRestore('event saved\n');
  const docker = h.exec.getMockImplementation()!;
  let dispatchId: string | undefined;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev snapshot restore')) dispatchId = h.eventId;
    return docker(bin, args);
  });
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.atDispatch).toMatchObject(started);
  expect(dispatchId).toBeDefined();
  expect(dispatchId).not.toBe('event');
  expect(h.last?.restored).toBe(true);
});

it('replays a completed zero-table rename and keeps its backup', async () => {
  const snapshot = 'haive-pre-rename-task-12345678-1234-4123-8123-123456789abc';
  h.last = { ...started, snapshot, renameTables: 0 };
  h.tables = '0';
  completedRestore('event ' + snapshot + '\n');
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.atDispatch).toMatchObject({ ...started, snapshot, renameTables: 0 });
  expect(h.last.restored).toBe(true);
  expect(h.exec.mock.calls.some(([, args]) => args.join(' ').includes('--cleanup'))).toBe(false);
});

it('settles the exact rename after worker death but keeps its larger backup', async () => {
  const snapshot = 'haive-pre-rename-task-12345678-1234-4123-8123-123456789abc';
  h.last = { ...started, snapshot, renameTables: 5 };
  completedRestore('event ' + snapshot + '\n');
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.last.restored).toBe(true);
  expect(h.exec.mock.calls.some(([, args]) => args.join(' ').includes('--cleanup'))).toBe(false);
  expect(h.atDispatch).toBeUndefined();
});

it('recognizes a completed restore after worker death on an owner retry', async () => {
  runner();
  completedRestore('event ' + name + '\n');
  await expect(choose('restore')).resolves.toBe('restored');
  expect(h.last?.restored).toBe(true);
  expect(h.atDispatch).toBeUndefined();
});

it('settles a completed first-boot probe only for its actual snapshot', async () => {
  h.last = { ...started, probe: 'started' };
  completedRestore('event saved\n');
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.last.restored).toBe(true);
  expect(h.atDispatch).toBeUndefined();
});

it('does not settle a completed restore after the database is omitted', async () => {
  runner(true);
  completedRestore('event ' + name + '\n');
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.last?.started).toBe(true);
  expect(h.atDispatch).toBeUndefined();
});

it('leaves a completed restore owed if its recovery pass lost ownership', async () => {
  const { bindStepPass, runFencedPass, StepSupersededError } =
    await import('../step-engine/step-ownership.js');
  completedRestore('event saved\n', () => {
    h.stopped = true;
  });
  await expect(
    runFencedPass('task', 1, async () => {
      bindStepPass({
        taskId: 'task',
        taskStepId: 'step',
        userId: 'owner',
        round: 0,
        epoch: 1,
        rerunGeneration: 0,
      } as never);
      await restoreEmptyDdevDatabase(handle, 'task');
    }),
  ).rejects.toBeInstanceOf(StepSupersededError);
  expect(h.last).toEqual(started);
});

it('leaves the completed restore owed if another lifecycle command starts before settlement', async () => {
  completedRestore('event saved\n', () => {
    h.locked = true;
  });
  await expect(restoreEmptyDdevDatabase(handle, 'task')).rejects.toMatchObject({ reason: 'busy' });
  expect(h.last).toEqual(started);
  expect(h.atDispatch).toBeUndefined();
});

it('does not try another legacy snapshot after failing to prepare the first', async () => {
  h.last = undefined;
  const docker = h.exec.getMockImplementation()!;
  const attempts: string[] = [];
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev snapshot restore')) {
      attempts.push(args.at(-1)!);
      throw Object.assign(new Error('failed'), { code: 1, stdout: 'RHAIVE_PREPARE_FAILED' });
    }
    return docker(bin, args);
  });
  await expect(restoreLatestSnapshot(handle, 'task')).rejects.toThrow('Could not prepare');
  expect(attempts).toHaveLength(1);
  expect(h.atSettlement).not.toHaveBeenCalled();
});

it('keeps a started restore with tables owed even after the runner lock is free', async () => {
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(
    h.exec.mock.calls.some(([, args]) =>
      args.join(' ').includes('flock -n --conflict-exit-code 75 /tmp/haive-ddev-lifecycle.lock'),
    ),
  ).toBe(true);
  expect(h.last).toEqual(started);
  expect(h.atDispatch).toBeUndefined();
});

it.each(['0', '4'])('defers a locked restore with %s tables', async (tables) => {
  h.locked = true;
  h.tables = tables;
  await expect(restoreEmptyDdevDatabase(handle, 'task')).rejects.toMatchObject({ retryable: true });
  expect(h.last).toEqual(started);
  expect(h.atDispatch).toBeUndefined();
});

it('prepares a restore under the lock its restore already holds, without taking it again', async () => {
  h.tables = '0';
  await restoreEmptyDdevDatabase(handle, 'task');
  const prepare = h.exec.mock.calls
    .map(([, args]) => args.join(' '))
    .filter((command) => command.includes('"restore":true'));
  expect(prepare).toHaveLength(1);
  // A second flock from inside the held restore would wait on itself.
  expect(prepare[0]!.match(/flock --exclusive/g)).toHaveLength(1);
  expect(prepare[0]).toContain('ddev snapshot restore saved');
});

it('keeps a started restore owed on an unreadable count', async () => {
  h.tables = null;
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.last).toEqual(started);
  expect(h.atDispatch).toBeUndefined();
});

it('retries a started restore with a free lock and no tables', async () => {
  h.tables = '0';
  const docker = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.join(' ').includes('ddev snapshot restore')) h.tables = '4';
    return docker(bin, args);
  });
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.atDispatch).toMatchObject(started);
  expect(h.last?.restored).toBe(true);
});

it('checks the lock again when a restore takes the lock during the count', async () => {
  const spawn = h.spawn.getMockImplementation()!;
  h.spawn.mockImplementationOnce(() => {
    h.locked = true;
    return spawn();
  });
  await expect(restoreEmptyDdevDatabase(handle, 'task')).rejects.toMatchObject({ retryable: true });
  expect(h.last).toEqual(started);
});

it.each(['settled', 'replaced'])(
  'keeps the runner when the restore is %s during the access check',
  async (change) => {
    completedRestore('event saved\n', () => {
      h.eventId = 'newer';
      h.last = change === 'settled' ? { snapshot: null, restored: true } : { ...started };
    });
    await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(true);
    expect(h.eventId).toBe('newer');
    expect(h.atSettlement).not.toHaveBeenCalled();
  },
);

it('keeps the original rename volume while its started restore holds the lock', async () => {
  h.last = { ...started, snapshot: 'haive-pre-rename-task-12345678-1234-4123-8123-123456789abc' };
  h.locked = true;
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(true);
  expect(h.exec).not.toHaveBeenCalled();
  expect(h.atSettlement).not.toHaveBeenCalled();
});

it('refuses as busy, as before, when the lifecycle lock is taken before access settlement', async () => {
  completedRestore('event saved\n', () => {
    h.locked = true;
  });
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).rejects.toMatchObject({ reason: 'busy' });
  expect(h.last).toEqual(started);
});

it('protects the runner across repeated access checks after a lost restore result', async () => {
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(true);
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(true);
  expect(h.last).toEqual(started);
});

it('does not waive an unreadable started restore even if the config now omits db', async () => {
  h.tables = null;
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(true);
  expect(h.last).toEqual(started);
});

it('does not infer success from a plain pre-start restore obligation', async () => {
  h.last = { snapshot: 'saved', restored: false };
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.last.restored).toBe(false);
  expect(h.atDispatch).toBeUndefined();
});

it('retries an interrupted legacy probe without requiring a nonexistent snapshot', async () => {
  h.last = { ...started, snapshot: 'haive-migrated-task', probe: 'started' };
  h.tables = '0';
  h.failed = true;
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.atDispatch).toMatchObject({
    snapshot: 'haive-import-task',
    started: true,
    probe: 'started',
  });
  expect(h.last).toMatchObject({ probe: 'miss', restored: false });
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(false);
});

it.each(['before', 'after'])(
  'protects without reporting busy on a Docker error %s the count',
  async (when) => {
    if (when === 'after') h.exec.mockResolvedValueOnce({ stdout: '', stderr: '' });
    h.exec.mockRejectedValueOnce(Object.assign(new Error('container stopped'), { code: 1 }));
    await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(true);
    expect(h.last).toEqual(started);
    expect(h.spawn).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  },
);

const taskRow = {
  id: 'task',
  userId: 'owner',
  currentStepId: '07c-ddev-reconcile',
  currentRound: 0,
  status: 'failed',
  orchestrationEpoch: 1,
  deadAt: null,
  completedAt: null,
};
const stepRow = {
  id: 'step',
  taskId: 'task',
  stepId: taskRow.currentStepId,
  status: 'failed',
  round: 0,
  waitingStartedAt: null,
  rerunGeneration: 0,
};
const name = 'haive-pre-rename-task-backup';
function choose(action: 'restore' | 'discard_rename' | 'keep_live') {
  return resolveDdevRestore(
    {
      taskId: 'task',
      userId: 'owner',
      action,
      eventId: 'event',
      stepRowId: 'step',
      stepId: stepRow.stepId,
      epoch: 1,
      round: 0,
      generation: 0,
      taskStatus: 'failed',
      stepStatus: 'failed',
      waitingStartedAt: null,
      completedAt: null,
    },
    'user/project',
    async () => {},
  );
}
function runner(omitted = false, foreign = false) {
  h.eventId = 'event';
  h.last = { snapshot: name, restored: false, started: true, renameTables: 2 };
  const base = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args[0] === 'inspect')
      return {
        stdout: JSON.stringify([
          {
            Id: 'immutable',
            State: { Status: 'running' },
            Config: {
              Labels: {
                'haive.task.id': 'task',
                [INSTALL_LABEL]: foreign ? 'other' : installId(),
                [RUNNER_SUBPATH_LABEL]: 'user/project',
                [RUNNER_MOUNTS_LABEL]: RUNNER_MOUNTS_VERSION,
              },
            },
            HostConfig: {
              Mounts: [
                {
                  Type: 'volume',
                  Source: volumeName(SHARED_VOLUME.repos),
                  Target: '/repos/user/project',
                  VolumeOptions: { Subpath: 'user/project' },
                },
              ],
            },
          },
        ]),
      };
    if (args.at(-1)?.includes('configyaml'))
      return {
        stdout:
          '# Complete processed project configuration:\nomit_containers: ' +
          (omitted ? '[db]' : '[]') +
          '\n',
        stderr: '',
      };
    if (args.join(' ').includes('ddev snapshot restore')) {
      expect(args).toContain('immutable');
      expect(args.join(' ')).toContain('ddev snapshot restore ' + h.last?.snapshot);
      h.tables = '2';
    }
    return base(bin, args);
  });
}
it.each([124, 137])(
  'bounds both Discard counts and ignores partial zero on exit %i',
  async (exitCode) => {
    runner();
    h.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('0\n'));
        child.emit('close', exitCode);
      });
      return child;
    });
    await choose('discard_rename');
    expect(h.last).toMatchObject({ outcome: 'discard_rename', observed: { tables: null } });
    expect(h.spawn.mock.calls.map(([, args]) => args.at(-1))).toEqual([
      expect.stringContaining('timeout --kill-after=5s 50s ddev psql'),
      expect.stringContaining('timeout --kill-after=5s 50s ddev mysql'),
    ]);
  },
);

it.each(['4', '0', null])(
  'discard records the observed table count %s once without importing or deleting',
  async (count) => {
    runner();
    h.tables = count;
    await choose('discard_rename');
    const settled = h.eventId;
    await choose('discard_rename');
    expect(h.eventId).toBe(settled);
    expect(h.last).toMatchObject({
      snapshot: name,
      restored: false,
      outcome: 'discard_rename',
      userId: 'owner',
      priorEventId: 'event',
      observed: { tables: count === null ? null : Number(count) },
    });
    expect(h.exec.mock.calls.flat(2).join(' ')).not.toMatch(/snapshot restore|--cleanup/);
  },
);
it('distinguishes a stopped runner from a busy one before restore', async () => {
  runner();
  h.running = false;
  await expect(choose('restore')).rejects.toMatchObject({
    reason: 'runner_stopped',
    message: expect.stringMatching(/reload the task page.*open an access panel.*Try again.*Retry/),
  });
  expect(h.eventId).toBe('event');
  expect(h.atDispatch).toBeUndefined();
});

it('retries owner Restore after apt pin repair names an unnamed receipt', async () => {
  runner();
  h.tables = '0';
  h.last = { snapshot: null, restored: false };
  h.files = ['haive-import-task-mysql_8.gz', 'Dockerfile'];
  const docker = h.exec.getMockImplementation()!;
  let attempts = 0;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.at(-1)?.includes('ddev snapshot restore haive-import-task') && ++attempts === 1)
      throw Object.assign(new Error('build failed'), {
        code: 1,
        stderr: "E: Version '1.2' for 'foo' was not found",
      });
    return docker(bin, args);
  });
  await expect(choose('restore')).resolves.toBe('restored');
  expect(attempts).toBe(2);
  expect(h.last).toMatchObject({ restored: true, outcome: 'restore', priorEventId: 'event' });
});

it('retries the exact rename snapshot into a proven empty runner', async () => {
  runner();
  h.tables = '0';
  await choose('restore');
  expect(h.atDispatch).toMatchObject({ snapshot: name, started: true });
  expect(h.last?.restored).toBe(true);
});
it.each(['populated', 'unknown', 'busy', 'omitted', 'foreign'])(
  'refuses unsafe restore (%s)',
  async (fault) => {
    runner(fault === 'omitted', fault === 'foreign');
    h.tables = fault === 'unknown' ? null : fault === 'populated' ? '4' : '0';
    h.locked = fault === 'busy';
    await expect(choose('restore')).rejects.toThrow(fault === 'populated' ? /Rebuild DDEV/ : /./);
    expect(h.eventId).toBe('event');
    expect(h.atDispatch).toBeUndefined();
  },
);

it('refuses a newer receipt for the same rename during the count', async () => {
  runner();
  h.tables = '0';
  h.spawn.mockImplementationOnce((...args: unknown[]) => {
    h.eventId = 'new-event';
    return h.spawn.getMockImplementation()!(...args);
  });
  await expect(choose('restore')).rejects.toMatchObject({ code: 'stale_restore' });
  expect(h.atDispatch).toBeUndefined();
  expect(h.eventId).toBe('new-event');
});
it('records the dispatched outcome even if the checkout becomes unavailable afterwards', async () => {
  runner();
  h.tables = '0';
  const inspect = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (h.atDispatch && args[0] === 'inspect') throw new Error('checkout unavailable');
    return inspect(bin, args);
  });
  await expect(choose('restore')).resolves.toBe('restored');
  expect(h.last?.restored).toBe(true);
});

it.each([true, false])('records a dispatched restore after Stop (failure %s)', async (failed) => {
  const { bindStepPass, runFencedPass } = await import('../step-engine/step-ownership.js');
  h.failed = failed;
  h.last = { snapshot: 'saved', restored: false };
  const exec = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.join(' ').includes('ddev snapshot restore')) h.stopped = true;
    return exec(bin, args);
  });
  const result = runFencedPass('task', 1, async () => {
    bindStepPass({
      taskId: 'task',
      taskStepId: 'step',
      userId: 'owner',
      round: 0,
      epoch: 1,
      rerunGeneration: 0,
    } as never);
    return restoreLatestSnapshot(handle, 'task');
  });
  if (failed) await expect(result).rejects.toThrow('could not be restored');
  else await result;
  expect(h.atDispatch).toMatchObject(started);
  expect(h.last?.started).not.toBe(true);
  expect(h.last?.restored).toBe(!failed);
  if (failed) {
    await restoreEmptyDdevDatabase(handle, 'task');
    expect(await ddevHoldsUnrestoredWork(handle, 'task')).toBe(true);
    expect(h.last?.restored).toBe(false);
  }
});

it('refuses a failed command receipt if another obligation overtook dispatch', async () => {
  h.failed = true;
  const exec = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.join(' ').includes('ddev snapshot restore')) {
      h.eventId = 'new';
      h.last = { snapshot: 'newer', restored: false };
    }
    return exec(bin, args);
  });
  await expect(restoreLatestSnapshot(handle, 'task')).rejects.toMatchObject({
    code: 'stale_restore',
  });
  expect(h.last?.snapshot).toBe('newer');
});

async function queuedPickup(tables: string, pauseOn: string) {
  const { whileTaskRunnersBusy } = await import('./runner-activity.js');
  runner();
  h.tables = tables;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const exec = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.join(' ').includes(pauseOn)) {
      entered.resolve();
      await resume.promise;
    }
    return exec(bin, args);
  });
  const result = choose('restore');
  await Promise.race([
    entered.promise,
    result.then(() => {
      throw new Error('restore ended before pickup');
    }),
  ]);
  const pickup = vi.fn(async () => 'ran');
  const waiter = whileTaskRunnersBusy('task', pickup).catch((err) => err);
  expect(pickup).not.toHaveBeenCalled();
  resume.resolve();
  return { result, waiter };
}

it.each(['configyaml', 'ddev snapshot restore'])(
  'settles while a CLI pickup is queued on its own fence during %s',
  async (pauseOn) => {
    const { taskRunnerBusy } = await import('./runner-activity.js');
    h.atSettlement.mockImplementationOnce(() => {
      expect(h.atDispatch).toBeDefined();
      expect(taskRunnerBusy('task')).toBe(true);
      expect(restoreRunnerBusy('task')).toBe(false);
    });
    const { result, waiter } = await queuedPickup('0', pauseOn);
    await expect(result).resolves.toBe('restored');
    expect(h.atSettlement).toHaveBeenCalledOnce();
    expect(h.last?.restored).toBe(true);
    await expect(waiter).resolves.toBe('ran');
  },
);

it('still refuses a command already running in the runner', async () => {
  const { whileTaskRunnersBusy } = await import('./runner-activity.js');
  runner();
  h.tables = '0';
  await whileTaskRunnersBusy('task', async () => {
    await expect(choose('restore')).rejects.toMatchObject({ reason: 'busy' });
  });
  expect(h.atDispatch).toBeUndefined();
});

it('offers recovery for a re-enabled database with a detached rename volume', async () => {
  runner();
  const { recordDetachedVolume } = await import('../repo/database-restore.js');
  const { getDb } = await import('../db.js');
  await recordDetachedVolume(getDb(), 'task', h.eventId, 'old-db');
  const message = await keepDdevDatabase('task');
  expect(message).toContain('Docker volume old-db');
  expect(message).toContain('Rebuild DDEV restores from the saved pre-rename dump');
  expect(message).toContain('removes volume old-db if this runner still mounts it');
  expect(message).toContain('Discard rename restore');
  expect(message).not.toContain('Enable the database before');
});

it('keeps the first detached volume through a later failed restore', async () => {
  const { recordDetachedVolume, pendingDatabaseRestore } =
    await import('../repo/database-restore.js');
  const { getDb } = await import('../db.js');
  runner();
  await recordDetachedVolume(getDb(), 'task', h.eventId, 'old-volume');
  h.failed = true;
  await expect(restoreLatestSnapshot(handle, 'task')).rejects.toThrow(/could not be restored/);
  expect(await pendingDatabaseRestore(getDb(), 'task')).toMatchObject({
    detachedVolume: 'old-volume',
    snapshot: name,
  });
});

it('can discard a rename despite an unverifiable runner without touching its database', async () => {
  runner(false, true);
  await expect(choose('discard_rename')).resolves.toBe('discard_rename');
  expect(h.last).toMatchObject({ restored: false, outcome: 'discard_rename' });
  expect(h.spawn).not.toHaveBeenCalled();
});

it('uses the live generation after an in-pass reset', async () => {
  const { bindStepPass, currentStepPass, runFencedPass } =
    await import('../step-engine/step-ownership.js');
  await runFencedPass('task', 1, async () => {
    const ctx = { taskId: 'task', rerunGeneration: 1 };
    bindStepPass(ctx as never);
    ctx.rerunGeneration = 2;
    expect(currentStepPass('task')?.rerunGeneration).toBe(2);
  });
});

it('releases queued commands after a resolve refusal', async () => {
  const { result, waiter } = await queuedPickup('4', 'configyaml');
  await expect(result).rejects.toMatchObject({ reason: 'rebuild_required' });
  await expect(waiter).resolves.toBe('ran');
});

it('records manual failure against the same obligation even after Stop changes the target', async () => {
  runner();
  h.tables = '0';
  h.failed = true;
  const exec = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    if (args.join(' ').includes('ddev snapshot restore')) h.stopped = true;
    return exec(bin, args);
  });
  await expect(choose('restore')).rejects.toThrow('could not be restored');
  expect(h.atDispatch).toMatchObject({ obligationId: 'event', started: true });
  expect(h.last).toMatchObject({ obligationId: 'event', snapshot: name, restored: false });
  expect(h.last?.started).not.toBe(true);
});

it.each(['omitted database', 'interrupted restore'])(
  'keeps the pass fence after Stop for %s',
  async (kind) => {
    const { bindStepPass, runFencedPass, StepSupersededError } =
      await import('../step-engine/step-ownership.js');
    if (kind === 'omitted database') {
      runner(true);
      h.last = { snapshot: 'saved', restored: false };
    }
    const prior = h.last;
    await expect(
      runFencedPass('task', 1, async () => {
        bindStepPass({
          taskId: 'task',
          taskStepId: 'step',
          userId: 'owner',
          round: 0,
          epoch: 1,
          rerunGeneration: 0,
        } as never);
        h.stopped = true;
        if (kind === 'omitted database') await restoreLatestSnapshot(handle, 'task');
        else {
          h.tables = '0';
          await restoreEmptyDdevDatabase(handle, 'task');
        }
      }),
    ).rejects.toBeInstanceOf(StepSupersededError);
    expect(h.last).toBe(prior);
    expect(h.atDispatch).toBeUndefined();
  },
);

it('refuses discard during a running restore and leaves the receipt for its result', async () => {
  const { whileRunnerBusy } = await import('./runner-activity.js');
  const { ddevRunnerName } = await import('@haive/shared');
  runner();
  const prior = h.last;
  await whileRunnerBusy(ddevRunnerName('task'), async () => {
    await expect(choose('discard_rename')).rejects.toMatchObject({ reason: 'busy' });
    expect(h.last).toBe(prior);
  });
  await expect(choose('discard_rename')).resolves.toBe('discard_rename');
});

it.each(['surviving exec', 'unreadable Docker'])(
  'refuses discard after worker restart with %s and permits retry after runner removal',
  async (fault) => {
    runner();
    if (fault === 'surviving exec') h.inspect.mockResolvedValue({ ExecIDs: ['previous-restore'] });
    else h.inspect.mockRejectedValue(new Error('daemon unavailable'));
    expect(restoreRunnerBusy('task')).toBe(false);
    await expect(choose('discard_rename')).rejects.toMatchObject({
      reason: 'busy',
      message: expect.stringMatching(/retry.*Docker/i),
    });
    expect(h.eventId).toBe('event');
    expect(h.spawn).not.toHaveBeenCalled();
    h.inspect.mockRejectedValue(Object.assign(new Error('absent'), { statusCode: 404 }));
    await expect(choose('discard_rename')).resolves.toBe('discard_rename');
  },
);

it('keeps the rename owed if Docker stops answering during observation', async () => {
  runner();
  h.inspect.mockResolvedValueOnce({ ExecIDs: [] }).mockResolvedValueOnce({ ExecIDs: [] });
  h.inspect.mockRejectedValue(new Error('daemon unavailable'));
  await expect(choose('discard_rename')).rejects.toMatchObject({ reason: 'busy' });
  expect(h.spawn).toHaveBeenCalledOnce();
  expect(h.eventId).toBe('event');
});

it('identifies the task and thrown probe code without logging private output', async () => {
  h.last = undefined;
  // The pending-file cleanup runs before the version probe.
  vi.mocked(taskRunnerId).mockResolvedValueOnce(handle.container);
  vi.mocked(taskRunnerId).mockRejectedValueOnce(
    Object.assign(new TypeError('private output'), { code: 'EIO' }),
  );
  const result = await ddevSnapshot(handle, 'haive-import-task');
  expect(result.exitCode).toBe(0);
  expect(warn).toHaveBeenCalledWith(
    { taskId: 'task', errorClass: 'TypeError', code: 'EIO', exitCode: null },
    expect.stringMatching(/version/i),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private output');
});

function snapshotSeries(removalFails = false) {
  const events: string[] = [];
  const base = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) => {
    const command = args.at(-1)!;
    if (command.includes('SELECT VERSION(), @@version_comment')) {
      events.push('probe');
      return { stdout: '10.11.18-MariaDB-ubu2204-log\tMariaDB Server\n', stderr: '' };
    }
    if (command.includes('config.zz-haive-backup.local.yaml')) {
      if (command.includes('set -C')) {
        events.push(command);
      } else if (command.includes('rm -f --')) {
        events.push('remove');
        if (removalFails) throw Object.assign(new Error('failed'), { code: 2 });
      }
    }
    if (command.includes('ddev describe -j')) {
      const version = events.length ? '10.11' : '11.4';
      events.push('describe ' + version);
      return {
        stdout: JSON.stringify({ raw: { database_type: 'mariadb', database_version: version } }),
        stderr: '',
      };
    }
    if (command.includes('ddev snapshot --name=')) events.push('snapshot');
    return base(bin, args);
  });
  return events;
}

const pinnedSnapshot = [
  'describe 11.4',
  'probe',
  expect.stringContaining('database:\n  type: mariadb\n  version: "10.11"'),
  'describe 10.11',
  'snapshot',
  'remove',
];

it('Keep holds the live pin through the snapshot in its existing exclusive turn', async () => {
  runner();
  h.last = started;
  const events = snapshotSeries();
  h.atSnapshot.mockImplementationOnce(() => events.push('snapshot'));
  await expect(choose('keep_live')).resolves.toBe('keep_live');
  expect(events).toEqual(pinnedSnapshot);
  expect(
    h.exec.mock.calls.find(([, args]) => args.at(-1).includes('SELECT VERSION()'))?.[1].at(-1),
  ).toContain('--nonblock');
});

it('Keep leaves the restore owed and removes the unpublished snapshot if pin removal fails', async () => {
  runner();
  h.last = started;
  snapshotSeries(true);
  await expect(choose('keep_live')).rejects.toMatchObject({
    reason: 'snapshot_failed',
    message: expect.stringMatching(/restore is still owed/i),
  });
  expect(h.atSnapshot).toHaveBeenCalledOnce();
  expect(h.last).toEqual(started);
  expect(h.files).toEqual([]);
});

it.each(['import', 'migrated'])('holds the live pin through the %s snapshot', async (kind) => {
  h.last = undefined;
  const events = snapshotSeries();
  const result = await ddevSnapshot(handle, 'haive-' + kind + '-task');
  expect(result.exitCode).toBe(0);
  expect(events).toEqual(pinnedSnapshot);
  expect(
    h.exec.mock.calls.find(([, args]) => args.at(-1).includes('SELECT VERSION()'))?.[1].at(-1),
  ).toContain('--timeout 900 ');
});

it('Keep settles a started ordinary restore only after saving the live tables', async () => {
  runner();
  h.last = started;
  h.locked = true;
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'busy' });
  h.locked = false;
  h.tables = '0';
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'database_empty' });
  expect(h.last).toEqual(started);
  h.tables = '4';
  await expect(choose('restore')).rejects.toThrow(
    /may not have finished.*incomplete.*Keep the live database/i,
  );
  await expect(choose('keep_live')).resolves.toBe('keep_live');
  expect(h.atSnapshot).toHaveBeenCalledOnce();
  expect(h.last).toMatchObject({
    outcome: 'keep_live',
    restored: false,
    priorEventId: 'event',
    observed: { tables: 4 },
  });
  expect(h.atDispatch).toBeUndefined();
});

it.each(['haive-access-task-0', 'haive-import-task', null])(
  'Keep snapshots before settlement and cold recovery ignores even newer rejected backups (%s)',
  async (snapshot) => {
    const { pendingDatabaseRestore } = await import('../repo/database-restore.js');
    const { getDb } = await import('../db.js');
    runner();
    const prior: Restore = { snapshot, restored: false };
    h.last = prior;
    h.files = ['haive-import-task-mysql_8.gz', 'haive-access-task-0-mysql_8.gz'];
    await expect(choose('keep_live')).resolves.toBe('keep_live');
    const key = h.last.durabilityKey;
    expect(key).toMatch(/^task-live-[a-f0-9-]+$/);
    expect(h.atSnapshot).toHaveBeenCalledWith(
      expect.arrayContaining(['immutable', expect.stringContaining('flock')]),
      key,
      prior,
    );
    expect(h.last).toMatchObject({
      snapshot,
      restored: false,
      outcome: 'keep_live',
      userId: 'owner',
      priorEventId: 'event',
      observed: { state: 'running', runnerId: 'immutable', tables: 4, omitted: false },
    });
    expect(await pendingDatabaseRestore(getDb(), 'task')).toBeUndefined();
    const receipt = h.eventId;
    await expect(choose('keep_live')).resolves.toBe('keep_live');
    expect(h.eventId).toBe(receipt);
    expect(h.atSnapshot).toHaveBeenCalledOnce();
    expect(h.atDispatch).toBeUndefined();
    h.tables = '0';
    await restoreLatestSnapshot({ ...handle, pinnedId: 'immutable' }, 'task');
    expect(h.atDispatch).toMatchObject({ snapshot: 'haive-access-' + key + '-0', started: true });
    expect(h.last.restored).toBe(true);
  },
);

it.each([
  ['zero', 'database_empty'],
  ['unknown', 'probe-unknown'],
  ['foreign', 'foreign-runner'],
  ['absent', 'rebuild_required'],
  ['omitted', 'database_omitted'],
  ['lock', 'busy'],
  ['snapshot', 'snapshot_failed'],
])('Keep refuses %s without settling', async (fault, reason) => {
  runner(fault === 'omitted', fault === 'foreign');
  h.last = { snapshot: 'saved', restored: false };
  h.tables = fault === 'zero' ? '0' : fault === 'unknown' ? null : '4';
  h.absent = fault === 'absent';
  h.locked = fault === 'lock';
  h.failed = fault === 'snapshot';
  await expect(choose('keep_live')).rejects.toMatchObject({ reason });
  expect(h.eventId).toBe('event');
  expect(h.atSnapshot).toHaveBeenCalledTimes(fault === 'snapshot' ? 1 : 0);
  expect(h.atDispatch).toBeUndefined();
});

it.each(['zero-byte', 'write-only'])(
  'refuses a %s Keep snapshot on the host after the command succeeds',
  async (fault) => {
    runner();
    h.last = { snapshot: 'saved', restored: false };
    const previous = 'haive-access-task-live-1cd6f159-cf02-4881-8c56-b5baf39e7a1a-0-mysql_8.gz';
    h.files = [previous];
    if (fault === 'zero-byte') h.snapshotSize = 0;
    else h.snapshotMode = 0o200;
    await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'snapshot_failed' });
    expect(warn).toHaveBeenCalledWith(
      { taskId: 'task', exitCode: 0, cause: { name: 'Error' } },
      'Live database snapshot failed',
    );
    expect(h.atSnapshot).toHaveBeenCalledOnce();
    expect(h.eventId).toBe('event');
    expect(h.files).toEqual([previous]);
  },
);

it('removes the unpublished Keep slot when the runner disappears after saving', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.atSnapshot.mockImplementationOnce(() => {
    h.absent = true;
  });
  await expect(choose('keep_live')).rejects.toMatchObject({ code: 'stale_restore' });
  expect(h.eventId).toBe('event');
  expect(h.files).toEqual([]);
});

it('removes the provisional file a failed Keep snapshot command leaves behind', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.failed = true;
  h.leavePending = true;
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'snapshot_failed' });
  expect(warn).toHaveBeenCalledWith(
    { taskId: 'task', exitCode: 1, cause: { name: 'Error' } },
    'Live database snapshot failed',
  );
  expect(h.atSnapshot).toHaveBeenCalledOnce();
  expect(h.eventId).toBe('event');
  expect(h.files).toEqual([]);
});

it('leaves a provisional Keep file while its runner command still holds the lock', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.failed = h.leavePending = true;
  h.atSnapshot.mockImplementationOnce(() => {
    h.locked = true;
  });
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'snapshot_failed' });
  expect(h.files).toEqual([expect.stringMatching(/^haive-access-pending-/)]);
  expect(h.remove).not.toHaveBeenCalled();
});

it('removes a provisional Keep file from the host once its runner has stopped', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.failed = h.leavePending = true;
  // The runner stopped with its lock file still held, so the locked cleanup cannot run.
  h.atSnapshot.mockImplementationOnce(() => {
    h.locked = true;
    h.running = false;
  });
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'snapshot_failed' });
  expect(h.files).toEqual([]);
  expect(h.remove).toHaveBeenCalledWith(
    expect.anything(),
    expect.stringMatching(/haive-access-pending-/),
    { recursive: true },
  );
});

it('preserves the Keep refusal when snapshot cleanup fails', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.atSnapshot.mockImplementationOnce(() => {
    h.stopped = true;
  });
  h.remove.mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(choose('keep_live')).rejects.toMatchObject({ code: 'stale_restore' });
  expect(h.remove).toHaveBeenCalledOnce();
});

it('retains the Keep slot if the commit acknowledgement is lost', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.afterInsert.mockImplementationOnce(() => {
    throw new Error('lost acknowledgement');
  });
  await expect(choose('keep_live')).rejects.toThrow('lost acknowledgement');
  expect(h.files).toEqual(['haive-access-' + h.kept?.durabilityKey + '-0-mysql_8.gz']);
  expect(h.remove).not.toHaveBeenCalled();
});

it('reports busy when the Keep snapshot command itself exits 75', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.snapshotBusy = true;
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'busy', retryable: true });
  expect(h.atSnapshot).toHaveBeenCalledOnce();
  expect(h.eventId).toBe('event');
  expect(h.files).toEqual([]);
});

it('refuses Keep while a command is executing', async () => {
  const { whileTaskRunnersBusy } = await import('./runner-activity.js');
  runner();
  h.last = { snapshot: 'saved', restored: false };
  await whileTaskRunnersBusy('task', async () => {
    await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'busy' });
  });
  expect(h.atSnapshot).not.toHaveBeenCalled();
});
it.each([
  { snapshot: name },
  { snapshot: name, started: true },
  { snapshot: 'guess', probe: 'started' as const },
])('worker refuses Keep for %j', async (payload) => {
  runner();
  h.last = { ...payload, restored: false };
  await expect(choose('keep_live')).rejects.toMatchObject({ code: 'stale_restore' });
  expect(h.atSnapshot).not.toHaveBeenCalled();
  expect(h.eventId).toBe('event');
});
it.each(['receipt', 'step'])('refuses a changed %s during the Keep snapshot', async (change) => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.atSnapshot.mockImplementationOnce(() => {
    if (change === 'step') h.stopped = true;
    else h.eventId = 'new';
  });
  await expect(choose('keep_live')).rejects.toMatchObject({ code: 'stale_restore' });
  expect(h.last.outcome).toBeUndefined();
  expect(h.atSnapshot).toHaveBeenCalledOnce();
  expect(h.files).toEqual([]);
});

it('refuses Keep when the merged database configuration is unreadable', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  const exec = h.exec.getMockImplementation()!;
  h.exec.mockImplementation(async (bin: string, args: string[]) =>
    args.at(-1)?.includes('configyaml') ? { stdout: '', stderr: '' } : exec(bin, args),
  );
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'probe-unknown' });
  expect(h.atSnapshot).not.toHaveBeenCalled();
});
it('refuses a successful snapshot that is absent from the mounted workspace', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  h.atSnapshot.mockImplementationOnce(() => {
    queueMicrotask(() => {
      h.files = [];
    });
  });
  await expect(choose('keep_live')).rejects.toMatchObject({ reason: 'snapshot_failed' });
  expect(h.eventId).toBe('event');
});
it('never falls back to the rejected import after the fresh snapshot disappears', async () => {
  runner();
  h.last = { snapshot: 'haive-import-task', restored: false };
  await choose('keep_live');
  h.files = ['haive-import-task-mysql_8.gz'];
  await expect(restoreLatestSnapshot(handle, 'task')).rejects.toThrow(/missing/);
  expect(h.atDispatch).toBeUndefined();
});

it.each(['import', 'migrated'])(
  'keeps the original %s backup intact on later writes',
  async (kind) => {
    runner();
    const original = 'haive-' + kind + '-task';
    h.last = { snapshot: original, restored: false };
    await choose('keep_live');
    const key = h.last.durabilityKey;
    await ddevSnapshot(handle, original);
    const publish = h.exec.mock.calls.find(([, args]) =>
      args.at(-1).includes('HAIVE_SNAPSHOT_WRITTEN'),
    );
    expect(publish?.[1].at(-1)).toContain('"name":"haive-' + kind + '-' + key + '"');
  },
);

it('presents Keep and Rebuild as alternatives when tables prevent Restore or removal', async () => {
  runner();
  h.last = { snapshot: 'saved', restored: false };
  await expect(choose('restore')).rejects.toThrow(/Keep the live database.*\. Or .*Rebuild DDEV/);
  expect(await keepDdevDatabase('task')).toMatch(/Keep the live database.*\. Or .*Rebuild DDEV/);
});
