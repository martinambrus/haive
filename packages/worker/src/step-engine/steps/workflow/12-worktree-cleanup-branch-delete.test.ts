import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database, type MergeResolveState } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { findWorktreePathClaimant } from '../../../repo/worktree-claims.js';
import { readUncommittedChanges } from '../../../repo/worktree-changes.js';
import { submoduleHistoryAtRisk } from '../../../repo/submodule-history.js';
import { applyWarningPatch } from '../../../../test/support/step-warning-patch.js';
import { advanceStep } from '../../step-runner.js';
import type { StepContext } from '../../step-definition.js';
import { gitRun, type GitRunResult } from '../../../repo/git-exec.js';
import { removeWorktreeDir } from '../../../repo/worktree-remove.js';
import { putBackProjections, warnStep } from '../../../project-state/branch-revert.js';
import { deleteSquashedBranch, worktreeCleanupStep } from './12-worktree-cleanup.js';

vi.mock('../../../repo/git-exec.js', async (original) => ({
  ...(await original<typeof import('../../../repo/git-exec.js')>()),
  gitRun: vi.fn(),
}));
vi.mock('../../../repo/submodule-history.js', () => ({
  submoduleHistoryAtRisk: vi.fn(async () => null),
}));
vi.mock('../../../repo/worktree-remove.js', () => ({
  removeWorktreeDir: vi.fn(async () => ({ removed: true })),
}));
vi.mock('../../../repo/worktree-changes.js', async (original) => ({
  ...(await original<typeof import('../../../repo/worktree-changes.js')>()),
  readUncommittedChanges: vi.fn(async () => ({ count: 0, paths: [] })),
  // This fixture models a retained worktree and fakes all repository IO.
  worktreeGone: vi.fn(async () => false),
}));
vi.mock('../../../repo/worktree-claims.js', async (original) => ({
  ...(await original<typeof import('../../../repo/worktree-claims.js')>()),
  findWorktreePathClaimant: vi.fn(async () => undefined),
}));
vi.mock('../../../project-state/branch-revert.js', async (original) => ({
  ...(await original<typeof import('../../../project-state/branch-revert.js')>()),
  putBackProjections: vi.fn(async () => []),
  projectionRevertNotes: vi.fn(async () => []),
  warnStep: vi.fn(),
}));

const repo = '/unused-repository';
const branch = 'feature/x';
const ref = `refs/heads/${branch}`;
const tip = 'a'.repeat(40);
const mergedFeature = 'b'.repeat(40);
const reply = (code = 0, stdout = ''): GitRunResult => ({ code, stdout, stderr: '' });
type GitCall = [string[], GitRunResult];
const symbolic: GitCall = [['symbolic-ref', '-q', ref], reply(1)];
const readTip: GitCall = [['rev-parse', '-q', '--verify', ref], reply(0, `${tip}\n`)];
const ancestry: GitCall = [['merge-base', '--is-ancestor', tip, mergedFeature], reply()];
const holders: GitCall = [['worktree', 'list', '--porcelain', '-z'], reply()];
const remove: GitCall = [['update-ref', '-d', ref, tip, '--no-deref'], reply()];
const configArgs = ['config', '--remove-section', `branch.${branch}`];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(gitRun).mockReset();
  vi.mocked(readUncommittedChanges).mockReset();
});

/** Every call is faked; an unexpected command cannot fall through to real Git. */
function expectGitCalls(calls: GitCall[]) {
  const pending = [...calls];
  vi.mocked(gitRun).mockImplementation(async (dir, args) => {
    expect(dir).toBe(repo);
    const next = pending.shift();
    expect(args).toEqual(next?.[0]);
    return next![1];
  });
  return () => {
    expect(pending).toEqual([]);
    // Holder inspection catches errors, so verify outside that catch as well.
    expect(vi.mocked(gitRun).mock.calls).toEqual(calls.map(([args]) => [repo, args]));
  };
}

