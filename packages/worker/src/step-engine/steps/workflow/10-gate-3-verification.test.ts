import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createFakeDb } from '@haive/database/testing';
import { schema } from '@haive/database';
import { describe, expect, it } from 'vitest';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { squashMergeCommit } from '../../git-merge.js';
import { buildSquashCommitMessage } from '../../squash-message.js';
import type { StepContext } from '../../step-definition.js';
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
    changedPaths: [],
    verificationStamp: null,
  });
  const step = (stepId: string, extra: object) =>
    fake.insert(schema.taskSteps, { taskId: TASK, stepId, round: 0, status: 'done', ...extra });
  step('01-worktree-setup', { output: { worktreePath: dir, baseBranch: 'main' } });
  step('08d-adversarial-qa', { output: { ran: true } });
  const ctx = {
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
  return { dir, base: data.base, fake, apply, stored };
}
const message = (dir: string) => git(dir, 'log', '-1', '--format=%B');

describe('gate 3 and the squash merge with the verification trailer', () => {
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
