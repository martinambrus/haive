import { ToolOutputError } from '../../../tool-output-error.js';
import { code } from '../../markdown-literal.js';
import { landPlanMergeWithRecovery } from '../../fast-forward.js';
import { projectionMoveStep } from '../../../project-state/projection-move.js';
import { runProjectStatePush, commitProjectStatePush } from '../../../project-state/push.js';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, inArray, ne, or } from 'drizzle-orm';
import { lockRepositoryTasksKey, schema } from '@haive/database';
import {
  CONFIG_KEYS,
  PLAN_MERGE_MESSAGE_EVENT,
  configService,
  type FormSchema,
} from '@haive/shared';
import {
  claimPlanScratch,
  checkPlanScratchOwner,
  planScratchOwner,
  lockPlanScratch,
} from '@haive/shared/plan-merge-admission';
import { lockPlanMerge } from '@haive/shared/plan';
import type { Database, DbTx } from '@haive/database';
import { logger, safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import type { StepDefinition } from '../../step-definition.js';
import { appendStepWarning } from '../../step-ownership.js';
import {
  abortMerge as abortGitMerge,
  completeMergeHostSide,
  mergeFixBlocker,
  fixerIndexHeldNote,
  fixerLeftoversWarning,
  recordFixerLeftovers,
  relocateFixerChanges,
  type FixBaseline,
  type FixBaselineUnavailable,
} from '../../git-merge.js';
import {
  HAIVE_OWN_FILES_LINE,
  HAIVE_OWN_FILES_REVIEW_LINE,
  handBackAfterMove,
} from '../../git-merge.js';
import {
  isSingleLine,
  mergeReviewGuard,
  REPO_IS_DATA_ACTING_LINES,
  REPO_IS_DATA_MERGE_LINES,
  survivesFence,
} from '../_untrusted-repo.js';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import {
  MOVE_ATTEMPTS,
  putBackProjections,
  recoverAfterMoveFailure,
  restoreProjectionsInTx,
  resyncWithKeptMetadata,
  setAsideHaiveProjections,
  type KeptFiles,
} from '../../../project-state/set-aside.js';
import {
  checkPlanMergeHistory,
  commitMerge,
  conflictCount,
  conflictedPaths,
  divergence,
  preparePlanMergeWorktree,
  removeUnusedPlanMergeWorktree,
  ShallowHistoryError,
  PLAN_MERGE_LIVE_STATUSES,
  fetchOrigin,
  headCommit,
  mergeOriginInto,
  PlanCheckoutMovedBackError,
  planConfirmationTip,
  planMergeWorktreePath,
  planRevisionBase,
  removePlanMergeWorktree,
  reopenResolvedMerge,
  replacedResolutions,
  requireCompleteHistory,
  resolvedWithOrigin,
  unlandedResolvedMerge,
  type ConflictedPaths,
} from '../../../plan/merge.js';
import {
  PLAN_MERGE_PRIOR_EVENT,
  priorResolutionLines,
  readPriorResolution,
  type PriorRef,
  type PriorResolution,
} from '../../../plan/merge-prior.js';
import {
  advancePlanBaseFromCommit,
  flushPlanMirrorForRepository,
  reconcilePlanFromCheckout,
  seedPlanBaseFromCheckout,
  writePlanMirror,
} from '../../../plan/mirror.js';
import {
  moveAsideFixerLeftovers,
  moveAsideRecordedLeftovers,
  planMergeFixBaseline,
} from '../../../plan/merge-baseline.js';
import { commitPlanSnapshotFiles } from '../../../plan/snapshot-git.js';
import { taskSecretMaskPolicy } from '../../../queues/cli-exec/secret-mask.js';
import { pushOriginNote } from '../../push-preview.js';
import {
  approvedOrigin,
  getOriginIdentities,
  matchesOrigin,
  PUSH_MISMATCH,
  pushOriginSnapshot,
  type PushOriginSnapshot,
  pushBranch,
  gitRun,
} from '../../../repo/git-push.js';
import { gitGaveNoAnswer } from '../../../repo/git-exec.js';
import { mergeStateHeld } from '../../../repo/git-operation.js';
import { checkoutHoldingTasks } from '../../../repo/refresh.js';
import { WORKTREE_SUBDIR } from '../../../repo/worktree-paths.js';

/** Must match the directory `planMergeWorktreePath` builds. */
const PLAN_MERGE_DIR_NAME = 'plan-merge';

/**
 * Resolve a conflicted plan pull, as a conversation.
 *
 * `save()` and `pull()` integrate the remote on their own whenever they can; this
 * exists for the case they cannot — a merge with conflicts outside the plan mirror's
 * own two files. The prompting case is the ordinary one: a blank Haive repository
 * pushed at a GitHub repository created with a README, which share no commit at all,
 * so every file present on both sides collides.
 *
 * A task rather than something the plan-mirror job could do itself, because the fix
 * agent needs one: `cli_invocations.task_id` is NOT NULL, `CliExecJobPayload.taskId`
 * is required, and `resumeStepIfLinked` returns early without a step row — nothing
 * would ever wake the loop back up.
 *
 * ONE turn is TWO passes, exactly as 01-plan-chat describes: the engine runs form()
 * before the LLM, so a step that parks first cannot answer first.
 *
 *   answer pass  — work is pending, so no form is offered. The agent resolves the
 *                  conflicts, the host verifies, and the step re-enters itself.
 *   collect pass — the resolution is ready to look at, so the form is offered and the
 *                  step parks. Confirm lands and pushes; a message runs another pass.
 *
 * The transcript lives in `task_events`, not in this step's output, because the
 * revise loop resets the step row every cycle and would take the history with it.
 * A table like `plan_node_messages` would be the wrong shape: that exists because a
 * NODE accumulates conversations across many tasks, while a merge conversation
 * belongs to one task and dies with it.
 */

/** How many agent passes one conflict set gets before the user is asked. Mirrors
 *  MAX_MERGE_CONFLICT_RETRIES in merge-resolver.ts, and for the same reason: without
 *  a cap a resolver that cannot resolve spends an invocation per round forever.
 *  MEASURED before it existed — 17 invocations and 12 identical "Still unresolved"
 *  turns on one README. Counted since the last USER message, so guidance refills the
 *  budget exactly as a guided retry does there. */
const MAX_AGENT_PASSES = 4;

interface PlanMergeDetect {
  pushOrigin?: PushOriginSnapshot;
  repositoryId: string | null;
  branch: string;
  worktreePath: string;
  /** The merge worktree relative to the repo root, which is the agent's working directory. */
  worktreeRelPath: string;
  /** Agent passes already spent on this conflict set. */
  attempts: number;
  /** Unmerged paths still awaiting a decision. A clean path may still need review. */
  conflicts: string[];
  /** A previous resolution that Git replaced cleanly still needs the person's guidance. */
  reviewPaths?: string[];
  revisionNotice?: string;
  /** Further unmerged paths whose names are not UTF-8. Absent in a detect saved before it existed. */
  undecodable?: number;
  unrelated: boolean;
  transcript: { role: string; body: string }[];
  /** The guidance this pass is acting on — the newest user message with nothing
   *  after it. Null once the agent has replied to it. */
  pendingGuidance: string | null;
  /** True while the merge is live in the worktree. */
  mergeOpen: boolean;
  /** The answer a reopen took back, read for the conflicts still open; absent unless this merge is that reopen's. */
  priorResolution?: PriorResolution;
  /** The tree the agent is sent into on an answer pass; absent on a collect pass. */
  fixBaseline?: FixBaseline | FixBaselineUnavailable | null;
  /** Set when that tree came from an earlier pass, whose fixer may have changed it since. */
  fixBaselineReused?: boolean;
  /** The task that recorded it, which may be another conversation that left this merge open. */
  fixBaselineOwner?: string;
}

interface PlanMergeApply {
  resolved: boolean;
  landed: boolean;
  pushed: boolean;
  conflicts: number;
  summary: string;
  continueRequested: boolean;
  pass: 'answer' | 'collect';
}

async function recordMessage(
  db: Database,
  taskId: string,
  taskStepId: string,
  role: 'user' | 'assistant',
  body: string,
  revisionNotice?: string,
): Promise<void> {
  await db.insert(schema.taskEvents).values({
    taskId,
    taskStepId,
    eventType: PLAN_MERGE_MESSAGE_EVENT,
    payload: { role, body, ...(revisionNotice ? { revisionNotice } : {}) },
  });
}

async function loadConversation(
  db: Database,
  taskId: string,
): Promise<{
  transcript: { role: string; body: string }[];
  prior: PriorRef | null;
  revisionNotice?: string;
}> {
  const rows = await db
    .select({ eventType: schema.taskEvents.eventType, payload: schema.taskEvents.payload })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        inArray(schema.taskEvents.eventType, [PLAN_MERGE_MESSAGE_EVENT, PLAN_MERGE_PRIOR_EVENT]),
      ),
    )
    .orderBy(asc(schema.taskEvents.createdAt));
  const transcript: { role: string; body: string }[] = [];
  let prior: PriorRef | null = null;
  let revisionNotice: string | undefined;
  for (const r of rows) {
    if (r.eventType === PLAN_MERGE_PRIOR_EVENT) {
      const p = (r.payload ?? {}) as { sha?: unknown; head?: unknown; base?: unknown };
      prior =
        typeof p.sha === 'string' && typeof p.head === 'string'
          ? { sha: p.sha, head: p.head, ...(typeof p.base === 'string' ? { base: p.base } : {}) }
          : null;
      continue;
    }
    const p = (r.payload ?? {}) as { role?: string; body?: string; revisionNotice?: string };
    if (p.role === 'user' || p.revisionNotice) revisionNotice = p.revisionNotice;
    transcript.push({ role: p.role ?? 'assistant', body: p.body ?? '' });
  }
  return { transcript, prior, ...(revisionNotice ? { revisionNotice } : {}) };
}

