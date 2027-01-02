import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { extractFormDefaults } from '@haive/shared';
import * as gitExec from '../../../repo/git-exec.js';
import { removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { gateContext, git } from '../../../../test/support/nested-repo.js';
import * as branchRevert from '../../../project-state/branch-revert.js';
import { ReopenStepFormError } from '../../step-definition.js';
import { runAppReadyStep, type RunAppReadyDetect } from './99-run-app-ready.js';

vi.mock('../workflow/_app-runtime.js', () => ({
  ensureAppServing: async () => ({ mode: 'none', url: null }),
}));
afterEach(() => {
  vi.restoreAllMocks();
});

const template = gitTemplate(async (repo) => {
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['config', 'maintenance.auto', 'false']);
  await writeFileNoFollow(repo, '.git/info/exclude', '.haive/\n');
  await writeFileNoFollow(repo, 'a.txt', 'before\n');
  await git(repo, ['add', '--', 'a.txt']);
  await git(repo, ['commit', '-qm', 'seed']);
  await writeFileNoFollow(repo, 'a.txt', 'reviewed\n');
  return runAppReadyStep.detect!(gateContext(repo));
});

async function setup() {
  const { dir: repo, data } = await template.copy();
  return { repo, ctx: gateContext(repo), detected: { ...data, workspacePath: repo } };
}

const finish = (ctx: ReturnType<typeof gateContext>, detected: RunAppReadyDetect) =>
  runAppReadyStep.apply(ctx, {
    detected,
    formValues: { commit: true },
    iteration: 0,
    previousIterations: [],
  });

// A reset leaves the task events but no preview, schema or answers on the step.
async function retry(ctx: ReturnType<typeof gateContext>) {
  const detected = await runAppReadyStep.detect!(ctx);
  const form = runAppReadyStep.form!(ctx, detected)!;
  const result = await runAppReadyStep.apply(ctx, {
    detected,
    formValues: extractFormDefaults(form),
    iteration: 0,
    previousIterations: [],
  });
  return { form, result };
}

const refreshFailure = 'The reviewed commit landed, but its index could not be refreshed';

async function landWithLockedIndex() {
  const { repo, ctx, detected } = await setup();
  await writeFileNoFollow(repo, 'later.txt', 'unreviewed\n');
  await git(repo, ['add', '--', 'later.txt']);
  // The scratch index and ref can still be written while the real index is locked.
  await writeFileNoFollow(repo, '.git/index.lock', 'held');
  await expect(finish(ctx, detected)).rejects.toThrow(refreshFailure);
  const sha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  expect(await git(repo, ['show', 'HEAD:a.txt'])).toBe('reviewed\n');
  expect(await git(repo, ['show', ':a.txt'])).toBe('before\n');
  return { repo, ctx, sha };
}

it('Retry repairs the reviewed index entries after a failed refresh without recommitting', async () => {
  const { repo, ctx, sha } = await landWithLockedIndex();
  await removeNoFollow(repo, '.git/index.lock');
  const { form, result } = await retry(ctx);
  expect(await git(repo, ['show', ':a.txt'])).toBe('reviewed\n');
  expect(result).toMatchObject({ committed: true, commitSha: sha });
  expect(form.fields).toContainEqual(
    expect.objectContaining({ type: 'note', body: expect.stringContaining(sha) }),
  );
  // The staged addition is a new edit. Keeping the default leaves it out of the landed commit.
  expect(extractFormDefaults(form).commit).toBe(false);
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(sha);
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('later.txt\n');
});

it('Retry fails during detection and preserves HEAD and the stale entry while the index is locked', async () => {
  const { repo, ctx, sha } = await landWithLockedIndex();
  await expect(runAppReadyStep.detect!(ctx)).rejects.toThrow(refreshFailure);
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(sha);
  expect(await git(repo, ['show', ':a.txt'])).toBe('before\n');
});

async function interruptAfter(command: 'update-ref' | 'reset') {
  const { repo, ctx, detected } = await setup();
  const real = gitExec.gitRun;
  const fault = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    const result = await real(...args);
    if (args[1][0] === command && result.code === 0) throw new Error('worker stopped');
    return result;
  });
  await expect(finish(ctx, detected)).rejects.toThrow('worker stopped');
  fault.mockRestore();
  return { repo, ctx, detected };
}

it('Retry repairs the reviewed index beneath a recorded projection put-back', async () => {
  const { repo, ctx, detected } = await interruptAfter('update-ref');
  const commitSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await writeFileNoFollow(repo, '.haive-data/plan.json', '{}', { createParents: true });
  await git(repo, ['add', '--', '.haive-data/plan.json']);
  await git(repo, ['commit', '-qm', 'put back the plan', '--only', '--', '.haive-data/plan.json']);
  const tip = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  const mergeBase = detected.commitPreview!.head;
  const payload = { branch: 'main', commit: tip, preRevertSha: commitSha, mergeBase };
  await ctx.db.insert(schema.taskEvents).values({
    taskId: ctx.taskId,
    taskStepId: ctx.taskStepId,
    eventType: branchRevert.PROJECTIONS_PUT_BACK_EVENT,
    payload,
  });
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('a.txt\n');
  expect((await retry(ctx)).result).toMatchObject({ committed: true, commitSha });
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(tip);
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('');
});

