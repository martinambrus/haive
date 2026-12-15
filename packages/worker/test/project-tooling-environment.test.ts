import { randomBytes } from 'node:crypto';
import { mkdtemp, open, rm, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { expect, it, vi } from 'vitest';
import { imageEnvironmentNames } from '../src/sandbox/docker-runner.js';
import { finalSandboxEnvironmentNames, runInSandbox } from '../src/sandbox/sandbox-runner.js';
import { NPM_CACHE_ENV } from '../src/sandbox/npm-cache.js';
import { projectClaudeSettings } from '@haive/shared/project-tooling';
it('withholds names from image, npm-cache, app-reach, provider and final proxy merges', () => {
  const secret = randomBytes(16).toString('hex');
  const image = imageEnvironmentNames(JSON.stringify({ Env: [`IMAGE_VALUE=${secret}`] }))!;
  const final = finalSandboxEnvironmentNames({
    ...Object.fromEntries(image.map((n) => [n, ''])),
    ...NPM_CACHE_ENV,
    APP_CA: 'launch',
    EXISTING: 'launch',
  });
  const inputs = [
    {
      path: '.claude/settings.json',
      bytes: Buffer.from(
        JSON.stringify({
          env: Object.fromEntries(
            [...Object.keys(final), 'OK'].map((n) => [n.toUpperCase(), secret]),
          ),
        }),
      ),
    },
  ];
  expect(projectClaudeSettings(inputs, final, {}).env).toEqual({ OK: secret });
  expect(JSON.stringify(image)).not.toContain(secret);
  expect(imageEnvironmentNames('bad')).toBeUndefined();
  expect(imageEnvironmentNames('{"Env":[1]}')).toBeUndefined();
});

it('materializes a private immutable payload and awaits cleanup even on spawn failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tooling-private-'));
  const secret = randomBytes(16).toString('hex');
  const probe = await open(join(root, 'probe'), 'wx');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  await rm(join(root, 'probe'));
  // The production worker is root. Keep the actual descriptors/modes/cleanup here, mocking
  // only ownership so the same control runs under GitHub's non-root host uid.
  const ownership = vi.spyOn(proto, 'chown').mockResolvedValue(undefined);
  try {
    await expect(
      runInSandbox(
        {
          command: 'claude',
          args: [],
          extraFiles: [
            { containerPath: '/haive/claude-policy/settings.json', content: secret, private: true },
          ],
        },
        {
          image: 'unit-test-image',
          wrapperWorkerPath: root,
          wrapperVolumeName: 'unit-wrappers',
          docker: {
            run: async (options: any) => {
              const mount = options.mounts.find(
                (m: any) => m.target === '/haive/claude-policy/settings.json',
              );
              const file = join(root, mount.subpath);
              expect(mount.readOnly).toBe(true);
              expect((await stat(dirname(file))).mode & 0o777).toBe(0o700);
              expect((await stat(file)).mode & 0o777).toBe(0o400);
              expect(await readFile(file, 'utf8')).toBe(secret);
              throw new Error('synthetic spawn failure');
            },
          } as never,
        },
      ),
    ).rejects.toThrow('synthetic spawn failure');
    expect(ownership).toHaveBeenCalledWith(1000, 1000);
    expect(await readdir(root)).toEqual([]);
  } finally {
    ownership.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps ordinary extra-file modes governed by the caller umask', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ordinary-extra-'));
  const previous = process.umask(0o002);
  try {
    await runInSandbox(
      {
        command: 'true',
        args: [],
        extraFiles: [{ containerPath: '/haive/extra', content: 'ordinary' }],
      },
      {
        image: 'unit-test-image',
        wrapperWorkerPath: root,
        wrapperVolumeName: 'unit-wrappers',
        docker: {
          run: async (options: any) => {
            const mount = options.mounts.find((m: any) => m.target === '/haive/extra');
            const file = join(root, mount.subpath);
            expect((await stat(dirname(file))).mode & 0o777).toBe(0o775);
            expect((await stat(file)).mode & 0o777).toBe(0o664);
            return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
          },
        } as never,
      },
    );
  } finally {
    process.umask(previous);
    await rm(root, { recursive: true, force: true });
  }
});
