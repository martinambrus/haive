import { describe, expect, it, vi } from 'vitest';
import { mirrorCodexTaskCredentials } from '../src/sandbox/mirror-codex-task-credentials.js';
import { cliAuthTaskVolumeName } from '@haive/shared';

describe('release rollback mirror', () => {
  it('fails when volume listing fails', async () => {
    await expect(mirrorCodexTaskCredentials(async () => { throw new Error('docker unavailable'); })).rejects.toThrow('docker unavailable');
  });
  it('counts selected volumes and propagates mirror failure', async () => {
    const volume = cliAuthTaskVolumeName('fixture', 'codex', 0);
    const mirror = vi.fn().mockResolvedValue(false);
    expect(await mirrorCodexTaskCredentials(async () => [volume, 'unrelated'], mirror)).toEqual({ count: 1, failed: true });
    expect(mirror).toHaveBeenCalledWith(volume);
  });
});
