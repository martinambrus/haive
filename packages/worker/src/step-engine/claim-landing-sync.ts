import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { liveClaimHolder } from '@haive/shared';
import {
  boundedLockWait,
  lockRepositoryTasksKey,
  schema,
  type Database,
  type RootClaimHandle,
} from '@haive/database';
import {
  assertCheckoutMutationOwner,
  CheckoutUnavailableError,
  requireCheckoutAccess,
  withCheckoutMutation,
} from '@haive/shared/checkout-access';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { logger, safeErrorMessage } from '@haive/shared/logger';
import { claimParkEnvelopeSchema, type ClaimReleaseEvidence } from '@haive/shared/task-claims';
import { planCheckoutDatabase, withPlanCheckoutAccess } from '../repo/checkout-access-scope.js';
import { checkoutMatches } from '../repo/checkout-head.js';
import { withProjectionMove } from '../project-state/projection-move.js';
import { gitRun } from '../repo/git-exec.js';
import { OriginFetchBusyError, scrubSecret } from '../repo/git-push.js';
import {
  fastForwardOperationHold,
  fastForwardPorcelain,
  fastForwardStatus,
} from './fast-forward.js';
import { worktreesHoldingBranch } from '../repo/git-workspace.js';
import { checkoutHoldingTasks } from '../repo/refresh.js';
import { RootClaimBusyError } from '../repo/root-claim-busy.js';
import { loadRepositoryRoot } from '../repo/task-worktree.js';
import {
  baseCheckoutHolders,
  fastForwardBase,
  fetchOrigin,
  finishBaseMove,
  LandingRecoveryError,
} from './base-sync.js';
import { isCommitAncestor, isHostCheckout, revParse, utf8Name } from './git-merge.js';
import { claimMergeDir, inMergeDirLock, releaseMergeDir } from './merge-dir-claim.js';
import { StepSupersededError, TaskCancelledError, type StepContext } from './step-definition.js';
import { taskWriteTarget } from './step-ownership.js';