it('Retry leaves the index and HEAD unchanged after a successful refresh', async () => {
  const { repo, ctx, detected } = await setup();
  const { commitSha } = await finish(ctx, detected);
  await git(repo, ['rm', '--cached', 'a.txt']);
  await writeFileNoFollow(repo, 'later.txt', 'unreviewed\n');
  await git(repo, ['add', '--', 'later.txt']);
  const index = await git(repo, ['ls-files', '-s']);
  expect((await retry(ctx)).result).toMatchObject({ committed: true, commitSha });
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(commitSha);
  expect(await git(repo, ['ls-files', '-s'])).toBe(index);
});

it('recovers on a blank worker restart immediately after update-ref', async () => {
  const { repo, ctx } = await interruptAfter('update-ref');
  const sha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  expect(await git(repo, ['show', ':a.txt'])).toBe('before\n');
  const restarted = { ...gateContext(repo), db: ctx.db };
  expect((await retry(restarted)).result).toMatchObject({ committed: true, commitSha: sha });
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('');
});

it('does not move the ref if the commit event cannot be saved', async () => {
  const { repo, ctx, detected } = await setup();
  vi.spyOn(ctx.db, 'insert').mockImplementation(() => {
    throw new Error('event unavailable');
  });
  await expect(finish(ctx, detected)).rejects.toThrow('event unavailable');
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(detected.commitPreview!.head);
});

it.each(['branch', 'tip', 'commit with the same parent and tree'] as const)(
  'does not repair on another %s',
  async (change) => {
    const { repo, ctx, sha } = await landWithLockedIndex();
    await removeNoFollow(repo, '.git/index.lock');
    if (change === 'branch') {
      await git(repo, ['branch', 'other']);
      await git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
    } else if (change === 'tip') {
      await git(repo, ['commit', '--allow-empty', '--only', '-qm', 'foreign']);
    } else {
      const other = await git(repo, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD^', '-m', 'foreign']);
      await git(repo, ['update-ref', 'HEAD', other.trim(), sha]);
    }
    const index = await git(repo, ['ls-files', '-s']);
    const { form, result } = await retry(ctx);
    expect(result).toMatchObject({ committed: false, commitSha: null });
    expect(JSON.stringify(form)).not.toContain(sha);
    expect(await git(repo, ['ls-files', '-s'])).toBe(index);
  },
);

it('stops recovery if HEAD advances during the index comparison', async () => {
  const { repo, ctx } = await landWithLockedIndex();
  await removeNoFollow(repo, '.git/index.lock');
  const real = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    const result = await real(...args);
    if (args[1][0] === 'diff-index') {
      await git(repo, ['commit', '--allow-empty', '--only', '-qm', 'foreign']);
    }
    return result;
  });
  await expect(runAppReadyStep.detect!(ctx)).rejects.toThrow(refreshFailure);
  expect(await git(repo, ['show', ':a.txt'])).toBe('before\n');
});

it('offers Commit for new edits after recovery and commits them on top of the landed commit', async () => {
  const { repo, detected } = await setup();
  const ctx = { ...gateContext(repo, 'base'), repoPath: path.dirname(repo) };
  const { commitSha } = await finish(ctx, detected);
  const clean = await runAppReadyStep.detect!(ctx);
  expect(clean.landedCommit?.commit).toBe(commitSha);
  expect(clean.commitPreview?.paths).toEqual([]);
  expect(runAppReadyStep.form!(ctx, clean)!.fields.map((f) => f.id)).not.toContain('commit');

  await writeFileNoFollow(repo, 'a.txt', 'second edit\n');
  const fresh = await runAppReadyStep.detect!(ctx);
  expect(fresh.commitPreview?.paths).toEqual(['a.txt']);
  const form = runAppReadyStep.form!(ctx, fresh)!;
  const defaults = extractFormDefaults(form);
  expect(defaults).toMatchObject({ commit: false, commitMessage: expect.any(String) });
  expect(form.description).toMatch(/discards.*unless.*commit/i);
  const result = await runAppReadyStep.apply(ctx, {
    detected: fresh,
    formValues: { ...defaults, commit: true, commitMessage: 'second edit' },
    iteration: 0,
    previousIterations: [],
  });
  const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  expect(result).toMatchObject({ committed: true, commitSha: head });
  expect(head).not.toBe(commitSha);
  expect((await git(repo, ['rev-parse', 'HEAD^'])).trim()).toBe(commitSha);
  expect(await git(repo, ['show', 'HEAD:a.txt'])).toBe('second edit\n');
  expect(await git(repo, ['log', '-1', '--format=%s'])).toBe('second edit\n');
});

