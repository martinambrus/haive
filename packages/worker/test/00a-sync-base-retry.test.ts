import path from 'node:path';
import { readFileNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { beforeEach, expect, it, vi } from 'vitest';
import { gitRun } from '../src/repo/git-exec.js';
import * as merge from '../src/step-engine/git-merge.js';
import * as ownership from '../src/step-engine/step-ownership.js';
import { syncBaseStep } from '../src/step-engine/steps/workflow/00a-sync-base.js';
import { claimFake } from './merge-dir-claim-fake.js';
import { failGit } from './support/fake-git.js';
import { gitTemplate } from './support/git-template.js';
import { gateContext, identity } from './support/nested-repo.js';

vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  lockRepositoryTasksKey: async () => {},
}));
vi.mock('../src/step-engine/merge-dir-claim.js', async () =>
  (await import('./merge-dir-claim-fake.js')).mergeDirClaimOverrides(),
);
vi.mock('../src/project-state/set-aside.js', () => ({ resyncHaiveProjections: async () => true }));
vi.mock('../src/repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../src/repo/git-push.js')>()),
  detectOrigin: async () => true,
  originGitRun: (cwd: string, args: string[]) =>
    gitRun(cwd, args, identity, { allowFileTransport: true }),
}));

beforeEach(() => claimFake.reset());

async function git(dir: string, ...args: string[]) {
  const result = await gitRun(dir, ['-c', 'gc.auto=0', ...args], identity, {
    allowFileTransport: true,
  });
  if (result.code !== 0) throw new Error(`Fixture git failed with exit ${result.code}`);
  return result.stdout.trim();
}

const conflict = gitTemplate(async (root) => {
  await git(root, 'init', '-b', 'main', 'local');
  const local = path.join(root, 'local');
  await git(local, 'commit', '--allow-empty', '-m', 'base');
  await writeFileNoFollow(local, 'file', 'incoming\n');
  await git(local, 'add', 'file');
  await git(local, 'commit', '-m', 'incoming');
  const incomingSha = await git(local, 'rev-parse', 'HEAD');
  await git(local, 'branch', 'release');
  await git(root, 'clone', '--bare', 'local', 'origin.git');
  await git(local, 'reset', '--hard', 'HEAD^');
  await git(local, 'branch', '-f', 'release');
  await writeFileNoFollow(local, 'file', 'local\n');
  await git(local, 'add', 'file');
  await git(local, 'commit', '-m', 'local');
  await git(local, 'update-ref', 'refs/remotes/origin/main', incomingSha);
  expect((await gitRun(local, ['merge', 'origin/main'], identity)).code).toBe(1);
  expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(incomingSha);
  return { incomingSha, baseShaBefore: await git(local, 'rev-parse', 'HEAD') };
});

async function retry(failure?: 'fetch' | 'rev-list') {
  const { dir, data } = await conflict.copy();
  const local = path.join(dir, 'local');
  await git(local, 'remote', 'add', 'origin', path.join(dir, 'origin.git'));
  const ctx = gateContext(local);
  const saved = {
    ...data,
    mode: 'same-branch',
    phase: 'awaiting-guidance',
    mergeDir: local,
    baseBranch: 'main',
    featureBranch: 'origin/main',
    fixInvocationId: null,
  };
  const row = { mergeResolveState: saved };
  const events = vi.fn();
  const info = vi.spyOn(ctx.logger, 'info');
  claimFake.claims.set(local, { taskId: ctx.taskId, stepId: ctx.taskStepId, title: '' });
  Object.assign(ctx.db.query, {
    tasks: { findFirst: async () => ({ repositoryId: 'repo' }), findMany: async () => [] },
    repositories: { findFirst: async () => ({ secretMaskAllow: [], secretMaskDenyExtend: [] }) },
    taskSteps: { findFirst: async () => row },
    mergeDirClaims: {
      findFirst: async () => ({ taskStepId: claimFake.claims.get(local)?.stepId }),
    },
  });
  Object.assign(ctx.db, {
    insert: () => ({ values: events }),
    update: () => ({
      set: (patch: object) => ({
        where: () => ({ returning: async () => [Object.assign(row, patch)] }),
      }),
    }),
  });
  const shim = failure && (await failGit([failure]));
  const detected = await syncBaseStep.detect!(ctx).finally(() => shim?.restore());
  expect(detected.diverged).toBe(!failure);
  const apply = (base: string, syncAction?: string) =>
    syncBaseStep.apply(ctx, {
      detected,
      formValues: syncAction ? { base, syncAction } : { base },
      iteration: 0,
      previousIterations: [],
    });
  return { local, apply, row, saved, events, ctx, detected, info };
}

