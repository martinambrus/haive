import type { MergeResolveState } from '@haive/database';
import { gitRun } from '../repo/git-exec.js';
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

/** A squash breaks feature ancestry. Its original second parent counts only
 * while the replacement commit is still reachable on the recorded base. */
export async function featureCoverage(
  repo: string,
  branch: string | null | undefined,
  state: MergeResolveState,
): Promise<'contained' | 'unmerged' | 'unknown' | 'absent'> {
  if (!branch || !state.baseBranch) return 'unknown';
  const ref = `refs/heads/${branch}`;
  try {
    const tip = await revParse(repo, ref);
    if (!tip) {
      // A broken loose ref and a branch already deleted on Retry both exit 1.
      const exists = await gitRun(repo, ['show-ref', '--verify', '--quiet', ref]);
      return exists.code === 1 ? 'absent' : 'unknown';
    }
    const base = `refs/heads/${state.baseBranch}`;
    if (await isCommitAncestor(repo, tip, base)) return 'contained';
    if (!state.squashCommitSha) return 'unmerged';
    if (!(await isCommitAncestor(repo, state.squashCommitSha, base))) return 'unmerged';
    const parent =
      state.squashMergeSha && (await revParse(repo, `${state.squashMergeSha}^2^{commit}`));
    if (!parent) return 'unknown';
    return (await isCommitAncestor(repo, tip, parent)) ? 'contained' : 'unmerged';
  } catch {
    return 'unknown';
  }
}
