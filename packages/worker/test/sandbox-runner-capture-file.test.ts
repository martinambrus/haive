import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as capture from '../src/sandbox/captured-log.js';
import { runInSandbox } from '../src/sandbox/sandbox-runner.js';
import type { DockerRunOpts, DockerRunner } from '../src/sandbox/docker-runner.js';
const warning = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn: warning, debug: vi.fn() }) },
}));
beforeEach(() => {
  warning.mockClear();
  vi.mocked(fs.open).mockReset();
});

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  // The capture dir's owner is outside these tests; a CI runner that is not the sandbox uid
  // cannot chown it and would add a warning.
  return { ...actual, open: vi.fn(actual.open), chown: vi.fn(async () => undefined) };
});

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'haive-capture-file-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});
const read = (path: string, limits = {}) => {
  expect(capture).toHaveProperty('readCapturedLog');
  return capture.readCapturedLog(path, limits);
};
it('rejects a symlink to a readable file', async () => {
  await fs.writeFile(join(root, 'secret'), 'private');
  await fs.symlink(join(root, 'secret'), join(root, 'agy.log'));
  await expect(read(join(root, 'agy.log'))).rejects.toThrow();
});
it('rejects a FIFO without waiting for a writer', async () => {
  execFileSync('mkfifo', [join(root, 'agy.log')]);
  await expect(read(join(root, 'agy.log'))).rejects.toThrow('regular file');
});
it.each(['missing', 'directory', 'device'])('rejects %s', async (kind) => {
  const path = kind === 'device' ? '/dev/zero' : join(root, kind);
  if (kind === 'directory') await fs.mkdir(path);
  await expect(read(path)).rejects.toThrow();
});
it('bounds scanning and reads the fatal diagnostic from the file end', async () => {
  const text =
    'selected model override to backend: label="Gemini Neon (High)"\n' +
    'x'.repeat(100) +
    'FATAL 🦋';
  await fs.writeFile(join(root, 'agy.log'), text);
  expect(await read(join(root, 'agy.log'), { maxBytes: 16, tailLimit: 8, chunkBytes: 3 })).toEqual({
    capturedLog: text.slice(-8),
    capturedModelLog: null,
  });
});
it('accepts a complete file at the exact byte bound', async () => {
  const text = 'selected model override to backend: label="Gemini Neon (High)"\né';
  await fs.writeFile(join(root, 'agy.log'), text);
  expect(
    (await read(join(root, 'agy.log'), { maxBytes: Buffer.byteLength(text), chunkBytes: 3 }))
      .capturedModelLog,
  ).toContain('Gemini Neon (High)');
});
it.each(['tailLimit', 'maxIdentityLines', 'maxLineLength', 'chunkBytes', 'maxBytes'])(
  'validates %s before opening',
  async (key) => {
    const spy = vi.spyOn(fs, 'open');
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(read(join(root, 'missing'), { [key]: value })).rejects.toThrow(RangeError);
    }
    expect(spy).not.toHaveBeenCalled();
  },
);
it('opens with no-follow and nonblocking flags and closes on success and failure', async () => {
  const handle = {
    stat: vi.fn().mockResolvedValue({ isFile: () => true, size: 0 }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const spy = vi.spyOn(fs, 'open').mockResolvedValue(handle as unknown as fs.FileHandle);
  await read(join(root, 'agy.log'));
  expect(spy).toHaveBeenCalledWith(
    join(root, 'agy.log'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  expect(handle.close).toHaveBeenCalledTimes(1);
  handle.stat.mockRejectedValueOnce(new Error('stat failed'));
  await expect(read(join(root, 'agy.log'))).rejects.toThrow('stat failed');
  expect(handle.close).toHaveBeenCalledTimes(2);
});
it('pins the production total scan limit', () => {
  expect(capture).toHaveProperty('CAPTURE_TOTAL_BYTE_LIMIT', 256 * 1024 * 1024);
});

it.each(['symlink', 'fifo', 'missing', 'directory', 'oversized'])(
  'runner preserves the outcome and warns once for %s',
  async (kind) => {
    const docker = {
      run: async (opts: DockerRunOpts) => {
        const mount = opts.mounts!.find((m) => m.target === '/capture')!;
        const path = join(root, mount.subpath!, 'agy.log');
        if (kind === 'symlink') {
          await fs.writeFile(join(root, 'secret'), 'private');
          await fs.symlink(join(root, 'secret'), path);
        } else if (kind === 'fifo') execFileSync('mkfifo', [path]);
        else if (kind === 'directory') await fs.mkdir(path);
        else if (kind === 'oversized') await fs.writeFile(path, 'x'.repeat(32) + 'FATAL');
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    } as unknown as DockerRunner;
    const result = await runInSandbox(
      { command: 'agy', args: [], captureDir: { containerDir: '/capture', fileName: 'agy.log' } },
      {
        image: 'test-image',
        docker,
        wrapperWorkerPath: root,
        captureLogLimits: { maxBytes: 16, tailLimit: 5 },
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.capturedLog).toBe(kind === 'oversized' ? 'FATAL' : null);
    expect(result.capturedModelLog).toBeNull();
    expect(warning).toHaveBeenCalledTimes(1);
  },
);
