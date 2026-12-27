import { schema } from '@haive/database';
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

type Restore = {
  snapshot: string | null;
  restored: boolean;
  started?: boolean;
  renameTables?: number;
  probe?: 'started' | 'miss';
};
const h = vi.hoisted(() => ({
  eventId: 'event',
  last: undefined as Restore | undefined,
  atDispatch: undefined as Restore | undefined,
  tables: '4' as string | null,
  locked: false,
  failed: false,
  exec: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  readdirNoFollow: async () => [],
}));
vi.mock('./runner-activity.js', async (original) => ({
  ...(await original<object>()),
  runnerExecLive: async () => false,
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
        where: () => ({ for: async () => (table === schema.tasks ? [taskRow] : [stepRow]) }),
      }),
    }),
    query: {
      tasks: { findFirst: async () => ({ status: 'running', repositoryId: 'repo' }) },
      taskSteps: { findFirst: async () => undefined },
      taskEvents: { findFirst: async () => h.last && { id: h.eventId, payload: h.last } },
    },
    insert: () => ({
      values: async (row: { id: string; payload: Restore }) => {
        h.eventId = row.id;
        h.last = row.payload;
      },
    }),
  }),
}));
vi.mock('./runner-probe.js', async (original) => ({
  ...(await original<typeof import('./runner-probe.js')>()),
  findTaskRunner: async () => ({ id: 'immutable', running: true }),
  taskRunnerId: async ({ container, pinnedId }: { container: string; pinnedId?: string }) =>
    pinnedId ?? container,
}));
vi.mock('node:child_process', async (original) => {
  const { withRestoreInput } = await import('../../test/support/ddev-restore-exec.js');
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: withRestoreInput(h.exec) }),
    spawn: h.spawn,
  };
});

import {
  ddevHoldsUnrestoredWork,
  restoreEmptyDdevDatabase,
  restoreLatestSnapshot,
} from './ddev-runner.js';

const handle = { taskId: 'task', container: 'runner', projectDir: '/repos/user/project' };
const started = { snapshot: 'saved', restored: false, started: true };
beforeEach(() => {
  vi.clearAllMocks();
  h.last = { ...started };
  h.atDispatch = undefined;
  h.locked = h.failed = false;
  h.tables = '4';
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    const command = args.join(' ');
    if (command.includes('flock -n') && h.locked)
      throw Object.assign(new Error('busy'), { code: 75 });
    if (command.includes('ddev snapshot restore')) {
      h.atDispatch = h.last;
      if (h.failed) throw Object.assign(new Error('failed'), { code: 1 });
    }
    return { stdout: '', stderr: '' };
  });
  h.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {},
    });
    setImmediate(() => {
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

it('settles a started restore with tables only after the runner lock is free', async () => {
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(
    h.exec.mock.calls.some(([, args]) =>
      args.join(' ').includes('flock -n --conflict-exit-code 75 /tmp/haive-ddev-lifecycle.lock'),
    ),
  ).toBe(true);
  expect(h.last?.restored).toBe(true);
  expect(h.atDispatch).toBeUndefined();
});

it.each(['0', '4'])('defers a locked restore with %s tables', async (tables) => {
  h.locked = true;
  h.tables = tables;
  await expect(restoreEmptyDdevDatabase(handle, 'task')).rejects.toMatchObject({ retryable: true });
  expect(h.last).toEqual(started);
  expect(h.atDispatch).toBeUndefined();
});

it('keeps a started restore owed on an unreadable count', async () => {
  h.tables = null;
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(h.last).toEqual(started);
  expect(h.atDispatch).toBeUndefined();
});

it('retries a started restore with a free lock and no tables', async () => {
  h.tables = '0';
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

it('releases the runner on the access pass that settles an interrupted restore', async () => {
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(false);
  expect(h.last?.restored).toBe(true);
  await expect(ddevHoldsUnrestoredWork(handle, 'task')).resolves.toBe(false);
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
