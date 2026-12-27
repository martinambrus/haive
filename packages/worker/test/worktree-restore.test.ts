import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { RESTORE_EVENT } from '@haive/shared/database-restore';
import * as claims from '../src/repo/worktree-claims.js';
import { removeTaskWorktree } from '../src/repo/worktree-remove.js';
import { discardNoChangeCleanupDirectories, EVENT } from '../src/step-engine/no-change-cleanup.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { noChangeCleanupStep } from '../src/step-engine/steps/core/12-no-change-cleanup.js';
import { worktreeSetupStep } from '../src/step-engine/steps/workflow/01-worktree-setup.js';
import { worktreeCleanupStep } from '../src/step-engine/steps/workflow/12-worktree-cleanup.js';
import { prWaitStep } from '../src/step-engine/steps/workflow/13-pr-wait.js';
import { gitTemplate } from './support/git-template.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
const template = gitTemplate(async (root) => {
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'gc.auto', '0');
  writeFileSync(join(root, '.gitignore'), '.haive/\n.ddev/db_snapshots/\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base');
});

async function fixture(orphan = false) {
  const { dir: root } = await template.copy();
  const worktreePath = join(root, '.haive/worktrees/feat');
  if (!orphan) git(root, 'worktree', 'add', '-b', 'feat', worktreePath, 'main');
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    ragQueryLog: schema.ragQueryLog,
  });
  const repositoryId = randomUUID();
  const taskId = randomUUID();
  const owner = randomUUID();
  const tree = { repositoryId, worktreeBranch: 'feat', worktreePath };
  fake.insert(schema.repositories, { id: repositoryId, storagePath: root });
  fake.insert(schema.tasks, {
    id: taskId,
    status: 'running',
    ...tree,
    worktreePath: orphan ? null : worktreePath,
  });
  // An earlier sharer with no obligation must not hide the owner.
  fake.insert(schema.tasks, { id: randomUUID(), status: 'completed', ...tree });
  fake.insert(schema.tasks, { id: owner, status: 'cancelled', ...tree });
  const ctx = {
    taskId,
    taskStepId: randomUUID(),
    repoPath: root,
    sandboxWorkdir: '/workspace',
    db: fake.db,
    throwIfCancelled: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as StepContext;
  const snapshot = `haive-pre-rename-${owner}-backup`;
  const dir = join(worktreePath, '.ddev/db_snapshots');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, snapshot + '-mysql.gz');
  writeFileSync(file, 'only copy');
  const owe = (id: string, name: string | null) =>
    fake.insert(schema.taskEvents, {
      taskId: id,
      eventType: RESTORE_EVENT,
      payload: { snapshot: name },
    });
  return { ctx, fake, owner, tree, snapshot, file, owe };
}

it.each(['removeTaskWorktree', '12-worktree-cleanup', '01-worktree-setup'])(
  '%s refuses to delete a cancelled sharer’s rename backup',
  async (route) => {
    const { ctx, fake, owner, tree, snapshot, file, owe } = await fixture(
      route === '01-worktree-setup',
    );
    const receipt = owe(owner, snapshot);
    const remove = async () => {
      if (route === 'removeTaskWorktree') return removeTaskWorktree(ctx.db, ctx.taskId);
      if (route === '12-worktree-cleanup')
        return worktreeCleanupStep.apply(ctx, {
          detected: {
            mode: 'worktree',
            worktreePath: tree.worktreePath,
            branchName: 'feat',
            baseBranch: 'main',
          },
          formValues: { action: 'remove_only' },
        } as never);
      // The fake does not implement the branch claimant's SQL replace().
      const claimant = vi.spyOn(claims, 'findBranchClaimant').mockResolvedValue(null);
      try {
        return await worktreeSetupStep.apply(ctx, {
          detected: { hasGit: true, currentBranch: 'main', syncedBase: 'main' },
          formValues: { branchName: 'feat' },
        } as never);
      } finally {
        claimant.mockRestore();
      }
    };
    await expect(remove()).rejects.toMatchObject({
      taskId: owner,
      eventId: receipt.id,
      snapshot,
      message: expect.stringMatching(new RegExp(owner + '.*Only Discard rename restore')),
    });
    expect(readFileSync(file, 'utf8')).toBe('only copy');
    expect(fake.rows(schema.taskEvents)).toContainEqual(
      expect.objectContaining({
        taskId: owner,
        eventType: 'worktree.removal_refused',
        payload: expect.objectContaining({ restoreEventId: receipt.id, snapshot }),
      }),
    );
  },
);

