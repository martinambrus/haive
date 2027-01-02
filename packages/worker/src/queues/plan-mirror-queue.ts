import { ToolOutputError } from '../tool-output-error.js';
import { landPlanMergeWithRecovery } from '../step-engine/fast-forward.js';
import {
  planCheckoutAccess,
  planCheckoutDatabase,
  withPlanCheckoutAccess,
} from '../repo/checkout-access-scope.js';
import { assertCheckoutMutationOwner, withCheckoutMutation } from '@haive/shared/checkout-access';
import { withSettledTransaction } from '@haive/database';
import { withProjectionMove } from '../project-state/projection-move.js';
import { runProjectStatePush, commitProjectStatePush } from '../project-state/push.js';
import { safeProcessor } from './safe-processor.js';
import { Queue, Worker, type Job } from 'bullmq';
import { and, asc, eq, inArray, isNull, lt } from 'drizzle-orm';
import { lockRepositoryTasksKey, schema } from '@haive/database';
import {
  CHECKOUT_HOLDING_TASK_STATUSES,
  PLAN_MIRROR_JOB_NAMES,
  QUEUE_NAMES,
  logger,
  type PlanMergeConflict,
  type PlanMirrorJobPayload,
  type PlanMirrorJobResult,
} from '@haive/shared';
import { lockPlanMerge } from '@haive/shared/plan';
import { lockPlanScratch, planScratchRefusal } from '@haive/shared/plan-merge-admission';
import { safeErrorDetails, safeErrorForTransport, scrubErrorPaths } from '@haive/shared/logger';
import type {
  HaiveDataFailure,
  HaiveDataRefusal,
  HaiveDataSavePayload,
  HaiveDataSaveResult,
} from '@haive/shared/haive-data';
import type {
  ProjectStateResolvePayload,
  ProjectStateResolveResult,
} from '@haive/shared/project-state';
import { resolveProjectStateConflict } from '../project-state/resolve.js';
import { markProjectStatesDirtyAtBoot, sweepDirtyProjectStates } from '../project-state/refresh.js';
import { sweepKeptProjectionMetadata } from '../project-state/kept-metadata-recovery.js';
import {
  observeCheckoutBranch,
  sweepCheckoutRepositories,
  watchCheckout,
  type CheckoutWatchResult,
} from '../project-state/watch.js';
import {
  MOVE_ATTEMPTS,
  putBackProjections,
  recoverAfterMoveFailure,
  restoreProjectionsInTx,
  resyncWithKeptMetadata,
  setAsideHaiveProjections,
  type CheckoutFence,
  type KeptFiles,
} from '../project-state/set-aside.js';
import { getDb } from '../db.js';
import { getBullRedis } from '../redis.js';
import { resolveGitEnv } from '../secrets/user-git-identity.js';
import { pushApproval } from '@haive/shared/git-origin';
import {
  detectOrigin,
  getOriginIdentities,
  matchesOrigin,
  gitRun,
  pushBranch,
  PushMismatchError,
} from '../repo/git-push.js';
import { gitGaveNoAnswer } from '../repo/git-exec.js';
import {
  detachedWorktrees,
  requireUsableGit,
  UnusableWorktreeError,
} from '../repo/git-workspace.js';
import { checkoutHoldingTasks } from '../repo/refresh.js';
import { handBackAfterMove } from '../step-engine/git-merge.js';
import {
  PlanMirrorHeldError,
  advancePlanBaseFromCommit,
  flushPlanMirrorForRepository,
  recordPlanMirrorError,
  reconcilePlanFromCheckout,
  seedPlanBaseFromCheckout,
  stampPlanMirrorHashesAtBoot,
} from '../plan/mirror.js';
import { commitPlanSnapshotFiles } from '../plan/snapshot-git.js';
import {
  abortMerge,
  commitMerge,
  divergence,
  planMergeWorktreePath,
  preparePlanMergeWorktree,
  PLAN_MERGE_LIVE_STATUSES,
  fetchOrigin,
  headCommit,
  idleScratch,
  mergeOriginInto,
  removePlanMergeWorktree,
  withTemporaryPlanWorktree,
} from '../plan/merge.js';
import { moveAsideRecordedLeftovers } from '../plan/merge-baseline.js';
import { pruneJobSchedulers } from './job-scheduler-prune.js';

const SWEEP_EVERY_MS = 10_000;
const SWEEP_JOB_ID = 'plan-mirror-dirty-sweep';
const CHECKOUT_SWEEP_JOB_ID = 'project-state-checkout-sweep';

export async function sweepCheckouts(): Promise<number> {
  const queue = new Queue(QUEUE_NAMES.PLAN_MIRROR, { connection: getBullRedis() });
  try {
    return await sweepCheckoutRepositories(getDb(), (repositoryId) =>
      queue.add(
        PLAN_MIRROR_JOB_NAMES.SYNC_CHECKOUT,
        { repositoryId } satisfies PlanMirrorJobPayload,
        { jobId: `checkout-sync-${repositoryId}`, removeOnComplete: true, removeOnFail: true },
      ),
    );
  } finally {
    await queue.close();
  }
}
const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive',
  GIT_AUTHOR_EMAIL: 'worker@haive.local',
  GIT_COMMITTER_NAME: 'Haive',
  GIT_COMMITTER_EMAIL: 'worker@haive.local',
};
const PULL_BUSY = 'this repository has a task in flight; finish or cancel it before pulling';
const SAVE_BUSY =
  'this repository has a task in flight; the plan commit stays local and nothing was pushed; finish or cancel it before saving and pushing';

