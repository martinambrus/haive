import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import type { Database } from '@haive/database';
import { listTaskAuthVolumes, reapOrphanedAuthVolumes } from './auth-volume-reaper.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('./task-auth-volume.js', () => ({}));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it.each(['timeout', 'spawn', 'exit', 'signal', 'throw'] as const)(
  'rejects a %s listing even after partial stdout',
  async (failure) => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      kill: vi.fn(),
    });
    vi.mocked(spawn).mockImplementation(() => {
      if (failure === 'throw') throw new Error('spawn details must stay private');
      return child as unknown as ReturnType<typeof spawn>;
    });
    const listing = listTaskAuthVolumes().then(
      (names) => ({ names, error: undefined }),
      (error: unknown) => ({ names: undefined, error }),
    );
    child.stdout.emit('data', Buffer.from('haive_cli_auth_task_partial_grok_0\n'));
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
    if (failure === 'spawn') child.emit('error', new Error('private spawn diagnostics'));
    if (failure === 'exit') child.emit('close', 1, null);
    if (failure === 'signal') child.emit('close', null, 'SIGKILL');
    const outcome = await listing;
    expect(outcome.names).toBeUndefined();
    expect(outcome.error).toMatchObject({
      name: 'AuthVolumeListingError',
      code: 'auth_volume_listing_failed',
      reason: failure === 'throw' ? 'spawn' : failure,
    });
    expect(String(outcome.error)).not.toContain('private');
    if (failure === 'timeout') expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  },
);
it('returns names only after a successful complete listing', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const listing = listTaskAuthVolumes();
  child.stdout.emit('data', Buffer.from('one\ntwo\n'));
  child.emit('close', 0, null);
  await expect(listing).resolves.toEqual(['one', 'two']);
});

it('preserves rejection of a synchronous spawn throw on the best-effort boot path', async () => {
  const failure = new Error('fixture spawn failure');
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw failure;
  });
  await expect(reapOrphanedAuthVolumes({} as Database)).rejects.toBe(failure);
});