describe('T316 squashed-branch delete decisions (faked Git)', () => {
  it.each([
    {
      name: 'worktree-list failure',
      calls: [symbolic, readTip, ancestry, [holders[0], reply(128)]] as GitCall[],
      reason: 'unreadable-worktrees',
      observedTip: tip,
    },
    {
      name: 'ancestry error',
      calls: [symbolic, readTip, [ancestry[0], reply(128)]] as GitCall[],
      reason: 'unreadable-branch',
      observedTip: tip,
    },
    {
      name: 'unreadable tip',
      calls: [symbolic, [readTip[0], reply(128)]] as GitCall[],
      reason: 'unreadable-branch',
      observedTip: null,
    },
    {
      name: 'uncontained tip',
      calls: [symbolic, readTip, [ancestry[0], reply(1)]] as GitCall[],
      reason: 'not-contained-in-squash',
      observedTip: tip,
    },
    {
      name: 'checked-out branch',
      calls: [
        symbolic,
        readTip,
        ancestry,
        [holders[0], reply(0, `worktree /holder\0branch ${ref}\0\0`)],
      ] as GitCall[],
      reason: 'checked-out',
      observedTip: tip,
    },
    {
      name: 'refused delete',
      calls: [symbolic, readTip, ancestry, holders, [remove[0], reply(1)]] as GitCall[],
      reason: 'delete-refused',
      observedTip: tip,
    },
  ])('retains the branch on $name', async ({ calls, reason, observedTip }) => {
    const done = expectGitCalls(calls);
    expect(await deleteSquashedBranch(repo, branch, mergedFeature)).toEqual({
      reason,
      tip: observedTip,
    });
    done();
    expect(vi.mocked(gitRun).mock.calls.some(([, args]) => args[0] === 'config')).toBe(false);
  });

  it('retains an existing branch without readable squash evidence', async () => {
    const done = expectGitCalls([symbolic, readTip]);
    expect(await deleteSquashedBranch(repo, branch, null)).toEqual({
      reason: 'unreadable-squash',
      tip,
    });
    done();
  });

  it('reports refused config cleanup after deletion, then finishes on absent-ref Retry', async () => {
    const done = expectGitCalls([
      symbolic,
      readTip,
      ancestry,
      holders,
      remove,
      [configArgs, reply(5)],
      symbolic,
      [readTip[0], reply(1)],
      [['show-ref', '--verify', '--quiet', ref], reply(1)],
      [configArgs, reply()],
    ]);
    expect(await deleteSquashedBranch(repo, branch, mergedFeature)).toEqual({
      reason: 'config-cleanup-refused',
      tip,
    });
    // The recorded merge can be pruned by Retry; absent refs need no ancestry proof.
    expect(await deleteSquashedBranch(repo, branch, null)).toEqual({ reason: null, tip: null });
    done();
  });

  it.each([0, 128, 5])('handles absent-ref config exit %s without merge evidence', async (code) => {
    const done = expectGitCalls([
      symbolic,
      [readTip[0], reply(1)],
      [['show-ref', '--verify', '--quiet', ref], reply(1)],
      [configArgs, reply(code)],
    ]);
    expect(await deleteSquashedBranch(repo, branch, null)).toEqual({
      reason: code === 5 ? 'config-cleanup-refused' : null,
      tip: null,
    });
    done();
  });
});

