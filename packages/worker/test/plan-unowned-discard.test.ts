import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { logger, PLAN_MIRROR_JOB_NAMES } from '@haive/shared';
import { planScratchRefusal } from '@haive/shared/plan-merge-admission';
import { discardPlanMerge } from '../src/step-engine/steps/plan/01-plan-merge.js';
import { gitTemplate } from './support/git-template.js';
import { discardUnownedPlanMerge, startPlanMirrorWorker } from '../src/queues/plan-mirror-queue.js';

const h = vi.hoisted(() => ({
  db: null as unknown,
  processor: undefined as unknown as (job: unknown) => Promise<unknown>,
}));
vi.mock('bullmq', async (original) => ({
  ...(await original<typeof import('bullmq')>()),
  Worker: class {
    constructor(_name: string, processor: typeof h.processor) {
      h.processor = processor;
    }
    on() {}
  },
}));
vi.mock('../src/redis.js', () => ({ getBullRedis: () => ({}) }));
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

it.each(['older', 'newer'])(
  'protects an unmarked answer after another import cancels when the failed task is %s',
  async (order) => {
    const { dir: root } = await checkout.copy();
    const scratch = join(root, '.haive/worktrees/plan-merge');
    git(root, 'worktree', 'add', '--detach', scratch);
    git(scratch, 'commit', '--allow-empty', '-m', 'answer');
    const fake = createFakeDb({
      repositories: schema.repositories,
      tasks: schema.tasks,
      taskEvents: schema.taskEvents,
    });
    const db = fake.db as unknown as Database;
    h.db = db;
    const repo = {
      status: 'ready',
      source: 'local_path',
      writable: false,
      localPath: root,
      storagePath: root,
    };
    const a = { repositoryId: randomUUID(), userId: randomUUID() };
    const b = { repositoryId: randomUUID(), userId: randomUUID() };
    for (const { repositoryId, userId } of [a, b])
      fake.insert(schema.repositories, { ...repo, id: repositoryId, userId });
    const task = { type: 'plan_merge', title: 'Merge' };
    const cancelled = randomUUID();
    const failed = randomUUID();
    fake.insert(schema.tasks, {
      ...task,
      ...a,
      id: cancelled,
      status: 'completed',
      createdAt: new Date(order === 'older' ? 2 : 1),
      completedAt: new Date(4),
    });
    // Save a valid Discard token before the worker sees the competing history.
    const stale = await planScratchRefusal(db, a.repositoryId, root);
    if (stale?.reason !== 'plan_merge_unowned') throw new Error('Expected an unowned answer');
    fake.patch(schema.tasks, cancelled, { status: 'cancelled' });
    fake.insert(schema.tasks, {
      ...task,
      ...b,
      id: failed,
      status: 'failed',
      createdAt: new Date(order === 'older' ? 1 : 2),
      completedAt: new Date(3),
    });
    await discardPlanMerge(db, cancelled);
    expect
      .soft(await planScratchRefusal(db, a.repositoryId, root))
      .toEqual({ reason: 'plan_merge_shared' });
    expect.soft(await discardUnownedPlanMerge({ ...a, scratchId: stale.scratchId })).toBe(false);
    expect(git(root, 'worktree', 'list', '--porcelain')).toContain(scratch);
    expect.soft(await planScratchRefusal(db, b.repositoryId, root)).toEqual({
      reason: 'plan_merge_failed',
      taskId: failed,
    });
    expect.soft(await planScratchRefusal(db, b.repositoryId, root, failed)).toBeNull();
    // Only the failed task's own Cancel releases this ambiguous answer.
    fake.patch(schema.tasks, failed, { status: 'cancelled', completedAt: new Date(5) });
    await discardPlanMerge(db, failed);
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(scratch);
  },
);

