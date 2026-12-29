import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { MergeResolveState } from '@haive/database';
import { logger, safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { recordedBranch } from '../repo/checkout-head.js';
import { gitRun } from '../repo/git-exec.js';
import {
  GitReadError,
  isCommitAncestor,
  landedFeatureMerge,
  openMerge,
  revParse,
  type MergeOpen,
} from './git-merge.js';

export const UNVERIFIED_MERGE =
  'Cannot verify the earlier merge. The recorded state was kept. Check the feature and base branches and Retry.';

export function detachedBaseRequirement(state: MergeResolveState | null): string {
  const start = state?.baseBranch === 'HEAD' && (state.baseShaBefore ?? state.preMergeBaseSha);
  return start ? ` containing commit ${start}` : '';
}

export function unverifiedMerge(state: MergeResolveState | null): string {
  const requirement = detachedBaseRequirement(state);
  return requirement
    ? `Cannot verify the earlier merge. The recorded state was kept. Check out the intended base branch${requirement} and Retry.`
    : UNVERIFIED_MERGE;
}

// Step 12 can merge a local feature named origin/main, so the name alone is insufficient.
function remoteIncoming(state: MergeResolveState, stepKey?: string): boolean {
  return (
    (stepKey === '00a-sync-base' || stepKey === '13-onboarding-push') &&
    state.featureBranch === `origin/${state.baseBranch}`
  );
}

/** Revision used by the resolver; persisted names remain display and branch names. */
export function resolverMergeRef(state: MergeResolveState, stepKey?: string): string {
  if (state.mode === 'integration') return state.featureBranch;
  if (remoteIncoming(state, stepKey) || state.mergeStage === 'base-sync')
    return `refs/remotes/${state.featureBranch}`;
  return `refs/heads/${state.featureBranch}`;
}

/** Older rows only recorded the fetched commit in the fixer's baseline. */
export function recordedIncomingSha(
  state: MergeResolveState,
  stepKey?: string,
): string | undefined {
  if (!remoteIncoming(state, stepKey)) return undefined;
  return (
    state.incomingSha ??
    (state.fixBaseline && 'mergeHead' in state.fixBaseline
      ? state.fixBaseline.mergeHead
      : undefined)
  );
}

function warnLandingRead(err: unknown, stepId?: string, stepKey?: string): void {
  const failure = err instanceof Error && err.cause instanceof GitReadError ? err.cause : err;
  // Only the Git read cause has a message guaranteed to exclude tool output.
  const reason = failure instanceof GitReadError ? `: ${safeErrorMessage(failure)}` : '';
  logger.warn(
    { ...safeErrorDetails(failure), stepId, stepKey },
    `Could not verify the merge landing${reason}`,
  );
}

/** Older rows have no merge SHA. Only name the current tip if its parents prove the landing. */
export async function detachedCommit(state: MergeResolveState, stepId: string): Promise<string> {
  if (state.squashCommitSha) return `squashed commit ${state.squashCommitSha}`;
  let sha = state.squashMergeSha;
  const before = state.baseShaBefore ?? state.preMergeBaseSha;
  if (!sha && before) {
    try {
      sha = (await landedFeatureMerge(state.mergeDir, before, state.featureBranch)) ?? undefined;
    } catch (err) {
      warnLandingRead(err, stepId);
    }
  }
  return sha
    ? `merge commit ${sha}`
    : 'merge commit (SHA unknown, check the checkout’s HEAD reflog if the checkout still exists)';
}

export function detachedPushWarning(commit: string): string {
  return `Requested push to origin was skipped. Save the detached ${commit} on a branch before pushing it by hand.`;
}

/** The merge section saves clean landings and live conflicts under the same phase.
 * A stop before that save can even leave the pre-merge tip as the only evidence. */
export async function featureLanded(
  repo: string,
  state: MergeResolveState,
  stepKey?: string,
  stepId?: string,
): Promise<boolean | null> {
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
  // The shared base worktree may already have been removed by another task.
  try {
    // An older task may have recorded the detached parent's HEAD as its branch.
    // A named branch may have advanced since the halt. Reopen on its current tip
    // only if it still contains the starting commit.
    if (state.baseBranch === 'HEAD') {
      const head = await revParse(repo, 'HEAD');
      return head && (await isCommitAncestor(repo, before, head)) ? false : null;
    }
    const base = await recordedBranch(repo, state.baseBranch);
    const head = await revParse(repo, `refs/heads/${base}^{commit}`);
    if (!head) return null;
    if (head === before) return false;
    // A commit by someone else can advance the base while this step is stopped.
    // A fetch can move origin after the merge opened. Older rows may only have a fixer pin.
    const tip = remoteIncoming(state, stepKey)
      ? recordedIncomingSha(state, stepKey)
      : (state.squashCommitSha ??
        state.squashMergeSha ??
        (await revParse(repo, `refs/heads/${state.featureBranch}^{commit}`)));
    return tip ? await isCommitAncestor(repo, tip, head) : null;
  } catch (err) {
    warnLandingRead(err, stepId, stepKey);
    return null;
  }
}

/** A completed squash breaks feature ancestry. Its original second parent counts
 * only while the replacement commit is still reachable on the recorded base. */
export async function featureCoverage(
  repo: string,
  branch: string | null | undefined,
  state: MergeResolveState,
  stepId?: string,
): Promise<'contained' | 'unmerged' | 'unknown' | 'absent'> {
  if (!branch || !state.baseBranch) return 'unknown';
  const ref = `refs/heads/${branch}`;
  try {
    const tip = await revParse(repo, ref);
    if (!tip) {
      // A broken loose ref and a branch already deleted on Retry both exit 1.
      const exists = await gitRun(repo, ['show-ref', '--verify', '--quiet', ref]);
      if (exists.code !== 0 && exists.code !== 1) throw new GitReadError('show-ref', exists.code);
      return exists.code === 1 ? 'absent' : 'unknown';
    }
    const name = await recordedBranch(repo, state.baseBranch);
    const base = name === 'HEAD' ? 'HEAD' : `refs/heads/${name}`;
    if (await isCommitAncestor(repo, tip, base)) return 'contained';
    if (state.squashCommitSha) {
      if (!(await isCommitAncestor(repo, state.squashCommitSha, base))) return 'unmerged';
    } else if (state.phase !== 'squashing' || !state.squashAfterMerge) return 'unmerged';
    // During the soft reset the base contains neither the merge nor its replacement.
    // The recorded second parent still identifies exactly which commits are staged.
    const parent =
      state.squashMergeSha && (await revParse(repo, `${state.squashMergeSha}^2^{commit}`));
    if (!parent) return 'unknown';
    return (await isCommitAncestor(repo, tip, parent)) ? 'contained' : 'unmerged';
  } catch (err) {
    warnLandingRead(err, stepId);
    return 'unknown';
  }
}

// Missing evidence is a resolver refusal. Git itself has no diagnosis to quote.
export type ResolverMergeOpen = (MergeOpen | { kind: 'refused'; detail: null }) & {
  incomingSha?: string;
};

/** Restore the squash's missing parent edge for this Git command alone. Git still
 * records the real base and feature tips, including in a conflict's MERGE_HEAD. */
export async function openResolverMerge(
  state: MergeResolveState,
  env: Record<string, string>,
  stepKey: string,
): Promise<ResolverMergeOpen> {
  const { mergeDir: dir, featureBranch: ref, priorSquash } = state;
  if (remoteIncoming(state, stepKey) || state.mergeStage === 'base-sync') {
    // Merge by object id so a concurrent fetch cannot change the commit we record.
    const incomingSha = await revParse(dir, `refs/remotes/${ref}^{commit}`);
    if (!incomingSha) return { kind: 'refused', detail: `Cannot resolve refs/remotes/${ref}` };
    const opened = await openMerge(dir, incomingSha, ['-m', `Merge ${ref}`], env);
    return { ...opened, incomingSha };
  }
  // Local features and onboarding's self-merge both need a branch revision.
  // Keep the short name only in the merge message.
  const incoming = resolverMergeRef(state, stepKey);
  const open = (mergeEnv = env) => openMerge(dir, incoming, ['-m', `Merge ${ref}`], mergeEnv);
  if (!priorSquash) return open();
  const { commit, merge } = priorSquash;
  if (!(await isCommitAncestor(dir, commit, 'HEAD'))) return open();
  const feature = await revParse(dir, `${merge}^2^{commit}`);
  const base = await revParse(dir, `${commit}^1^{commit}`);
  if (!feature || !base) return { kind: 'refused', detail: null };
  if (!(await isCommitAncestor(dir, feature, `${incoming}^{commit}`))) return open();

  const name = `haive-merge-graft-${randomUUID()}`;
  try {
    await writeFileNoFollow(os.tmpdir(), name, `${commit} ${base} ${feature}\n`);
    // Git prints a multi-line deprecation hint for any graft file; silenced, a refusal still
    // reports git's own reason (only its first lines are kept).
    const count = Number(env.GIT_CONFIG_COUNT ?? process.env.GIT_CONFIG_COUNT ?? 0);
    return await open({
      ...env,
      GIT_GRAFT_FILE: path.join(os.tmpdir(), name),
      GIT_CONFIG_COUNT: String(count + 1),
      [`GIT_CONFIG_KEY_${count}`]: 'advice.graftFileDeprecated',
      [`GIT_CONFIG_VALUE_${count}`]: 'false',
    });
  } finally {
    await removeNoFollow(os.tmpdir(), name).catch(() => false);
  }
}