/** Apply only consumes persisted merge evidence here; no merge or filesystem fixture is needed. */
function applyFixture(
  opts: {
    restore?: boolean;
    squash?: boolean;
    evidence?: 'missing' | 'pruned';
    contained?: boolean;
  } = {},
) {
  const state: MergeResolveState = {
    mode: 'same-branch',
    phase: 'done',
    baseBranch: 'main',
    featureBranch: branch,
    mergeDir: repo,
    sandboxMergeDir: repo,
    fixInvocationId: null,
    conflictRetries: 0,
    pendingQuestion: null,
    pushAfterMerge: false,
    merged: true,
    skipReason: null,
    pushed: false,
    ...(opts.squash === false ? {} : { squashCommitSha: 'squash' }),
    ...(opts.evidence === 'missing' ? {} : { squashMergeSha: 'merge' }),
  };
  const events: { eventType: string; payload: unknown }[] = [];
  const refs = new Map([[ref, tip]]);
  let issueBranches: string[] = [];
  vi.mocked(gitRun).mockImplementation(async (dir, args) => {
    expect(dir).toBe(repo);
    if (args[0] === 'branch' && args[1] === '--list') return reply(0, issueBranches.join('\n'));
    if (args[0] === 'branch' && args[1] === '-d') return reply();
    if (args[0] === 'symbolic-ref') return reply(1);
    if (args[0] === 'rev-parse' && args.at(-1) === 'merge^2^{commit}') {
      return opts.evidence === 'pruned' ? reply(1) : reply(0, mergedFeature);
    }
    if (args[0] === 'rev-parse' && args[2] === '--verify') {
      const sha = refs.get(args[3]!);
      return sha ? reply(0, sha) : reply(1);
    }
    if (args[0] === 'show-ref') return reply(1);
    if (args[0] === 'merge-base' && args[3] === 'refs/heads/main')
      return reply(state.squashCommitSha && args[2] !== state.squashCommitSha ? 1 : 0);
    if (args[0] === 'merge-base') return reply(opts.contained === false ? 1 : 0);
    if (args[0] === 'worktree' && args[1] === 'list') return reply();
    if (args[0] === 'update-ref' && args[1] === '-d') {
      refs.delete(args[2]!);
      return reply();
    }
    if (args[0] === 'config') return reply(128);
    throw new Error(`Unexpected Git command: ${JSON.stringify(args)}`);
  });
  const db = {
    query: {
      tasks: { findFirst: async () => undefined, findMany: async () => [] },
      taskSteps: { findFirst: async () => ({ mergeResolveState: state }) },
      taskEvents: {
        findFirst: async () =>
          opts.restore ? { id: 'receipt', payload: { snapshot: 'saved' } } : undefined,
        findMany: async () => events,
      },
    },
    insert: () => ({ values: async (event: (typeof events)[number]) => void events.push(event) }),
  };
  const ctx = {
    repoPath: repo,
    taskId: 'task',
    taskStepId: 'step',
    db,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as StepContext;
  const detected: Parameters<typeof worktreeCleanupStep.apply>[1]['detected'] = {
    mode: 'worktree',
    worktreePath: `${repo}/.haive/worktrees/feature-x`,
    branchName: branch,
    baseBranch: 'main',
    parentBranch: 'main',
    uncommitted: { count: 0, paths: [] },
    repositoryId: 'repo',
    hasOrigin: false,
    originUrl: null,
    boundCredentialId: null,
    credentials: [],
    prWorkflowAvailable: false,
    taskTitle: '',
    taskDescription: '',
  };
  return {
    events,
    refs,
    detected,
    state,
    beforeMerge: () =>
      worktreeCleanupStep.mergeResolve!.putBackBeforeMerge!({
        ctx,
        worktreePath: detected.worktreePath,
        featureBranch: branch,
        baseBranch: 'main',
      }),
    addIssue: (name: string) => {
      issueBranches = [name];
      refs.set(`refs/heads/${name}`, tip);
    },
    apply: () =>
      worktreeCleanupStep.apply(ctx, {
        detected,
        formValues: { action: 'merge_remove', deleteBranch: true },
        iteration: 0,
        previousIterations: [],
      }),
  };
}

describe('T316 cleanup reporting and command selection (faked seams)', () => {
  it.each(['missing', 'pruned'] as const)(
    'reports %s recorded merge evidence',
    async (evidence) => {
      const h = applyFixture({ evidence });
      expect(await h.apply()).toMatchObject({
        removed: false,
        merged: true,
        branchDeleted: false,
        branchLeftovers: [{ branch, reason: 'unreadable-squash' }],
      });
      expect(h.refs.get(ref)).toBe(tip);
      expect(vi.mocked(gitRun).mock.calls.some(([, args]) => args[0] === 'update-ref')).toBe(false);
    },
  );

  it('retries an absent branch after the recorded merge was pruned without a leftover', async () => {
    const h = applyFixture({ evidence: 'pruned' });
    h.refs.clear();
    expect(await h.apply()).toMatchObject({ branchDeleted: true });
    expect((await h.apply()).branchLeftovers).toBeUndefined();
    expect(h.events).toEqual([]);
    expect(gitRun).toHaveBeenCalledWith(repo, configArgs);
    expect(vi.mocked(gitRun).mock.calls.some(([, args]) => args[0] === 'merge-base')).toBe(false);
  });

  it.each([true, false])('selects DAG deletion commands with squash=%s', async (squash) => {
    const h = applyFixture({ squash });
    h.addIssue(`${branch}--issue`);
    const applied = await h.apply();
    expect(applied.branchDeleted).toBe(true);
    expect(applied.message).toContain('1 merged DAG issue branch');
    expect(gitRun).toHaveBeenCalledWith(repo, [
      'branch',
      '--list',
      '--format=%(refname:lstrip=2)',
      ...(squash ? [] : ['--merged', ref]),
      `${branch}--*`,
    ]);
    for (const name of [branch, `${branch}--issue`]) {
      expect(gitRun).toHaveBeenCalledWith(
        repo,
        squash
          ? ['update-ref', '-d', `refs/heads/${name}`, tip, '--no-deref']
          : ['branch', '-d', name],
      );
    }
  });

  it('reports recovery guidance and deduplicates leftovers by branch and tip on Retry', async () => {
    const h = applyFixture({ contained: false });
    const first = await h.apply();
    expect(first.message).toContain('Inspect the branch in the repository terminal');
    expect(first.message).not.toContain('not-contained-in-squash');
    expect(first.branchLeftovers).toEqual([{ branch, reason: 'not-contained-in-squash' }]);
    expect(warnStep).toHaveBeenCalledWith(expect.anything(), [
      expect.stringContaining('Inspect the branch in the repository terminal'),
    ]);
    await h.apply();
    expect(h.events).toHaveLength(1);
    h.refs.set(ref, 'c'.repeat(40));
    await h.apply();
    expect(h.events).toHaveLength(2);
    expect(h.events[1]).toMatchObject({
      eventType: 'worktree.branch_leftovers',
      payload: { tips: { [branch]: 'c'.repeat(40) } },
    });
  });
});

it('refuses an owed restore before preparing the feature merge and explains recovery', async () => {
  const h = applyFixture({ restore: true });
  const refusal = h.beforeMerge();
  await expect(refusal).rejects.toThrow(/restore is owed.*Choose Restore.*Keep the live database/i);
  await expect(refusal).rejects.not.toThrow(/once the step fails/i);
  expect(putBackProjections).not.toHaveBeenCalled();
  expect(h.events).toEqual([]);
});

it('fails cleanup with recovery guidance if a restore became owed during the merge', async () => {
  const opts = { restore: false };
  const h = applyFixture(opts);
  await h.beforeMerge();
  expect(putBackProjections).toHaveBeenCalledOnce();
  opts.restore = true;
  await expect(h.apply()).rejects.toThrow(
    /merged feature\/x into main.*restore is owed.*Choose Restore.*Keep the live database.*Retry this step/i,
  );
  expect(removeWorktreeDir).not.toHaveBeenCalled();
  expect(h.refs.get(ref)).toBe(tip);
  expect(h.events).toMatchObject([
    {
      eventType: 'worktree.removal_refused',
      payload: { reason: 'ddev_restore_owed', restoreEventId: 'receipt' },
    },
  ]);
});

it.each(['sharer', 'dirty tree', 'submodule'])(
  'still refuses an owed restore when a %s would keep the merged worktree',
  async (reason) => {
    const h = applyFixture({ restore: true });
    if (reason === 'sharer')
      vi.mocked(findWorktreePathClaimant).mockResolvedValueOnce({
        id: 'other',
        title: 'Other',
        status: 'running',
      });
    if (reason === 'dirty tree')
      vi.mocked(readUncommittedChanges).mockResolvedValueOnce({ count: 1, paths: ['edit'] });
    if (reason === 'submodule') vi.mocked(submoduleHistoryAtRisk).mockResolvedValueOnce('unpushed');
    await expect(h.apply()).rejects.toThrow(/merged.*restore is owed/i);
    expect(removeWorktreeDir).not.toHaveBeenCalled();
  },
);

function cleanupStepFixture(action: string, landed: boolean | Partial<MergeResolveState> = true) {
  const fixture = applyFixture();
  const { detected } = fixture;
  const state = typeof landed === 'object' ? { ...fixture.state, ...landed } : fixture.state;
  // Exercise the existing-PR return without contacting a forge.
  if (action === 'create_pr') detected.originUrl = 'https://example.test/repo.git';
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    users: schema.users,
    cliInvocations: schema.cliInvocations,
  });
  const taskId = randomUUID();
  const rowId = randomUUID();
  const userId = randomUUID();
  const stepId = worktreeCleanupStep.metadata.id;
  fake.insert(schema.tasks, {
    id: taskId,
    status: 'running',
    currentStepId: stepId,
    currentRound: 0,
    prUrl: action === 'create_pr' ? 'https://example.test/pr/1' : null,
  });
  fake.insert(schema.taskSteps, {
    id: rowId,
    taskId,
    stepId,
    round: 0,
    status: 'running',
    detectOutput: detected,
    formValues: { action, deleteBranch: true },
    mergeResolveState: landed === false ? null : state,
  });
  const receipt = (restored: boolean) =>
    fake.insert(schema.taskEvents, {
      taskId,
      eventType: 'ddev.database.restore',
      createdAt: new Date(restored ? 2 : 1),
      payload: { snapshot: 'saved', restored },
    });
  const advance = () =>
    advanceStep({
      db: fake.db as unknown as Database,
      taskId,
      userId,
      stepDef: worktreeCleanupStep,
      repoPath: repo,
      workspacePath: detected.worktreePath!,
      providers: [],
      cliProviderId: null,
      moduleDeactivation: null,
    });

  return { fake, rowId, state, receipt, advance, taskId, detected };
}

