import { serializeError } from '@haive/shared/logger';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => {
  const shared = await original<typeof import('@haive/shared')>();
  return { ...shared, logger: { child: () => ({ warn, info: vi.fn() }) } };
});

const { run, listing, stat, spawned, restore } = vi.hoisted(() => ({
  run: vi.fn(),
  listing: vi.fn(),
  stat: vi.fn(),
  spawned: vi.fn(),
  restore: { owed: vi.fn(), owe: vi.fn(), settle: vi.fn() },
}));
vi.mock('../repo/database-restore.js', async (original) => ({
  RestoreChanged: (await original<typeof import('../repo/database-restore.js')>()).RestoreChanged,
  durabilityKey: async (_db: unknown, id: string) => id,
  startDatabaseRestore: async (
    ...args: Parameters<typeof import('../repo/database-restore.js').startDatabaseRestore>
  ) => {
    args[5].eventId = 'receipt';
  },
  recordDatabaseProbeMiss: async () => {},
  pendingDatabaseRestore: async () => {
    const snapshot = await restore.owed();
    return snapshot === undefined ? undefined : { eventId: 'receipt', snapshot, started: false };
  },
  owedDatabaseRestore: restore.owed,
  recordDatabaseRestoreFailure: restore.owe,
  oweDatabaseRestore: restore.owe,
  settleDatabaseRestore: restore.settle,
}));
vi.mock('../db.js', () => ({ getDb: () => ({}) }));
vi.mock('./runner-probe.js', async (original) => ({
  ...(await original<typeof import('./runner-probe.js')>()),
  taskRunnerId: async ({ container }: { container: string }) => container,
}));
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { withRestoreInput } = await import('../../test/support/ddev-restore-exec.js');
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: withRestoreInput(run) }),
    spawn: spawned,
  };
});
vi.mock('@haive/shared/fs-safe', async () => ({
  ...(await vi.importActual<typeof import('@haive/shared/fs-safe')>('@haive/shared/fs-safe')),
  readdirNoFollow: listing,
  lstatNoFollow: stat,
}));

import {
  DdevSnapshotRestoreError,
  ddevRecoveryFilePresent,
  restoreEmptyDdevDatabase,
  restoreLatestSnapshot,
} from './ddev-runner.js';

const handle = { taskId: 'task', container: 'runner', projectDir: '/repos/user/project' };
const config = (yaml: string) => '# Complete processed project configuration:\n' + yaml;
function snapshotStat(_anchor: string, rel: string) {
  const file = rel.includes('db_snapshots/');
  return {
    kind: file ? 'file' : 'directory',
    stats: { uid: 1000, gid: 1000, mode: file ? 0o400 : 0o500, size: 1, mtimeMs: 1 },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  listing.mockResolvedValue([{ name: 'haive-import-task-postgres_17.zst' }]);
  stat.mockImplementation(snapshotStat);
  restore.owe.mockImplementation(async (_db, _task, snapshot) => {
    restore.owed.mockResolvedValue(snapshot);
  });
  restore.owed.mockResolvedValue(undefined);
});

describe('recovery files available to the DDEV user', () => {
  const file = '.ddev/db_snapshots/haive-import-task-postgres_17.zst';
  it.each([
    [file, 1000, 1000, 0o200, false],
    ['.ddev', 1000, 1000, 0o300, false],
    ['.ddev/db_snapshots', 1000, 1000, 0o300, false],
    ['.ddev/db_snapshots', 1000, 1000, 0o400, false],
    [file, 1000, 1000, 0o044, false],
    [file, 0, 1000, 0o004, false],
    [file, 0, 1000, 0o040, true],
    // Offline recovery cannot tell whether this group belongs to the runner.
    [file, 0, 81, 0o040, false],
    [file, 0, 81, 0o004, false],
    [file, 0, 81, 0o044, true],
    ['.ddev', 0, 81, 0o045, false],
    ['.ddev', 0, 0, 0o005, true],
    [file, 0, 0, 0o004, true],
  ] as const)('checks %s owned by %i:%i with mode %i', async (path, uid, gid, mode, present) => {
    stat.mockImplementation((anchor: string, rel: string) => {
      const entry = snapshotStat(anchor, rel);
      if (rel === path) Object.assign(entry.stats, { uid, gid, mode });
      return entry;
    });
    // A snapshot the runner cannot be shown to read is unknown, never "no snapshot".
    if (present) expect(await ddevRecoveryFilePresent('task', 'user/project')).toBe(true);
    else
      await expect(ddevRecoveryFilePresent('task', 'user/project')).rejects.toThrow(
        'could not be verified as readable',
      );
  });

  it('finds no recovery file when the task has no snapshot', async () => {
    listing.mockResolvedValue([{ name: 'other-postgres_17.zst' }]);
    expect(await ddevRecoveryFilePresent('task', 'user/project')).toBe(false);
  });

  it('judges the snapshot cold recovery would restore, not an older readable one', async () => {
    listing.mockResolvedValue([
      { name: 'haive-import-task-postgres_17.zst' },
      { name: 'haive-migrated-task-postgres_17.zst' },
    ]);
    stat.mockImplementation((anchor: string, rel: string) => {
      const entry = snapshotStat(anchor, rel);
      if (rel.endsWith('haive-migrated-task-postgres_17.zst'))
        Object.assign(entry.stats, { mode: 0o200, mtimeMs: 2 });
      return entry;
    });
    await expect(ddevRecoveryFilePresent('task', 'user/project')).rejects.toThrow(
      'could not be verified as readable',
    );
  });
});

