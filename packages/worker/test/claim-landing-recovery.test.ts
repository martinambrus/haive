import { expect, it, vi } from 'vitest';
import { acquireRootClaim, schema } from '@haive/database';
import * as gitExec from '../src/repo/git-exec.js';
import { fixture, git } from './support/claim-landing.js';

it('leaves the root claim free during the landing fetch', async () => {
  const f = await fixture();
  const run = gitExec.gitRun;
  let free = false;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('fetch')) {
      const rival = await acquireRootClaim(f.db, f.repositoryId, 'mutation');
      free = !!rival;
      await rival?.release();
    }
    return run(...args);
  });
  expect((await f.poll()).status).toBe('merging');
  expect(free).toBe(true);
});

it.each(['diverged', 'holder', 'operation', 'linked', 'missing'])(
  'never claims the root on preflight refusal (%s)',
  async (reason) => {
    const f = await fixture();
    switch (reason) {
      case 'diverged':
        await git(f.repoPath, 'commit', '--allow-empty', '-m', 'local');
        break;
      case 'holder':
        f.fake.insert(schema.tasks, {
          id: crypto.randomUUID(),
          repositoryId: f.repositoryId,
          status: 'running',
          deadAt: null,
        });
        break;
      case 'operation':
        await git(f.repoPath, 'update-ref', 'CHERRY_PICK_HEAD', f.base);
        break;
      case 'linked':
        await git(f.repoPath, 'switch', '-c', 'other');
        await git(f.repoPath, 'worktree', 'add', '.haive/worktrees/base', 'main');
        break;
      case 'missing':
        await git(f.repoPath + '/../bare', 'update-ref', 'refs/heads/main', f.base);
        break;
    }
    let writes = 0;
    f.fake.hooks.beforeUpdate = (table) => {
      if (table === schema.repositories) writes++;
    };
    expect((await f.poll()).status).toBe('held');
    expect(writes).toBe(0);
  },
);
