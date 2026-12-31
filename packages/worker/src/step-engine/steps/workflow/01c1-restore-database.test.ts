import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formSchemaSchema } from '@haive/shared';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { abortDdevTurn } from '../../../../test/support/ddev-turn.js';
import { TaskCancelledError, type StepContext } from '../../step-definition.js';
import { advanceStep, willSkipBeforeAdmission } from '../../step-runner.js';
import { DdevRunnerStartError } from '../../../sandbox/ddev-runner.js';
import { ddevEnvStep } from './01c-ddev-env.js';
import { databaseRestoreForm, restoreDatabaseStep } from './01c1-restore-database.js';

// The pending restore has no park to fold. The fake DB cannot run the timing SQL.
vi.mock('../../../queues/cli-park-timing.js', () => ({ foldCliParkOnResume: async () => {} }));
const warning = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../step-ownership.js', async (original) => ({
  ...(await original<typeof import('../../step-ownership.js')>()),
  appendStepWarning: warning,
}));
const recovery = vi.hoisted(() => ({
  list: vi.fn(),
  stat: vi.fn(),
  key: vi.fn(async (_db: unknown, taskId: string) => taskId),
}));
vi.mock('../../../repo/database-restore.js', async (original) => ({
  ...(await original<typeof import('../../../repo/database-restore.js')>()),
  durabilityKey: recovery.key,
}));
function recoveryStat(_anchor: string, rel: string) {
  const file = rel.includes('db_snapshots/');
  return {
    kind: file ? 'file' : 'directory',
    stats: { uid: 1000, gid: 1000, mode: file ? 0o600 : 0o700, size: 1, mtimeMs: 1 },
  };
}
const cleanup = vi.hoisted(() => ({
  ensure: vi.fn(async () => ({ container: 'test', projectDir: '/repos/test' })),
  tables: vi.fn(async (): Promise<number | null> => 1),
  remove: vi.fn(),
  importDb: vi.fn(async () => ({ exitCode: 0, output: 'imported' })),
  snapshot: vi.fn(),
}));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  removeNoFollow: cleanup.remove,
  readdirNoFollow: recovery.list,
  lstatNoFollow: recovery.stat,
  readTextNoFollow: async () => null,
}));
vi.mock('./_app-runtime.js', () => ({
  ensureDdevWithProgress: cleanup.ensure,
  withDdevProgress: async (_ctx: unknown, _label: string, fn: (onLine: () => void) => unknown) =>
    fn(() => {}),
}));
vi.mock('../../../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/ddev-runner.js')>()),
  ddevImportDb: cleanup.importDb,
  ddevCountTables: cleanup.tables,
  ddevSnapshot: cleanup.snapshot,
  sniffDumpFormat: async () => ({ pgRestore: false, gzipped: false }),
}));

const detected = {
  repoSubpath: 'test',
  workspace: null,
  dbUploadId: null,
  dumpWorkerPath: null,
  dumpRunnerPath: null,
  databaseSnapshotId: 'snapshot-A',
  snapshotEngine: 'postgres',
  checkpoint: {
    id: 'snapshot-A',
    sourceTaskId: 'task-A',
    sourceTaskTitle: 'Installed Drupal',
    createdAt: new Date('2026-10-05T08:30:00Z'),
    engine: 'postgres',
    engineVersion: '17',
  },
};
describe('database restoration decisions', () => {
  it('offers restore or continue without restoring, and requires manual input', () => {
    const form = databaseRestoreForm(detected)!;
    expect(formSchemaSchema.safeParse(form).success).toBe(true);
    expect(form.autoSubmit).toBe(false);
    expect(restoreDatabaseStep.metadata.alwaysWaitForUser).toBe(true);
    expect(form.fields.find((f) => f.id === 'action')).toMatchObject({
      default: 'restore:snapshot-A',
      options: [
        { value: 'skip', label: expect.any(String) },
        {
          value: 'restore:snapshot-A',
          label: 'Restore this saved database checkpoint (2026-10-05T08:30:00.000Z · postgres 17)',
        },
      ],
    });
    expect(form.fields.find((f) => f.id === 'checkpoint')).toMatchObject({
      body: '**Database checkpoint:** `2026-10-05T08:30:00.000Z · postgres 17`',
    });
    expect(form.fields.find((f) => f.id === 'sourceTask')).toMatchObject({
      body: '**Saved by task:**\n\nInstalled Drupal\n\n[Open source task](/tasks/task-A)',
    });
  });
  it('renders persisted checkpoint timestamps and omits the choice when an upload overrides it', () => {
    expect(
      databaseRestoreForm(JSON.parse(JSON.stringify(detected)))!.fields.find(
        (f) => f.id === 'checkpoint',
      ),
    ).toMatchObject({ body: expect.stringContaining('2026-10-05T08:30:00.000Z') });
    expect(databaseRestoreForm({ ...detected, dbUploadId: 'upload-A' })).toBeNull();
    expect(databaseRestoreForm({ ...detected, databaseSnapshotId: null })).toBeNull();
  });
});

