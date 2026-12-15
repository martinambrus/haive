import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasRootGitDirectory } from '../src/sandbox/git-mcp-root.js';

describe('git MCP root probe through fs-safe', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'git-mcp-root-'));
    await Promise.all(
      ['missing', 'directory', 'file', 'link', 'dangling'].map((name) => mkdir(join(root, name))),
    );
    await mkdir(join(root, 'directory', '.git'));
    await writeFile(join(root, 'file', '.git'), 'gitdir: ../directory/.git\n');
    await symlink('../directory/.git', join(root, 'link', '.git'));
    await symlink('../absent', join(root, 'dangling', '.git'));
  });
  afterAll(async () => rm(root, { recursive: true, force: true }));

  it.each(['missing', 'directory', 'file', 'link', 'dangling'])('.git shape: %s', async (shape) => {
    expect(await hasRootGitDirectory(join(root, shape))).toBe(shape === 'directory');
  });

  // A probe error must never fail a dispatch or a terminal open: before this probe existed nothing
  // here could throw, so an unreadable root reads as "no git", the safe side (T827 review 1).
  it.skipIf(process.getuid?.() === 0)(
    'an unreadable root reads as no git, never throws',
    async () => {
      const locked = join(root, 'locked');
      await mkdir(join(locked, '.git'), { recursive: true });
      await chmod(locked, 0o000);
      try {
        await expect(hasRootGitDirectory(locked)).resolves.toBe(false);
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );
});
