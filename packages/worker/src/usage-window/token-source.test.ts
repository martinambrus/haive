import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { DockerRunner } from '../sandbox/docker-runner.js';
import {
  NonRegularVolumeFileError,
  readVolumeFile,
  VOLUME_FILE_NON_REGULAR_EXIT,
  VolumeFileLimitError,
} from './token-source.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn }) },
}));

it.each([
  [0, 'usage_credential_size_limit', VolumeFileLimitError],
  [VOLUME_FILE_NON_REGULAR_EXIT, 'usage_credential_non_regular', NonRegularVolumeFileError],
] as const)(
  'T994.53 logs only the relative name and reason for helper exit %i on a best-effort read',
  async (exitCode, reason, error) => {
    const runner = {
      volumeExists: async () => true,
      run: async () => ({
        exitCode,
        stdout: randomBytes(8).toString('hex'),
        stderr: randomBytes(8).toString('hex'),
        timedOut: false,
        durationMs: 1,
      }),
    } as unknown as DockerRunner;
    const relPath = 'oauth_creds.json';
    const read = (throwOnFailure: boolean) =>
      readVolumeFile('fixture-volume', relPath, runner, { maxBytes: 4, throwOnFailure });
    warn.mockClear();
    await expect(read(true)).rejects.toBeInstanceOf(error);
    expect(warn).not.toHaveBeenCalled();
    await expect(read(false)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith({ reason, relPath }, 'credential read refused');
  },
);
