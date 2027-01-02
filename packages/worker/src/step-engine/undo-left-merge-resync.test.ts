import { beforeEach, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { leftCommittedMerges } from '@haive/shared/merge-left-open';
import { planCheckoutAccess } from '../repo/checkout-access-scope.js';
import { undoLeftMerge } from './undo-left-merge.js';

const h = vi.hoisted(() => {
  const release = vi.fn();
  return {
    sync: vi.fn(),
    setAside: vi.fn(),
    holders: vi.fn(),
    lstat: vi.fn(),
    git: vi.fn(),
    revParse: vi.fn(),
    handBack: vi.fn(),
    release,
    claim: { release },
    insert: vi.fn(),
    holder: false,
  };
});
vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  acquireRootClaim: async () => h.claim,
  lockRepositoryTasksKey: async () => undefined,
}));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<object>()),
  lstatNoFollow: h.lstat,
}));
vi.mock('./merge-dir-claim.js', () => ({
  inMergeDirLock: async (db: unknown, _dir: string, fn: (tx: unknown) => Promise<unknown>) =>
    fn(db),
  liveClaimHolder: async () => (h.holder ? { id: 'other', title: 'Other' } : null),
  otherLiveClaim: async () => null,
}));
vi.mock('../repo/refresh.js', () => ({ checkoutHoldingTasks: async () => 0 }));
vi.mock('../repo/worktree-claims.js', () => ({ findWorktreePathClaimant: async () => null }));
vi.mock('../repo/git-push.js', () => ({
  gitRun: h.git,
  originGitRun: h.git,
  detectOrigin: h.git,
  buildCredentialHelper: h.git,
  scrubSecret: (s: string) => s,
}));
vi.mock('../repo/git-workspace.js', () => ({ worktreesHoldingBranch: h.holders }));
vi.mock('../repo/git-operation.js', async (original) => ({
  ...(await original<object>()),
  gitOperationInProgress: async () => false,
}));
vi.mock('../repo/git-ref-transaction.js', async (original) => ({
  ...(await original<object>()),
  checkGitRefTransactions: async () => undefined,
}));
vi.mock('./git-merge.js', () => ({
  isHostCheckout: () => false,
  revParse: h.revParse,
  handBackAfterMove: h.handBack,
}));
vi.mock('../project-state/set-aside.js', () => ({
  resyncHaiveProjections: h.sync,
  setAsideHaiveProjections: h.setAside,
  putBackProjections: h.git,
  restoreProjectionsInTx: h.git,
}));

const payload = {
  dir: '/repo/.haive/worktrees/main--base',
  repoPath: '/repo',
  landedOn: 'main',
  landedAt: '2026-11-11T00:00:00Z',
  baseShaBefore: 'a'.repeat(40),
  baseShaAfter: 'b'.repeat(40),
  featureBranch: 'feature',
  featureSha: 'f'.repeat(40),
};
let events: { eventType: string; payload: Record<string, unknown> }[];
let db: Database;
const run = () =>
  undoLeftMerge(db, {
    taskId: 't',
    userId: 'u',
    dir: payload.dir,
    baseShaAfter: payload.baseShaAfter,
  });