describe('shouldRun for a task that carries an uploaded dump', () => {
  afterEach(() => vi.restoreAllMocks());

  // A failed task that ended 25 h ago, the age at which the upload reaper takes its dump.
  function failedTask(
    dump: { status: string },
    imported = false,
    siblingImported: false | 'state' | 'step' | 'none' = false,
    siblingStatus = 'completed',
  ): StepContext {
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskEvents: schema.taskEvents,
      dbUploads: schema.dbUploads,
      taskDatabaseStates: schema.taskDatabaseStates,
      taskSteps: schema.taskSteps,
    });
    const userId = randomUUID();
    const dumpId = randomUUID();
    const taskId = randomUUID();
    fake.insert(schema.dbUploads, {
      id: dumpId,
      userId,
      filename: 'project.sql',
      dumpFormat: 'sql',
      totalSize: 1,
      chunkSize: 1,
      dumpPath: '/unused/project.sql',
      status: dump.status,
    });
    fake.insert(schema.tasks, {
      id: taskId,
      userId,
      dbUploadId: dumpId,
      status: 'failed',
      updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });
    if (imported) {
      fake.insert(schema.taskDatabaseStates, {
        taskId,
        repositoryId: randomUUID(),
        baseRevision: 0,
        importedAt: new Date(),
      });
    }
    if (siblingImported) {
      const sibling = randomUUID();
      fake.insert(schema.tasks, { id: sibling, userId, dbUploadId: dumpId, status: siblingStatus });
      if (siblingImported === 'state')
        fake.insert(schema.taskDatabaseStates, {
          taskId: sibling,
          repositoryId: randomUUID(),
          baseRevision: 0,
          importedAt: new Date(),
        });
      // An import before T593: no importedAt, only the step row's output says so.
      fake.insert(schema.taskSteps, {
        id: randomUUID(),
        taskId: sibling,
        stepId: '01c1-restore-database',
        status: 'done',
        output: { imported: siblingImported === 'step' },
      });
    }
    vi.spyOn(ddevEnvStep, 'shouldRun').mockResolvedValue(true);
    return { db: fake.db, taskId } as unknown as StepContext;
  }

  it('keeps an imported but unconsumed dump available only to its original task', async () => {
    await expect(
      restoreDatabaseStep.shouldRun!(failedTask({ status: 'complete' }, true)),
    ).resolves.toBe(true);
    await expect(
      restoreDatabaseStep.shouldRun!(failedTask({ status: 'complete' }, false, 'state', 'failed')),
    ).rejects.toThrow(/another task/);
  });

  it('releases the recovery reservation when the holder has ended', async () => {
    await expect(
      restoreDatabaseStep.shouldRun!(failedTask({ status: 'complete' }, false, 'state')),
    ).resolves.toBe(true);
  });

  it('skips, as before T593, a consumed dump no task has a recorded import of', async () => {
    // Imports before T593 stamped no importedAt: this may be the task that consumed it.
    expect(await restoreDatabaseStep.shouldRun!(failedTask({ status: 'consumed' }))).toBe(false);
  });

  it('skips when a sibling names the dump but never imported it', async () => {
    expect(
      await restoreDatabaseStep.shouldRun!(failedTask({ status: 'consumed' }, false, 'none')),
    ).toBe(false);
  });

  it('skips a dump this task imported, even when a sibling also recorded an import', async () => {
    expect(
      await restoreDatabaseStep.shouldRun!(failedTask({ status: 'consumed' }, true, 'state')),
    ).toBe(false);
  });

  it.each(['state', 'step'] as const)(
    'refuses a dump a sibling imported, recorded by its %s',
    async (evidence) => {
      await expect(
        restoreDatabaseStep.shouldRun!(failedTask({ status: 'consumed' }, false, evidence)),
      ).rejects.toThrow('already used by another task');
    },
  );

  it('runs for a complete dump', async () => {
    expect(await restoreDatabaseStep.shouldRun!(failedTask({ status: 'complete' }))).toBe(true);
  });

  it('skips a consumed dump this task already imported', async () => {
    expect(await restoreDatabaseStep.shouldRun!(failedTask({ status: 'consumed' }, true))).toBe(
      false,
    );
  });

  it.each(['missing', 'migration', 'cached'])(
    'checks recovery after consumption (%s)',
    async (scenario) => {
      const ctx = failedTask({ status: 'consumed' }, true);
      const task = (await ctx.db.query.tasks.findFirst())!;
      const repositoryId = randomUUID();
      const subpath = `${task.userId}/${repositoryId}/.haive/worktrees/new`;
      const root = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
      Object.assign(ctx, {
        repoPath: `${root}/${task.userId}/${repositoryId}`,
        taskStepId: randomUUID(),
        logger: { warn: vi.fn() },
      });
      await ctx.db
        .update(schema.tasks)
        .set({ repositoryId, worktreeBranch: 'new' })
        .where(eq(schema.tasks.id, ctx.taskId));
      warning.mockClear();
      cleanup.snapshot.mockClear();
      recovery.key.mockImplementation(async (_db, id) => id);
      recovery.list.mockResolvedValue(
        scenario === 'migration'
          ? [{ name: `haive-migrated-${ctx.taskId}-postgres_17.zst` }]
          : [{ name: `superseded-haive-import-${ctx.taskId}-postgres_17.zst` }],
      );
      recovery.stat.mockImplementation(recoveryStat);
      if (scenario !== 'cached') {
        expect(await restoreDatabaseStep.shouldRun!(ctx)).toBe(scenario === 'missing');
        expect(warning).not.toHaveBeenCalled();
        if (scenario === 'migration') return;
      }
      const input =
        scenario === 'cached'
          ? {
              ...detected,
              dbUploadId: task.dbUploadId,
              databaseSnapshotId: null,
              repoSubpath: subpath,
              dumpRunnerPath: '/repos/dump.sql',
            }
          : await restoreDatabaseStep.detect!(ctx);
      await expect(
        restoreDatabaseStep.apply(ctx, {
          detected: input,
          formValues: {},
          iteration: 0,
          llmOutput: null,
          previousIterations: [],
        }),
      ).resolves.toEqual({ imported: false });
      expect(cleanup.snapshot).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        ctx.db,
        ctx.taskStepId,
        expect.stringMatching(/database starts empty.*earlier worktree/i),
      );
      const note = warning.mock.calls.flat().join(' ');
      expect(note).toContain(`.ddev/db_snapshots/haive-import-${ctx.taskId}`);
      // A later migration or access switch leaves a newer recovery point than the import.
      expect(note).toContain(`.ddev/db_snapshots/haive-migrated-${ctx.taskId}`);
      expect(note).toContain(`.ddev/db_snapshots/haive-access-${ctx.taskId}`);
      expect(note).toMatch(/newest/);
      expect(note).not.toContain(root);
      expect(note).not.toContain(subpath);
    },
  );

  it('says a consumed upload could not be checked when its snapshot listing fails', async () => {
    const ctx = failedTask({ status: 'consumed' }, true);
    const task = (await ctx.db.query.tasks.findFirst())!;
    const repositoryId = randomUUID();
    const root = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
    Object.assign(ctx, {
      repoPath: `${root}/${task.userId}/${repositoryId}`,
      taskStepId: randomUUID(),
      logger: { warn: vi.fn() },
    });
    await ctx.db
      .update(schema.tasks)
      .set({ repositoryId, worktreeBranch: 'new' })
      .where(eq(schema.tasks.id, ctx.taskId));
    warning.mockClear();
    recovery.key.mockImplementation(async (_db, id) => id);
    recovery.stat.mockImplementation(recoveryStat);
    recovery.list.mockRejectedValue(Object.assign(new Error('read failed'), { code: 'EIO' }));
    expect(await restoreDatabaseStep.shouldRun!(ctx)).toBe(true);
    const detected = await restoreDatabaseStep.detect!(ctx);
    await expect(
      restoreDatabaseStep.apply(ctx, {
        detected,
        formValues: {},
        iteration: 0,
        llmOutput: null,
        previousIterations: [],
      }),
    ).resolves.toEqual({ imported: false });
    const note = warning.mock.calls.flat().join(' ');
    expect(note).toMatch(/could not be checked/);
    expect(note).not.toMatch(/No recovery snapshot was found|starts empty/);
  });

  it('refuses a cached detection if another task consumed the upload before apply', async () => {
    const ctx = failedTask({ status: 'consumed' }, false, 'state');
    const task = await ctx.db.query.tasks.findFirst();
    await expect(
      restoreDatabaseStep.apply(ctx, {
        detected: {
          ...detected,
          dbUploadId: task!.dbUploadId,
          databaseSnapshotId: null,
          dumpRunnerPath: '/repos/dump.sql',
        },
        formValues: {},
        iteration: 0,
        llmOutput: null,
        previousIterations: [],
      }),
    ).rejects.toThrow('already used by another task');
  });

  it('fails a Retry whose dump the reaper cancelled, saying the dump must be uploaded again', async () => {
    const ctx = failedTask({ status: 'cancelled' });

    const run = restoreDatabaseStep.shouldRun!(ctx);

    await expect(run).rejects.toThrow('removed after the task ended');
    await expect(run).rejects.toThrow('Upload it again');
  });

  it('skips a cancelled dump the task has already imported', async () => {
    const ctx = failedTask({ status: 'cancelled' }, true);

    expect(await restoreDatabaseStep.shouldRun!(ctx)).toBe(false);
  });

  it('fails a Retry whose dump the reaper has claimed and not yet removed, the same way', async () => {
    const ctx = failedTask({ status: 'reaping' });

    const run = restoreDatabaseStep.shouldRun!(ctx);

    await expect(run).rejects.toThrow('removed after the task ended');
    await expect(run).rejects.toThrow('Upload it again');
  });

  it('skips a reaping dump the task has already imported', async () => {
    const ctx = failedTask({ status: 'reaping' }, true);

    expect(await restoreDatabaseStep.shouldRun!(ctx)).toBe(false);
  });

  it('fails a Retry whose dump the reaper gave up removing, the same way', async () => {
    const ctx = failedTask({ status: 'reap_failed' });

    await expect(restoreDatabaseStep.shouldRun!(ctx)).rejects.toThrow(
      'removed after the task ended',
    );
  });
});