export const LANDING_FETCH_INTERVAL_MS = 60_000;
// Leave room for timer jitter between ticks of the 60 s stalled-task sweep.
export const LANDING_RECOVERY_COOLDOWN_MS = 55_000;
export const LANDING_RECOVERY_BATCH = 100;
export interface LandingFetchOptions {
  recoveryBatchSize?: number;
  now?: () => number;
  landingFetchIntervalMs?: number;
  landingRecoveryCooldownMs?: number;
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
  recordMove: (tip: string | null) => Promise<void>,
  {
    now = Date.now,
    landingFetchIntervalMs = LANDING_FETCH_INTERVAL_MS,
    landingRecoveryCooldownMs = LANDING_RECOVERY_COOLDOWN_MS,
    landingFetchTimeoutMs,
  }: LandingFetchOptions,
): Promise<string | null> {
  const keys = missing.map((r) => `${repositoryId}/${base}/${r.claimedAt}`);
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
  async function checkoutRefusal(): Promise<string | null> {
    if (
      isHostCheckout(ctx.repoPath) ||
      (await loadRepositoryRoot(ctx.db, repositoryId)) !== ctx.repoPath
    )
      return 'The managed checkout is unavailable.';
    for (const name of [ref, tracking]) {
      if ((await gitRun(ctx.repoPath, ['symbolic-ref', '-q', name])).code !== 1)
        return 'The base or tracking ref is symbolic or unreadable.';
    }
    return null;
  }

  async function moveRefusal(tip: string): Promise<string | null> {
    if (!(await revParse(ctx.repoPath, `${tip}^{commit}`)))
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
    if (
      (await revParse(ctx.repoPath, ref)) !== local ||
      (await revParse(ctx.repoPath, tracking)) !== tip
    )
      return 'The checkout or fetched base changed.';
    if (await baseCheckoutHolders(ctx.db, ctx, repositoryId)) return 'The checkout is in use.';
    return checkoutHold(ctx.repoPath, ref, 'root');
  }

  async function sync(): Promise<string | null> {
    // Admission without a claim keeps a slow fetch from blocking unrelated writes.
    // The pinned tips and all mutable checks are verified again under the lease.
    await requireCheckoutAccess(ctx.db, repositoryId, { mode: 'mutation' });
    const unavailable = await checkoutRefusal();
    if (unavailable) return unavailable;
    ctx.throwIfCancelled();
    attempt.until = now() + landingFetchIntervalMs;
    for (const key of keys) recent.set(key, attempt);
    const fetched = await fetchOrigin(ctx, base, repositoryId, {
      timeoutMs: landingFetchTimeoutMs,
    });
    ctx.throwIfCancelled();
    if (!fetched.ok) {
      ctx.logger.warn(
        { repositoryId, err: scrubSecret(fetched.error ?? '', null).slice(0, 500) },
        'claim landing fetch failed, retaining hold',
      );
      return 'Fetching the base from origin failed.';
    }
    const tip = fetched.tip;
    if (!tip) return 'The fetched base is unavailable.';
    const refused = await moveRefusal(tip);
    if (refused) return refused;
    ctx.throwIfCancelled();
    return withCheckoutMutation(ctx.db, repositoryId, ctx.userId, (owner) =>
      withPlanCheckoutAccess({ mode: 'mutation', owner }, async () => {
        const changed = (await checkoutRefusal()) ?? (await moveRefusal(tip));
        if (changed) return changed;
        const head = await gitRun(ctx.repoPath, ['symbolic-ref', '-q', 'HEAD']);
        if (head.code !== 0 && head.code !== 1) return 'The checkout branch is unreadable.';
        if (head.code === 1 || head.stdout.trim() !== ref)
          return advanceFreeBranch(ctx, owner, repositoryId, ref, tracking, local, tip);

        // Commit the recovery pins outside the move's transaction. Git can advance
        // HEAD even if that transaction loses its connection before returning.
        await recordMove(tip);
        // Compare outside the projection set-aside and put-back on both sides.
        const expected = { ref, sha: local };
        const prior = await fastForwardPorcelain(ctx.repoPath, RECOVERY_HELD, expected);
        const result = await withProjectionMove(() =>
          fastForwardBase(ctx, base, {
            kind: 'landing',
            repositoryId,
            tip,
            // Recheck the checkout and both pins inside the claimed move, then merge
            // the proven SHA even if another fetch replaces the tracking ref.
            verify: async () => {
              if (
                (await checkoutHold(ctx.repoPath, ref, 'root')) ||
                (await revParse(ctx.repoPath, tracking)) !== tip ||
                !(await checkoutMatches(ctx.repoPath, { ref, sha: local }))
              )
                return false;
              ctx.throwIfCancelled();
              assertCheckoutMutationOwner(owner);
              return true;
            },
          }),
        );
        // A nonzero exit can still leave files or the index partly written.
        // Keep the journal unless the checkout is provably untouched.
        if (result.kind === 'git') {
          if (
            typeof prior === 'string' &&
            (await fastForwardPorcelain(ctx.repoPath, RECOVERY_HELD, expected)) === prior &&
            (await incomingPathsAbsent(ctx.repoPath, local, tip))
          )
            await recordMove(null);
        } else if (result.kind !== 'ff') await recordMove(null);
        // A waiter's hold must not expose another task's identity or raw Git output.
        switch (result.kind) {
          case 'ff':
            return null;
          case 'held':
            return 'The checkout is in use.';
          case 'seed':
            return 'The plan base could not be read.';
          case 'projection':
            return 'Haive could not set aside the project files.';
          case 'changed':
            return 'The checkout or fetched base changed.';
          default:
            return 'Git refused the fast-forward. Check for local changes.';
        }
      }),
    );
  }

  fetching.add(repositoryId);
  try {
    attempt.reason = await sync();
  } catch (err) {
    if (err instanceof TaskCancelledError || err instanceof StepSupersededError) throw err;
    if (err instanceof OriginFetchBusyError) {
      for (const key of keys) recent.delete(key);
      return 'A fetch is already running.';
    }
    if (err instanceof LandingRecoveryError) {
      recent.set(repositoryId, { until: now() + landingRecoveryCooldownMs, reason: RECOVERY_HELD });
      ctx.logger.warn(
        { repositoryId, err: err.message },
        'claim landing recovery failed, retaining hold',
      );
      return RECOVERY_HELD;
    }
    if (err instanceof CheckoutUnavailableError || err instanceof RootClaimBusyError)
      attempt.reason = 'The checkout is busy or unavailable.';
    else {
      ctx.logger.warn(
        { repositoryId, err: scrubSecret(safeErrorMessage(err), null).slice(0, 500) },
        'claim landing sync failed, retaining hold',
      );
      attempt.reason = 'The base could not be synchronized with origin.';
    }
  } finally {
    fetching.delete(repositoryId);
  }
  return attempt.reason;
}

const CHECKOUT_BLOCKED = 'Another worktree or Git operation holds the base.';
const RECOVERY_HELD = 'Waiting to restore file ownership and project files.';

