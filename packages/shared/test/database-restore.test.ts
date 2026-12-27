import { expect, it } from 'vitest';
import { canKeepLive, decodeRestore, isRenameBackup } from '../src/database-restore.js';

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