describe('uploaded dump cleanup after import', () => {
  const failures = [
    'project import',
    'none',
    'cleanup',
    'sibling',
    'owed',
    'snapshot',
    'missing',
    'throw',
    'stop',
    'unknown count',
    'shared unknown count',
  ];
  it.each(failures)('T986-76 handles the post-import snapshot (failure: %s)', async (failure) => {
    warning.mockClear();
    cleanup.snapshot.mockReset().mockResolvedValue({
      exitCode: failure === 'snapshot' ? 17 : 0,
      output: 'private snapshot output',
      snapshotFile: failure === 'missing' || failure === 'snapshot' ? undefined : 'saved.zst',
    });
    const fake = createFakeDb({
      dbUploads: schema.dbUploads,
      taskEvents: schema.taskEvents,
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      taskDatabaseStates: schema.taskDatabaseStates,
    });
    const repositoryId = randomUUID();
    const taskId = randomUUID();
    const taskStepId = randomUUID();
    const userId = randomUUID();
    const dumpId = randomUUID();
    const root = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
    const rel = `_uploads/${userId}/db-${dumpId}.sql`;
    const err = Object.assign(new Error('the removal failed'), { code: 'EACCES' });
    cleanup.remove.mockReset();
    if (failure === 'cleanup') cleanup.remove.mockRejectedValue(err);
    else cleanup.remove.mockResolvedValue(true);
    fake.insert(schema.dbUploads, {
      id: dumpId,
      userId,
      filename: 'project.sql',
      dumpFormat: 'sql',
      totalSize: 1,
      chunkSize: 1,
      dumpPath: `${root}/${rel}`,
      status: 'complete',
    });
    fake.insert(schema.tasks, {
      id: taskId,
      userId,
      repositoryId,
      dbUploadId: dumpId,
      status: 'running',
      orchestrationEpoch: 0,
    });
    fake.insert(schema.taskSteps, { id: taskStepId, taskId, status: 'running' });
    fake.insert(schema.taskDatabaseStates, {
      taskId,
      repositoryId,
      baseRevision: 0,
      importedAt: null,
    });
    const stop = new AbortController();
    if (failure === 'owed')
      cleanup.snapshot.mockResolvedValueOnce({ exitCode: 1, output: '', restoreOwed: true });
    if (failure === 'throw')
      cleanup.snapshot.mockRejectedValueOnce(new Error('private snapshot output'));
    if (failure === 'stop')
      cleanup.snapshot.mockImplementationOnce((_handle, _name, opts) =>
        abortDdevTurn(stop, opts.signal),
      );
    const warn = vi.fn();
    const ctx = {
      db: fake.db,
      taskId,
      taskStepId,
      throwIfCancelled() {},
      logger: { warn },
      signal: stop.signal,
      emitProgress: async () => {},
    } as unknown as StepContext;

    const apply = () =>
      restoreDatabaseStep.apply(ctx, {
        detected: {
          ...detected,
          dbUploadId: dumpId,
          databaseSnapshotId: null,
          snapshotEngine: null,
          dumpWorkerPath: `${root}/${rel}`,
          dumpRunnerPath: `/repos/${rel}`,
        },
        formValues: {},
        iteration: 0,
        llmOutput: null,
        previousIterations: [],
      });

    if (failure === 'project import') {
      cleanup.importDb.mockResolvedValueOnce({ exitCode: 1, output: 'invalid SQL' });
      const result = apply();
      await expect(result).rejects.toThrow('ddev import-db failed: invalid SQL');
      await expect(result).rejects.not.toBeInstanceOf(DdevRunnerStartError);
      expect(cleanup.snapshot).not.toHaveBeenCalled();
      return;
    }
    if (failure.endsWith('unknown count')) cleanup.tables.mockResolvedValueOnce(null);
    if (failure === 'sibling' || failure === 'shared unknown count')
      cleanup.snapshot.mockImplementationOnce(async () => {
        const sibling = randomUUID();
        fake.insert(schema.tasks, { id: sibling, userId, dbUploadId: dumpId, status: 'failed' });
        fake.insert(schema.taskDatabaseStates, {
          taskId: sibling,
          repositoryId,
          baseRevision: 0,
          importedAt: new Date(),
        });
        return { exitCode: 0, output: '', snapshotFile: 'saved.zst' };
      });
    const result = apply();
    if (failure === 'stop') {
      await expect(result).rejects.toBeInstanceOf(TaskCancelledError);
      return;
    }
    expect(await result).toEqual({ imported: true });
    expect(cleanup.ensure).toHaveBeenLastCalledWith(ctx, detected.repoSubpath, {
      handlesPendingRestore: true,
    });
    expect(cleanup.snapshot.mock.lastCall?.[2].signal).toBe(ctx.signal);
    if (failure.endsWith('unknown count')) {
      expect(cleanup.snapshot).toHaveBeenCalledOnce();
      expect(fake.rows(schema.dbUploads)[0]?.status).toBe('complete');
      expect(cleanup.remove).not.toHaveBeenCalled();
      expect(
        fake
          .rows(schema.taskEvents)
          .some((row) => row.eventType === 'ddev.database.upload_snapshot'),
      ).toBe(false);
      expect(warning.mock.calls.flat().join(' ')).toMatch(/table count.*dump was kept/i);
      return;
    }
    if (failure === 'sibling') {
      expect(fake.rows(schema.taskDatabaseStates)[0]?.importedAt).toBeInstanceOf(Date);
      expect(fake.rows(schema.dbUploads)[0]?.status).toBe('complete');
      expect(cleanup.remove).not.toHaveBeenCalled();
      return;
    }
    if (failure === 'owed') {
      expect(warning.mock.calls.flat().join(' ')).toMatch(/restore.*owed/i);
      expect(cleanup.remove).not.toHaveBeenCalled();
      return;
    }
    if (failure === 'snapshot' || failure === 'missing' || failure === 'throw') {
      expect(fake.rows(schema.taskDatabaseStates)[0]?.importedAt).toBeInstanceOf(Date);
      expect(fake.rows(schema.dbUploads)[0]?.status).toBe('complete');
      expect(cleanup.remove).not.toHaveBeenCalled();
      expect(warning.mock.calls.flat().join(' ')).toMatch(/upload.*kept.*Retry.*recovery point/i);
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private snapshot output');
      // The fake database cannot evaluate the restore event's greatest() timestamp.
      await fake.db
        .update(schema.taskEvents)
        .set({ createdAt: new Date() })
        .where(eq(schema.taskEvents.taskId, taskId));
      cleanup.snapshot.mockResolvedValueOnce({
        exitCode: 0,
        output: '',
        snapshotFile: 'saved.zst',
      });
      await expect(apply()).resolves.toEqual({ imported: true });
    }
    expect(cleanup.remove).toHaveBeenCalledExactlyOnceWith(root, rel);
    expect(fake.rows(schema.dbUploads)).toHaveLength(1);
    expect(fake.rows(schema.dbUploads)[0]?.status).toBe('consumed');
    expect(fake.rows(schema.taskDatabaseStates)[0]?.importedAt).toBeInstanceOf(Date);
    if (failure === 'snapshot') {
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { taskId, exitCode: 17 },
        'ddev import snapshot non-zero (continuing)',
      );
    } else if (failure === 'missing' || failure === 'throw') {
      expect(warn).toHaveBeenCalledOnce();
    } else if (failure === 'cleanup') {
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { cause: { name: 'Error', code: 'EACCES' }, taskId: ctx.taskId, dbUploadId: dumpId },
        'imported database dump was not removed',
      );
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  });
});

