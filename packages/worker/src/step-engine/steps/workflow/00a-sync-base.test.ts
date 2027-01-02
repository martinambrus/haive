import { extractFormDefaults, secretsService } from '@haive/shared';
import { sealGitBinding } from '../../../repo/git-binding.js';
import * as onboardingHelpers from '../onboarding/_helpers.js';
import * as gitMerge from '../../git-merge.js';
import { gitTemplate } from '../../../../test/support/git-template.js';
import { pendingMetadataControl } from '../../../../test/support/pending-metadata-control.js';
import { fixtureBase, networkGitArgs, httpOrigin } from '../../../../test/support/git-http.js';
import { execFile } from 'node:child_process';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import type { FormSchema } from '@haive/shared';
import * as gitPush from '../../../repo/git-push.js';
import * as gitExec from '../../../repo/git-exec.js';
import { onboardingPushStep } from '../onboarding/13-onboarding-push.js';
import { syncBaseStep } from './00a-sync-base.js';
import { resolveMergePhase } from '../../merge-resolver.js';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { claimFake } from '../../../../test/merge-dir-claim-fake.js';
import { StepSupersededError } from '../../step-ownership.js';
import { failGit } from '../../../../test/support/fake-git.js';

const projections = vi.hoisted(() => ({
  setAside: vi.fn(),
  resync: vi.fn(),
  resettle: vi.fn(),
  putBack: vi.fn(),
  restore: vi.fn(),
  seed: vi.fn(),
  metadata: vi.fn(),
}));
// What a merge section asked of the database, in order.
const trace = vi.hoisted(() => ({ order: [] as string[] }));
vi.mock('@haive/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/database')>()),
  lockRepositoryTasksKey: async () => {
    trace.order.push('lock');
  },
}));
vi.mock('../../../plan/mirror.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../plan/mirror.js')>()),
  seedPlanBaseFromCheckout: projections.seed,
}));
vi.mock('../../../project-state/set-aside.js', () => ({
  setAsideHaiveProjections: projections.setAside,
  resyncHaiveProjections: projections.resync,
  resyncWithKeptMetadata: projections.resettle,
  putBackProjections: projections.putBack,
  putBackAfterFailure: async (...args: unknown[]) => {
    await projections.putBack(...args.slice(0, 4));
    throw args[4];
  },
  recoverAfterMoveFailure: async (...args: unknown[]) => {
    await projections.putBack(...args.slice(0, 4));
    throw args[5];
  },
  restoreKeptMetadata: projections.metadata,
  restoreProjectionsInTx: projections.restore,
  MOVE_ATTEMPTS: 3,
}));
// As the root worker, which the hand-back after a move is for: every path reads as the worker's own,
// and a hand-back is recorded instead of made.
const handBack = vi.hoisted(() => ({ asRoot: false, chowned: [] as string[] }));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const real = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
      const info = await real.lstatNoFollow(...args);
      return handBack.asRoot && info ? { ...info, stats: { ...info.stats, uid: 0 } } : info;
    },
    chownNoFollow: async (...args: Parameters<typeof real.chownNoFollow>) => {
      if (handBack.asRoot) handBack.chowned.push(args[1]);
      else await real.chownNoFollow(...args);
    },
  };
});
vi.mock('../../merge-dir-claim.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../merge-dir-claim.js')>()),
  ...(await import('../../../../test/merge-dir-claim-fake.js')).mergeDirClaimOverrides(),
}));
const leftOpen = vi.hoisted(() => ({ takeKept: vi.fn() }));
vi.mock('../../left-open-merge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../left-open-merge.js')>()),
  relocateLeftOpenFixers: async () => null,
  noteAbortedByNext: async (_db: unknown, row: unknown) => row,
  takeLeftOpenKept: leftOpen.takeKept,
}));
// The real count, with the arguments it was asked with.
const holdingCalls = vi.hoisted(() => [] as unknown[][]);
vi.mock('../../../repo/refresh.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../repo/refresh.js')>();
  return {
    ...real,
    checkoutHoldingTasks: (...args: Parameters<typeof real.checkoutHoldingTasks>) => {
      holdingCalls.push(args);
      trace.order.push('fence');
      return real.checkoutHoldingTasks(...args);
    },
  };
});
beforeEach(() => {
  holdingCalls.length = 0;
  trace.order.length = 0;
  handBack.asRoot = false;
  handBack.chowned = [];
  claimFake.reset();
  projections.setAside.mockReset();
  projections.resync.mockReset();
  projections.resync.mockResolvedValue(true);
  projections.resettle.mockReset().mockImplementation(async (...args: unknown[]) => {
    const synced = await projections.resync(...args.slice(0, 3));
    if (synced) await projections.metadata(args[2], args[3]);
    return synced;
  });
  projections.metadata.mockReset();
  projections.putBack.mockReset();
  projections.restore.mockReset();
  projections.seed.mockReset();
  projections.seed.mockResolvedValue(undefined);
  projections.restore.mockImplementation(async () => {
    trace.order.push('restore');
    return { outcome: 'clean' };
  });
  leftOpen.takeKept.mockReset();
  leftOpen.takeKept.mockResolvedValue({});
});

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
async function git(dir: string, args: string[]): Promise<string> {
  args = networkGitArgs(args);
  const { stdout } = await exec('git', ['-c', 'gc.auto=0', ...args], { cwd: dir, env: GIT_ENV });
  return stdout.toString();
}
async function gitCode(dir: string, args: string[]): Promise<number> {
  try {
    await exec('git', ['-c', 'gc.auto=0', ...args], { cwd: dir, env: GIT_ENV });
    return 0;
  } catch (e) {
    return (e as { code?: number }).code ?? 1;
  }
}

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/** ctx whose db stubs the credential lookup detect does (no bound credential → a
 *  plain fetch, which works against an HTTP origin). */
function mkCtx(
  repoPath: string,
  repositoryId: string | null = null,
  otherCheckoutTasks: { id: string }[] = [],
): StepContext {
  const db = {
    transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    execute: async () => [{ ok: true }],
    query: {
      taskSteps: { findFirst: async () => ({ mergeResolveState: null }) },
      tasks: {
        findFirst: async () => ({ repositoryId }),
        findMany: async () => otherCheckoutTasks,
      },
      users: { findFirst: async () => ({ role: 'admin' }) },
      repositories: { findFirst: async () => null },
    },
  };
  return {
    repoPath,
    sandboxWorkdir: repoPath,
    userId: 'u1',
    taskId: 't1',
    taskStepId: 'step1',
    db,
    logger,
  } as unknown as StepContext;
}
function applyArgs(detected: unknown, formValues: Record<string, unknown>): never {
  return { detected, formValues, iteration: 0, previousIterations: [] } as never;
}

