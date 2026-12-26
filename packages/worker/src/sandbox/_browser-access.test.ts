import { afterEach, describe, it, expect, vi } from 'vitest';
import { configService } from '@haive/shared';
import {
  decideDirectAccess,
  resolveTaskBrowserView,
  resolveTaskDirectAccess,
} from './_browser-access.js';

vi.mock('../db.js', () => ({
  getDb: () => ({ query: { tasks: { findFirst: async () => ({ directAccess: true }) } } }),
}));

// Pure precedence/default for resolveTaskDirectAccess.
describe('decideDirectAccess', () => {
  it('global kill-switch off => never publish, regardless of the per-task opt-in', () => {
    expect(decideDirectAccess(false, true)).toBe(false);
    expect(decideDirectAccess(false, false)).toBe(false);
    expect(decideDirectAccess(false, null)).toBe(false);
  });

  it('global on + task opted in => publish', () => {
    expect(decideDirectAccess(true, true)).toBe(true);
  });

  it('global on + task not opted in (or legacy null/undefined) => portless default', () => {
    expect(decideDirectAccess(true, false)).toBe(false);
    expect(decideDirectAccess(true, null)).toBe(false);
    expect(decideDirectAccess(true, undefined)).toBe(false);
  });
});

describe('resolveTaskDirectAccess', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the task opt-in for a parked gate even when publication is disabled', async () => {
    vi.spyOn(configService, 'getFresh').mockResolvedValue('false');
    await expect(resolveTaskBrowserView('task')).resolves.toEqual({
      directChosen: true,
      directAccess: false,
    });
  });

  // A runner is created or replaced on this answer, so a cached one would keep a host port under a
  // setting an administrator has already changed.
  it('reads the switch past the config cache', async () => {
    vi.spyOn(configService, 'get').mockResolvedValue('true');
    vi.spyOn(configService, 'getFresh').mockResolvedValue('false');

    await expect(resolveTaskDirectAccess('task')).resolves.toBe(false);
  });

  it.each([null, 'true', '1'])('follows the task while the stored switch is %s', async (stored) => {
    vi.spyOn(configService, 'get').mockResolvedValue(stored);
    vi.spyOn(configService, 'getFresh').mockResolvedValue(stored);

    await expect(resolveTaskDirectAccess('task')).resolves.toBe(true);
  });
});
