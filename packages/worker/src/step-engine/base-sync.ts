import { GIT_TIMED_OUT, type GitRunResult } from '../repo/git-exec.js';
import { ToolOutputError } from '../tool-output-error.js';
import { originTrackingArgs } from '../repo/git-fetch.js';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { fullCommitSha } from '@haive/shared/forge';
import { eq } from 'drizzle-orm';
import { boundedLockWait, lockRepositoryTasksKey, schema } from '@haive/database';
import {
  buildCredentialHelper,
  gitRun,
  originGitRun,
  OriginUrlError,
  scrubSecret,
} from '../repo/git-push.js';
import { checkoutHoldingTasks } from '../repo/refresh.js';
import { planCheckoutDatabase } from '../repo/checkout-access-scope.js';
import { mergeBlockers } from '../repo/merge-blockers.js';
import { fastForwardCheckout, interruptionNotice, type CheckoutStatus } from './fast-forward.js';
import { handBackAfterMove, mergeBlockerPaths, revParse } from './git-merge.js';
import { seedPlanBaseFromCheckout } from '../plan/mirror.js';
import { headCommit } from '../plan/merge.js';
import {
  claimMergeDir,
  inMergeDirUnlessClaimed,
  releaseMergeDir,
  withMergeDirSection,
  otherLiveClaim,
  type DbHandle,
} from './merge-dir-claim.js';
import {
  MOVE_ATTEMPTS,
  putBackAfterFailure,
  putBackProjections,
  recoverAfterMoveFailure,
  restoreProjectionsInTx,
  resyncWithKeptMetadata,
  setAsideHaiveProjections,
  type KeptFiles,
  type RestoreSection,
  type SetAsideResult,
} from '../project-state/set-aside.js';
import type { StepContext } from './step-definition.js';

export const LANDING_FETCH_TIMEOUT_MS = 30_000;

export async function baseCheckoutHolders(conn: DbHandle, ctx: StepContext, repositoryId: string) {
  return (
    (await checkoutHoldingTasks(conn, repositoryId, {
      excludeTaskId: ctx.taskId,
      rootOnly: true,
    })) + ((await otherLiveClaim(conn, ctx.repoPath, ctx.taskId)) ? 1 : 0)
  );
}

type BaseCredential = Awaited<ReturnType<typeof buildCredentialHelper>> | null;

async function baseCredential(
  ctx: StepContext,
  repositoryId: string | null,
): Promise<BaseCredential | { error: unknown }> {
  // Bound credential for a private origin (same lookup 12-worktree-cleanup uses).
  const repo = repositoryId
    ? await ctx.db.query.repositories.findFirst({
        where: eq(schema.repositories.id, repositoryId),
        columns: { credentialsSecretId: true, remoteUrl: true },
      })
    : null;
  if (!repo?.credentialsSecretId) return null;
  try {
    const helper = await buildCredentialHelper(
      ctx.db,
      repo.credentialsSecretId,
      ctx.userId,
      repo.remoteUrl,
    );
    return { ...helper, env: { GIT_TERMINAL_PROMPT: '0', ...helper.env } };
  } catch (error) {
    return { error };
  }
}

// Detect and auto-apply share a context. Never put credentials in the persisted
// detection output. A resumed apply gets a new context and reads the binding again.
const baseCredentials = new WeakMap<
  StepContext,
  {
    repositoryId: string | null;
    credential: BaseCredential;
  }
>();