async function currentBranch(repoPath: string): Promise<string> {
  const res = await gitRun(repoPath, ['branch', '--show-current']);
  if (res.code !== 0) {
    throw new ToolOutputError(
      `git branch failed in ${repoPath}: ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  return res.stdout.trim();
}

async function mergeIsOpen(worktreePath: string): Promise<boolean> {
  const res = await gitRun(worktreePath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  // A branch or tag named MERGE_HEAD answers that spec with no merge open.
  if (res.code === 0) return mergeStateHeld(worktreePath);
  if (res.code === 1) return false;
  throw new ToolOutputError(
    `git rev-parse MERGE_HEAD failed in ${worktreePath}: ${(res.stderr || res.stdout).trim()}`,
  );
}

const conflictTotal = (d: Pick<PlanMergeDetect, 'conflicts' | 'undecodable'>): number =>
  d.conflicts.length + (d.undecodable ?? 0);

/** Whether THIS pass runs the agent. The single source both `llm.skipIf` and `form`
 *  read, so they cannot disagree about which of the two passes this is. */
function needsAgentPass(d: PlanMergeDetect): boolean {
  return (conflictTotal(d) > 0 || !!d.reviewPaths?.length) && d.attempts < MAX_AGENT_PASSES;
}

/** The names a message can show: those that fit a line, then how many more there are. */
function conflictList(found: Pick<ConflictedPaths, 'paths' | 'undecodable'>): string {
  const more = found.undecodable > 0 ? [`${found.undecodable} more whose names are not UTF-8`] : [];
  return [...found.paths, ...more].join(', ');
}

const otherTasksWorking = (n: number): string =>
  `${n} other task${n === 1 ? ' is' : 's are'} working in this checkout; confirm again once ${n === 1 ? 'it finishes' : 'they finish'}`;

/** A name that would open a line of its own stays off the prompt: the agent would read it as text. */
function fitsPromptLine(path: string): boolean {
  return isSingleLine(path) && survivesFence(path);
}

function conflictPromptLines(d: PlanMergeDetect): string[] {
  if (!conflictTotal(d)) return [];
  const listed = d.conflicts.filter(fitsPromptLine);
  const unlisted = conflictTotal(d) - listed.length;
  return [
    d.unrelated
      ? 'These two histories are UNRELATED — this repository was created separately from ' +
        'the remote, so every file that exists on both sides collides even though nobody ' +
        'edited them against each other. Prefer the side that is genuinely the project and ' +
        'fold in anything worth keeping from the other; a placeholder generated by a tool ' +
        'should give way to real content.'
      : 'These two histories diverged from a common ancestor, so each conflict is a real ' +
        "two-sided edit. Combine them; don't drop either side's work.",
    '',
    `Conflicting files (${conflictTotal(d)}):`,
    ...listed.map((p) => `- ${p}`),
    ...(unlisted > 0
      ? [
          `- and ${unlisted} more whose names cannot be shown on a line; find them by their conflict markers.`,
        ]
      : []),
    '',
  ];
}

// The files the pass names are data: conflicted files on a conflict pass, the review files too
// on a revision.
function mergeDataGuard(d: PlanMergeDetect): readonly string[] {
  return d.reviewPaths?.length ? mergeReviewGuard(conflictTotal(d) > 0) : REPO_IS_DATA_MERGE_LINES;
}

function haiveOwnFilesLine(d: PlanMergeDetect): string {
  return conflictTotal(d) ? HAIVE_OWN_FILES_LINE : HAIVE_OWN_FILES_REVIEW_LINE;
}

/** The resolution prompt. The agent's working directory is the merge worktree itself. */
function buildPrompt(d: PlanMergeDetect): string {
  const review = d.reviewPaths?.filter(fitsPromptLine) ?? [];
  return [
    d.reviewPaths?.length
      ? 'Review the revised merge in this repository and apply the user’s guidance.'
      : 'A git merge conflict is live in this repository and you are resolving it.',
    '',
    'Your working directory IS the merge. Every path below is relative to it and can be',
    'opened and edited directly.',
    '',
    ...mergeDataGuard(d),
    '',
    ...(d.pendingGuidance ? ['', `What the user asked for: ${d.pendingGuidance}`, ''] : []),
    ...conflictPromptLines(d),
    ...(d.reviewPaths?.length
      ? [
          'Git merged these files cleanly but replaced your previous resolution. Review them, preserving new checkout edits and applying the user’s guidance:',
          ...review.map((p) => `- ${p}`),
          ...(review.length < d.reviewPaths.length
            ? [`- ${d.reviewPaths.length - review.length} more names cannot be shown on a line.`]
            : []),
          '',
        ]
      : []),
    ...(d.priorResolution
      ? [...priorResolutionLines(d.transcript, d.priorResolution, conflictTotal(d) === 0), '']
      : []),
    ...(conflictTotal(d)
      ? [
          'Resolve EVERY conflict by EDITING those files: remove the <<<<<<< / ======= / >>>>>>>',
          'markers and leave the content you want to keep.',
          d.reviewPaths?.length
            ? 'Change only the conflicted files and the files listed for review.'
            : 'Change no other file: only the conflicted files are committed.',
        ]
      : ['Change only the files listed for review.']),
    haiveOwnFilesLine(d),
    'Do NOT run git — it is unavailable here; the orchestrator stages and commits the merge',
    'after you finish. Do NOT run tests or any other commands.',
    '',
    'Write ONE short paragraph saying what you did to',
    'each file, so a person can confirm it without reading the diff.',
  ].join('\n');
}

export const planMergeStep: StepDefinition<PlanMergeDetect, PlanMergeApply> = projectionMoveStep({
  metadata: {
    id: '01-plan-merge',
    workflowType: 'plan_merge',
    index: 0,
    title: 'Resolve plan merge',
    description:
      'Merges the remote into this checkout and resolves the conflicting files, as a conversation you confirm.',
    requiresCli: true,
  },

  async shouldRun(): Promise<boolean> {
    return (await configService.getBoolean(CONFIG_KEYS.PLAN_CANVAS_ENABLED, true)) !== false;
  },

  async detect(ctx): Promise<PlanMergeDetect> {
    const [task] = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    const repositoryId = task?.repositoryId ?? null;
    const branch = await currentBranch(ctx.repoPath);
    const worktreePath = planMergeWorktreePath(ctx.repoPath);
    const worktreeRelPath = `${WORKTREE_SUBDIR}/${PLAN_MERGE_DIR_NAME}`;
    const {
      transcript,
      prior: recordedPrior,
      revisionNotice,
    } = await loadConversation(ctx.db, ctx.taskId);
    const last = transcript.at(-1);
    // Passes since the last thing the USER said. A new instruction is a new problem.
    const sinceUser = [...transcript].reverse().findIndex((m) => m.role === 'user');
    const attempts = (
      sinceUser === -1 ? transcript : transcript.slice(transcript.length - sinceUser)
    ).filter((m) => m.role === 'assistant').length;

    const empty: PlanMergeDetect = {
      repositoryId,
      branch,
      worktreePath,
      worktreeRelPath,
      attempts,
      conflicts: [],
      unrelated: false,
      transcript,
      pendingGuidance: null,
      mergeOpen: false,
    };
    if (!repositoryId || !branch) return empty;

    // The merge is (re)established here rather than in apply, so a step reset — which
    // the revise loop does on every cycle — cannot leave the conversation talking
    // about a worktree that no longer has a merge in it.
    const createdAt = await preparePlanMergeWorktree(ctx.repoPath, { conversation: true });
    await claimPlanScratch(ctx.repoPath, ctx.taskId);
    const repo = await ctx.db.query.repositories.findFirst({
      where: eq(schema.repositories.id, repositoryId),
      columns: { credentialsSecretId: true, remoteUrl: true },
    });
    let open = await mergeIsOpen(worktreePath);
    let opened = false;
    let unrelated = false;
    let priorRef = recordedPrior;
    let identity: Record<string, string> | undefined;
    if (!open) {
      try {
        identity = await resolveGitEnv(ctx.db, { userId: ctx.userId, repositoryId });
        const access = {
          db: ctx.db,
          userId: ctx.userId,
          remoteUrl: repo?.remoteUrl,
          ...(repo?.credentialsSecretId ? { credentialId: repo.credentialsSecretId } : {}),
        };
        const originBranch = await fetchOrigin({ ...access, repoPath: ctx.repoPath, branch });
        // A revision opens a new merge and must still prove its ancestry.
        const confirming =
          !createdAt &&
          last?.role !== 'user' &&
          originBranch === 'present' &&
          (await resolvedWithOrigin({ repoPath: ctx.repoPath, worktreePath, branch }));
        const gap = confirming
          ? null
          : await divergence(ctx.repoPath, branch, originBranch, access);
        unrelated = gap?.unrelated ?? false;
        // A moved or missing remote can leave a different merge in the scratch worktree.
        // Even an answer that already includes the fetched tip can hide an older merge.
        if (!createdAt) {
          await checkPlanMergeHistory(
            ctx.repoPath,
            await headCommit(ctx.repoPath),
            await headCommit(worktreePath),
            originBranch === 'present' ? branch : undefined,
          );
        }
        const unlanded =
          last?.role === 'user'
            ? await unlandedResolvedMerge({ repoPath: ctx.repoPath, worktreePath, branch })
            : null;
        if (unlanded && gap?.behind === 0 && !gap.unrelated) {
          throw new Error(
            `The checkout already contains origin/${branch}. There is nothing left to merge. ` +
              `Review the saved resolution at ${unlanded.sha} in the repository terminal and keep any changes you want. Then choose Cancel on the task page to discard this merge conversation.`,
          );
        }
        if (gap && gap.behind > 0) {
          if (unlanded) unlanded.head = await planRevisionBase(ctx.repoPath, branch);
          // Before the reset takes the answer back, and not twice for one that a crash left half taken.
          if (unlanded && (unlanded.sha !== priorRef?.sha || unlanded.head !== priorRef.head)) {
            await ctx.db.insert(schema.taskEvents).values({
              taskId: ctx.taskId,
              taskStepId: ctx.taskStepId,
              eventType: PLAN_MERGE_PRIOR_EVENT,
              payload: { ...unlanded },
            });
            priorRef = unlanded;
          }
          const reopened = unlanded
            ? await reopenResolvedMerge({
                worktreePath,
                branch,
                unrelated: gap.unrelated,
                gitEnv: identity,
                prior: unlanded.sha,
                head: unlanded.head,
              })
            : null;
          const attempt =
            reopened ??
            (await mergeOriginInto(
              worktreePath,
              branch,
              gap.unrelated,
              identity,
              last?.role === 'user' && !!priorRef,
            ));
          open = !attempt.clean || (await mergeIsOpen(worktreePath));
          opened = open;
        }
      } catch (err) {
        if (createdAt && err instanceof ShallowHistoryError) {
          await removeUnusedPlanMergeWorktree(ctx.repoPath, createdAt).catch((cleanupError) => {
            logger.warn(
              { repositoryId, ...safeErrorDetails(cleanupError) },
              'Could not check unused plan merge worktree',
            );
          });
        }
        throw err;
      }
    } else {
      // A retry resumes these two commits even if the checkout or its tracking ref moved.
      const base = await gitRun(worktreePath, ['merge-base', 'HEAD', 'MERGE_HEAD']);
      if (base.code !== 0 && base.code !== 1) {
        throw new Error(`git merge-base HEAD MERGE_HEAD failed (exit ${base.code}).`);
      }
      unrelated = base.code === 1;
    }

    const unmerged = await conflictedPaths(worktreePath);
    if (open && unrelated && conflictCount(unmerged) === 0) {
      await requireCompleteHistory(worktreePath, branch);
    }
    const reviewPaths = open && priorRef ? await replacedResolutions(worktreePath, priorRef) : [];
    const found: PlanMergeDetect = {
      pushOrigin: await pushOriginSnapshot(ctx.repoPath, repo?.remoteUrl),
      ...(reviewPaths.length ? { reviewPaths } : {}),
      ...(revisionNotice ? { revisionNotice } : {}),
      repositoryId,
      branch,
      worktreePath,
      worktreeRelPath,
      attempts,
      conflicts: unmerged.paths,
      ...(unmerged.undecodable > 0 ? { undecodable: unmerged.undecodable } : {}),
      unrelated,
      transcript,
      pendingGuidance: last?.role === 'user' ? last.body : null,
      mergeOpen: open,
    };
    if (conflictTotal(found) === 0 && !reviewPaths.length) {
      // A clean revision and a merge resolved entirely by Haive can both leave MERGE_HEAD.
      // Close them before parking so the next Revise fetches and compares the current tips.
      // A retry without new guidance must leave a pre-existing merge on its original tips.
      if (open && (opened || last?.role === 'user')) {
        identity ??= await resolveGitEnv(ctx.db, { userId: ctx.userId, repositoryId });
        await commitMerge(worktreePath, `Merge origin/${branch}`, identity);
        found.mergeOpen = false;
      }
      if (last?.role === 'user') {
        const notice =
          'Your guidance was not applied. No files needed an agent to resolve or review them.';
        await recordMessage(ctx.db, ctx.taskId, ctx.taskStepId, 'assistant', notice, notice);
        found.revisionNotice = notice;
        found.pendingGuidance = null;
        transcript.push({ role: 'assistant', body: notice });
      }
      return found;
    }
    if (!open) return found;
    const {
      baseline: fixBaseline,
      reused,
      ownerTaskId,
    } = await planMergeFixBaseline(
      ctx.db,
      { repositoryId, taskId: ctx.taskId, taskStepId: ctx.taskStepId, worktreePath },
      opened,
      reviewPaths,
    );
    if (!needsAgentPass(found)) return found;
    const priorResolution = priorRef
      ? await readPriorResolution(worktreePath, priorRef, [...found.conflicts, ...reviewPaths])
      : null;
    return {
      ...found,
      ...(priorResolution ? { priorResolution } : {}),
      fixBaseline,
      ...(reused ? { fixBaselineReused: true } : {}),
      ...(ownerTaskId ? { fixBaselineOwner: ownerTaskId } : {}),
    };
  },

  llm: {
    requiredCapabilities: ['tool_use', 'file_write'],
    timeoutMs: 20 * 60 * 1000,
    worktreeRel: ({ detected }) => (detected as PlanMergeDetect).worktreeRelPath,
    // A repair has neither the revision's review list nor the user's merge guidance.
    repairGuard: ({ detected }) => [
      ...REPO_IS_DATA_ACTING_LINES,
      '',
      haiveOwnFilesLine(detected as PlanMergeDetect),
    ],
    // Nothing left to resolve or review, or the budget for this set is spent — either way
    // there is nothing to ask an agent, and form() offers the complementary form.
    skipIf: ({ detected }) => !needsAgentPass(detected as PlanMergeDetect),
    // Check the live index even when a Retry reuses a saved detection.
    prepare: async ({ detected }) => {
      const d = detected as PlanMergeDetect;
      const blocker = await mergeFixBlocker(d.worktreePath);
      if (blocker) {
        throw new Error(
          `${blocker} The conflict is in ${code(d.worktreeRelPath)}. Choose Cancel on the task page. ` +
            `From the repository terminal, merge ${code(`refs/remotes/origin/${d.branch}`)} into ${code(d.branch)} in the checkout, resolve the conflict and commit. Then choose Save or Pull.`,
        );
      }
    },
    // Each fixer starts from the tree the merge left, whatever an earlier one that failed, was
    // stopped or was re-dispatched left behind.
    prepareWorkspace: async ({ ctx, detected, repair }) => {
      const d = detected as PlanMergeDetect;
      await checkPlanScratchOwner(ctx.repoPath, ctx.taskId);
      // A collect pass can force-remove the scratch without another fixer. Only an
      // answer pass with a usable baseline can preserve a repair's stray edits.
      const refusal =
        'Retry with AI cannot safely preserve edits in this merge working copy, so use Retry to continue.';
      if (repair && (!d.fixBaseline || 'unavailable' in d.fixBaseline || !needsAgentPass(d)))
        throw new Error(refusal);
      if (!d.fixBaseline) return;
      // One git could not record has nothing to report before a first fixer, but one an earlier pass
      // recorded may already hold what its fixer changed.
      if ('unavailable' in d.fixBaseline && !d.fixBaselineReused) return;
      const leftovers = await moveAsideFixerLeftovers(
        ctx.db,
        d.worktreePath,
        {
          baseline: d.fixBaseline,
          taskId: ctx.taskId,
          taskStepId: ctx.taskStepId,
          ...(d.fixBaselineOwner ? { ownerTaskId: d.fixBaselineOwner } : {}),
        },
        `origin/${d.branch}`,
      );
      if (repair && leftovers?.unchecked) throw new Error(refusal);
    },
    buildPrompt: ({ detected }) => buildPrompt(detected as PlanMergeDetect),
    bypassStub: () => 'test bypass — no change',
  },

  form(_ctx, detected): FormSchema | null {
    if (!detected.repositoryId) return null;
    // Conflicts outstanding are resolved in THIS pass, so offering a form here would
    // park before the agent had done anything and show an empty resolution.
    // Exactly the complement of llm.skipIf, which is the invariant that keeps a turn
    // to two passes: a pass that will run the agent must not also park.
    if (needsAgentPass(detected)) return null;
    const outstanding = [
      conflictTotal(detected)
        ? `Still conflicted after ${detected.attempts} attempt(s): ${conflictList({ paths: detected.conflicts, undecodable: detected.undecodable ?? 0 })}.`
        : '',
      detected.reviewPaths?.length
        ? `Review is still needed for ${detected.reviewPaths.map(code).join(', ')}.`
        : '',
    ].filter(Boolean);
    const stuck = outstanding.length > 0;
    return {
      title: stuck ? 'The agent could not finish this merge' : 'Merge the remote into this plan',
      description: stuck
        ? outstanding.join(' ') +
          ' Give the agent new instructions to try again, or discard the merge. Your checkout has not moved.'
        : (detected.revisionNotice ? detected.revisionNotice + ' ' : '') +
          'The conflicts are resolved in a scratch worktree — your checkout has not moved. ' +
          'Confirm to bring the result in and push it, or describe a change for the agent.',
      fields: [
        ...(stuck ? [] : pushOriginNote(detected.pushOrigin ?? {}, PUSH_MISMATCH, true)),
        {
          type: 'select',
          id: 'decision',
          label: 'What next',
          required: true,
          default: stuck ? 'revise' : 'confirm',
          // Confirm must wait for both conflict resolution and review of replaced answers.
          options: stuck
            ? [
                {
                  value: 'revise',
                  label: 'Try again with these instructions',
                  description: 'Describe what the agent should do differently.',
                },
              ]
            : [
                {
                  value: 'confirm',
                  label: 'Confirm — merge it in and push',
                  description:
                    'If your branch advanced, Confirm adds a merge with the new checkout commits. It then pushes the result, including those commits.',
                },
                {
                  value: 'revise',
                  label: 'Change something first',
                  description:
                    'The agent applies your guidance if the new merge needs resolution or review.',
                },
              ],
        },
        {
          type: 'textarea',
          id: 'message',
          label: 'What to change',
          description: 'Only read when you chose to change something.',
          required: false,
        },
      ],
    };
  },

  reviseLoop: {
    // Self-target, exactly as the plan chat does: the conversation stays on ONE card
    // rather than accumulating a step per turn. Human-gated — an answer pass always
    // hands over to a collect pass, which parks — so it can only advance when a
    // person submits, and it ends when they confirm.
    evaluate: (out) => (out.continueRequested ? { targetStepId: '01-plan-merge' } : null),
  },

  async apply(ctx, args): Promise<PlanMergeApply> {
    const d = args.detected;
    const result: PlanMergeApply = {
      resolved: false,
      landed: false,
      pushed: false,
      conflicts: conflictTotal(d),
      summary: '',
      continueRequested: false,
      pass: needsAgentPass(d) ? 'answer' : 'collect',
    };
    if (!d.repositoryId) {
      result.summary = 'This task has no repository, so there is nothing to merge.';
      return result;
    }

    await checkPlanScratchOwner(ctx.repoPath, ctx.taskId);

    // --- Answer pass: the agent has just edited the conflicted files. ---
    if (needsAgentPass(d)) {
      const identity = await resolveGitEnv(ctx.db, {
        userId: ctx.userId,
        repositoryId: d.repositoryId,
      });
      const said = typeof args.llmOutput === 'string' ? args.llmOutput.trim() : '';
      const leftovers = await relocateFixerChanges(
        d.worktreePath,
        d.fixBaseline,
        {
          taskId: ctx.taskId,
          runId: args.llmInvocationId ?? randomUUID(),
          ...(d.fixBaselineOwner ? { ownerTaskId: d.fixBaselineOwner } : {}),
        },
        () => taskSecretMaskPolicy(ctx.db, ctx.taskId),
      );
      if (leftovers) {
        await recordFixerLeftovers(
          ctx.db,
          ctx.taskId,
          ctx.taskStepId,
          `origin/${d.branch}`,
          leftovers,
        );
      }
      if (leftovers?.indexHeld) throw new Error(fixerIndexHeldNote(leftovers.indexHeld));
      const refusal: { message?: string } = {};
      // By full name: `completeMergeHostSide` resolves it, and a same-named tag would win.
      const committed = await completeMergeHostSide(
        d.worktreePath,
        identity,
        `refs/remotes/origin/${d.branch}`,
        d.reviewPaths,
        refusal,
      );
      const left = await conflictedPaths(d.worktreePath);
      result.resolved = committed && conflictCount(left) === 0;
      const notice = d.reviewPaths?.length
        ? `Git replaced the previous resolution in ${d.reviewPaths.map(code).join(', ')} during the new merge. The agent was asked to review those files.`
        : undefined;
      result.summary = [
        notice,
        result.resolved
          ? said || `Resolved ${conflictTotal(d) + (d.reviewPaths?.length ?? 0)} file(s).`
          : `Still unresolved: ${conflictList(left) || 'the merge did not commit'}.`,
        refusal.message,
        leftovers ? fixerLeftoversWarning(ctx.taskId, leftovers) : '',
      ]
        .filter(Boolean)
        .join(' ');
      await recordMessage(ctx.db, ctx.taskId, ctx.taskStepId, 'assistant', result.summary, notice);
      // Re-enter either way — but `needsAgentPass` decides what the next pass IS.
      // Resolved, it becomes a collect pass and parks for confirmation; unresolved,
      // it runs the agent again until the budget is spent and then parks with the
      // failure. Without that budget this line span forever, one invocation a round.
      result.continueRequested = true;
      return result;
    }

    // --- Collect pass: the user is looking at the resolution. ---
    const values = (args.formValues ?? {}) as { decision?: unknown; message?: unknown };
    const decision = typeof values.decision === 'string' ? values.decision : 'confirm';
    const message = String(values.message ?? '').trim();

    if (decision === 'revise') {
      await recordMessage(
        ctx.db,
        ctx.taskId,
        ctx.taskStepId,
        'user',
        message || 'Please try that again.',
      );
      result.summary = 'Asked for another pass.';
      result.continueRequested = true;
      return result;
    }

    // A revise loop would detect again on the new branch. Stop for Retry
    // before committing the resolution or setting any checkout files aside.
    const requireDetectedBranch = async () => {
      const current = await currentBranch(ctx.repoPath);
      if (!d.branch)
        throw new Error('No branch was detected. Check out a branch and retry this step.');
      if (current !== d.branch)
        throw new Error(
          `The checkout branch changed from ${code(d.branch)} to ${current ? code(current) : 'detached HEAD'}. Switch back to ${code(d.branch)} and retry this step.`,
        );
    };
    await requireDetectedBranch();

    // Confirm on a still-conflicted merge would commit the markers. The form does not
    // offer it, but a stale tab or a direct submit reaches here regardless.
    const left = await conflictedPaths(d.worktreePath);
    if (conflictCount(left) > 0 || d.reviewPaths?.length) {
      await recordMessage(
        ctx.db,
        ctx.taskId,
        ctx.taskStepId,
        'assistant',
        `Cannot merge that in — still unresolved: ${conflictList(left) || 'review of the previous resolution'}.`,
      );
      result.summary = conflictCount(left)
        ? 'Refused: the merge still has unresolved conflicts.'
        : 'The previous resolution still needs review.';
      result.continueRequested = true;
      return result;
    }
    const identity = await resolveGitEnv(ctx.db, {
      userId: ctx.userId,
      repositoryId: d.repositoryId,
    });
    const answer = await commitMerge(d.worktreePath, `Merge origin/${d.branch}`, identity);
    await seedPlanBaseFromCheckout(ctx.db, d.repositoryId, ctx.repoPath);
    const before = await headCommit(ctx.repoPath);
    const refuseReset = async (err: unknown) => {
      if (!(err instanceof PlanCheckoutMovedBackError)) throw err;
      result.summary = err.message;
      await recordMessage(ctx.db, ctx.taskId, ctx.taskStepId, 'assistant', result.summary);
      result.continueRequested = true;
      return result;
    };
    let sha: string | null;
    try {
      sha = await planConfirmationTip(ctx.repoPath, before, answer, identity);
    } catch (err) {
      return refuseReset(err);
    }
    if (sha === null) {
      result.summary =
        'The checkout advanced and the new commits conflict with the resolution. ' +
        'Describe what to keep and choose “Change something” to resolve again on the current checkout. The previous answer is available for reference.';
      await recordMessage(ctx.db, ctx.taskId, ctx.taskStepId, 'assistant', result.summary);
      result.continueRequested = true;
      return result;
    }

    const approved = await approvedOrigin(d.pushOrigin);
    if (!matchesOrigin(await getOriginIdentities(ctx.repoPath), approved))
      throw new Error(PUSH_MISMATCH);
    const repositoryId = d.repositoryId;
    // Another task working in the checkout itself (no worktree of its own) has it moved under it.
    const fence = (conn: Parameters<typeof checkoutHoldingTasks>[0]) =>
      checkoutHoldingTasks(conn, repositoryId, { excludeTaskId: ctx.taskId, rootOnly: true });
    const kept: KeptFiles = new Map();
    let refusal: string | null = null;
    let movedFrom: string | null = null;
    try {
      for (let attempt = 1; ; attempt++) {
        const aside = await setAsideHaiveProjections(ctx.db, repositoryId, ctx.repoPath, fence);
        if (aside.outcome === 'held') {
          refusal = otherTasksWorking(aside.holding);
          break;
        }
        if (aside.outcome === 'refused') {
          refusal = aside.reason;
          break;
        }
        if (aside.outcome === 'set-aside') {
          for (const [file, was] of aside.kept) if (!kept.has(file)) kept.set(file, was);
        }
        // A file found rewritten ends the transaction unmoved and goes back to the set-aside.
        const moved = await ctx.db.transaction(async (tx) => {
          await lockPlanMerge(tx, repositoryId);
          // Every task's start and every revival take this lock, so none lands between the fence and the move.
          await lockRepositoryTasksKey(tx, repositoryId);
          const found = await restoreProjectionsInTx(tx, repositoryId, ctx.repoPath);
          if (found.outcome !== 'clean') return { found, holding: 0, from: null };
          const holding = await fence(tx);
          if (holding > 0) return { found, holding, from: null };
          await requireDetectedBranch();
          const from = await landPlanMergeWithRecovery(ctx.repoPath, d.branch, sha, before);
          return { found, holding, from };
        });
        if (moved.from !== null) movedFrom = moved.from;
        if (moved.holding > 0) {
          refusal = otherTasksWorking(moved.holding);
          break;
        }
        if (moved.found.outcome === 'clean') break;
        if (moved.found.outcome === 'refused') {
          refusal = moved.found.reason;
          break;
        }
        if (attempt === MOVE_ATTEMPTS) {
          refusal = "Haive's project files kept changing under the move";
          break;
        }
      }
      if (refusal === null) {
        result.landed = true;
        if (movedFrom !== null) await handBackAfterMove(ctx.repoPath, movedFrom);

        // The merge brought in the other side's plan.json; fold it into the database and
        // rewrite both files from there, so what is pushed is the union rather than
        // whichever side the text merge happened to keep.
        await reconcilePlanFromCheckout(ctx.db, d.repositoryId, ctx.repoPath);
        await flushPlanMirrorForRepository(ctx.db, d.repositoryId);
        await commitPlanSnapshotFiles({
          repoPath: ctx.repoPath,
          message: 'docs: save project plan',
          identity,
        });
        await resyncWithKeptMetadata(ctx.db, repositoryId, ctx.repoPath, kept);
      }
    } catch (err) {
      return recoverAfterMoveFailure(ctx.db, repositoryId, ctx.repoPath, kept, before, err).catch(
        refuseReset,
      );
    }
    if (refusal !== null) {
      await putBackProjections(ctx.db, repositoryId, ctx.repoPath, kept);
      await recordMessage(
        ctx.db,
        ctx.taskId,
        ctx.taskStepId,
        'assistant',
        `Cannot merge that in — ${refusal}. Your checkout has not moved.`,
      );
      result.summary = `Refused: ${refusal}.`;
      result.continueRequested = true;
      return result;
    }

    const repo = await ctx.db.query.repositories.findFirst({
      where: eq(schema.repositories.id, d.repositoryId),
      columns: { credentialsSecretId: true, remoteUrl: true },
    });
    await runProjectStatePush(
      ctx.db,
      { repositoryId, sourcePath: ctx.repoPath, taskId: ctx.taskId },
      () =>
        ctx.db.transaction((tx) =>
          commitProjectStatePush(tx, {
            repositoryId,
            sourcePath: ctx.repoPath,
            targetPath: ctx.repoPath,
            identity,
            taskId: ctx.taskId,
          }),
        ),
    );
    const upstream = await gitRun(ctx.repoPath, ['rev-parse', '--abbrev-ref', '@{upstream}']);
    const head = await gitRun(ctx.repoPath, [
      'rev-parse',
      '--verify',
      `refs/heads/${d.branch}^{commit}`,
    ]);
    const pushedHead = head.code === 0 ? head.stdout.trim() : null;
    if (!pushedHead) {
      throw new Error('could not read branch tip; the merge is saved locally, retry the push');
    }
    const { upstreamError } = await pushBranch({
      approvedOrigin: approved,
      sha: pushedHead,
      cwd: ctx.repoPath,
      branch: d.branch,
      setUpstream: upstream.code !== 0 && !gitGaveNoAnswer(upstream),
      remoteUrl: repo?.remoteUrl,
      ...(repo?.credentialsSecretId ? { credentialId: repo.credentialsSecretId } : {}),
      db: ctx.db,
      userId: ctx.userId,
    });
    result.pushed = true;
    await advancePlanBaseFromCommit(ctx.db, d.repositoryId, ctx.repoPath, pushedHead, d.branch);
    if (upstreamError) {
      await appendStepWarning(
        ctx.db,
        ctx.taskStepId,
        `${code(d.branch)} was pushed. ${upstreamError}`,
      );
    }

    // Only now is the scratch worktree disposable. Removed on the success path only —
    // an abandoned conversation keeps it, which is what makes it resumable.
    await removePlanMergeWorktree(ctx.repoPath);
    await writePlanMirror(ctx.db, d.repositoryId, ctx.repoPath).catch((err: unknown) => {
      ctx.logger.warn({ err }, 'plan mirror write failed (non-fatal)');
    });

    result.summary =
      sha === answer
        ? `Merged origin/${d.branch} and pushed.`
        : `Merged the resolution of origin/${d.branch} with the new checkout commits in an additional merge and pushed the result.`;
    await recordMessage(ctx.db, ctx.taskId, ctx.taskStepId, 'assistant', result.summary);
    return result;
  },
});

/** Discard a cancelled conversation's scratch worktree unless another conversation in this folder
 *  owns it or is live. A newer failure or a failure on another import protects an unmarked legacy worktree too.
 *  Never throws: a cancel must finish. */
export async function discardPlanMerge(db: Database, taskId: string): Promise<void> {
  const note = (conn: Database | DbTx, eventType: string, payload: Record<string, unknown>) =>
    conn.insert(schema.taskEvents).values({ taskId, taskStepId: null, eventType, payload });
  try {
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { type: true, repositoryId: true, createdAt: true },
    });
    if (task?.type !== 'plan_merge' || !task.repositoryId) return;
    const repo = await db.query.repositories.findFirst({
      where: eq(schema.repositories.id, task.repositoryId),
      columns: { storagePath: true, localPath: true },
    });
    const repoPath = repo?.storagePath ?? repo?.localPath;
    if (!repoPath) return;
    const repositoryId = task.repositoryId;
    const skipIfHeld = async (tx: DbTx): Promise<boolean> => {
      const ids = await lockPlanScratch(tx, repositoryId, repoPath);
      // A shared folder can belong to another user. Keep their task id
      // out of this conversation's activity.
      const skipped = (otherTaskId: string) =>
        note(
          tx,
          'plan_merge.discard_skipped',
          ids.length > 1 ? { sharedFolder: true } : { otherTaskId },
        );
      const owner = await planScratchOwner(repoPath);
      if (owner && owner !== taskId) {
        await skipped(owner);
        return true;
      }
      const [other] = await tx.query.tasks.findMany({
        where: and(
          inArray(schema.tasks.repositoryId, ids),
          eq(schema.tasks.type, 'plan_merge'),
          ne(schema.tasks.id, taskId),
          or(
            inArray(schema.tasks.status, [...PLAN_MERGE_LIVE_STATUSES]),
            owner
              ? undefined
              : and(
                  eq(schema.tasks.status, 'failed'),
                  or(
                    ne(schema.tasks.repositoryId, repositoryId),
                    gt(schema.tasks.createdAt, task.createdAt),
                  ),
                ),
          ),
        ),
        columns: { id: true },
        limit: 1,
      });
      if (!other) return false;
      await skipped(other.id);
      return true;
    };
    const worktreePath = planMergeWorktreePath(repoPath);
    const reports: (() => Promise<void>)[] = [];
    // Commit and mark the report before teardown: once the worktree is gone, a retry cannot
    // rediscover its open merge and report what was moved aside.
    const relocation = await db.transaction(async (tx) => {
      if (await skipIfHeld(tx)) return { skipped: true };
      let phase: 'relocating' | 'reported' = 'relocating';
      try {
        await moveAsideRecordedLeftovers(
          tx,
          repositoryId,
          worktreePath,
          `origin/${await currentBranch(repoPath)}`,
          (mark) => {
            phase = 'reported';
            reports.push(mark);
          },
        );
      } catch (err) {
        // An index refusal after the report was written still commits it.
        if (phase === 'relocating') throw err;
        return { err };
      }
      return null;
    });
    for (const markReported of reports) await markReported();
    if (relocation) {
      if ('err' in relocation) throw relocation.err;
      return;
    }
    await db.transaction(async (tx) => {
      // Another conversation may have taken the worktree after the report committed.
      if (await skipIfHeld(tx)) return;
      const aborted = await abortGitMerge(worktreePath).catch((err: unknown) => ({
        ok: false as const,
        detail: safeErrorMessage(err),
      }));
      await removePlanMergeWorktree(repoPath);
      // A forced removal takes an open merge with it, so the worktree being gone is what counts.
      const listed = await gitRun(repoPath, ['worktree', 'list', '--porcelain', '-z']);
      if (listed.code !== 0) {
        throw new ToolOutputError(
          `the scratch worktree could not be confirmed gone: ${listed.stderr || listed.stdout}`,
        );
      }
      if (listed.stdout.split('\0').includes(`worktree ${worktreePath}`)) {
        throw new Error(
          `the scratch worktree is still there${aborted.ok ? '' : `; the merge abort also failed: ${aborted.detail}`}`,
        );
      }
    });
  } catch (err) {
    logger.warn({ ...safeErrorDetails(err), taskId }, 'discarding the cancelled plan merge failed');
    await note(db, 'plan_merge.discard_failed', {
      error: safeErrorMessage(err),
    }).catch(() => undefined);
  }
}
