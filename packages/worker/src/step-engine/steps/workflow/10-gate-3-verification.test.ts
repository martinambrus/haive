import { eq } from 'drizzle-orm';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createFakeDb } from '@haive/database/testing';
import { schema } from '@haive/database';
import { describe, expect, it, vi } from 'vitest';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { squashMergeCommit } from '../../git-merge.js';
import { buildSquashCommitMessage } from '../../squash-message.js';
import type { StepContext } from '../../step-definition.js';
import * as gitExec from '../../../repo/git-exec.js';
import * as commits from '../../../repo/git-commit.js';
import { gate3CommitStep } from './10-gate-3-commit.js';

const exec = promisify(execFile);
const identity = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@test.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@test.local',
};
const git = async (dir: string, ...args: string[]) =>
  (await exec('git', args, { cwd: dir, env: { ...process.env, ...identity } })).stdout;

const TASK = 'c5000000-0000-4000-8000-000000000001';
const USER = 'c5000000-0000-4000-8000-000000000002';
const REPO = 'c5000000-0000-4000-8000-000000000003';
const ROW = 'c5000000-0000-4000-8000-000000000004';
const TRAILER = 'Haive-Verification: qa=passed';

const template = gitTemplate(async (dir) => {
  await git(dir, 'init', '-b', 'main');
  await git(dir, 'config', 'gc.auto', '0');
  await git(dir, 'config', 'maintenance.auto', 'false');
  await writeFile(path.join(dir, 'base'), 'base\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'base');
  const base = (await git(dir, 'rev-parse', 'HEAD')).trim();
  await git(dir, 'switch', '-c', 'feature');
  return { base };
});

async function setup(enabled: boolean) {
  const { dir, data } = await template.copy();
  await writeFile(path.join(dir, 'change'), 'change\n');
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    taskDagIssues: schema.taskDagIssues,
    reviewFindings: schema.reviewFindings,
    repositories: schema.repositories,
    users: schema.users,
  });
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'r',
    source: 'local_path',
    verificationTrailerEnabled: enabled,
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'workflow',
    status: 'running',
    title: 'Add the change',
    currentStepId: '10-gate-3-commit',
    currentRound: 0,
    orchestrationEpoch: 0,
    deadAt: null,
    changedPaths: [],
    verificationStamp: null,
  });
  const step = (stepId: string, extra: object) =>
    fake.insert(schema.taskSteps, { taskId: TASK, stepId, round: 0, status: 'done', ...extra });
  step('01-worktree-setup', { output: { worktreePath: dir, baseBranch: 'main' } });
  step('08d-adversarial-qa', { output: { ran: true } });
  step('10-gate-3-commit', { id: ROW, status: 'running', rerunGeneration: 0 });
  const ctx = {
    epoch: 0,
    rerunGeneration: 0,
    repoPath: dir,
    workspacePath: dir,
    userId: USER,
    taskId: TASK,
    taskStepId: ROW,
    round: 0,
    throwIfCancelled() {},
    db: fake.db,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  } as unknown as StepContext;
  const apply = () =>
    gate3CommitStep.apply(ctx, {
      detected: { hasGit: true, workspacePath: dir },
      formValues: { commit: true, commitMessage: 'feat: add the change' },
    } as never);
  const stored = () => fake.rows(schema.tasks)[0] as { verificationStamp: unknown };
  return { dir, base: data.base, fake, apply, stored, ctx };
}
const message = (dir: string) => git(dir, 'log', '-1', '--format=%B');