it.each(['base', null])(
  'reopens Finish for edits made while a clean recovered worktree form is parked (baseBranch=%s)',
  async (baseBranch) => {
    const { repo, detected } = await setup();
    const ctx = { ...gateContext(repo, baseBranch), repoPath: path.dirname(repo) };
    const { commitSha } = await finish(ctx, detected);
    const parked = await runAppReadyStep.detect!(ctx);
    expect(parked.baseBranch).toBe(baseBranch);
    expect(parked.landedCommit?.commit).toBe(commitSha);
    expect(parked.commitPreview?.paths).toEqual([]);
    const form = runAppReadyStep.form!(ctx, parked)!;
    expect(form.fields.map((field) => field.id)).not.toContain('commit');

    expect.soft(form.description).toMatch(/finish to review/i);
    await writeFileNoFollow(repo, 'a.txt', 'edit while parked\n');
    await expect(
      runAppReadyStep.apply(ctx, {
        detected: parked,
        formValues: extractFormDefaults(form),
        iteration: 0,
        previousIterations: [],
      }),
    ).rejects.toMatchObject({ constructor: ReopenStepFormError, notice: true });
    expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(commitSha);
    expect(await git(repo, ['show', ':a.txt'])).toBe('reviewed\n');
    const reopened = await runAppReadyStep.detect!(ctx);
    expect(reopened.commitPreview?.paths).toEqual(['a.txt']);
    const review = runAppReadyStep.form!(ctx, reopened)!;
    expect(review.description).toMatch(/discards.*unless.*commit/i);
    expect(extractFormDefaults(review).commit).toBe(false);
  },
);

it('keeps edits made at the repository root while a recovered form is parked', async () => {
  const { repo, detected } = await setup();
  const ctx = gateContext(repo, null);
  const { commitSha } = await finish(ctx, detected);
  const parked = await runAppReadyStep.detect!(ctx);
  const form = runAppReadyStep.form!(ctx, parked)!;
  expect(form.description).toContain('Finishing keeps any uncommitted edits');
  await writeFileNoFollow(repo, 'a.txt', 'edit while parked\n');
  await expect(
    runAppReadyStep.apply(ctx, {
      detected: parked,
      formValues: extractFormDefaults(form),
      iteration: 0,
      previousIterations: [],
    }),
  ).resolves.toMatchObject({ finished: true, commitSha });
  expect(await git(repo, ['diff', '--name-only'])).toBe('a.txt\n');
});

it('recovers the landed commit when the next recorded ref move fails', async () => {
  const { repo, ctx, detected } = await setup();
  const { commitSha } = await finish(ctx, detected);
  await writeFileNoFollow(repo, 'a.txt', 'second edit\n');
  const recovered = await runAppReadyStep.detect!(ctx);
  expect(recovered.landedCommit?.commit).toBe(commitSha);
  expect(recovered.commitPreview?.paths).toEqual(['a.txt']);

  // The worker has saved the second event by the time Git tries to move the ref.
  const real = gitExec.gitRun;
  const fault = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1][0] === 'update-ref') throw new Error('ref move failed');
    return real(...args);
  });
  await expect(finish(ctx, recovered)).rejects.toThrow('ref move failed');
  fault.mockRestore();
  expect((await git(repo, ['rev-parse', 'HEAD'])).trim()).toBe(commitSha);
  const { form, result } = await retry(ctx);
  expect(result).toMatchObject({ committed: true, commitSha });
  expect(form.fields).toContainEqual(
    expect.objectContaining({ id: 'landedCommit', body: expect.stringContaining(commitSha!) }),
  );
});

it('shows the recovered form during a stopped merge when no reviewed entry is stale', async () => {
  // Stop after Git refreshed the index but before the worker can record success.
  const { repo, ctx } = await interruptAfter('reset');
  const other = await git(repo, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other']);
  await git(repo, ['merge', '--no-ff', '--no-commit', other.trim()]);
  expect(await git(repo, ['diff', '--cached', '--name-only'])).toBe('');
  const fresh = await runAppReadyStep.detect!(ctx);
  expect(fresh.landedCommit?.commit).toBe((await git(repo, ['rev-parse', 'HEAD'])).trim());
  expect(runAppReadyStep.form!(ctx, fresh)!.submitLabel).toBe('Finish and tear down');
  expect(await git(repo, ['rev-parse', 'MERGE_HEAD'])).toBe(other);
});

it.each([false, true])(
  'Retry keeps a staged removal of a session addition after refresh (interrupted=%s)',
  async (interrupted) => {
    const { repo, ctx } = await setup();
    await writeFileNoFollow(repo, 'added.txt', 'reviewed addition\n');
    const detected = await runAppReadyStep.detect!(ctx);
    if (interrupted) {
      await writeFileNoFollow(repo, '.git/index.lock', 'held');
      await expect(finish(ctx, detected)).rejects.toThrow(refreshFailure);
      await removeNoFollow(repo, '.git/index.lock');
      await runAppReadyStep.detect!(ctx);
    } else {
      await finish(ctx, detected);
    }
    expect(await git(repo, ['show', ':added.txt'])).toBe('reviewed addition\n');
    await git(repo, ['rm', '--cached', 'added.txt']);
    const sha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    expect((await retry(ctx)).result).toMatchObject({ committed: true, commitSha: sha });
    expect(await git(repo, ['diff', '--cached', '--name-status'])).toBe('D\tadded.txt\n');
  },
);