/** A Save or Pull that did not run (a task in flight, a held or refused move, an open merge
 *  conversation): the api answers it 409 and `last_error` never records it. */
export class PlanMirrorRefusal extends Error {
  override readonly name = 'PlanMirrorRefusal';
  constructor(
    message: string,
    readonly refusal?: HaiveDataRefusal,
  ) {
    super(message);
  }
}

/** Keeps the plan Save's thrown-error contract, while the data scope can carry the same
 * structural precondition across the queue as a result. No diagnostic text is classified. */
export class SavePreconditionError extends Error {
  constructor(
    message: string,
    readonly refusal: HaiveDataRefusal,
  ) {
    super(message);
  }
}

async function requireOwnedRepository(repositoryId: string, userId?: string) {
  const repo = await getDb().query.repositories.findFirst({
    where: userId
      ? and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, userId))
      : eq(schema.repositories.id, repositoryId),
    columns: {
      id: true,
      userId: true,
      credentialsSecretId: true,
      remoteUrl: true,
    },
  });
  if (!repo) throw new Error('repository not found');
  return repo;
}

async function resultFor(
  repositoryId: string,
  files: string[],
  extra: Pick<
    PlanMirrorJobResult,
    'committed' | 'commitSha' | 'pushed' | 'upstreamError' | 'branch' | 'pulled' | 'conflict'
  >,
): Promise<PlanMirrorJobResult> {
  const state = await getDb().query.planMirrorState.findFirst({
    where: eq(schema.planMirrorState.repositoryId, repositoryId),
    columns: { revision: true, writtenRevision: true },
  });
  return {
    repositoryId,
    revision: state?.revision ?? 0,
    writtenRevision: state?.writtenRevision ?? 0,
    files,
    ...extra,
  };
}

async function refresh(repositoryId: string, userId?: string): Promise<PlanMirrorJobResult> {
  await requireOwnedRepository(repositoryId, userId);
  try {
    const { files } = await flushPlanMirrorForRepository(getDb(), repositoryId);
    return resultFor(repositoryId, files, {
      committed: false,
      commitSha: null,
      pushed: false,
      branch: null,
    });
  } catch (err) {
    await recordPlanMirrorError(getDb(), repositoryId, err).catch(() => undefined);
    throw err;
  }
}

/** Explicit save has a stronger contract than an asynchronous refresh: do not
 *  let a mutation racing the file write produce a knowingly old commit. The
 *  conditional writtenRevision update in writePlanMirror exposes that race;
 *  retry a bounded number of times until the two revisions meet. */
export async function flushCurrentPlanMirror(
  repositoryId: string,
): Promise<{ files: string[]; repoPath: string }> {
  let last: { files: string[]; repoPath: string } | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    last = await flushPlanMirrorForRepository(getDb(), repositoryId);
    const state = await getDb().query.planMirrorState.findFirst({
      where: eq(schema.planMirrorState.repositoryId, repositoryId),
      columns: { revision: true, writtenRevision: true },
    });
    if (state && state.revision === state.writtenRevision) return last;
  }
  throw new SavePreconditionError(
    'the plan changed repeatedly while its snapshot was being saved; try again',
    { code: 'projections_changing' },
  );
}

async function requireGitCheckout(repoPath: string, refusal: string): Promise<void> {
  if (!(await requireUsableGit(repoPath)))
    throw new SavePreconditionError(refusal, { code: 'not_git_checkout' });
}