it('owner-role control: the step fetch passes its owner and refuses loopback before dialing', async () => {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  const run = vi.spyOn(gitExec, 'gitRun');
  const origin = vi.spyOn(gitPush, 'originGitRun');
  try {
    const ctx = mkCtx(local);
    const owner = vi
      .spyOn(ctx.db.query.users, 'findFirst')
      .mockResolvedValue({ role: 'user' } as never);
    const statsUrl = new URL('/__fixture_stats', httpOrigin(bare));
    const before = (await (await fetch(statsUrl)).json()) as { requests: number };
    const detected = await syncBaseStep.detect!(ctx);
    expect(detected).toMatchObject({ fetchOk: false });
    expect(owner).toHaveBeenCalledWith(expect.objectContaining({ columns: { role: true } }));
    expect(origin.mock.calls[0]![2]).toEqual({ db: ctx.db, userId: ctx.userId });
    expect(run.mock.calls.some(([, argv]) => argv.includes('fetch'))).toBe(false);
    expect(((await (await fetch(statsUrl)).json()) as { requests: number }).requests).toBe(
      before.requests,
    );
    owner.mockRestore();
  } finally {
    run.mockRestore();
    origin.mockRestore();
    for (const dir of [bare, seed, local])
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** A bare origin on `main` with one commit, plus a seed working clone to advance it. */
const originTemplate = gitTemplate(async (root) => {
  const bare = path.join(root, 'bare');
  const seed = path.join(root, 'seed');
  await mkdir(bare);
  await mkdir(seed);
  await git(bare, ['init', '--bare', '-b', 'main']);
  await git(seed, ['init', '-b', 'main']);
  const origin = httpOrigin(bare);
  await git(seed, ['remote', 'add', 'origin', origin]);
  await writeFile(path.join(seed, 'a.txt'), '1\n', 'utf8');
  await git(seed, ['add', '-A']);
  await git(seed, ['commit', '-m', 'c1']);
  await git(seed, ['push', '-u', 'origin', 'main']);
  return origin;
}, fixtureBase);
async function seedOrigin(): Promise<{ bare: string; seed: string }> {
  const { dir: root, data: oldOrigin } = await originTemplate.copy();
  const bare = path.join(root, 'bare');
  const seed = path.join(root, 'seed');
  const config = path.join(seed, '.git', 'config');
  await writeFile(config, (await readFile(config, 'utf8')).replace(oldOrigin, httpOrigin(bare)));
  return { bare, seed };
}
async function cloneLocal(bare: string): Promise<string> {
  const local = await mkdtemp(path.join(fixtureBase, 'sync-local-'));
  await git(local, ['clone', httpOrigin(bare), '.']);
  return local;
}
async function advanceOrigin(seed: string, file: string): Promise<void> {
  await writeFile(path.join(seed, file), 'x\n', 'utf8');
  await git(seed, ['add', '-A']);
  await git(seed, ['commit', '-m', `add ${file}`]);
  await git(seed, ['push', 'origin', 'main']);
}

describe('00a-sync-base detect + apply (real git)', () => {
  it('behind origin → detect counts it; apply fast-forwards the local base', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare); // local at c1
    await advanceOrigin(seed, 'b.txt'); // origin at c2
    try {
      const ctx = mkCtx(local);
      const d = await syncBaseStep.detect!(ctx);
      expect(d.hasOrigin).toBe(true);
      expect(d.fetchOk).toBe(true);
      expect(d.behindBy).toBe(1);
      expect(d.diverged).toBe(false);
      // Shape resolveMergePhase reads (merge origin/<base> into <base>).
      expect(d.branchName).toBe('origin/main');
      expect(d.baseBranch).toBe('main');
      expect(d.parentBranch).toBe('main');

      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: true, base: 'main', strategy: 'ff' });
      expect(await gitCode(local, ['show', 'main:b.txt'])).toBe(0); // ff brought c2 in
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('sets Haive projections aside before the fast-forward and re-syncs after it', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const head = async () => (await git(local, ['rev-parse', 'HEAD'])).trim();
      const before = await head();
      let atAside: string | null = null;
      let atResync: string | null = null;
      projections.setAside.mockImplementation(async () => {
        atAside = await head();
        return { outcome: 'set-aside', paths: [], kept: new Map() };
      });
      projections.resync.mockImplementation(async () => {
        atResync = await head();
      });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: true, strategy: 'ff' });
      expect(projections.setAside).toHaveBeenCalledWith(
        ctx.db,
        'repo-1',
        local,
        expect.any(Function),
        { restore: expect.any(Function), putBack: expect.any(Function) },
      );
      expect(atAside).toBe(before);
      expect(projections.resync).toHaveBeenCalledWith(ctx.db, 'repo-1', local);
      expect(atResync).not.toBe(before);
      expect(atResync).toBe(await head());
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a failed read of HEAD before the move leaves the base where it is, unclaimed and not set aside', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    let shim: Awaited<ReturnType<typeof failGit>> | null = null;
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      claimFake.claims.set(local, { taskId: 't1', stepId: 'step1', title: '' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      shim = await failGit(['rev-parse', 'HEAD']);
      await expect(syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }))).rejects.toThrow(
        /^git rev-parse HEAD failed in /,
      );
      await shim.restore();
      shim = null;
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
      expect(projections.setAside).not.toHaveBeenCalled();
      expect(claimFake.claims.has(local)).toBe(false);
    } finally {
      await shim?.restore();
      claimFake.reset();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('hands what the fast-forward wrote to the sandbox user, as the root worker', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await mkdir(path.join(seed, 'dir', 'sub'), { recursive: true });
    await writeFile(path.join(seed, 'dir', 'sub', 'c.txt'), 'c\n', 'utf8');
    await advanceOrigin(seed, 'b.txt');
    const asRoot = vi.spyOn(process, 'getuid').mockReturnValue(0);
    try {
      handBack.asRoot = true;
      const ctx = mkCtx(local);
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: true, base: 'main', strategy: 'ff' });
      expect([...handBack.chowned].sort()).toEqual(['b.txt', 'dir', 'dir/sub', 'dir/sub/c.txt']);
    } finally {
      asRoot.mockRestore();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('seeds the plan base from the checkout before the set-aside and the fast-forward', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      let atSeed: string | null = null;
      projections.seed.mockImplementation(async () => {
        atSeed = (await git(local, ['rev-parse', 'HEAD'])).trim();
      });
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: true, strategy: 'ff' });
      expect(projections.seed).toHaveBeenCalledWith(ctx.db, 'repo-1', local);
      expect(atSeed).toBe(before);
      expect(projections.seed.mock.invocationCallOrder[0]).toBeLessThan(
        projections.setAside.mock.invocationCallOrder[0]!,
      );
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a plan base that cannot be seeded leaves the base where it is', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.seed.mockRejectedValue(new Error('plan.json unreadable'));
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, strategy: 'skipped' });
      expect(out.reason).toContain('plan.json unreadable');
      expect(projections.setAside).not.toHaveBeenCalled();
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('another task working in the checkout holds the set-aside, and the base is not moved', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'held', holding: 1 });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, strategy: 'skipped' });
      expect(out.reason).toContain('working in this checkout');
      expect(typeof projections.setAside.mock.calls[0]?.[3]).toBe('function');
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a task that starts working in the checkout before the move holds the fast-forward', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      const ctx = mkCtx(local, 'repo-1', [{ id: 'other' }]);
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, strategy: 'skipped' });
      expect(out.reason).toContain('working in this checkout');
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('another task merging in this checkout holds the fast-forward, and the base is not moved', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      claimFake.claims.set(local, { taskId: 'cleanup-task', stepId: 'step-12', title: 'cleanup' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, strategy: 'skipped' });
      expect(out.reason).toContain('is merging in this checkout');
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
    } finally {
      claimFake.reset();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a task cancelled during the set-aside is refused before the move, and the files go back', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockImplementation(async () => {
        claimFake.fenced = true;
        return { outcome: 'set-aside', paths: [], kept: new Map([['p', { index: null }]]) };
      });
      projections.restore.mockResolvedValue({ outcome: 'clean' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      await expect(syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }))).rejects.toThrow(
        StepSupersededError,
      );
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
      expect(projections.putBack).toHaveBeenCalledTimes(1);
    } finally {
      claimFake.reset();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a claim release that fails after a moved base fails the step rather than leaving the claim', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      projections.restore.mockResolvedValue({ outcome: 'clean' });
      claimFake.releaseError = new Error('connection lost');
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      await expect(syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }))).rejects.toThrow(
        'connection lost',
      );
    } finally {
      claimFake.reset();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a claim the step left behind is released even when the base needs no move', async () => {
    const { bare } = await seedOrigin();
    const local = await cloneLocal(bare);
    try {
      claimFake.claims.set(local, { taskId: 't1', stepId: 'step1', title: '' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ strategy: 'noop' });
      expect(claimFake.claims.has(local)).toBe(false);
    } finally {
      claimFake.reset();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a projection file Haive did not write refuses the fast-forward, naming the file', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({
        outcome: 'refused',
        file: '.haive-data/state/project/render.json',
        reason: '.haive-data/state/project/render.json holds changes Haive did not write',
      });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, strategy: 'skipped' });
      expect(out.reason).toContain('.haive-data/state/project/render.json');
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
      expect(projections.resync).not.toHaveBeenCalled();
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a file the restore under the locks refuses stops the fast-forward, naming the file', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      projections.restore.mockResolvedValue({
        outcome: 'refused',
        file: '.haive-data/state/project/render.json',
        reason: '.haive-data/state/project/render.json holds changes Haive did not write',
      });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, strategy: 'skipped' });
      expect(out.reason).toContain('.haive-data/state/project/render.json');
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a file found rewritten under the locks sets aside again, then the fast-forward lands', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      projections.setAside.mockResolvedValue({ outcome: 'set-aside', paths: [], kept: new Map() });
      projections.restore.mockResolvedValueOnce({ outcome: 'retry' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: true, strategy: 'ff' });
      expect(projections.setAside).toHaveBeenCalledTimes(2);
      expect(projections.restore).toHaveBeenCalledTimes(2);
      expect(projections.resync).toHaveBeenCalledTimes(1);
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a file rewritten on every attempt stops the fast-forward unmoved after three', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'b.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'set-aside', paths: [], kept: new Map() });
      projections.restore.mockResolvedValue({ outcome: 'retry' });
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, strategy: 'skipped' });
      expect(out.reason).toContain('kept changing');
      expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(before);
      expect(projections.setAside).toHaveBeenCalledTimes(3);
      expect(projections.putBack).toHaveBeenCalledTimes(1);
      expect(projections.resync).not.toHaveBeenCalled();
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a direct base fetch updates the branch and its tracking ref without setting files aside', async () => {
    const { bare, seed } = await seedOrigin();
    await git(seed, ['checkout', '-b', 'dev']);
    await git(seed, ['push', 'origin', 'dev']);
    const local = await cloneLocal(bare);
    await git(local, ['branch', 'dev', 'origin/dev']);
    await writeFile(path.join(seed, 'dev.txt'), 'x\n', 'utf8');
    await git(seed, ['add', '-A']);
    await git(seed, ['commit', '-m', 'dev work']);
    await git(seed, ['push', 'origin', 'dev']);
    try {
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'dev' }));
      expect(out).toMatchObject({ synced: true, base: 'dev', strategy: 'ff' });
      const tip = await git(seed, ['rev-parse', 'HEAD']);
      expect(await git(local, ['rev-parse', 'dev'])).toBe(tip);
      expect(await git(local, ['rev-parse', 'refs/remotes/origin/dev'])).toBe(tip);
      expect(projections.setAside).not.toHaveBeenCalled();
      expect(projections.resync).not.toHaveBeenCalled();
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('up to date with origin → noop', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    try {
      const ctx = mkCtx(local);
      const d = await syncBaseStep.detect!(ctx);
      expect(d.behindBy).toBe(0);
      expect(d.diverged).toBe(false);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: true, strategy: 'noop' });
      expect(d.compareError).toBeNull();
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a commit count that fails after a good fetch → skipped, never noop', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    const shim = await failGit([
      'rev-list',
      '--count',
      'refs/heads/main..refs/remotes/origin/main',
    ]);
    try {
      const ctx = mkCtx(local);
      const d = await syncBaseStep.detect!(ctx);
      expect(d.fetchOk).toBe(true);
      expect(d.compareError).toContain('simulated failure');
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, base: 'main', strategy: 'skipped' });
      expect(out.reason).toContain('could not compare main with origin/main');
    } finally {
      await shim.restore();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a failed commit count does not skip a base the user typed instead', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    const shim = await failGit([
      'rev-list',
      '--count',
      'refs/heads/main..refs/remotes/origin/main',
    ]);
    try {
      await git(local, ['branch', 'other']);
      const ctx = mkCtx(local);
      const d = await syncBaseStep.detect!(ctx);
      expect(d.fetchOk).toBe(true);
      expect(d.compareError).toContain('simulated failure');
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'other' }));
      expect(out.reason ?? '').not.toContain('could not compare');
    } finally {
      await shim.restore();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('up to date on the current branch → re-syncs Haive projections, since a fast-forward may have landed unrecorded', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    try {
      const ctx = mkCtx(local, 'repo-1');
      const d = await syncBaseStep.detect!(ctx);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: true, strategy: 'noop' });
      expect(projections.setAside).not.toHaveBeenCalled();
      expect(projections.resync).toHaveBeenCalledWith(ctx.db, 'repo-1', local);
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('no origin remote → skipped, base still recorded for 01', async () => {
    const local = await mkdtemp(path.join(fixtureBase, 'sync-noremote-'));
    await git(local, ['init', '-b', 'main']);
    await writeFile(path.join(local, 'a.txt'), '1\n', 'utf8');
    await git(local, ['add', '-A']);
    await git(local, ['commit', '-m', 'c1']);
    try {
      const ctx = mkCtx(local);
      const d = await syncBaseStep.detect!(ctx);
      expect(d.hasOrigin).toBe(false);
      const out = await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }));
      expect(out).toMatchObject({ synced: false, base: 'main', strategy: 'skipped' });
    } finally {
      await rm(local, { recursive: true, force: true });
    }
  });

  describe('an origin git cannot read', () => {
    // A bad fetch refspec makes `git remote get-url origin` exit 128 while rev-parse, status and branch still work.
    async function unreadableOriginCheckout(): Promise<{ local: string; bare: string }> {
      const bare = await mkdtemp(path.join(fixtureBase, 'sync-unreadable-bare-'));
      await git(bare, ['init', '--bare', '-b', 'main']);
      const local = await mkdtemp(path.join(fixtureBase, 'sync-unreadable-'));
      await git(local, ['init', '-b', 'main']);
      await git(local, ['config', 'gc.auto', '0']);
      await writeFile(path.join(local, 'a.txt'), '1\n', 'utf8');
      await git(local, ['add', '-A']);
      await git(local, ['commit', '-m', 'c1']);
      await git(local, ['remote', 'add', 'origin', httpOrigin(bare)]);
      await git(local, ['config', '--add', 'remote.origin.fetch', ':::bad']);
      return { local, bare };
    }

    it('detect rejects with the failure instead of reporting no origin', async () => {
      const { local, bare } = await unreadableOriginCheckout();
      try {
        expect(await gitCode(local, ['remote', 'get-url', 'origin'])).toBe(128);
        await expect(syncBaseStep.detect!(mkCtx(local))).rejects.toThrow(
          /git remote get-url origin failed in /,
        );
      } finally {
        await rm(bare, { recursive: true, force: true, maxRetries: 5 });
        await rm(local, { recursive: true, force: true });
      }
    });

    it('detect reports the origin once the refspec is repaired', async () => {
      const { local, bare } = await unreadableOriginCheckout();
      try {
        await git(local, ['config', '--unset-all', 'remote.origin.fetch']);
        await git(local, [
          'config',
          '--add',
          'remote.origin.fetch',
          '+refs/heads/*:refs/remotes/origin/*',
        ]);
        const d = await syncBaseStep.detect!(mkCtx(local));
        expect(d.hasOrigin).toBe(true);
      } finally {
        await rm(bare, { recursive: true, force: true, maxRetries: 5 });
        await rm(local, { recursive: true, force: true });
      }
    });
  });
});

