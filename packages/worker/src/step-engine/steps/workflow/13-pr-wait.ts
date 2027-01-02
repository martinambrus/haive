import { withToolOutput } from '../../../tool-output-error.js';
import { splitWorktreePath } from '../../../repo/worktree-paths.js';
import { assertWorktreeRestored, keptForSharer } from '../../../repo/worktree-restore.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { StepSupersededError, updateOwnedStep } from '../../step-ownership.js';
import {
  describeChanges,
  readUncommittedChanges,
  worktreeGone,
} from '../../../repo/worktree-changes.js';
import { findWorktreePathClaimant } from '../../../repo/worktree-claims.js';
import { removeWorktreeDir } from '../../../repo/worktree-remove.js';
import { submoduleHistoryAtRisk } from '../../../repo/submodule-history.js';
import { killTaskDdevRunners } from '../../../sandbox/ddev-runner.js';
import { killTaskAppRunners } from '../../../sandbox/app-runner.js';
import { killTaskIdeContainers } from '../../../sandbox/ide-runner.js';
import { WorktreeNotDirectoryError, WorktreeRemovedError } from '../../../repo/task-worktree.js';
import { resolveInvocationUsesWorktreeGitBoundary } from '../../../repo/worktree-git-boundary.js';
import {
  buildRagUsagePrompt,
  loadRagUsageInput,
  saveRagUsage,
  type RagUsageInput,
} from './_rag-usage.js';

interface PrWaitDetect {
  ragUsage?: RagUsageInput;
  ragUsageSkipReason?: string;
  /** True when this task opened a pull request (12-worktree-cleanup create_pr). When
   *  false the step is a no-op pass-through and the task completes normally. */
  pending: boolean;
  prUrl: string | null;
  prProvider: string | null;
  finalizeMode: string | null;
  worktreePath: string | null;
  branchName: string | null;
}

interface PrWaitApply {
  finalized: boolean;
  removed: boolean;
  message: string;
}

/** Terminal step of the create_pr close-out path. When a PR was opened, it parks the
 *  task in waiting_pr while the PR is reviewed (shedding the ddev/IDE runtime but
 *  keeping the worktree), then on merge (auto via the poller) or a manual Finalize it
 *  removes the worktree and lets the task complete. Every path also records a
 *  best-effort RAG usage review before completion. */