async function currentBranch(repoPath: string): Promise<string | null> {
  const res = await gitRun(repoPath, ['branch', '--show-current']);
  if (res.code !== 0) {
    throw new ToolOutputError(
      `git branch failed in ${repoPath}: ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return res.stdout.trim() || null;
}

export interface IntegrateOutcome {
  landed: boolean;
  previousCommit: string | null;
  conflict?: PlanMergeConflict;
  /** Tasks holding the checkout when it was to move; it did not. */
  held?: number;
  /** Why Haive's own files could not make way for the move; it did not happen. */
  refused?: string;
  refusal?: HaiveDataRefusal;
}

/**
 * Bring `origin/<branch>` into the checkout, or report why it cannot be done here.
 *
 * One path for both directions. Save used never to fetch at all and Pull was
 * `--ff-only`, so a remote with any commit of its own stopped both — including the
 * ordinary case of a GitHub repository created with a README, which shares no
 * history with a blank Haive one at all.
 *
 * The merge happens in a scratch worktree and the branch only ever FAST-FORWARDS
 * onto the result, so a failure at any point leaves the checkout exactly where it
 * was. On a conflict this aborts and removes the worktree rather than leaving a live
 * merge behind: the resolution conversation is a task, it builds its own worktree,
 * and two owners for one mid-merge tree is how a half-resolved state outlives the
 * thing that made it.
 *
 * Haive's own pending projection files are set aside before the branch moves: `kept` holds
 * them, and they are put back here unless the checkout moved, when the caller re-syncs.
 */
export const integrateOrigin: typeof integrateOriginInMove = (...args) =>
  withProjectionMove(() => integrateOriginInMove(...args));

async function integrateOriginInMove(args: {
  repositoryId: string;
  repoPath: string;
  branch: string;
  userId: string;
  credentialId?: string | null;
  identity: Record<string, string>;
  kept: KeptFiles;
  onLanded?: (sha: string) => void;
}): Promise<IntegrateOutcome> {
  const db = planCheckoutDatabase(getDb());
  const previousCommit = await headCommit(args.repoPath);

  const access = {
    db,
    userId: args.userId,
    remoteUrl: args.credentialId
      ? (
          await db.query.repositories.findFirst({
            where: eq(schema.repositories.id, args.repositoryId),
            columns: { remoteUrl: true },
          })
        )?.remoteUrl
      : null,
    ...(args.credentialId ? { credentialId: args.credentialId } : {}),
  };
  const originBranch = await fetchOrigin({
    ...access,
    repoPath: args.repoPath,
    branch: args.branch,
  });
  const gap = await divergence(args.repoPath, args.branch, originBranch, access);
  const putBack = () => putBackProjections(db, args.repositoryId, args.repoPath, args.kept);
  if (gap.behind === 0) {
    await putBack();
    return { landed: false, previousCommit };
  }

  const fence = (conn: Parameters<typeof checkoutHoldingTasks>[0]) =>
    checkoutHoldingTasks(conn, args.repositoryId);
  for (let attempt = 1; ; attempt++) {
    const aside = await setAsideHaiveProjections(db, args.repositoryId, args.repoPath, fence);
    if (aside.outcome === 'held' || aside.outcome === 'refused') {
      await putBack();
      return aside.outcome === 'held'
        ? { landed: false, previousCommit, held: aside.holding }
        : {
            landed: false,
            previousCommit,
            refused: aside.reason,
            refusal: { code: aside.code, file: aside.file },
          };
    }
    if (aside.outcome === 'set-aside') {
      for (const [file, was] of aside.kept) if (!args.kept.has(file)) args.kept.set(file, was);
    }

    // What an abandoned conversation's fixers left is moved aside and reported in a transaction of
    // its own, committed before the merge below can remove the worktree: a later failure of that
    // merge rolls back nothing the report wrote. A failure to move it aside fails the save with the
    // worktree kept.
    const reports: (() => Promise<void>)[] = [];
    // A failure after the report was written (an index git would not give up) still commits it.
    let createdAt: string | null | undefined;
    const failedAfterReport = await withSettledTransaction(db, async (tx) => {
      let phase: 'relocating' | 'reported' = 'relocating';
      await lockPlanMerge(tx, args.repositoryId);
      await refuseOpenPlanMerge(tx, args.repositoryId);
      createdAt = await prepareOptionalScratch(args.repoPath);
      if (createdAt === undefined) return null;
      const worktree = planMergeWorktreePath(args.repoPath);
      try {
        await moveAsideRecordedLeftovers(
          tx,
          args.repositoryId,
          worktree,
          `origin/${args.branch}`,
          (mark) => {
            phase = 'reported';
            reports.push(mark);
          },
        );
      } catch (err) {
        if (phase === 'relocating') throw err;
        return { error: err };
      }
      return null;
    });
    for (const markReported of reports) await markReported();
    if (failedAfterReport) throw failedAfterReport.error;
    // A file found rewritten ends the transaction unmoved and goes back to the set-aside.
    const moved = await withSettledTransaction(db, async (tx) => {
      await lockPlanMerge(tx, args.repositoryId);
      // The api refuses a save while a conversation is open, but one can open after that check.
      await refuseOpenPlanMerge(tx, args.repositoryId);
      return mergeInScratch(tx, args, gap, previousCommit, fence, createdAt);
    });
    if (moved.retry && attempt < MOVE_ATTEMPTS) continue;
    const { retry, movedFrom, ...outcome } = moved;
    if (movedFrom !== undefined) await handBackAfterMove(args.repoPath, movedFrom);
    if (!outcome.landed) await putBack();
    return retry
      ? {
          ...outcome,
          refused: "Haive's project files kept changing under the move",
          refusal: { code: 'projection_rewritten', file: '.haive-data' },
        }
      : outcome;
  }
}

/** Refuses while a merge conversation is open: the api checks before queuing, but one can open after. */
async function refuseOpenPlanMerge(
  tx: Parameters<typeof restoreProjectionsInTx>[0],
  repositoryId: string,
): Promise<void> {
  const [open] = await tx
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.tasks.type, 'plan_merge'),
        inArray(schema.tasks.status, [...PLAN_MERGE_LIVE_STATUSES]),
      ),
    )
    .limit(1);
  if (open)
    throw new PlanMirrorRefusal('A merge conversation is open for this repository', {
      code: 'plan_merge',
      taskId: open.id,
    });
}

// Save and Pull merge elsewhere. An unusable registration belongs to the
// conversation, but a failed listing or a failed move still stops the operation.
async function prepareOptionalScratch(repoPath: string): Promise<string | null | undefined> {
  try {
    return await preparePlanMergeWorktree(repoPath);
  } catch (error) {
    if (error instanceof UnusableWorktreeError) return undefined;
    throw error;
  }
}

async function mergeInScratch(
  tx: Parameters<typeof restoreProjectionsInTx>[0],
  args: Parameters<typeof integrateOrigin>[0],
  gap: Awaited<ReturnType<typeof divergence>>,
  previousCommit: string | null,
  fence: CheckoutFence,
  createdAt: string | null | undefined,
): Promise<IntegrateOutcome & { retry?: true; movedFrom?: string }> {
  // What an abandoned conversation's fixers left was moved aside and reported before this.
  const prepared =
    createdAt === undefined ? undefined : await prepareOptionalScratch(args.repoPath);
  const head = await headCommit(args.repoPath);

  // A failed conversation is no longer live, but its detached commit or staged answer
  // still needs confirmation. Leave both the answer and its reference intact for Retry.
  // Save and Pull never merge in the conversation scratch: a stop during that merge would
  // leave an answer no conversation owns, and Resolve would refuse it. A temporary
  // worktree left by a stop is reaped.
  // Only a new or idle scratch at the checkout tip is disposable. Release it before
  // taking the creation lock so worktree removal cannot delay task starts.
  if (prepared !== undefined) {
    const scratch = planMergeWorktreePath(args.repoPath);
    const saved = await headCommit(scratch);
    const created = prepared ?? createdAt;
    if (saved === head && (await idleScratch(args.repoPath, scratch, created === saved)))
      await removePlanMergeWorktree(args.repoPath);
  }
  const merged = await withTemporaryPlanWorktree(args.repoPath, head, merge);
  if (typeof merged !== 'string') return { landed: false, previousCommit, conflict: merged };
  const sha = merged;
  // Every task's start and every revival take this lock, so none lands between the fence and the move.
  await lockRepositoryTasksKey(tx, args.repositoryId);
  const check = await restoreProjectionsInTx(tx, args.repositoryId, args.repoPath);
  if (check.outcome === 'retry') return { landed: false, previousCommit, retry: true };
  if (check.outcome === 'refused') {
    return {
      landed: false,
      previousCommit,
      refused: check.reason,
      refusal: { code: check.code, file: check.file },
    };
  }
  const holding = await fence(tx);
  if (holding > 0) return { landed: false, previousCommit, held: holding };
  const movedFrom = await landPlanMergeWithRecovery(args.repoPath, args.branch, sha);
  args.onLanded?.(sha);
  return { landed: true, previousCommit, movedFrom };

  async function merge(worktree: string): Promise<string | PlanMergeConflict> {
    const attempt = await mergeOriginInto(worktree, args.branch, gap.unrelated, args.identity);
    if (attempt.clean) return commitMerge(worktree, `Merge origin/${args.branch}`, args.identity);
    await abortMerge(worktree);
    return {
      paths: [...attempt.conflicts, ...attempt.undecodableShown],
      unrelated: attempt.unrelated,
      autoResolved: attempt.autoResolved,
    };
  }
}

type SaveRepository = Awaited<ReturnType<typeof requireOwnedRepository>>;
export interface SaveScope {
  repo: SaveRepository;
  payload: PlanMirrorJobPayload;
  repoPath: string;
  message: string;
  identity: Record<string, string>;
}
export interface SaveSeams {
  /** Optional data-scope reporting; the plan Save retains its existing error contract. */
  onFailure?(err: unknown, code: HaiveDataFailure['code']): void;
  onLanded?(sha: string): void;
  onPushed?(sha: string, upstreamError?: string): void;
  prepare(
    repo: SaveRepository,
    payload: PlanMirrorJobPayload,
  ): Promise<{ files: string[]; repoPath: string; message?: string; expectedBranch?: string }>;
  commit(scope: SaveScope): Promise<{ committed: boolean; commitSha: string | null }>;
  afterLanding(scope: SaveScope & { kept: KeptFiles }): Promise<void>;
  /** Runs after integration has released its transaction/locks; never for a refused/conflicted move. */
  beforePush?(scope: SaveScope): Promise<{ committed: boolean; commitSha: string | null } | null>;
}

const planSaveSeams: SaveSeams = {
  async prepare(repo) {
    const prepared = await flushCurrentPlanMirror(repo.id);
    if (prepared.files.length === 0) throw new Error('the repository has no plan snapshot to save');
    return prepared;
  },
  commit: ({ repoPath, message, identity }) =>
    commitPlanSnapshotFiles({ repoPath, message, identity }),
  async beforePush({ repo, repoPath, identity }) {
    const access = planCheckoutAccess();
    // integrateOrigin has ended its transaction. The state commit takes its own ordered
    // projection locks here, once, with no nested pool operation or merge-lock reacquisition.
    return runProjectStatePush(
      planCheckoutDatabase(getDb()),
      { repositoryId: repo.id, sourcePath: repoPath },
      () =>
        withSettledTransaction(getDb(), (tx) =>
          commitProjectStatePush(tx, {
            repositoryId: repo.id,
            sourcePath: repoPath,
            targetPath: repoPath,
            identity,
            ...(access.mode === 'mutation' && access.owner ? { checkoutOwner: access.owner } : {}),
          }),
        ),
    );
  },
  async afterLanding({ repo, repoPath, message, identity, kept }) {
    await reconcilePlanFromCheckout(getDb(), repo.id, repoPath);
    await flushPlanMirrorForRepository(getDb(), repo.id);
    await commitPlanSnapshotFiles({ repoPath, message, identity });
    if (!(await resyncWithKeptMetadata(planCheckoutDatabase(getDb()), repo.id, repoPath, kept)))
      throw new Error('project state re-sync failed before pushing');
  },
};

async function withPlanMutation<T>(
  payload: PlanMirrorJobPayload,
  run: () => Promise<T>,
): Promise<T> {
  if (!payload.repositoryId || !payload.userId) throw new Error('repositoryId and userId required');
  await requireOwnedRepository(payload.repositoryId, payload.userId);
  return withCheckoutMutation(getDb(), payload.repositoryId, payload.userId, (owner) =>
    withPlanCheckoutAccess({ mode: 'mutation', owner }, async () => {
      assertCheckoutMutationOwner(owner);
      const result = await run();
      assertCheckoutMutationOwner(owner);
      return result;
    }),
  );
}

// Only these Git refusals need intervention before another Discard.
// A live merge can also throw PlanMirrorRefusal and may finish on its own.
class PlanDiscardBlocked extends PlanMirrorRefusal {}
type DiscardBlockedResult = { discardBlocked: string };

// The API sees local folders through a read-only mount. Only the worker
// can discard a scratch there, and the answer may have changed since GET.
export async function discardUnownedPlanMerge(payload: PlanMirrorJobPayload): Promise<boolean> {
  const { repositoryId, scratchId } = payload;
  const refuse = (reason: string, exitCode?: number) => {
    logger.warn({ repositoryId, reason, exitCode }, 'plan merge discard refused');
    return false;
  };
  if (!repositoryId || !scratchId) return refuse('invalid_request');
  return withPlanMutation(payload, () =>
    withSettledTransaction(getDb(), async (tx) => {
      const repo = await tx.query.repositories.findFirst({
        where: eq(schema.repositories.id, repositoryId),
        columns: { storagePath: true, localPath: true },
      });
      const root = repo?.storagePath ?? repo?.localPath;
      if (!repo || !root) return refuse('checkout_missing');
      const ids = await lockPlanScratch(tx, repositoryId, root);
      for (const id of ids) await refuseOpenPlanMerge(tx, id);
      const refusal = await planScratchRefusal(tx, repositoryId, root);
      if (refusal?.reason !== 'plan_merge_unowned' || refusal.scratchId !== scratchId)
        return refuse('answer_changed');
      const scratch = planMergeWorktreePath(root);
      if (!(await detachedWorktrees(root)).includes(scratch)) {
        refuse('not_detached');
        throw new PlanDiscardBlocked(
          'The saved merge is not a registered detached worktree. Ask the folder owner to check its registration and any checked-out branch, then reload the plan.',
        );
      }
      const commit = await headCommit(scratch);
      // Removing this registration also drops its per-worktree refs. A prune or
      // the normal cancellation sweep could remove unrelated worktrees.
      const removed = await gitRun(root, ['worktree', 'remove', '--force', scratch]);
      if (removed.code !== 0) {
        refuse('remove_failed', removed.code);
        throw new PlanDiscardBlocked(
          'Git could not remove the saved merge. Ask the folder owner to check for active Git processes and unlock the worktree if safe, then reload the plan.',
        );
      }
      logger.info({ repositoryId, commit }, 'discarded unowned plan merge');
      return true;
    }),
  );
}

export async function save(payload: PlanMirrorJobPayload): Promise<PlanMirrorJobResult> {
  return withPlanMutation(payload, () => saveCore(payload, planSaveSeams));
}

export async function saveCore(
  payload: PlanMirrorJobPayload,
  seams: SaveSeams,
): Promise<PlanMirrorJobResult> {
  if (!payload.repositoryId || !payload.userId) throw new Error('repositoryId and userId required');
  const repo = await requireOwnedRepository(payload.repositoryId, payload.userId);
  let files: string[] = [];
  let repoPath = '';
  let committed = false;
  let failureCode: HaiveDataFailure['code'] = 'save_failed';
  try {
    const prepared = await seams.prepare(repo, payload);
    ({ files, repoPath } = prepared);

    await requireGitCheckout(
      repoPath,
      'repository snapshot cannot be committed because this is not a Git checkout',
    );

    const resolved = await resolveGitEnv(getDb(), {
      userId: payload.userId,
      repositoryId: repo.id,
    });
    const identity = Object.keys(resolved).length > 0 ? resolved : FALLBACK_GIT_IDENTITY;
    const message = payload.commitMessage?.trim() || prepared.message || 'docs: save project plan';
    const scope = { repo, payload, repoPath, message, identity };
    let commitSha: string | null;
    ({ committed, commitSha } = await seams.commit(scope));

    // The commit has landed: only a push needs the branch, so a failed read fails only a push.
    failureCode = 'branch_unreadable';
    const branch = payload.push
      ? await currentBranch(repoPath)
      : await currentBranch(repoPath).catch(() => null);
    let pushed = false;
    let upstreamError: string | undefined;
    if (prepared.expectedBranch !== undefined && branch !== prepared.expectedBranch)
      throw new PlanMirrorRefusal('the checkout branch changed while saving', {
        code: 'checkout_changed',
      });
    if (payload.push) {
      if (!branch)
        throw new SavePreconditionError('cannot push a plan snapshot from a detached HEAD', {
          code: 'detached_head',
        });
      failureCode = 'origin_unreadable';
      const origin = await getOriginIdentities(repoPath);
      if (!origin) {
        throw new SavePreconditionError('this repository has no origin remote to push to', {
          code: 'no_origin',
        });
      }
      const approved = origin.identities[0]!;
      if (!matchesOrigin(origin, approved) || payload.pushApproval !== pushApproval(approved))
        throw new PushMismatchError();
      failureCode = 'integration_failed';
      const kept: KeptFiles = new Map();
      const before = await headCommit(repoPath);
      try {
        // Integrate BEFORE pushing rather than pushing and reading the rejection: a
        // push that fails prints a hint git is free to reword, and branching on that
        // text would break silently on a git upgrade. Ahead/behind counts say the same
        // thing structurally.
        const integrated = await integrateOrigin({
          repositoryId: repo.id,
          repoPath,
          branch,
          userId: payload.userId,
          credentialId: repo.credentialsSecretId,
          identity,
          kept,
          ...(seams.onLanded ? { onLanded: seams.onLanded } : {}),
        });
        if (integrated.held !== undefined)
          throw new PlanMirrorRefusal(SAVE_BUSY, {
            code: 'integration_held',
            count: integrated.held,
          });
        if (integrated.refused !== undefined) {
          throw new PlanMirrorRefusal(
            `${integrated.refused}; the plan commit stays local and nothing was pushed`,
            integrated.refusal ?? { code: 'integration_refused' },
          );
        }
        if (integrated.conflict) {
          // Nothing was pushed and nothing was lost — the plan commit above stands and
          // the checkout never moved. The caller offers the resolution conversation.
          return resultFor(repo.id, files, {
            committed,
            commitSha,
            pushed: false,
            branch,
            conflict: integrated.conflict,
          });
        }
        if (integrated.landed) {
          // The merge brought in the other side's plan; fold it into the database and
          // rewrite the files, exactly as a pull does, so what is pushed is the union
          // rather than only this side.
          await seams.afterLanding({ ...scope, kept });
        }
      } catch (err) {
        return await recoverAfterMoveFailure(
          planCheckoutDatabase(getDb()),
          repo.id,
          repoPath,
          kept,
          before,
          err,
        );
      }
      const carried = await seams.beforePush?.(scope);
      if (carried?.committed) {
        committed = true;
        commitSha = carried.commitSha ?? commitSha;
      }
      failureCode = 'branch_tip_unreadable';
      const upstream = await gitRun(repoPath, ['rev-parse', '--abbrev-ref', '@{upstream}']);
      const head = await gitRun(repoPath, [
        'rev-parse',
        '--verify',
        `refs/heads/${branch}^{commit}`,
      ]);
      const pushedHead = head.code === 0 ? head.stdout.trim() : null;
      if (!pushedHead) {
        throw new Error(
          'could not read branch tip; the plan commit is saved locally, retry the push',
        );
      }
      if (
        prepared.expectedBranch !== undefined &&
        (await currentBranch(repoPath)) !== prepared.expectedBranch
      )
        throw new PlanMirrorRefusal('the checkout branch changed before pushing', {
          code: 'checkout_changed',
        });
      failureCode = 'push_failed';
      ({ upstreamError } = await pushBranch({
        approvedOrigin: approved,
        sha: pushedHead,
        cwd: repoPath,
        branch,
        setUpstream: upstream.code !== 0 && !gitGaveNoAnswer(upstream),
        ...(repo.credentialsSecretId ? { credentialId: repo.credentialsSecretId } : {}),
        db: getDb(),
        remoteUrl: repo.remoteUrl,
        userId: payload.userId,
      }));
      pushed = true;
      seams.onPushed?.(pushedHead, upstreamError);
      failureCode = 'save_failed';
      await advancePlanBaseFromCommit(getDb(), repo.id, repoPath, pushedHead, branch);
    }

    return resultFor(repo.id, files, {
      committed,
      commitSha,
      pushed,
      branch,
      ...(upstreamError ? { upstreamError } : {}),
    });
  } catch (err) {
    if (err instanceof PushMismatchError) {
      const outcome = committed
        ? 'Push skipped. Your commit was kept locally.'
        : 'Nothing was pushed.';
      const message =
        outcome +
        ' Every fetch and push address of origin must match the approved destination. Remove extra addresses or push rewrites in the repository terminal, or use Change remote on the Repositories page. Refresh the page, review the destination and choose Save & push again.';
      throw new PlanMirrorRefusal(message, { code: 'origin_mismatch', message });
    }
    if (seams.onFailure) seams.onFailure(err, failureCode);
    else if (!(err instanceof PlanMirrorRefusal)) {
      await recordPlanMirrorError(getDb(), repo.id, err).catch(() => undefined);
    }
    throw err;
  }
}

/**
 * The only direction that reads the repository INTO the database.
 *
 * The checkout only fast-forwards, onto a merge made in a scratch worktree.
 * A diverged branch is a real merge, with conflicts a person
 * has to resolve in a checkout; doing it here would either lose one side or
 * leave a half-merged tree that every later step then runs against. Refusing and
 * saying why is the honest option.
 */
export const pull: typeof pullInMove = (payload) =>
  withPlanMutation(payload, () => withProjectionMove(() => pullInMove(payload)));

async function pullInMove(payload: PlanMirrorJobPayload): Promise<PlanMirrorJobResult> {
  if (!payload.repositoryId || !payload.userId) throw new Error('repositoryId and userId required');
  const db = planCheckoutDatabase(getDb());
  const repo = await requireOwnedRepository(payload.repositoryId, payload.userId);

  const row = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repo.id),
    columns: { storagePath: true, localPath: true, branch: true },
  });
  const repoPath = row?.storagePath ?? row?.localPath ?? null;
  if (!repoPath) throw new Error('repository has no resolvable filesystem path');

  const busy = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.repositoryId, repo.id),
        inArray(schema.tasks.status, [...CHECKOUT_HOLDING_TASK_STATUSES]),
        isNull(schema.tasks.deadAt),
      ),
    )
    .limit(1);
  if (busy.length > 0) {
    throw new PlanMirrorRefusal(PULL_BUSY);
  }

  try {
    await requireGitCheckout(
      repoPath,
      'this repository is not a Git checkout, so there is nothing to pull',
    );
    if (!(await detectOrigin(repoPath))) {
      throw new Error('this repository has no origin remote to pull from');
    }
    const branch = await currentBranch(repoPath);
    if (!branch) throw new Error('cannot pull onto a detached HEAD');
    // The set-aside replaces plan.json, which a row stamped before 0196 takes its base from.
    await seedPlanBaseFromCheckout(db, repo.id, repoPath);
    const kept: KeptFiles = new Map();
    const before = await headCommit(repoPath);
    // Before the dirty check below, which would refuse a file Haive wrote.
    const aside = await setAsideHaiveProjections(db, repo.id, repoPath, (conn) =>
      checkoutHoldingTasks(conn, repo.id),
    );
    if (aside.outcome === 'held') throw new PlanMirrorRefusal(PULL_BUSY);
    if (aside.outcome === 'refused') {
      throw new PlanMirrorRefusal(
        `${aside.reason}; nothing was pulled and the checkout was not moved`,
      );
    }
    if (aside.outcome === 'set-aside') for (const [file, was] of aside.kept) kept.set(file, was);

    try {
      // Untracked files are fine — the sandbox leaves plenty. A MODIFIED tracked
      // file is what a fast-forward would refuse to touch, and the message it gives
      // is worse than this one.
      const dirty = await gitRun(repoPath, [
        '--no-optional-locks',
        'status',
        '--porcelain',
        '--untracked-files=no',
      ]);
      if (dirty.code !== 0) {
        throw new ToolOutputError(
          `git status failed in ${repoPath}: ${dirty.stderr.trim() || dirty.stdout.trim()}`,
        );
      }
      if (dirty.stdout.trim().length > 0) {
        throw new Error('this checkout has uncommitted changes; commit or discard them first');
      }

      const resolvedIdentity = await resolveGitEnv(db, {
        userId: payload.userId,
        repositoryId: repo.id,
      });
      const identity =
        Object.keys(resolvedIdentity).length > 0 ? resolvedIdentity : FALLBACK_GIT_IDENTITY;
      // A real merge, not --ff-only. Refusing a diverged branch was defensible while
      // nothing could resolve one; it also meant a plan could never reach a repository
      // that had a README before Haive did.
      const integrated = await integrateOrigin({
        repositoryId: repo.id,
        repoPath,
        branch,
        userId: payload.userId,
        credentialId: repo.credentialsSecretId,
        identity,
        kept,
      });
      if (integrated.held !== undefined) throw new PlanMirrorRefusal(PULL_BUSY);
      if (integrated.refused !== undefined) {
        throw new PlanMirrorRefusal(
          `${integrated.refused}; nothing was pulled and the checkout was not moved`,
        );
      }
      const previousCommit = integrated.previousCommit;
      if (integrated.conflict) {
        return resultFor(repo.id, [], {
          committed: false,
          commitSha: previousCommit,
          pushed: false,
          branch,
          conflict: integrated.conflict,
        });
      }
      const after = await gitRun(repoPath, ['rev-parse', 'HEAD']);
      const currentCommit = after.code === 0 ? after.stdout.trim() : null;

      const outcome = await reconcilePlanFromCheckout(db, repo.id, repoPath);
      // Files are rewritten from the database afterwards, not trusted as pulled:
      // the reconcile keeps local-only nodes and local values under a question, so the
      // checkout's plan.json no longer says everything the plan does.
      const files = outcome.skipped ? [] : (await flushPlanMirrorForRepository(db, repo.id)).files;
      // Pull already reconciled and flushed its plan; the outbox retries the remaining projections.
      if (integrated.landed) await resyncWithKeptMetadata(db, repo.id, repoPath, kept, 'plan_pull');

      return resultFor(repo.id, files, {
        committed: false,
        commitSha: currentCommit,
        pushed: false,
        branch,
        pulled: {
          ...outcome,
          previousCommit,
          fastForwarded: integrated.landed,
        },
      });
    } catch (err) {
      return await recoverAfterMoveFailure(db, repo.id, repoPath, kept, before, err);
    }
  } catch (err) {
    if (!(err instanceof PlanMirrorRefusal)) {
      await recordPlanMirrorError(getDb(), repo.id, err).catch(() => undefined);
    }
    throw err;
  }
}

export async function sweepDirtyPlanMirrors(): Promise<number> {
  const dirty = await getDb()
    .select({ repositoryId: schema.planMirrorState.repositoryId })
    .from(schema.planMirrorState)
    .where(lt(schema.planMirrorState.writtenRevision, schema.planMirrorState.revision))
    .orderBy(asc(schema.planMirrorState.updatedAt))
    .limit(25);
  let flushed = 0;
  for (const row of dirty) {
    try {
      await refresh(row.repositoryId);
      flushed++;
    } catch (err) {
      if (err instanceof PlanMirrorHeldError) {
        logger.debug({ repositoryId: row.repositoryId }, 'dirty plan mirror held');
      } else {
        logger.warn({ err, repositoryId: row.repositoryId }, 'dirty plan mirror refresh failed');
      }
      // A row that cannot be written goes to the back, so stuck rows cannot starve the batch.
      await getDb()
        .update(schema.planMirrorState)
        .set({ updatedAt: new Date() })
        .where(eq(schema.planMirrorState.repositoryId, row.repositoryId))
        .catch(() => undefined);
    }
  }
  return flushed;
}

async function sweepAll(): Promise<number> {
  let swept = 0;
  try {
    swept += await sweepDirtyPlanMirrors();
  } catch (err) {
    logger.warn({ err }, 'plan mirror sweep failed');
  }
  try {
    swept += await sweepDirtyProjectStates(getDb());
  } catch (err) {
    logger.warn({ err }, 'project state sweep failed');
  }
  try {
    swept += await sweepKeptProjectionMetadata(getDb());
  } catch (err) {
    logger.warn({ err }, 'projection metadata sweep failed');
  }
  return swept;
}

export async function schedulePlanMirrorSweep(): Promise<void> {
  await stampPlanMirrorHashesAtBoot(getDb()).catch((err) => {
    logger.warn({ err }, 'plan mirror hashes not stamped at boot');
  });
  await markProjectStatesDirtyAtBoot(getDb()).catch((err) => {
    logger.warn({ err }, 'project states not marked dirty at boot');
  });
  const queue = new Queue(QUEUE_NAMES.PLAN_MIRROR, { connection: getBullRedis() });
  try {
    await queue.upsertJobScheduler(
      SWEEP_JOB_ID,
      { every: SWEEP_EVERY_MS },
      {
        name: PLAN_MIRROR_JOB_NAMES.SWEEP,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 10 },
      },
    );
    await queue.upsertJobScheduler(
      CHECKOUT_SWEEP_JOB_ID,
      { every: 60_000 },
      {
        name: PLAN_MIRROR_JOB_NAMES.SWEEP_CHECKOUTS,
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 10 },
      },
    );
    await pruneJobSchedulers(queue, [SWEEP_JOB_ID, CHECKOUT_SWEEP_JOB_ID]);
  } finally {
    await queue.close().catch(() => {});
  }
}

export function startPlanMirrorWorker(): Worker<
  PlanMirrorJobPayload | ProjectStateResolvePayload | HaiveDataSavePayload,
  | PlanMirrorJobResult
  | ProjectStateResolveResult
  | HaiveDataSaveResult
  | CheckoutWatchResult
  | DiscardBlockedResult
  | { branch: string | null }
  | boolean
  | number
> {
  const worker = new Worker<
    PlanMirrorJobPayload | ProjectStateResolvePayload | HaiveDataSavePayload,
    | PlanMirrorJobResult
    | ProjectStateResolveResult
    | HaiveDataSaveResult
    | CheckoutWatchResult
    | DiscardBlockedResult
    | { branch: string | null }
    | boolean
    | number
  >(
    QUEUE_NAMES.PLAN_MIRROR,
    safeProcessor(
      async (
        job: Job<PlanMirrorJobPayload | ProjectStateResolvePayload | HaiveDataSavePayload>,
      ) => {
        if (job.name === PLAN_MIRROR_JOB_NAMES.RESOLVE_PROJECT_STATE) {
          return resolveProjectStateConflict(getDb(), job.data as ProjectStateResolvePayload);
        }
        const data = job.data as PlanMirrorJobPayload;
        switch (job.name) {
          case PLAN_MIRROR_JOB_NAMES.REFRESH:
            if (!data.repositoryId) throw new Error('repositoryId required');
            return refresh(data.repositoryId, data.userId);
          case PLAN_MIRROR_JOB_NAMES.SAVE_HAIVE_DATA: {
            const { saveHaiveData } = await import('../project-state/save.js');
            return saveHaiveData(job.data as HaiveDataSavePayload).catch((err) => {
              throw safeErrorForTransport(err, job);
            });
          }
          case PLAN_MIRROR_JOB_NAMES.SAVE:
            return save(data).catch((err) => {
              throw safeErrorForTransport(err, job);
            });
          case PLAN_MIRROR_JOB_NAMES.DISCARD_UNOWNED_MERGE:
            return discardUnownedPlanMerge(data).catch((err) => {
              // BullMQ flattens thrown errors to text. Preserve the refusal as a result.
              if (err instanceof PlanDiscardBlocked)
                return { discardBlocked: scrubErrorPaths(err) };
              throw safeErrorForTransport(err, job);
            });
          case PLAN_MIRROR_JOB_NAMES.PULL:
            return pull(data).catch((err) => {
              throw safeErrorForTransport(err, job);
            });
          case PLAN_MIRROR_JOB_NAMES.SWEEP:
            return sweepAll();
          case PLAN_MIRROR_JOB_NAMES.SWEEP_CHECKOUTS:
            return sweepCheckouts();
          case PLAN_MIRROR_JOB_NAMES.SYNC_CHECKOUT:
            if (!data.repositoryId) throw new Error('repositoryId required');
            return watchCheckout(getDb(), data.repositoryId);
          case PLAN_MIRROR_JOB_NAMES.OBSERVE_CHECKOUT_BRANCH:
            if (!data.repositoryId) throw new Error('repositoryId required');
            {
              // Return what THIS job read: a concurrent watcher may overwrite the column with an
              // older observation before the reset reads it.
              const observed = await observeCheckoutBranch(getDb(), data.repositoryId);
              return observed ? { branch: observed.checkoutBranch } : false;
            }
          default:
            throw new Error(`unknown plan-mirror job: ${job.name}`);
        }
      },
    ),
    { connection: getBullRedis(), concurrency: 2 },
  );
  worker.on('failed', (job, err) => {
    logger.warn(
      { jobId: job?.id, jobName: job?.name, ...safeErrorDetails(err) },
      'plan mirror job failed',
    );
  });
  return worker;
}