it.each([
  ['release', 'merge', 'ff'],
  ['main', 'skip', 'skipped'],
])('aborts the open detected merge on Retry with %s and %s', async (base, action, strategy) => {
  const { local, apply, row, saved, events, info } = await retry();
  if (action === 'merge') {
    await startFixer(local, saved);
    await writeFileNoFollow(local, 'extra', 'outside the conflict');
  }
  // Another fetch can move the tracking ref while the old conflict stays open.
  await git(local, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const result = await apply(base, action);
  expect((await gitRun(local, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code).toBe(1);
  expect(await git(local, 'rev-parse', 'main')).toBe(saved.baseShaBefore);
  expect(await git(local, 'status', '--porcelain')).toBe('');
  expect(info).toHaveBeenCalledWith(
    { taskId: 't1', base: 'main', incomingSha: saved.incomingSha },
    'sync base: merge aborted',
  );
  expect(result.strategy).toBe(strategy);
  expect(result.reason).toMatch(/merge of origin\/main into main was aborted/i);
  if (action === 'skip') expect(result.reason).toContain('keep the local branch');
  else {
    await expectMovedFile(local);
    expect(await git(local, 'rev-parse', 'release')).toBe(saved.incomingSha);
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'merge.fixer_leftovers',
        payload: expect.objectContaining({ movedCount: 1 }),
      }),
    );
  }
  expect(row.mergeResolveState).toBeNull();
  expect(claimFake.released).toEqual([{ mergeDir: local, inSection: true }]);
  expect(claimFake.claims.has(local)).toBe(false);
});

it('keeps the claim and the saved merge when Git refuses the abort on Retry', async () => {
  const { local, apply, row, saved, events } = await retry();
  await startFixer(local, saved);
  await writeFileNoFollow(local, 'extra', 'outside the conflict');
  const shim = await failGit(['merge', '--abort']);
  try {
    await expect(apply('release', 'merge')).rejects.toThrow(
      /origin\/main into main.*repository terminal/i,
    );
    expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(saved.incomingSha);
    expect(claimFake.claims.get(local)?.stepId).toBe('step1');
    expect(row.mergeResolveState).toEqual({ ...saved, fixBaseline: null });
    await expectMovedFile(local);
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'merge.abort_failed' }),
    );
  } finally {
    await shim.restore();
  }
  await expect(apply('main', 'skip')).resolves.toMatchObject({ strategy: 'skipped' });
  expect(
    events.mock.calls.filter(([event]) => event.eventType === 'merge.fixer_leftovers'),
  ).toHaveLength(1);
  await expectMovedFile(local);
  expect(claimFake.claims.has(local)).toBe(false);
});

it('refuses to abort a different merge on Retry', async () => {
  const { local, apply, saved } = await retry();
  const open = saved.incomingSha;
  saved.incomingSha = saved.baseShaBefore;
  await expect(apply('main', 'skip')).rejects.toThrow(
    /merge Haive did not start.*open.*MERGE_HEAD.*repository terminal.*Retry/i,
  );
  expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(open);
  expect(claimFake.claims.get(local)?.stepId).toBe('step1');
});

it.each([
  ['fetch', undefined],
  ['fetch', 'skip'],
  ['fetch', 'merge'],
  ['rev-list', undefined],
  [undefined, undefined],
] as const)(
  'keeps the merge without an explicit decline (failed %s, action %s)',
  async (failure, action) => {
    const { local, ctx, detected, apply, saved, row } = await retry(failure);
    if (failure === 'fetch') expect(detected.fetchOk).toBe(false);
    if (failure === 'rev-list') expect(detected.compareError).toBeTruthy();
    const form = syncBaseStep.form!(ctx, detected);
    expect(form?.fields.some((field) => field.id === 'syncAction')).toBe(!failure);
    if (action === 'merge')
      expect(syncBaseStep.mergeResolve!.selectedMerge({ syncAction: action }, detected)).toBe(
        false,
      );
    await writeFileNoFollow(local, 'file', 'resolved by hand');
    await expect(apply('main', action)).rejects.toThrow(
      /merge of origin\/main into main.*open.*Retry.*finish.*repository terminal/i,
    );
    expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(saved.incomingSha);
    expect((await readFileNoFollow(local, 'file'))?.data.toString()).toBe('resolved by hand');
    expect(row.mergeResolveState).toEqual(saved);
    expect(claimFake.claims.get(local)?.stepId).toBe(ctx.taskStepId);
  },
);