it.each(['running', 'failed', 'completed', 'cancelled'])(
  'protects another import’s %s scratch from a stale Discard',
  async (status) => {
    const { dir: root } = await checkout.copy();
    const scratch = join(root, '.haive/worktrees/plan-merge');
    git(root, 'worktree', 'add', '--detach', scratch);
    git(scratch, 'commit', '--allow-empty', '-m', 'answer');
    const repositoryId = randomUUID(),
      userId = randomUUID(),
      alias = randomUUID(),
      owner = randomUUID();
    const fake = createFakeDb({
      repositories: schema.repositories,
      tasks: schema.tasks,
      taskEvents: schema.taskEvents,
    });
    const db = fake.db as unknown as Database;
    h.db = db;
    const repo = {
      status: 'ready',
      source: 'local_path',
      writable: false,
      localPath: root,
      storagePath: root,
    };
    fake.insert(schema.repositories, { ...repo, id: repositoryId, userId });
    await writeFile(join(root, '.git/worktrees/plan-merge/haive-plan-task'), owner);
    const old = await planScratchRefusal(db, repositoryId, root);
    if (old?.reason !== 'plan_merge_unowned') throw new Error('Expected an unowned answer');
    const otherUser = randomUUID();
    fake.insert(schema.repositories, { ...repo, id: alias, userId: otherUser });
    fake.insert(schema.tasks, {
      id: owner,
      type: 'plan_merge',
      title: 'Merge',
      repositoryId: alias,
      userId: otherUser,
      status,
    });
    expect
      .soft(await planScratchRefusal(db, repositoryId, root))
      .toEqual({ reason: 'plan_merge_shared' });
    const result = discardUnownedPlanMerge({
      repositoryId,
      userId,
      scratchId: old.scratchId,
    });
    if (status === 'running') await expect.soft(result).rejects.toThrow(/open/i);
    else await expect.soft(result).resolves.toBe(false);
    expect(git(root, 'worktree', 'list', '--porcelain')).toContain(scratch);
  },
);

it('logs discard refusals and the removed commit and gives a next step for a locked scratch', async () => {
  const { dir: root } = await checkout.copy();
  const scratch = join(root, '.haive/worktrees/plan-merge');
  git(root, 'worktree', 'add', '--detach', scratch);
  git(scratch, 'commit', '--allow-empty', '-m', 'answer');
  const commit = git(scratch, 'rev-parse', 'HEAD');
  await writeFile(join(root, '.git/worktrees/plan-merge/haive-plan-task'), randomUUID());
  const repositoryId = randomUUID(),
    userId = randomUUID();
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
  });
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId,
    status: 'ready',
    storagePath: root,
  });
  const db = fake.db as unknown as Database;
  h.db = db;
  startPlanMirrorWorker();
  const discard = async (changed = false) => {
    const state = await planScratchRefusal(db, repositoryId, root);
    if (state?.reason !== 'plan_merge_unowned') throw new Error('Expected an unowned answer');
    return h.processor({
      name: PLAN_MIRROR_JOB_NAMES.DISCARD_UNOWNED_MERGE,
      data: { repositoryId, userId, scratchId: changed ? '0'.repeat(64) : state.scratchId },
    });
  };
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  try {
    fake.patch(schema.repositories, repositoryId, { refreshPending: true });
    await expect(discard()).rejects.toMatchObject({ code: 'checkout_unavailable' });
    fake.patch(schema.repositories, repositoryId, { refreshPending: false });
    await discard(true);
    git(scratch, 'switch', '-c', 'keep');
    await expect
      .soft(discard())
      .resolves.toEqual({ discardBlocked: expect.stringMatching(/detach/i) });
    git(scratch, 'switch', '--detach');
    git(root, 'worktree', 'lock', '--reason', 'private lock text', scratch);
    await expect
      .soft(discard())
      .resolves.toEqual({ discardBlocked: expect.stringMatching(/unlock/i) });
    for (const reason of ['answer_changed', 'not_detached', 'remove_failed']) {
      expect
        .soft(warn)
        .toHaveBeenCalledWith(
          expect.objectContaining({ repositoryId, reason }),
          expect.any(String),
        );
    }
    expect
      .soft(warn)
      .toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'remove_failed', exitCode: expect.any(Number) }),
        expect.any(String),
      );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private lock text');
    git(root, 'worktree', 'unlock', scratch);
    expect(await discard()).toBe(true);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryId, commit }),
      expect.any(String),
    );
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

