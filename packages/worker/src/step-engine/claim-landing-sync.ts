import {
  boundedLockWait,
  lockRepositoryTasksKey,
  schema,
  type RootClaimHandle,
} from '@haive/database';
import {
  assertCheckoutMutationOwner,
  CheckoutUnavailableError,
  withCheckoutMutation,
} from '@haive/shared/checkout-access';
import type { ClaimReleaseEvidence } from '@haive/shared/task-claims';
import { planCheckoutDatabase, withPlanCheckoutAccess } from '../repo/checkout-access-scope.js';
import { gitRun } from '../repo/git-exec.js';
import { OriginFetchBusyError } from '../repo/git-push.js';
import { gitOperationInProgress } from '../repo/git-operation.js';
import { worktreesHoldingBranch } from '../repo/git-workspace.js';
import { RootClaimBusyError } from '../repo/root-claim-busy.js';
import { loadRepositoryRoot } from '../repo/task-worktree.js';
import { baseCheckoutHolders, fetchOrigin } from './base-sync.js';
import { isCommitAncestor, isHostCheckout, revParse } from './git-merge.js';
import { inMergeDirLock } from './merge-dir-claim.js';
import { StepSupersededError, TaskCancelledError, type StepContext } from './step-definition.js';
import { taskWriteTarget } from './step-ownership.js';

export const LANDING_FETCH_INTERVAL_MS = 60_000;
export interface LandingFetchOptions {
  now?: () => number;
  landingFetchIntervalMs?: number;
  landingFetchTimeoutMs?: number;
}

// Shared by all waiters in the single worker. A restart loses only the cooldown,
// never the release evidence or a journalled pin.
interface FetchAttempt {
  until: number;
  reason: string | null;
}
const recent = new Map<string, FetchAttempt>();
const fetching = new Set<string>();

/** One fetch can prove several landings. Never move a branch for a partial proof. */
export async function syncClaimLanding(
  ctx: StepContext,
  repositoryId: string,
  base: string,
  local: string,
  missing: ClaimReleaseEvidence[],
  {
    now = Date.now,
    landingFetchIntervalMs = LANDING_FETCH_INTERVAL_MS,
    landingFetchTimeoutMs,
  }: LandingFetchOptions,
): Promise<string | null> {
  const keys = missing.map((r) => `${repositoryId}/${r.claimedAt}`);
  const start = now();
  for (const [key, attempt] of recent) if (attempt.until <= start) recent.delete(key);
  if (fetching.has(repositoryId)) return 'A fetch is already running.';
  for (const key of keys) {
    const prior = recent.get(key);
    if (prior) return prior.reason ?? 'Waiting to retry the fetch.';
  }
  const ref = `refs/heads/${base}`;
  const tracking = `refs/remotes/origin/${base}`;
  const attempt: FetchAttempt = { until: 0, reason: null };
  fetching.add(repositoryId);
  try {
    attempt.reason = await withCheckoutMutation(ctx.db, repositoryId, ctx.userId, (owner) =>
      withPlanCheckoutAccess({ mode: 'mutation', owner }, async () => {
        if (
          isHostCheckout(ctx.repoPath) ||
          (await loadRepositoryRoot(ctx.db, repositoryId)) !== ctx.repoPath
        )
          return 'The managed checkout is unavailable.';
        for (const name of [ref, tracking]) {
          if ((await gitRun(ctx.repoPath, ['symbolic-ref', '-q', name])).code !== 1)
            return 'The base or tracking ref is symbolic or unreadable.';
        }
        ctx.throwIfCancelled();
        assertCheckoutMutationOwner(owner);
        attempt.until = now() + landingFetchIntervalMs;
        for (const key of keys) recent.set(key, attempt);
        const fetched = await fetchOrigin(ctx, base, repositoryId, {
          timeoutMs: landingFetchTimeoutMs,
        });
        ctx.throwIfCancelled();
        if (!fetched.ok) {
          ctx.logger.warn({ repositoryId }, 'claim landing fetch failed, retaining hold');
          return 'Fetching the base from origin failed.';
        }
        const tip = fetched.tip;
        if (!tip || !(await revParse(ctx.repoPath, `${tip}^{commit}`)))
          return 'The fetched base is unavailable.';
        for (const { landedCommit } of missing) {
          if (
            !landedCommit ||
            !(await revParse(ctx.repoPath, `${landedCommit}^{commit}`)) ||
            !(await isCommitAncestor(ctx.repoPath, landedCommit, tip))
          )
            return 'Origin does not contain the landing.';
        }
        if (!(await isCommitAncestor(ctx.repoPath, local, tip)))
          return 'The local base has diverged from origin.';

        return fastForwardBase(ctx, owner, repositoryId, ref, tracking, local, tip);
      }),
    );
  } catch (err) {
    if (err instanceof TaskCancelledError || err instanceof StepSupersededError) throw err;
    if (err instanceof OriginFetchBusyError) {
      for (const key of keys) recent.delete(key);
      return 'A fetch is already running.';
    }
    if (err instanceof CheckoutUnavailableError || err instanceof RootClaimBusyError)
      return 'The checkout is busy or unavailable.';
    ctx.logger.warn({ repositoryId }, 'claim landing sync failed, retaining hold');
    attempt.reason = 'The base could not be synchronized with origin.';
  } finally {
    fetching.delete(repositoryId);
  }
  return attempt.reason;
}

async function fastForwardBase(
  ctx: StepContext,
  owner: RootClaimHandle,
  repositoryId: string,
  ref: string,
  tracking: string,
  local: string,
  tip: string,
): Promise<string | null> {
  // Only the ref changes. Exclude root writers for the entire compare-and-swap,
  // without holding a database connection over the network or opening a merge.
  return inMergeDirLock(planCheckoutDatabase(ctx.db), ctx.repoPath, async (tx) => {
    await boundedLockWait(tx, () => lockRepositoryTasksKey(tx, repositoryId));
    if (await baseCheckoutHolders(tx, ctx, repositoryId)) return 'The checkout is in use.';
    const [live] = await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(taskWriteTarget(ctx.taskId, { epoch: ctx.epoch! }));
    if (!live) throw new StepSupersededError(ctx.taskStepId);
    if (
      (await worktreesHoldingBranch(ctx.repoPath, ref, true)).some((dir) => dir !== ctx.repoPath) ||
      (await gitOperationInProgress(ctx.repoPath))
    )
      return 'Another worktree or Git operation holds the base.';
    ctx.throwIfCancelled();
    assertCheckoutMutationOwner(owner);
    const move = await gitRun(ctx.repoPath, ['update-ref', '--no-deref', '--stdin'], undefined, {
      input: Buffer.from(`verify ${tracking} ${tip}\nupdate ${ref} ${tip} ${local}\n`),
    });
    return move.code === 0 ? null : 'Git refused the fast-forward.';
  });
}