/** A DDEV whose database is configured; `ddev snapshot restore` fails while `fails` says so. */
const database = (fails = () => false) =>
  run.mockImplementation(async (_bin: string, args: string[]) => {
    const command = args.at(-1) ?? '';
    if (command.includes('ddev snapshot restore') && fails())
      throw Object.assign(new Error('failed'), { code: 1, stdout: '', stderr: 'disk full' });
    return {
      stdout: command.includes('configyaml') ? config('omit_containers: []\n') : '',
      stderr: '',
    };
  });

describe('database restoration after no-DB access replacement and later cold recovery', () => {
  it('does not inspect or restore old backups for an explicitly database-free replacement', async () => {
    await restoreLatestSnapshot(handle, 'task', null);
    expect(run).not.toHaveBeenCalled();
    expect(listing).not.toHaveBeenCalled();
  });

  it('ignores retained snapshots on later cold boots when the merged config omits db', async () => {
    run.mockResolvedValue({ stdout: config('omit_containers: [db]\n'), stderr: '' });
    await restoreLatestSnapshot(handle, 'task');
    expect(run).toHaveBeenCalledTimes(1);
    expect(listing).not.toHaveBeenCalled();
  });

  it('settles the cold boot obligation when the merged config explicitly omits db', async () => {
    restore.owed.mockResolvedValue('haive-import-task');
    run.mockResolvedValue({ stdout: config('omit_containers: [db]\n'), stderr: '' });

    await restoreLatestSnapshot(handle, 'task');

    expect(restore.settle).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'task',
      expect.any(Object),
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(listing).not.toHaveBeenCalled();
  });

  it('keeps the obligation when a failed config probe prints an omission', async () => {
    restore.owed.mockResolvedValue('haive-import-task');
    database(() => true).mockRejectedValueOnce(
      Object.assign(new Error('failed'), { code: 1, stdout: config('omit_containers: [db]\n') }),
    );

    await expect(restoreLatestSnapshot(handle, 'task')).rejects.toThrow('could not be restored');

    expect(restore.settle).not.toHaveBeenCalled();
  });

  it('restores a retained snapshot for a configured database', async () => {
    run.mockImplementation(async (_bin: string, args: string[]) => ({
      stdout: args.at(-1)?.includes('configyaml') ? config('omit_containers: []\n') : '',
      stderr: '',
    }));
    await restoreLatestSnapshot(handle, 'task');
    expect(listing).toHaveBeenCalled();
    expect(run).toHaveBeenLastCalledWith(
      'docker',
      expect.arrayContaining([expect.stringContaining('ddev snapshot restore haive-import-task')]),
      expect.anything(),
    );
  });

  it('does not let unreadable configuration waive restoring the exact access snapshot', async () => {
    run.mockImplementation(async (_bin: string, args: string[]) => {
      if (args.at(-1)?.includes('configyaml'))
        throw Object.assign(new Error('failed'), { code: 1 });
      return { stdout: '', stderr: '' };
    });
    await restoreLatestSnapshot(handle, 'task', 'haive-access-task-1');
    expect(listing).not.toHaveBeenCalled();
    expect(run).toHaveBeenLastCalledWith(
      'docker',
      expect.arrayContaining([
        expect.stringContaining('ddev snapshot restore haive-access-task-1'),
      ]),
      expect.anything(),
    );
  });
});