it('reads the scratch token when git config shows the stash in status', async () => {
  const { dir: root } = await checkout.copy();
  const scratch = join(root, '.haive/worktrees/plan-merge');
  git(root, 'worktree', 'add', '--detach', scratch);
  const tracked = join(scratch, 'my answer');
  await writeFile(tracked, 'saved');
  git(scratch, 'add', 'my answer');
  git(scratch, 'commit', '-m', 'answer');
  await writeFile(tracked, 'stashed');
  git(scratch, 'stash');
  git(root, 'config', 'status.showStash', 'true');
  await writeFile(join(root, '.git/worktrees/plan-merge/haive-plan-task'), randomUUID());
  const repositoryId = randomUUID();
  const fake = createFakeDb({ repositories: schema.repositories, tasks: schema.tasks });
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId: randomUUID(),
    status: 'ready',
    storagePath: root,
  });
  const db = fake.db as unknown as Database;
  h.db = db;
  // `# stash 1` is a header line, not a path: it must not make the answer unverifiable.
  expect((await planScratchRefusal(db, repositoryId, root))?.reason).toBe('plan_merge_unowned');
});

it.each(['--assume-unchanged', '--skip-worktree', 'a populated submodule'])(
  'offers no Discard while the scratch has %s',
  async (flag) => {
    const { dir: root } = await checkout.copy();
    const scratch = join(root, '.haive/worktrees/plan-merge');
    git(root, 'worktree', 'add', '--detach', scratch);
    await writeFile(join(scratch, 'my answer'), 'saved');
    git(scratch, 'add', 'my answer');
    git(scratch, 'commit', '-m', 'answer');
    if (flag === 'a populated submodule') {
      // A gitlink entry whose directory holds a checkout: its own edits never reach status.
      const head = git(scratch, 'rev-parse', 'HEAD').toString().trim();
      git(scratch, 'update-index', '--add', '--cacheinfo', `160000,${head},sub`);
      await mkdir(join(scratch, 'sub'));
      await writeFile(join(scratch, 'sub/.git'), 'gitdir: elsewhere');
    } else git(scratch, 'update-index', flag, 'my answer');
    await writeFile(join(root, '.git/worktrees/plan-merge/haive-plan-task'), randomUUID());
    const repositoryId = randomUUID();
    const fake = createFakeDb({ repositories: schema.repositories, tasks: schema.tasks });
    fake.insert(schema.repositories, {
      id: repositoryId,
      userId: randomUUID(),
      status: 'ready',
      storagePath: root,
    });
    const db = fake.db as unknown as Database;
    h.db = db;
    // Status would never list a later edit to that file, so the token could not change.
    expect((await planScratchRefusal(db, repositoryId, root))?.reason).toBe(
      'plan_merge_unverified',
    );
  },
);

it('offers no Discard while the scratch holds an untracked nested repository', async () => {
  const { dir: root } = await checkout.copy();
  const scratch = join(root, '.haive/worktrees/plan-merge');
  git(root, 'worktree', 'add', '--detach', scratch);
  await writeFile(join(scratch, 'my answer'), 'saved');
  git(scratch, 'add', 'my answer');
  git(scratch, 'commit', '-m', 'answer');
  const nested = join(scratch, 'nested');
  git(scratch, 'init', '-q', 'nested');
  await writeFile(join(nested, 'notes'), 'first');
  await writeFile(join(root, '.git/worktrees/plan-merge/haive-plan-task'), randomUUID());
  const repositoryId = randomUUID();
  const fake = createFakeDb({ repositories: schema.repositories, tasks: schema.tasks });
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId: randomUUID(),
    status: 'ready',
    storagePath: root,
  });
  const db = fake.db as unknown as Database;
  h.db = db;
  // Status lists `nested/` alone, so an edit inside it could not change the token.
  expect((await planScratchRefusal(db, repositoryId, root))?.reason).toBe('plan_merge_unverified');
});