// In-memory db backing merge_resolve_state for the divergence merge (mirrors the
// 12-worktree-cleanup test's stub, trimmed to the clean-merge path).
function makeMergeDb(
  repositoryId: string | null = null,
  initial: unknown = null,
  otherCheckoutTasks: { id: string }[] = [],
) {
  let mergeState: unknown = initial;
  let errorMessage: string | null = null;
  const taskQueries: unknown[] = [];
  const setPatch = (patch: Record<string, unknown>) => {
    if ('mergeResolveState' in patch) mergeState = patch.mergeResolveState;
    if ('errorMessage' in patch) errorMessage = (patch.errorMessage as string | null) ?? null;
  };
  const db = {
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    // resolveGitEnv walks tasks -> repositories before users; an unlinked task means
    // the merge commit uses merge-resolver's FALLBACK_GIT_IDENTITY, as before.
    query: {
      tasks: {
        findFirst: async () => ({ repositoryId }),
        findMany: async (query: unknown) => {
          taskQueries.push(query);
          return otherCheckoutTasks;
        },
      },
      repositories: { findFirst: async () => undefined },
      users: {
        findFirst: async (opts: { columns?: { role?: boolean } }) =>
          opts?.columns?.role ? { role: 'admin' } : undefined,
      },
      taskSteps: { findFirst: async () => ({ mergeResolveState: mergeState }) },
    },
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            setPatch(patch);
            return [{ id: 'step1', status: 'running', errorMessage }];
          },
          then: (resolve: (v: unknown) => void) => {
            setPatch(patch);
            resolve(undefined);
          },
        }),
      }),
    }),
  };
  return {
    db,
    taskQueries,
    getState: () =>
      mergeState as { merged?: boolean; phase?: string; keptMetadata?: unknown } | null,
  };
}

const KEPT_FILE = '.haive-data/state/project/render.json';

/** A clean divergence merge over a set-aside that kept `KEPT_FILE`'s owner and mode, with a re-sync answering `synced`: the state it ends in. */
async function mergeOverKeptFile(synced: boolean) {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  await writeFile(path.join(local, 'local.txt'), 'L\n', 'utf8');
  await git(local, ['add', '-A']);
  await git(local, ['commit', '-m', 'local work']);
  await advanceOrigin(seed, 'origin.txt');
  try {
    const kept = { bytes: Buffer.from('{}\n'), index: null, mode: 0o600, untracked: true };
    projections.setAside.mockResolvedValue({
      outcome: 'set-aside',
      paths: [KEPT_FILE],
      kept: new Map([[KEPT_FILE, { ...kept, owner: { uid: 0, gid: 0 } }]]),
    });
    projections.resync.mockResolvedValue(synced);
    const d = await syncBaseStep.detect!(mkCtx(local));
    const h = makeMergeDb('repo-1');
    const step = syncBaseStep as unknown as StepDefinition;
    const current = {
      id: 'step1',
      detectOutput: d,
      formValues: { base: 'main', syncAction: 'merge' },
      mergeResolveState: null,
      status: 'running',
    } as never;
    const params = {
      db: h.db,
      taskId: 't1',
      userId: 'u1',
      repoPath: '',
      workspacePath: '',
      cliProviderId: null,
      ignoreSavedStepClis: false,
      stepDef: step,
    } as never;
    const pass = resolveMergePhase(h.db as never, step, current, mkCtx(local), params);
    expect((await pass).resolved).toBe(true);
    expect(projections.resync).toHaveBeenCalledWith(h.db, 'repo-1', local);
    expect(projections.metadata).not.toHaveBeenCalled();
    return h.getState();
  } finally {
    await rm(bare, { recursive: true, force: true, maxRetries: 5 });
    await rm(seed, { recursive: true, force: true });
    await rm(local, { recursive: true, force: true });
  }
}