// A replacement cut off between `ddev start` and its restore leaves a serving project with no tables.
describe('a database that came back empty from an interrupted replacement', () => {
  it.each([
    [0, true],
    [3, false],
  ])('with %i tables, restores the newest snapshot: %s', async (tables, restores) => {
    spawned.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => {},
      });
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(`${tables}\n`));
        child.emit('close', 0);
      });
      return child;
    });
    run.mockImplementation(async (_bin: string, args: string[]) => {
      if (args.at(-1)?.includes('ddev snapshot restore')) tables = 4;
      return {
        stdout: args.at(-1)?.includes('configyaml') ? config('omit_containers: []\n') : '',
        stderr: '',
      };
    });

    await restoreEmptyDdevDatabase(handle, 'task');

    expect(
      run.mock.calls.some(([, args]) =>
        (args as string[]).at(-1)?.includes('ddev snapshot restore'),
      ),
    ).toBe(restores);
  });
});

describe('a restore the database is still owed', () => {
  it('logs only the attempt count and exit codes for failed legacy probes', async () => {
    listing.mockResolvedValue([]);
    database(() => true);
    await restoreLatestSnapshot(handle, 'task');
    expect(warn).toHaveBeenCalledWith(
      { taskId: 'task', attempts: 2, exitCodes: [1, 1] },
      expect.stringContaining('no DDEV DB snapshot'),
    );
  });

  it('scrubs restore diagnostics before choosing the tail', async () => {
    const secret = randomBytes(16).toString('hex');
    run.mockImplementation(async (_bin, args) => {
      if (args.at(-1).includes('snapshot restore'))
        throw Object.assign(new Error('failed'), {
          code: 1,
          stderr: 'password=' + secret + '\nCannot open /private/file.sql\nDisk full',
        });
      return { stdout: config('omit_containers: []\n'), stderr: '' };
    });
    const err = await restoreLatestSnapshot(handle, 'task', 'saved').catch((e: Error) => e);
    expect(err).toBeInstanceOf(DdevSnapshotRestoreError);
    expect(String(err)).toContain('Disk full');
    expect(String(err)).not.toContain('/private/');
    expect(String(err)).not.toContain(secret);
    expect(serializeError(err)).toEqual({ type: 'DdevSnapshotRestoreError', code: 1 });
  });

  it('keeps stderr in its own key block when the locked restore fails', async () => {
    const first = 'OPENSSH ' + 'PRIVATE KEY-----';
    const second = 'RSA ' + 'PRIVATE KEY-----';
    const body = randomBytes(48).toString('base64');
    run.mockImplementation(async (_bin, args) => {
      if (args.at(-1).includes('snapshot restore'))
        throw Object.assign(new Error('failed'), {
          code: 1,
          // The leading R is the lock's readiness byte.
          stdout: 'R-----BEGIN ' + first + '\n',
          // With a shared scanner the first end marker closes the only tracked key.
          stderr: ['-----BEGIN ' + second, '-----END ' + first, body, '-----END ' + second].join(
            '\n',
          ),
        });
      return { stdout: config('omit_containers: []\n'), stderr: '' };
    });
    const err = await restoreLatestSnapshot(handle, 'task', 'saved').catch((e: Error) => e);
    expect(err).toBeInstanceOf(DdevSnapshotRestoreError);
    expect(String(err).includes(body)).toBe(false);
  });

  it('records the snapshot it could not restore, and settles it once one restores', async () => {
    let failing = true;
    database(() => failing);

    await expect(restoreLatestSnapshot(handle, 'task')).rejects.toBeInstanceOf(
      DdevSnapshotRestoreError,
    );

    expect(restore.owe).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      'haive-import-task',
      undefined,
      expect.any(Object),
    );
    expect(restore.settle).not.toHaveBeenCalled();
    failing = false;
    await restoreLatestSnapshot(handle, 'task');
    expect(restore.settle).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      expect.any(Object),
      'report',
    );
  });

  it('restores the owed snapshot ahead of a newer one', async () => {
    restore.owed.mockResolvedValue('haive-access-task-0');
    database();

    await restoreLatestSnapshot(handle, 'task');

    expect(run).toHaveBeenLastCalledWith(
      'docker',
      expect.arrayContaining([
        expect.stringContaining('ddev snapshot restore haive-access-task-0'),
      ]),
      expect.anything(),
    );
    expect(listing).not.toHaveBeenCalled();
    expect(restore.settle).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      expect.any(Object),
      'report',
    );
  });

  it('keeps the restore owed and says retry when the lifecycle lock is busy', async () => {
    run.mockImplementation(async (_bin: string, args: string[]) => {
      const command = args.at(-1) ?? '';
      if (command.includes('ddev snapshot restore'))
        throw Object.assign(new Error('busy'), { code: 75, stdout: '', stderr: '' });
      return {
        stdout: command.includes('configyaml') ? config('omit_containers: []\n') : '',
        stderr: '',
      };
    });

    const failure = await restoreLatestSnapshot(handle, 'task').catch((err: unknown) => err);

    expect(failure).not.toBeInstanceOf(DdevSnapshotRestoreError);
    expect(failure).toMatchObject({ retryable: true });
    expect(restore.owe).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      'haive-import-task',
      undefined,
      expect.any(Object),
    );
    expect(restore.settle).not.toHaveBeenCalled();
  });

  it('keeps an unnamed obligation owed when a snapshot cannot be inspected', async () => {
    restore.owed.mockResolvedValue(null);
    // As fs-safe reads it: lenient folds the I/O error into null, strict throws it.
    stat.mockImplementation(async (_anchor: string, _rel: string, opts?: { strict?: boolean }) => {
      if (opts?.strict) throw Object.assign(new Error('io'), { code: 'EIO' });
      return null;
    });
    database();

    await expect(restoreLatestSnapshot(handle, 'task')).rejects.toThrow('io');

    expect(restore.settle).not.toHaveBeenCalled();
  });

  it('settles an unnamed obligation when the task has no snapshot on disk', async () => {
    restore.owed.mockResolvedValue(null);
    listing.mockResolvedValue([{ name: 'haive-import-other-postgres_17.zst' }]);
    database(() => true);
    await restoreLatestSnapshot(handle, 'task');
    expect(restore.settle).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'task',
      expect.any(Object),
    );
    expect(run).toHaveBeenCalledTimes(1); // Only the config read.
  });

  it('records a restore as owed when the snapshots cannot be listed', async () => {
    listing.mockRejectedValue(new Error('directory unreadable'));
    database();

    await expect(restoreLatestSnapshot(handle, 'task')).rejects.toThrow('directory unreadable');

    expect(restore.owe).toHaveBeenCalledWith(
      expect.anything(),
      'task',
      null,
      undefined,
      expect.any(Object),
    );
  });
});

