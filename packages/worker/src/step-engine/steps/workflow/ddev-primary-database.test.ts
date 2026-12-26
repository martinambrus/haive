import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { StepContext } from '../../step-definition.js';
import { restoreDatabaseStep } from './01c1-restore-database.js';
import { saveDatabaseStep } from './11g-save-database.js';

vi.mock('../../../sandbox/runner-probe.js', () => ({ taskRunnerId: async () => 'runner-id' }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (_bin: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    // The only table on this server belongs to a secondary MySQL database.
    const count = args.at(-1)?.includes('table_schema = database()') ? 0 : 1;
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
  reserveDatabaseSnapshot: async () => {
    throw new Error('unexpected export');
  },
  withSnapshotStep: async () => {},
  sweepDatabaseSnapshots: async () => {},
}));
vi.mock('../../../repo/git-exec.js', () => ({ gitRun: async () => null }));

const uploadId = randomUUID();
const fake = createFakeDb({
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
