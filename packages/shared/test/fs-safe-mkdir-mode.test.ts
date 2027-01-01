import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ seen: [] as number[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    // The mode a concurrent reader sees the moment the directory exists, before any later chmod.
    mkdir: async (...args: Parameters<typeof real.mkdir>) => {
      const made = await real.mkdir(...args);
      h.seen.push((await real.lstat(args[0])).mode & 0o777);
      return made;
    },
  };
});

import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureDirNoFollow } from '../src/fs-safe.js';

let root = '';
let umask = 0;

beforeAll(async () => {
  umask = process.umask(0o022);
  root = await mkdtemp(path.join(tmpdir(), 'fs-safe-mkdir-mode-'));
});

afterAll(async () => {
  process.umask(umask);
  await rm(root, { recursive: true, force: true });
});

describe('ensureDirNoFollow creates a directory with the requested mode', () => {
  it('never exposes a private directory wider than asked, even before the chmod', async () => {
    h.seen = [];
    await ensureDirNoFollow(root, 'private/inner', { mode: 0o700 });
    expect(h.seen).toHaveLength(2);
    for (const mode of h.seen) expect(mode & 0o077).toBe(0);
    expect((await lstat(path.join(root, 'private/inner'))).mode & 0o777).toBe(0o700);
  });

  it('still ends at the exact requested mode when the umask would mask it', async () => {
    await ensureDirNoFollow(root, 'shared', { mode: 0o777 });
    expect((await lstat(path.join(root, 'shared'))).mode & 0o777).toBe(0o777);
  });

  it('keeps the default mode when no mode is asked for', async () => {
    await ensureDirNoFollow(root, 'plain');
    expect((await lstat(path.join(root, 'plain'))).mode & 0o777).toBe(0o755);
  });
});
