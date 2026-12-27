import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SANDBOX_WORKDIR } from '../../sandbox/sandbox-runner.js';

// The worker reads its storage root once when the boundary module loads.
const root = await mkdtemp(join(tmpdir(), 'gitfile-mask-'));
vi.stubEnv('REPO_STORAGE_ROOT', root);
const { grokWorktreeMarker, worktreeGitfileMask } = await import('./gitfile-mask.js');
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('worktreeGitfileMask', () => {
  it('masks the gitfile at the workdir root when a worktree is mounted', () => {
    // The worktree is mounted ALONE at SANDBOX_WORKDIR, so its `.git` gitfile is there.
    expect(worktreeGitfileMask(true)).toEqual([
      { containerPath: `${SANDBOX_WORKDIR}/.git`, content: '' },
    ]);
  });

  // The repo root's `.git` is a directory, and the parent checkout's git must work.
  it('does not mask when no worktree is mounted (repo root)', () => {
    expect(worktreeGitfileMask(false)).toEqual([]);
  });
});

it.each([
  ['u/r', false],
  ['u/r/other', false],
  ['u/r/.haive/worktrees/feature/child', false],
  ['u/r/.haive/worktrees/../feature', false],
  ['u/r/.haive/worktrees/feature', true],
] as const)('marks only a recognized worktree at %s', async (subpath, recognized) => {
  const dir = join(root, subpath);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.git'), 'gitdir: /host/metadata\n');
  const masks = worktreeGitfileMask(true);
  const marker = await grokWorktreeMarker(
    { source: 'haive_repos', target: SANDBOX_WORKDIR, subpath },
    { kind: 'worktree', gitData: { masks, mounts: [] } },
    masks,
    [],
  );
  if (recognized) expect(marker?.replaced).toBe(masks[0]);
  else expect(marker).toBeNull();
  expect(masks[0]?.content).toBe('');
});