it('gives the failed owner’s detached-volume guidance at PR finalization', async () => {
  const { ctx, fake, owner, tree, snapshot, file } = await fixture();
  fake.patch(schema.tasks, owner, { status: 'failed' });
  fake.insert(schema.taskEvents, {
    taskId: owner,
    eventType: RESTORE_EVENT,
    payload: { snapshot, detachedVolume: 'old-db' },
  });
  await expect(
    prWaitStep.apply(ctx, {
      detected: {
        pending: true,
        prUrl: 'https://example.test/pr/1',
        prProvider: 'github',
        finalizeMode: 'auto',
        worktreePath: tree.worktreePath,
        branchName: tree.worktreeBranch,
        ragUsage: { queries: [], runs: [] },
      },
      formValues: {},
      iteration: 0,
      previousIterations: [],
    }),
  ).rejects.toMatchObject({
    taskId: owner,
    message: expect.stringContaining('Docker volume old-db. Enable the database'),
  });
  expect(readFileSync(file, 'utf8')).toBe('only copy');
});

it('removes when nobody on this path in this repository owes a restore', async () => {
  const { ctx, fake, tree, file, owe } = await fixture();
  for (const other of [
    { repositoryId: randomUUID() },
    { worktreePath: tree.worktreePath + '-other' },
  ]) {
    const id = randomUUID();
    fake.insert(schema.tasks, { ...tree, ...other, id, status: 'cancelled' });
    owe(id, `haive-pre-rename-${id}-backup`);
  }
  expect((await removeTaskWorktree(ctx.db, ctx.taskId)).removed).toBe(true);
  expect(existsSync(file)).toBe(false);
});

it('keeps the existing refusal when only the removing task owes', async () => {
  const { ctx, owe } = await fixture();
  owe(ctx.taskId, 'saved');
  await expect(removeTaskWorktree(ctx.db, ctx.taskId)).rejects.toMatchObject({
    taskId: ctx.taskId,
    message: expect.stringContaining('while a database restore is owed. Once the step fails'),
  });
});

it.each(['Cancel', '12-no-change-cleanup'])(
  'checks the recorded path and probes the staged directory on %s',
  async (route) => {
    const { ctx, fake, owner, tree, file, owe } = await fixture();
    const setup = {
      mode: 'worktree',
      worktreePath: tree.worktreePath,
      branchName: 'feat',
      baseBranch: 'main',
    } as const;
    fake.insert(schema.taskSteps, {
      taskId: ctx.taskId,
      stepId: '01-worktree-setup',
      output: setup,
      round: 0,
    });
    fake.insert(schema.taskSteps, {
      taskId: ctx.taskId,
      id: ctx.taskStepId,
      stepId: '12-no-change-cleanup',
      status: 'running',
    });
    const id = randomUUID();
    const stage = join(ctx.repoPath, '.haive/no-change-cleanup', id);
    const { dev, ino } = statSync(tree.worktreePath, { bigint: true });
    fake.insert(schema.taskEvents, {
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: EVENT,
      payload: {
        ...setup,
        version: 1,
        phase: 'removing',
        id,
        dev: String(dev),
        ino: String(ino),
        head: git(ctx.repoPath, 'rev-parse', 'HEAD'),
      },
    });
    mkdirSync(join(ctx.repoPath, '.haive/no-change-cleanup'));
    renameSync(tree.worktreePath, stage);
    owe(owner, null);
    if (route === 'Cancel')
      fake.patch(schema.tasks, ctx.taskId, {
        status: 'cancelled',
        runListSnapshot: ['12-no-change-cleanup'],
      });
    const removal =
      route === 'Cancel'
        ? discardNoChangeCleanupDirectories(ctx.db, ctx.taskId)
        : noChangeCleanupStep.apply(ctx, {
            detected: setup,
            formValues: {},
            iteration: 0,
            previousIterations: [],
          });
    await expect(removal).rejects.toMatchObject({ taskId: owner });
    expect(fake.rows(schema.taskEvents)).toContainEqual(
      expect.objectContaining({ taskId: owner, eventType: 'worktree.removal_refused' }),
    );
    expect(readFileSync(file.replace(tree.worktreePath, stage), 'utf8')).toBe('only copy');
  },
);