it('reports the skipped push when no merge target exists and the worktree stays', async () => {
  const { advance, fake, rowId, detected } = cleanupStepFixture('merge_remove', false);
  fake.patch(schema.taskSteps, rowId, {
    detectOutput: { ...detected, hasOrigin: true, baseBranch: null, parentBranch: null },
    formValues: { action: 'merge_remove', pushBase: true },
  });
  expect(await advance()).toMatchObject({
    status: 'done',
    output: { removed: false, pushed: false, message: expect.stringMatching(/push .*skipped/i) },
  });
  const row = fake.rows(schema.taskSteps)[0];
  expect(applyWarningPatch(null, row?.warningMessage)).toMatch(/push .*skipped/i);
  expect(gitRun).not.toHaveBeenCalled();
});

it('blocks task completion after a landed merge and retries only cleanup after recovery', async () => {
  const { fake, rowId, state, receipt, advance } = cleanupStepFixture('merge_remove');
  receipt(false);
  // A done result here would allow task completion to tear down the runner.
  expect(await advance()).toMatchObject({
    status: 'failed',
    row: { status: 'failed', mergeResolveState: state },
    error: expect.stringContaining('restore is owed'),
  });
  expect(removeWorktreeDir).not.toHaveBeenCalled();

  receipt(true);
  // Re-enter after Retry and re-submission, retaining the persisted merge phase.
  fake.patch(schema.taskSteps, rowId, { status: 'running', errorMessage: null, endedAt: null });
  expect(await advance()).toMatchObject({
    status: 'done',
    output: { merged: true, removed: true, branchDeleted: true },
  });
  expect(removeWorktreeDir).toHaveBeenCalledOnce();
  expect(putBackProjections).not.toHaveBeenCalled();
  expect(vi.mocked(gitRun).mock.calls.some(([, args]) => args[0] === 'merge')).toBe(false);
});