// Status cannot see ignored additions or empty directories. Include added trees
// (-t) and rename destinations. Keep the pin on any uncertain read.
async function incomingPathsAbsent(
  repoPath: string,
  before: string,
  tip: string,
): Promise<boolean> {
  const added = await gitRun(
    repoPath,
    [
      'diff-tree',
      '-r',
      '-t',
      '--name-only',
      '-z',
      '--no-renames',
      '--diff-filter=A',
      before,
      tip,
      '--',
    ],
    undefined,
    { encoding: 'latin1' },
  );
  if (added.code !== 0) return false;
  for (const raw of added.stdout.split('\0')) {
    if (!raw) continue;
    const name = utf8Name(raw);
    if (name === null || (await lstatNoFollow(repoPath, name, { strict: true }))) return false;
  }
  return true;
}

async function checkoutHold(
  repoPath: string,
  ref: string,
  allowedCheckout: 'root' | 'none',
): Promise<string | null> {
  const operation = await fastForwardOperationHold(repoPath, CHECKOUT_BLOCKED);
  if (operation) return operation;
  const held = (await worktreesHoldingBranch(repoPath, ref, true)).some(
    (dir) => allowedCheckout === 'none' || dir !== repoPath,
  );
  return held ? CHECKOUT_BLOCKED : null;
}

async function advanceFreeBranch(
  ctx: StepContext,
  owner: RootClaimHandle,
  repositoryId: string,
  ref: string,
  tracking: string,
  local: string,
  tip: string,
): Promise<string | null> {
  // The root may have switched branches since the first read. Require the
  // base to be free in every worktree under the lock before changing only its ref.
  return inMergeDirLock(planCheckoutDatabase(ctx.db), ctx.repoPath, async (tx) => {
    await boundedLockWait(tx, () => lockRepositoryTasksKey(tx, repositoryId));
    if (await baseCheckoutHolders(tx, ctx, repositoryId)) return 'The checkout is in use.';
    const [live] = await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(taskWriteTarget(ctx.taskId, { epoch: ctx.epoch! }));
    if (!live) throw new StepSupersededError(ctx.taskStepId);
    const hold = await checkoutHold(ctx.repoPath, ref, 'none');
    if (hold) return hold;
    ctx.throwIfCancelled();
    assertCheckoutMutationOwner(owner);
    const move = await gitRun(ctx.repoPath, ['update-ref', '--no-deref', '--stdin'], undefined, {
      input: Buffer.from(`verify ${tracking} ${tip}\nupdate ${ref} ${tip} ${local}\n`),
    });
    if (move.code === 0) return null;
    ctx.logger.warn(
      { repositoryId, stderr: scrubSecret(move.stderr, null).trim().slice(0, 500) },
      'claim landing update-ref refused, retaining hold',
    );
    return 'Git refused the fast-forward.';
  });
}

/** The merge-dir claim can outlive a worker even when the base already contains
 * the landing. Release only this step's root claim, never its integration claim. */
export async function recoverClaimLanding(
  ctx: StepContext,
  repositoryId: string,
  pending: { base: string; before: string; tip: string } | undefined,
  options: LandingFetchOptions,
): Promise<string | null> {
  const dir = { mergeDir: ctx.repoPath, stepId: ctx.taskStepId };
  try {
    await releaseMergeDir(ctx.db, dir);
    if (!pending) return await recoverSupersededLandings(ctx.db, options, ctx.taskId);
    // A hand-back belongs to the repository root, regardless of which release moved it.
    if (!beginRecovery(repositoryId, options)) return cooldownHold(repositoryId);
    const recoveryHold = async (db: StepContext['db']) => {
      if (
        isHostCheckout(ctx.repoPath) ||
        (await loadRepositoryRoot(db, repositoryId)) !== ctx.repoPath ||
        (await baseCheckoutHolders(db, ctx, repositoryId))
      )
        return RECOVERY_HELD;
      return fastForwardOperationHold(ctx.repoPath, RECOVERY_HELD);
    };
    await requireCheckoutAccess(ctx.db, repositoryId, { mode: 'mutation' });
    const hold = await recoveryHold(ctx.db);
    if (hold) return rememberHold(repositoryId, hold);
    ctx.throwIfCancelled();
    const result = await withCheckoutMutation(ctx.db, repositoryId, ctx.userId, (owner) =>
      withPlanCheckoutAccess({ mode: 'mutation', owner }, async () => {
        const db = planCheckoutDatabase(ctx.db);
        const claim = await claimMergeDir(db, { ...dir, taskId: ctx.taskId, epoch: ctx.epoch });
        if (claim.kind === 'held') return RECOVERY_HELD;
        try {
          const recheck = await recoveryHold(db);
          if (recheck) return recheck;
          return await finishLandingRecovery(ctx, repositoryId, pending, owner);
        } finally {
          await releaseMergeDir(db, dir);
        }
      }),
    );
    return result ? rememberHold(repositoryId, result) : null;
  } catch (err) {
    if (err instanceof TaskCancelledError || err instanceof StepSupersededError) throw err;
    ctx.logger.warn(
      { repositoryId, err: scrubSecret(safeErrorMessage(err), null) },
      'claim landing recovery failed, retaining hold',
    );
    return RECOVERY_HELD;
  }
}