// A different branch moves by fetch, so its first attempt, deepen and retry
// all need the binding. A local fast-forward only needs it for a deepen.
async function runBaseFetch(
  ctx: StepContext,
  base: string,
  repositoryId: string | null,
  mode: 'track' | 'ref' | 'deepen' | { timeoutMs?: number },
) {
  const landing = typeof mode === 'object' ? mode : null;
  const applying = mode === 'ref' || mode === 'deepen';
  const cached = applying ? baseCredentials.get(ctx) : undefined;
  const credential =
    cached?.repositoryId === repositoryId
      ? cached.credential
      : await baseCredential(ctx, repositoryId);
  if (credential && 'error' in credential) {
    if (applying)
      ctx.logger.warn(
        { ...safeErrorDetails(credential.error), taskId: ctx.taskId },
        mode === 'deepen'
          ? 'base sync deepen credential load failed'
          : 'base sync credential load failed',
      );
    // The cause (a credential that does not fit the remote, or a missing one) is what to fix.
    return {
      code: 128,
      stdout: '',
      stderr: `credential load failed: ${safeErrorMessage(credential.error)}`,
      diagnostics: safeErrorDetails(credential.error),
    };
  }
  const secret = credential?.secret ?? null;
  const env = credential?.env ?? (applying ? undefined : { GIT_TERMINAL_PROMPT: '0' });
  const argv = [...(credential?.argv ?? []), 'fetch'];
  // This fetch never follows a configured refmap into a local branch (`originTrackingArgs`), and
  // a polling fetch must not mistake a stale tracking ref for the branch it just fetched.
  if (landing)
    argv.push(
      '--no-write-fetch-head',
      '--no-prune',
      '--no-recurse-submodules',
      '--porcelain',
      '--verbose',
    );
  if (mode === 'deepen') argv.push('--deepen=50');
  argv.push(...originTrackingArgs(base));
  if (mode === 'ref') argv.push(`refs/heads/${base}:refs/heads/${base}`);

  let res;
  try {
    res = await originGitRun(
      ctx.repoPath,
      argv,
      { db: ctx.db, userId: ctx.userId },
      env,
      landing
        ? {
            exclusiveFetch: true,
            timeout: landing.timeoutMs ?? LANDING_FETCH_TIMEOUT_MS,
            signal: ctx.signal,
          }
        : undefined,
    );
  } catch (err) {
    // Only this scope knows the bound secret. Preserve typed control-flow
    // errors when the transport did not echo it.
    if (!(err instanceof OriginUrlError) && secret && safeErrorMessage(err).includes(secret)) {
      // Capture the class and code before scrubbing drops both. Claim landing
      // only needs those details, so the secret never leaves this scope.
      if (landing) return { code: 128, stdout: '', stderr: '', diagnostics: safeErrorDetails(err) };
      throw new ToolOutputError(scrubSecret(safeErrorMessage(err), secret));
    }
    throw err;
  }
  if (mode === 'ref' || (mode === 'track' && res.code === 0))
    baseCredentials.set(ctx, { repositoryId, credential });
  if (res.code === 0) return res;
  if (mode === 'deepen') {
    ctx.logger.warn(
      // The output stays out of the log: it is the remote's text, and the caller keeps the
      // original fast-forward failure as the step's reason.
      { base, code: res.code, taskId: ctx.taskId },
      'base sync deepen failed',
    );
    return res;
  }
  return { ...res, stderr: scrubSecret(res.stderr || res.stdout, secret), stdout: '' };
}

/** Best-effort `git fetch origin <base>` with the repo's bound credential. Network
 *  failures and refused origins warn-and-continue. */
export async function fetchOrigin(
  ctx: StepContext,
  base: string,
  repositoryId: string | null,
  landing?: { timeoutMs?: number },
): Promise<{
  ok: boolean;
  error: string | null;
  tip?: string;
  diagnostics?: { name?: string; code?: number | string };
  credentialFailure?: ReturnType<typeof safeErrorDetails>;
}> {
  let res;
  try {
    res = await runBaseFetch(ctx, base, repositoryId, landing ?? 'track');
  } catch (err) {
    if (!(err instanceof OriginUrlError)) throw err;
    if (landing) return { ok: false, error: null, diagnostics: safeErrorDetails(err) };
    ctx.logger.warn({ err: err.message }, 'base sync skipped: origin refused');
    return { ok: false, error: err.message };
  }
  if (res.code !== 0)
    return landing
      ? {
          ok: false,
          error: null,
          diagnostics: 'diagnostics' in res ? res.diagnostics : { code: res.code },
        }
      : {
          ok: false,
          error: res.stderr.trim().slice(0, 500),
          // A tracking fetch returns diagnostics only when loading the binding failed.
          credentialFailure: 'diagnostics' in res ? res.diagnostics : undefined,
        };
  if (landing) {
    // --verbose includes an already current tracking ref. Bind the proof to
    // this fetch's result even if another writer replaces that ref afterwards.
    const fields = res.stdout.trim().split(/\s+/);
    const tip = fullCommitSha(fields.at(-2));
    if (!tip || fields.at(-1) !== `refs/remotes/origin/${base}`)
      return { ok: false, error: 'Git did not identify the fetched base.' };
    return { ok: true, error: null, tip };
  }
  return { ok: true, error: null };
}

