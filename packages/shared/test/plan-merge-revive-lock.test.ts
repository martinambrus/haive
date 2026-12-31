import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { schema, type DbTx } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { lockPlanScratch } from '../src/plan/merge-admission.js';
import { reviveRefusal } from '../src/onboarding-admission.js';

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';

describe('reviving a task', () => {
  it('excludes a writable copy of the same source from Retry and cleanup locks', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'plan-copy-'));
    try {
      const fake = createFakeDb({
        modules: schema.modules,
        tasks: schema.tasks,
        repositories: schema.repositories,
      });
      const copy = '00000000-0000-4000-8000-0000000000b2';
      const other = '00000000-0000-4000-8000-0000000000a2';
      const repo = { name: 'repo', source: 'local_path', localPath: root, status: 'ready' };
      fake.insert(schema.repositories, {
        ...repo,
        id: REPO,
        userId: USER,
        writable: false,
        storagePath: root,
      });
      fake.insert(schema.repositories, {
        ...repo,
        id: copy,
        userId: other,
        writable: true,
        storagePath: path.join(root, 'private'),
      });
      const task = { type: 'plan_merge', title: 'Merge' };
      fake.insert(schema.tasks, {
        ...task,
        id: TASK,
        userId: USER,
        repositoryId: REPO,
        status: 'failed',
      });
      fake.insert(schema.tasks, {
        ...task,
        id: '00000000-0000-4000-8000-0000000000c2',
        userId: other,
        repositoryId: copy,
        status: 'running',
      });
      await fake.db.transaction(async (tx) => {
        const db = tx as unknown as DbTx;
        expect.soft(await reviveRefusal(db, TASK)).toBeNull();
        expect(await lockPlanScratch(db, REPO, root)).toEqual([REPO]);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses another task while the answer belongs to a cancelled merge', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'plan-revive-'));
    try {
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
      git(scratch, 'commit', '--allow-empty', '-qm', 'answer');
      const fake = createFakeDb({
        modules: schema.modules,
        tasks: schema.tasks,
        repositories: schema.repositories,
        taskEvents: schema.taskEvents,
      });
      fake.insert(schema.repositories, {
        id: REPO,
        userId: USER,
        name: 'repo',
        source: 'git_https',
        storagePath: root,
      });
      const task = { type: 'plan_merge', userId: USER, repositoryId: REPO, title: 'Merge' };
      const holder = '00000000-0000-4000-8000-0000000000c2';
      fake.insert(schema.tasks, {
        ...task,
        id: TASK,
        status: 'failed',
        createdAt: new Date(1),
        completedAt: new Date(2),
      });
      fake.insert(schema.tasks, {
        ...task,
        id: holder,
        status: 'cancelled',
        createdAt: new Date(3),
        completedAt: new Date(4),
      });
      const retry = (id: string) =>
        fake.db.transaction((tx) => reviveRefusal(tx as unknown as DbTx, id));
      expect
        .soft(await retry(TASK))
        .toMatchObject({ refusal: { reason: 'plan_merge_cancelled', taskId: holder } });
      fake.patch(schema.tasks, holder, { status: 'failed' });
      expect
        .soft(await retry(TASK))
        .toMatchObject({ refusal: { reason: 'plan_merge_failed', taskId: holder } });
      expect(await retry(holder)).toBeNull();
      // A retry can make the earlier conversation the owner of the current answer.
      writeFileSync(path.join(root, '.git/worktrees/plan-merge/haive-plan-task'), TASK);
      expect
        .soft(await retry(holder))
        .toMatchObject({ refusal: { reason: 'plan_merge_failed', taskId: TASK } });
      expect(await retry(TASK)).toBeNull();
      fake.patch(schema.tasks, holder, { status: 'running' });
      expect(await retry(TASK)).toMatchObject({
        refusal: { reason: 'plan_merge_open', taskId: holder },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    ['plan_merge', [`plan-merge:${REPO}`, `onboarding-upgrade:${REPO}`]],
    ['plan_chat', [`onboarding-upgrade:${REPO}`]],
  ])(
    'a %s takes the plan-merge lock only when it holds the scratch worktree',
    async (type, want) => {
      const fake = createFakeDb({
        modules: schema.modules,
        tasks: schema.tasks,
        repositories: schema.repositories,
      });
      fake.insert(schema.repositories, {
        id: REPO,
        userId: USER,
        name: 'repo',
        source: 'git_https',
      });
      fake.insert(schema.tasks, {
        id: TASK,
        userId: USER,
        repositoryId: REPO,
        type,
        status: 'failed',
        title: 't',
      });
      const keys: string[] = [];
      fake.hooks.beforeLock = (key) => void keys.push(key);

      await fake.db.transaction((tx) => reviveRefusal(tx as unknown as DbTx, TASK));

      expect(keys).toEqual(want);
    },
  );
});