it.each(['an unstaged edit', 'a second edit', 'a new untracked file', 'a new ignored file'])(
  'refuses a stale Discard after %s in the scratch',
  async (change) => {
    const { dir: root } = await checkout.copy();
    const scratch = join(root, '.haive/worktrees/plan-merge');
    git(root, 'worktree', 'add', '--detach', scratch);
    const tracked = join(scratch, 'my answer');
    await writeFile(tracked, 'saved');
    git(scratch, 'add', 'my answer');
    git(scratch, 'commit', '-m', 'answer');
    await writeFile(join(root, '.git/worktrees/plan-merge/haive-plan-task'), randomUUID());
    const repositoryId = randomUUID();
    const userId = randomUUID();
    const fake = createFakeDb({ repositories: schema.repositories, tasks: schema.tasks });
    fake.insert(schema.repositories, {
      id: repositoryId,
      userId,
      status: 'ready',
      storagePath: root,
    });
    const db = fake.db as unknown as Database;
    h.db = db;
    const read = () => planScratchRefusal(db, repositoryId, root);
    // The ignore rule is committed before the first read, so only the new file can change it.
    if (change === 'a new ignored file') {
      await writeFile(join(scratch, '.gitignore'), '.env\n');
      git(scratch, 'add', '.gitignore');
      git(scratch, 'commit', '-m', 'ignore');
    }
    if (change === 'a second edit') await writeFile(tracked, 'first');
    const before = await read();
    if (before?.reason !== 'plan_merge_unowned') throw new Error('Expected an unowned answer');
    expect(await read()).toEqual(before);

    const file =
      change === 'a new untracked file'
        ? join(scratch, ' new\nnotes ')
        : change === 'a new ignored file'
          ? join(scratch, '.env')
          : tracked;
    await writeFile(file, 'later');
    const after = await read();
    expect(after?.reason).toBe('plan_merge_unowned');
    expect.soft(after).not.toEqual(before);
    expect(await read()).toEqual(after);
    expect(
      await discardUnownedPlanMerge({ repositoryId, userId, scratchId: before.scratchId }),
    ).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('later');
  },
);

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
    storagePath: root,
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
  await expect(discard(await shown())).rejects.toThrow(/detach/i);
  git(scratch, 'switch', '--detach');
  // A second read-only import of this folder shares the same physical scratch.
  const alias = randomUUID();
  const live = randomUUID();
  const stale = await shown();
  fake.insert(schema.repositories, {
    id: alias,
    userId,
    status: 'ready',
    source: 'local_path',
    writable: false,
    localPath: root,
    storagePath: root,
  });
  fake.insert(schema.tasks, { ...task, id: live, repositoryId: alias, status: 'running' });
  await expect(planScratchRefusal(db, repositoryId, root)).resolves.toEqual({
    reason: 'plan_merge_shared',
  });
  await expect(discard(stale)).rejects.toThrow(/open/i);
  fake.patch(schema.tasks, live, {
    status: 'completed',
    createdAt: new Date(0),
    completedAt: new Date(0),
  });
  const beforeCopy = await shown();
  // A writable import of this source has its own checkout, even for a failed merge.
  const copy = randomUUID();
  const otherUser = randomUUID();
  fake.insert(schema.repositories, {
    id: copy,
    userId: otherUser,
    status: 'ready',
    source: 'local_path',
    writable: true,
    localPath: root,
    storagePath: join(root, 'private'),
  });
  fake.insert(schema.tasks, {
    ...task,
    id: randomUUID(),
    repositoryId: copy,
    userId: otherUser,
    status: 'failed',
    createdAt: new Date(5),
    completedAt: new Date(6),
  });
  expect(await planScratchRefusal(db, repositoryId, root)).toEqual({
    reason: 'plan_merge_unowned',
    scratchId: beforeCopy,
  });
  expect(await discard(beforeCopy)).toBe(true);
  expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(scratch);
  expect(git(root, 'worktree', 'list', '--porcelain')).toContain(other);
  expect(git(root, 'rev-parse', 'main', 'keep-branch')).toBe(head + '\n' + head);
  expect(await readFile(join(root, 'mine'), 'utf8')).toBe('keep');
  await expect(readFile(join(scratch, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
});