describe('Retry with a different cleanup action after a landed merge', () => {
  const actions = ['keep', 'create_pr', 'remove_only'];

  it.each(actions)('fails %s while this task owes a restore', async (action) => {
    const { advance, state, receipt, fake } = cleanupStepFixture(action);
    receipt(false);
    // A dirty tree would let Remove finish without attempting removal.
    if (action === 'remove_only')
      vi.mocked(readUncommittedChanges).mockResolvedValueOnce({ count: 1, paths: ['edit'] });
    expect(await advance()).toMatchObject({
      status: 'failed',
      row: { status: 'failed', mergeResolveState: state },
      error: expect.stringMatching(
        /merged feature\/x into main.*restore is owed.*Choose Restore.*Keep the live database.*Retry this step/i,
      ),
    });
    expect(removeWorktreeDir).not.toHaveBeenCalled();
    expect(fake.rows(schema.taskEvents).map((event) => event.eventType)).not.toContain(
      'worktree.removal_refused',
    );
  });

  // `merged` is set only at the end; the resolver treats these as landed too.
  it.each([
    { phase: 'squashing', merged: false },
    { phase: 'pushing', merged: false },
    { phase: 'resolving', mergeStage: 'base-sync', merged: false },
  ] as const)('fails keep while a landed merge is unfinished (%o)', async (unfinished) => {
    const { advance, receipt } = cleanupStepFixture('keep', unfinished);
    receipt(false);
    expect(await advance()).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/merged feature\/x into main.*restore is owed/i),
    });
    expect(removeWorktreeDir).not.toHaveBeenCalled();
  });

  it('refuses Keep without claiming an integration merge landed', async () => {
    const { advance, receipt } = cleanupStepFixture('keep', {
      mode: 'integration',
      phase: 'squashing',
      merged: false,
    });
    receipt(false);
    expect(await advance()).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/^This task cannot finish.*Choose Restore.*Retry this step\./),
    });
  });

  it.each(actions)('honours %s after recovery', async (action) => {
    const { advance, receipt } = cleanupStepFixture(action);
    receipt(false);
    receipt(true);
    expect(await advance()).toMatchObject({
      status: 'done',
      output: {
        action,
        merged: action === 'keep',
        removed: action === 'remove_only',
        branchDeleted: false,
        ...(action === 'create_pr' && { prUrl: 'https://example.test/pr/1' }),
      },
    });
    expect(removeWorktreeDir).toHaveBeenCalledTimes(action === 'remove_only' ? 1 : 0);
    if (action === 'keep') {
      // Keep compares the current feature tip with the landing: read-only queries only.
      for (const [, args] of vi.mocked(gitRun).mock.calls)
        expect(['rev-parse', 'merge-base']).toContain((args as string[])[0]);
    } else if (action !== 'remove_only') expect(gitRun).not.toHaveBeenCalled();
  });
});

