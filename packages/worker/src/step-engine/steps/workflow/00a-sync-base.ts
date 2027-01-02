import { ToolOutputError } from '../../../tool-output-error.js';
import { projectionMoveStep } from '../../../project-state/projection-move.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { FormField, FormSchema, FormValues } from '@haive/shared';
import { isBranchName } from '@haive/shared/git-args';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { detectOrigin, gitRun, OriginUrlError } from '../../../repo/git-push.js';
import { readCheckoutBranch } from '../../../repo/checkout-head.js';
import { buildMergeFixPrompt, mergeClarificationDescription } from '../../git-merge.js';
import { requireUsableGit } from '../../../repo/git-workspace.js';
import { deepenTypedBase, fastForwardBase, fetchOrigin } from '../../base-sync.js';
import { hasOpenBaseMerge, releaseBaseMerge } from '../../base-sync-merge.js';
import { resyncHaiveProjections } from '../../../project-state/set-aside.js';

// Pre-branch base sync. Runs after the canary, before triage and the env prelude (the
// explicit pull in orderWorkflowRunList places it there). Brings the LOCAL base
// branch up to date with origin so 01-worktree-setup cuts the feature branch from
// the fresh tip AND 12-worktree-cleanup's later base push is a fast-forward — neither
// step fetches, so without this the branch starts stale and the cleanup push is
// non-ff-rejected. Fast-forward when possible; an LLM-assisted merge (reusing
// resolveMergePhase) only on real divergence. Fetch failures warn-and-continue with
// the stale base unless a previous merge still needs a decision.

interface SyncBaseDetect {
  hasGit: boolean;
  /** The parent checkout's current branch — the default base to freshen and the
   *  branch 01 will cut from. Null when detached / unresolved. */
  currentBranch: string | null;
  hasOrigin: boolean;
  fetchOk: boolean;
  fetchError: string | null;
  /** Set when the fetch worked but the local base could not be compared with origin/<base>, the counts then being 0 and meaning nothing. */
  compareError: string | null;
  /** Local base behind / ahead of origin/<base> (0 when not fetched). */
  behindBy: number;
  aheadBy: number;
  diverged: boolean;
  openMerge?: boolean;
  // --- fields resolveMergePhase reads to merge origin/<base> INTO <base> ---
  /** The ref merged into the base (merge-resolver's "feature" side): `origin/<base>`. */
  branchName: string | null;
  /** Local branch the merge lands on. */
  baseBranch: string | null;
  /** Parent checkout's branch; equal to baseBranch here → same-branch merge at repoPath. */
  parentBranch: string | null;
}

interface SyncBaseApply {
  synced: boolean;
  base: string | null;
  strategy: 'ff' | 'merge' | 'noop' | 'skipped';
  behindBy: number;
  reason: string | null;
}

async function countCommits(
  repoPath: string,
  range: string,
): Promise<{ count: number; error: string | null }> {
  const res = await gitRun(repoPath, ['rev-list', '--count', range]);
  const count = Number.parseInt(res.stdout.trim(), 10);
  if (res.code === 0 && Number.isFinite(count)) return { count, error: null };
  return {
    count: 0,
    error: (res.stderr || res.stdout).trim().slice(0, 500) || `git exited ${res.code}`,
  };
}

function effectiveBase(values: FormValues, detected: string): string {
  if (values.base != null && typeof values.base !== 'string')
    throw new Error('The base branch must be a string.');
  return values.base?.trim() || detected;
}

function offersMerge(detected: SyncBaseDetect) {
  return detected.fetchOk && detected.diverged;
}

function selectedMerge(values: FormValues, detected: Partial<SyncBaseDetect>) {
  return (
    values.syncAction === 'merge' &&
    detected.fetchOk !== false &&
    detected.diverged !== false &&
    !!detected.baseBranch &&
    effectiveBase(values, detected.baseBranch) === detected.baseBranch
  );
}