describe('00a-sync-base divergence (real git + merge phase)', () => {
  it('diverged → the merge phase seeds the plan base from the checkout before it merges', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await writeFile(path.join(local, 'local.txt'), 'L\n', 'utf8');
    await git(local, ['add', '-A']);
    await git(local, ['commit', '-m', 'local work']);
    await advanceOrigin(seed, 'origin.txt');
    try {
      const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
      let atSeed: string | null = null;
      projections.seed.mockImplementation(async () => {
        atSeed = (await git(local, ['rev-parse', 'HEAD'])).trim();
      });
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      const d = await syncBaseStep.detect!(mkCtx(local));
      const h = makeMergeDb('repo-1');
      const step = syncBaseStep as unknown as StepDefinition;
      const current = {
        id: 'step1',
        detectOutput: d,
        formValues: { base: 'main', syncAction: 'merge' },
        mergeResolveState: null,
        status: 'running',
      } as never;
      const params = {
        db: h.db,
        taskId: 't1',
        userId: 'u1',
        repoPath: '',
        workspacePath: '',
        cliProviderId: null,
        ignoreSavedStepClis: false,
        stepDef: step,
      } as never;
      const merge = await resolveMergePhase(h.db as never, step, current, mkCtx(local), params);
      expect(merge.resolved).toBe(true);
      expect(projections.seed).toHaveBeenCalledWith(h.db, 'repo-1', local);
      expect(atSeed).toBe(before);
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('diverged → the reused merge phase merges origin/main into main (clean)', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    // local diverges with its own commit on main...
    await writeFile(path.join(local, 'local.txt'), 'L\n', 'utf8');
    await git(local, ['add', '-A']);
    await git(local, ['commit', '-m', 'local work']);
    // ...while origin advances on a different file → genuine divergence, clean merge.
    await advanceOrigin(seed, 'origin.txt');
    try {
      await git(local, ['tag', 'main', 'HEAD~1']);
      await git(local, ['tag', 'origin/main', 'HEAD']);
      const ctx = mkCtx(local);
      const d = await syncBaseStep.detect!(ctx);
      expect(d).toMatchObject({
        baseBranch: 'main',
        parentBranch: 'main',
        diverged: true,
        aheadBy: 1,
        behindBy: 1,
      });

      const h = makeMergeDb();
      const step = syncBaseStep as unknown as StepDefinition;
      const current = {
        id: 'step1',
        detectOutput: d,
        formValues: { base: 'main', syncAction: 'merge' },
        mergeResolveState: null,
        status: 'running',
      } as never;
      const params = {
        db: h.db,
        taskId: 't1',
        userId: 'u1',
        repoPath: '',
        workspacePath: '',
        cliProviderId: null,
        ignoreSavedStepClis: false,
        stepDef: step,
      } as never;
      const merge = await resolveMergePhase(h.db as never, step, current, mkCtx(local), params);
      expect(merge.resolved).toBe(true);
      expect(h.getState()?.merged).toBe(true);
      // Both sides are now on local main.
      expect(await gitCode(local, ['show', 'refs/heads/main:origin.txt'])).toBe(0);
      expect(await gitCode(local, ['show', 'refs/heads/main:local.txt'])).toBe(0);

      const out = await syncBaseStep.apply(
        ctx,
        applyArgs(d, { base: 'main', syncAction: 'merge' }),
      );
      expect(out).toMatchObject({ synced: true, strategy: 'merge' });
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });

  it('a merge that lands past a re-sync restores the owner and mode its set-aside kept, and drops the record', async () => {
    const state = await mergeOverKeptFile(true);
    expect(state).toMatchObject({ phase: 'done', merged: true });
    expect(state?.keptMetadata).toBeUndefined();
  });

  it('a merge that lands past a failed re-sync keeps its metadata durably after completion', async () => {
    const state = await mergeOverKeptFile(false);
    expect(state).toMatchObject({ phase: 'done', merged: true });
    expect(state?.keptMetadata).toEqual({
      [KEPT_FILE]: { owner: { uid: 0, gid: 0 }, mode: 0o600 },
    });
  });
});

const STALE_KEPT = { [KEPT_FILE]: { mode: 0o600 } };

/** A diverged checkout with another ref's merge left open in it, and a pass in `phase` that dies
 *  right after clearing that merge: what the step saved, and whether that merge was still open when
 *  what its task kept was taken. */
async function clearStaleMergeThenDie(phase: 'pending' | 'resolving') {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  await git(local, ['checkout', '-b', 'other']);
  await writeFile(path.join(local, 'conflict.txt'), 'other\n', 'utf8');
  await git(local, ['add', '-A']);
  await git(local, ['commit', '-m', 'other side']);
  await git(local, ['checkout', 'main']);
  await writeFile(path.join(local, 'conflict.txt'), 'main\n', 'utf8');
  await git(local, ['add', '-A']);
  await git(local, ['commit', '-m', 'local work']);
  await advanceOrigin(seed, 'origin.txt');
  try {
    const d = await syncBaseStep.detect!(mkCtx(local));
    expect(await gitCode(local, ['merge', 'other'])).not.toBe(0);
    const staleHead = (await git(local, ['rev-parse', 'MERGE_HEAD'])).trim();
    let takenWhileOpen = false;
    leftOpen.takeKept.mockImplementation(
      async (
        _db: unknown,
        _taskId: string,
        dir: string,
        open: { mergeHead: string },
        save: (kept: unknown) => Promise<void>,
      ) => {
        const head = (await git(dir, ['rev-parse', 'MERGE_HEAD'])).trim();
        takenWhileOpen = open.mergeHead === staleHead && head === staleHead;
        await save(STALE_KEPT);
        return STALE_KEPT;
      },
    );
    projections.restore.mockRejectedValue(new Error('worker died'));
    const resolving =
      phase === 'resolving'
        ? {
            mode: 'same-branch',
            phase: 'resolving',
            baseBranch: 'main',
            featureBranch: 'origin/main',
            mergeDir: local,
            sandboxMergeDir: local,
            fixInvocationId: null,
            conflictRetries: 0,
            pendingQuestion: null,
            pushAfterMerge: false,
            squashAfterMerge: false,
            merged: false,
            skipReason: null,
            pushed: false,
            mergeStage: 'feature',
            baseSyncRounds: 0,
          }
        : null;
    if (resolving) claimFake.claims.set(local, { taskId: 't1', stepId: 'step1', title: '' });
    const h = makeMergeDb('repo-1', resolving);
    const step = syncBaseStep as unknown as StepDefinition;
    const current = {
      id: 'step1',
      detectOutput: d,
      formValues: { base: 'main', syncAction: 'merge' },
      mergeResolveState: resolving,
      status: 'running',
    } as never;
    const params = {
      db: h.db,
      taskId: 't1',
      userId: 'u1',
      repoPath: '',
      workspacePath: '',
      cliProviderId: null,
      ignoreSavedStepClis: false,
      stepDef: step,
      providers: [{}],
      deps: {},
    } as never;
    await expect(
      resolveMergePhase(h.db as never, step, current, mkCtx(local), params),
    ).rejects.toThrow('worker died');
    const staleGone = (await gitCode(local, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) !== 0;
    return { takenWhileOpen, staleGone, state: h.getState() };
  } finally {
    await rm(bare, { recursive: true, force: true, maxRetries: 5 });
    await rm(seed, { recursive: true, force: true });
    await rm(local, { recursive: true, force: true });
  }
}

describe('a merge a cancelled task left open in the checkout', () => {
  it.each(['pending', 'resolving'] as const)(
    'has what that task kept saved into this step before it is aborted (%s)',
    async (phase) => {
      const out = await clearStaleMergeThenDie(phase);
      expect(out.staleGone).toBe(true);
      expect(out.takenWhileOpen).toBe(true);
      expect(out.state?.keptMetadata).toEqual(STALE_KEPT);
    },
  );
});

const HELD_ONE =
  '1 other task is working in this checkout; nothing was merged. Retry this step once it finishes.';
const HELD_TWO =
  '2 other tasks are working in this checkout; nothing was merged. Retry this step once they finish.';

/** A checkout whose main has diverged from origin's: a commit here, another there. */
async function divergedCheckout() {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  await writeFile(path.join(local, 'local.txt'), 'L\n', 'utf8');
  await git(local, ['add', '-A']);
  await git(local, ['commit', '-m', 'local work']);
  await advanceOrigin(seed, 'origin.txt');
  return {
    local,
    cleanup: async () => {
      for (const dir of [bare, seed, local]) await rm(dir, { recursive: true, force: true });
    },
  };
}

/** A checkout whose main and origin's both rewrote a.txt: merging origin in stops on a conflict. */
async function conflictingCheckout() {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  await writeFile(path.join(local, 'a.txt'), 'local\n', 'utf8');
  await git(local, ['add', '-A']);
  await git(local, ['commit', '-m', 'local edit']);
  await writeFile(path.join(seed, 'a.txt'), 'origin\n', 'utf8');
  await git(seed, ['add', '-A']);
  await git(seed, ['commit', '-m', 'origin edit']);
  await git(seed, ['push', 'origin', 'main']);
  return {
    local,
    cleanup: async () => {
      for (const dir of [bare, seed, local]) await rm(dir, { recursive: true, force: true });
    },
  };
}

const resolvingIn = async (dir: string) => ({
  incomingSha: (await git(dir, ['rev-parse', 'refs/remotes/origin/main'])).trim(),
  baseShaBefore: (await git(dir, ['rev-parse', 'refs/heads/main'])).trim(),
  mode: 'same-branch',
  phase: 'resolving',
  baseBranch: 'main',
  featureBranch: 'origin/main',
  mergeDir: dir,
  sandboxMergeDir: dir,
  fixInvocationId: null,
  conflictRetries: 0,
  pendingQuestion: null,
  pushAfterMerge: false,
  squashAfterMerge: false,
  merged: false,
  skipReason: null,
  pushed: false,
  mergeStage: 'feature',
  baseSyncRounds: 0,
});

/** The merge phase of 00a over `local`, for a task whose repository has `others` working in the checkout itself. */
async function mergePhaseBeside(
  local: string,
  others: { id: string }[],
  phase: 'pending' | 'resolving' = 'pending',
  withProviders = true,
  formValues = { base: 'main', syncAction: 'merge' },
) {
  const state = phase === 'resolving' ? await resolvingIn(local) : null;
  const d = await syncBaseStep.detect!(mkCtx(local));
  if (state) claimFake.claims.set(local, { taskId: 't1', stepId: 'step1', title: '' });
  const h = makeMergeDb('repo-1', state, others);
  const step = syncBaseStep as unknown as StepDefinition;
  const current = {
    id: 'step1',
    detectOutput: d,
    formValues,
    mergeResolveState: state,
    status: 'running',
  } as never;
  const params = {
    db: h.db,
    taskId: 't1',
    userId: 'u1',
    repoPath: '',
    workspacePath: '',
    cliProviderId: null,
    ignoreSavedStepClis: false,
    stepDef: step,
    providers: withProviders ? [{}] : undefined,
    deps: withProviders ? {} : undefined,
  } as never;
  const out = await resolveMergePhase(h.db as never, step, current, mkCtx(local), params);
  const why = out.resolved
    ? ''
    : out.result.status === 'failed'
      ? out.result.error
      : out.result.status;
  return { out, why, h, detected: d };
}

/** `setAsideHaiveProjections` as the real one treats its fence: held while it counts anyone, else the file set aside. */
function asideReadingFence(afterRead?: (call: number) => void) {
  let calls = 0;
  projections.setAside.mockImplementation(
    async (db: unknown, _id: string, _dir: string, fence?: (conn: unknown) => Promise<number>) => {
      const holding = fence ? await fence(db) : 0;
      afterRead?.((calls += 1));
      return holding > 0
        ? { outcome: 'held', holding }
        : {
            outcome: 'set-aside',
            paths: [KEPT_FILE],
            kept: new Map([[KEPT_FILE, { index: null }]]),
          };
    },
  );
}

/** Nothing in the checkout moved: HEAD, the merge state and the working tree are as they were. */
async function expectUntouched(local: string, head: string) {
  expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(head);
  expect(await gitCode(local, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).not.toBe(0);
  expect(await git(local, ['status', '--porcelain'])).toBe('');
}

it('halts the sync resolver on re-entry with the original detection on develop and finishes back on main', async () => {
  const { local, cleanup } = await conflictingCheckout();
  try {
    const ctx = mkCtx(local);
    const step = syncBaseStep as unknown as StepDefinition;
    const detectOutput = await syncBaseStep.detect!(ctx);
    const formValues = { base: 'main', syncAction: 'merge' };
    const exhausted = { ...(await resolvingIn(local)), conflictRetries: 4 };
    const h = makeMergeDb(null, exhausted);
    const run = (mergeResolveState: unknown) =>
      resolveMergePhase(
        h.db as never,
        step,
        { id: 'step1', status: 'running', detectOutput, formValues, mergeResolveState } as never,
        ctx,
        { db: h.db, taskId: 't1', stepDef: step, providers: [{}], deps: {} } as never,
      );
    expect(await gitCode(local, ['merge', '--no-ff', exhausted.incomingSha])).toBe(1);
    const aborted = await run(exhausted);
    expect(aborted).toMatchObject({
      result: { status: 'failed', error: expect.stringContaining('exhausted') },
    });
    expect(aborted).toMatchObject({
      result: { error: expect.stringContaining('use "Retry"') },
    });
    expect(aborted).toMatchObject({
      result: { error: expect.not.stringContaining(exhausted.incomingSha) },
    });

    // Reverting the conflicting edit leaves a clean merge available on either branch.
    await git(local, ['revert', '--no-edit', 'HEAD']);
    await git(local, ['switch', '-c', 'develop']);
    const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
    const retry = { ...exhausted, conflictRetries: 0 };
    await h.db.update().set({ mergeResolveState: retry }).where();
    const halted = await run(retry);
    await expectUntouched(local, before);
    expect(halted).toMatchObject({
      result: { status: 'failed', error: expect.stringMatching(/develop.*check out main.*Retry/i) },
    });
    expect(claimFake.claims.has(local)).toBe(false);

    await git(local, ['switch', 'main']);
    expect((await run(h.getState())).resolved).toBe(true);
    expect(h.getState()).toMatchObject({ phase: 'done', merged: true });
    expect((await git(local, ['rev-parse', 'develop'])).trim()).toBe(before);
    expect(await git(local, ['show', 'main:a.txt'])).toBe('origin\n');
  } finally {
    await cleanup();
  }
});

it.each(['unchanged', 'changed'])('step 13 push with pushurl %s after approval', async (url) => {
  const { bare, seed } = await seedOrigin();
  const key = vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue('ab'.repeat(32));
  const previous = vi.spyOn(onboardingHelpers, 'loadPreviousStepOutput');
  try {
    await git(seed, ['commit', '--allow-empty', '-m', 'onboard']);
    const ctx = mkCtx(seed);
    const originBinding = await sealGitBinding(httpOrigin(bare));
    previous.mockResolvedValue({
      id: 'previous',
      stepId: '12-post-onboarding',
      status: 'done',
      round: 0,
      detect: { originUrl: 'http: [withheld]', originBinding },
      output: { pushRequested: true },
      iterations: [],
    });
    const detectOutput = await onboardingPushStep.detect!(ctx);
    expect(previous).toHaveBeenCalledWith(ctx.db, ctx.taskId, '12-post-onboarding');
    expect(detectOutput).toMatchObject({ ready: true, approval: { originBinding } });
    const other = path.join(path.dirname(seed), 'other.git');
    if (url === 'changed') {
      await git(seed, ['init', '--bare', '-b', 'main', other]);
      await git(seed, ['config', 'remote.origin.pushurl', httpOrigin(other)]);
    }
    const formValues = extractFormDefaults((await onboardingPushStep.form!(ctx, detectOutput))!);
    const { db } = makeMergeDb();
    const step = onboardingPushStep as unknown as StepDefinition;
    const result = await resolveMergePhase(
      db as never,
      step,
      {
        id: 'step1',
        status: 'running',
        detectOutput,
        formValues,
        mergeResolveState: null,
      } as never,
      ctx,
      { db, taskId: 't1', stepDef: step } as never,
    );
    if (url === 'changed') {
      expect(result).toMatchObject({
        resolved: false,
        result: {
          status: 'failed',
          error: expect.stringMatching(
            /origin does not match what you approved in step 12.*commit.*local branch `main`.*Repositories page.*push.*by hand/i,
          ),
        },
      });
      expect(result).toMatchObject({ result: { error: expect.not.stringMatching(/retry/i) } });
      expect(await git(other, ['for-each-ref'])).toBe('');
    } else {
      expect(result).toMatchObject({ resolved: true });
      expect(await git(bare, ['rev-parse', 'main'])).toBe(await git(seed, ['rev-parse', 'HEAD']));
    }
  } finally {
    previous.mockRestore();
    key.mockRestore();
    await rm(path.dirname(seed), { recursive: true, force: true });
  }
});

it('keeps the onboarding claim after origin advances even with no fixer baseline', async () => {
  const { local, cleanup } = await conflictingCheckout();
  try {
    await git(local, ['fetch', 'origin']);
    const { db, getState } = makeMergeDb();
    const step = onboardingPushStep as unknown as StepDefinition;
    const run = (mergeResolveState: unknown) =>
      resolveMergePhase(
        db as never,
        step,
        {
          id: 'step1',
          status: 'running',
          detectOutput: { branchName: 'origin/main', baseBranch: 'main', parentBranch: 'main' },
          formValues: { pushBase: true },
          mergeResolveState,
        } as never,
        mkCtx(local),
        { db, taskId: 't1', stepDef: step } as never,
      );
    expect(await run(null)).toMatchObject({
      result: { status: 'failed', error: expect.stringContaining('requires a CLI provider') },
    });
    const state = { ...getState(), fixBaseline: null };
    expect(await gitCode(local, ['merge', '--no-ff', 'origin/main'])).toBe(1);
    await git(local, ['checkout', '--theirs', 'a.txt']);
    await git(local, ['commit', '-am', 'resolved']);
    // Another fetch can move the tracking ref before the resolver records the landing.
    const next = (
      await git(local, ['commit-tree', 'origin/main^{tree}', '-p', 'origin/main', '-m', 'next'])
    ).trim();
    await git(local, ['update-ref', 'refs/remotes/origin/main', next]);
    await git(local, ['switch', '-c', 'develop']);

    const halted = await run(state);
    expect(halted).toMatchObject({
      result: { status: 'failed', error: expect.stringMatching(/develop.*check out main.*Retry/i) },
    });
    expect(claimFake.claims.get(local)?.stepId).toBe('step1');
    expect(state).toMatchObject({
      incomingSha: (await git(local, ['rev-parse', 'main^2'])).trim(),
    });
  } finally {
    await cleanup();
  }
});

const keptPaths = (call: unknown[] | undefined) => [...(call?.[3] as Map<string, unknown>).keys()];

describe('a same-branch merge while other tasks work in the checkout itself', () => {
  it.each([
    [1, HELD_ONE],
    [2, HELD_TWO],
  ])(
    'a set-aside that counts %i other task(s) in the checkout halts the merge, and nothing moves',
    async (count, wording) => {
      const { local, cleanup } = await divergedCheckout();
      try {
        const head = (await git(local, ['rev-parse', 'HEAD'])).trim();
        const others = Array.from({ length: count }, (_, i) => ({ id: `other-${i}` }));
        // They are over by the time the section runs: the set-aside's count alone stops the merge.
        asideReadingFence(() => (others.length = 0));
        const { out, why, h } = await mergePhaseBeside(local, others);
        expect(out.resolved).toBe(false);
        expect(claimFake.claims.has(local)).toBe(false);
        expect(why).toBe(wording);
        expect(h.getState()).toMatchObject({ phase: 'pending', merged: false });
        expect(projections.setAside).toHaveBeenCalledTimes(1);
        await expectUntouched(local, head);
      } finally {
        await cleanup();
      }
    },
  );

  it("counts this repository's tasks that work in the checkout itself, leaving this task out", async () => {
    const { local, cleanup } = await divergedCheckout();
    try {
      asideReadingFence();
      await mergePhaseBeside(local, [{ id: 'other' }]);
      expect(holdingCalls.length).toBeGreaterThan(0);
      for (const [, repositoryId, opts] of holdingCalls) {
        expect(repositoryId).toBe('repo-1');
        expect(opts).toEqual({ excludeTaskId: 't1', rootOnly: true });
      }
    } finally {
      await cleanup();
    }
  });

  it.each(['pending', 'resolving'] as const)(
    'a section takes the repository task lock first, then checks the files, then the fence, before it opens (%s)',
    async (phase) => {
      const { local, cleanup } = await divergedCheckout();
      try {
        projections.setAside.mockResolvedValue({ outcome: 'clean' });
        const { out, h } = await mergePhaseBeside(local, [], phase);
        expect(out.resolved).toBe(true);
        // Detection fetched a new tip since the previous attempt. Both paths must record it.
        expect(h.getState()).toMatchObject({
          incomingSha: (await git(local, ['rev-parse', 'HEAD^2'])).trim(),
        });
        expect(trace.order).toEqual(['lock', 'restore', 'fence']);
      } finally {
        await cleanup();
      }
    },
  );

  it('a task that starts working there after the set-aside holds the merge in its section, and the files go back', async () => {
    const { local, cleanup } = await divergedCheckout();
    try {
      const head = (await git(local, ['rev-parse', 'HEAD'])).trim();
      const others: { id: string }[] = [];
      asideReadingFence(() => others.push({ id: 'late' }));
      const { out, why } = await mergePhaseBeside(local, others);
      expect(out.resolved).toBe(false);
      expect(claimFake.claims.has(local)).toBe(false);
      expect(why).toBe(HELD_ONE);
      expect(projections.restore).toHaveBeenCalledTimes(1);
      expect(projections.putBack).toHaveBeenCalledTimes(1);
      expect(keptPaths(projections.putBack.mock.calls[0])).toEqual([KEPT_FILE]);
      await expectUntouched(local, head);
    } finally {
      await cleanup();
    }
  });

  it.each([
    ['at the set-aside', true],
    ['after the set-aside', false],
  ])('the reopen of a resolving merge halts the same way %s', async (_when, atAside) => {
    const { local, cleanup } = await divergedCheckout();
    try {
      const head = (await git(local, ['rev-parse', 'HEAD'])).trim();
      const others: { id: string }[] = atAside ? [{ id: 'other' }] : [];
      asideReadingFence(() => {
        others.length = 0;
        if (!atAside) others.push({ id: 'late' });
      });
      const { out, why, h } = await mergePhaseBeside(local, others, 'resolving');
      expect(out.resolved).toBe(false);
      expect(claimFake.claims.has(local)).toBe(false);
      expect(why).toBe(HELD_ONE);
      expect(h.getState()).toMatchObject({ phase: 'resolving', conflictRetries: 0 });
      if (!atAside) {
        expect(projections.putBack).toHaveBeenCalledTimes(1);
        expect(keptPaths(projections.putBack.mock.calls[0])).toEqual([KEPT_FILE]);
      }
      await expectUntouched(local, head);
    } finally {
      await cleanup();
    }
  });

  it.each(['pending', 'resolving'] as const)(
    'a task found working there on the round after a rewritten file halts it and puts the first round back (%s)',
    async (phase) => {
      const { local, cleanup } = await divergedCheckout();
      try {
        const head = (await git(local, ['rev-parse', 'HEAD'])).trim();
        const others: { id: string }[] = [];
        projections.restore.mockResolvedValueOnce({ outcome: 'retry' });
        asideReadingFence((call) => {
          others.length = 0;
          if (call === 1) others.push({ id: 'late' });
        });
        const { out, why } = await mergePhaseBeside(local, others, phase);
        expect(out.resolved).toBe(false);
        expect(claimFake.claims.has(local)).toBe(false);
        expect(why).toBe(HELD_ONE);
        expect(projections.setAside).toHaveBeenCalledTimes(2);
        expect(projections.putBack).toHaveBeenCalledTimes(1);
        expect(keptPaths(projections.putBack.mock.calls[0])).toEqual([KEPT_FILE]);
        await expectUntouched(local, head);
      } finally {
        await cleanup();
      }
    },
  );

  it.each(['pending', 'resolving'] as const)(
    "leaves an earlier attempt's open merge where it is, since clearing it moves the tree as well (%s)",
    async (phase) => {
      const { local, cleanup } = await divergedCheckout();
      try {
        await git(local, ['checkout', '-q', '-b', 'other', 'HEAD~1']);
        await writeFile(path.join(local, 'conflict.txt'), 'other\n', 'utf8');
        await git(local, ['add', '-A']);
        await git(local, ['commit', '-m', 'other side']);
        await git(local, ['checkout', '-q', 'main']);
        await writeFile(path.join(local, 'conflict.txt'), 'main\n', 'utf8');
        await git(local, ['add', '-A']);
        await git(local, ['commit', '-m', 'main side']);
        expect(await gitCode(local, ['merge', 'other'])).not.toBe(0);
        const stale = (await git(local, ['rev-parse', 'MERGE_HEAD'])).trim();
        const head = (await git(local, ['rev-parse', 'HEAD'])).trim();
        const { out, why } = await mergePhaseBeside(local, [{ id: 'other-task' }], phase);
        expect(out.resolved).toBe(false);
        expect(claimFake.claims.has(local)).toBe(false);
        expect(why).toBe(HELD_ONE);
        expect((await git(local, ['rev-parse', 'MERGE_HEAD'])).trim()).toBe(stale);
        expect((await git(local, ['rev-parse', 'HEAD'])).trim()).toBe(head);
        expect(trace.order).toEqual(['lock', 'fence']);
        expect(leftOpen.takeKept).not.toHaveBeenCalled();
      } finally {
        await cleanup();
      }
    },
  );

  it('a cross-branch merge runs in the shared base worktree, so no task in the checkout holds it', async () => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await writeFile(path.join(local, 'local.txt'), 'L\n', 'utf8');
    await git(local, ['add', '-A']);
    await git(local, ['commit', '-m', 'local work']);
    await advanceOrigin(seed, 'origin.txt');
    await git(local, ['fetch', 'origin']);
    await git(local, ['checkout', '-q', '-b', 'dev']);
    try {
      const h = makeMergeDb('repo-1', null, [{ id: 'other' }]);
      const step = syncBaseStep as unknown as StepDefinition;
      const current = {
        id: 'step1',
        detectOutput: { branchName: 'origin/main', baseBranch: 'main', parentBranch: 'dev' },
        formValues: { base: 'main', syncAction: 'merge' },
        mergeResolveState: null,
        status: 'running',
      } as never;
      const params = {
        db: h.db,
        taskId: 't1',
        userId: 'u1',
        repoPath: '',
        workspacePath: '',
        cliProviderId: null,
        ignoreSavedStepClis: false,
        stepDef: step,
      } as never;
      const out = await resolveMergePhase(h.db as never, step, current, mkCtx(local), params);
      expect(out.resolved).toBe(true);
      expect(h.getState()).toMatchObject({ mode: 'cross-branch', phase: 'done', merged: true });
      expect(h.taskQueries).toHaveLength(0);
      expect(projections.setAside).not.toHaveBeenCalled();
      expect(await gitCode(local, ['show', 'main:origin.txt'])).toBe(0);
      expect((await git(local, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()).toBe('dev');
    } finally {
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  });
});

// Pure form / predicate tests (detect stubs — no git).
function det(over: Record<string, unknown> = {}) {
  return {
    hasGit: true,
    currentBranch: 'main',
    hasOrigin: true,
    fetchOk: true,
    fetchError: null,
    behindBy: 0,
    aheadBy: 0,
    diverged: false,
    branchName: 'origin/main',
    baseBranch: 'main',
    parentBranch: 'main',
    ...over,
  };
}
const fctx = { logger } as unknown as StepContext;
function formOf(over: Record<string, unknown> = {}): FormSchema {
  return syncBaseStep.form!(fctx, det(over) as never) as FormSchema;
}
const ids = (s: FormSchema) => s.fields.map((f) => f.id);

describe('00a-sync-base form', () => {
  it('no git branch → autoSubmit pass-through, no fields', () => {
    const s = formOf({ hasGit: false, baseBranch: null });
    expect(s.autoSubmit).toBe(true);
    expect(s.fields).toHaveLength(0);
  });

  it('always offers the base picker when there is a branch', () => {
    expect(ids(formOf({ behindBy: 2 }))).toContain('base');
    expect(ids(formOf({ diverged: true, behindBy: 2, aheadBy: 1 }))).toContain('base');
  });

  it('auto-submits a clean sync but gates on divergence / fetch failure', () => {
    expect(formOf({ behindBy: 2 }).autoSubmit).toBe(true); // clean fast-forward
    expect(formOf().autoSubmit).toBe(true); // up to date
    expect(formOf({ hasOrigin: false }).autoSubmit).toBe(true); // no origin, nothing to sync
    expect(formOf({ diverged: true, behindBy: 2, aheadBy: 1 }).autoSubmit).toBeUndefined();
    expect(formOf({ fetchOk: false, fetchError: 'x' }).autoSubmit).toBeUndefined();
  });

  it('warns, gates and keeps the base picker when the commit count failed', () => {
    const s = formOf({ compareError: 'fatal: bad revision' });
    const note = s.fields.find((f) => f.id === 'compareFailed') as
      { variant?: string; body?: string } | undefined;
    expect(note?.variant).toBe('warning');
    expect(note?.body).toContain('fatal: bad revision');
    expect(ids(s)).toContain('base');
    expect(ids(s)).not.toContain('uptodate');
    expect(s.autoSubmit).toBeUndefined();
    const ok = formOf({ compareError: null });
    expect(ids(ok)).not.toContain('compareFailed');
    expect(ok.autoSubmit).toBe(true);
  });

  it('explains that a different branch is only fast-forwarded', () => {
    expect(formOf({ diverged: true }).fields).toContainEqual(
      expect.objectContaining({
        id: 'base',
        description: expect.stringMatching(/different branch.*fast-forwarded only, never merged/i),
      }),
    );
  });

  it('shows the merge/skip choice ONLY when diverged', () => {
    expect(ids(formOf({ diverged: true, behindBy: 2, aheadBy: 1 }))).toContain('syncAction');
    expect(ids(formOf({ behindBy: 2 }))).not.toContain('syncAction');
    expect(ids(formOf())).not.toContain('syncAction');
  });

  it('warns and still lets the user continue when the fetch failed', () => {
    const s = formOf({ fetchOk: false, fetchError: 'network is unreachable' });
    const note = s.fields.find((f) => f.id === 'fetchFailed') as { variant?: string } | undefined;
    expect(note?.variant).toBe('warning');
    expect(ids(s)).toContain('base');
  });
});

describe('00a-sync-base mergeResolve.selectedMerge', () => {
  it('only merges the detected base, including an empty or trimmed default', () => {
    const { selectedMerge } = syncBaseStep.mergeResolve!;
    const detected = { baseBranch: 'main' };
    expect(selectedMerge({ syncAction: 'merge' }, detected)).toBe(true);
    expect(selectedMerge({ syncAction: 'merge', base: '  ' }, detected)).toBe(true);
    expect(selectedMerge({ syncAction: 'merge', base: ' main ' }, detected)).toBe(true);
    expect(selectedMerge({ syncAction: 'merge', base: ' release ' }, detected)).toBe(false);
    expect(selectedMerge({ syncAction: 'skip' }, detected)).toBe(false);
    expect(selectedMerge({}, detected)).toBe(false);
  });

  it.each([
    { base: ' release ', syncAction: 'merge' },
    { base: 'main', syncAction: 'skip' },
  ])('leaves diverged main untouched for $base with $syncAction', async (values) => {
    const { local, cleanup } = await divergedCheckout();
    try {
      const head = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      const { out, h, detected } = await mergePhaseBeside(local, [], 'pending', true, values);
      expect(detected.diverged).toBe(true);
      expect(out.resolved).toBe(true);
      await expectUntouched(local, head);
      expect(h.getState()).toBeNull();
      expect(projections.setAside).not.toHaveBeenCalled();
      if (values.syncAction === 'skip') {
        expect(await syncBaseStep.apply(mkCtx(local), applyArgs(detected, values))).toMatchObject({
          base: 'main',
          strategy: 'skipped',
          synced: false,
          behindBy: 1,
        });
        await expectUntouched(local, head);
      }
    } finally {
      await cleanup();
    }
  });
});

it.each(['pending', 'resolving'] as const)(
  'a refused projection releases its claim (%s)',
  async (phase) => {
    const { local, cleanup } = await divergedCheckout();
    try {
      projections.setAside.mockResolvedValue({ outcome: 'refused', reason: 'blocked' });
      const { out } = await mergePhaseBeside(local, [], phase);
      expect(out).toMatchObject({ resolved: false, result: { status: 'failed' } });
      expect(claimFake.claims.has(local)).toBe(false);
    } finally {
      await cleanup();
    }
  },
);

it('a failed plan-base read releases the claim without opening a merge', async () => {
  const { local, cleanup } = await divergedCheckout();
  try {
    projections.seed.mockRejectedValue(new Error('unreadable'));
    const { out } = await mergePhaseBeside(local, []);
    expect(out).toMatchObject({
      resolved: false,
      result: { status: 'failed', error: expect.stringContaining('plan') },
    });
    expect(claimFake.claims.has(local)).toBe(false);
  } finally {
    await cleanup();
  }
});

it.each(['pending', 'resolving'] as const)(
  'K2 a failed read of MERGE_HEAD rejects before anything is seeded or set aside, and keeps the claim (%s)',
  async (phase) => {
    const { local, cleanup } = await divergedCheckout();
    let shim: Awaited<ReturnType<typeof failGit>> | null = null;
    try {
      const head = (await git(local, ['rev-parse', 'HEAD'])).trim();
      projections.setAside.mockResolvedValue({ outcome: 'clean' });
      shim = await failGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
      let thrown: unknown;
      try {
        await mergePhaseBeside(local, [], phase);
      } catch (err) {
        thrown = err;
      }
      await shim.restore();
      shim = null;
      expect(projections.seed).not.toHaveBeenCalled();
      expect(projections.setAside).not.toHaveBeenCalled();
      expect(String(thrown)).toMatch(/rev-parse .*MERGE_HEAD/);
      expect(claimFake.claims.get(local)?.stepId).toBe('step1');
      await expectUntouched(local, head);
    } finally {
      await shim?.restore();
      await cleanup();
    }
  },
);

describe('K5 the abort of a merge this pass opened, with its files set aside', () => {
  it('K5-guard a conflict with no providers aborts and halts the step as it does today', async () => {
    const { local, cleanup } = await conflictingCheckout();
    try {
      asideReadingFence();
      const { out, why } = await mergePhaseBeside(local, [], 'pending', false);
      expect(out.resolved).toBe(false);
      expect(why).toContain('requires a CLI provider');
      expect(await gitCode(local, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).not.toBe(0);
    } finally {
      await cleanup();
    }
  });

  it('K5 a throw from that abort puts the set-aside files back and keeps the claim', async () => {
    const { local, cleanup } = await conflictingCheckout();
    let shim: Awaited<ReturnType<typeof failGit>> | null = null;
    try {
      asideReadingFence();
      // The 7th MERGE_HEAD read of the pass is abortMerge's first, at the no-providers abort; the count is tied to the pass's read order.
      shim = await failGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { from: 7, until: 7 });
      let thrown: unknown;
      try {
        await mergePhaseBeside(local, [], 'pending', false);
      } catch (err) {
        thrown = err;
      }
      await shim.restore();
      shim = null;
      expect(String(thrown)).toMatch(/rev-parse MERGE_HEAD/);
      expect(projections.putBack).toHaveBeenCalledTimes(1);
      expect(keptPaths(projections.putBack.mock.calls[0])).toEqual([KEPT_FILE]);
      expect(claimFake.claims.get(local)?.stepId).toBe('step1');
    } finally {
      await shim?.restore();
      await cleanup();
    }
  });
});

it.each(['detect', 'fetch'])(
  'a refused origin at %s skips sync with a warning and no fetch',
  async (phase) => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    let originSpy: ReturnType<typeof vi.spyOn> | undefined;
    const run = vi.spyOn(gitExec, 'gitRun');
    try {
      const refuse = () => git(local, ['config', 'remote.origin.url', 'file:///refused-origin']);
      if (phase === 'detect') await refuse();
      else
        originSpy = vi.spyOn(gitPush, 'detectOrigin').mockImplementation(async () => {
          await refuse();
          return true;
        });
      const ctx = mkCtx(local);
      const warn = vi.fn();
      ctx.logger = { ...ctx.logger, warn } as unknown as StepContext['logger'];
      const detected = await syncBaseStep.detect!(ctx);
      expect(detected).toMatchObject({
        hasOrigin: true,
        fetchOk: false,
        fetchError: expect.stringContaining('origin URL is not allowed'),
      });
      const form = await syncBaseStep.form!(ctx, detected);
      expect(form!.fields).toContainEqual(
        expect.objectContaining({ id: 'fetchFailed', variant: 'warning' }),
      );
      expect(await syncBaseStep.apply(ctx, applyArgs(detected, { base: 'main' }))).toMatchObject({
        synced: false,
        strategy: 'skipped',
        reason: expect.stringContaining('origin URL is not allowed'),
      });
      expect(warn).toHaveBeenCalled();
      expect(run.mock.calls.some(([, argv]) => argv.includes('fetch'))).toBe(false);
    } finally {
      originSpy?.mockRestore();
      run.mockRestore();
      await rm(bare, { recursive: true, force: true, maxRetries: 5 });
      await rm(seed, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
    }
  },
);

it.each(['local edit', 'missing history', 'unrelated untracked', 'direct branch'])(
  'deepens a shallow checkout only for missing history (%s)',
  async (mode) => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'a.txt');
    const direct = mode === 'direct branch';
    if (direct) {
      await git(seed, ['push', 'origin', 'HEAD:refs/heads/other']);
      await git(local, ['switch', '-c', 'other']);
    }
    const ctx = mkCtx(local);
    const detected = await syncBaseStep.detect!(ctx);
    const personal = await git(local, ['rev-parse', 'main']);
    await git(local, ['branch', 'personal', 'main']);
    await git(local, [
      'config',
      '--add',
      'remote.origin.fetch',
      '+refs/heads/main:refs/heads/personal',
    ]);
    if (mode === 'unrelated untracked') await writeFileNoFollow(local, 'notes', 'keep');
    const boundary = mode === 'local edit' ? 'HEAD' : direct ? 'origin/other' : 'origin/main';
    await writeFileNoFollow(local, '.git/shallow', await git(local, ['rev-parse', boundary]));
    if (mode === 'local edit') await writeFileNoFollow(local, 'a.txt', 'local edit');
    const fetch = vi.spyOn(gitPush, 'originGitRun');
    const run = vi.spyOn(gitPush, 'gitRun');
    try {
      const result = await syncBaseStep.apply(ctx, applyArgs(detected, { base: 'main' }));
      const merges = run.mock.calls.filter(([, args]) => args.includes('--ff-only'));
      if (mode === 'local edit') {
        expect(result).toMatchObject({ synced: false, reason: expect.stringContaining('a.txt') });
        expect.soft(fetch).not.toHaveBeenCalled();
        expect(merges).toHaveLength(1);
      } else {
        expect(result).toMatchObject({ synced: true, strategy: 'ff' });
        expect(await git(local, ['rev-parse', 'main'])).toBe(
          await git(seed, ['rev-parse', 'HEAD']),
        );
        expect(fetch).toHaveBeenCalledTimes(direct ? 3 : 1);
        expect(await git(local, ['rev-parse', 'personal'])).toBe(personal);
        expect(fetch.mock.calls[direct ? 1 : 0]![1]).toEqual(
          expect.arrayContaining([
            '--deepen=50',
            '--refmap=',
            '--no-tags',
            '+refs/heads/main:refs/remotes/origin/main',
          ]),
        );
        expect(merges).toHaveLength(direct ? 0 : 2);
        if (direct) expect(await git(local, ['branch', '--show-current'])).toBe('other\n');
      }
    } finally {
      fetch.mockRestore();
      run.mockRestore();
    }
  },
);

it.each(['fast-forward', 'deepen', 'put-back-fails'])(
  'an origin refused after detect is handled during apply (%s)',
  async (mode) => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    let originSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await advanceOrigin(seed, 'after-detect.txt');
      // The direct fetch moves a branch not checked out; the deepen runs after a
      // failed local fast-forward, once projections have been put back.
      if (mode === 'fast-forward') {
        await git(seed, ['push', 'origin', 'HEAD:refs/heads/other']);
        await git(local, ['checkout', '-b', 'other']);
      }
      const ctx = mkCtx(local, mode === 'fast-forward' ? null : 'repo-1');
      const detected = await syncBaseStep.detect!(ctx);
      expect(detected).toMatchObject({ fetchOk: true, behindBy: 1 });
      const before = (await git(local, ['rev-parse', 'main'])).trim();
      await git(local, ['config', 'remote.origin.url', 'file:///refused-after-detect']);
      const refusal = new gitPush.OriginUrlError('file:///refused-after-detect');
      const realOrigin = gitPush.originGitRun;
      originSpy = vi.spyOn(gitPush, 'originGitRun').mockImplementation(realOrigin);
      if (mode !== 'fast-forward') {
        projections.setAside.mockResolvedValue({
          outcome: 'set-aside',
          paths: [],
          kept: new Map(),
        });
        // Cut the incoming commit off from its parent to force a real missing-history refusal.
        const tip = (await git(local, ['rev-parse', 'origin/main'])).trim();
        await writeFileNoFollow(local, '.git/shallow', tip + '\n');
      }
      const putBackFailure = new Error('put-back unavailable');
      if (mode === 'put-back-fails') projections.putBack.mockRejectedValue(putBackFailure);
      const warn = vi.fn();
      ctx.logger = { ...ctx.logger, warn } as unknown as StepContext['logger'];
      const result = syncBaseStep.apply(ctx, applyArgs(detected, { base: 'main' }));
      if (mode === 'put-back-fails') {
        await expect(result).rejects.toBe(putBackFailure);
        expect(projections.putBack).toHaveBeenCalledTimes(2);
        expect(originSpy).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({
          synced: false,
          strategy: 'skipped',
          reason: mode === 'fast-forward' ? `fetch failed: ${refusal.message}` : refusal.message,
        });
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ err: refusal.message }),
          expect.any(String),
        );
        expect(originSpy).toHaveBeenCalledTimes(1);
        expect(originSpy.mock.calls[0]![1]).toContain('fetch');
        if (mode === 'deepen') expect(projections.putBack).toHaveBeenCalledTimes(1);
      }
      expect((await git(local, ['rev-parse', 'main'])).trim()).toBe(before);
    } finally {
      originSpy?.mockRestore();
      for (const dir of [bare, seed, local]) await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  'a refusal with projections still set aside preserves recovery failures (%s)',
  async (putBackFails) => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    let runSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await advanceOrigin(seed, 'recovery.txt');
      const ctx = mkCtx(local, 'repo-1');
      const detected = await syncBaseStep.detect!(ctx);
      const refusal = new gitPush.OriginUrlError('file:///refused-during-move');
      const putBackFailure = new Error('recovery put-back failed');
      const failedRecovery = new AggregateError([refusal, putBackFailure], 'recovery failed');
      projections.setAside.mockResolvedValue({ outcome: 'set-aside', paths: [], kept: new Map() });
      if (putBackFails) projections.putBack.mockRejectedValue(failedRecovery);
      // Inject the transport's typed failure at the move boundary to cover recovery
      // while projections are still aside, before the deepen path puts them back.
      const realRun = gitPush.gitRun;
      runSpy = vi.spyOn(gitPush, 'gitRun').mockImplementation(async (...args) => {
        if (args[1][0] === 'merge') throw refusal;
        return realRun(...args);
      });
      const warn = vi.fn();
      ctx.logger = { ...ctx.logger, warn } as unknown as StepContext['logger'];
      const result = syncBaseStep.apply(ctx, applyArgs(detected, { base: 'main' }));
      if (putBackFails) {
        await expect(result).rejects.toBe(failedRecovery);
        expect(warn).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({
          synced: false,
          strategy: 'skipped',
          reason: refusal.message,
        });
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ err: refusal.message }),
          expect.any(String),
        );
      }
      expect(projections.putBack).toHaveBeenCalledTimes(1);
    } finally {
      runSpy?.mockRestore();
      for (const dir of [bare, seed, local]) await rm(dir, { recursive: true, force: true });
    }
  },
);

