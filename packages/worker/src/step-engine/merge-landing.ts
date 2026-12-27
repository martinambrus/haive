import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { MergeResolveState } from '@haive/database';
import { logger, safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { workspaceAnchor } from '../repo/worktree-paths.js';
import {
  readFileNoFollow,
  rewriteFileIfNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { gitRun } from '../repo/git-exec.js';
import {
  isCommitAncestor,
  isHostCheckout,
  openMerge,
  revParse,
  unmergedPaths,
  type MergeOpen,
} from './git-merge.js';

export const UNVERIFIED_MERGE =
  'Cannot verify the earlier merge. The recorded state was kept. Check the feature and base branches and Retry.';

// Step 12 can merge a local feature named origin/main, so the name alone is insufficient.
function remoteIncoming(state: MergeResolveState, stepKey?: string): boolean {
  return (
    (stepKey === '00a-sync-base' || stepKey === '13-onboarding-push') &&
    state.featureBranch === `origin/${state.baseBranch}`
  );
}

// A raw Git error can include stderr. Preserve its class and code, and pass
// the cause through the message sanitizer without including its text.
function warnLandingRead(err: unknown, stepKey?: string): void {
  const failure = new Error('Could not verify the merge landing.', { cause: err });
  logger.warn({ ...safeErrorDetails(err), stepKey }, safeErrorMessage(failure));
}

/** The merge section saves clean landings and live conflicts under the same phase.
 * A stop before that save can even leave the pre-merge tip as the only evidence. */
export async function featureLanded(
  repo: string,
  state: MergeResolveState,
  stepKey?: string,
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
    // Only the unchanged starting commit proves it safe to retarget that attempt.
    if (state.baseBranch === 'HEAD')
      return (await revParse(repo, 'HEAD')) === before ? false : null;
    const head = await revParse(repo, `refs/heads/${state.baseBranch}^{commit}`);
    if (!head) return null;
    if (head === before) return false;
    // A commit by someone else can advance the base while this step is stopped.
    // A fetch can move origin after the merge opened. Older rows may only have a fixer pin.
    const tip = remoteIncoming(state, stepKey)
      ? (state.incomingSha ??
        (state.fixBaseline && 'mergeHead' in state.fixBaseline
          ? state.fixBaseline.mergeHead
          : null))
      : (state.squashCommitSha ??
        state.squashMergeSha ??
        (await revParse(repo, `refs/heads/${state.featureBranch}^{commit}`)));
    return tip ? await isCommitAncestor(repo, tip, head) : null;
  } catch (err) {
    warnLandingRead(err, stepKey);
    return null;
  }
}

/** A squash breaks feature ancestry. Its original second parent counts only
 * while the replacement commit is still reachable on the recorded base. */
export async function featureCoverage(
  repo: string,
  branch: string | null | undefined,
  state: MergeResolveState,
): Promise<'contained' | 'unmerged' | 'unknown' | 'absent'> {
  if (!branch || !state.baseBranch || state.baseBranch === 'HEAD') return 'unknown';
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
  } catch (err) {
    warnLandingRead(err);
    return 'unknown';
  }
}

// Git 2.43's built-in ort still prints the argv object id even with GITHEAD set.
// Only replace an exact incoming marker in an unchanged, unmerged text file.
async function labelIncoming(dir: string, sha: string, ref: string): Promise<void> {
  if (isHostCheckout(dir)) return;
  const { anchor, prefix } = workspaceAnchor(dir);
  const maxBytes = 16 * 1024 * 1024;
  for (const file of (await unmergedPaths(dir)) ?? []) {
    if (file.includes('\uFFFD')) continue;
    const rel = prefix + file;
    const read = await readFileNoFollow(anchor, rel, { maxBytes });
    if (!read || read.truncated || read.data.includes(0)) continue;
    const text = read.data.toString('latin1');
    const label = Buffer.from(ref).toString('latin1');
    // A literal marker example outside the conflict is repository content.
    let width = 0;
    let incoming = false;
    const updated = text.replace(/^(<{7,} HEAD|={7,}|>{7,} [0-9a-f]{40,64})(?=\r?$)/gm, (line) => {
      if (line.startsWith('<')) {
        width = line.indexOf(' ');
        incoming = false;
      } else if (line.startsWith('=')) {
        incoming = line.length === width;
      } else if (incoming && line.indexOf(' ') === width) {
        width = 0;
        incoming = false;
        if (line.endsWith(' ' + sha)) return line.slice(0, -sha.length) + label;
      }
      return line;
    });
    if (updated !== text)
      await rewriteFileIfNoFollow(
        anchor,
        rel,
        (bytes) => (bytes.equals(read.data) ? Buffer.from(updated, 'latin1') : null),
        { maxBytes },
      );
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
  if (remoteIncoming(state, stepKey)) {
    // Merge by object id so a concurrent fetch cannot change the commit we record.
    const incomingSha = await revParse(dir, `refs/remotes/${ref}^{commit}`);
    if (!incomingSha) return { kind: 'refused', detail: `Cannot resolve refs/remotes/${ref}` };
    const opened = await openMerge(dir, incomingSha, ['-m', `Merge ${ref}`], {
      ...env,
      [`GITHEAD_${incomingSha}`]: ref,
    });
    if (opened.kind === 'conflict') await labelIncoming(dir, incomingSha, ref);
    return { ...opened, incomingSha };
  }
  const open = (mergeEnv = env) => openMerge(dir, ref, ['-m', `Merge ${ref}`], mergeEnv);
  if (!priorSquash || state.mergeStage === 'base-sync') return open();
  const { commit, merge } = priorSquash;
  if (!(await isCommitAncestor(dir, commit, 'HEAD'))) return open();
  const feature = await revParse(dir, `${merge}^2^{commit}`);
  const base = await revParse(dir, `${commit}^1^{commit}`);
  if (!feature || !base) return { kind: 'refused', detail: null };
  if (!(await isCommitAncestor(dir, feature, `${ref}^{commit}`))) return open();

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
