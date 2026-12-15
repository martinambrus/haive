import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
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
});