/** Called under checkout and merge-dir exclusion. Git writes files before
 * advancing HEAD. An interrupted write can include new, still untracked paths,
 * so only the pinned commit pair bounds the files to return in that case. */
async function finishLandingRecovery(
  ctx: Parameters<typeof finishBaseMove>[0] & Partial<Pick<StepContext, 'throwIfCancelled'>>,
  repositoryId: string,
  pending: { base: string; before: string; tip: string },
  owner: RootClaimHandle,
): Promise<string | null> {
  const { repoPath } = ctx;
  const { base, before, tip } = pending;
  const unchanged = (await revParse(repoPath, `refs/heads/${base}`)) === before;
  // Even clean status misses ignored files and empty directories written before HEAD moved.
  if (unchanged) {
    const status = await fastForwardStatus(repoPath, RECOVERY_HELD);
    if (typeof status === 'object') return status.hold;
  }
  ctx.throwIfCancelled?.();
  assertCheckoutMutationOwner(owner);
  // A later writer may have advanced the root again. Keep the existing
  // before-to-worktree hand-back for that case.
  await withProjectionMove(() =>
    finishBaseMove(ctx, repositoryId, before, new Map(), true, unchanged ? tip : undefined),
  );
  return null;
}

// A poll inside the cooldown repeats what the last attempt saw, so a stale index.lock stays named.
function cooldownHold(repositoryId: string): string {
  return recent.get(repositoryId)?.reason ?? RECOVERY_HELD;
}

function rememberHold(repositoryId: string, reason: string): string {
  const attempt = recent.get(repositoryId);
  if (attempt) recent.set(repositoryId, { ...attempt, reason });
  return reason;
}

function beginRecovery(
  repositoryId: string,
  { now = Date.now, landingRecoveryCooldownMs = LANDING_RECOVERY_COOLDOWN_MS }: LandingFetchOptions,
  start = now(),
): boolean {
  if ((recent.get(repositoryId)?.until ?? 0) > start) return false;
  recent.set(repositoryId, { until: start + landingRecoveryCooldownMs, reason: RECOVERY_HELD });
  return true;
}

/** Supersession detaches the pointer but keeps the pre-Git journal intact. A new
 * poll drains its task's pins first. The minute sweep needs no live task or poll. */