export const prWaitStep: StepDefinition<PrWaitDetect, PrWaitApply> = {
  metadata: {
    id: '13-pr-wait',
    workflowType: 'workflow',
    index: 15,
    title: 'Pull request',
    description:
      'Waits for the pull request opened at cleanup to merge, then removes the worktree and finishes the task. Without a PR, only the RAG usage review runs.',
    requiresCli: true,
  },

  // When this step parks (a PR is open), show the task as waiting_pr rather than the
  // generic waiting_user, so the UI and the PR-status poller can key on it. Only takes
  // effect when this step's own form parks — the no-PR path returns a null form (manual
  // mode parks it on the synthesized confirm), so a non-PR task never enters waiting_pr.
  parkTaskStatus: 'waiting_pr',

  async detect(ctx: StepContext): Promise<PrWaitDetect> {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: {
        prUrl: true,
        prProvider: true,
        prFinalizeMode: true,
        worktreePath: true,
        worktreeBranch: true,
      },
    });
    const pending = !!task?.prUrl;
    if (pending) {
      // Shed the runtime but keep the worktree and editor backups so "Reopen
      // environment" can restore unsaved edits while addressing review feedback.
      // Idempotent (a no-op if already gone); detect runs once (its output is persisted),
      // so a later reopen is not clobbered by a re-run.
      const shed = await Promise.allSettled([
        killTaskDdevRunners(ctx.taskId),
        killTaskAppRunners(ctx.taskId),
        killTaskIdeContainers(ctx.taskId, ctx.db, { keepUserData: true }),
      ]);
      // A DDEV database still owed a restore refuses removal; say so rather than drop it.
      for (const result of shed)
        if (result.status === 'rejected')
          ctx.logger.warn({ err: result.reason }, 'PR wait kept a runtime it could not shed');
    }
    return {
      ragUsage: await readUsage(ctx),
      pending,
      prUrl: task?.prUrl ?? null,
      prProvider: task?.prProvider ?? null,
      finalizeMode: task?.prFinalizeMode ?? null,
      worktreePath: task?.worktreePath ?? null,
      branchName: task?.worktreeBranch ?? null,
    };
  },

  form(_ctx, detected): FormSchema | null {
    // No PR → nothing to wait for. Return null so the step skips straight to apply
    // (a no-op) and the task completes as it would without this step — no park, so a
    // non-PR task never touches waiting_pr.
    if (!detected.pending) return null;

    const finalizeLine =
      detected.finalizeMode === 'manual'
        ? 'This task waits for you to click Finalize.'
        : 'This task finishes automatically when the pull request merges.';
    return {
      title: 'Pull request',
      description: 'Waiting for the pull request to be reviewed and merged.',
      fields: [
        {
          type: 'note',
          id: 'prWaitNote',
          label: 'Pull request open',
          body: `Branch **${detected.branchName ?? ''}** is on the remote as a pull request${
            detected.prProvider ? ` (${detected.prProvider})` : ''
          }. ${finalizeLine} The worktree is kept until then — use **Reopen environment** to make review-requested changes and push them to the PR branch. [Open the pull request](${detected.prUrl ?? ''})`,
          variant: 'info',
        },
      ],
      submitLabel: 'Finalize now (finish; a clean worktree is removed)',
    };
  },

  llm: {
    requiredCapabilities: [],
    optional: true,
    disableTools: true,
    toolProfile: 'none',
    skipAgentRules: true,
    timeoutMs: 120_000,
    skipIf: ({ detected }) => {
      const d = detected as PrWaitDetect;
      // A reopened PR can gain queries after detect; refresh it at finalization.
      return (
        !d.pending &&
        d.ragUsage !== undefined &&
        !d.ragUsage.queries.some((q) => q.hitCount > 0 && q.hits !== null)
      );
    },
    async prepare({ ctx, detected }) {
      const d = detected as PrWaitDetect;
      d.ragUsage = await readUsage(ctx);
      delete d.ragUsageSkipReason;
      if (d.ragUsage.queries.length > 0 && d.ragUsage.runs.some((run) => run.turns.length > 0)) {
        try {
          // Tool-less invocations still mount the task's tree. Never override that
          // tree with the main checkout just to run this best-effort classifier.
          await resolveInvocationUsesWorktreeGitBoundary(ctx.db, ctx.taskId);
        } catch (err) {
          ctx.throwIfCancelled();
          if (err instanceof WorktreeRemovedError) {
            d.ragUsageSkipReason =
              'RAG usage review skipped because the task worktree was removed.';
          } else if (err instanceof WorktreeNotDirectoryError) {
            d.ragUsageSkipReason =
              'RAG usage review skipped because the task worktree path is not a directory.';
          } else {
            throw err;
          }
        }
      }
      // A PR can remain open while agents do more work. Preserve this refreshed
      // input so apply validates the same evidence after the CLI resumes the step.
      try {
        await updateOwnedStep(ctx.db, ctx.taskStepId, { detectOutput: d });
      } catch (err) {
        if (err instanceof StepSupersededError) throw err;
        ctx.throwIfCancelled();
        ctx.logger.warn({ err }, 'could not checkpoint RAG usage input');
        d.ragUsage = { queries: [], runs: [] };
      }
      // skipIf runs before refresh. A parked PR can gain or lose classifiable
      // evidence; decide again now without reserving a CLI or spending tokens.
      if (
        d.ragUsageSkipReason ||
        d.ragUsage.queries.length === 0 ||
        !d.ragUsage.runs.some((run) => run.turns.length > 0)
      ) {
        return false;
      }
    },
    buildPrompt: ({ detected }) =>
      buildRagUsagePrompt((detected as PrWaitDetect).ragUsage ?? { queries: [], runs: [] }),
  },

  async apply(ctx, args): Promise<PrWaitApply> {
    const d = args.detected;
    try {
      const input = d.ragUsage ?? (await readUsage(ctx));
      await saveRagUsage(
        ctx,
        input,
        args.llmOutput,
        args.llmOutput == null ? d.ragUsageSkipReason : undefined,
      );
    } catch (err) {
      ctx.throwIfCancelled();
      ctx.logger.warn({ err }, 'RAG usage review unavailable; continuing finalization');
    }
    // A restore can become due while the PR is open. Even a kept worktree
    // loses its runner on completion, including the path without a PR.
    const keepWorktree = async (message: string): Promise<PrWaitApply> => {
      await assertWorktreeRestored(ctx.db, ctx.taskId, null, {
        finishingTask: true,
        workspaceGone: d.worktreePath ? await worktreeGone(d.worktreePath) : false,
        withoutRemoval: true,
        status: 'failed',
      });
      return { finalized: d.pending, removed: false, message };
    };
    if (!d.pending) return keepWorktree('no pull request; nothing to wait for');
    if (!d.worktreePath) return keepWorktree('finalized (no worktree recorded)');
    // Removal also deletes what no commit holds, so a worktree that holds any, or that git cannot
    // read, stays. The task can finish once it owes no restore.
    const held = await readUncommittedChanges(d.worktreePath, 0);
    if (held === null || held.count > 0) {
      ctx.logger.warn(
        { worktreePath: d.worktreePath, uncommitted: held?.count ?? null },
        'pr-wait worktree kept: it holds uncommitted changes or git could not read it',
      );
      return keepWorktree(
        `finalized; worktree kept at ${d.worktreePath}: ${held === null ? 'it could not be checked for uncommitted changes' : `removing it would delete ${describeChanges(held.count)}`}`,
      );
    }
    // Removal deletes each submodule's git data too, which no uncommitted-changes read covers.
    const atRisk = await submoduleHistoryAtRisk(ctx.repoPath, d.worktreePath);
    if (atRisk) {
      ctx.logger.warn(
        { worktreePath: d.worktreePath, reason: atRisk },
        'pr-wait worktree kept: removing it could lose submodule commits',
      );
      return keepWorktree(
        `finalized; worktree kept at ${d.worktreePath}: removing it could lose submodule commits (${atRisk}). Push the commits to the submodule's remote or fix the unreadable history, then Retry.`,
      );
    }
    // Finalize: remove the worktree (keep the local branch — the merge is on the remote).
    // Loud on failure like 12-worktree-cleanup: a silent removed:false would leak the
    // worktree, since completion teardown does not reap it for workflow tasks.
    const kept = await assertWorktreeRestored(
      ctx.db,
      ctx.taskId,
      splitWorktreePath(d.worktreePath),
      { finishingTask: true, workspaceGone: await worktreeGone(d.worktreePath), status: 'failed' },
    ).catch(keptForSharer);
    if (kept) {
      ctx.logger.warn({ worktreePath: d.worktreePath }, kept.message);
      return { finalized: true, removed: false, message: `finalized — ${kept.message}` };
    }
    const sharer = await findWorktreePathClaimant(ctx.db, {
      worktreePath: d.worktreePath,
      taskId: ctx.taskId,
    });
    if (sharer) {
      ctx.logger.warn(
        { worktreePath: d.worktreePath, sharerTaskId: sharer.id, sharerStatus: sharer.status },
        'pr-wait worktree kept because another live task claims it',
      );
      return {
        finalized: true,
        removed: false,
        message: `Finalized. The worktree at ${d.worktreePath} is still in use by task ${sharer.id}.`,
      };
    }
    const res = await removeWorktreeDir(ctx.repoPath, d.worktreePath);
    if (!res.removed) {
      ctx.logger.error(
        { cause: res.cause, ...res.details, worktreePath: d.worktreePath },
        'pr-wait worktree removal failed',
      );
      throw withToolOutput(
        new Error(
          `removing the worktree at ${d.worktreePath} failed: ${res.error ?? 'unknown error'}`,
          { cause: res.cause },
        ),
      );
    }
    ctx.logger.info({ prUrl: d.prUrl }, 'pr-wait finalized; worktree removed');
    return {
      finalized: true,
      removed: true,
      message: `finalized: removed worktree ${d.worktreePath}`,
    };
  },
};

async function readUsage(ctx: StepContext): Promise<RagUsageInput> {
  try {
    return await loadRagUsageInput(ctx);
  } catch (err) {
    ctx.throwIfCancelled();
    ctx.logger.warn({ err }, 'could not load RAG usage evidence');
    return { queries: [], runs: [] };
  }
}
