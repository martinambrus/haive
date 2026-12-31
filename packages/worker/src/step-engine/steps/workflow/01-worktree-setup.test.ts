import { execFile } from 'node:child_process';
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, it, expect, vi } from 'vitest';
import { worktreeSetupFixture } from '../../../../test/support/worktree-setup-repo.js';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { HIDDEN_ACTIVITY_EVENT_TYPES } from '@haive/shared/constants';
import { StepSupersededError } from '../../step-ownership.js';
import * as fsSafe from '@haive/shared/fs-safe';
import { isBranchName } from '@haive/shared/git-args';
import { createFakeDb } from '@haive/database/testing';
import { applyWarningPatch } from '../../../../test/support/step-warning-patch.js';
import { nextFreeBranchName, worktreeSetupStep } from './01-worktree-setup.js';
import type { StepApplyArgs, StepContext } from '../../step-definition.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
const logger = { info: () => {}, warn: () => {}, error: () => {} };

async function git(dir: string, args: string[]): Promise<void> {
  await exec('git', args, { cwd: dir, env: GIT_ENV });
}

const copyRepo = worktreeSetupFixture(git);

/** A repo on `main` with one commit. */
async function setupRepo(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'wt-setup-'));
  await copyRepo(root);
  return root;
}

/** detect and apply each read `tasks` first (the task row / its repositoryId); apply's
 *  SECOND read is findBranchClaimant, which is what `claimant` answers. `select` backs
 *  loadPreviousStepOutput('00a-sync-base') with "no such row". */
function mkCtx(
  root: string,
  opts: {
    title?: string;
    claimant?: { id: string; title: string; status: string; worktreeBranch?: string };
  } = {},
): StepContext {
  let taskCalls = 0;
  return {
    taskId: 'task1',
    userId: 'u1',
    repoPath: root,
    sandboxWorkdir: '/haive/workdir',
    logger,
    db: {
      query: {
        taskEvents: { findMany: async () => [] },
        tasks: {
          findFirst: async () => {
            taskCalls += 1;
            return taskCalls === 1
              ? {
                  title: opts.title ?? 'Add DDEV',
                  description: null,
                  metadata: null,
                  repositoryId: 'r1',
                }
              : opts.claimant;
          },
        },
      },
      select: () => ({
        from: () => ({
          where: () => ({ orderBy: () => ({ limit: async () => [] }) }),
        }),
      }),
    } as unknown as Database,
  } as unknown as StepContext;
}

describe('nextFreeBranchName', () => {
  it('returns the base when nothing is taken', () => {
    expect(nextFreeBranchName('feature/x', () => false)).toBe('feature/x');
  });

  it('suffixes past every taken name', () => {
    const taken = new Set(['feature/x', 'feature/x-2']);
    expect(nextFreeBranchName('feature/x', (n) => taken.has(n))).toBe('feature/x-3');
  });
});