type BaseMoveTarget =
  | { kind: 'ref' | 'checkout'; repositoryId: string | null }
  | {
      kind: 'landing';
      repositoryId: string;
      tip: string;
      verify: () => Promise<boolean>;
      onRefusal: () => Promise<void>;
    };

// The same refusal reaches the worker log and a different task's waiter.
// Only fixed text can cross that boundary, even when Git names the offending paths.
export function fastForwardRefusal(result: GitRunResult) {
  const output = result.stderr || result.stdout;
  if (result.code === GIT_TIMED_OUT)
    return {
      reason: 'timed_out',
      message: 'Git refused the fast-forward. The operation timed out.',
    };
  if (result.noExit)
    return {
      reason: 'no_exit',
      message: 'Git refused the fast-forward. The operation was interrupted.',
    };
  if (/is at \w+ but expected/.test(output))
    return { reason: 'ref_moved', message: 'Git refused the fast-forward. The ref moved.' };
  if (/\/index\.lock':/.test(output))
    return { reason: 'index_lock', message: 'Git refused the fast-forward. The index is locked.' };
  if (/cannot lock ref|unable to lock ref|could not lock ref/i.test(output))
    return {
      reason: 'ref_lock',
      message: 'Git refused the fast-forward. It could not lock the ref.',
    };
  if (/not possible to fast-forward|non-fast-forward|not a fast-forward/i.test(output))
    return {
      reason: 'not_fast_forward',
      message: 'Git refused the fast-forward. The update is not a fast-forward.',
    };
  if (/would be (?:overwritten|removed) by merge|would lose untracked files/i.test(output))
    return {
      reason: 'local_changes',
      message: 'Git refused the fast-forward. Local changes would be overwritten.',
    };
  return { reason: 'other', message: 'Git refused the fast-forward. Check for local changes.' };
}

type BaseMoveResult =
  | { kind: 'ff'; reason: null }
  | { kind: 'seed' | 'projection' | 'held' | 'changed' | 'git' | 'origin'; reason: string };

// A shallow boundary can hide the common ancestor. A refusal alone (including
// exit 128 for a genuinely divergent branch) says nothing about missing history.
async function missingHistory(dir: string, local: string, incoming: string): Promise<boolean> {
  const shallow = await gitRun(dir, ['rev-parse', '--is-shallow-repository']);
  if (shallow.code !== 0 || shallow.stdout.trim() !== 'true') return false;
  return (await gitRun(dir, ['merge-base', local, incoming])).code === 1;
}

// A shallow boundary can make a fast-forward look divergent. Give the comparison
// the same bounded deepen that a direct fetch would get after a refusal.
export async function deepenTypedBase(
  ctx: StepContext,
  base: string,
  repositoryId: string | null,
): Promise<'unneeded' | 'deepened' | 'failed'> {
  if (!(await missingHistory(ctx.repoPath, `refs/heads/${base}`, `refs/remotes/origin/${base}`)))
    return 'unneeded';
  try {
    const res = await runBaseFetch(ctx, base, repositoryId, 'deepen');
    return res.code === 0 ? 'deepened' : 'failed';
  } catch (err) {
    if (!(err instanceof OriginUrlError)) throw err;
    return 'failed';
  }
}

/** Fast-forward the checked-out base with its index and projections. Only 00a can
 *  request a different branch by ref or deepen a shallow clone before retrying. */
export async function fastForwardBase(
  ctx: StepContext,
  base: string,
  target: BaseMoveTarget,
): Promise<BaseMoveResult> {
  const db = planCheckoutDatabase(ctx.db);
  const onCurrent = target.kind !== 'ref';
  const repositoryId = onCurrent ? target.repositoryId : null;
  const landing = target.kind === 'landing' ? target : null;
  // 00a chose its target while detecting. Refuse a switch before touching
  // projections, then check again inside the move section on every attempt.
  const branchRefusal = async () => {
    // A landing has its own verify(). Git itself refuses a fetch into a checked-out ref.
    if (target.kind !== 'checkout') return null;
    const branch = await gitRun(ctx.repoPath, ['symbolic-ref', '-q', 'HEAD']);
    if (branch.code === 0 && branch.stdout.trim() === `refs/heads/${base}`) return null;
    return branch.code === 0 || branch.code === 1
      ? `The checkout branch changed since detection. Switch back to ${base} and retry this step.`
      : 'The checkout branch could not be verified. Check the checkout and retry this step.';
  };
  const changed = await branchRefusal();
  if (changed) return { kind: 'changed', reason: changed };

  // Pin the pair before the merge. A concurrent fetch can change origin/<base> even on failure.
  const tip =
    target.kind === 'checkout'
      ? fullCommitSha(await revParse(ctx.repoPath, `refs/remotes/origin/${base}^{commit}`))
      : undefined;
  if (target.kind === 'checkout' && !tip)
    return { kind: 'git', reason: `Could not read the fetched tip of origin/${base}.` };

  // Another task working in the checkout itself (no worktree of its own) holds the base where it is.
  const fence = (conn: DbHandle) => baseCheckoutHolders(conn, ctx, repositoryId!);
  let asided = false;
  const kept: KeptFiles = new Map();
  const owner = {
    mergeDir: ctx.repoPath,
    stepId: ctx.taskStepId,
    taskId: ctx.taskId,
    epoch: ctx.epoch,
  };
  const putBackSection: RestoreSection = (fn) => inMergeDirUnlessClaimed(db, owner, fn);
  const setAside = async (): Promise<SetAsideResult> => {
    if (!repositoryId) return { outcome: 'clean' };
    let aside: SetAsideResult;
    try {
      aside = await setAsideHaiveProjections(db, repositoryId, ctx.repoPath, fence, {
        restore: (fn) => withMergeDirSection(db, owner, fn),
        putBack: putBackSection,
      });
    } catch (err) {
      if (asided)
        await putBackAfterFailure(db, repositoryId, ctx.repoPath, kept, err, putBackSection);
      throw err;
    }
    if (aside.outcome === 'set-aside') {
      asided = true;
      for (const [file, was] of aside.kept) if (!kept.has(file)) kept.set(file, was);
    }
    return aside;
  };
  if (repositoryId) {
    try {
      await seedPlanBaseFromCheckout(db, repositoryId, ctx.repoPath);
    } catch (err) {
      if (landing)
        ctx.logger.warn(
          { repositoryId, ...safeErrorDetails(err) },
          'claim landing plan seed failed, retaining hold',
        );
      return {
        kind: 'seed',
        reason: `the plan's base could not be read from the checkout (${safeErrorMessage(err)}); the base was not moved. Retry this step.`,
      };
    }
  }
  const moveBase = async (): Promise<BaseMoveResult> => {
    const before = await headCommit(ctx.repoPath);
    const first = await setAside();
    if (first.outcome === 'held') {
      return {
        kind: 'held',
        reason: `${first.holding} other task${first.holding === 1 ? ' is' : 's are'} working in this checkout; the base was not moved. Retry this step once ${first.holding === 1 ? 'it finishes' : 'they finish'}.`,
      };
    }
    if (first.outcome === 'refused') {
      return {
        kind: 'projection',
        reason: `${first.reason}; the base was not moved. Commit or discard that change, then Retry this step.`,
      };
    }

    const runFF = async () => {
      const refusal = await branchRefusal();
      if (refusal) return { code: 1, stderr: refusal, stdout: '', unmoved: 'changed' as const };
      if (landing && !(await landing.verify()))
        return {
          code: 1,
          stderr: 'The checkout or fetched base changed.',
          stdout: '',
          unmoved: 'changed' as const,
        };
      if (tip)
        return fastForwardCheckout(ctx.repoPath, { ref: `refs/heads/${base}`, sha: before }, tip);
      const res = landing
        ? await gitRun(
            ctx.repoPath,
            ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', landing.tip],
            { LC_ALL: 'C' },
          )
        : await runBaseFetch(ctx, base, target.repositoryId, 'ref');
      return { ...res, after: onCurrent ? await headCommit(ctx.repoPath) : before };
    };

    // Under both projection locks, so no sweep can rewrite a file between the check and the move. A
    // file found rewritten ends the transaction unmoved and goes back to the set-aside.
    const ffLocked = async (): Promise<{
      code: number;
      stderr: string;
      stdout: string;
      noExit?: string;
      unmoved?: 'held' | 'projection' | 'changed';
      after?: string;
      recovery?: CheckoutStatus;
    }> => {
      if (!repositoryId) return runFF();
      for (let attempt = 1; ; attempt++) {
        // A claimed section: no merge in this checkout interleaves, and a cancelled pass is refused.
        const moved = await withMergeDirSection(db, owner, async (tx) => {
          // Every task's start and every revival take this lock, so none lands between the fence and the move.
          if (landing) await boundedLockWait(tx, () => lockRepositoryTasksKey(tx, repositoryId));
          else await lockRepositoryTasksKey(tx, repositoryId);
          const again = await restoreProjectionsInTx(tx, repositoryId, ctx.repoPath);
          if (again.outcome !== 'clean') return { again, res: null, holding: 0 };
          const holding = await fence(tx);
          return holding > 0
            ? { again, res: null, holding }
            : { again, res: await runFF(), holding };
        });
        if (moved.res) return moved.res;
        if (moved.holding > 0) {
          return {
            code: 1,
            stderr: `${moved.holding} other task${moved.holding === 1 ? ' is' : 's are'} working in this checkout`,
            stdout: '',
            unmoved: 'held',
          };
        }
        if (moved.again.outcome === 'refused') {
          return { code: 1, stderr: moved.again.reason, stdout: '', unmoved: 'projection' };
        }
        if (attempt === MOVE_ATTEMPTS) {
          return {
            code: 1,
            stderr: "Haive's project files kept changing under the move; Retry this step",
            stdout: '',
            unmoved: 'projection',
          };
        }
        const again = await setAside();
        if (again.outcome === 'held') {
          return {
            code: 1,
            stderr: `${again.holding} other task${again.holding === 1 ? ' is' : 's are'} working in this checkout`,
            stdout: '',
            unmoved: 'held',
          };
        }
        if (again.outcome === 'refused') {
          return { code: 1, stderr: again.reason, stdout: '', unmoved: 'projection' };
        }
      }
    };

    let res: Awaited<ReturnType<typeof ffLocked>>;
    try {
      res = await ffLocked();
      // A shallow clone may need one bounded deepen first, never --unshallow.
      // A landing already proved ancestry and spent this poll's one fetch.
      if (
        !landing &&
        !res.unmoved &&
        res.after === before &&
        (tip
          ? res.code === 128 &&
            typeof res.recovery !== 'object' &&
            (await missingHistory(ctx.repoPath, before, tip))
          : res.code === 1 &&
            (await missingHistory(ctx.repoPath, `refs/heads/${base}`, 'FETCH_HEAD')))
      ) {
        // The deepen is a network fetch: Haive's files go back first, and the retry sets them aside again.
        if (repositoryId && asided) {
          await putBackProjections(db, repositoryId, ctx.repoPath, kept, putBackSection);
          kept.clear();
          asided = false;
        }
        const deepen = await runBaseFetch(ctx, base, target.repositoryId, 'deepen');
        if (deepen.code === 0) res = await ffLocked();
      }
    } catch (err) {
      if (repositoryId && asided) {
        try {
          await recoverAfterMoveFailure(
            db,
            repositoryId,
            ctx.repoPath,
            kept,
            before,
            err,
            putBackSection,
          );
        } catch (recovered) {
          if (recovered !== err || !(err instanceof OriginUrlError)) throw recovered;
        }
      }
      if (err instanceof OriginUrlError) {
        ctx.logger.warn({ err: err.message }, 'base sync skipped: origin refused');
        return { kind: 'origin', reason: err.message };
      }
      throw err;
    } finally {
      baseCredentials.delete(ctx);
    }
    const headMoved = onCurrent && !res.unmoved && res.after !== before;
    if (headMoved) {
      await finishBaseMove(ctx, repositoryId, before, kept, !!landing);
    } else if (repositoryId && asided) {
      await putBackProjections(db, repositoryId, ctx.repoPath, kept, putBackSection);
    }
    if (res.code !== 0) {
      if (headMoved)
        throw new ToolOutputError(
          `git fast-forward failed after moving the checkout: ${res.stderr || res.stdout}`,
        );
      const refusal = res.unmoved ? null : fastForwardRefusal(res);
      const diagnosis = refusal ? { reason: refusal.reason, noExit: res.noExit } : {};
      if (typeof res.recovery === 'object') {
        ctx.logger.warn(
          { base, code: res.code, taskId: ctx.taskId, ...diagnosis },
          'base fast-forward recovery is on hold',
        );
        const blockers = tip
          ? mergeBlockers(res.stderr, { paths: await mergeBlockerPaths(ctx.repoPath, before, tip) })
          : null;
        return {
          kind: 'changed',
          reason: blockers
            ? `${res.recovery.hold} Git refused the merge because ${blockers}.`
            : res.recovery.hold,
        };
      }
      if (landing && refusal) {
        ctx.logger.warn(
          { repositoryId, code: res.code, ...diagnosis },
          'claim landing fast-forward refused, retaining hold',
        );
        return { kind: 'git', reason: refusal.message };
      }
      if (!landing)
        ctx.logger.warn(
          // `unmoved` tells a hold, a refused projection and a moved branch from a git refusal;
          // git's own text is in the step's reason.
          { base, unmoved: res.unmoved ?? 'git', code: res.code, taskId: ctx.taskId, ...diagnosis },
          'sync base: fast-forward failed; continuing with local base',
        );
      return {
        kind: res.unmoved ?? 'git',
        reason: interruptionNotice(res) ?? `fast-forward failed: ${res.stderr || res.stdout}`,
      };
    }
    return { kind: 'ff', reason: null };
  };
  if (!repositoryId) return moveBase();
  // The set-aside and the move write the checkout, so they hold its merge-dir claim as a merge does.
  const claim = await claimMergeDir(db, owner);
  if (claim.kind === 'held') {
    return {
      kind: 'held',
      reason: `Task "${claim.holder.title}" (${claim.holder.id}) is merging in this checkout; the base was not moved. Retry this step once it finishes.`,
    };
  }
  let out: BaseMoveResult;
  try {
    out = await moveBase();
    // Settle a refused landing before releasing the checkout's merge-dir claim.
    if (landing && out.kind === 'git') await landing.onRefusal();
  } catch (err) {
    await releaseMergeDir(db, owner).catch(() => undefined);
    throw err;
  }
  // A claim left behind would hold every other task out of this checkout, so its release must land.
  await releaseMergeDir(db, owner);
  return out;
}

export class LandingRecoveryError extends Error {}

/** A poll can see the moved tip before ownership and projection recovery have finished.
 * Keep the original pre-move commit for the same strict hand-back on replay. */
export async function finishBaseMove(
  ctx: Pick<StepContext, 'db' | 'repoPath'> & { logger: Pick<StepContext['logger'], 'warn'> },
  repositoryId: string | null,
  before: string,
  kept: KeptFiles,
  landing: boolean,
  interruptedTip?: string,
): Promise<void> {
  const db = planCheckoutDatabase(ctx.db);
  try {
    let handBackFailed = false;
    try {
      if (interruptedTip) await handBackAfterMove(ctx.repoPath, before, landing, interruptedTip);
      else await handBackAfterMove(ctx.repoPath, before, landing);
    } catch (err) {
      handBackFailed = true;
      throw err;
    } finally {
      if (repositoryId) {
        try {
          // 00a leaves incomplete recovery to the durable sweep. A waiter must retry it first.
          const synced = await resyncWithKeptMetadata(
            db,
            repositoryId,
            ctx.repoPath,
            kept,
            'sync_base',
          );
          if (landing && !synced) throw new Error('Project file resync incomplete');
        } catch (err) {
          if (!handBackFailed) throw err;
          ctx.logger.warn(
            landing ? safeErrorDetails(err) : { err },
            'projection resync failed after hand-back failure',
          );
        }
      }
    }
  } catch (err) {
    if (!landing) throw err;
    throw new LandingRecoveryError('Claim landing recovery failed.', { cause: err });
  }
}