describe('gate 3 and the squash merge with the verification trailer', () => {
  it('recovers a crash immediately after Git lands without a trailer', async () => {
    const t = await setup(false);
    const commit = commits.gitCommitStaged;
    const spy = vi.spyOn(commits, 'gitCommitStaged').mockImplementationOnce(async (...args) => {
      expect(await commit(...args)).toBe(true);
      throw new Error('lost commit response');
    });
    try {
      await expect(t.apply()).rejects.toThrow('lost commit response');
      const sha = (await git(t.dir, 'rev-parse', 'HEAD')).trim();
      expect(t.stored().verificationStamp).toBeNull();
      // Recovery takes the epoch without authorizing another commit.
      await t.fake.db
        .update(schema.tasks)
        .set({ orchestrationEpoch: 1 })
        .where(eq(schema.tasks.id, TASK));
      t.ctx.epoch = 1;
      const replay = await t.apply();
      expect(replay).toMatchObject({
        committed: true,
        commitSha: sha,
        message: 'feat: add the change',
        credentialScan: { candidates: 0 },
      });
      expect(t.stored()).toMatchObject({
        commitSha: sha,
        changedPaths: ['change'],
        verificationStamp: { checks: { qa: 'passed' } },
      });
      await writeFile(path.join(t.dir, 'later'), 'unreviewed');
      expect(await t.apply()).toEqual(replay);
      expect(spy).toHaveBeenCalledOnce();
      expect((await git(t.dir, 'rev-list', '--count', t.base + '..HEAD')).trim()).toBe('1');
      expect(await git(t.dir, 'status', '--porcelain')).toBe('?? later\n');
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['reset', 'amend', 'advance'])(
    'checks ancestry after a lost commit response and a subsequent %s',
    async (move) => {
      const t = await setup(false);
      const commit = commits.gitCommitStaged;
      const spy = vi.spyOn(commits, 'gitCommitStaged').mockImplementationOnce(async (...args) => {
        expect(await commit(...args)).toBe(true);
        throw new Error('lost commit response');
      });
      try {
        await expect(t.apply()).rejects.toThrow('lost commit response');
        const sha = (await git(t.dir, 'rev-parse', 'HEAD')).trim();
        if (move === 'reset') await git(t.dir, 'reset', 'HEAD~1');
        else if (move === 'amend') await git(t.dir, 'commit', '--amend', '-m', 'amended');
        else await git(t.dir, 'commit', '--allow-empty', '-m', 'later');
        if (move === 'advance') {
          expect(await t.apply()).toMatchObject({ committed: true, commitSha: sha });
        } else {
          await expect(t.apply()).rejects.toThrow(/Could not confirm.*amend/i);
          expect(t.stored().verificationStamp).toBeNull();
        }
        expect(spy).toHaveBeenCalledOnce();
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([
    { code: 128, prior: ['prior'] },
    { code: 128, prior: null },
    { code: 0, prior: null },
  ])(
    'records a landed commit when the file read exits $code with prior paths $prior',
    async ({ code, prior }) => {
      const t = await setup(false);
      await t.fake.db
        .update(schema.tasks)
        .set({ changedPaths: prior })
        .where(eq(schema.tasks.id, TASK));
      const warn = vi.spyOn(t.ctx.logger, 'warn');
      const run = gitExec.gitRun;
      const spy = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) =>
        args[1][0] === 'show' && args[1].includes('--name-only')
          ? {
              code,
              stdout: code ? 'partial\0' : '',
              stderr: code ? 'fatal: missing object /private/detail' : '',
            }
          : run(...args),
      );
      try {
        const out = await t.apply();
        const sha = (await git(t.dir, 'rev-parse', 'HEAD')).trim();
        expect(out).toMatchObject({ committed: true, commitSha: sha });
        expect(t.stored()).toMatchObject({ commitSha: sha, changedPaths: code ? prior : [] });
        const step = t.fake.rows(schema.taskSteps).find((row) => row.id === ROW)!;
        const notes = (step.applyReceipt as typeof schema.taskSteps.$inferSelect.applyReceipt)
          ?.result?.notes;
        if (code) {
          expect(notes).toEqual([expect.stringContaining('file list is incomplete')]);
          expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
              taskId: TASK,
              commitSha: sha,
              code,
              stderr: 'fatal: missing object [path]',
            }),
            expect.stringContaining('changed files'),
          );
          expect(JSON.stringify([warn.mock.calls, notes])).not.toContain('/private/detail');
        } else {
          expect(notes).toEqual([]);
          expect(warn).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('changed files'),
          );
        }
        expect(await t.apply()).toEqual(out);
        expect(await git(t.dir, 'rev-parse', 'HEAD')).toBe(sha + '\n');
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('logs only safe diagnostics when saving the commit result fails', async () => {
    const t = await setup(false);
    const warn = vi.spyOn(t.ctx.logger, 'warn');
    t.fake.hooks.beforeUpdate = (table) => {
      if (table === schema.taskSteps && t.stored().verificationStamp)
        throw Object.assign(new TypeError('private detail'), { code: '40001' });
    };
    expect((await t.apply()).committed).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      { taskStepId: ROW, cause: { name: 'TypeError', code: '40001' } },
      'Could not save the commit receipt',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private detail');
  });

  it('never adopts a foreign commit or retries an unconfirmed intent', async () => {
    const t = await setup(true);
    const spy = vi
      .spyOn(commits, 'gitCommitStaged')
      .mockRejectedValueOnce(new Error('interrupted'));
    try {
      await expect(t.apply()).rejects.toThrow('interrupted');
      await git(t.dir, 'commit', '-m', 'feat: add the change');
      await expect(t.apply()).rejects.toThrow(/Could not confirm/);
      expect(t.stored().verificationStamp).toBeNull();
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it('commits it, stores the stamp, and the squash carries it', async () => {
    const t = await setup(true);
    expect((await t.apply()).committed).toBe(true);
    expect(await message(t.dir)).toBe(`feat: add the change\n\n${TRAILER}\n\n`);
    expect(t.stored().verificationStamp).toMatchObject({ checks: { qa: 'passed' } });

    await git(t.dir, 'switch', 'main');
    await git(t.dir, 'merge', '--no-ff', 'feature', '-m', 'merge');
    const squash = await buildSquashCommitMessage(t.fake.db as never, TASK, 'feature');
    await squashMergeCommit(t.dir, t.base, squash, identity, 'feature');
    expect(await message(t.dir)).toBe(`Add the change\n\nTask: ${TASK}\n${TRAILER}\n\n`);
  });

  it('reads from the verify row which commands were detected', async () => {
    const t = await setup(false);
    t.fake.insert(schema.taskSteps, {
      taskId: TASK,
      stepId: '08-phase-5-verify',
      round: 0,
      status: 'done',
      detectOutput: { lint: { command: 'eslint' }, typecheck: null },
      output: {
        test: { ran: true, passed: true },
        lint: { ran: false, passed: false },
        typecheck: { ran: false, passed: false },
      },
    });
    await t.apply();
    expect(t.stored().verificationStamp).toMatchObject({
      checks: { lint: 'not_run', typecheck: 'none' },
    });
  });

  it('leaves the message alone with the switch off, and still stores the stamp', async () => {
    const t = await setup(false);
    await t.apply();
    expect(await message(t.dir)).toBe('feat: add the change\n\n');
    expect(t.stored().verificationStamp).toMatchObject({ version: 1 });
  });

  it('does not write the column when the commit fails', async () => {
    const t = await setup(true);
    await writeFile(path.join(t.dir, '.git/refs/heads/feature.lock'), '');
    await expect(t.apply()).rejects.toThrow(/git commit failed/);
    expect(t.stored().verificationStamp).toBeNull();
  });
});

it('keeps the original error when persisting a landed commit fails', async () => {
  const t = await setup(false);
  const warn = vi.spyOn(t.ctx.logger, 'warn');
  const err = new Error('task update failed');
  t.fake.hooks.beforeUpdate = (table) => {
    if (table === schema.tasks && t.stored().verificationStamp) throw err;
  };
  const out = await t.apply();
  expect(out.committed).toBe(true);
  expect(warn).toHaveBeenCalledWith(
    { err, taskId: TASK, commitSha: out.commitSha },
    expect.stringContaining('failed to persist commit outcome'),
  );
});

it('logs the no-exit reason and stderr when reading the landed paths fails twice', async () => {
  const t = await setup(false);
  const warn = vi.spyOn(t.ctx.logger, 'warn');
  const run = gitExec.gitRun;
  const spy = vi
    .spyOn(gitExec, 'gitRun')
    .mockImplementation(async (...args) =>
      args[1][0] === 'show' && args[1].includes('--name-only')
        ? { code: -1, noExit: 'SIGTERM', stdout: '', stderr: 'read interrupted' }
        : run(...args),
    );
  try {
    expect((await t.apply()).committed).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: -1, noExit: 'SIGTERM', stderr: 'read interrupted' }),
      expect.stringContaining('changed files'),
    );
  } finally {
    spy.mockRestore();
  }
});

it('reads the recorded commit paths even when HEAD moves after rev-parse', async () => {
  const t = await setup(false);
  const run = gitExec.gitRun;
  const spy = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1][0] === 'show' && args[1].includes('--name-only')) {
      await git(t.dir, 'commit', '--allow-empty', '-m', 'later');
    }
    return run(...args);
  });
  try {
    const out = await t.apply();
    expect(out.commitSha).toBe((await git(t.dir, 'rev-parse', 'HEAD^')).trim());
    expect(t.stored()).toMatchObject({ commitSha: out.commitSha, changedPaths: ['change'] });
  } finally {
    spy.mockRestore();
  }
});