it.each(['keep', 'create_pr', 'remove_only', 'merge_remove'])(
  'refuses %s before any merge and retries after recovery',
  async (action) => {
    const skipped = { merged: false, skipReason: 'no base branch' };
    const { advance, fake, rowId, receipt, detected } = cleanupStepFixture(
      action,
      action === 'merge_remove' ? skipped : false,
    );
    // A skipped merge remains skipped only while detection still finds no target.
    if (action === 'merge_remove')
      fake.patch(schema.taskSteps, rowId, {
        detectOutput: { ...detected, baseBranch: null, parentBranch: null },
      });
    receipt(false);
    if (action === 'remove_only')
      vi.mocked(readUncommittedChanges).mockResolvedValue({ count: 1, paths: ['edit'] });
    expect(await advance()).toMatchObject({
      status: 'failed',
      row: { status: 'failed' },
      error: expect.stringMatching(
        /^This task cannot finish.*Choose Restore.*Keep the live database.*Retry this step\./,
      ),
    });
    expect(removeWorktreeDir).not.toHaveBeenCalled();
    expect(gitRun).not.toHaveBeenCalled();
    expect(putBackProjections).not.toHaveBeenCalled();

    receipt(true);
    fake.patch(schema.taskSteps, rowId, { status: 'running', errorMessage: null, endedAt: null });
    expect(await advance()).toMatchObject({
      status: 'done',
      output: { action, removed: false, merged: false, branchDeleted: false },
    });
  },
);

it('protects the runner when an unnamed restore has no backup in the tree', async () => {
  const { advance, fake, taskId } = cleanupStepFixture('remove_only', false);
  fake.insert(schema.taskEvents, {
    taskId,
    eventType: 'ddev.database.restore',
    payload: { snapshot: null },
  });
  expect(await advance()).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('Choose Restore'),
  });
  expect(removeWorktreeDir).not.toHaveBeenCalled();
});

it.each(['inplace', 'no-git'])(
  'refuses %s completion without claiming a worktree was retained',
  async (mode) => {
    const { advance, fake, rowId, detected, receipt } = cleanupStepFixture('keep', false);
    fake.patch(schema.taskSteps, rowId, {
      detectOutput: { ...detected, mode, worktreePath: null },
    });
    receipt(false);
    expect(await advance()).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(
        /^This task cannot finish.*Choose Restore.*Keep the live database.*Retry this step\.$/,
      ),
    });
  },
);