describe('01 worktree setup detect', () => {
  it('reports a dirty checkout even when status.showUntrackedFiles is no', async () => {
    const root = await setupRepo();
    try {
      await git(root, ['config', 'status.showUntrackedFiles', 'no']);
      expect((await worktreeSetupStep.detect!(mkCtx(root))).isClean).toBe(true);
      await writeFile(path.join(root, 'new.txt'), 'new\n');
      expect((await worktreeSetupStep.detect!(mkCtx(root))).isClean).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('proposes the plain title-derived name when the branch is free', async () => {
    const root = await setupRepo();
    try {
      const d = await worktreeSetupStep.detect!(mkCtx(root));
      expect(d.proposedBranch).toBe('feature/add-ddev');
      expect(d.proposalBumpedFrom).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('bumps past an existing branch and explains the rename on the form', async () => {
    const root = await setupRepo();
    try {
      await git(root, ['branch', 'feature/add-ddev']);
      const d = await worktreeSetupStep.detect!(mkCtx(root));
      expect(d.proposedBranch).toBe('feature/add-ddev-2');
      expect(d.proposalBumpedFrom).toBe('feature/add-ddev');
      const schema = worktreeSetupStep.form!(mkCtx(root), d)!;
      const note = schema.fields.find((f) => f.id === 'branchTakenNote') as { body?: string };
      expect(note?.body).toContain('feature/add-ddev-2');
      const field = schema.fields.find((f) => f.id === 'branchName') as { default?: string };
      expect(field.default).toBe('feature/add-ddev-2');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // worktreeDirName flattens slashes, so `feature/add-ddev` and `feature-add-ddev` are
  // distinct refs that would both land in .haive/worktrees/feature-add-ddev.
  it('treats a slash-flattened directory collision as taken', async () => {
    const root = await setupRepo();
    try {
      await git(root, ['branch', 'feature-add-ddev']);
      const d = await worktreeSetupStep.detect!(mkCtx(root));
      expect(d.proposedBranch).toBe('feature/add-ddev-2');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('leaves the proposal alone on a repo with no git', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'wt-nogit-'));
    try {
      const d = await worktreeSetupStep.detect!(mkCtx(root));
      expect(d.hasGit).toBe(false);
      expect(d.proposedBranch).toBe('feature/add-ddev');
      expect(d.proposalBumpedFrom).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('01 worktree setup apply', () => {
  // A second task on the same branch does NOT get its own tree: worktreeDirName maps a
  // branch to one directory, so the `isRegistered` path below would silently hand it the
  // first task's worktree.
  it('refuses a branch another live task already holds', async () => {
    const root = await setupRepo();
    try {
      const ctx = mkCtx(root, {
        claimant: { id: 'task2', title: 'Other task', status: 'waiting_user' },
      });
      const args = {
        detected: {
          hasGit: true,
          currentBranch: 'main',
          isClean: true,
          proposedBranch: 'feature/add-ddev',
          proposalBumpedFrom: null,
          syncedBase: 'main',
        },
        formValues: { branchName: 'feature/add-ddev' },
        iteration: 0,
        previousIterations: [],
      } as unknown as StepApplyArgs<never>;
      await expect(worktreeSetupStep.apply(ctx, args)).rejects.toThrow(
        /already held by task "Other task" \(task2, waiting_user\)/,
      );
      // Refused BEFORE any git mutation: no branch, no worktree directory.
      await expect(
        git(root, ['rev-parse', '--verify', 'refs/heads/feature/add-ddev']),
      ).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('names the claimant branch when two spellings share one worktree directory', async () => {
    const root = await setupRepo();
    try {
      const ctx = mkCtx(root, {
        claimant: {
          id: 'task2',
          title: 'Other task',
          status: 'waiting_user',
          worktreeBranch: 'feature/add-ddev',
        },
      });
      const args = {
        detected: {
          hasGit: true,
          currentBranch: 'main',
          isClean: true,
          proposedBranch: 'feature-add-ddev',
          proposalBumpedFrom: null,
          syncedBase: 'main',
        },
        formValues: { branchName: 'feature-add-ddev' },
        iteration: 0,
        previousIterations: [],
      } as unknown as StepApplyArgs<never>;
      await expect(worktreeSetupStep.apply(ctx, args)).rejects.toThrow(
        /"feature-add-ddev" shares its worktree directory with branch "feature\/add-ddev", held by task "Other task" \(task2, waiting_user\)/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it.each([false, true])(
  'first init warns without blocking the worktree (malformed gitmodules: %s)',
  async (malformed) => {
    const root = await mkdtemp(path.join(tmpdir(), 'wt-nested-init-'));
    try {
      await copyRepo(path.join(root, 'nested'));
      if (malformed) await writeFile(path.join(root, '.gitmodules'), '[broken\n');
      const ctx = mkCtx(root);
      const fake = createFakeDb({ taskSteps: schema.taskSteps, tasks: schema.tasks });
      const id = '00000000-0000-4000-8000-000000000001';
      fake.insert(schema.taskSteps, { id, status: 'running' });
      ctx.taskStepId = id;
      ctx.taskId = '00000000-0000-4000-8000-000000000002';
      const warningRead = vi.fn(fake.db.query.taskSteps.findFirst);
      Object.assign(ctx.db.query, {
        users: { findFirst: async () => null },
        taskSteps: { findFirst: warningRead },
      });
      Object.assign(ctx.db, { update: fake.db.update });
      const warn = vi.fn();
      ctx.logger = { ...logger, warn } as never;
      const detected = await worktreeSetupStep.detect!(ctx);
      const out = await worktreeSetupStep.apply(ctx, {
        detected,
        formValues: { branchName: 'feature/test', initBranch: 'main' },
        iteration: 0,
        previousIterations: [],
      });
      expect(out.mode).toBe('worktree');
      expect(JSON.stringify(warn.mock.calls)).toContain(
        malformed ? 'commit landed' : 'empty in task worktrees',
      );
      const row = await fake.db.query.taskSteps.findFirst();
      const note = String(applyWarningPatch(null, row?.warningMessage));
      expect(note).toContain(malformed ? 'commit landed' : 'empty in task worktrees');
      expect(note).not.toContain(root);
      expect(note).not.toMatch(/(?:^|[\s'"])(?:\/|[A-Za-z]:[\\/]|\\\\)/);
      expect(note.match(malformed ? /commit landed/g : /empty in task worktrees/g)).toHaveLength(1);
      expect(warningRead).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

function setupFeature(root: string) {
  const ctx = mkCtx(root);
  const fake = createFakeDb({
    taskSteps: schema.taskSteps,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
  });
  ctx.taskId = '00000000-0000-4000-8000-000000000002';
  ctx.taskStepId = '00000000-0000-4000-8000-000000000001';
  fake.insert(schema.taskSteps, { id: ctx.taskStepId, status: 'running' });
  Object.assign(ctx.db.query.tasks, { findMany: async () => [] });
  Object.assign(ctx.db.query, {
    taskEvents: { findFirst: async () => null, findMany: fake.db.query.taskEvents.findMany },
    taskSteps: fake.db.query.taskSteps,
  });
  Object.assign(ctx.db, { update: fake.db.update, transaction: fake.db.transaction });
  const warn = vi.fn();
  ctx.logger = { ...logger, warn } as never;
  const parent = path.join(root, '.haive/worktrees');
  const dir = path.join(parent, 'feat');
  const apply = (base = 'main') =>
    worktreeSetupStep.apply(ctx, {
      detected: { hasGit: true, currentBranch: 'main', syncedBase: base },
      formValues: { branchName: 'feat' },
    } as never);
  const savedPath = async () => {
    const names = (await readdir(parent)).filter((name) => name.startsWith('feat.set-aside-'));
    expect(names).toHaveLength(1);
    return path.join(parent, names[0]!);
  };
  return { ctx, fake, warn, parent, dir, apply, savedPath };
}

it('refuses a locked feature checkout through step 01 without moving it', async () => {
  const root = await setupRepo();
  try {
    const { dir, apply, fake } = setupFeature(root);
    await git(root, ['worktree', 'add', '-b', 'feat', dir]);
    await git(root, ['worktree', 'lock', dir]);
    await writeFile(path.join(dir, 'notes'), 'keep');
    await expect(apply()).rejects.toThrow(/feat.*locked.*retry/is);
    expect(await readFile(path.join(dir, 'notes'), 'utf8')).toBe('keep');
    expect(fake.rows(schema.taskEvents)).toHaveLength(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('retires the saved gitfile before Git reuses its administrative directory', async () => {
  const root = await setupRepo();
  try {
    const { dir, apply, savedPath } = setupFeature(root);
    await git(root, ['worktree', 'add', '-b', 'old', dir, 'main']);
    const pointer = await readFile(path.join(dir, '.git'), 'utf8');
    await writeFile(path.join(dir, 'f.txt'), 'local edits');
    // Simulate a checkout that was missing when Git pruned its registration.
    const away = path.join(root, 'away');
    await rename(dir, away);
    await git(root, ['worktree', 'prune', '--expire=now']);
    await rename(away, dir);
    await apply();
    const saved = await savedPath();
    expect(await readFile(path.join(dir, '.git'), 'utf8')).toBe(pointer);
    const status = await exec('git', ['-C', saved, 'status', '--short', '--branch'], {
      env: GIT_ENV,
    });
    expect(status.stdout).not.toContain('## feat');
    expect(await readdir(saved)).not.toContain('.git');
    expect(await readFile(path.join(saved, '.git.set-aside'), 'utf8')).toBe(pointer);
    expect(await readFile(path.join(saved, 'f.txt'), 'utf8')).toBe('local edits');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('warns and finishes setup when the saved gitfile destination is taken', async () => {
  const root = await setupRepo();
  try {
    const { dir, apply, savedPath, fake } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, '.git'), 'old pointer');
    await writeFile(path.join(dir, '.git.set-aside'), 'keep');
    expect((await apply()).worktreePath).toBe(dir);
    const saved = await savedPath();
    expect(await readFile(path.join(saved, '.git'), 'utf8')).toBe('old pointer');
    expect(await readFile(path.join(saved, '.git.set-aside'), 'utf8')).toBe('keep');
    const row = await fake.db.query.taskSteps.findFirst();
    expect(applyWarningPatch(null, row?.warningMessage)).toMatch(
      /git commands.*may act on the task branch.*secret.mask/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['directory', 'link'])('leaves a saved .git %s alone', async (kind) => {
  const root = await setupRepo();
  try {
    const { dir, apply, savedPath, fake } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    const dotGit = path.join(dir, '.git');
    if (kind === 'directory') await mkdir(dotGit);
    else await symlink('f.txt', dotGit);
    await apply();
    const saved = await savedPath();
    const row = await fake.db.query.taskSteps.findFirst();
    expect(applyWarningPatch(null, row?.warningMessage)).not.toMatch(/git commands|secret.mask/i);
    expect(await readdir(saved)).toEqual(['.git']);
    if (kind === 'link') expect(await readlink(path.join(saved, '.git'))).toBe('f.txt');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps the saved path in Activity when add fails and Retry clears the warning', async () => {
  const root = await setupRepo();
  try {
    const { ctx, dir, apply, savedPath, fake } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'notes'), 'keep');
    await expect(apply('missing-base')).rejects.toThrow(/git worktree add failed/);
    const saved = path.relative(root, await savedPath());
    await ctx.db
      .update(schema.taskSteps)
      .set({ warningMessage: null })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await apply();
    const events = fake.rows(schema.taskEvents);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: 'worktree.set_aside',
      payload: { saved, worktreePath: '.haive/worktrees/feat' },
    });
    const row = await fake.db.query.taskSteps.findFirst();
    expect(applyWarningPatch(null, row?.warningMessage)).toContain(saved);
    expect(HIDDEN_ACTIVITY_EVENT_TYPES).not.toContain(events[0]!.eventType);
    expect(JSON.stringify(events)).not.toContain(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['before', 'after'])('recovers a setup interrupted %s the rename', async (when) => {
  const root = await setupRepo();
  const { ctx, dir, apply, savedPath, fake, warn } = setupFeature(root);
  const move = vi.spyOn(fsSafe, 'renameNoFollow');
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, '.git'), 'old pointer');
    await writeFile(path.join(dir, 'notes'), 'keep');
    if (when === 'before') {
      move.mockRejectedValueOnce(new Error('interrupted'));
      await expect(apply()).rejects.toThrow(/could not move.*aside/i);
      const row = await fake.db.query.taskSteps.findFirst();
      expect
        .soft(applyWarningPatch(null, row?.warningMessage ?? null))
        .toMatch(/could not move.*aside/i);
      expect(await readFile(path.join(dir, 'notes'), 'utf8')).toBe('keep');
    } else {
      // The first log after the move is still before the gitfile retirement.
      warn.mockImplementationOnce(() => {
        throw new Error('interrupted');
      });
      await expect(apply()).rejects.toThrow('interrupted');
      expect(await readFile(path.join(await savedPath(), '.git'), 'utf8')).toBe('old pointer');
    }
    const target = move.mock.calls[0]![2];
    const events = fake.rows(schema.taskEvents);
    expect.soft(events[0]).toMatchObject({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: 'worktree.set_aside',
      payload: { worktreePath: '.haive/worktrees/feat', saved: target },
    });

    if (when === 'before') {
      expect.soft(events[1]).toMatchObject({
        taskId: ctx.taskId,
        taskStepId: ctx.taskStepId,
        eventType: 'worktree.set_aside_failed',
        payload: { worktreePath: '.haive/worktrees/feat', saved: target },
      });
      fake.patch(schema.taskSteps, ctx.taskStepId, { warningMessage: null });
    } else {
      ctx.taskStepId = '00000000-0000-4000-8000-000000000003';
      fake.insert(schema.taskSteps, { id: ctx.taskStepId, status: 'running' });
    }
    await apply();
    const saved = await savedPath();
    const row = await fake.db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, ctx.taskStepId),
    });
    const warning = applyWarningPatch(null, row?.warningMessage ?? null);
    expect.soft(warning).toContain(path.relative(root, saved));
    if (when === 'before') expect(warning).not.toContain(target);
    expect(await readFile(path.join(saved, 'notes'), 'utf8')).toBe('keep');
    expect(await readdir(saved)).not.toContain('.git');
    expect(await readFile(path.join(saved, '.git.set-aside'), 'utf8')).toBe('old pointer');
  } finally {
    move.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('says nothing was saved when moving the orphan fails', async () => {
  const root = await setupRepo();
  const move = vi.spyOn(fsSafe, 'renameNoFollow');
  try {
    const { dir, apply, fake } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    move.mockRejectedValueOnce(new Error('interrupted'));
    let warning: string | null = null;
    fake.hooks.beforeCommit = () => {
      warning = applyWarningPatch(warning, fake.rows(schema.taskSteps)[0]?.warningMessage);
    };
    await expect(apply()).rejects.toThrow(/could not move.*aside/i);
    expect(warning).toMatch(/could not move.*nothing was saved/is);
    expect(warning).not.toContain('Check the saved copy');
  } finally {
    move.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('leaves the source in place if committing the intent fails', async () => {
  const root = await setupRepo();
  try {
    const { dir, apply, fake, parent } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    fake.hooks.beforeCommit = () => {
      const [intent] = fake.rows(schema.taskEvents);
      expect(intent?.eventType).toBe('worktree.set_aside');
      const saved = (intent?.payload as { saved: string }).saved;
      expect(applyWarningPatch(null, fake.rows(schema.taskSteps)[0]?.warningMessage)).toContain(
        saved,
      );
      throw new Error('commit failed');
    };
    await expect(apply()).rejects.toThrow('commit failed');
    expect(fake.rows(schema.taskSteps)[0]?.warningMessage).toBeFalsy();
    expect(fake.rows(schema.taskEvents)).toHaveLength(0);
    expect(await readdir(parent)).toEqual(['feat']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('checks ownership again when Retry takes the step after the intent', async () => {
  const root = await setupRepo();
  try {
    const { ctx, dir, apply, fake, parent } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    fake.hooks.beforeCommit = () => {
      fake.patch(schema.taskSteps, ctx.taskStepId, { status: 'pending' });
    };
    await expect(apply()).rejects.toBeInstanceOf(StepSupersededError);
    expect(fake.rows(schema.taskEvents)).toHaveLength(1);
    expect(await readdir(parent)).toEqual(['feat']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('does not publish the saved path for a superseded step', async () => {
  const root = await setupRepo();
  try {
    const { ctx, dir, apply, fake } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    await ctx.db
      .update(schema.taskSteps)
      .set({ status: 'pending' })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await expect(apply()).rejects.toBeInstanceOf(StepSupersededError);
    expect(fake.rows(schema.taskEvents)).toHaveLength(0);
    expect(await readdir(path.dirname(dir))).toEqual(['feat']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('logs the branch decision, base and reuse without absolute paths', async () => {
  const root = await setupRepo();
  try {
    const { ctx, apply, dir } = setupFeature(root);
    const info = vi.fn();
    ctx.logger = { ...logger, info } as never;
    const fields = {
      taskId: ctx.taskId,
      worktreePath: '.haive/worktrees/feat',
      branchName: 'feat',
    };
    await apply();
    await apply();
    await git(root, ['worktree', 'remove', dir]);
    await apply();
    expect(info).toHaveBeenCalledWith(
      { ...fields, branchExists: false },
      'worktree branch resolved',
    );
    expect(info).toHaveBeenCalledWith(
      { ...fields, branchExists: true },
      'worktree branch resolved',
    );
    expect(info).toHaveBeenCalledWith({ ...fields, base: 'main' }, 'worktree created');
    expect(info).toHaveBeenCalledWith(fields, 'reusing existing worktree');
    expect(JSON.stringify(info.mock.calls)).not.toContain(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('sets successive orphans aside with their files and warns before reusing the path', async () => {
  const root = await setupRepo();
  const { ctx, fake, warn, parent, dir, apply } = setupFeature(root);
  const saved = new Map<string, string>();
  const move = vi.spyOn(fsSafe, 'renameNoFollow');
  try {
    for (const contents of ['first', 'second']) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'personal.txt'), contents);
      expect((await apply()).worktreePath).toBe(dir);
      expect(await readFile(path.join(dir, 'f.txt'), 'utf8')).toBe('one\n');
      const names = (await readdir(parent)).filter((name) => name !== 'feat' && !saved.has(name));
      expect(names).toHaveLength(1);
      const name = names[0]!;
      saved.set(name, contents);
      expect(isBranchName(name)).toBe(false);
      const rel = '.haive/worktrees/' + name;
      expect(move).toHaveBeenCalledWith(root, '.haive/worktrees/feat', rel, { noReplace: true });
      const row = await fake.db.query.taskSteps.findFirst();
      const note = applyWarningPatch(null, row?.warningMessage);
      expect(note).toContain(rel);
      expect(note).toMatch(/check.*remov|remov.*check/i);
      expect(note).not.toContain(root);
      expect(JSON.stringify(warn.mock.calls)).toContain(rel);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(root);
      await git(root, ['worktree', 'remove', dir]);
    }
    for (const [name, contents] of saved) {
      expect(await readFile(path.join(parent, name, 'personal.txt'), 'utf8')).toBe(contents);
    }
    await mkdir(dir);
    await writeFile(path.join(dir, 'personal.txt'), 'third');
    move.mockRejectedValueOnce(
      Object.assign(new Error('private rename diagnostic'), { code: 'EEXIST' }),
    );
    fake.hooks.beforeCommit = () => {
      const last = fake.rows(schema.taskEvents).at(-1);
      const note = applyWarningPatch(null, fake.rows(schema.taskSteps)[0]?.warningMessage);
      if (note?.includes('could not move'))
        expect.soft(last?.eventType).toBe('worktree.set_aside_failed');
    };
    await expect(apply()).rejects.toThrow(
      /\.haive\/worktrees\/feat`\. Check.*remove.*move.*Retry/is,
    );
    expect(await readFile(path.join(dir, 'personal.txt'), 'utf8')).toBe('third');
    expect(warn).toHaveBeenLastCalledWith(
      {
        taskId: ctx.taskId,
        worktreePath: '.haive/worktrees/feat',
        saved: move.mock.calls.at(-1)![2],
        cause: { name: 'Error', code: 'EEXIST' },
      },
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private rename diagnostic');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(root);
  } finally {
    move.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps an orphan directory while a named snapshot is owed', async () => {
  const root = await setupRepo();
  try {
    const ctx = mkCtx(root);
    const dir = path.join(root, '.haive/worktrees/feat/.ddev/db_snapshots');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'saved'), 'backup');
    Object.assign(ctx.db.query, {
      taskEvents: {
        findMany: async () => [],
        findFirst: async () => ({ id: 'owed', payload: { snapshot: 'saved' } }),
      },
    });
    Object.assign(ctx.db, { insert: () => ({ values: async () => {} }) });
    await expect(
      worktreeSetupStep.apply(ctx, {
        detected: { hasGit: true, currentBranch: 'main', syncedBase: 'main' },
        formValues: { branchName: 'feat' },
        iteration: 0,
        previousIterations: [],
      } as never),
    ).rejects.toThrow(/database restore is owed/);
    await expect(
      writeFile(path.join(dir, 'saved'), 'overwrite', { flag: 'wx' }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('finishes retiring a saved gitfile interrupted between link and unlink', async () => {
  const root = await setupRepo();
  try {
    const { ctx, dir, apply, fake } = setupFeature(root);
    const saved = path.relative(root, dir) + '.set-aside-20261231T000000000Z~12345678';
    const file = path.join(root, saved, '.git');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'old pointer');
    await link(file, file + '.set-aside');
    fake.insert(schema.taskEvents, {
      taskId: ctx.taskId,
      eventType: 'worktree.set_aside',
      payload: { worktreePath: path.relative(root, dir), saved, intent: true },
    });
    await apply();
    expect(await readFile(file + '.set-aside', 'utf8')).toBe('old pointer');
    expect(await readdir(path.dirname(file))).toEqual(['.git.set-aside']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['remount', 'legacy reservation'])(
  'recovers set-aside intents after a %s',
  async (kind) => {
    const root = await setupRepo();
    try {
      const { ctx, dir, apply, fake } = setupFeature(root);
      const worktreePath = path.relative(root, dir);
      const saved = worktreePath + '.set-aside-20261231T000000000Z~12345678';
      const target = path.join(root, saved);
      await mkdir(target, { recursive: true });
      const remount = kind === 'remount';
      const stats = (await fsSafe.lstatNoFollow(root, saved, { bigint: true }))!.stats;
      const identity = remount ? { sourceId: String(stats.dev + 1n) + ':' + stats.ino } : {};
      if (remount) await writeFile(path.join(target, '.git'), 'old pointer');
      fake.insert(schema.taskEvents, {
        taskId: ctx.taskId,
        eventType: 'worktree.set_aside',
        payload: { worktreePath, saved, intent: true, ...identity },
      });
      await apply();
      const warning = applyWarningPatch(
        null,
        fake.rows(schema.taskSteps)[0]?.warningMessage ?? null,
      );
      if (remount) {
        expect(await readdir(target)).toEqual(['.git.set-aside']);
        expect(warning).toContain(saved);
      } else {
        expect(warning ?? '').not.toContain(saved);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('does not recover an empty reservation as a saved directory after a crash', async () => {
  const root = await setupRepo();
  const move = vi.spyOn(fsSafe, 'renameNoFollow');
  try {
    const { ctx, dir, apply, fake, warn } = setupFeature(root);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'notes'), 'keep');
    move.mockImplementationOnce(async (anchor, _source, target) => {
      await mkdir(path.join(anchor, target));
      throw new Error('interrupted');
    });
    warn.mockImplementationOnce(() => {
      throw new Error('worker stopped');
    });
    await expect(apply()).rejects.toThrow('worker stopped');
    const reserved = move.mock.calls[0]![2];
    fake.patch(schema.taskSteps, ctx.taskStepId, { warningMessage: null });
    fake.hooks.beforeCommit = () => {
      const current = applyWarningPatch(null, fake.rows(schema.taskSteps)[0]?.warningMessage);
      expect.soft(current).not.toContain(reserved);
    };
    await apply();
    const actual = move.mock.calls[1]![2];
    expect(await readFile(path.join(root, actual, 'notes'), 'utf8')).toBe('keep');
    const warning = applyWarningPatch(null, fake.rows(schema.taskSteps)[0]?.warningMessage);
    expect(warning).toContain(actual);
    expect(warning).not.toContain(reserved);
  } finally {
    move.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['bad path', 'link', 'superseded'])('guards set-aside recovery (%s)', async (kind) => {
  const root = await setupRepo();
  try {
    const { ctx, dir, apply, fake, parent } = setupFeature(root);
    const worktreePath = path.relative(root, dir);
    const saved =
      worktreePath +
      '.set-aside-' +
      (kind === 'bad path' ? 'invalid' : '20261231T000000000Z~12345678');
    const folder = kind === 'link' ? path.join(parent, 'target') : path.join(root, saved);
    await mkdir(folder, { recursive: true });
    if (kind === 'link') await symlink(folder, path.join(root, saved));
    await writeFile(path.join(folder, '.git'), 'untouched');
    fake.insert(schema.taskEvents, {
      taskId: ctx.taskId,
      eventType: 'worktree.set_aside',
      payload: { worktreePath, saved, intent: true },
    });
    if (kind === 'superseded') {
      fake.patch(schema.taskSteps, ctx.taskStepId, { status: 'pending' });
      await expect(apply()).rejects.toBeInstanceOf(StepSupersededError);
    } else await apply();
    expect(await readFile(path.join(folder, '.git'), 'utf8')).toBe('untouched');
    expect(fake.rows(schema.taskSteps)[0]?.warningMessage).toBeFalsy();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
