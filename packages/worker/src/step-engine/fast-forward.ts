import { logger, safeErrorMessage } from '@haive/shared/logger';
import { GIT_OPERATION_STATE_ENTRIES } from '@haive/shared/git-args';
import { headCommit } from '../plan/merge.js';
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
  const status = await gitRun(repoPath, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '--untracked-files=normal',
  ]);
  if (status.code !== 0) return { hold: reason };
  const hold = await fastForwardOperationHold(repoPath, reason);
  if (hold) return { hold };
  if (expected && !(await checkoutMatches(repoPath, expected)))
    return {
      hold: 'The checkout branch or commit changed or could not be read. Check file ownership before retrying.',
    };
  return status.stdout ? 'dirty' : 'clean';
}

/** Git can write new files before either the index or HEAD changes. Bound the
 * strict hand-back to the exact commit pair passed to the failed move. */
async function recoverUnmoved(
  repoPath: string,
  before: NamedCheckout,
  tip: string,
): Promise<CheckoutStatus> {
  const reason =
    'Could not verify Git status or rule out an open Git operation. Check the checkout before retrying.';
  let status;
  try {
    status = await fastForwardStatus(repoPath, reason, before);
  } catch {
    return { hold: reason };
  }
  if (status === 'dirty') {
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
      const status = await recoverUnmoved(repoPath, before, tip);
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
  const recovery = await recoverUnmoved(repoPath, before, tip);
  return {
    ...result,
    after,
    recovery,
    stderr: result.stderr || result.stdout || 'Git did not complete the fast-forward.',
  };
}