// Whatever filled it since is work a restore would drop, so it stays owed and 11g refuses.
it('leaves an owed database that has tables as it is', async () => {
  restore.owed.mockResolvedValue('haive-access-task-0');
  database();
  spawned.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {},
    });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('3\n'));
      child.emit('close', 0);
    });
    return child;
  });

  await restoreEmptyDdevDatabase(handle, 'task');

  expect(
    run.mock.calls.some(([, args]) => (args as string[]).at(-1)?.includes('ddev snapshot restore')),
  ).toBe(false);
});

it('distinguishes a restore changed during the table count without logging snapshot names', async () => {
  database();
  restore.owed.mockResolvedValue('new-snapshot');
  const result = restoreLatestSnapshot(handle, 'task', undefined, {
    owed: 'old-snapshot',
    eventId: 'old-receipt',
  });
  await expect(result).rejects.toThrow(/changed to new-snapshot/);
  expect(serializeError(await result.catch((error) => error))).toEqual({
    type: 'DdevSnapshotRestoreError',
    code: 'restore_changed_during_count',
  });
});

it('does not fall back to a durability snapshot if the rename settled after the empty count', async () => {
  restore.owed.mockResolvedValueOnce('haive-pre-rename-task-saved');
  database();
  spawned.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {},
    });
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('0\n'));
      child.emit('close', 0);
    });
    return child;
  });
  await restoreEmptyDdevDatabase(handle, 'task');
  expect(run.mock.calls.some(([, args]) => args.at(-1).includes('ddev snapshot restore'))).toBe(
    false,
  );
  expect(restore.settle).not.toHaveBeenCalled();
});
