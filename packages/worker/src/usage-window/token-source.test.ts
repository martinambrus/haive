import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { DockerRunner } from '../sandbox/docker-runner.js';
import {
  NonRegularVolumeFileError,
  readAuthVolumeFile,
  readVolumeFile,
  writeVolumeFile,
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
  'T994.57 logs provider, volume, relative name and reason for helper exit %i on a best-effort read',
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
    const relPath = 'auth.json';
    const read = (throwOnFailure: boolean) =>
      readVolumeFile('fixture-volume', relPath, runner, {
        provider: 'grok',
        maxBytes: 4,
        throwOnFailure,
      });
    warn.mockClear();
    await expect(read(true)).rejects.toBeInstanceOf(error);
    expect(warn).not.toHaveBeenCalled();
    await expect(read(false)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { provider: 'grok', volume: 'fixture-volume', reason, relPath },
      'credential read refused',
    );
  },
);

it('T994.57 identifies the Codex usage volume without logging the credential', async () => {
  const runner = {
    volumeExists: async () => true,
    run: async () => ({
      exitCode: VOLUME_FILE_NON_REGULAR_EXIT,
      stderr: 'private',
      stdout: 'private',
    }),
  } as unknown as DockerRunner;
  warn.mockClear();
  await readAuthVolumeFile(
    {
      userId: 'fixture',
      providerId: 'row',
      providerName: 'codex',
      isolateAuth: false,
      authMode: 'subscription',
    },
    0,
    'auth.json',
    runner,
  );
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    {
      provider: 'codex',
      volume: 'haive_cli_auth_fixture_codex_0',
      relPath: 'auth.json',
      reason: 'usage_credential_non_regular',
    },
    'credential read refused',
  );
});

it('delivers credential bytes only through stdin, preserving atomic write permissions', async () => {
  const content = JSON.stringify({ refresh_token: randomBytes(24).toString('hex') + 'é' });
  const run = vi.fn(async () => ({ exitCode: 0 }));
  const runner = { volumeExists: async () => true, run } as unknown as DockerRunner;
  expect(await writeVolumeFile('fixture-volume', 'auth.json', content, runner)).toBe(true);
  const call = (run.mock.calls as unknown as [Parameters<DockerRunner['run']>[0]][])[0]![0];
  expect(call.stdinPrompt === content).toBe(true);
  expect(call.cmd.some((part) => part.includes(content))).toBe(false);
  expect(call.cmd[2]).toContain("t='/vol/auth.json.haive-tmp'\ntrap 'rm -f -- \"$t\"' EXIT");
  expect(call.cmd[2]).toContain("cat > '/vol/auth.json.haive-tmp'");
  expect(call.cmd[2]).toContain(
    `"$(wc -c < '/vol/auth.json.haive-tmp')" -eq ${Buffer.byteLength(content)}`,
  );
  expect(call.cmd[2]).toContain("chown 1000:1000 '/vol/auth.json.haive-tmp'");
  expect(call.cmd[2]).toContain("chmod 600 '/vol/auth.json.haive-tmp'");
  expect(call.cmd[2]).toContain("mv '/vol/auth.json.haive-tmp' '/vol/auth.json'");
});

it.each(['', 'short', 'oversized'])(
  'refuses %s stdin without replacing the live file',
  async (inputKind) => {
    const content = randomBytes(24).toString('hex') + 'é';
    const dir = mkdtempSync(join(tmpdir(), 'haive-volume-stdin-'));
    try {
      const target = join(dir, 'auth.json');
      const prior = randomBytes(24).toString('hex');
      writeFileSync(target, prior);
      const run = vi.fn(async (options: Parameters<DockerRunner['run']>[0]) => {
        const input =
          inputKind === '' ? '' : inputKind === 'short' ? content.slice(0, -1) : content + 'x';
        const result = spawnSync('sh', ['-c', options.cmd[2]!.replaceAll('/vol/', dir + '/')], {
          input,
        });
        return { exitCode: result.status };
      });
      const runner = { volumeExists: async () => true, run } as unknown as DockerRunner;
      expect(await writeVolumeFile('fixture-volume', 'auth.json', content, runner)).toBe(false);
      expect(readFileSync(target, 'utf8') === prior).toBe(true);
      expect(existsSync(target + '.haive-tmp')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
