import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mirrorCodexTaskCredentials } from '../src/sandbox/mirror-codex-task-credentials.js';
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { cliAuthTaskVolumePrefix, cliAuthTaskVolumeName, logger } from '@haive/shared';

vi.mock('../src/sandbox/docker-runner.js', () => ({
  defaultDockerRunner: {
    volumeList: vi.fn().mockRejectedValue(new Error('fixture docker listing failed')),
  },
}));

describe('release rollback mirror', () => {
  it('the default Docker listing propagates a listing failure', async () => {
    await expect(mirrorCodexTaskCredentials()).rejects.toThrow('fixture docker listing failed');
    expect(defaultDockerRunner.volumeList).toHaveBeenCalledWith(cliAuthTaskVolumePrefix());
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

describe('release rollback mirror against a failing docker', () => {
  let bin: string | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (bin) await rm(bin, { recursive: true, force: true });
    bin = undefined;
  });

  it('fails the sweep when docker volume ls exits non-zero, rather than mirroring nothing', async () => {
    // The real runner, not the module mock above: the line under test turns docker's exit code
    // into a rejection, and an empty list here would let the sweep exit 0 before a revert.
    const { defaultDockerRunner: real } = await vi.importActual<
      typeof import('../src/sandbox/docker-runner.js')
    >('../src/sandbox/docker-runner.js');
    bin = await mkdtemp(join(tmpdir(), 'haive-docker-stub-'));
    const marker = randomBytes(16).toString('hex');
    await writeFile(join(bin, 'docker'), `#!/bin/sh\necho "${marker}" >&2\nexit 1\n`);
    await chmod(join(bin, 'docker'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await expect(
      mirrorCodexTaskCredentials(() => real.volumeList!(cliAuthTaskVolumePrefix())),
    ).rejects.toThrow('auth volume listing failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        exitCode: 1,
        reason: 'nonzero_exit',
      }),
      'auth volume listing failed',
    );
    warn.mockRestore();
    expect((await real.volumeRemove('fixture')).exitCode).toBe(1);
    expect((await real.volumeCreate('fixture')).exitCode).toBe(1);
    expect((await real.removeStoppedContainersUsingVolume!('fixture')).exitCode).toBe(1);
  });
});