async function compareBase(repoPath: string, base: string) {
  const local = `refs/heads/${base}`;
  const remote = `refs/remotes/origin/${base}`;
  const behind = await countCommits(repoPath, `${local}..${remote}`);
  const ahead = await countCommits(repoPath, `${remote}..${local}`);
  const compareError = behind.error ?? ahead.error;
  return {
    compareError,
    behindBy: compareError ? 0 : behind.count,
    aheadBy: compareError ? 0 : ahead.count,
    diverged: behind.count > 0 && ahead.count > 0,
  };
}

async function fastForward(
  ctx: StepContext,
  base: string,
  repositoryId: string | null,
  kind: 'checkout' | 'ref',
  behindBy: number,
): Promise<SyncBaseApply> {
  const result = await fastForwardBase(ctx, base, { kind, repositoryId });
  return {
    synced: result.kind === 'ff',
    base,
    strategy: result.kind === 'ff' ? 'ff' : 'skipped',
    behindBy: result.kind === 'origin' ? 0 : behindBy,
    reason: result.reason,
  };
}

async function syncTypedBase(
  ctx: StepContext,
  base: string,
  detected: SyncBaseDetect,
  repositoryId: string | null,
): Promise<SyncBaseApply> {
  const skipped = (
    reason: 'fetch-failed' | 'compare' | 'deepen' | 'diverged',
    message: string,
    behindBy = 0,
  ): SyncBaseApply => {
    // The display message can include Git output. Only the fixed reason belongs in the log.
    ctx.logger.warn({ taskId: ctx.taskId, base, reason }, 'sync base: typed base skipped');
    return { synced: false, base, strategy: 'skipped', behindBy, reason: message };
  };
  // The form's counts and fetch failure belong only to the detected branch.
  // Retry can reuse this form, so fetch a different branch on every apply.
  const fetch = await fetchOrigin(ctx, base, repositoryId);
  if (!fetch.ok) {
    if (fetch.credentialFailure)
      ctx.logger.warn(
        { taskId: ctx.taskId, base, ...fetch.credentialFailure },
        'sync base: credential load failed',
      );
    return skipped('fetch-failed', `fetch failed: ${fetch.error || 'unknown'}`);
  }

  const local = await gitRun(ctx.repoPath, [
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${base}`,
  ]);
  // The direct fetch creates a missing branch. There is no local history to count.
  if (local.code === 1) return fastForward(ctx, base, repositoryId, 'ref', 0);
  if (local.code !== 0)
    return skipped(
      'compare',
      `Could not compare ${base} with origin/${base}. Git could not read the local branch (exit ${local.code}).`,
    );

  let counts = await compareBase(ctx.repoPath, base);
  if (counts.diverged) {
    const deepen = await deepenTypedBase(ctx, base, repositoryId);
    if (deepen === 'failed') return skipped('deepen', `Could not fetch more history for ${base}.`);
    if (deepen === 'deepened') counts = await compareBase(ctx.repoPath, base);
  }
  if (counts.compareError)
    return skipped(
      'compare',
      `could not compare ${base} with origin/${base}: ${counts.compareError}`,
    );
  if (counts.diverged) {
    const guidance = detected.diverged
      ? `Keep ${detected.baseBranch} to use the AI-assisted merge, or resolve ${base} in the repository terminal.`
      : `Resolve ${base} in the repository terminal.`;
    return skipped(
      'diverged',
      `${base} has diverged from origin/${base}. Haive does not merge a typed base. ${guidance}`,
      counts.behindBy,
    );
  }
  if (counts.behindBy === 0)
    return { synced: true, base, strategy: 'noop', behindBy: 0, reason: null };
  return fastForward(ctx, base, repositoryId, 'ref', counts.behindBy);
}

async function taskRepositoryId(ctx: StepContext): Promise<string | null> {
  const task = await ctx.db.query.tasks.findFirst({
    where: eq(schema.tasks.id, ctx.taskId),
    columns: { repositoryId: true },
  });
  return task?.repositoryId ?? null;
}

export const syncBaseStep: StepDefinition<SyncBaseDetect, SyncBaseApply> = projectionMoveStep({
  metadata: {
    id: '00a-sync-base',
    workflowType: 'workflow',
    index: 0.2,
    title: 'Sync base with origin',
    description:
      'Brings the base branch up to date with origin before the feature worktree is created, so work starts from the latest code. Fast-forwards when possible; an unreachable origin warns and continues with the local branch.',
    requiresCli: false,
  },

  async detect(ctx: StepContext): Promise<SyncBaseDetect> {
    const empty: SyncBaseDetect = {
      hasGit: false,
      currentBranch: null,
      hasOrigin: false,
      fetchOk: false,
      fetchError: null,
      compareError: null,
      behindBy: 0,
      aheadBy: 0,
      diverged: false,
      branchName: null,
      baseBranch: null,
      parentBranch: null,
    };

    // Throws on a corrupt repo: skipping the base sync silently would branch the
    // feature worktree off a stale base.
    if (!(await requireUsableGit(ctx.repoPath))) return empty;

    const { branch: currentBranch, error } = await readCheckoutBranch(ctx.repoPath);
    if (error) throw new ToolOutputError(`could not read the checkout's current branch: ${error}`);
    if (currentBranch === null) return empty;
    // Detached HEAD ('HEAD') has no branch to freshen — skip the sync, let 01 cope.
    const base = currentBranch && currentBranch !== 'HEAD' ? currentBranch : null;

    const repositoryId = base ? await taskRepositoryId(ctx) : null;
    const baseFields = {
      hasGit: true,
      currentBranch,
      openMerge: repositoryId ? await hasOpenBaseMerge(ctx) : false,
      branchName: base ? `origin/${base}` : null,
      baseBranch: base,
      parentBranch: currentBranch,
    };

    let hasOrigin: boolean;
    try {
      hasOrigin = await detectOrigin(ctx.repoPath);
    } catch (err) {
      if (!(err instanceof OriginUrlError)) throw err;
      ctx.logger.warn({ err: err.message }, 'base sync skipped: origin refused');
      return { ...empty, ...baseFields, hasOrigin: true, fetchError: err.message };
    }
    if (!hasOrigin || !base) {
      return { ...empty, ...baseFields, hasOrigin };
    }

    const fetch = await fetchOrigin(ctx, base, repositoryId);
    if (!fetch.ok) {
      return { ...empty, ...baseFields, hasOrigin: true, fetchOk: false, fetchError: fetch.error };
    }
    return {
      ...empty,
      ...baseFields,
      hasOrigin: true,
      fetchOk: true,
      ...(await compareBase(ctx.repoPath, base)),
    };
  },

  form(_ctx, detected): FormSchema {
    if (!detected.hasGit || !detected.baseBranch) {
      // No git, or detached HEAD — nothing to sync; 01 handles init / cope.
      return {
        title: 'Sync base with origin',
        description: 'No git branch to sync; continuing.',
        fields: [],
        submitLabel: 'Continue',
        autoSubmit: true,
      };
    }

    const base = detected.baseBranch;
    const fields: FormField[] = [];

    if (detected.openMerge) {
      const problem = detected.fetchError ?? detected.compareError;
      fields.push({
        type: 'note',
        id: 'openMerge',
        label: `Merge of origin/${base} into ${base} in progress`,
        body: offersMerge(detected)
          ? 'Choosing Skip or typing another base aborts the open merge and discards its resolution in the checkout.'
          : `Typing another base aborts the open merge and discards its resolution in the checkout. To finish the merge, keep this base and Retry once Haive can compare it with origin, or end it in the repository terminal.${problem ? `\n\n${problem}` : ''}`,
        variant: 'warning',
      });
    } else if (!detected.hasOrigin) {
      fields.push({
        type: 'note',
        id: 'noOrigin',
        label: 'No remote',
        body: `No \`origin\` remote — using the local **${base}** as-is.`,
        variant: 'info',
      });
    } else if (!detected.fetchOk) {
      fields.push({
        type: 'note',
        id: 'fetchFailed',
        label: 'Could not reach origin',
        body: `Couldn't fetch origin: ${detected.fetchError ?? 'unknown error'}. Continuing with the local **${base}** (possibly stale). Fix the checkout's origin configuration, connectivity or credentials and Retry this step to re-sync.`,
        variant: 'warning',
      });
    } else if (detected.compareError) {
      fields.push({
        type: 'note',
        id: 'compareFailed',
        label: 'Could not compare with origin',
        body: `Couldn't compare **${base}** with \`origin/${base}\`: ${detected.compareError}. Continuing with the local **${base}** (possibly stale). Retry this step to re-sync.`,
        variant: 'warning',
      });
    } else if (detected.diverged) {
      fields.push({
        type: 'note',
        id: 'diverged',
        label: 'Base diverged from origin',
        body: `**${base}** has diverged from origin (${detected.behindBy} behind / ${detected.aheadBy} ahead). Haive can merge \`origin/${base}\` into **${base}** with AI assistance, or you can skip and use the local branch as-is.`,
        variant: 'warning',
      });
    } else if (detected.behindBy > 0) {
      fields.push({
        type: 'note',
        id: 'behind',
        label: 'Base is behind origin',
        body: `**${base}** is ${detected.behindBy} commit(s) behind origin — it will be fast-forwarded to the latest before the feature worktree is created.`,
        variant: 'info',
      });
    } else {
      fields.push({
        type: 'note',
        id: 'uptodate',
        label: 'Up to date',
        body: `**${base}** is up to date with origin.`,
        variant: 'info',
      });
    }

    fields.push({
      type: 'text',
      id: 'base',
      label: 'Base branch to start work from',
      default: base,
      required: true,
      description:
        'The feature branch (next step) is cut from this branch after it is freshened from origin. A different branch is fast-forwarded only, never merged.',
    });

    // Divergence is the only real decision: merge origin in (AI-assisted) or skip.
    // The choice applies only while the person keeps the branch we compared.
    if (offersMerge(detected)) {
      fields.push({
        type: 'radio',
        id: 'syncAction',
        label: 'How should the divergence be handled?',
        default: 'merge',
        required: true,
        options: [
          { value: 'merge', label: `Merge origin/${base} into ${base} (AI-assisted)` },
          {
            value: 'skip',
            label: detected.openMerge
              ? 'Skip — abort the open merge'
              : 'Skip — use the local branch as-is',
          },
        ],
      });
    }

    // An open merge needs a choice even if the branches no longer diverge.
    // Otherwise the only real decisions are a divergence (merge vs skip) or a failed fetch the
    // user should see; everything else (clean fast-forward, up to date, no origin) has
    // nothing to weigh, so auto-submit it — posting the base default — to keep a clean
    // sync hands-free. autoContinue still auto-answers the gated cases when it is on.
    const autoSubmit =
      !detected.openMerge &&
      !(
        detected.hasOrigin &&
        (detected.diverged || !detected.fetchOk || Boolean(detected.compareError))
      );
    return {
      title: 'Sync base with origin',
      description:
        'Bring the base branch up to date with origin before creating the feature worktree.',
      fields,
      submitLabel: 'Continue',
      ...(autoSubmit ? { autoSubmit: true } : {}),
    };
  },

  // Divergence → LLM-assisted merge of origin/<base> into <base>, reusing the generic
  // resolveMergePhase (runs after the form, before apply). It reads detectOutput's
  // branchName/baseBranch/parentBranch: branchName=origin/<base> is the merged-in side,
  // base==parent → same-branch merge at ctx.repoPath. No push (pushBase is unset).
  mergeResolve: {
    requiredCapabilities: ['tool_use', 'file_write'],
    selectedMerge,
    buildFixPrompt: ({ featureBranch, guidance, incomingSha }) =>
      buildMergeFixPrompt(featureBranch, undefined, guidance, true, incomingSha),
    buildClarificationForm: ({ baseBranch, featureBranch, uncertainty, incomingSha }) => ({
      title: 'Sync conflict — your input needed',
      description: mergeClarificationDescription(baseBranch, featureBranch, incomingSha),
      fields: [
        {
          type: 'note',
          id: 'agentQuestion',
          label: "The AI's question",
          body: uncertainty || 'The AI could not confidently combine both sides.',
          variant: 'info',
        },
        {
          type: 'text',
          id: 'mergeGuidance',
          label: 'How should it resolve this conflict?',
          placeholder: 'e.g. keep origin for file X; keep both changes; prefer the local side…',
          required: true,
        },
      ],
      submitLabel: 'Send guidance',
      submitAction: 'clarify',
    }),
  },

  async apply(ctx, args): Promise<SyncBaseApply> {
    const d = args.detected;
    const values = args.formValues;

    if (!d.hasGit || !d.baseBranch) {
      return {
        synced: false,
        base: null,
        strategy: 'skipped',
        behindBy: 0,
        reason: 'no git branch',
      };
    }
    const base = effectiveBase(values, d.baseBranch);
    if (!isBranchName(base)) {
      throw new Error(`${JSON.stringify(base)} is not a branch name git accepts`);
    }

    const repositoryId = await taskRepositoryId(ctx);
    // A pre-answer can carry a stale Skip even when this form offered no choice.
    const declined = base !== d.baseBranch || (offersMerge(d) && values.syncAction === 'skip');
    const aborted = repositoryId ? await releaseBaseMerge(ctx, repositoryId, declined) : null;
    const result = await syncChosenBase(ctx, d, values, base, repositoryId);
    if (aborted) result.reason = result.reason ? `${aborted} ${result.reason}` : aborted;
    return result;
  },
});

