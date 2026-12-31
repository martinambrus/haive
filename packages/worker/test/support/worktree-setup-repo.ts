import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';

/** Setup tests change refs, configuration and worktrees. Give each its own
 * copy of main, including its Git metadata, before it installs any Git shims. */
export function worktreeSetupFixture(git: (dir: string, args: string[]) => Promise<unknown>) {
  let base: string;
  let seed: string;
  let unborn: string;

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'wt-setup-seed-'));
    seed = path.join(base, 'main');
    unborn = path.join(base, 'unborn');
    await git(base, ['init', '-b', 'main', seed]);
    await git(seed, ['config', 'gc.auto', '0']);
    await cp(seed, unborn, { recursive: true });
    await writeFile(path.join(seed, 'f.txt'), 'one\n', 'utf8');
    await git(seed, ['add', '-A']);
    await git(seed, ['commit', '-m', 'one']);
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  return (dir: string, commit = true) => cp(commit ? seed : unborn, dir, { recursive: true });
}
