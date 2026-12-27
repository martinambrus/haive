import { projectionMoveStep } from '../../../project-state/projection-move.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { FormField, FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { detectOrigin, gitRun, OriginUrlError } from '../../../repo/git-push.js';
import { gitGaveNoAnswer } from '../../../repo/git-exec.js';
import { buildMergeFixPrompt } from '../../git-merge.js';
import { requireUsableGit } from '../../../repo/git-workspace.js';
import { fastForwardBase, fetchOrigin, syncBaseChoice } from '../../base-sync.js';
import { releaseMergeDir } from '../../merge-dir-claim.js';
import { resyncHaiveProjections } from '../../../project-state/set-aside.js';

// Pre-branch base sync. Runs after the canary, before triage and the env prelude (the
// explicit pull in orderWorkflowRunList places it there). Brings the LOCAL base
// branch up to date with origin so 01-worktree-setup cuts the feature branch from
// the fresh tip AND 12-worktree-cleanup's later base push is a fast-forward — neither
// step fetches, so without this the branch starts stale and the cleanup push is
// non-ff-rejected. Fast-forward when possible; an LLM-assisted merge (reusing
// resolveMergePhase) only on real divergence. Fetch failures warn-and-continue with
// the stale base — a flaky connection must never block a task.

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

    const cur = await gitRun(ctx.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (cur.code !== 0) {
      // An unborn HEAD is an explicit absence (exit 1), not every failure of the branch read.
      if (!gitGaveNoAnswer(cur)) {
        const head = await gitRun(ctx.repoPath, ['rev-parse', '-q', '--verify', 'HEAD']);
        if (head.code === 1) return empty;
      }
      throw new Error(
        `could not read the checkout's current branch: ${(cur.stderr || cur.stdout).trim()}`,
      );
    }
    const currentBranch = cur.stdout.trim();
    // Detached HEAD ('HEAD') has no branch to freshen — skip the sync, let 01 cope.
    const base = currentBranch && currentBranch !== 'HEAD' ? currentBranch : null;

    const baseFields = {
      hasGit: true,
      currentBranch,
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

    const fetch = await fetchOrigin(ctx, base, await taskRepositoryId(ctx));
    if (!fetch.ok) {
      return { ...empty, ...baseFields, hasOrigin: true, fetchOk: false, fetchError: fetch.error };
    }
    const behind = await countCommits(ctx.repoPath, `${base}..origin/${base}`);
    const ahead = await countCommits(ctx.repoPath, `origin/${base}..${base}`);
    const compareError = behind.error ?? ahead.error;
    if (compareError !== null) {
      return { ...empty, ...baseFields, hasOrigin: true, fetchOk: true, compareError };
    }
    return {
      ...empty,
      ...baseFields,
      hasOrigin: true,
      fetchOk: true,
      behindBy: behind.count,
      aheadBy: ahead.count,
      diverged: behind.count > 0 && ahead.count > 0,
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

    if (!detected.hasOrigin) {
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
        'The feature branch (next step) is cut from this branch after it is freshened from origin.',
    });

    // Divergence is the only real decision: merge origin in (AI-assisted) or skip.
    // selectedMerge reads syncAction, so this field is what drives the merge phase.
    if (detected.fetchOk && detected.diverged) {
      fields.push({
        type: 'radio',
        id: 'syncAction',
        label: 'How should the divergence be handled?',
        default: 'merge',
        required: true,
        options: [
          {
            value: 'merge',
            label: 'Merge the matching origin branch into the selected base (AI-assisted)',
          },
          { value: 'skip', label: 'Skip — use the local branch as-is' },
        ],
      });
    }

    // The only real decisions are a divergence (merge vs skip) or a failed fetch the
    // user should see; everything else (clean fast-forward, up to date, no origin) has
    // nothing to weigh, so auto-submit it — posting the base default — to keep a clean
    // sync hands-free. autoContinue still auto-answers the gated cases when it is on.
    const autoSubmit = !(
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
  // resolveMergePhase (runs after the form, before apply). A different submitted base
  // is merged in its own worktree. No push (pushBase is unset).
  mergeResolve: {
    requiredCapabilities: ['tool_use', 'file_write'],
    selectedMerge: (formValues) => formValues.syncAction === 'merge',
    buildFixPrompt: ({ featureBranch, guidance }) =>
      buildMergeFixPrompt(featureBranch, undefined, guidance, true),
    buildClarificationForm: ({ baseBranch, featureBranch, uncertainty }) => ({
      title: 'Sync conflict — your input needed',
      description: `The AI is unsure how to merge ${featureBranch} into ${baseBranch}.`,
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
    const values = args.formValues as { base?: string; syncAction?: string };

    if (!d.hasGit || !d.baseBranch) {
      return {
        synced: false,
        base: null,
        strategy: 'skipped',
        behindBy: 0,
        reason: 'no git branch',
      };
    }
    const base = syncBaseChoice(values.base, d.baseBranch);

    // A claim this step left when its release failed would hold every other task out of the checkout.
    if (await taskRepositoryId(ctx)) {
      await releaseMergeDir(ctx.db, { mergeDir: ctx.repoPath, stepId: ctx.taskStepId });
    }

    if (!d.hasOrigin) {
      return { synced: false, base, strategy: 'skipped', behindBy: 0, reason: 'no origin remote' };
    }
    if (!d.fetchOk) {
      return {
        synced: false,
        base,
        strategy: 'skipped',
        behindBy: 0,
        reason: `fetch failed: ${d.fetchError ?? 'unknown'}`,
      };
    }

    if (base === d.baseBranch && d.compareError) {
      return {
        synced: false,
        base,
        strategy: 'skipped',
        behindBy: 0,
        reason: `could not compare ${base} with origin/${base}: ${d.compareError}`,
      };
    }

    // The resolver already merged the submitted branch. Only a root merge needs a root sync.
    if (d.diverged) {
      let behindBy = base === d.baseBranch ? d.behindBy : 0;
      if (base !== d.baseBranch && values.syncAction === 'merge') {
        const row = await ctx.db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
          columns: { mergeResolveState: true },
        });
        const saved = row?.mergeResolveState;
        behindBy =
          saved?.baseBranch === base && saved.baseShaBefore && saved.incomingSha
            ? (await countCommits(ctx.repoPath, `${saved.baseShaBefore}..${saved.incomingSha}`))
                .count
            : 0;
      }
      if (values.syncAction === 'merge' && base === d.currentBranch) {
        const repositoryId = await taskRepositoryId(ctx);
        if (repositoryId) await resyncHaiveProjections(ctx.db, repositoryId, ctx.repoPath);
      }
      return values.syncAction === 'merge'
        ? { synced: true, base, strategy: 'merge', behindBy, reason: null }
        : {
            synced: false,
            base,
            strategy: 'skipped',
            behindBy,
            reason: 'diverged; user chose to keep the local branch',
          };
    }

    if (base === d.baseBranch && d.behindBy === 0) {
      if (base === d.currentBranch) {
        const repositoryId = await taskRepositoryId(ctx);
        if (repositoryId) await resyncHaiveProjections(ctx.db, repositoryId, ctx.repoPath);
      }
      return { synced: true, base, strategy: 'noop', behindBy: 0, reason: null };
    }

    const result = await fastForwardBase(
      ctx,
      base,
      base === d.currentBranch
        ? { kind: 'checkout', repositoryId: await taskRepositoryId(ctx) }
        : { kind: 'ref' },
    );
    return {
      synced: result.kind === 'ff',
      base,
      strategy: result.kind === 'ff' ? 'ff' : 'skipped',
      behindBy: result.kind === 'origin' ? 0 : d.behindBy,
      reason: result.reason,
    };
  },
});
