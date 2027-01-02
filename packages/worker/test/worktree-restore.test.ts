import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { RESTORE_EVENT } from '@haive/shared/database-restore';
import * as fsSafe from '@haive/shared/fs-safe';
import * as claims from '../src/repo/worktree-claims.js';
import { removeTaskWorktree } from '../src/repo/worktree-remove.js';
import { assertWorktreeRestored, WorktreeRestoreOwed } from '../src/repo/worktree-restore.js';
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

async function fixture(orphan = false, kind: 'import' | 'rename' = 'import') {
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
  const snapshot = kind === 'import' ? `haive-import-${owner}` : `haive-pre-rename-${owner}-backup`;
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
  const setup = { mode: 'worktree', worktreePath, branchName: 'feat', baseBranch: 'main' } as const;
  const noChange = () => {
    fake.insert(schema.taskSteps, { taskId, stepId: '01-worktree-setup', output: setup, round: 0 });
    fake.insert(schema.taskSteps, {
      taskId,
      id: ctx.taskStepId,
      stepId: '12-no-change-cleanup',
      status: 'running',
    });
    return noChangeCleanupStep.apply(ctx, {
      detected: setup,
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
  };
  const finalize = () =>
    prWaitStep.apply(ctx, {
      detected: {
        pending: true,
        prUrl: 'https://example.test/pr/1',
        prProvider: 'github',
        finalizeMode: 'auto',
        worktreePath,
        branchName: tree.worktreeBranch,
        ragUsage: { queries: [], runs: [] },
      },
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
  const kept = {
    removed: false,
    // Names the directory that stays: the worktree, or its staged copy.
    message: expect.stringMatching(
      new RegExp(`worktree kept at /\\S+: task ${owner} owes a restore$`),
    ),
  };
  return { ctx, fake, owner, tree, snapshot, file, owe, setup, noChange, finalize, kept };
}

it.each(['13-pr-wait', '12-worktree-cleanup'])(
  '%s refuses late removal for its own unnamed restore without a backup',
  async (route) => {
    const { ctx, fake, file, owe, setup, finalize } = await fixture();
    unlinkSync(file);
    owe(ctx.taskId, null);
    if (route === '13-pr-wait') {
      await expect(finalize()).rejects.toThrow(/database restore is owed/);
    } else {
      fake.insert(schema.taskSteps, {
        taskId: ctx.taskId,
        id: ctx.taskStepId,
        stepId: route,
        mergeResolveState: { merged: true, baseBranch: 'main' },
      });
      await expect(
        worktreeCleanupStep.apply(ctx, {
          detected: setup,
          formValues: { action: 'merge_remove', deleteBranch: true },
        } as never),
      ).rejects.toThrow(/Merged feat into main.*database restore is owed.*Retry this step/);
    }
    expect(existsSync(setup.worktreePath)).toBe(true);
    expect(git(ctx.repoPath, 'branch', '--list', 'feat')).toContain('feat');
    expect(fake.rows(schema.taskEvents)).toContainEqual(
      expect.objectContaining({ taskId: ctx.taskId, eventType: 'worktree.removal_refused' }),
    );
  },
);

it.each(['removeTaskWorktree', '12-worktree-cleanup', '13-pr-wait', '12-no-change-cleanup'])(
  '%s finishes and keeps a cancelled sharer’s import backup and branch',
  async (route) => {
    const { ctx, fake, owner, snapshot, file, owe, setup, noChange, finalize, kept } =
      await fixture();
    const receipt = owe(owner, snapshot);
    const branch = git(ctx.repoPath, 'rev-parse', 'refs/heads/feat');
    if (route === '13-pr-wait') {
      expect(await finalize()).toMatchObject({ ...kept, finalized: true });
    } else if (route === '12-worktree-cleanup') {
      fake.insert(schema.taskSteps, {
        taskId: ctx.taskId,
        id: ctx.taskStepId,
        stepId: route,
        mergeResolveState: { merged: true, baseBranch: 'main' },
      });
      expect(
        await worktreeCleanupStep.apply(ctx, {
          detected: setup,
          formValues: { action: 'merge_remove', deleteBranch: true },
        } as never),
      ).toMatchObject({ ...kept, merged: true, branchDeleted: false });
    } else {
      const result =
        route === 'removeTaskWorktree'
          ? await removeTaskWorktree(ctx.db, ctx.taskId)
          : await noChange();
      expect(result).toMatchObject({ ...kept, branchDeleted: false });
    }
    expect(git(ctx.repoPath, 'rev-parse', 'refs/heads/feat')).toBe(branch);
    expect(existsSync(join(ctx.repoPath, '.haive/no-change-cleanup'))).toBe(false);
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

it('01-worktree-setup refuses an orphan and directs the caller to another branch', async () => {
  const { ctx, fake, owner, snapshot, file, owe } = await fixture(true, 'rename');
  owe(owner, snapshot);
  // The fake does not implement the branch claimant's SQL replace().
  const claimant = vi.spyOn(claims, 'findBranchClaimant').mockResolvedValue(null);
  try {
    await expect(
      worktreeSetupStep.apply(ctx, {
        detected: { hasGit: true, currentBranch: 'main', syncedBase: 'main' },
        formValues: { branchName: 'feat' },
      } as never),
    ).rejects.toThrow(new RegExp(owner + '.*choose another branch', 'i'));
  } finally {
    claimant.mockRestore();
  }
  expect(readFileSync(file, 'utf8')).toBe('only copy');
  expect(fake.rows(schema.taskEvents)).toContainEqual(
    expect.objectContaining({ taskId: owner, eventType: 'worktree.removal_refused' }),
  );
});

it('13-pr-wait keeps a clean worktree claimed by a live task without a restore obligation', async () => {
  const { ctx, fake, owner, file, finalize } = await fixture();
  fake.patch(schema.tasks, owner, { status: 'running' });
  expect(await finalize()).toMatchObject({ finalized: true, removed: false });
  expect(readFileSync(file, 'utf8')).toBe('only copy');
  expect(ctx.logger.warn).toHaveBeenCalledWith(
    expect.objectContaining({ sharerTaskId: owner, sharerStatus: 'running' }),
    expect.any(String),
  );
});

it('keeps the failed owner’s detached-volume backup at PR finalization', async () => {
  const { fake, owner, snapshot, file, finalize, kept } = await fixture(false, 'rename');
  fake.patch(schema.tasks, owner, { status: 'failed' });
  fake.insert(schema.taskEvents, {
    taskId: owner,
    eventType: RESTORE_EVENT,
    payload: { snapshot, detachedVolume: 'old-db' },
  });
  expect(await finalize()).toMatchObject({ ...kept, finalized: true });
  expect(readFileSync(file, 'utf8')).toBe('only copy');
  // The owner's own refusal carries the detached-volume guidance.
  await expect(
    assertWorktreeRestored(fake.db as never, owner, null, { status: 'failed' }),
  ).rejects.toThrow(/Docker volume old-db.*Rebuild DDEV.*Discard rename restore/);
});

it.each(['different repository', 'deleted repository'])(
  'shares by path alone (%s)',
  async (mode) => {
    const { ctx, fake, owner, snapshot, file, owe, kept } = await fixture();
    if (mode === 'deleted repository') fake.patch(schema.tasks, ctx.taskId, { repositoryId: null });
    else {
      const repositoryId = randomUUID();
      fake.insert(schema.repositories, { id: repositoryId, storagePath: ctx.repoPath });
      fake.patch(schema.tasks, owner, { repositoryId });
    }
    owe(owner, snapshot);
    expect(await removeTaskWorktree(ctx.db, ctx.taskId)).toMatchObject(kept);
    expect(readFileSync(file, 'utf8')).toBe('only copy');
  },
);

it('ignores a task that records another path', async () => {
  const { ctx, fake, tree, owner, snapshot, owe } = await fixture();
  fake.patch(schema.tasks, owner, { worktreePath: tree.worktreePath + '-other' });
  owe(owner, snapshot);
  expect((await removeTaskWorktree(ctx.db, ctx.taskId)).removed).toBe(true);
});

it.each(['missing directory', 'unrelated file'])(
  'removes despite a named sharer obligation (%s)',
  async (mode) => {
    const { ctx, fake, owner, tree, snapshot, file, owe } = await fixture();
    owe(owner, snapshot);
    if (mode === 'missing directory') renameSync(dirname(file), join(ctx.repoPath, 'saved'));
    else renameSync(file, join(dirname(file), snapshot + 'other-mysql.gz'));
    expect((await removeTaskWorktree(ctx.db, ctx.taskId)).removed).toBe(true);
    expect(existsSync(tree.worktreePath)).toBe(false);
    expect(
      fake.rows(schema.taskEvents).some((e) => e.eventType === 'worktree.removal_refused'),
    ).toBe(false);
  },
);

it('keeps the tree when the sharer’s snapshot listing fails', async () => {
  const { ctx, owner, snapshot, owe, file, kept } = await fixture();
  owe(owner, snapshot);
  const listing = vi
    .spyOn(fsSafe, 'readdirNoFollow')
    .mockRejectedValueOnce(new Error('unreadable'));
  try {
    expect(await removeTaskWorktree(ctx.db, ctx.taskId)).toMatchObject(kept);
    expect(listing).toHaveBeenCalledWith(
      ctx.repoPath,
      '.haive/worktrees/feat/.ddev/db_snapshots',
      expect.objectContaining({ strict: true }),
    );
  } finally {
    listing.mockRestore();
  }
  expect(readFileSync(file, 'utf8')).toBe('only copy');
});

it('keeps the existing refusal when only the removing task owes', async () => {
  const { ctx, owe } = await fixture();
  owe(ctx.taskId, 'saved');
  const removal = removeTaskWorktree(ctx.db, ctx.taskId);
  await expect(removal).rejects.toBeInstanceOf(WorktreeRestoreOwed);
  await expect(removal).rejects.toMatchObject({
    taskId: ctx.taskId,
    message: expect.stringContaining('while a database restore is owed. Once the step fails'),
  });
});

it.each(['Cancel', '12-no-change-cleanup'])(
  'checks the recorded path and probes the staged directory on %s',
  async (route) => {
    const { ctx, fake, owner, tree, file, owe, setup, noChange, kept } = await fixture();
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
      route === 'Cancel' ? discardNoChangeCleanupDirectories(ctx.db, ctx.taskId) : noChange();
    await expect(removal).resolves.toMatchObject({ ...kept, branchDeleted: false });
    expect(git(ctx.repoPath, 'branch', '--list', 'feat')).toContain('feat');
    expect(fake.rows(schema.taskEvents)).toContainEqual(
      expect.objectContaining({ taskId: owner, eventType: 'worktree.removal_refused' }),
    );
    expect(readFileSync(file.replace(tree.worktreePath, stage), 'utf8')).toBe('only copy');
  },
);

it.each(['gone', 'present', 'unreadable'] as const)(
  'step 12 uses proven absence for %s workspace recovery guidance',
  async (state) => {
    const { ctx, setup, owe } = await fixture();
    owe(ctx.taskId, 'saved');
    if (state === 'gone') rmSync(setup.worktreePath, { recursive: true });
    const probe =
      state === 'unreadable'
        ? vi
            .spyOn(fsSafe, 'lstatNoFollow')
            .mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }))
        : null;
    try {
      await expect(
        worktreeCleanupStep.apply(ctx, {
          detected: setup,
          formValues: { action: 'keep' },
        } as never),
      ).rejects.toThrow(
        state === 'gone'
          ? /original path.*Choose Cancel/
          : /Use Resolve database restore.*Choose Restore/,
      );
    } finally {
      probe?.mockRestore();
    }
  },
);
