import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { schema, type DbTx } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { reviveRefusal } from '../src/onboarding-admission.js';
import { planScratchRefusal } from '../src/plan/merge-admission.js';

let root: string;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'plan-merge-shared-'));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=T', '-c', 'user.email=t@example.org', '-c', 'gc.auto=0', ...args],
      { cwd, stdio: 'pipe' },
    );
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '--allow-empty', '-qm', 'checkout');
  const scratch = path.join(root, '.haive/worktrees/plan-merge');
  git(root, 'worktree', 'add', '-q', '--detach', scratch);
  writeFileSync(path.join(scratch, 'answer'), 'choice');
  git(scratch, 'add', 'answer');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function sharedFailures() {
  const fake = createFakeDb({
    modules: schema.modules,
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
  });
  function failure(created: number, completed: number) {
    const repositoryId = randomUUID();
    const userId = randomUUID();
    const id = randomUUID();
    fake.insert(schema.repositories, {
      id: repositoryId,
      userId,
      name: 'repo',
      source: 'local_path',
      writable: false,
      localPath: root,
      status: 'ready',
    });
    fake.insert(schema.tasks, {
      id,
      repositoryId,
      userId,
      type: 'plan_merge',
      title: 'Merge',
      status: 'failed',
      createdAt: new Date(created),
      completedAt: new Date(completed),
    });
    return {
      id,
      read: () => planScratchRefusal(fake.db as unknown as DbTx, repositoryId, root),
      retry: () => fake.db.transaction((tx) => reviveRefusal(tx as unknown as DbTx, id)),
    };
  }
  return { fake, failure };
}

it.each(['newer', 'older'])(
  'links and revives only the last failure when its task is %s than the other import’s',
  async (order) => {
    const { failure } = sharedFailures();
    const holder = failure(order === 'newer' ? 2 : 1, 4);
    const other = failure(order === 'newer' ? 1 : 2, 3);
    expect.soft(await holder.read()).toEqual({ reason: 'plan_merge_failed', taskId: holder.id });
    expect.soft(await holder.retry()).toBeNull();
    expect(await other.read()).toEqual({ reason: 'plan_merge_shared' });
    expect(await other.retry()).toMatchObject({ refusal: { reason: 'plan_merge_shared' } });
  },
);

it('keeps Retry when another import cancels its old failure after this one failed', async () => {
  const { fake, failure } = sharedFailures();
  const old = failure(1, 2);
  const holder = failure(3, 4);
  fake.patch(schema.tasks, old.id, { status: 'cancelled', completedAt: new Date(5) });
  expect.soft(await holder.read()).toEqual({ reason: 'plan_merge_failed', taskId: holder.id });
  expect.soft(await holder.retry()).toBeNull();
  expect(await old.read()).toEqual({ reason: 'plan_merge_shared' });
});
