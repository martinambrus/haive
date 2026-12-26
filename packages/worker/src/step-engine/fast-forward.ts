import { logger, safeErrorMessage } from '@haive/shared/logger';
import { GIT_OPERATION_STATE_ENTRIES } from '@haive/shared/git-args';
import { headCommit, landPlanMerge, PlanLandingError } from '../plan/merge.js';
import { checkoutMatches, type NamedCheckout } from '../repo/checkout-head.js';
import { gitGaveNoAnswer } from '../repo/git-exec.js';
import { gitOperationMarker, gitOperationWord } from '../repo/git-operation.js';
import { gitRun, scrubSecret, type GitRunResult } from '../repo/git-push.js';
import { handBackAfterMove } from './git-merge.js';

// The timeout or signal is appended to stderr, so preserve the end in bounded logs.
export function fastForwardDiagnostic(error: unknown): string {
  return scrubSecret(safeErrorMessage(error), null).trim().slice(-1000);
}

export async function fastForwardOperationHold(
  repoPath: string,
  reason: string,
): Promise<string | null> {
  const marker = await gitOperationMarker(repoPath, repoPath, repoPath, [
    'index.lock',
    ...GIT_OPERATION_STATE_ENTRIES,
  ]);
  if (marker === 'index.lock')
    return `${reason} If this persists, check for a stale Git index.lock.`;
  return marker
    ? `A Git operation (${gitOperationWord(marker)}) is open. Finish or abort it before retrying.`
    : null;
}

export type CheckoutStatus = 'clean' | 'dirty' | { hold: string };

export function interruptionNotice(result: {
  code: number;
  recovery?: CheckoutStatus;
}): string | null {
  return result.recovery === 'dirty' && gitGaveNoAnswer(result)
    ? 'Git was interrupted. File ownership was restored, but partial files may remain in the checkout.'
    : null;
}

export async function fastForwardStatus(
  repoPath: string,
  reason: string,
  expected?: NamedCheckout,
): Promise<CheckoutStatus> {
  const status = await fastForwardPorcelain(repoPath, reason, expected);
  if (typeof status === 'object') return status;
  return status ? 'dirty' : 'clean';
}

/** Keep the exact porcelain bytes for comparing a landing refusal with its starting state. */
export async function fastForwardPorcelain(
  repoPath: string,
  reason: string,
  expected?: NamedCheckout,
): Promise<string | { hold: string }> {
  const status = await gitRun(
    repoPath,
    ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'],
    undefined,
    { encoding: 'latin1' },
  );
  if (status.code !== 0) return { hold: reason };
  const hold = await fastForwardOperationHold(repoPath, reason);
  if (hold) return { hold };
  if (expected && !(await checkoutMatches(repoPath, expected)))
    return {
      hold: 'The checkout branch or commit changed or could not be read. Check file ownership before retrying.',
    };
  return status.stdout;
}

/** Git can write new files before either the index or HEAD changes. Bound the
 * strict hand-back to the exact commit pair passed to the failed move. */
async function recoverFailedMove(
  repoPath: string,
  before: NamedCheckout,
  tip: string,
  readAfter = false,
): Promise<CheckoutStatus> {
  const reason =
    'Could not verify Git status or rule out an open Git operation. Check the checkout before retrying.';
  let status;
  let moved = false;
  try {
    const after = readAfter ? await headCommit(repoPath) : before.sha;
    moved = after !== before.sha;
    if (moved && after !== tip)
      return {
        hold: 'The checkout moved to another commit. Check file ownership before retrying.',
      };
    status = await fastForwardStatus(repoPath, reason, { ref: before.ref, sha: after });
  } catch {
    return { hold: reason };
  }
  // A clean status does not prove nothing was written: git may have written an
  // incoming file the checkout's .gitignore hides. The hand-back is bounded to
  // the commit pair and only returns entries the worker owns, so always run it.
  if (status === 'dirty' || status === 'clean') {
    try {
      await handBackAfterMove(repoPath, before.sha, true, tip);
    } catch (err) {
      logger.warn({ err }, 'could not restore file ownership after a failed fast-forward');
      return {
        hold: 'Git failed and file ownership could not be restored. Check the checkout before retrying.',
      };
    }
  }
  return status;
}

/** For unjournalled moves. Claim landing has a durable pin and retries its own recovery. */
export async function fastForwardCheckout(
  repoPath: string,
  before: NamedCheckout,
  tip: string,
): Promise<GitRunResult & { after: string; recovery?: CheckoutStatus }> {
  let result: GitRunResult;
  try {
    result = await gitRun(
      repoPath,
      ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', tip],
      { LC_ALL: 'C' },
    );
  } catch (err) {
    if ((await headCommit(repoPath)) === before.sha) {
      const status = await recoverFailedMove(repoPath, before, tip);
      if (typeof status === 'object') {
        logger.warn(
          { err: fastForwardDiagnostic(err) },
          'fast-forward threw and recovery is on hold',
        );
        throw new Error(status.hold, { cause: err });
      }
    }
    throw err;
  }
  const after = await headCommit(repoPath);
  if (result.code === 0 || after !== before.sha) return { ...result, after };
  const recovery = await recoverFailedMove(repoPath, before, tip);
  return {
    ...result,
    after,
    recovery,
    stderr: result.stderr || result.stdout || 'Git did not complete the fast-forward.',
  };
}

/** Both plan callers still hold the task key here. A successful landing keeps
 * its ordinary post-transaction hand-back. A failure must settle ownership
 * before the caller puts projections back or re-syncs them. */
export async function landPlanMergeWithRecovery(
  repoPath: string,
  branch: string,
  tip: string,
): Promise<string> {
  try {
    return await landPlanMerge(repoPath, tip);
  } catch (err) {
    if (!(err instanceof PlanLandingError)) throw err;
    const status = await recoverFailedMove(
      repoPath,
      { ref: `refs/heads/${branch}`, sha: err.before },
      tip,
      true,
    );
    if (typeof status === 'object') {
      logger.warn({ err: fastForwardDiagnostic(err) }, 'plan fast-forward recovery is on hold');
      throw new Error(`${status.hold} ${err.message}`, { cause: err });
    }
    throw err;
  }
}