export async function recoverSupersededLandings(
  db: Database,
  options: LandingFetchOptions = {},
  taskId?: string,
): Promise<string | null> {
  // The background sweep has no polling task to exclude.
  const holders = { rootOnly: true, excludeTaskId: taskId };
  const parks = schema.taskClaimParks;
  const ended = inArray(schema.tasks.status, ['failed', 'cancelled']);
  // Measure from the sweep tick so query latency cannot cost the next minute's retry.
  const start = (options.now ?? Date.now)();
  const batch = options.recoveryBatchSize ?? LANDING_RECOVERY_BATCH;
  // Failure can stop polling without superseding the park. Only the background
  // sweep takes over a waiting pin from an ended task.
  const eligible = or(
    eq(parks.state, 'superseded'),
    taskId ? undefined : and(eq(parks.state, 'waiting'), ended),
  );
  const rows = await db
    .select({
      id: parks.id,
      state: parks.state,
      waiterTaskId: parks.waiterTaskId,
      taskStepId: parks.taskStepId,
      resumeState: parks.resumeState,
    })
    .from(parks)
    .where(
      and(
        sql`${parks.resumeState} ? 'landingMove'`,
        // A task left behind by repository deletion cannot make progress.
        sql`exists (select 1 from ${schema.tasks}
          where ${schema.tasks.id} = ${parks.waiterTaskId}
            and ${schema.tasks.repositoryId} is not null and ${eligible})`,
        taskId ? eq(parks.waiterTaskId, taskId) : undefined,
      ),
    )
    .orderBy(
      sql`${parks.resumeState} -> 'landingMove' -> 'lastAttemptAt' asc nulls first`,
      parks.id,
    )
    .limit(batch);
  // A scoped poll cannot resume until it knows there are no older pins left.
  let hold: string | null = taskId !== undefined && rows.length === batch ? RECOVERY_HELD : null;
  for (const park of rows) {
    const original = park.resumeState;
    if (!original?.landingMove) continue;
    try {
      const { landingMove, ...rest } = claimParkEnvelopeSchema.parse(original);
      if (!landingMove) continue;
      const waiter = and(
        eq(schema.tasks.id, park.waiterTaskId),
        park.state === 'waiting' ? ended : undefined,
      );
      const task = await db.query.tasks.findFirst({
        where: waiter,
        columns: { repositoryId: true, userId: true },
      });
      const repositoryId = task?.repositoryId;
      if (!repositoryId || !beginRecovery(repositoryId, options, start)) {
        hold ??= repositoryId ? cooldownHold(repositoryId) : RECOVERY_HELD;
        continue;
      }
      // Record only the park that took the repository cooldown. Commit before
      // recovery so even a failed hand-back moves it behind the other pins.
      const samePark = and(eq(parks.id, park.id), eq(parks.state, park.state));
      const attempted = {
        ...rest,
        landingMove: { ...landingMove, lastAttemptAt: start },
      };
      const [stamped] = await db
        .update(parks)
        .set({ resumeState: attempted })
        .where(and(samePark, eq(parks.resumeState, original)))
        .returning({ id: parks.id });
      if (!stamped) {
        hold ??= RECOVERY_HELD;
        continue;
      }
      // A contender can stamp this pin and then lose the root claim. Ignore only
      // its scheduling timestamp for both the locked read and the final clear.
      const pin = { ...rest, landingMove: { ...landingMove } };
      delete pin.landingMove.lastAttemptAt;
      const target = and(
        samePark,
        sql`${parks.resumeState} #- '{landingMove,lastAttemptAt}' = ${sql.param(pin, parks.resumeState)}`,
      );
      const repoPath = await loadRepositoryRoot(db, repositoryId);
      if (
        !repoPath ||
        isHostCheckout(repoPath) ||
        (await checkoutHoldingTasks(db, repositoryId, holders))
      ) {
        hold ??= RECOVERY_HELD;
        continue;
      }
      const reason = await withCheckoutMutation(db, repositoryId, task.userId, (owner) =>
        withPlanCheckoutAccess({ mode: 'mutation', owner }, () =>
          // A terminal task cannot claim a merge dir. Hold the dir lock through
          // recovery, including release of this step's leftover root claim.
          inMergeDirLock(planCheckoutDatabase(db), repoPath, async (tx) => {
            // Another poll may have settled this pin since the sweep read it.
            const [owed] = await tx.select({ id: parks.id }).from(parks).where(target);
            if (!owed) return null;
            // A revival while acquiring the lease gives the waiting park back to its poll.
            if (
              park.state === 'waiting' &&
              !(await tx.query.tasks.findFirst({
                where: waiter,
                columns: { id: true },
              }))
            )
              return RECOVERY_HELD;
            await releaseMergeDir(tx, { mergeDir: repoPath, stepId: park.taskStepId });
            const claim = await tx.query.mergeDirClaims.findFirst({
              where: eq(schema.mergeDirClaims.mergeDir, repoPath),
            });
            if (
              (claim && (await liveClaimHolder(tx, claim))) ||
              (await loadRepositoryRoot(db, repositoryId)) !== repoPath ||
              (await checkoutHoldingTasks(tx, repositoryId, holders))
            )
              return RECOVERY_HELD;
            const blocked = await fastForwardOperationHold(repoPath, RECOVERY_HELD);
            if (blocked) return blocked;
            const pending = await finishLandingRecovery(
              { db, repoPath, logger },
              repositoryId,
              landingMove,
              owner,
            );
            if (pending) return pending;
            const cleared = await tx
              .update(parks)
              .set({ resumeState: rest })
              .where(target)
              .returning({ id: parks.id });
            return cleared.length === 1 ? null : RECOVERY_HELD;
          }),
        ),
      );
      if (reason) hold = rememberHold(repositoryId, reason);
    } catch (err) {
      hold ??= RECOVERY_HELD;
      logger.warn(
        { parkId: park.id, err: scrubSecret(safeErrorMessage(err), null) },
        'claim landing recovery deferred',
      );
    }
  }
  return hold;
}
