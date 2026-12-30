import { execFileSync } from 'node:child_process';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { planScratchRefusal } from '@haive/shared/plan-merge-admission';
import { gitTemplate } from './support/git-template.js';
import { discardUnownedPlanMerge } from '../src/queues/plan-mirror-queue.js';

const h = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=T', '-c', 'user.email=t@example.org', '-c', 'gc.auto=0', ...args],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  ).trim();
const checkout = gitTemplate(async (root) => {
  git(root, 'init', '-b', 'main');
  git(root, 'commit', '--allow-empty', '-m', 'base');
});

it('discards only the shown unowned detached scratch under the checkout lease and merge lock', async () => {
  const { dir: root } = await checkout.copy();
  const scratch = join(root, '.haive/worktrees/plan-merge');
  const other = join(root, '.haive/worktrees/plan-confirm-11111111-1111-4111-8111-111111111111');
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'worktree', 'add', '--detach', other);
  git(root, 'worktree', 'add', '--detach', scratch);
  git(scratch, 'update-ref', 'refs/worktree/haive-plan-base', 'HEAD');
  await writeFile(join(root, 'mine'), 'keep');
  await writeFile(join(scratch, 'answer'), 'first');
  git(scratch, 'add', 'answer');
  const repositoryId = randomUUID(),
    userId = randomUUID();
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
  });
  const db = fake.db as unknown as Database;
  h.db = db;
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId,
    status: 'ready',
    source: 'local_path',
    writable: false,
    localPath: root,
    storagePath: null,
  });
  const task = { repositoryId, userId, type: 'plan_merge', title: 'Merge' };
  const id = randomUUID();
  fake.insert(schema.tasks, {
    ...task,
    id: randomUUID(),
    status: 'cancelled',
    createdAt: new Date(1),
    completedAt: new Date(4),
  });
  fake.insert(schema.tasks, {
    ...task,
    id,
    status: 'failed',
    createdAt: new Date(2),
    completedAt: new Date(3),
  });
  async function shown() {
    const state = await planScratchRefusal(db, repositoryId, root);
    if (state?.reason !== 'plan_merge_unowned') throw new Error('Expected an unowned answer');
    return state.scratchId;
  }
  const discard = (scratchId: string) =>
    discardUnownedPlanMerge({ repositoryId, userId, scratchId });
  const first = await shown();
  expect(first).toBeTruthy();
  fake.patch(schema.repositories, repositoryId, { refreshPending: true });
  await expect(discard(first)).rejects.toMatchObject({ code: 'checkout_unavailable' });
  fake.patch(schema.repositories, repositoryId, { refreshPending: false });
  fake.patch(schema.tasks, id, { status: 'running' });
  await expect(discard(first)).rejects.toThrow(/open/i);
  fake.patch(schema.tasks, id, { status: 'failed' });
  await writeFile(join(scratch, 'answer'), 'second');
  git(scratch, 'add', 'answer');
  expect(await discard(first)).toBe(false);
  git(scratch, 'switch', '-c', 'keep-branch');
  expect(await discard(await shown())).toBe(false);
  git(scratch, 'switch', '--detach');
  // A second read-only import of this folder shares the same physical scratch.
  const alias = randomUUID();
  const live = randomUUID();
  fake.insert(schema.repositories, {
    id: alias,
    userId,
    status: 'ready',
    source: 'local_path',
    writable: false,
    localPath: root,
    storagePath: null,
  });
  fake.insert(schema.tasks, { ...task, id: live, repositoryId: alias, status: 'running' });
  await expect(discard(await shown())).rejects.toThrow(/open/i);
  fake.patch(schema.tasks, live, { status: 'completed' });
  expect(await discard(await shown())).toBe(true);
  expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(scratch);
  expect(git(root, 'worktree', 'list', '--porcelain')).toContain(other);
  expect(git(root, 'rev-parse', 'main', 'keep-branch')).toBe(head + '\n' + head);
  expect(await readFile(join(root, 'mine'), 'utf8')).toBe('keep');
  await expect(readFile(join(scratch, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
});
