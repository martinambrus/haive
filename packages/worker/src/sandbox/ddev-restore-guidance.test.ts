import { expect, it } from 'vitest';
import { restoreOptions, restoreRetry } from './ddev-restore-guidance.js';

it('offers Keep for a started ordinary restore and warns about incomplete tables', () => {
  const pending = {
    snapshot: 'saved',
    eventId: 'id',
    obligationId: 'id',
    started: true,
    probeOnly: false,
  };
  for (const message of [
    restoreOptions('task', pending, 'failed'),
    restoreRetry('task', pending),
  ]) {
    expect(message).toMatch(/restore may not have finished.*incomplete/i);
    expect(message).toContain('Keep the live database');
    expect(message).not.toMatch(/Discard rename restore/i);
    // A restore cut off before its first table leaves the database empty: Restore still works there.
    expect(message).toContain('If the database is empty, retry the restore.');
  }
  expect(restoreOptions('task', pending, 'completed')).not.toContain('Keep the live database');
});