it('a failed ff that moved HEAD fails after re-sync, without putting old projections back', async () => {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  let shim: Awaited<ReturnType<typeof failGit>> | null = null;
  try {
    await advanceOrigin(seed, 'b.txt');
    projections.setAside.mockResolvedValue({ outcome: 'set-aside', paths: [], kept: new Map() });
    const ctx = mkCtx(local, 'repo-1');
    const d = await syncBaseStep.detect!(ctx);
    const before = await git(local, ['rev-parse', 'HEAD']);
    shim = await failGit(['merge', '--ff-only'], { afterRun: true });
    await expect(syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }))).rejects.toThrow(
      /fast-forward.*failed/,
    );
    await shim.restore();
    shim = null;
    expect(await git(local, ['rev-parse', 'HEAD'])).not.toBe(before);
    expect(projections.resync).toHaveBeenCalled();
    expect(projections.putBack).not.toHaveBeenCalled();
  } finally {
    await shim?.restore();
    for (const dir of [bare, seed, local])
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it('sync finishes projection bookkeeping when hand-back throws after a move', async () => {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  let shim: Awaited<ReturnType<typeof failGit>> | null = null;
  const asRoot = vi.spyOn(process, 'getuid').mockReturnValue(0);
  projections.metadata.mockClear();
  try {
    await advanceOrigin(seed, 'b.txt');
    projections.setAside.mockResolvedValue({ outcome: 'set-aside', paths: [], kept: new Map() });
    const ctx = mkCtx(local, 'repo-1');
    const d = await syncBaseStep.detect!(ctx);
    const before = await git(local, ['rev-parse', 'HEAD']);
    shim = await failGit([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=dirty',
      '--name-only',
      '-z',
      '--no-renames',
    ]);
    await expect(syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }))).rejects.toThrow(
      /git diff.*failed/,
    );
    await shim.restore();
    shim = null;
    expect(await git(local, ['rev-parse', 'HEAD'])).not.toBe(before);
    expect(projections.resync).toHaveBeenCalledOnce();
    expect(projections.metadata).toHaveBeenCalledWith(local, expect.any(Map));
    expect(projections.putBack).not.toHaveBeenCalled();
  } finally {
    await shim?.restore();
    asRoot.mockRestore();
    for (const dir of [bare, seed, local])
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it('sync preserves hand-back failure when resync also throws', async () => {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  let shim: Awaited<ReturnType<typeof failGit>> | null = null;
  const asRoot = vi.spyOn(process, 'getuid').mockReturnValue(0);
  projections.metadata.mockClear();
  try {
    await advanceOrigin(seed, 'b.txt');
    projections.setAside.mockResolvedValue({ outcome: 'set-aside', paths: [], kept: new Map() });
    const ctx = mkCtx(local, 'repo-1');
    const warning = vi.spyOn(ctx.logger, 'warn');
    const d = await syncBaseStep.detect!(ctx);
    const secondary = new Error('secondary resync failure');
    projections.resync.mockRejectedValueOnce(secondary);
    shim = await failGit([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=dirty',
      '--name-only',
      '-z',
      '--no-renames',
    ]);
    await expect(syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }))).rejects.toThrow(
      /git diff.*failed/,
    );
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({ err: secondary }),
      expect.stringMatching(/resync/),
    );
    expect(projections.metadata).not.toHaveBeenCalled();
  } finally {
    await shim?.restore();
    asRoot.mockRestore();
    for (const dir of [bare, seed, local])
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe('fast-forward metadata recovery', () => {
  it.each([false, true])(
    'retains absent or failed metadata after fast-forward: conflict=%s',
    async (conflict) => {
      const control = await pendingMetadataControl(conflict);
      const { bare, seed } = await seedOrigin();
      const local = await cloneLocal(bare);
      try {
        await advanceOrigin(seed, 'incoming.txt');
        const ctx = mkCtx(local, 'repo-1');
        const d = await syncBaseStep.detect!(ctx);
        const kept = new Map([
          [
            KEPT_FILE,
            {
              bytes: Buffer.from('{}'),
              index: null,
              untracked: true,
              owner: { uid: 1000, gid: 1000 },
              mode: 0o600,
            },
          ],
        ]);
        projections.setAside.mockResolvedValue({ outcome: 'set-aside', kept });
        projections.resettle.mockImplementation(control.recover);
        const warning = vi.spyOn(ctx.logger, 'warn');
        expect(await syncBaseStep.apply(ctx, applyArgs(d, { base: 'main' }))).toMatchObject({
          synced: true,
          strategy: 'ff',
        });
        expect(projections.resettle).toHaveBeenCalledWith(
          ctx.db,
          'repo-1',
          local,
          kept,
          'sync_base',
        );
        expect(
          warning.mock.calls.some(
            ([, message]) => message === 'base synced; projection recovery pending',
          ),
        ).toBe(false);
        warning.mockRestore();
        expect(projections.metadata).not.toHaveBeenCalled();
        expect(kept.size).toBe(1);
        expect(await control.recover()).toBe(!conflict);
        expect(control.pending()).not.toBeNull();
      } finally {
        await control.cleanup();
        await rm(bare, { recursive: true, force: true, maxRetries: 5 });
        await rm(seed, { recursive: true, force: true });
        await rm(local, { recursive: true, force: true });
      }
    },
  );
});

it('recovers an interrupted checkout inside the claimed section and puts projections back', async () => {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  await advanceOrigin(seed, 'partial');
  const ctx = mkCtx(local, '00000000-0000-4000-8000-000000000001');
  const detected = await syncBaseStep.detect!(ctx);
  const before = (await git(local, ['rev-parse', 'HEAD'])).trim();
  const tip = (await git(local, ['rev-parse', 'origin/main'])).trim();
  projections.setAside.mockResolvedValue({ outcome: 'set-aside', kept: new Map() });
  let activeSections = 0;
  const restore = vi.spyOn(gitMerge, 'handBackAfterMove').mockImplementation(async () => {
    activeSections = claimFake.activeSections;
    trace.order.push('hand-back');
  });
  const real = gitPush.gitRun;
  const run = vi.spyOn(gitPush, 'gitRun').mockImplementation(async (...args) => {
    if (!args[1].includes('--ff-only')) return real(...args);
    await writeFileNoFollow(local, 'partial', 'incoming');
    return { code: 124, stdout: '', stderr: 'git merge timed out' };
  });
  try {
    expect(await syncBaseStep.apply(ctx, applyArgs(detected, { base: 'main' }))).toMatchObject({
      synced: false,
    });
    expect(restore).toHaveBeenCalledWith(local, before, true, tip);
    expect(activeSections).toBe(1);
    expect(trace.order).toEqual(['lock', 'restore', 'fence', 'hand-back']);
    expect(projections.putBack).toHaveBeenCalledOnce();
    expect(claimFake.claims.has(local)).toBe(false);
  } finally {
    run.mockRestore();
    restore.mockRestore();
  }
});

it.each(['form wait', 'locked recheck'])(
  'refuses a branch switch during the %s without moving either branch',
  async (when) => {
    const { bare, seed } = await seedOrigin();
    const local = await cloneLocal(bare);
    await advanceOrigin(seed, 'incoming');
    const ctx = mkCtx(local, 'repo-1');
    const detected = await syncBaseStep.detect!(ctx);
    const before = await git(local, ['rev-parse', 'main']);
    const change = () => git(local, ['switch', '-c', 'other']);
    projections.setAside.mockResolvedValue({ outcome: 'set-aside', kept: new Map() });
    if (when === 'form wait') await change();
    else
      projections.restore.mockImplementationOnce(async () => {
        await change();
        return { outcome: 'clean' };
      });
    const result = await syncBaseStep.apply(ctx, applyArgs(detected, { base: 'main' }));
    expect.soft(result).toMatchObject({
      synced: false,
      strategy: 'skipped',
      reason: expect.stringMatching(/branch.*changed/i),
    });
    expect.soft(await git(local, ['rev-parse', 'main'])).toBe(before);
    expect(await git(local, ['rev-parse', 'other'])).toBe(before);
    if (when === 'form wait') expect(projections.setAside).not.toHaveBeenCalled();
    else expect(projections.putBack).toHaveBeenCalledOnce();
  },
);

it('fast-forwards a non-current base by ref after a switch during the form wait', async () => {
  const { bare, seed } = await seedOrigin();
  const local = await cloneLocal(bare);
  await git(local, ['branch', 'release']);
  const before = await git(local, ['rev-parse', 'main']);
  await advanceOrigin(seed, 'incoming');
  await git(seed, ['push', 'origin', 'HEAD:refs/heads/release']);
  const ctx = mkCtx(local, 'repo-1');
  const detected = await syncBaseStep.detect!(ctx);
  await git(local, ['switch', '-c', 'dev']);
  const result = await syncBaseStep.apply(ctx, applyArgs(detected, { base: 'release' }));
  expect.soft(result).toMatchObject({ synced: true, strategy: 'ff', base: 'release' });
  expect(await git(local, ['rev-parse', 'release'])).toBe(await git(seed, ['rev-parse', 'HEAD']));
  expect(await git(local, ['branch', '--show-current'])).toBe('dev\n');
  expect(await git(local, ['rev-parse', 'dev'])).toBe(before);
  expect(await git(local, ['rev-parse', 'main'])).toBe(before);
  expect(projections.setAside).not.toHaveBeenCalled();
});