describe('Shared dump before expiry', () => {
  afterEach(() => vi.restoreAllMocks());
  const scenarios = [
    'retry',
    'consume',
    'first import',
    'missing',
    'empty',
    'directory',
    'unreadable',
    'write-only file',
    'unreadable directory',
    'moved',
    'legacy',
    'old key',
    'unverified retry',
  ];
  it.each(scenarios)(
    'shares a dump until each unfinished task has a verified snapshot (%s)',
    async (scenario) => {
      vi.spyOn(ddevEnvStep, 'shouldRun').mockResolvedValue(true);
      const fake = createFakeDb({
        tasks: schema.tasks,
        repositories: schema.repositories,
        taskSteps: schema.taskSteps,
        taskEvents: schema.taskEvents,
        taskDatabaseStates: schema.taskDatabaseStates,
        dbUploads: schema.dbUploads,
      });
      const userId = randomUUID();
      const dbUploadId = randomUUID();
      const root = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
      const rel = `_uploads/${userId}/db-${dbUploadId}.sql`;
      const dumpWorkerPath = `${root}/${rel}`;
      fake.insert(schema.dbUploads, {
        id: dbUploadId,
        userId,
        status: 'complete',
        dumpPath: dumpWorkerPath,
      });
      function importer() {
        const taskId = randomUUID();
        const repositoryId = randomUUID();
        fake.insert(schema.repositories, {
          id: repositoryId,
          storagePath: `${root}/${userId}/${repositoryId}`,
        });
        const taskStepId = randomUUID();
        fake.insert(schema.tasks, {
          id: taskId,
          userId,
          repositoryId,
          dbUploadId,
          worktreeBranch: 'original',
          status: 'running',
          orchestrationEpoch: 0,
        });
        fake.insert(schema.taskSteps, { id: taskStepId, taskId, status: 'running' });
        fake.insert(schema.taskDatabaseStates, {
          taskId,
          repositoryId,
          baseRevision: 0,
          importedAt: scenario === 'first import' ? null : new Date(),
        });
        return {
          db: fake.db,
          repoPath: `${root}/${userId}/${repositoryId}`,
          workspacePath: `${root}/${userId}/${repositoryId}/.haive/worktrees/original`,
          taskId,
          taskStepId,
          throwIfCancelled() {},
          emitProgress: async () => {},
          logger: { warn: vi.fn() },
        } as unknown as StepContext;
      }
      const first = importer();
      const second = importer();
      // A receipt for another upload cannot release this recovery copy.
      fake.insert(schema.taskEvents, {
        taskId: second.taskId,
        eventType: 'ddev.database.upload_snapshot',
        payload: { uploadId: randomUUID(), snapshotFile: 'previous.zst' },
      });
      let stamp = 0;
      const apply = async (ctx: StepContext) => {
        const result = await restoreDatabaseStep.apply(ctx, {
          detected: {
            ...detected,
            workspace: ctx.workspacePath,
            repoSubpath: ctx.workspacePath.slice(root.length + 1),
            dbUploadId,
            dumpWorkerPath,
            dumpRunnerPath: `/repos/${rel}`,
            databaseSnapshotId: null,
            snapshotEngine: null,
          },
          formValues: {},
          iteration: 0,
          llmOutput: null,
          previousIterations: [],
        });
        // The fake database cannot evaluate the restore event's greatest() timestamp.
        for (const row of fake.rows(schema.taskEvents)) {
          if (row.eventType === 'ddev.database.restore' && !(row.createdAt instanceof Date)) {
            await fake.db
              .update(schema.taskEvents)
              .set({ createdAt: new Date(++stamp) })
              .where(eq(schema.taskEvents.id, row.id as string));
          }
        }
        return result;
      };
      cleanup.remove.mockReset().mockResolvedValue(true);
      const file = (id: string) => `haive-import-${id}-postgres_17.zst`;
      const live = `${first.taskId}-live-${randomUUID()}`;
      recovery.key.mockImplementation(async (_db, id) =>
        scenario === 'old key' && id === first.taskId ? live : id,
      );
      recovery.list.mockImplementation(async (anchor: string, dir: string) => {
        if (anchor === second.repoPath) return [{ name: file(second.taskId) }];
        if (anchor !== first.repoPath || !dir.endsWith('/.ddev/db_snapshots')) return null;
        if (scenario === 'unreadable') throw Object.assign(new Error(), { code: 'EACCES' });
        if (scenario === 'missing') return null;
        return [{ name: file(first.taskId) }];
      });
      recovery.stat.mockImplementation((anchor: string, rel: string) => {
        const entry = recoveryStat(anchor, rel);
        if (anchor !== first.repoPath) return entry;
        if (entry.kind === 'file') {
          if (scenario === 'directory') entry.kind = 'directory';
          if (scenario === 'empty') entry.stats.size = 0;
          if (scenario === 'write-only file') entry.stats.mode = 0o200;
        } else if (scenario === 'unreadable directory') entry.stats.mode = 0o300;
        return entry;
      });
      cleanup.snapshot.mockReset().mockImplementation(async (_handle, name: string) => ({
        exitCode: 0,
        output: '',
        snapshotFile: name + '-postgres_17.zst',
      }));
      await expect(apply(first)).resolves.toEqual({ imported: true });
      expect(cleanup.remove).not.toHaveBeenCalled();
      expect(fake.rows(schema.dbUploads)[0]?.status).toBe('complete');
      if (scenario === 'unverified retry') {
        // A new snapshot at the deterministic name cannot revive the old verification.
        recovery.list.mockResolvedValueOnce(null);
        cleanup.tables.mockResolvedValueOnce(null);
        await expect(apply(first)).resolves.toEqual({ imported: true });
        expect(await restoreDatabaseStep.shouldRun!(first)).toBe(true);
        await expect(apply(second)).resolves.toEqual({ imported: true });
        expect(cleanup.remove).not.toHaveBeenCalled();
        return;
      }
      if (scenario === 'moved') {
        await fake.db
          .update(schema.tasks)
          .set({ worktreeBranch: 'new' })
          .where(eq(schema.tasks.id, first.taskId));
        first.workspacePath = first.repoPath + '/.haive/worktrees/new';
      }
      if (scenario === 'legacy') {
        await fake.db
          .update(schema.taskEvents)
          .set({ payload: { uploadId: dbUploadId, snapshotFile: file(first.taskId) } })
          .where(eq(schema.taskEvents.taskId, first.taskId));
      }
      if (!['retry', 'consume', 'first import'].includes(scenario)) {
        await expect(apply(second)).resolves.toEqual({ imported: true });
        expect.soft(fake.rows(schema.dbUploads)[0]?.status).toBe('complete');
        expect.soft(cleanup.remove).not.toHaveBeenCalled();
        expect.soft(await restoreDatabaseStep.shouldRun!(first)).toBe(true);
        await expect(apply(first)).resolves.toEqual({ imported: true });
        return;
      }
      expect(fake.rows(schema.taskEvents)).toContainEqual(
        expect.objectContaining({
          taskId: first.taskId,
          eventType: 'ddev.database.upload_snapshot',
          payload: expect.objectContaining({
            workspace: first.workspacePath.slice(root.length + 1),
          }),
        }),
      );
      if (scenario === 'retry') {
        expect(await restoreDatabaseStep.shouldRun!(first)).toBe(false);
        await expect(apply(first)).resolves.toEqual({ imported: false });
        expect(cleanup.snapshot).toHaveBeenCalledOnce();
        cleanup.snapshot.mockResolvedValueOnce({ exitCode: 0, output: '' });
        await expect(apply(second)).resolves.toEqual({ imported: true });
        expect(cleanup.remove).not.toHaveBeenCalled();
        expect(await restoreDatabaseStep.shouldRun!(first)).toBe(false);
      }
      expect(await restoreDatabaseStep.shouldRun!(second)).toBe(true);
      await expect(apply(second)).resolves.toEqual({ imported: true });
      expect(fake.rows(schema.dbUploads)[0]?.status).toBe('consumed');
      expect(cleanup.remove).toHaveBeenCalledExactlyOnceWith(root, rel);
      for (const ctx of [first, second])
        expect(await restoreDatabaseStep.shouldRun!(ctx)).toBe(false);
    },
  );

  it('does not silently skip an upload consumed by a different task', async () => {
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskDatabaseStates: schema.taskDatabaseStates,
      dbUploads: schema.dbUploads,
      taskSteps: schema.taskSteps,
    });
    const repositoryId = randomUUID();
    const userId = randomUUID();
    const taskId = randomUUID();
    const sibling = randomUUID();
    const dbUploadId = randomUUID();
    fake.insert(schema.dbUploads, { id: dbUploadId, userId, status: 'consumed' });
    fake.insert(schema.tasks, {
      id: sibling,
      userId,
      repositoryId,
      dbUploadId,
      status: 'completed',
    });
    fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId: sibling,
      stepId: '01c1-restore-database',
      status: 'done',
      detectOutput: { dbUploadId },
      output: { imported: true },
    });
    fake.insert(schema.taskDatabaseStates, {
      taskId: sibling,
      repositoryId,
      baseRevision: 0,
      sourceSnapshotId: null,
      importedAt: new Date(),
    });
    fake.insert(schema.tasks, {
      id: taskId,
      userId,
      repositoryId,
      dbUploadId,
      status: 'running',
      orchestrationEpoch: 0,
    });
    const row = fake.insert(schema.taskSteps, {
      id: randomUUID(),
      taskId,
      stepId: restoreDatabaseStep.metadata.id,
      status: 'pending',
      round: 0,
      waitingStartedAt: null,
    });
    fake.insert(schema.taskDatabaseStates, {
      taskId,
      repositoryId,
      baseRevision: 0,
      sourceSnapshotId: null,
      importedAt: null,
    });
    vi.spyOn(ddevEnvStep, 'shouldRun').mockResolvedValue(true);
    const ctx = { db: fake.db, taskId, userId } as unknown as StepContext;
    const message =
      'The uploaded database dump was already used by another task and is no longer stored. Upload it again and start a new task with it.';
    const params = {
      db: ctx.db,
      taskId,
      userId,
      stepDef: restoreDatabaseStep,
      providers: [],
      cliProviderId: null,
      repoPath: '/unused',
      workspacePath: '/unused',
      epoch: 0,
      moduleDeactivation: null,
    };
    expect(await willSkipBeforeAdmission(params, row as typeof schema.taskSteps.$inferSelect)).toBe(
      false,
    );
    await expect(restoreDatabaseStep.shouldRun!(ctx)).rejects.toThrow(message);
    await expect(advanceStep(params)).resolves.toMatchObject({
      status: 'failed',
      error: message,
      row: { status: 'failed', errorMessage: message },
    });
  });
});