it('warns about discarding a resolution only for this step’s open merge', async () => {
  const { ctx, detected, saved } = await retry();
  const warning = (result: typeof detected) =>
    syncBaseStep.form!(ctx, result)?.fields.find((field) => field.id === 'openMerge');
  expect(warning(detected)).toMatchObject({
    type: 'note',
    variant: 'warning',
    body: expect.stringMatching(
      /Skip.*another base.*abort.*open merge.*discard.*resolution.*checkout/i,
    ),
  });
  saved.incomingSha = saved.baseShaBefore;
  expect(warning(await syncBaseStep.detect!(ctx))).toBeUndefined();
});

it('reports a held index without attempting an abort', async () => {
  const { local, apply, saved, row, events } = await retry();
  await startFixer(local, saved);
  const relocation = vi.spyOn(merge, 'relocateFixerChanges').mockResolvedValueOnce({
    indexHeld: 'index.lock',
    unchecked: 'index locked',
    root: local,
    folder: '.haive/merge-leftovers/t1/fixer',
    moved: [],
    left: [],
    unstaged: [],
    restored: [],
    interrupted: [],
  });
  try {
    await expect(apply('main', 'skip')).rejects.toThrow(
      /could not take a merge fixer's changes back out of the Git index.*still open\. Retry, or end the merge in the repository terminal/,
    );
    expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(saved.incomingSha);
    expect(row.mergeResolveState).toEqual(saved);
    expect(claimFake.claims.get(local)?.stepId).toBe('step1');
    expect(events).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'merge.abort_failed' }),
    );
  } finally {
    relocation.mockRestore();
  }
});

async function startFixer(local: string, saved: { incomingSha: string }) {
  const fixBaseline = await merge.captureFixBaseline(local, async () => null);
  expect(fixBaseline).toHaveProperty('mergeHead', saved.incomingSha);
  Object.assign(saved, { phase: 'resolving', fixInvocationId: 'fixer', fixBaseline });
}

it('warns when the merge ended by hand with a fixer baseline still recorded', async () => {
  const { local, saved, apply, row, ctx } = await retry();
  await startFixer(local, saved);
  await git(local, 'merge', '--abort');
  await writeFileNoFollow(local, 'file', 'new work');
  const warning = vi.spyOn(ownership, 'appendStepWarning');
  try {
    await apply('main', 'skip');
    expect(warning).toHaveBeenCalledWith(
      expect.anything(),
      ctx.taskStepId,
      expect.stringMatching(/Could not check what a merge fixer changed.*no longer open/),
    );
    expect((await readFileNoFollow(local, 'file'))?.data.toString()).toBe('new work');
    expect(row.mergeResolveState).toBeNull();
    expect(claimFake.claims.has(local)).toBe(false);
  } finally {
    warning.mockRestore();
  }
});

async function expectMovedFile(local: string) {
  const moved = await readFileNoFollow(local, '.haive/merge-leftovers/t1/fixer/files/extra');
  expect(moved?.data.toString()).toBe('outside the conflict');
}

it.each(['branch', 'HEAD'] as const)(
  'refuses a changed %s even with the same incoming commit',
  async (changed) => {
    const { local, apply, saved } = await retry();
    if (changed === 'branch') {
      await git(local, 'branch', 'other', 'HEAD');
      await git(local, 'symbolic-ref', 'HEAD', 'refs/heads/other');
      expect(await git(local, 'rev-parse', 'HEAD')).toBe(saved.baseShaBefore);
    } else {
      saved.baseShaBefore = saved.incomingSha;
    }
    await expect(apply('main', 'skip')).rejects.toThrow(
      new RegExp('merge Haive did not start.*' + changed + '.*repository terminal.*Retry', 'i'),
    );
    expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(saved.incomingSha);
    expect(claimFake.claims.get(local)?.stepId).toBe('step1');
  },
);

it('leaves another step’s claim and merge alone on Skip', async () => {
  const { local, apply, saved } = await retry();
  const other = { taskId: 'other', stepId: 'step2', title: 'other' };
  claimFake.claims.set(local, other);
  await expect(apply('main', 'skip')).resolves.toMatchObject({ strategy: 'skipped' });
  expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(saved.incomingSha);
  expect(claimFake.claims.get(local)).toEqual(other);
  expect(claimFake.released).toEqual([]);
});

it('refuses to abort while another task works in the checkout', async () => {
  const { local, apply, saved, ctx } = await retry();
  Object.assign(ctx.db.query.tasks, { findMany: async () => [{ id: 'other' }] });
  await expect(apply('main', 'skip')).rejects.toThrow(/Another task.*checkout.*Retry/i);
  expect(await git(local, 'rev-parse', 'MERGE_HEAD')).toBe(saved.incomingSha);
  expect(claimFake.claims.get(local)?.stepId).toBe('step1');
});
