import { expect, it } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  canKeepLive,
  latestRestoreRefusal,
  decodeRestore,
  isRenameBackup,
} from '../src/database-restore.js';

it('keeps the event identity and legacy unnamed and started states', () => {
  const legacy = decodeRestore({ id: 'first', payload: { restored: false } });
  expect(legacy).toEqual({
    eventId: 'first',
    obligationId: 'first',
    snapshot: null,
    started: false,
    probeOnly: false,
    renameTables: undefined,
  });
  expect(
    decodeRestore({
      id: 'second',
      payload: { snapshot: 'saved', started: true, probe: 'started' },
    }),
  ).toMatchObject({ eventId: 'second', snapshot: 'saved', started: true, probeOnly: true });
  expect(
    decodeRestore({ id: 'third', payload: { snapshot: 'saved', renameTables: null } })
      ?.renameTables,
  ).toBeNull();
  expect(isRenameBackup('task', 'haive-pre-rename-task-backup')).toBe(true);
  expect(isRenameBackup('task', 'haive-pre-rename-other-backup')).toBe(false);
});
it.each([
  { probe: 'miss' },
  { restored: true },
  { restored: false, outcome: 'discard_rename' },
  { restored: false, outcome: 'keep_live', snapshot: 'old' },
])('treats %j as settled', (payload) => {
  expect(decodeRestore({ id: 'event', payload })).toBeUndefined();
});

it('keeps the obligation id independent of the current attempt', () => {
  expect(
    decodeRestore({
      id: 'attempt',
      payload: { snapshot: 'saved', started: true, obligationId: 'original' },
    }),
  ).toMatchObject({ eventId: 'attempt', obligationId: 'original' });
  expect(decodeRestore({ id: 'legacy', payload: { snapshot: 'saved' } })?.obligationId).toBe(
    'legacy',
  );
});

it('allows Keep for a started ordinary restore but excludes probes and renames', () => {
  const pending = decodeRestore({ id: 'attempt', payload: { snapshot: 'saved', started: true } })!;
  expect(canKeepLive('task', pending)).toBe(true);
  expect(canKeepLive('task', { ...pending, probeOnly: true })).toBe(false);
  expect(canKeepLive('task', { ...pending, snapshot: 'haive-pre-rename-task-backup' })).toBe(false);
});

it('projects only the latest resolution for this task and obligation across attempt receipts', async () => {
  const fake = createFakeDb({ taskEvents: schema.taskEvents });
  const task = '10000000-0000-4000-8000-000000000001';
  const record = (
    taskId: string,
    obligationId: string,
    result: Record<string, unknown>,
    at: number,
  ) =>
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: 'ddev.database.restore_resolution',
      createdAt: new Date(at),
      payload: { obligationId, restoreEventId: 'attempt', message: 'private output', ...result },
    });
  const read = () => latestRestoreRefusal(fake.db as unknown as Database, task, 'original');
  record(task, 'original', { reason: 'busy' }, 1);
  expect(await read()).toMatchObject({ reason: 'busy', message: expect.stringContaining('idle') });
  record(task, 'original', { reason: 'runner_stopped' }, 2);
  expect(await read()).toEqual({
    reason: 'runner_stopped',
    message: expect.stringMatching(/reload the task page.*open an access panel.*Try again.*Retry/),
  });
  record(task, 'original', { reason: 'snapshot_failed' }, 3);
  record('10000000-0000-4000-8000-000000000002', 'original', { reason: 'busy' }, 4);
  record(task, 'unrelated', { reason: 'busy' }, 5);
  expect(await read()).toMatchObject({
    reason: 'snapshot_failed',
    message: expect.stringMatching(/save and verify the live database/i),
  });
  record(task, 'original', { outcome: 'keep_live' }, 6);
  expect(await read()).toBeUndefined();
});
