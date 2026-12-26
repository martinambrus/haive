import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { schema, type DbTx } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { keepLegacyUploadImport } from '../src/legacy-upload-import.js';

const restore = '01c1-restore-database';

function fixture({ upload = true, importedAt = null as Date | null, stateRow = true } = {}) {
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskDatabaseStates: schema.taskDatabaseStates,
    repositoryDatabaseStates: schema.repositoryDatabaseStates,
  });
  const taskId = randomUUID(),
    repositoryId = randomUUID();
  fake.insert(schema.tasks, {
    id: taskId,
    userId: randomUUID(),
    repositoryId,
    dbUploadId: upload ? randomUUID() : null,
  });
  if (stateRow)
    fake.insert(schema.taskDatabaseStates, {
      taskId,
      repositoryId,
      baseRevision: 0,
      importedAt,
    });
  const tx = fake.db as unknown as DbTx;
  const importedAtNow = async () =>
    (await tx.select().from(schema.taskDatabaseStates))[0]?.importedAt ?? null;
  return { tx, taskId, importedAtNow };
}

describe('keepLegacyUploadImport', () => {
  // Two tasks imported one upload before T593 and neither stamped imported_at. A Retry of one
  // clears its own output, and the other's output would then refuse it.
  it('moves a legacy upload import from the step output to imported_at before a reset', async () => {
    const { tx, taskId, importedAtNow } = fixture();
    await keepLegacyUploadImport(tx, taskId, [{ stepId: restore, output: { imported: true } }]);
    expect(await importedAtNow()).toBeInstanceOf(Date);
  });

  it.each([
    ['the restore did not import', { stepId: restore, output: { imported: false } }, true],
    ['another step is reset', { stepId: '01-worktree-setup', output: { imported: true } }, true],
    ['the task imports no upload', { stepId: restore, output: { imported: true } }, false],
  ] as const)('leaves imported_at alone when %s', async (_why, row, upload) => {
    const { tx, taskId, importedAtNow } = fixture({ upload });
    await keepLegacyUploadImport(tx, taskId, [row]);
    expect(await importedAtNow()).toBeNull();
  });

  // Migration 0175 backfilled no state rows, so a task whose restore last ran before it has none.
  it('creates the missing state row of a task that imported before migration 0175', async () => {
    const { tx, taskId, importedAtNow } = fixture({ stateRow: false });
    await keepLegacyUploadImport(tx, taskId, [{ stepId: restore, output: { imported: true } }]);
    expect(await importedAtNow()).toBeInstanceOf(Date);
  });

  it('never moves an imported_at already recorded', async () => {
    const recorded = new Date('2026-12-01T00:00:00Z');
    const { tx, taskId, importedAtNow } = fixture({ importedAt: recorded });
    await keepLegacyUploadImport(tx, taskId, [{ stepId: restore, output: { imported: true } }]);
    expect(await importedAtNow()).toEqual(recorded);
  });
});
