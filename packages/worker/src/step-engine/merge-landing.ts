import type { MergeResolveState } from '@haive/database';
import { isCommitAncestor, revParse } from './git-merge.js';

/** The merge section saves clean landings and live conflicts under the same phase.
 * A stop before that save can even leave the pre-merge tip as the only evidence. */
export async function featureLanded(state: MergeResolveState): Promise<boolean> {
  if (state.mode === 'integration') return false;
  if (
    state.merged ||
    state.phase === 'squashing' ||
    state.phase === 'pushing' ||
    state.mergeStage === 'base-sync'
  )
    return true;
  const before = state.baseShaBefore ?? state.preMergeBaseSha;
  if (!before) return false;
  const dir = state.mergeDir;
  const head = await revParse(dir, 'HEAD');
  if (!head)
    throw new Error(
      `Cannot read the base checkout of ${state.baseBranch} at ${dir}. The recorded merge state was kept. Restore the checkout and Retry.`,
    );
  if (head === before) return false;
  // A commit by someone else can advance the base while this step is stopped.
  const tip =
    state.squashCommitSha ??
    state.squashMergeSha ??
    (await revParse(dir, `refs/heads/${state.featureBranch}^{commit}`));
  if (!tip)
    throw new Error(
      `Cannot verify the recorded merge of ${state.featureBranch}. The merge state was kept.`,
    );
  return isCommitAncestor(dir, tip, head);
}
