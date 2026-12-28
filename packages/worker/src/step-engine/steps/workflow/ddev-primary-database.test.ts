import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { StepContext } from '../../step-definition.js';
import { restoreDatabaseStep } from './01c1-restore-database.js';
import { saveDatabaseStep } from './11g-save-database.js';

const save = vi.hoisted(() => ({ primary: 0, export: vi.fn(), error: vi.fn() }));
vi.mock('../../../sandbox/ddev-database-export.js', () => ({ exportDdevDatabase: save.export }));
vi.mock('../../../sandbox/runner-probe.js', () => ({ taskRunnerId: async () => 'runner-id' }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (_bin: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    // The only table on this server belongs to a secondary MySQL database.
    const count = args.at(-1)?.includes('table_schema = database()') ? save.primary : 1;
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(count + '\n'));
      child.emit('close', 0);
    });
    return child;
  },
}));
vi.mock('./_app-runtime.js', () => ({
  ensureDdevWithProgress: async () => ({ container: 'runner', projectDir: '/repos/test' }),
  withDdevProgress: async (_ctx: unknown, _label: string, fn: () => unknown) => fn(),
}));
vi.mock('./_task-meta.js', () => ({ resolveDdevWorkspace: async () => ({ repoSubpath: 'test' }) }));
vi.mock('../../../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/ddev-runner.js')>()),
  ddevImportDb: async () => ({ exitCode: 0, output: '' }),
  ddevSnapshot: async () => ({ exitCode: 0, output: '' }),
  ddevRunnerRunning: async () => true,
  ddevExec: async () => ({
    exitCode: 0,
    output:
      '# Complete processed project configuration:\nomit_containers: []\ndatabase:\n  type: mysql\n',
  }),
}));
vi.mock('../../../repo/database-snapshots.js', async (original) => ({
  ...(await original<typeof import('../../../repo/database-snapshots.js')>()),
  loadDatabaseSnapshotState: async () => ({
    state: { outcome: 'pending', baseRevision: 0 },
    revision: 0,
    epoch: 1,
  }),
  discardDatabaseSnapshot: async () => 'discarded',
  reserveDatabaseSnapshot: async () => ({
    id: randomUUID(),
    userId: randomUUID(),
    repositoryId: randomUUID(),
  }),
  databaseSnapshotStorageRoot: () => '/unused',
  promoteDatabaseSnapshot: async () => 'saved',
  saveGeneration: async () => 0,
  withSnapshotStep: async (_ctx: unknown, _epoch: unknown, run: (tx: unknown) => unknown) =>
    run({
      update: () => ({
        set: (value: unknown) => {
          save.error(value);
          return { where: async () => {} };
        },
      }),
    }),
  sweepDatabaseSnapshots: async () => {},
}));
vi.mock('../../../repo/git-exec.js', () => ({ gitRun: async () => null }));

const uploadId = randomUUID();
const fake = createFakeDb({
  taskDatabaseStates: schema.taskDatabaseStates,
  dbUploads: schema.dbUploads,
  taskEvents: schema.taskEvents,
  tasks: schema.tasks,
});
fake.insert(schema.dbUploads, {
  id: uploadId,
  userId: randomUUID(),
  filename: 'dump.sql',
  dumpFormat: 'sql',
  totalSize: 1,
  chunkSize: 1,
  dumpPath: '/unused',
  status: 'complete',
});
const taskId = randomUUID();
// apply reads the task's orchestration epoch before an upload import (T593).
fake.insert(schema.tasks, { id: taskId, orchestrationEpoch: 0 });
const ctx = {
  taskId,
  db: fake.db,
  throwIfCancelled: () => {},
  emitProgress: async () => {},
} as unknown as StepContext;
const args = { iteration: 0, llmOutput: null, previousIterations: [] };

it('01c1 refuses an empty import even when another database has tables', async () => {
  await expect(
    restoreDatabaseStep.apply(ctx, {
      ...args,
      formValues: {},
      detected: {
        repoSubpath: 'test',
        workspace: null,
        dbUploadId: uploadId,
        dumpWorkerPath: null,
        dumpRunnerPath: '/repos/dump.sql',
        databaseSnapshotId: null,
        snapshotEngine: null,
      },
    }),
  ).rejects.toThrow('EMPTY (0 tables)');
});

it('11g skips an empty primary database even when another database has tables', async () => {
  await expect(
    saveDatabaseStep.apply(ctx, {
      ...args,
      formValues: { action: 'save:0' },
      detected: null,
    }),
  ).resolves.toEqual({ outcome: 'empty database; no snapshot saved' });
});

it('11g offers Keep while owed and can export after the owner accepts the live tables', async () => {
  const id = randomUUID();
  const apply = () =>
    saveDatabaseStep.apply(
      { ...ctx, taskId: id },
      { ...args, formValues: { action: 'save:0' }, detected: null },
    );
  const receipt = (outcome?: string) =>
    fake.insert(schema.taskEvents, {
      id: randomUUID(),
      taskId: id,
      eventType: 'ddev.database.restore',
      createdAt: new Date(outcome ? 2 : 1),
      payload: { snapshot: 'saved', restored: false, outcome },
    });
  save.primary = 4;
  try {
    receipt();
    await expect(apply()).rejects.toThrow('Database export failed');
    expect(save.export).not.toHaveBeenCalled();
    expect(save.error).toHaveBeenCalledWith(
      expect.objectContaining({ exportError: expect.stringContaining('Keep the live database') }),
    );
    receipt('keep_live');
    await expect(apply()).resolves.toMatchObject({ outcome: 'saved' });
    expect(save.export).toHaveBeenCalledOnce();
  } finally {
    save.primary = 0;
  }
});