async function syncChosenBase(
  ctx: StepContext,
  d: SyncBaseDetect,
  values: FormValues,
  base: string,
  repositoryId: string | null,
): Promise<SyncBaseApply> {
  if (!d.hasOrigin) {
    return { synced: false, base, strategy: 'skipped', behindBy: 0, reason: 'no origin remote' };
  }
  if (base !== d.baseBranch) return syncTypedBase(ctx, base, d, repositoryId);
  if (!d.fetchOk) {
    return {
      synced: false,
      base,
      strategy: 'skipped',
      behindBy: 0,
      reason: `fetch failed: ${d.fetchError ?? 'unknown'}`,
    };
  }

  if (d.compareError) {
    return {
      synced: false,
      base,
      strategy: 'skipped',
      behindBy: 0,
      reason: `could not compare ${base} with origin/${base}: ${d.compareError}`,
    };
  }

  // Divergence was analyzed for the default base (d.baseBranch). When the user kept
  // it, the merge phase already merged origin in (syncAction=merge) or they skipped.
  if (d.diverged) {
    if (values.syncAction === 'merge' && repositoryId) {
      await resyncHaiveProjections(ctx.db, repositoryId, ctx.repoPath);
    }
    return values.syncAction === 'merge'
      ? { synced: true, base, strategy: 'merge', behindBy: d.behindBy, reason: null }
      : {
          synced: false,
          base,
          strategy: 'skipped',
          behindBy: d.behindBy,
          reason: 'diverged; user chose to keep the local branch',
        };
  }

  if (d.behindBy === 0) {
    if (base === d.currentBranch && repositoryId) {
      await resyncHaiveProjections(ctx.db, repositoryId, ctx.repoPath);
    }
    return { synced: true, base, strategy: 'noop', behindBy: 0, reason: null };
  }

  return fastForward(
    ctx,
    base,
    repositoryId,
    base === d.currentBranch ? 'checkout' : 'ref',
    d.behindBy,
  );
}
