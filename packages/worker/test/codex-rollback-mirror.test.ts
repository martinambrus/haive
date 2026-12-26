import { describe, expect, it, vi } from 'vitest';
import { mirrorCodexTaskCredentials } from '../src/sandbox/mirror-codex-task-credentials.js';
import { cliAuthTaskVolumeName } from '@haive/shared';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (
    _command: string,
    _args: string[],
    _options: unknown,
    callback: (err: Error, stdout: string, stderr: string) => void,
  ) => callback(new Error('fixture docker listing failed'), '', ''),
}));

describe('release rollback mirror', () => {
  it('the default Docker listing rejects an actual command failure', async () => {
    await expect(mirrorCodexTaskCredentials()).rejects.toThrow('fixture docker listing failed');
  });
  it('fails when volume listing fails', async () => {
    await expect(
      mirrorCodexTaskCredentials(async () => {
        throw new Error('docker unavailable');
      }),
    ).rejects.toThrow('docker unavailable');
  });
  it('reports a structural refusal as a failed recovery', async () => {
    const volume = cliAuthTaskVolumeName('structural-fixture', 'codex', 0);
    expect(
      await mirrorCodexTaskCredentials(
        async () => [volume],
        async () => 'structural',
      ),
    ).toEqual({ count: 1, failed: true });
  });
  it('counts selected volumes and propagates mirror failure', async () => {
    const volume = cliAuthTaskVolumeName('fixture', 'codex', 0);
    const mirror = vi.fn().mockResolvedValue(false);
    expect(await mirrorCodexTaskCredentials(async () => [volume, 'unrelated'], mirror)).toEqual({
      count: 1,
      failed: true,
    });
    expect(mirror).toHaveBeenCalledWith(volume);
  });
});