beforeEach(() => {
  vi.resetAllMocks();
  h.holder = false;
  h.holders.mockResolvedValue([payload.dir]);
  h.lstat.mockResolvedValue({ kind: 'directory' });
  h.sync.mockResolvedValue(true);
  h.git.mockResolvedValue({ code: 0, stdout: 'refs/heads/main\n' });
  h.revParse.mockResolvedValue(payload.baseShaBefore);
  h.handBack.mockResolvedValue(undefined);
  events = [
    { eventType: 'task.cancel_finished', payload: {} },
    { eventType: 'merge.left_committed', payload },
    { eventType: 'merge.left_committed_settled', payload: { ...payload, outcome: 'undone' } },
  ];
  h.insert.mockImplementation(async (event: (typeof events)[number]) => {
    events.push(event);
  });
  db = {
    query: {
      tasks: { findFirst: async () => ({ status: 'cancelled', repositoryId: 'r' }) },
      repositories: { findFirst: async () => ({ storagePath: '/repo' }) },
    },
    select: () => ({
      from: (table: unknown) => ({
        where: () =>
          table === schema.mergeDirClaims
            ? { for: async () => [{ taskId: 'other' }] }
            : { orderBy: async () => events },
      }),
    }),
    insert: () => ({ values: h.insert }),
  } as unknown as Database;
});
it('hands back the settled base worktree before re-sync without git writes and completes once on redelivery', async () => {
  await run();
  await run();
  expect(h.sync).toHaveBeenCalledTimes(1);
  expect(h.holders).toHaveBeenCalledExactlyOnceWith(payload.repoPath, 'refs/heads/main');
  expect(h.git.mock.calls).toEqual([[payload.dir, ['symbolic-ref', '-q', 'HEAD']]]);
  expect(h.revParse).toHaveBeenCalledExactlyOnceWith(payload.dir, 'HEAD');
  // Strict: a chown that fails must throw, so the completion is not recorded over root-owned files.
  expect(h.handBack).toHaveBeenCalledExactlyOnceWith(payload.dir, payload.baseShaAfter, true);
  expect(h.handBack.mock.invocationCallOrder[0]).toBeLessThan(h.sync.mock.invocationCallOrder[0]!);
  expect(events.filter((e) => e.eventType === 'merge.left_committed_resynced')).toHaveLength(1);
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(false);
});
it.each([
  { kind: 'no', holders: [] },
  { kind: 'multiple', holders: [payload.repoPath, payload.dir] },
  { kind: 'unexpected', holders: ['/repo/other'] },
])('re-syncs without hand-back with $kind branch holders', async ({ holders }) => {
  h.holders.mockResolvedValue(holders);
  await run();
  expect(h.git).not.toHaveBeenCalled();
  expect(h.handBack).not.toHaveBeenCalled();
  expect(h.sync).toHaveBeenCalledExactlyOnceWith(db, 'r', payload.repoPath, 't');
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(false);
});
it('keeps recovery owed when the base worktree directory is unreadable', async () => {
  h.lstat.mockResolvedValueOnce({ kind: 'directory' }).mockRejectedValueOnce(new Error('EACCES'));
  await expect(run()).rejects.toThrow();
  expect(h.lstat).toHaveBeenCalledWith(payload.repoPath, '.haive/worktrees/main--base', {
    strict: true,
  });
  expect(h.handBack).not.toHaveBeenCalled();
  expect(h.sync).not.toHaveBeenCalled();
  expect(h.insert).not.toHaveBeenCalled();
  expect(h.release).toHaveBeenCalledTimes(1);
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(true);
});
it.each(['unreadable', 'branch read failed'])(
  'keeps recovery owed when the settled checkout cannot be verified (%s)',
  async (kind) => {
    if (kind === 'unreadable') h.holders.mockRejectedValueOnce(new Error('listing failed'));
    else h.git.mockResolvedValueOnce({ code: 128, stdout: '' });
    await expect(run()).rejects.toThrow(/pending/);
    expect(h.handBack).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.insert).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(true);
    await run();
    expect(h.handBack).toHaveBeenCalledExactlyOnceWith(payload.dir, payload.baseShaAfter, true);
    expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(false);
  },
);
it("re-syncs the plan under the Undo's own edit claim, which would otherwise refuse it as a foreign owner", async () => {
  let access: ReturnType<typeof planCheckoutAccess> | undefined;
  h.sync.mockImplementationOnce(async () => {
    access = planCheckoutAccess();
    return true;
  });
  await run();
  expect(access).toMatchObject({ mode: 'projection' });
  expect((access as { owner?: unknown }).owner).toBe(h.claim);
  // The scope ends with the re-sync: nothing after it inherits the claim.
  expect(planCheckoutAccess()).toEqual({ mode: 'projection' });
});
it('retries a failed hand-back before re-sync and keeps recovery owed meanwhile', async () => {
  h.handBack.mockRejectedValueOnce(new Error('hand-back failed'));
  await expect(run()).rejects.toThrow('hand-back failed');
  expect(h.sync).not.toHaveBeenCalled();
  expect(h.insert).not.toHaveBeenCalled();
  expect(h.release).toHaveBeenCalledTimes(1);
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(true);
  await run();
  expect(h.handBack).toHaveBeenCalledTimes(2);
  expect(h.handBack.mock.invocationCallOrder[1]).toBeLessThan(h.sync.mock.invocationCallOrder[0]!);
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(false);
});
it.each(['switched', 'detached', 'moved'])(
  're-syncs projections without handing back an unrelated %s checkout',
  async (kind) => {
    h.holders.mockResolvedValue([payload.repoPath]);
    if (kind === 'switched') h.git.mockResolvedValue({ code: 0, stdout: 'refs/heads/other' });
    else if (kind === 'detached') h.git.mockResolvedValue({ code: 1, stdout: '' });
    else h.revParse.mockResolvedValue('c'.repeat(40));
    await run();
    expect(h.git).toHaveBeenCalledExactlyOnceWith(payload.repoPath, ['symbolic-ref', '-q', 'HEAD']);
    expect(h.handBack).not.toHaveBeenCalled();
    expect(h.sync).toHaveBeenCalledTimes(1);
    expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(false);
  },
);
it('leaves recovery owed until re-sync returns true', async () => {
  h.sync.mockResolvedValueOnce(false);
  await expect(run()).rejects.toThrow(/re-sync/);
  expect(h.insert).not.toHaveBeenCalled();
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(true);
  await run();
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(false);
});
it('keeps recovery owed when writing completion fails and retries the journal', async () => {
  h.insert.mockRejectedValueOnce(new Error('journal unavailable'));
  await expect(run()).rejects.toThrow('journal unavailable');
  expect(leftCommittedMerges(events)[0]?.resyncOwed).toBe(true);
  await run();
  expect(events.filter((e) => e.eventType === 'merge.left_committed_resynced')).toHaveLength(1);
});
it('keeps recovery owed behind a live directory holder', async () => {
  h.holder = true;
  await expect(run()).rejects.toThrow(/pending/);
  expect(h.sync).not.toHaveBeenCalled();
  expect(h.insert).not.toHaveBeenCalled();
});
it("sets the project files aside under the Undo's own edit claim, which would otherwise refuse it as a foreign owner", async () => {
  const feature = payload.featureSha;
  events = [
    { eventType: 'task.cancel_finished', payload: {} },
    {
      eventType: 'merge.left_committed',
      payload: { ...payload, repoPath: payload.repoPath, mergeStage: 'feature' },
    },
  ];
  (db as unknown as { query: Record<string, unknown> }).query.taskSteps = {
    findFirst: async () => null,
  };
  h.holders.mockResolvedValue([payload.repoPath]);
  h.git.mockImplementation(async (_dir: string, args?: unknown) => {
    if (!Array.isArray(args)) return null;
    if (args[0] === 'rev-list')
      return {
        code: 0,
        stdout: `${payload.baseShaAfter} ${payload.baseShaBefore} ${feature}\n`,
        stderr: '',
      };
    if (args[0] === 'symbolic-ref') return { code: 0, stdout: 'refs/heads/main\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  });
  h.revParse.mockImplementation(async (_dir: string, spec: string) =>
    spec.startsWith('refs/haive/undo-left-merge/') ? null : payload.baseShaAfter,
  );
  let access: ReturnType<typeof planCheckoutAccess> | undefined;
  h.setAside.mockImplementationOnce(async () => {
    access = planCheckoutAccess();
    return { outcome: 'refused', reason: 'stop here' };
  });

  await run();

  expect(h.setAside).toHaveBeenCalledTimes(1);
  expect(access).toMatchObject({ mode: 'projection' });
  expect((access as { owner?: unknown }).owner).toBe(h.claim);
});
