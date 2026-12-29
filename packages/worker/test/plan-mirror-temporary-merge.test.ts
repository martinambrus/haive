import { fixtureBase, httpOrigin } from './support/git-http.js';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';

const h = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/plan/merge.js', async (original) => {
  const actual = await original<typeof import('../src/plan/merge.js')>();
  return { ...actual, withTemporaryPlanWorktree: vi.fn(actual.withTemporaryPlanWorktree) };
});

import { withTemporaryPlanWorktree } from '../src/plan/merge.js';
import { integrateOrigin } from '../src/queues/plan-mirror-queue.js';

const exec = promisify(execFile);
const IDENTITY = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.org',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.org',
};
const git = (cwd: string, args: string[]) =>
  exec('git', args, { cwd, env: { ...process.env, ...IDENTITY } });
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function pair() {
  const remote = await mkdtemp(path.join(fixtureBase, 'plan-temp-remote-'));
  const local = await mkdtemp(path.join(fixtureBase, 'plan-temp-local-'));
  dirs.push(remote, local);
  for (const [dir, readme] of [
    [remote, '# repo\n\nfrom the forge\n'],
    [local, '# repo\n\nfrom Haive\n'],
  ] as const) {
    await git(dir, ['init', '-q', '-b', 'main']);
    await git(dir, ['config', 'gc.auto', '0']);
    await writeFile(path.join(dir, 'README.md'), readme, 'utf8');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-qm', 'initial']);
  }
  await git(local, ['remote', 'add', 'origin', httpOrigin(remote)]);
  const fake = createFakeDb({
    users: schema.users,
    repositories: schema.repositories,
    tasks: schema.tasks,
    projectStateOutbox: schema.projectStateOutbox,
    projectStateSync: schema.projectStateSync,
    projectStateConflicts: schema.projectStateConflicts,
    planMirrorState: schema.planMirrorState,
  });
  const repositoryId = '00000000-0000-4000-8000-000000000001';
  const userId = '00000000-0000-4000-8000-000000000002';
  fake.insert(schema.users, { id: userId, role: 'admin' });
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId,
    storagePath: local,
    status: 'ready',
  });
  h.db = fake.db;
  const integrate = () =>
    integrateOrigin({
      repositoryId,
      repoPath: local,
      branch: 'main',
      userId,
      identity: IDENTITY,
      kept: new Map(),
    });
  return { local, integrate };
}

it('reaps a temporary worktree a stop left while the scratch holds an answer', async () => {
  const { local, integrate } = await pair();
  const scratch = path.join(local, '.haive/worktrees/plan-merge');
  await git(local, ['worktree', 'add', '-q', '--detach', scratch]);
  await git(scratch, ['commit', '--allow-empty', '-qm', 'answer']);
  const left = path.join(local, '.haive/worktrees/plan-confirm-' + randomUUID());
  await git(local, ['worktree', 'add', '-q', '--detach', left]);

  await integrate();

  await expect(lstat(left)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await lstat(scratch)).isDirectory()).toBe(true);
});

// A stop during a merge in the conversation scratch would leave an answer no
// conversation owns, which Resolve then refuses.
it('merges a Pull in a temporary worktree even when the conversation scratch is idle', async () => {
  const { local, integrate } = await pair();

  await integrate();

  expect(vi.mocked(withTemporaryPlanWorktree)).toHaveBeenCalledWith(
    local,
    expect.any(String),
    expect.any(Function),
  );
  await expect(lstat(path.join(local, '.haive/worktrees/plan-merge'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
