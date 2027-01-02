import { recordInvocationPurpose } from './delivery-writers.js';
import { ToolOutputError, withToolOutput } from '../tool-output-error.js';
import { enqueueReservedInvocation } from './enqueue-reserved-invocation.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  detachedBaseRequirement,
  detachedCommit,
  detachedPushWarning,
  featureCoverage,
  featureLanded,
  openResolverMerge,
  recordedIncomingSha,
  resolverMergeRef,
  type ResolverMergeOpen,
  UNVERIFIED_MERGE,
  unverifiedMerge,
} from './merge-landing.js';
import { recordLandedMerge } from './landed-merge.js';
import { withProjectionMove } from '../project-state/projection-move.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { safeErrorDetails, safeErrorMessage, scrubErrorPaths } from '@haive/shared/logger';
import { scrubWorkerErrorPaths } from '../repo/stored-error.js';
import { WorktreeRestoreOwed } from '../repo/worktree-restore.js';
import {
  lockRepositoryTasksKey,
  schema,
  isUniqueViolation,
  type Database,
  type MergeResolveState,
} from '@haive/database';
import {
  MERGE_CLARIFICATION_ANSWERED_EVENT,
  MERGE_CLARIFICATION_ASKED_EVENT,
  logger,
  type FormSchema,
} from '@haive/shared';
import { resolveTaskDispatch } from '../orchestrator/dispatcher.js';
import { houseRulesOptOut } from '../orchestrator/house-rules.js';
import { resolveGitEnv } from '../secrets/user-git-identity.js';
import {
  originGitRun,
  buildCredentialHelper,
  taskRemoteUrl,
  gitRun,
  pushBranch,
  scrubSecret,
} from '../repo/git-push.js';
import { gitOperationInProgress, mergeStateHeld } from '../repo/git-operation.js';
import { recordedBranch } from '../repo/checkout-head.js';
import { readUncommittedChanges } from '../repo/worktree-changes.js';
import {
  assertWorktreePathAvailable,
  isWorktreeRegistered,
  pruneWorktreesBeforeAdd,
  UnusableWorktreeError,
} from '../repo/git-workspace.js';
import { checkoutHoldingTasks } from '../repo/refresh.js';
import {
  abortFailureNote,
  abortMerge,
  abortOtherMerge,
  captureFixBaseline,
  completeMergeHostSide,
  mergeFixBlocker,
  fixerIndexHeldNote,
  fixerLeftoversWarning,
  incomingMarkerNote,
  landedFeatureMerge,
  mergeCommitted,
  mergeOpenFor,
  NestedRepositoryRefusal,
  openClaimSync,
  recordFixerLeftovers,
  relocateFixerChanges,
  revParse,
  squashMergeCommit,
  isCommitAncestor,
  unmergedPaths,
  type MergeAbort,
  type SecretMaskSource,
} from './git-merge.js';
import { resolveHaiveProjectionConflicts } from '../plan/projection-merge.js';
import { seedPlanBaseFromCheckout } from '../plan/mirror.js';
import {
  runProjectStatePush,
  commitProjectStatePush,
  projectionPushIdentity,
} from '../project-state/push.js';
import {
  MOVE_ATTEMPTS,
  putBackAfterFailure,
  putBackProjections,
  recoverAfterMoveFailure,
  restoreProjectionsInTx,
  setAsideHaiveProjections,
  type KeptFiles,
  type RestoreSection,
} from '../project-state/set-aside.js';
import {
  claimMergeDir,
  inMergeDirUnlessClaimed,
  releaseMergeDir,
  withMergeDirSection,
  type DbHandle,
} from './merge-dir-claim.js';
import {
  noteAbortedByNext,
  peekOpenMerge,
  relocateLeftOpenFixers,
  takeLeftOpenKept,
  type OpenMerge,
} from './left-open-merge.js';
import {
  adoptKept,
  keptMetadataOf,
  settleProjections,
  type KeptMetadata,
} from './merge-projections.js';
import { buildSquashCommitMessage } from './squash-message.js';
import {
  appendStepWarning,
  assertOwnsStep,
  insertOwnedRun,
  updateOwnedStep,
} from './step-ownership.js';
import {
  runFinishedCleanly,
  runIsLive,
  runNeverAnswered,
  runnerAdmissionFailure,
} from './run-wait.js';
import { hasWorkspaceEntry } from './workspace-probe.js';
import {
  isFatalProviderFailure,
  isOutputTruncationMessage,
} from '../queues/cli-exec/failure-class.js';
import { taskSecretMaskPolicy } from '../queues/cli-exec/secret-mask.js';
import { parseJsonLooseValidated } from './steps/_fenced-json.js';
import { noteSavedCliSkip } from './saved-cli-skip.js';
import { resolvePreferredCli, TRUNCATION_RETRY_NOTICE } from './step-runner.js';
import { augmentPromptWithTerseness } from './terseness-context.js';
import { overrideOr } from './dispatch-timeout.js';
import { workspaceAnchor, worktreeDirName, worktreeDirPaths } from '../repo/worktree-paths.js';
import { lstatNoFollow, readdirNoFollow, readTextNoFollow, relUnder } from '@haive/shared/fs-safe';
import { ensureSandboxWritableTree } from '../repo/worktree-permissions.js';
import { SANDBOX_WORKDIR } from '../sandbox/sandbox-runner.js';
import type { MergeResolveSpec, StepContext, StepDefinition } from './step-definition.js';
import type { AdvanceStepParams, AdvanceStepResult, TaskStepRow } from './step-runner.js';
import { code, codeLine, literal } from './markdown-literal.js';

// The 12-worktree-cleanup analogue of dag-executor's runLevelMerge: merge the
// feature branch into its base with an LLM conflict-resolution loop. The runner
// special-cases this between the form and apply phases (like resolveDagPhase). On
// every ADVANCE_STEP re-entry the phase re-derives its state from the persisted
// merge_resolve_state row reconciled with on-disk git, so a crash + redelivery
// resumes correctly. apply reads the terminal state to remove the worktree.

const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive',
  GIT_AUTHOR_EMAIL: 'worker@haive.local',
  GIT_COMMITTER_NAME: 'Haive',
  GIT_COMMITTER_EMAIL: 'worker@haive.local',
};

/** Max automatic (unguided) LLM resolution attempts before halting for a manual
 *  retry. Mirrors MAX_AUTO_CONFLICT_RETRIES in dag-executor.ts. */
const MAX_MERGE_CONFLICT_RETRIES = 4;
const MERGE_FIX_TIMEOUT_MS = 30 * 60 * 1000;

export type MergeResolved =
  { resolved: true; current: TaskStepRow } | { resolved: false; result: AdvanceStepResult };

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

const continuationWriteFence = new AsyncLocalStorage<(tx: Tx) => Promise<void>>();

/** Direct resolver state/form writes need the same continuation ownership as Git
 * sections. A section's transaction is reused through a savepoint, never a pool write. */
function ownedMergeWrite<T>(db: DbHandle, write: (handle: DbHandle) => Promise<T>): Promise<T> {
  const guard = continuationWriteFence.getStore();
  if (!guard) return write(db);
  return db.transaction(async (tx) => {
    await guard(tx);
    return write(tx);
  });
}

async function consumeMergeRun(db: Database, id: string): Promise<void> {
  const consume = (handle: DbHandle) =>
    handle
      .update(schema.cliInvocations)
      .set({ consumedAt: new Date() })
      .where(eq(schema.cliInvocations.id, id));
  const guard = continuationWriteFence.getStore();
  if (!guard) {
    await consume(db);
    return;
  }
  // Runs precede ordered step locks, as they do during Retry.
  await db.transaction(async (tx) => {
    await consume(tx);
    await guard(tx);
  });
}

// Structured signal the fix agent emits: either it resolved everything, or it is
// unsure and wants the user to decide. Parsed leniently (fenced JSON + jsonrepair).
const mergeFixResultSchema = z.object({
  status: z.enum(['resolved', 'uncertain']),
  question: z.string().optional(),
});

// Durable clarification channel (mirrors _biz-req-feedback.ts): the question + the
// user's answer live in task_events so they survive form_values / state overwrites.
// The event types are shared with the api /clarify route (single source of truth).
const MERGE_GUIDANCE_ASKED = MERGE_CLARIFICATION_ASKED_EVENT;
const MERGE_GUIDANCE_ANSWERED = MERGE_CLARIFICATION_ANSWERED_EVENT;

/** Record that the merge phase asked the user a question (phase -> awaiting-guidance). */
export async function recordMergeQuestion(
  db: Database,
  taskId: string,
  taskStepId: string,
  uncertainty: string,
): Promise<void> {
  await db
    .insert(schema.taskEvents)
    .values({ taskId, taskStepId, eventType: MERGE_GUIDANCE_ASKED, payload: { uncertainty } });
}

/** Record the user's answer (called by the /clarify API route). */
export async function recordMergeGuidance(
  db: Database,
  taskId: string,
  taskStepId: string,
  answer: string,
): Promise<void> {
  await db
    .insert(schema.taskEvents)
    .values({ taskId, taskStepId, eventType: MERGE_GUIDANCE_ANSWERED, payload: { answer } });
}

/** The most recent clarification answer that has NOT since been re-asked, or ''
 *  (mirrors loadOutstandingBizReqFeedback). */
export async function loadOutstandingMergeGuidance(db: Database, taskId: string): Promise<string> {
  const rows = await db
    .select()
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        inArray(schema.taskEvents.eventType, [MERGE_GUIDANCE_ASKED, MERGE_GUIDANCE_ANSWERED]),
      ),
    )
    .orderBy(desc(schema.taskEvents.createdAt))
    .limit(1);
  const latest = rows[0];
  if (!latest || latest.eventType !== MERGE_GUIDANCE_ANSWERED) return '';
  return ((latest.payload as { answer?: string } | null)?.answer ?? '').trim();
}

/** What the fix agent is asked to end with. Appended here and not to the shared fix prompt: the DAG
 *  merger reads no result and has no one to ask. */
const FIX_RESULT_CONTRACT = [
  '',
  'When you stop, end your reply with ONE fenced json block saying how it went:',
  '```json',
  '{"status": "resolved"}',
  '```',
  'If a conflict needs a decision the code cannot settle (which side is meant to win), do not',
  'guess: leave that file as it is and end with',
  '```json',
  '{"status": "uncertain", "question": "<one concrete question for the developer>"}',
  '```',
].join('\n');

/** Parse the fix agent's structured output: the last block that fits, so JSON it quoted from a
 *  conflicted file before its answer cannot hide the answer. Null when none does. */
function parseFixResult(inv: {
  rawOutput?: string | null;
}): { status: 'resolved' | 'uncertain'; question?: string } | null {
  const raw = inv.rawOutput ?? '';
  if (!raw) return null;
  return parseJsonLooseValidated(raw, (candidate) => {
    const parsed = mergeFixResultSchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  });
}

/** Persist the clarification form and park the step in waiting_form. The clarification
 *  schema (tagged submitAction:'clarify') replaces the persisted form schema for
 *  rendering; the answer arrives via the /clarify route (task_events), so form_values
 *  is never touched. */
async function setStepStatusForm(
  db: Database,
  stepRowId: string,
  formSchema: FormSchema,
  statusMessage: string,
): Promise<TaskStepRow> {
  return ownedMergeWrite(db, (handle) =>
    updateOwnedStep(handle, stepRowId, {
      status: 'waiting_form',
      formSchema,
      statusMessage,
      // Stamp with the park, as the step runner does, before an answer can see it.
      // A claim's wait stamp is also its durable identity. A clarification is
      // inside that wait; only ordinary merge forms allocate a fresh marker.
      waitingStartedAt: sql`case when ${schema.taskSteps.claimWaitId} IS NOT NULL
        then ${schema.taskSteps.waitingStartedAt} else ${new Date().toISOString()}::timestamp end`,
    }),
  );
}

async function parkForGuidance(
  db: Database,
  current: TaskStepRow,
  spec: MergeResolveSpec,
  state: MergeResolveState,
): Promise<MergeResolved> {
  const formSchema = spec.buildClarificationForm({
    baseBranch: state.baseBranch,
    featureBranch: state.featureBranch,
    incomingSha: state.incomingSha,
    conflictFiles: await conflictFiles(state.mergeDir),
    uncertainty: state.pendingQuestion?.uncertainty ?? '',
  });
  const row = await setStepStatusForm(
    db,
    current.id,
    formSchema,
    `Waiting for your guidance on the ${state.featureBranch} → ${state.baseBranch} merge…`,
  );
  return { resolved: false, result: { status: 'waiting_form', row, formSchema } };
}

async function setStepStatus(
  db: DbHandle,
  stepRowId: string,
  patch: {
    status?: 'waiting_cli' | 'failed' | 'running';
    statusMessage?: string | null;
    errorMessage?: string | null;
    endedAt?: Date;
  },
): Promise<TaskStepRow> {
  return ownedMergeWrite(db, (handle) => updateOwnedStep(handle, stepRowId, patch));
}

export async function saveMergeState(
  db: DbHandle,
  stepRowId: string,
  state: MergeResolveState,
): Promise<void> {
  await ownedMergeWrite(db, (handle) =>
    updateOwnedStep(handle, stepRowId, { mergeResolveState: state }),
  );
}

function saveLandedState(
  tx: DbHandle,
  current: TaskStepRow,
  ctx: StepContext,
  params: AdvanceStepParams,
  state: MergeResolveState,
) {
  // A legacy detached squash has no branch for an undo event to name.
  if (state.baseBranch === 'HEAD') return saveMergeState(tx, current.id, state);
  return recordLandedMerge(tx, {
    taskId: params.taskId,
    stepId: current.id,
    stepKey: params.stepDef.metadata.id,
    repoPath: ctx.repoPath,
    state,
  });
}

/** A host-side write to the merge dir, fenced on this step's claim and the pass's epoch. */
function inMergeDir<T>(
  db: Database,
  current: TaskStepRow,
  params: AdvanceStepParams,
  mergeDir: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return withMergeDirSection(
    db,
    { mergeDir, stepId: current.id, taskId: params.taskId, epoch: params.epoch },
    async (tx) => {
      await params.claimContinuationFence?.(tx);
      return fn(tx);
    },
  );
}

/** Read ahead of a section: a pool read inside one can wait on a connection the sections hold. */
async function maskSourceOnce(db: Database, taskId: string): Promise<SecretMaskSource> {
  const read = await taskSecretMaskPolicy(db, taskId).then(
    (policy) => ({ policy }),
    (error: unknown) => ({ error }),
  );
  return async () => {
    if ('error' in read) throw read.error;
    return read.policy;
  };
}

/** Host + sandbox paths for a transient worktree checked out on the base branch.
 *  Suffixes `--base` so it never collides with a feature worktree. */
function baseWorktreePaths(
  ctx: StepContext,
  base: string,
): { worktreePath: string; sandboxWorktreePath: string } {
  return worktreeDirPaths(ctx.repoPath, ctx.sandboxWorkdir, `${worktreeDirName(base)}--base`);
}

class BaseWorktreeSetupFailed extends Error {
  constructor(
    readonly state: MergeResolveState,
    error: unknown,
  ) {
    super(`Could not prepare the base worktree. ${safeErrorMessage(error)}`);
    withToolOutput(this);
  }
}

// A path can be reused between the failure and Retry. Only a worktree we added
// has a recorded gitfile, and replacing that checkout changes its identity.
async function baseWorktreeId(repo: string, dir: string): Promise<string | undefined> {
  const entry = await lstatNoFollow(repo, relUnder(repo, path.join(dir, '.git')), {
    strict: true,
    bigint: true,
  });
  if (!entry?.stats.isFile()) return undefined;
  const { dev, ino, ctimeNs } = entry.stats;
  return `${dev}:${ino}:${ctimeNs}`;
}

// Only a checkout that holds nothing but its `.git` file is recovered. Comparing copied
// files against HEAD goes through attributes (info/attributes, core.attributesFile:
// clean filters, ident, eol) and case folding, each able to read local work as clean, so
// a stop after git began copying files leaves the checkout to a person.
async function holdsOnlyGitfile(repoPath: string, dir: string): Promise<boolean> {
  const entries = await readdirNoFollow(repoPath, relUnder(repoPath, dir), { maxEntries: 2 });
  return entries?.length === 1 && entries[0]!.name === '.git' && entries[0]!.isFile();
}

// The shared name alone proves no ownership. Only this step row's first setup under the
// merge-dir claim, before it recorded a fixer run, can retry an interrupted add.
async function interruptedBase(
  ctx: StepContext,
  state: MergeResolveState,
  reason: NonNullable<UnusableWorktreeError['interrupted']>,
): Promise<boolean> {
  const { repoPath } = ctx;
  const { mergeDir: dir, baseBranch } = state;
  if (
    state.mode !== 'cross-branch' ||
    state.phase !== 'pending' ||
    state.baseWorktreeId ||
    state.baseShaBefore ||
    state.preMergeBaseSha ||
    state.merged ||
    state.fixInvocationId ||
    state.fixBaseline ||
    state.conflictRetries !== 0 ||
    dir !== baseWorktreePaths(ctx, baseBranch).worktreePath
  )
    return false;
  const id = await baseWorktreeId(repoPath, dir);
  if (!id) return false;
  const located = await gitRun(dir, ['rev-parse', '--absolute-git-dir']);
  if (located.code !== 0 || !located.stdout.trim()) return false;
  const admin = relUnder(repoPath, located.stdout.trim());
  if (path.dirname(admin) !== '.git/worktrees') return false;
  const gitfile = path.join(dir, '.git');
  const backlink = await readTextNoFollow(repoPath, `${admin}/gitdir`, {
    strict: true,
    maxBytes: 4096,
  });
  if (!backlink || path.resolve(repoPath, admin, backlink.trimEnd()) !== gitfile) return false;
  const branch = await gitRun(dir, ['symbolic-ref', '-q', 'HEAD']);
  if (
    branch.code !== 0 ||
    branch.stdout.trim() !== `refs/heads/${baseBranch}` ||
    (await gitOperationInProgress(dir, repoPath))
  )
    return false;

  const opts = { strict: true, bigint: true } as const;
  const index = await lstatNoFollow(repoPath, `${admin}/index`, opts);
  if (index) {
    // An initializing lock written after checkout could be a person's lock.
    // Git writes its own before it installs the gitfile.
    if (reason !== 'initializing' || index.kind !== 'file') return false;
    const lock = await lstatNoFollow(repoPath, `${admin}/locked`, opts);
    const file = await lstatNoFollow(repoPath, relUnder(repoPath, gitfile), opts);
    if (
      !lock ||
      !file ||
      lock.stats.ctimeNs > file.stats.ctimeNs ||
      (await readUncommittedChanges(dir))?.count !== 0
    )
      return false;
  } else {
    // Git records HEAD once at registration and again after checkout. A
    // missing index on a previously populated tree is not an abandoned add.
    const log = await gitRun(dir, ['reflog', 'show', '-2', '--format=%H', 'HEAD']);
    if (log.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(log.stdout.trim())) return false;
  }
  if (!(await holdsOnlyGitfile(repoPath, dir)) || (await baseWorktreeId(repoPath, dir)) !== id)
    return false;
  // A second --force would override a new lock too. Recheck it after the file scan.
  const lock = await readTextNoFollow(repoPath, `${admin}/locked`, { strict: true, maxBytes: 64 });
  return reason === 'initializing' ? lock?.trimEnd() === 'initializing' : lock === null;
}

/** Add (or reuse) a worktree checked out on the base branch. Safe only when base is
 *  NOT checked out elsewhere — guaranteed here because this runs only when the parent
 *  checkout is on a DIFFERENT branch. Mirrors createIssueWorktree in dag-executor. */
async function ensureBaseWorktree(ctx: StepContext, state: MergeResolveState): Promise<void> {
  const { mergeDir: worktreePath, baseBranch: base } = state;
  try {
    await pruneWorktreesBeforeAdd(ctx.repoPath);
    let created: boolean;
    try {
      created = !(await isWorktreeRegistered(ctx.repoPath, worktreePath));
    } catch (error) {
      if (
        !(error instanceof UnusableWorktreeError) ||
        !error.interrupted ||
        !(await interruptedBase(ctx, state, error.interrupted).catch((checkErr: unknown) => {
          ctx.logger.warn(
            { ...safeErrorDetails(checkErr), worktreePath },
            'interrupted base checkout not recovered: its state could not be checked',
          );
          return false;
        }))
      )
        throw error;
      // Only a second --force removes Git's initialization lock.
      const removed = await gitRun(ctx.repoPath, [
        'worktree',
        'remove',
        '--force',
        '--force',
        worktreePath,
      ]);
      if (removed.code !== 0) throw error;
      ctx.logger.info(
        { worktreePath, reason: error.interrupted },
        'removed an interrupted base checkout no fixer used, to recreate it',
      );
      created = true;
    }
    if (created) {
      await assertWorktreePathAvailable(ctx.repoPath, worktreePath);
      // Git would detach the worktree if we passed the full ref here.
      const res = await gitRun(ctx.repoPath, ['worktree', 'add', worktreePath, base]);
      if (res.code !== 0) {
        throw withToolOutput(
          new Error(`git worktree add (base) failed: ${res.stderr || res.stdout}`),
        );
      }
    }
    await ensureSandboxWritableTree(ctx.repoPath, relUnder(ctx.repoPath, worktreePath));
    // Permission repair can change the gitfile's ctime under a root worker.
    if (created) state.baseWorktreeId = await baseWorktreeId(ctx.repoPath, worktreePath);
  } catch (error) {
    // The claim predates even the first Git read. Halt outside this section so
    // the owner can release it if the directory is still absent.
    throw new BaseWorktreeSetupFailed(state, error);
  }
}

async function warnKeptBase(
  db: DbHandle,
  ctx: StepContext,
  current: TaskStepRow,
  state: MergeResolveState,
  reason: string,
  advice = 'Check it for local changes or an open Git operation before removing it.',
): Promise<TaskStepRow> {
  const relative = relUnder(ctx.repoPath, state.mergeDir);
  if (!(await lstatNoFollow(ctx.repoPath, relative, { strict: true }))) return current;
  return appendStepWarning(
    db,
    current.id,
    `The base worktree ${code(relative)} was kept because ${reason}. ${advice}`,
  );
}

const UNVERIFIED_BASE_WORKTREE = 'Haive could not verify that it created this checkout';

/** Only remove a clean checkout we created. A failed check keeps it and warns on the step. */
async function removeBaseWorktree(
  tx: Tx,
  ctx: StepContext,
  current: TaskStepRow,
  state: MergeResolveState,
): Promise<TaskStepRow> {
  const { repoPath } = ctx;
  const { mergeDir, baseWorktreeId: created } = state;
  if (state.mode !== 'cross-branch') return current;
  if (
    !created ||
    mergeDir !== baseWorktreePaths(ctx, state.baseBranch).worktreePath ||
    (await baseWorktreeId(repoPath, mergeDir)) !== created
  )
    return warnKeptBase(tx, ctx, current, state, UNVERIFIED_BASE_WORKTREE);

  let reason = 'Haive could not confirm a clean checkout of the base branch';
  let clean = false;
  try {
    clean =
      (await onBaseBranch(ctx, state, 'skip')) &&
      !(await gitOperationInProgress(mergeDir, repoPath)) &&
      (await readUncommittedChanges(mergeDir))?.count === 0;
  } catch (err) {
    ctx.logger.warn(
      { ...safeErrorDetails(err), stepId: current.id },
      'could not check the base worktree before removal',
    );
  }
  if (clean) {
    if ((await baseWorktreeId(repoPath, mergeDir)) !== created)
      return warnKeptBase(tx, ctx, current, state, UNVERIFIED_BASE_WORKTREE);
    const res = await gitRun(repoPath, ['worktree', 'remove', mergeDir]);
    if (res.code === 0) return current;
    const first = safeErrorMessage(res.stderr).split(/[\r\n]/, 1)[0] ?? '';
    const detail = scrubErrorPaths(scrubSecret(first, null)).trim().slice(0, 500);
    reason = `Git refused to remove it (exit ${res.code})${detail ? ` — ${literal(detail)}` : ''}`;
    ctx.logger.warn(
      { stepId: current.id, code: res.code },
      'git refused to remove the base worktree',
    );
  }
  return warnKeptBase(tx, ctx, current, state, reason);
}

/** The tip the feature merge starts from, with the base at `head`: the tip recorded ahead of an earlier
 *  pass's merge while `head` is that merge landed and holds the whole feature (a stop before its state
 *  was saved, so the merge below is a no-op), else `head`. A git error in the proof throws, leaving the
 *  record for the next retry. */
async function mergeStartTip(state: MergeResolveState, head: string): Promise<string> {
  const recorded = state.preMergeBaseSha;
  return recorded &&
    head !== recorded &&
    (await landedFeatureMerge(state.mergeDir, recorded, state.featureBranch)) &&
    (await isCommitAncestor(state.mergeDir, `refs/heads/${state.featureBranch}^{commit}`, head))
    ? recorded
    : head;
}

/** `state` without the tip recorded ahead of its feature merge, when a halt merged nothing and the base is
 *  still at that tip: no merge of this step is left for it to describe, so one a person makes on it before
 *  the retry must not read as this step's. Null when there is nothing to drop; the record is read only
 *  while `baseShaBefore` is unset, so a state that has one has none to drop. */
async function withoutUnmergedTip(state: MergeResolveState): Promise<MergeResolveState | null> {
  if (!state.preMergeBaseSha || state.baseShaBefore) return null;
  // Setup can halt with no base checkout, or with a directory where Git
  // would discover the parent's HEAD. An unreadable branch proves nothing.
  const tip =
    state.mode === 'cross-branch'
      ? await revParse(
          workspaceAnchor(state.mergeDir).anchor,
          `refs/heads/${state.baseBranch}^{commit}`,
        ).catch(() => null)
      : await revParse(state.mergeDir, 'HEAD');
  return tip === state.preMergeBaseSha ? { ...state, preMergeBaseSha: undefined } : null;
}

async function taskRepositoryId(db: Database, taskId: string): Promise<string | null> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true },
  });
  return task?.repositoryId ?? null;
}

async function sweepPrePushRefs(cwd: string, stepId: string): Promise<void> {
  let refs: string[];
  try {
    const listed = await gitRun(cwd, [
      'for-each-ref',
      '--format=%(refname)',
      `refs/haive/pre-push/${stepId}/`,
    ]);
    if (listed.code !== 0) {
      logger.warn({ stepId, code: listed.code }, 'could not list pre-push refs for cleanup');
      return;
    }
    refs = listed.stdout.trim().split('\n').filter(Boolean);
  } catch (err) {
    logger.warn({ ...safeErrorDetails(err), stepId }, 'could not list pre-push refs for cleanup');
    return;
  }
  for (const ref of refs) {
    try {
      const deleted = await gitRun(cwd, ['update-ref', '-d', ref]);
      if (deleted.code !== 0)
        logger.warn({ stepId, ref, code: deleted.code }, 'could not delete pre-push ref');
    } catch (err) {
      logger.warn({ ...safeErrorDetails(err), stepId, ref }, 'could not delete pre-push ref');
    }
  }
}

function asideHalt(
  why:
    | { outcome: 'refused'; reason: string }
    | { outcome: 'held'; holding: number }
    | { outcome: 'retry' },
): string {
  if (why.outcome === 'held') {
    const n = why.holding;
    return `${n} other task${n === 1 ? ' is' : 's are'} working in this checkout; nothing was merged. Retry this step once ${n === 1 ? 'it finishes' : 'they finish'}.`;
  }
  return why.outcome === 'refused'
    ? `${why.reason}. Nothing was merged; commit or discard that change, then retry.`
    : "Haive's project files kept changing under the merge; nothing was merged. Retry this step.";
}

async function settleGivenUp(
  db: Database,
  current: TaskStepRow,
  params: AdvanceStepParams,
  given: MergeResolveState,
): Promise<void> {
  const repositoryId =
    given.mode === 'same-branch' ? await taskRepositoryId(db, params.taskId) : null;
  if (!repositoryId) return;
  await settleProjections(db, repositoryId, given, (cleared, handle) =>
    saveMergeState(handle, current.id, cleared),
  );
}

async function skipOffBasePush(
  tx: Tx,
  current: TaskStepRow,
  ctx: StepContext,
  state: MergeResolveState,
): Promise<TaskStepRow> {
  const { baseBranch, mergeDir } = state;
  ctx.logger.warn(
    { stepId: current.id },
    'project state commit and push skipped off the base branch',
  );
  const done: MergeResolveState = {
    ...state,
    phase: 'done',
    merged: true,
    mergedAt: state.mergedAt ?? new Date().toISOString(),
    pushed: false,
    pushSkippedOffBase: true,
  };
  if (state.mode === 'cross-branch')
    current = await warnKeptBase(
      tx,
      ctx,
      current,
      state,
      baseBranch === 'HEAD'
        ? 'the merge landed on a detached checkout'
        : 'it is no longer on the base branch',
    );
  const warned = await appendStepWarning(
    tx,
    current.id,
    baseBranch === 'HEAD'
      ? `The merge landed on a detached checkout. Project state was not committed and the merge was not synced with origin. ${detachedPushWarning(await detachedCommit(state, current.id))}`
      : `The checkout is not on ${code(baseBranch)}. Project state was not committed and ${code(baseBranch)} was not synced with origin or pushed. Check out ${code(baseBranch)}, pull ${code(baseBranch)} and push it by hand.`,
  );
  await saveMergeState(tx, current.id, done);
  await releaseMergeDir(tx, { mergeDir, stepId: current.id });
  return { ...warned, mergeResolveState: done };
}

/** Terminal success: tear down a transient base worktree, release the merge dir and mark the state
 *  done, in one section. */
async function reachDone(
  db: Database,
  current: TaskStepRow,
  ctx: StepContext,
  params: AdvanceStepParams,
  state: MergeResolveState,
): Promise<MergeResolved> {
  // Fetching can take long enough for the root checkout to switch. Check before
  // re-syncing files and again under the claim just before the project state commit.
  if (
    state.mode === 'same-branch' &&
    state.pushAfterMerge &&
    !state.pushed &&
    !(await onBaseBranch(ctx, state, 'skip'))
  ) {
    const skipped = await inMergeDir(db, current, params, state.mergeDir, (tx) =>
      skipOffBasePush(tx, current, ctx, state),
    );
    return { resolved: true, current: skipped };
  }
  // The push may fail, so the record and plan the merge brought in are re-synced first.
  const repositoryId =
    state.mode === 'same-branch' ? await taskRepositoryId(db, params.taskId) : null;
  // Completion releases an onboarding/upgrade's deferred sync. A false result keeps the map
  // in both the merge state and the outbox; task-end recovery or the sweep settles it later.
  if (repositoryId)
    await settleProjections(db, repositoryId, state, async (cleared, handle) => {
      await saveMergeState(handle, current.id, cleared);
      state = cleared;
    });
  // Pushes the commit a section read, so a pass that lost the dir cannot send another task's work.
  // Idempotent on re-entry: a completed push reports "up-to-date".
  if (state.pushAfterMerge && !state.pushed) {
    const pushRepositoryId = await taskRepositoryId(db, params.taskId);
    const pushIdentity = await projectionPushIdentity(db, ctx.userId, pushRepositoryId);
    const pushing: MergeResolveState = {
      ...state,
      phase: 'pushing',
      pushSkippedOffBase: undefined,
      merged: true,
      mergedAt: state.mergedAt ?? new Date().toISOString(),
    };
    const sha = await runProjectStatePush(
      db,
      {
        repositoryId: pushRepositoryId,
        sourcePath: ctx.repoPath,
        taskId: ctx.taskId,
        // Same-branch merges flush into the checkout they push from, so it is checked again
        // right before that write; the section below checks once more before it commits.
        ...(state.mode === 'same-branch'
          ? { beforeFlush: () => onBaseBranch(ctx, pushing, 'skip') }
          : {}),
      },
      () =>
        inMergeDir(db, current, params, state.mergeDir, async (tx) => {
          // A pushing retry can outlive its transient base worktree. Recreate it from the
          // already-landed base ref before carrying newly dirty state into that branch.
          if (
            state.mode === 'cross-branch' &&
            !(await hasWorkspaceEntry(ctx.repoPath, relUnder(ctx.repoPath, state.mergeDir)))
          )
            await ensureBaseWorktree(ctx, pushing);
          if (!(await onBaseBranch(ctx, pushing, 'skip')))
            return skipOffBasePush(tx, current, ctx, pushing);
          await saveMergeState(tx, current.id, pushing);
          await commitProjectStatePush(tx, {
            repositoryId: pushRepositoryId,
            sourcePath: ctx.repoPath,
            targetPath: state.mergeDir,
            identity: pushIdentity,
            taskId: ctx.taskId,
          });
          const tip = await gitRun(ctx.repoPath, [
            'rev-parse',
            '--verify',
            `refs/heads/${state.baseBranch}^{commit}`,
          ]);
          return tip.code === 0 ? tip.stdout.trim() : undefined;
        }),
    );
    if (typeof sha === 'object') return { resolved: true, current: sha };
    if (!sha) {
      return haltFailed(
        db,
        current,
        params,
        pushing,
        `could not read ${state.baseBranch}'s tip; the local ${state.baseBranch} keeps its commits, retry`,
        'base tip unreadable',
      );
    }
    const fv = (current.formValues ?? {}) as { credentialId?: string; setUpstream?: boolean };
    let upstreamError: string | undefined;
    try {
      ({ upstreamError } = await pushBranch({
        cwd: ctx.repoPath,
        branch: state.baseBranch,
        sha,
        setUpstream: fv.setUpstream !== false,
        credentialId: fv.credentialId || undefined,
        remoteUrl: fv.credentialId ? await taskRemoteUrl(ctx) : null,
        db,
        userId: ctx.userId,
      }));
    } catch (err) {
      const row = await halt(
        db,
        current,
        params,
        pushing,
        // The base may only have been ahead of origin, with nothing merged.
        `Pushing '${state.baseBranch}' to origin failed: ${safeErrorMessage(
          err,
        )} The local '${state.baseBranch}' keeps its commits — retry the push.`,
      );
      return {
        resolved: false,
        result: { status: 'failed', row, error: row.errorMessage ?? 'push failed' },
      };
    }
    // A warning or cleanup failure after a successful push must not send it again.
    state = { ...pushing, pushed: true };
    await saveMergeState(db, current.id, state);
    if (upstreamError) {
      ctx.logger.warn({ stepId: current.id }, 'base branch pushed, but its upstream was not set');
      current = await appendStepWarning(
        db,
        current.id,
        `${code(state.baseBranch)} was pushed. ${upstreamError}`,
      );
    }
  }
  const done: MergeResolveState = {
    ...state,
    phase: 'done',
    merged: true,
    mergedAt: state.mergedAt ?? new Date().toISOString(),
  };
  const finished = state;
  const row = await inMergeDir(db, current, params, finished.mergeDir, async (tx) => {
    await sweepPrePushRefs(ctx.repoPath, current.id);
    const updated = await removeBaseWorktree(tx, ctx, current, finished);
    await releaseMergeDir(tx, { mergeDir: finished.mergeDir, stepId: current.id });
    await saveMergeState(tx, current.id, done);
    return updated;
  });
  return { resolved: true, current: { ...row, mergeResolveState: done } };
}

function checkoutName(ctx: StepContext, mergeDir: string): string {
  const relative = relUnder(ctx.repoPath, mergeDir);
  return relative ? `The checkout at ${relative}` : 'The repository checkout';
}

class BaseCheckoutError extends Error {
  constructor(
    readonly beforeOpen: MergeResolveState | null,
    message: string,
  ) {
    super(message);
  }
}

/** A push Retry may skip a switched checkout. An unfinished merge must keep its claim for Retry. */
async function onBaseBranch(
  ctx: StepContext,
  state: MergeResolveState,
  check: 'before-open' | 'after-merge' | 'skip' = 'before-open',
): Promise<boolean> {
  const { mergeDir, baseBranch } = state;
  // A just-committed merge can still have the same phase as an open conflict.
  const beforeOpen = check === 'before-open' ? state : null;
  const head = await gitRun(mergeDir, ['symbolic-ref', '-q', 'HEAD']);
  const ref = head.stdout.trim();
  if (head.code !== 1 && (head.code !== 0 || !ref)) {
    const reason = (head.stderr || head.stdout).trim().slice(0, 500) || `exit ${head.code}`;
    throw withToolOutput(
      new BaseCheckoutError(
        beforeOpen,
        `${checkoutName(ctx, mergeDir)} could not be verified because git symbolic-ref -q HEAD failed (${reason}). Retry this step.`,
      ),
    );
  }
  if (head.code === 0 && ref === `refs/heads/${baseBranch}`) return true;
  if (check === 'skip') return false;
  const where = head.code === 0 ? `on ${ref.replace(/^refs\/heads\//, '')}` : 'detached';
  throw new BaseCheckoutError(
    beforeOpen,
    `${checkoutName(ctx, mergeDir)} is ${where}. Check out ${baseBranch} and Retry.`,
  );
}

/** Cap on pre-push base-sync rounds before giving up (origin is a moving target). */
const MAX_BASE_SYNC_ROUNDS = 3;

/** A merge round committed. If it was the FEATURE merge and a base push is pending,
 *  integrate origin into the base first (prePushSync) so the push fast-forwards;
 *  otherwise (base-sync round, or no push) push + finish via reachDone. */
async function finishMerge(
  db: Database,
  stepDef: StepDefinition,
  current: TaskStepRow,
  ctx: StepContext,
  params: AdvanceStepParams,
  state: MergeResolveState,
): Promise<MergeResolved> {
  // Recovery can resume on another branch even before the squash has finished.
  const sync =
    state.baseBranch !== 'HEAD' &&
    state.pushAfterMerge &&
    !state.pushed &&
    (state.mergeStage ?? 'feature') === 'feature';
  if (sync) {
    // A squashing Retry can outlive the worktree that received the merge.
    if (state.mode === 'cross-branch')
      await inMergeDir(db, current, params, state.mergeDir, () => ensureBaseWorktree(ctx, state));
    await onBaseBranch(ctx, state, 'after-merge');
  }
  const squash = await squashFeatureMerge(db, current, ctx, params, state);
  let squashed = squash.state;
  if ((squashed.mergeStage ?? 'feature') === 'feature' && squashed.phase !== 'squashing') {
    squashed = { ...squashed, phase: 'squashing', merged: false, mergedAt: undefined };
    await inMergeDir(db, current, params, squashed.mergeDir, (tx) =>
      saveLandedState(tx, current, ctx, params, squashed),
    );
  }
  current = squash.current;
  if (sync) return prePushSync(db, stepDef, current, ctx, params, squashed);
  return reachDone(db, current, ctx, params, squashed);
}

/** Collapse the landed feature merge into ONE commit on the base branch when the form
 *  asked for it (the squash checkbox, ticked by default). Called from finishMerge, which
 *  every merge round funnels through — the clean merge AND both conflict-resolution
 *  paths — which is why completeMergeHostSide needs no squash awareness of its own.
 *
 *  Scoped to the FEATURE round: prePushSync re-enters this resolver with mergeStage
 *  'base-sync' to merge origin/<base> into base, and collapsing THAT would rewrite
 *  upstream commits into a local one and get the push rejected.
 *
 *  Persists phase 'squashing' BEFORE touching git, the way reachDone persists 'pushing'.
 *  Without it a crash between the reset and the commit would re-enter at 'pending',
 *  where the re-run `git merge` fails on the dirty tree and is misread as a conflict. */
async function squashFeatureMerge(
  db: Database,
  current: TaskStepRow,
  ctx: StepContext,
  params: AdvanceStepParams,
  state: MergeResolveState,
): Promise<{ state: MergeResolveState; current: TaskStepRow }> {
  if (!state.squashAfterMerge) return { state, current };
  if ((state.mergeStage ?? 'feature') !== 'feature') return { state, current };
  if (state.squashCommitSha) return { state, current }; // already collapsed
  // A row written before baseShaBefore existed has no reset target. Leaving the merge
  // commit in place is the safe outcome: the work is integrated either way.
  if (!state.baseShaBefore) return { state, current };

  let squashing: MergeResolveState = {
    ...state,
    phase: 'squashing',
    merged: false,
    mergedAt: undefined,
  };
  const userEnv = await resolveGitEnv(db, { userId: ctx.userId, taskId: ctx.taskId });
  const commitEnv = Object.keys(userEnv).length > 0 ? userEnv : FALLBACK_GIT_IDENTITY;
  const message = await buildSquashCommitMessage(db, ctx.taskId, state.featureBranch);
  const baseShaBefore = state.baseShaBefore;
  // Committed ahead of the reset, so a crash between the reset and the commit re-enters here.
  await inMergeDir(db, current, params, squashing.mergeDir, async (tx) => {
    if (!squashing.squashMergeSha) {
      const landed = await landedFeatureMerge(
        squashing.mergeDir,
        baseShaBefore,
        squashing.featureBranch,
      );
      if (landed) squashing = { ...squashing, squashMergeSha: landed };
    }
    await saveMergeState(tx, current.id, squashing);
  });
  let updated = current;
  const next = await inMergeDir(db, current, params, squashing.mergeDir, async (tx) => {
    let skipped: string | undefined;
    const squashCommitSha = await squashMergeCommit(
      squashing.mergeDir,
      baseShaBefore,
      message,
      commitEnv,
      squashing.featureBranch,
      (reason) => {
        skipped = reason;
      },
      squashing.squashMergeSha,
    );
    if (skipped) {
      updated = await appendStepWarning(tx, current.id, skipped);
      await updateOwnedStep(tx, current.id, { statusMessage: skipped });
    }
    const squashed: MergeResolveState = {
      ...squashing,
      squashCommitSha,
      ...(skipped ? { squashAfterMerge: false, squashSkipReason: skipped } : {}),
    };
    await saveLandedState(tx, current, ctx, params, squashed);
    return squashed;
  });
  const squashCommitSha = next.squashCommitSha;
  ctx.logger.info(
    {
      featureBranch: state.featureBranch,
      baseBranch: state.baseBranch,
      baseShaBefore: state.baseShaBefore,
      squashCommitSha,
    },
    squashCommitSha
      ? 'feature merge squashed into a single commit on the base branch'
      : (next.squashSkipReason ?? 'squash requested but the merge left nothing to collapse'),
  );
  return { state: next, current: updated };
}

// The remote can echo arbitrary text, even after the bound password is scrubbed.
type SyncFailure = {
  reason: 'credential' | 'fetch' | 'record';
  name?: string;
  code?: string | number;
};

/** Best-effort authenticated `git fetch origin <base>` (same credential the push uses).
 *  Network failures and refused origins warn-and-continue. */
async function fetchForSync(
  db: Database,
  ctx: StepContext,
  cwd: string,
  base: string,
  credentialId: string | undefined,
  fetchRef: string,
): Promise<SyncFailure | null> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  const argv: string[] = [];
  if (credentialId) {
    try {
      const helper = await buildCredentialHelper(
        db,
        credentialId,
        ctx.userId,
        await taskRemoteUrl(ctx),
      );
      Object.assign(env, helper.env);
      argv.push(...helper.argv);
    } catch (err) {
      return { reason: 'credential', ...safeErrorDetails(err) };
    }
  }
  argv.push(
    'fetch',
    '--no-write-fetch-head',
    '--refmap=',
    '--no-tags',
    '--end-of-options',
    'origin',
    `refs/heads/${base}:${fetchRef}`,
  );
  try {
    const res = await originGitRun(cwd, argv, { db, userId: ctx.userId }, env);
    return res.code === 0 ? null : { reason: 'fetch', code: res.code };
  } catch (err) {
    return { reason: 'fetch', ...safeErrorDetails(err) };
  }
}

async function countAhead(cwd: string, range: string): Promise<number> {
  const res = await gitRun(cwd, ['rev-list', '--count', range]);
  const n = Number(res.stdout.trim());
  if (res.code !== 0 || res.stdout.trim() === '' || !Number.isSafeInteger(n) || n < 0) {
    throw new ToolOutputError(
      `git rev-list --count ${range} failed in ${cwd}: ${(res.stderr || res.stdout).trim()}`,
    );
  }
  return n;
}

/** Pre-push: bring the base up to date with origin before pushing, so the push is a
 *  fast-forward. When origin advanced, merge origin/<base> into base through the SAME
 *  pending/resolving machinery (a 'base-sync' round) so a conflict gets the existing
 *  fix-agent loop; the mergeStage guard stops that round from re-syncing → the recursion
 *  is bounded (feature -> base-sync -> push). */
async function prePushSync(
  db: Database,
  stepDef: StepDefinition,
  current: TaskStepRow,
  ctx: StepContext,
  params: AdvanceStepParams,
  state: MergeResolveState,
): Promise<MergeResolved> {
  const base = state.baseBranch;
  const fv = (current.formValues ?? {}) as { credentialId?: string };
  const fetchRef = `refs/haive/pre-push/${current.id}/${randomUUID()}`;
  type Decision = SyncFailure | { behind: number; next: MergeResolveState | null };
  let decision: Decision;
  try {
    const failure = await fetchForSync(
      db,
      ctx,
      state.mergeDir,
      base,
      fv.credentialId || undefined,
      fetchRef,
    );
    decision = await inMergeDir<Decision>(db, current, params, state.mergeDir, async (tx) => {
      if (failure) return failure;
      let tip: string | null;
      try {
        tip = await revParse(state.mergeDir, fetchRef);
      } catch (err) {
        return { reason: 'record', ...safeErrorDetails(err) };
      }
      if (!tip) return { reason: 'record' };
      const promoted = await gitRun(state.mergeDir, [
        'update-ref',
        `refs/remotes/origin/${base}`,
        tip,
      ]);
      if (promoted.code !== 0) return { reason: 'record', code: promoted.code };
      const behind = await countAhead(
        state.mergeDir,
        `refs/heads/${base}..refs/remotes/origin/${base}`,
      );
      if (behind === 0 || (state.baseSyncRounds ?? 0) >= MAX_BASE_SYNC_ROUNDS) {
        return { behind, next: null };
      }
      const next: MergeResolveState = {
        ...state,
        merged: false,
        mergedAt: undefined,
        mergeStage: 'base-sync',
        featureBranch: `origin/${base}`,
        phase: 'pending',
        fixInvocationId: null,
        pendingQuestion: null,
        conflictRetries: 0,
        baseSyncRounds: (state.baseSyncRounds ?? 0) + 1,
      };
      await saveMergeState(tx, current.id, next);
      return { behind, next };
    });
  } finally {
    await gitRun(state.mergeDir, ['update-ref', '-d', fetchRef]);
  }
  if ('reason' in decision) {
    ctx.logger.warn(
      { stepId: current.id, ...decision },
      'pre-push base sync failed, pushing the local base as-is',
    );
    return reachDone(db, current, ctx, params, state);
  }
  const { behind, next } = decision;
  if (behind === 0) return reachDone(db, current, ctx, params, state);
  if (!next) {
    await settleGivenUp(db, current, params, state);
    const row = await halt(
      db,
      current,
      params,
      state,
      `origin/${base} keeps advancing (${behind} commits behind after ${state.baseSyncRounds ?? 0} sync attempts). Pull ${base} and push it manually — the local ${base} keeps its commits.`,
    );
    return {
      resolved: false,
      result: { status: 'failed', row, error: row.errorMessage ?? 'origin moving' },
    };
  }
  return resolveMergePhase(db, stepDef, { ...current, mergeResolveState: next }, ctx, params);
}

/** Haive's own files (the plan and the project state) merge by their own rules before any agent or
 *  person sees the conflict; a merge left with nothing else unmerged is committed here. */
async function settleOwnFiles(
  dir: string,
  feature: string,
  env: Record<string, string>,
): Promise<{ merged: boolean; warnings: string[] }> {
  const { resolved, warnings } = await resolveHaiveProjectionConflicts(dir);
  if (resolved.length === 0) return { merged: false, warnings };
  const left = await unmergedPaths(dir, true);
  return {
    merged: left.length === 0 && (await completeMergeHostSide(dir, env, feature)),
    warnings,
  };
}

async function noteOwnFileFallbacks(
  db: Database,
  current: TaskStepRow,
  ctx: StepContext,
  dir: string,
  warnings: string[],
): Promise<TaskStepRow> {
  if (warnings.length === 0) return current;
  // A fallback's reason can carry git output: log the count, the step warning keeps the text.
  ctx.logger.warn(
    { dir, count: warnings.length },
    "merge fell back on a side of Haive's own files",
  );
  return appendStepWarning(
    db,
    current.id,
    `Haive's own files in the merge fell back on a side: ${warnings.map(codeLine).join('; ')}.`,
  );
}

/** Unmerged paths in a mid-merge worktree (for the fix prompt). */
async function conflictFiles(mergeDir: string): Promise<string[]> {
  return unmergedPaths(mergeDir, true);
}

/** Outcome of dispatching the conflict-resolution agent. `already_live` means a
 *  concurrent advance already holds the one-live-per-step slot; PARK on it. */
type FixAgentDispatch =
  { kind: 'ok'; invId: string } | { kind: 'no_provider' } | { kind: 'already_live' };

/** Dispatch one conflict-resolution agent into the merge worktree's sandbox. Mirrors
 *  dispatchMergeFixAgent in dag-executor.ts, `onInserted` included. */
export async function dispatchFixAgent(
  db: Database,
  stepDef: StepDefinition,
  current: TaskStepRow,
  params: AdvanceStepParams,
  spec: MergeResolveSpec,
  state: MergeResolveState,
  guidance: string,
  onInserted: (invocationId: string) => Promise<void>,
  afterTruncation = false,
): Promise<FixAgentDispatch> {
  // Keep this exact value paired between prompt planning and queue payload: an
  // empty override is the repo root (real `.git` directory), while a transient
  // --base worktree receives the read-only gitfile mask.
  const worktreeRel = path.relative(SANDBOX_WORKDIR, state.sandboxMergeDir);
  const augmented = await augmentPromptWithTerseness(
    spec.buildFixPrompt({
      baseBranch: state.baseBranch,
      featureBranch: state.featureBranch,
      incomingSha: state.incomingSha,
      conflictFiles: await conflictFiles(state.mergeDir),
      guidance,
    }) + FIX_RESULT_CONTRACT,
  );
  const prompt = afterTruncation ? `${augmented}\n\n${TRUNCATION_RETRY_NOTICE}` : augmented;
  const {
    cliProviderId: preferred,
    effortLevel: preferredEffort,
    savedPreference,
  } = await resolvePreferredCli(
    db,
    params.userId,
    stepDef.metadata.id,
    params.cliProviderId ?? null,
    params.providers!,
    'default',
    params.taskId,
    params.ignoreSavedStepClis ?? false,
  );
  const plan = await resolveTaskDispatch(db, params.taskId, {
    providers: params.providers!,
    preferredProviderId: preferred,
    savedPreference,
    worktreeRel,
    input: { kind: 'prompt', prompt, capabilities: spec.requiredCapabilities },
    houseRules: houseRulesOptOut(
      'a merge fixer reconciles existing histories, it writes no new code',
    ),
    invokeOpts: { cwd: state.sandboxMergeDir, effortLevel: preferredEffort ?? undefined },
  });
  if (plan.mode === 'skip' || !plan.invocation || plan.invocation.kind !== 'cli') {
    return { kind: 'no_provider' };
  }
  // A per-step SINGLETON: the one-live-per-step index rejects a second concurrent
  // dispatch. Surface that distinctly rather than throwing or reporting no_provider.
  let invId: string;
  try {
    ({ id: invId } = await insertOwnedRun(
      db,
      current.id,
      {
        taskId: params.taskId,
        taskStepId: current.id,
        cliProviderId: plan.providerId,
        effort: plan.effort ?? null,
        assignedAgentIds: plan.invocation?.spec.assignedAgentIds ?? [],
        mode: 'cli',
        prompt: plan.effectivePrompt ?? prompt,
        truncationRetry: afterTruncation,
      },
      params.claimContinuationFence,
    ));
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: 'already_live' };
    throw err;
  }
  await recordInvocationPurpose(
    db,
    params.taskId,
    {
      invocationId: invId,
      taskStepId: current.id,
      stepId: stepDef.metadata.id,
      generation: current.rerunGeneration ?? 0,
      round: current.round,
      issueId: null,
      // Only integration mode edits the task branch. Other modes land on the base,
      // before its fork (00a) or after delivery (cleanup).
      role: state.mode === 'integration' ? 'merge_fixer' : 'base_sync_fixer',
      providerId: plan.providerId,
      cliName: plan.providerName,
    },
    logger,
  );
  await onInserted(invId);
  await enqueueReservedInvocation(db, params.deps!, {
    invocationId: invId,
    taskId: params.taskId,
    taskStepId: current.id,
    userId: params.userId,
    // Isolate the conflict fix-agent to the merge working tree: '' (repo root, same-branch)
    // or the transient --base worktree (cross-branch), recovered from the stored container
    // merge dir relative to the workdir root.
    worktreeRel,
    cliProviderId: plan.providerId,
    kind: 'cli',
    spec: plan.invocation.spec,
    timeoutMs: overrideOr(current, spec.timeoutMs ?? MERGE_FIX_TIMEOUT_MS),
  });
  await noteSavedCliSkip(db, current.id, plan);
  return { kind: 'ok', invId };
}

/** A halt's `beforeRecord` that drops the tip recorded ahead of the merge (see `withoutUnmergedTip`), in the
 *  halt's own transaction: its status write fences out every write of this pass that follows it. */
const forgetTipBeforeHalt =
  (current: TaskStepRow, from: MergeResolveState) =>
  async (tx: DbHandle): Promise<void> => {
    const cleared = await withoutUnmergedTip(from);
    if (cleared) await saveMergeState(tx, current.id, cleared);
  };

type BeforeHalt = (tx: Tx, canRetireBase: boolean) => Promise<void>;

async function halt(
  db: Database,
  current: TaskStepRow,
  params: AdvanceStepParams,
  state: MergeResolveState | null,
  message: string | BaseWorktreeSetupFailed | BaseCheckoutError,
  beforeRecord?: BeforeHalt,
): Promise<TaskStepRow> {
  const record = async (conn: Tx, note?: string) => {
    const errorMessage = scrubWorkerErrorPaths(message) + (note ? ` ${note}` : '');
    await params.claimMergeHalt?.(conn, errorMessage);
    return setStepStatus(conn, current.id, {
      status: 'failed',
      errorMessage,
      endedAt: new Date(),
    });
  };
  if (!state) {
    return db.transaction(async (tx) => {
      await params.claimContinuationFence?.(tx);
      await beforeRecord?.(tx, false);
      return record(tx);
    });
  }
  return inMergeDir(db, current, params, state.mergeDir, async (tx) => {
    // A stop can leave a landed feature marked pending. Only a proven non-landing
    // permits the usual open-merge check to release a switched checkout.
    if (
      message instanceof BaseCheckoutError &&
      (await featureLanded(state.mergeDir, state, params.stepDef.metadata.id, current.id)) !== false
    )
      return record(tx);
    // A refusal can precede creation of the base worktree. Only proven absence
    // rules out an open merge when Git cannot run there.
    const { anchor } = workspaceAnchor(state.mergeDir);
    const entry = await lstatNoFollow(anchor, relUnder(anchor, state.mergeDir), {
      strict: true,
    }).catch(() => undefined);
    // A partial checkout can report the parent's merge state. Even with no
    // directory, Git may have committed the merge before the worker stopped.
    if (
      message instanceof BaseWorktreeSetupFailed &&
      (entry !== null ||
        (await featureLanded(anchor, state, params.stepDef.metadata.id, current.id)) !== false)
    ) {
      await beforeRecord?.(tx, false);
      return record(tx);
    }
    if (entry !== null && !(message instanceof BaseCheckoutError))
      await sweepPrePushRefs(state.mergeDir, current.id);
    let open =
      entry === null
        ? { code: 1, stdout: '' }
        : await gitRun(state.mergeDir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    if (open.code === 0 && !(await mergeStateHeld(state.mergeDir)))
      open = { ...open, code: 1, stdout: '' };
    const baseline = state.fixBaseline;
    const feature =
      open.code === 0
        ? await revParse(
            state.mergeDir,
            `${resolverMergeRef(state, params.stepDef?.metadata.id)}^{commit}`,
          ).catch(() => null)
        : null;
    const mergeHead = open.stdout.trim();
    // A force-push and fetch can remove the open merge's commit from the ref's ancestry.
    const incomingSha = recordedIncomingSha(state, params.stepDef?.metadata.id);
    let own =
      open.code === 0 &&
      (state.mode === 'integration'
        ? mergeHead === feature
        : mergeHead === incomingSha ||
          (baseline && 'mergeHead' in baseline && mergeHead === baseline.mergeHead) ||
          mergeHead === feature);
    if (state.mode !== 'integration' && !own && open.code === 0 && feature !== null) {
      try {
        own = await isCommitAncestor(state.mergeDir, mergeHead, feature);
      } catch {
        own = true;
      }
    }
    const landedUnpushed =
      !state.pushed &&
      state.mode !== 'integration' &&
      (state.phase === 'squashing' ||
        state.phase === 'pushing' ||
        state.mergeStage === 'base-sync');
    // A refused merge may have created the only checkout holding the base.
    // Retire it under the claim only after proving that no merge remains open.
    await beforeRecord?.(tx, !landedUnpushed && open.code === 1 && entry != null);
    if (!landedUnpushed && (open.code === 1 || (open.code === 0 && feature !== null && !own))) {
      await releaseMergeDir(tx, { mergeDir: state.mergeDir, stepId: current.id });
    }
    // A failed abort can also leave a different merge open in this directory.
    return record(
      tx,
      open.code === 0 && incomingSha && mergeHead === incomingSha
        ? incomingMarkerNote(state.featureBranch, incomingSha)
        : undefined,
    );
  });
}

export async function haltFailed(
  db: Database,
  current: TaskStepRow,
  params: AdvanceStepParams,
  state: MergeResolveState | null,
  message: string | BaseWorktreeSetupFailed | BaseCheckoutError,
  fallback: string,
  beforeRecord?: BeforeHalt,
): Promise<MergeResolved> {
  const row = await halt(db, current, params, state, message, beforeRecord);
  return {
    resolved: false,
    result: { status: 'failed', row, error: row.errorMessage ?? fallback },
  };
}

/** A merge git refused opened nothing, so there is no conflict a fixer could resolve. */
function haltRefused(
  db: Database,
  ctx: StepContext,
  current: TaskStepRow,
  params: AdvanceStepParams,
  state: MergeResolveState,
  detail: string | null,
): Promise<MergeResolved> {
  const reason =
    detail === null
      ? UNVERIFIED_MERGE
      : `git refused to merge ${state.featureBranch} into ${state.baseBranch}: ${detail.replace(/\.$/, '')}. Nothing was merged; clear what git names, then retry.`;
  return haltFailed(
    db,
    current,
    params,
    state,
    reason,
    detail === null ? UNVERIFIED_MERGE : 'merge refused',
    async (tx, canRetireBase) => {
      if (!canRetireBase || state.mode !== 'cross-branch') return;
      // The cleanup runs in its own savepoint and only warns when it fails, so a failed read or
      // warning write never rolls back the refusal record or the claim release around it.
      await tx
        .transaction((cleanup) => removeBaseWorktree(cleanup, ctx, current, state))
        .catch((err: unknown) => {
          ctx.logger.warn(
            { ...safeErrorDetails(err), stepId: current.id },
            'could not retire the base worktree after a refused merge',
          );
        });
    },
  );
}

/** 12 only; skipped in a base-sync round and with the feature's merge open, whose tip must not move.
 *  `beforeHalt` runs in the halt's own transaction, ahead of the status write. */
async function putBackBeforeFeatureMerge(
  db: Database,
  spec: MergeResolveSpec,
  current: TaskStepRow,
  params: AdvanceStepParams,
  ctx: StepContext,
  state: MergeResolveState,
  worktreePath: string | null,
  beforeHalt?: (tx: DbHandle) => Promise<void>,
): Promise<{ current: TaskStepRow } | { halted: MergeResolved }> {
  if (!spec.putBackBeforeMerge || (state.mergeStage ?? 'feature') !== 'feature') return { current };
  let notes: string[];
  try {
    if (await mergeOpenFor(state.mergeDir, resolverMergeRef(state, '12-worktree-cleanup')))
      return { current };
    notes = await spec.putBackBeforeMerge({
      ctx,
      worktreePath,
      featureBranch: state.featureBranch,
      baseBranch: state.baseBranch,
    });
  } catch (err) {
    const restoreOwed = err instanceof WorktreeRestoreOwed;
    ctx.logger.error(
      { err, taskId: params.taskId, taskStepId: current.id },
      restoreOwed
        ? 'DDEV restore owed before merge'
        : 'failed to put back Haive files before merge',
    );
    const message = restoreOwed
      ? `Nothing was merged. ${safeErrorMessage(err)}`
      : `Nothing was merged: ${safeErrorMessage(err)}`;
    return {
      halted: await haltFailed(
        db,
        current,
        params,
        state,
        message,
        restoreOwed ? 'DDEV restore owed' : 'haive files not put back',
        beforeHalt,
      ),
    };
  }
  let updated = current;
  for (const note of notes) updated = await appendStepWarning(db, updated.id, note);
  return { current: updated };
}

/** Halt on a merge that could not be aborted, since a fixer dispatched into it would start from
 *  whatever the last one left. `why` is the halt the abort was part of, when there was one. */
async function haltUnaborted(
  db: Database,
  current: TaskStepRow,
  params: AdvanceStepParams,
  state: MergeResolveState,
  abort: Extract<MergeAbort, { ok: false }>,
  why?: string,
): Promise<MergeResolved> {
  const note = abortFailureNote(abort);
  return haltFailed(
    db,
    current,
    params,
    state,
    why ? `${why} ${note}` : note,
    'merge abort failed',
    async (tx) => {
      await tx.insert(schema.taskEvents).values({
        taskId: params.taskId,
        taskStepId: current.id,
        eventType: 'merge.abort_failed',
        payload: {
          featureBranch: state.featureBranch,
          baseBranch: state.baseBranch,
          blocking: abort.blocking.slice(0, 20),
          detail: abort.detail,
        },
      });
    },
  );
}

class ForeignIntegrationMerge extends Error {
  constructor(readonly state: MergeResolveState) {
    super('Another merge is open; the pinned integration merge was not changed.');
  }
}

/** Merge the feature branch into its base with an LLM conflict-resolution loop.
 *  Returns resolved:true once the merge commits (or the action is not a merge / the
 *  merge is cleanly skipped) so the runner falls through to apply; resolved:false
 *  parks the step (waiting_cli) or halts it (failed). */
export const resolveMergePhase: typeof resolveMergePhaseInMove = (...args) =>
  withProjectionMove(() => {
    const guard = args[4].claimContinuationFence;
    const resolve = async () => {
      try {
        const finished = await resolveMergePhaseInMove(...args);
        if (!finished.resolved || args[2].mergeResolveState?.phase === 'done') return finished;
        const after = finished.current.mergeResolveState;
        // A rerun may have added commits while a squash or base sync still owned the checkout.
        if (after?.phase === 'done' && after.recheckFeature) {
          const [db, stepDef, , ctx, params] = args;
          return await resolveMergePhaseInMove(db, stepDef, finished.current, ctx, params);
        }
        return finished;
      } catch (error) {
        if (error instanceof BaseCheckoutError)
          return haltFailed(
            args[0],
            args[2],
            args[4],
            error.beforeOpen,
            error,
            'base checkout unavailable',
          );
        // The failed section must release its lock before the halt takes it again.
        if (error instanceof BaseWorktreeSetupFailed)
          return haltFailed(
            args[0],
            args[2],
            args[4],
            error.state,
            error,
            'base worktree setup failed',
            forgetTipBeforeHalt(args[2], error.state),
          );
        if (!(error instanceof ForeignIntegrationMerge)) throw error;
        return haltRefused(args[0], args[3], args[2], args[4], error.state, error.message);
      }
    };
    return guard ? continuationWriteFence.run(guard, resolve) : resolve();
  });

async function resolveMergePhaseInMove(
  db: Database,
  stepDef: StepDefinition,
  current: TaskStepRow,
  ctx: StepContext,
  params: AdvanceStepParams,
): Promise<MergeResolved> {
  const spec = stepDef.mergeResolve!;
  const formValues = (current.formValues ?? {}) as Record<string, unknown>;
  const worktreePath =
    ((current.detectOutput ?? {}) as { worktreePath?: string | null }).worktreePath ?? null;
  if (!spec.selectedMerge(formValues)) {
    // keep / remove_only — no merge; apply handles the worktree.
    return { resolved: true, current };
  }

  const userEnv = await resolveGitEnv(db, { userId: ctx.userId, taskId: ctx.taskId });
  const commitEnv = Object.keys(userEnv).length > 0 ? userEnv : FALLBACK_GIT_IDENTITY;

  let state = current.mergeResolveState as MergeResolveState | null;
  if (state && state.mode !== 'integration') {
    state = {
      ...state,
      baseBranch: await recordedBranch(ctx.repoPath, state.baseBranch),
      featureBranch: await recordedBranch(ctx.repoPath, state.featureBranch),
    };
  }
  // Preserve a legacy pin before ingestion spends the baseline, including across a guidance park.
  if (state && !state.incomingSha) {
    const incomingSha = recordedIncomingSha(state, stepDef.metadata.id);
    if (incomingSha) state = { ...state, incomingSha };
  }
  const section = <T>(mergeDir: string, fn: (tx: Tx) => Promise<T>) =>
    state?.mode === 'integration' && state.phase === 'resolving'
      ? inMergeDir(db, current, params, mergeDir, async (tx) => {
          ctx.throwIfCancelled();
          // Check inside every directory section, before relocation, abort or commit.
          const head = await revParse(mergeDir, 'MERGE_HEAD');
          const pinned = params.claimIntegrationSync?.pinnedCommit ?? state!.featureBranch;
          if (head !== null && head !== (await revParse(mergeDir, `${pinned}^{commit}`)))
            throw new ForeignIntegrationMerge(state!);
          ctx.throwIfCancelled();
          return fn(tx);
        })
      : inMergeDir(db, current, params, mergeDir, fn);

  // Haive's pending projection files are set aside while a merge opens in the checkout,
  // since git refuses a merge over them.
  const kept: KeptFiles = new Map();
  const mergeDirOwner = (mergeDir: string) => ({
    mergeDir,
    stepId: current.id,
    taskId: params.taskId,
    epoch: params.epoch,
  });
  const putBackSection =
    (mergeDir: string): RestoreSection =>
    (fn) =>
      inMergeDirUnlessClaimed(db, mergeDirOwner(mergeDir), fn);
  /** Tasks working in the checkout itself (no worktree of their own) have their tree changed by a merge opened there. */
  const othersIn = (conn: Parameters<typeof checkoutHoldingTasks>[0], repositoryId: string) =>
    checkoutHoldingTasks(conn, repositoryId, { excludeTaskId: params.taskId, rootOnly: true });
  // Read before anything is set aside, so a failed read throws with nothing to put back.
  let movedFrom = '';
  /** Why the files cannot be set aside, or null once they are. */
  const setAside = async (repositoryId: string, dir: string) => {
    let aside;
    try {
      movedFrom = (await revParse(dir, 'HEAD')) ?? '';
      aside = await setAsideHaiveProjections(
        db,
        repositoryId,
        dir,
        (conn) => othersIn(conn, repositoryId),
        {
          restore: (fn) => withMergeDirSection(db, mergeDirOwner(dir), fn),
          putBack: putBackSection(dir),
        },
      );
    } catch (err) {
      if (kept.size > 0) {
        await putBackAfterFailure(db, repositoryId, dir, kept, err, putBackSection(dir));
      }
      throw err;
    }
    if (aside.outcome === 'set-aside') {
      for (const [file, was] of aside.kept) if (!kept.has(file)) kept.set(file, was);
    }
    return aside.outcome === 'refused' || aside.outcome === 'held' ? aside : null;
  };
  /** Under the projection locks, before a section opens a merge: the files still clean, then no one working in the checkout. */
  const beforeOpen = async (tx: Tx, repositoryId: string | null, dir: string) => {
    if (!repositoryId) return null;
    const again = await restoreProjectionsInTx(tx, repositoryId, dir);
    if (again.outcome !== 'clean') return again;
    const holding = await othersIn(tx, repositoryId);
    return holding > 0 ? { outcome: 'held' as const, holding } : null;
  };
  const putBack = async (repositoryId: string | null, dir: string): Promise<void> => {
    if (repositoryId) await putBackProjections(db, repositoryId, dir, kept, putBackSection(dir));
  };
  /** A throw from `fn` puts the set-aside files back, or re-syncs them once HEAD has moved. */
  const mergeSection = async <T>(
    repositoryId: string | null,
    dir: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> => {
    try {
      return await section(dir, fn);
    } catch (err) {
      if (repositoryId && kept.size > 0) {
        await recoverAfterMoveFailure(
          db,
          repositoryId,
          dir,
          kept,
          movedFrom,
          err,
          putBackSection(dir),
        );
      }
      throw err;
    }
  };
  const withKept = (from: MergeResolveState): MergeResolveState => {
    const metadata = { ...keptMetadataOf(kept), ...from.keptMetadata };
    return Object.keys(metadata).length > 0
      ? {
          ...from,
          keptMetadata: metadata,
          keptMetadataStored: from.keptMetadata ? from.keptMetadataStored : true,
        }
      : from;
  };
  /** Saves into this step what a cancelled task's set-aside kept for the merge it left open in
   *  `dir`, committed before that merge is aborted: once it is, nothing finds that task again. */
  const takeStaleKept = (dir: string, stale: OpenMerge): Promise<KeptMetadata> =>
    takeLeftOpenKept(db, params.taskId, dir, stale, async (kept) => {
      const row = await db.query.taskSteps.findFirst({
        where: eq(schema.taskSteps.id, current.id),
        columns: { mergeResolveState: true },
      });
      await saveMergeState(db, current.id, adoptKept(row!.mergeResolveState!, kept));
    });

  // The push is a separate effect. Even a completed local landing can still
  // be pushed, but a successful push belongs to that landing across retries.
  const pushAfterMerge = formValues.pushBase === true;
  // The same phase can describe an aborted conflict, a live fixer or a clean
  // merge saved just before squashing. Only the first two can take new choices.
  const canRefresh =
    state &&
    state.mode !== 'integration' &&
    current.detectOutput != null &&
    (state.phase === 'pending' ||
      (state.phase === 'done' && state.skipReason) ||
      (spec.squashable &&
        (state.baseShaBefore || state.baseBranch === 'HEAD') &&
        (state.phase === 'resolving' || state.phase === 'awaiting-guidance')));
  // An interrupted squash can have changes staged after the reset, and a base sync
  // can still have a merge open. Finish that round with its claim before rechecking.
  const recheck =
    state?.recheckFeature &&
    state.phase !== 'squashing' &&
    (state.mergeStage !== 'base-sync' || state.phase === 'done' || state.phase === 'pushing') &&
    spec.squashable &&
    current.detectOutput != null;
  const landed =
    state && (canRefresh || recheck)
      ? await featureLanded(ctx.repoPath, state, stepDef.metadata.id, current.id)
      : false;
  const unverified = (reason: string) => haltFailed(db, current, params, null, reason, reason);
  if (landed === null) return unverified(unverifiedMerge(state));
  const refresh = canRefresh && landed === false;
  // The reset precedes the work that may add commits. Only this pass can
  // tell whether the old landing still covers the feature being submitted.
  let newLanding = false;
  let retryUpdate: MergeResolveState | undefined;
  if (state && recheck) {
    if (landed) {
      const { branchName } = current.detectOutput as { branchName?: string };
      const coverage = await featureCoverage(ctx.repoPath, branchName, state, current.id);
      if (coverage === 'unknown') {
        const feature = branchName || state.featureBranch;
        return unverified(
          `Cannot verify whether the earlier merge includes the current tip of the feature branch ${feature}. The recorded state was kept. Check the feature branch and Retry.`,
        );
      }
      newLanding = coverage === 'unmerged';
    }
    if (!newLanding) {
      state = { ...state };
      delete state.recheckFeature;
      if (!refresh) retryUpdate = state;
    }
  }
  const det = (current.detectOutput ?? {}) as {
    branchName?: string | null;
    baseBranch?: string | null;
    parentBranch?: string | null;
    landing?: { squash?: 'confirm' | 'resume' };
  };
  // A conflict may have been committed by hand. A kept resolving state must
  // not reuse the squash choice from before that commit, even on an older
  // cleanup form that did not offer the checkbox. Only a tick on this form squashes:
  // when detect saw the landing it asked to confirm, and when the merge landed after
  // the form was built the plain box was shown.
  if (
    spec.squashable &&
    landed &&
    !newLanding &&
    (state?.phase === 'resolving' || state?.phase === 'awaiting-guidance') &&
    (state.mergeStage ?? 'feature') === 'feature'
  ) {
    state = {
      ...state,
      squashAfterMerge:
        (!det.landing || det.landing.squash === 'confirm') && formValues.squashMerge === true,
    };
    retryUpdate = state;
  }
  const integration = params.claimIntegrationSync;
  const parentBranch = await recordedBranch(ctx.repoPath, det.parentBranch ?? null);
  const base =
    integration?.branch ??
    (await recordedBranch(
      ctx.repoPath,
      (det.baseBranch === 'HEAD' && parentBranch ? null : det.baseBranch) ?? null,
    ));
  // The merge lands on the recorded base, or the parent's current branch when no
  // base was recorded (older tasks) — the natural integration point.
  const mergeTarget = base ?? parentBranch;
  const unfinishedDetached =
    state?.baseBranch === 'HEAD' &&
    (state.phase === 'pending' ||
      state.phase === 'resolving' ||
      state.phase === 'awaiting-guidance');
  if (
    spec.squashable &&
    !integration &&
    ((unfinishedDetached && (!refresh || !parentBranch || parentBranch === 'HEAD')) ||
      ((!state || refresh || newLanding) && mergeTarget === 'HEAD'))
  ) {
    const reason = `The base checkout was detached. Save any detached work, finish or abort any open merge, then check out the intended base branch${detachedBaseRequirement(state)} and Retry this step.`;
    return haltFailed(db, current, params, null, reason, reason);
  }
  if (!state || refresh || newLanding) {
    const previous = state;
    const featureBranch =
      integration?.pinnedCommit ?? (await recordedBranch(ctx.repoPath, det.branchName ?? ''));
    const base0: MergeResolveState = {
      // A prior attempt may have adopted projection metadata before the refusal.
      keptMetadata: previous?.keptMetadata,
      keptMetadataStored: previous?.keptMetadataStored,
      mode: 'same-branch',
      phase: 'done',
      baseBranch: mergeTarget ?? '',
      featureBranch,
      mergeDir: ctx.repoPath,
      sandboxMergeDir: ctx.sandboxWorkdir,
      fixInvocationId: null,
      conflictRetries: 0,
      pendingQuestion: null,
      pushAfterMerge,
      ...(spec.squashable && pushAfterMerge ? { pushRequested: true } : {}),
      // A landing hides the squash box. If the feature moved since detect,
      // preserve its commits. Older forms without a landing still default to squash.
      squashAfterMerge:
        spec.squashable === true && !det.landing && formValues.squashMerge !== false,
      merged: false,
      skipReason: null,
      pushed: false,
      mergeStage: 'feature',
      baseSyncRounds: 0,
    };

    if (!featureBranch || !mergeTarget) {
      state = {
        ...base0,
        skipReason: 'no branch, or no base/current branch to merge into',
      };
    } else if (integration) {
      const relative = relUnder(ctx.repoPath, ctx.workspacePath);
      if (!relative) throw new Error('Claim sync requires the task integration worktree');
      state = {
        ...base0,
        mode: 'integration',
        phase: 'pending',
        mergeStage: 'base-sync',
        mergeDir: ctx.workspacePath,
        sandboxMergeDir: path.posix.join(ctx.sandboxWorkdir, relative),
        pushAfterMerge: false,
        squashAfterMerge: false,
      };
    } else if (base && parentBranch && parentBranch !== base) {
      // Cross-branch: the parent checkout is on a different branch, so we cannot merge
      // at ctx.repoPath without landing on the wrong branch. Create a transient worktree
      // checked out on the base branch (shares .git, so the merge commit persists) and
      // merge there.
      // The shared base worktree is created, and the base tip measured, under the merge-dir lock below.
      const wt = baseWorktreePaths(ctx, base);
      state = {
        ...base0,
        mode: 'cross-branch',
        phase: 'pending',
        mergeDir: wt.worktreePath,
        sandboxMergeDir: wt.sandboxWorktreePath,
      };
    } else {
      state = { ...base0, phase: 'pending' };
    }
    if (
      previous?.mergeDir === state.mergeDir &&
      previous.baseBranch === state.baseBranch &&
      previous.baseWorktreeId
    )
      state.baseWorktreeId = previous.baseWorktreeId;
    const sameTarget =
      previous &&
      previous.mergeDir === state.mergeDir &&
      previous.baseBranch === state.baseBranch &&
      previous.featureBranch === state.featureBranch;
    if (
      newLanding &&
      previous?.squashCommitSha &&
      previous.squashMergeSha &&
      previous.baseBranch === state.baseBranch
    ) {
      state.priorSquash = { commit: previous.squashCommitSha, merge: previous.squashMergeSha };
    } else if (!newLanding && sameTarget && previous?.priorSquash) {
      state.priorSquash = previous.priorSquash;
    }
    if (!newLanding && sameTarget && previous?.lastFixerCut) state.lastFixerCut = true;
    // A continuation must still ingest its fixer and relocate its edits. A closed
    // conflict with a refunded budget can open afresh without a provider.
    if (
      !newLanding &&
      previous &&
      sameTarget &&
      previous.phase !== 'pending' &&
      (previous.fixInvocationId ||
        previous.conflictRetries ||
        (await mergeStateHeld(previous.mergeDir)))
    ) {
      state = {
        ...previous,
        pushAfterMerge: state.pushAfterMerge,
        pushRequested: state.pushRequested,
        squashAfterMerge: state.squashAfterMerge,
      };
    }
    if (!newLanding && sameTarget && previous?.squashSkipReason) {
      state = { ...state, squashAfterMerge: false, squashSkipReason: previous.squashSkipReason };
      current = await appendStepWarning(db, current.id, literal(previous.squashSkipReason));
    }
    // A halt normally released the old directory, but an interrupted pass can still
    // own it. Never strand that claim or forget an open merge when detect moves us.
    if (
      previous &&
      previous.phase !== 'done' &&
      (newLanding || !sameTarget || state.phase === 'done')
    ) {
      const mergeDir = previous.mergeDir;
      const claim = await db.query.mergeDirClaims.findFirst({
        where: eq(schema.mergeDirClaims.mergeDir, mergeDir),
        columns: { taskStepId: true },
      });
      // A clean abort released the claim. Reacquire it before touching the old checkout.
      const changingBase =
        previous.mode === 'cross-branch' &&
        (mergeDir !== state.mergeDir || previous.baseBranch !== state.baseBranch);
      const retiring = changingBase && !!previous.baseWorktreeId;
      const reclaimed =
        !claim && retiring && (await claimMergeDir(db, mergeDirOwner(mergeDir))).kind === 'claimed';
      const heldByOther = claim ? claim.taskStepId !== current.id : retiring && !reclaimed;
      let open = false;
      if (claim?.taskStepId === current.id || reclaimed) {
        open = await inMergeDir(db, current, params, mergeDir, async (tx) => {
          const held = await mergeStateHeld(mergeDir);
          if (!held && retiring) current = await removeBaseWorktree(tx, ctx, current, previous);
          // Throwing inside this transaction would roll back the temporary claim's
          // release. An existing claim still protects this step's unfinished merge.
          if (!held || reclaimed) await releaseMergeDir(tx, { mergeDir, stepId: current.id });
          return held;
        });
      } else if (changingBase && heldByOther) {
        current = await warnKeptBase(
          db,
          ctx,
          current,
          previous,
          'another step holds the claim on this checkout',
          'Leave it in place while that step uses it.',
        );
      } else if (!claim) open = await mergeStateHeld(mergeDir);
      if (open)
        throw new Error(
          `Cannot change the merge target. ${checkoutName(ctx, mergeDir)} may have an open merge into ${previous.baseBranch}. Check it and Retry.`,
        );
      if (changingBase && !previous.baseWorktreeId && !heldByOther)
        current = await warnKeptBase(db, ctx, current, previous, UNVERIFIED_BASE_WORKTREE);
    }
    await saveMergeState(db, current.id, state);
  } else if (
    spec.squashable &&
    current.formValues != null &&
    !state.pushed &&
    state.mode !== 'integration' &&
    state.pushAfterMerge !== pushAfterMerge
  ) {
    // Either submit requested a push. Older rows only recorded the current choice.
    state = { ...state, pushAfterMerge, pushRequested: true };
    // Squash recovery journals its normalized state before the reset.
    if (state.phase !== 'squashing') retryUpdate = state;
  }
  // A push first requested on a Retry of a finished landing syncs with origin first, as a
  // push requested with the merge does (finishMerge); a persisted 'pushing' re-runs as is.
  let pushRequestedNow = false;
  if (state.phase === 'done' && state.merged && state.pushAfterMerge && !state.pushed) {
    state = { ...state, phase: 'pushing' };
    pushRequestedNow = true;
  }
  // A failed HEAD read must leave both the saved push choice and the rerun marker intact.
  const checkPush = state.phase === 'pushing' && state.pushAfterMerge && !state.pushed;
  if (retryUpdate && !checkPush) await saveMergeState(db, current.id, retryUpdate);

  if (state.phase !== 'done') {
    const claim = await claimMergeDir(db, {
      mergeDir: state.mergeDir,
      stepId: current.id,
      taskId: params.taskId,
      epoch: params.epoch,
    });
    if (claim.kind === 'held') {
      return haltFailed(
        db,
        current,
        params,
        null,
        `${checkoutName(ctx, state.mergeDir)} is in use. Task "${claim.holder.title}" (${claim.holder.id}) is still merging into ${state.baseBranch}, so retry once it finishes.`,
        'merge dir in use',
        forgetTipBeforeHalt(current, state),
      );
    }
  }

  // An interrupted merge can outlive a switch of the root checkout, even after fresh detection.
  // A detached checkout recorded as HEAD has no branch name to compare.
  const checkBase = state.baseBranch !== 'HEAD' && state.mode !== 'integration';
  // A conflict opened below has just passed the locked check. Only a resumed
  // conflict needs another read before we look for a manual resolution.
  const checkOnResume = checkBase && state.phase !== 'pending';
  // --- pending: attempt the merge; clean -> done, conflict -> resolving (live) ---
  if (state.phase === 'pending') {
    let pending = state;
    // Check the root before setting files aside and again under the lock. Git in an
    // unregistered base directory would read the root's HEAD until openPending adds it.
    if (checkBase && pending.mode === 'same-branch') await onBaseBranch(ctx, pending);
    const putBackFirst = await putBackBeforeFeatureMerge(
      db,
      spec,
      current,
      params,
      ctx,
      pending,
      worktreePath,
      forgetTipBeforeHalt(current, pending),
    );
    if ('halted' in putBackFirst) return putBackFirst.halted;
    current = putBackFirst.current;
    const repositoryId =
      pending.mode === 'same-branch' ? await taskRepositoryId(db, params.taskId) : null;
    // A halt that merged nothing, with the base still at the recorded tip, leaves no merge of this step for
    // that tip to describe: a merge a person makes on it before the retry must not read as this step's.
    const forgetUnmergedTip = async (): Promise<void> => {
      const cleared = await withoutUnmergedTip(pending);
      if (!cleared) return;
      pending = cleared;
      await mergeSection(repositoryId, cleared.mergeDir, (tx) =>
        saveMergeState(tx, current.id, cleared),
      );
    };
    // A plan row stamped before 0196 takes its base from the checkout before the merge moves it.
    if (repositoryId && !(await peekOpenMerge(pending.mergeDir))) {
      try {
        await seedPlanBaseFromCheckout(db, repositoryId, pending.mergeDir);
      } catch (err) {
        await forgetUnmergedTip();
        await settleGivenUp(db, current, params, pending);
        return haltFailed(
          db,
          current,
          params,
          state,
          `The plan's base could not be read from the checkout (${safeErrorMessage(err)}); nothing was merged. Retry this step.`,
          'plan base unread',
        );
      }
      const stopped = await setAside(repositoryId, pending.mergeDir);
      if (stopped !== null) {
        await forgetUnmergedTip();
        await settleGivenUp(db, current, params, pending);
        return haltFailed(db, current, params, state, asideHalt(stopped), 'haive files changed');
      }
    }
    const openPending = async (tx: Tx) => {
      // Every task creates or removes the shared base worktree only in a section.
      if (pending.mode === 'cross-branch') {
        // A refusal saves no opened state. Keep proof of a new checkout even then.
        const prior = pending.baseWorktreeId;
        await ensureBaseWorktree(ctx, pending);
        if (prior !== pending.baseWorktreeId) await saveMergeState(tx, current.id, pending);
      }
      // Every task's start and every revival take this lock, so none lands between the fence and the open.
      if (repositoryId) await lockRepositoryTasksKey(tx, repositoryId);
      if (checkBase) await onBaseBranch(ctx, pending);
      // The base tip before ANY merge round: the squash resets back to it, and it is the
      // documented undo point, measured in the dir the merge runs in.
      let armed = withKept(pending);
      if (!armed.baseShaBefore) {
        const baseHead = await revParse(armed.mergeDir, 'HEAD');
        if (baseHead) armed = { ...armed, baseShaBefore: await mergeStartTip(armed, baseHead) };
      }
      // This pass has opened no merge yet, so a merge open here is an earlier attempt's.
      const staleOpen = await peekOpenMerge(armed.mergeDir);
      // Clearing that merge moves the tree as opening one does.
      const crowded = staleOpen && repositoryId ? await othersIn(tx, repositoryId) : 0;
      if (crowded > 0) {
        return {
          kind: 'aside' as const,
          again: { outcome: 'held' as const, holding: crowded },
          armed,
          staleOpen: null,
          adopted: {},
        };
      }
      const held = staleOpen
        ? await relocateLeftOpenFixers(db, params.taskId, armed.mergeDir, staleOpen)
        : null;
      if (held) return { kind: 'held' as const, held, armed, adopted: {} };
      const adopted = staleOpen ? await takeStaleKept(armed.mergeDir, staleOpen) : {};
      armed = adoptKept(armed, adopted);
      // An integration continuation owns a pinned commit and must retain its live
      // conflict. Other merge steps keep their established abort/reopen behavior.
      const cleared =
        armed.mode === 'integration'
          ? { ok: true as const }
          : await abortOtherMerge(armed.mergeDir, resolverMergeRef(armed, stepDef.metadata.id));
      const stale =
        armed.mode === 'integration'
          ? cleared
          : cleared.ok
            ? await abortMerge(armed.mergeDir)
            : cleared;
      if (!stale.ok) return { kind: 'unaborted' as const, stale, armed, adopted };
      // Under the projection locks, so no sweep rewrites a file between this check and the merge.
      const again = await beforeOpen(tx, repositoryId, armed.mergeDir);
      if (again) return { kind: 'aside' as const, again, armed, staleOpen, adopted };
      const opened: ResolverMergeOpen =
        armed.mode === 'integration'
          ? await openClaimSync(armed.mergeDir, armed.featureBranch, commitEnv)
          : await openResolverMerge(armed, commitEnv, stepDef.metadata.id);
      if (opened.incomingSha) armed = { ...armed, incomingSha: opened.incomingSha };
      const settled =
        opened.kind === 'conflict'
          ? await settleOwnFiles(
              armed.mergeDir,
              resolverMergeRef(armed, stepDef.metadata.id),
              commitEnv,
            )
          : { merged: false, warnings: [] };
      const result: ResolverMergeOpen = settled.merged ? { kind: 'merged' } : opened;
      // Recorded in the same transaction, so a landed merge the squash has yet to reset is held too.
      if (result.kind !== 'refused') {
        const openedState: MergeResolveState = { ...armed, phase: 'resolving' };
        if (result.kind === 'merged') await saveLandedState(tx, current, ctx, params, openedState);
        else await saveMergeState(tx, current.id, openedState);
      }
      return {
        kind: 'opened' as const,
        opened: result,
        armed,
        staleOpen,
        warnings: settled.warnings,
        adopted,
      };
    };
    // A stop after git landed a clean merge and before its section saved would lose the tip the squash
    // resets to and the landed event's undo point, so the tip is committed ahead of the merge. A tip that
    // is neither the recorded one nor its landed merge is measured afresh; one that already holds the
    // feature cannot be shown to hold this step's merge, so the history is kept and the reason said.
    if (spec.squashable && !pending.baseShaBefore) {
      const from = pending;
      pending = await mergeSection(repositoryId, from.mergeDir, async (tx) => {
        if (from.mode === 'cross-branch') {
          await ensureBaseWorktree(ctx, from);
        }
        const head = await revParse(from.mergeDir, 'HEAD');
        if (!head || (await mergeStartTip(from, head)) === from.preMergeBaseSha) return from;
        let recorded: MergeResolveState = { ...from, preMergeBaseSha: head };
        const feature =
          from.preMergeBaseSha && from.squashAfterMerge
            ? await revParse(
                from.mergeDir,
                `${resolverMergeRef(from, stepDef.metadata.id)}^{commit}`,
              )
            : null;
        if (feature && (await isCommitAncestor(from.mergeDir, feature, head))) {
          // The warning is markdown and the status line is plain, so the branch is passed in.
          const skipNote = (branch: string) =>
            `Squash skipped; merge history kept: the base tip is not the one recorded before this step's merge and already holds ${branch}, so that merge cannot be shown to be this step's.`;
          const note = skipNote(from.featureBranch);
          ctx.logger.warn(
            { featureBranch: from.featureBranch, baseBranch: from.baseBranch, head },
            note,
          );
          current = await appendStepWarning(tx, current.id, skipNote(code(from.featureBranch)));
          await updateOwnedStep(tx, current.id, { statusMessage: note });
          recorded = { ...recorded, squashAfterMerge: false, squashSkipReason: note };
        }
        await saveMergeState(tx, current.id, recorded);
        return recorded;
      });
    }
    let attempt = await mergeSection(repositoryId, pending.mergeDir, openPending);
    pending = adoptKept(pending, attempt.adopted);
    // A file Haive rewrote since the set-aside sends it round again.
    for (
      let round = 1;
      repositoryId &&
      attempt.kind === 'aside' &&
      attempt.again.outcome === 'retry' &&
      round < MOVE_ATTEMPTS;
      round++
    ) {
      if (attempt.staleOpen) {
        current = await noteAbortedByNext(
          db,
          current,
          params.taskId,
          pending.mergeDir,
          attempt.staleOpen,
        );
      }
      const stopped = await setAside(repositoryId, pending.mergeDir);
      if (stopped !== null) {
        await forgetUnmergedTip();
        await putBack(repositoryId, pending.mergeDir);
        await settleGivenUp(db, current, params, pending);
        return haltFailed(db, current, params, state, asideHalt(stopped), 'haive files changed');
      }
      attempt = await mergeSection(repositoryId, pending.mergeDir, openPending);
      pending = adoptKept(pending, attempt.adopted);
    }
    state = attempt.armed;
    if (attempt.kind !== 'opened' || attempt.opened.kind === 'refused') await forgetUnmergedTip();
    if (attempt.kind === 'unaborted') {
      await putBack(repositoryId, state.mergeDir);
      await settleGivenUp(db, current, params, pending);
      return haltUnaborted(db, current, params, state, attempt.stale);
    }
    if (attempt.kind === 'held') {
      await putBack(repositoryId, state.mergeDir);
      await settleGivenUp(db, current, params, pending);
      return haltFailed(db, current, params, state, attempt.held, 'merge index held');
    }
    if (attempt.staleOpen) {
      current = await noteAbortedByNext(
        db,
        current,
        params.taskId,
        state.mergeDir,
        attempt.staleOpen,
      );
    }
    if (attempt.kind === 'aside') {
      await putBack(repositoryId, state.mergeDir);
      await settleGivenUp(db, current, params, pending);
      return haltFailed(
        db,
        current,
        params,
        state,
        asideHalt(attempt.again),
        'haive files changed',
      );
    }
    if (attempt.kind === 'opened') {
      current = await noteOwnFileFallbacks(db, current, ctx, state.mergeDir, attempt.warnings);
    }
    if (attempt.opened.kind === 'merged') {
      return finishMerge(db, stepDef, current, ctx, params, state);
    }
    if (attempt.opened.kind === 'refused') {
      await putBack(repositoryId, state.mergeDir);
      await settleGivenUp(db, current, params, pending);
      return haltRefused(db, ctx, current, params, state, attempt.opened.detail);
    }
    // Conflict: leave the mid-merge LIVE (no --abort) so the fix agent edits it.
    state = { ...state, phase: 'resolving' };
  }

  // --- awaiting-guidance: the user's answer (via /clarify, in task_events) resumes
  // the loop. A guided retry resets the auto-retry budget so the user can iterate. ---
  if (state.phase === 'awaiting-guidance') {
    const guidance = await loadOutstandingMergeGuidance(db, params.taskId);
    if (!guidance) {
      // Not answered yet → re-park (the form is rebuilt deterministically).
      return parkForGuidance(db, current, spec, state);
    }
    state = { ...state, phase: 'resolving', pendingQuestion: null, conflictRetries: 0 };
    await saveMergeState(db, current.id, state);
  }

  // --- resolving: drive the fix-agent loop ---
  if (state.phase === 'resolving') {
    if (state.mode === 'integration') await section(state.mergeDir, async () => {});
    if (checkOnResume && state.mode === 'cross-branch') {
      const resolving = state;
      await section(resolving.mergeDir, async (tx) => {
        const prior = resolving.baseWorktreeId;
        await ensureBaseWorktree(ctx, resolving);
        if (prior !== resolving.baseWorktreeId) await saveMergeState(tx, current.id, resolving);
      });
    }
    // A live conflict can resume in place. Once it closes, a different branch
    // could make the ancestry check mistake its own history for a manual resolution.
    if (
      checkOnResume &&
      !(await mergeOpenFor(state.mergeDir, resolverMergeRef(state, stepDef.metadata.id)))
    )
      await onBaseBranch(ctx, state);
    let truncatedOnce = false;
    // (1) Ingest an in-flight fix agent.
    if (state.fixInvocationId) {
      const inv = await db.query.cliInvocations.findFirst({
        where: eq(schema.cliInvocations.id, state.fixInvocationId),
      });
      if (!inv || runIsLive(inv)) {
        return { resolved: false, result: { status: 'waiting_cli', row: current } };
      }
      if (inv.supersededAt != null) await assertOwnsStep(db, current.id);
      const ingesting = state;
      const maskSource = await maskSourceOnce(db, params.taskId);
      const moved: { leftovers: Awaited<ReturnType<typeof relocateFixerChanges>> } = {
        leftovers: null,
      };
      state = await section(ingesting.mergeDir, async (tx) => {
        moved.leftovers = await relocateFixerChanges(
          ingesting.mergeDir,
          ingesting.fixBaseline,
          { taskId: params.taskId, runId: inv.id },
          maskSource,
        );
        // Spent once used: a later pass comparing it with a tree the merge has since left would put
        // the merge's files back. Kept while the index still holds what the fixer staged, for the retry.
        if (ingesting.fixBaseline && !moved.leftovers?.indexHeld) {
          const spent = { ...ingesting, fixBaseline: null };
          await saveMergeState(tx, current.id, spent);
          return spent;
        }
        return ingesting;
      }).catch(async (err: unknown) => {
        // The files are out of the tree whether or not the save committed, and only this records them.
        // Not marked reported: no warning goes on the step here, so the next relocation names them.
        if (moved.leftovers)
          await recordFixerLeftovers(
            db,
            params.taskId,
            current.id,
            ingesting.featureBranch,
            moved.leftovers,
            () => undefined,
          ).catch((recordErr: unknown) =>
            ctx.logger.warn({ err: recordErr }, 'could not record what the fixer left'),
          );
        throw err;
      });
      const leftovers = moved.leftovers;
      if (leftovers) {
        await recordFixerLeftovers(db, params.taskId, current.id, state.featureBranch, leftovers);
        current = await appendStepWarning(
          db,
          current.id,
          fixerLeftoversWarning(params.taskId, leftovers),
        );
      }
      if (leftovers?.indexHeld) {
        return haltFailed(
          db,
          current,
          params,
          state,
          fixerIndexHeldNote(leftovers.indexHeld),
          'merge index held',
        );
      }
      const fix = parseFixResult(inv);
      const lastFixerCut =
        !runNeverAnswered(inv) && isOutputTruncationMessage(inv.errorMessage?.trim());
      // Saved with the state below, so a person's later Retry keeps the shrink notice.
      if (lastFixerCut) state = { ...state, lastFixerCut: true };
      truncatedOnce = lastFixerCut && !inv.truncationRetry;
      const blocked = runnerAdmissionFailure(inv);
      if (!blocked && ((runNeverAnswered(inv) && !fix) || truncatedOnce)) {
        // A fixer that never answered, or was cut at the output limit, may have left the merge
        // half-resolved, so its edits are discarded and it is dispatched again without spending an attempt.
        await consumeMergeRun(db, inv.id);
        const refunded: MergeResolveState = {
          ...state,
          fixInvocationId: null,
          conflictRetries: Math.max(0, state.conflictRetries - 1),
        };
        const aborted = await section(refunded.mergeDir, async (tx) => {
          const result = await abortMerge(refunded.mergeDir);
          await saveMergeState(tx, current.id, refunded);
          return result;
        });
        state = refunded;
        if (!aborted.ok) return haltUnaborted(db, current, params, state, aborted);
      } else {
        // Fatal provider failure (rate-limit/quota, bad/expired auth, 5xx outage) will
        // not recover this run — abort the live merge and fail instead of spending the
        // remaining conflictRetries re-dispatching against a dead provider. "Retry with
        // AI" re-creates the conflict on demand once the provider is back.
        // A failed runner admission likewise needs the step to release the runtime.
        if (blocked || isFatalProviderFailure(inv.errorMessage)) {
          await consumeMergeRun(db, inv.id);
          const failedDir = state.mergeDir;
          const aborted = await section(failedDir, () => abortMerge(failedDir));
          const why = inv.errorMessage ?? 'fatal provider error';
          if (!aborted.ok) return haltUnaborted(db, current, params, state, aborted, why);
          await settleGivenUp(db, current, params, state);
          return haltFailed(db, current, params, state, why, blocked ?? 'fatal provider error');
        }
        await consumeMergeRun(db, inv.id);
        // A fixer that crashed, timed out or failed on its own may have left a partial edit; a
        // superseded one that answered keeps its answer.
        const usable = inv.supersededAt != null || runFinishedCleanly(inv);
        // The agent may have signaled it cannot confidently resolve → ask the user.
        if (usable && fix?.status === 'uncertain') {
          const question =
            fix.question?.trim() || 'The agent is unsure how to resolve this conflict.';
          const awaiting: MergeResolveState = {
            ...state,
            fixInvocationId: null,
            phase: 'awaiting-guidance',
            pendingQuestion: { uncertainty: question, askedAt: new Date().toISOString() },
          };
          await ownedMergeWrite(db, async (handle) => {
            await recordMergeQuestion(handle as Database, params.taskId, current.id, question);
            await saveMergeState(handle, current.id, awaiting);
          });
          state = awaiting;
          return parkForGuidance(db, current, spec, state);
        }
        const completing = state;
        let refusal: string | undefined;
        let refusalKind: 'flattened' | 'unregistered' | undefined;
        const committed =
          usable &&
          (await section(completing.mergeDir, async (tx) => {
            const committed = await completeMergeHostSide(
              completing.mergeDir,
              commitEnv,
              resolverMergeRef(completing, stepDef.metadata.id),
              [],
              'throw',
            ).catch((err: unknown) => {
              if (!(err instanceof NestedRepositoryRefusal)) throw err;
              const dir = relUnder(ctx.repoPath, completing.mergeDir);
              refusalKind = err.kind;
              refusal = [
                err.reason,
                'Paths relative to the repository checkout',
                ...err.paths.map((p) => `- ${JSON.stringify(path.posix.join(dir, p))}`),
              ].join('\n');
              return false;
            });
            if (committed) await saveLandedState(tx, current, ctx, params, completing);
            return committed;
          }));
        const idle: MergeResolveState = { ...state, fixInvocationId: null };
        state = idle;
        if (committed) {
          return finishMerge(db, stepDef, current, ctx, params, state);
        }
        // The attempt stays spent. A nested repository needs a person's decision, while a
        // partial fix or leftover markers can go through the dispatch decision below.
        const aborted = await section(idle.mergeDir, async (tx) => {
          const result = await abortMerge(idle.mergeDir);
          await saveMergeState(tx, current.id, idle);
          return result;
        });
        if (!aborted.ok) return haltUnaborted(db, current, params, state, aborted, refusal);
        if (refusal) {
          await settleGivenUp(db, current, params, state);
          const message = [
            `The merge was aborted. ${refusal}`,
            refusalKind === 'flattened'
              ? "In the repository terminal, either leave these directories out of the merge or remove their nested .git (this deletes that repository's own history and cannot be undone), then select Retry to start a new merge."
              : "In the repository terminal, register each repository as a submodule and commit the .gitmodules entry, or remove its nested .git (this deletes that repository's own history and cannot be undone), then select Retry to start a new merge.",
          ].join('\n');
          return haltFailed(db, current, params, state, message, 'nested repository');
        }
      }
    }

    // (2) Dispatch decision. A merge finished by hand after a halt finishes the step here, before
    // any halt below can fire again. Abort the live merge before halting so a failed phase never
    // leaves the parent repo stuck mid-merge (a later Retry re-creates the conflict on
    // demand).
    if (await mergeCommitted(state.mergeDir, resolverMergeRef(state, stepDef.metadata.id))) {
      const committed = state;
      await section(committed.mergeDir, (tx) =>
        saveLandedState(tx, current, ctx, params, committed),
      );
      return finishMerge(db, stepDef, current, ctx, params, state);
    }
    const dir = state.mergeDir;
    const repositoryId =
      state.mode === 'same-branch' ? await taskRepositoryId(db, params.taskId) : null;
    if (state.conflictRetries >= MAX_MERGE_CONFLICT_RETRIES) {
      const aborted = await mergeSection(repositoryId, dir, () => abortMerge(dir));
      const why = `Merge conflict merging ${state.featureBranch} into ${state.baseBranch}: auto-resolution exhausted after ${MAX_MERGE_CONFLICT_RETRIES} attempts. Resolve manually or use "Retry".`;
      if (!aborted.ok) return haltUnaborted(db, current, params, state, aborted, why);
      await settleGivenUp(db, current, params, state);
      return haltFailed(db, current, params, state, why, 'merge conflict');
    }
    if (!params.providers || !params.deps) {
      const aborted = await mergeSection(repositoryId, dir, () => abortMerge(dir));
      const why = 'Merge conflict requires a CLI provider to resolve, but none were supplied.';
      if (!aborted.ok) return haltUnaborted(db, current, params, state, aborted, why);
      await settleGivenUp(db, current, params, state);
      return haltFailed(db, current, params, state, why, 'no provider');
    }
    // Recreate the live merge if it isn't open (after an abort or a crash). One open for another
    // ref is not this conflict, and a fixer must never be sent into it.
    const feature = resolverMergeRef(state, stepDef.metadata.id);
    const baselineSource = await maskSourceOnce(db, params.taskId);
    const putBackFirst = await putBackBeforeFeatureMerge(
      db,
      spec,
      current,
      params,
      ctx,
      state,
      worktreePath,
    );
    if ('halted' in putBackFirst) return putBackFirst.halted;
    current = putBackFirst.current;
    if (repositoryId && !(await peekOpenMerge(dir))) {
      const stopped = await setAside(repositoryId, dir);
      if (stopped !== null) {
        await settleGivenUp(db, current, params, state);
        return haltFailed(db, current, params, state, asideHalt(stopped), 'haive files changed');
      }
    }
    let reopeningState = state;
    const reopen = async (tx: Tx) => {
      if (repositoryId) await lockRepositoryTasksKey(tx, repositoryId);
      // The pinned continuation cannot adopt or abort another owner's merge.
      // Use the same replay/refusal and hand-back rules as its pending phase.
      if (reopeningState.mode === 'integration') {
        const opened = await openClaimSync(dir, feature, commitEnv);
        const unchanged = { staleOpen: null, adopted: {} };
        if (opened.kind === 'refused')
          return { kind: 'refused' as const, detail: opened.detail, ...unchanged };
        const settled =
          opened.kind === 'conflict'
            ? await settleOwnFiles(dir, feature, commitEnv)
            : { merged: false, warnings: [] };
        if (opened.kind === 'merged' || settled.merged) {
          await saveLandedState(tx, current, ctx, params, reopeningState);
          return { kind: 'merged' as const, warnings: settled.warnings, ...unchanged };
        }
        return {
          kind: 'ready' as const,
          fixBaseline: await captureFixBaseline(dir, baselineSource),
          warnings: settled.warnings,
          ...unchanged,
        };
      }
      if (checkBase && reopeningState.mode === 'cross-branch')
        await ensureBaseWorktree(ctx, reopeningState);
      const wasOpen = await peekOpenMerge(dir);
      const ours = wasOpen !== null && (await mergeOpenFor(dir, feature));
      if (checkBase && !ours) await onBaseBranch(ctx, reopeningState);
      // Clearing a merge for another ref moves the tree as opening one does.
      const crowded = wasOpen && !ours && repositoryId ? await othersIn(tx, repositoryId) : 0;
      if (crowded > 0) {
        return {
          kind: 'aside' as const,
          again: { outcome: 'held' as const, holding: crowded },
          staleOpen: null,
          adopted: {},
        };
      }
      const held = wasOpen ? await relocateLeftOpenFixers(db, params.taskId, dir, wasOpen) : null;
      if (held) return { kind: 'held' as const, held, adopted: {} };
      const staleOpen = ours ? null : wasOpen;
      const adopted = staleOpen ? await takeStaleKept(dir, staleOpen) : {};
      const cleared = await abortOtherMerge(dir, feature);
      if (!cleared.ok) return { kind: 'unaborted' as const, cleared, adopted };
      if (!(await mergeOpenFor(dir, feature))) {
        const again = await beforeOpen(tx, repositoryId, dir);
        if (again) return { kind: 'aside' as const, again, staleOpen, adopted };
        const opened = await openResolverMerge(reopeningState, commitEnv, stepDef.metadata.id);
        if (opened.kind !== 'refused' && opened.incomingSha) {
          reopeningState = {
            ...adoptKept(reopeningState, adopted),
            incomingSha: opened.incomingSha,
          };
          // A stop before dispatch must leave the new conflict's commit on the row.
          if (opened.kind === 'conflict') await saveMergeState(tx, current.id, reopeningState);
        }
        if (opened.kind === 'merged') {
          await saveLandedState(tx, current, ctx, params, reopeningState);
          return { kind: 'merged' as const, staleOpen, warnings: [], adopted };
        }
        if (opened.kind === 'refused') {
          return { kind: 'refused' as const, detail: opened.detail, staleOpen, adopted };
        }
      }
      const settled = await settleOwnFiles(dir, feature, commitEnv);
      if (settled.merged) {
        await saveLandedState(tx, current, ctx, params, reopeningState);
        return { kind: 'merged' as const, staleOpen, warnings: settled.warnings, adopted };
      }
      return {
        kind: 'ready' as const,
        fixBaseline: await captureFixBaseline(dir, baselineSource),
        staleOpen,
        warnings: settled.warnings,
        adopted,
      };
    };
    let reopened = await mergeSection(repositoryId, dir, reopen);
    state = adoptKept(reopeningState, reopened.adopted);
    for (
      let round = 1;
      repositoryId &&
      reopened.kind === 'aside' &&
      reopened.again.outcome === 'retry' &&
      round < MOVE_ATTEMPTS;
      round++
    ) {
      if (reopened.staleOpen) {
        current = await noteAbortedByNext(db, current, params.taskId, dir, reopened.staleOpen);
      }
      const stopped = await setAside(repositoryId, dir);
      if (stopped !== null) {
        await putBack(repositoryId, dir);
        await settleGivenUp(db, current, params, state);
        return haltFailed(db, current, params, state, asideHalt(stopped), 'haive files changed');
      }
      reopeningState = state;
      reopened = await mergeSection(repositoryId, dir, reopen);
      state = adoptKept(reopeningState, reopened.adopted);
    }
    if (reopened.kind === 'unaborted') {
      await putBack(repositoryId, dir);
      await settleGivenUp(db, current, params, state);
      return haltUnaborted(db, current, params, state, reopened.cleared);
    }
    if (reopened.kind === 'held') {
      await putBack(repositoryId, dir);
      await settleGivenUp(db, current, params, state);
      return haltFailed(db, current, params, state, reopened.held, 'merge index held');
    }
    if (reopened.staleOpen) {
      current = await noteAbortedByNext(db, current, params.taskId, dir, reopened.staleOpen);
    }
    if (reopened.kind === 'aside') {
      await putBack(repositoryId, dir);
      await settleGivenUp(db, current, params, state);
      return haltFailed(
        db,
        current,
        params,
        state,
        asideHalt(reopened.again),
        'haive files changed',
      );
    }
    if (reopened.kind !== 'refused') {
      current = await noteOwnFileFallbacks(db, current, ctx, dir, reopened.warnings);
    }
    state = withKept(state);
    if (reopened.kind === 'merged') return finishMerge(db, stepDef, current, ctx, params, state);
    if (reopened.kind === 'refused') {
      await putBack(repositoryId, dir);
      await settleGivenUp(db, current, params, state);
      return haltRefused(db, ctx, current, params, state, reopened.detail);
    }
    const blocker = await mergeFixBlocker(dir);
    if (blocker) {
      const aborted = await mergeSection(repositoryId, dir, () => abortMerge(dir));
      if (!aborted.ok) return haltUnaborted(db, current, params, state, aborted, blocker);
      await settleGivenUp(db, current, params, state);
      const recovery =
        state.mode === 'same-branch'
          ? 'From the repository terminal,'
          : `Ask someone with Git access to the worktree at ${code(relUnder(ctx.repoPath, dir))} on the worker to`;
      return haltFailed(
        db,
        current,
        params,
        state,
        `${blocker} The merge was undone. ${recovery} merge ${code(feature)} into ${code(state.baseBranch)} by hand, resolve the conflict and commit. Then choose Retry.`,
        'manual merge required',
      );
    }
    const fixBaseline = reopened.fixBaseline;
    const guidance = await loadOutstandingMergeGuidance(db, params.taskId);
    // A const alias so the closure below keeps TypeScript's narrowing of `state` to
    // non-null (a `let` loses that narrowing across a function boundary).
    const priorState = state;
    // onInserted runs after the insert and before the enqueue, so no run can start that
    // `state` does not name.
    const dispatched = await dispatchFixAgent(
      db,
      stepDef,
      current,
      params,
      spec,
      state,
      guidance,
      async (invId) => {
        state = {
          ...priorState,
          fixInvocationId: invId,
          conflictRetries: priorState.conflictRetries + 1,
          fixBaseline,
          lastFixerCut: false,
        };
        await saveMergeState(db, current.id, state);
      },
      priorState.lastFixerCut === true,
    );
    if (dispatched.kind === 'already_live') {
      // A concurrent advance already dispatched and saved its own fixInvocationId; PARK
      // on it rather than abort its merge or overwrite its state.
      const row = await setStepStatus(db, current.id, {
        status: 'waiting_cli',
        statusMessage: `Resolving merge conflict (${state.featureBranch} → ${state.baseBranch}) with AI…`,
      });
      return { resolved: false, result: { status: 'waiting_cli', row } };
    }
    if (dispatched.kind === 'no_provider') {
      const aborted = await mergeSection(repositoryId, dir, () => abortMerge(dir));
      const why = 'No CLI provider available for merge conflict resolution.';
      if (!aborted.ok) return haltUnaborted(db, current, params, state, aborted, why);
      await settleGivenUp(db, current, params, state);
      return haltFailed(db, current, params, state, why, 'no provider');
    }
    // 'ok': the onInserted hook above already saved state.fixInvocationId.
    const row = await setStepStatus(db, current.id, {
      status: 'waiting_cli',
      statusMessage: `Resolving merge conflict (${state.featureBranch} → ${state.baseBranch}) with AI…`,
    });
    return { resolved: false, result: { status: 'waiting_cli', row } };
  }

  // Crash-recovery: a squash persisted as in-flight re-runs idempotently — the helper
  // finishes a proven half-done reset or recognises a completed squash by its parents
  // and tree, without resetting or recommitting it.
  if (state.phase === 'squashing') return finishMerge(db, stepDef, current, ctx, params, state);

  // Crash-recovery: a push persisted as in-flight ('pushing') re-runs idempotently
  // (a completed push reports "up-to-date").
  if (state.phase === 'pushing') {
    if (!checkPush) return reachDone(db, current, ctx, params, state);
    // The landing can be long past: its base worktree may be gone, and the root checkout
    // may be on another branch, which a base sync must never merge into.
    const landedState = state;
    const skipped = await inMergeDir(db, current, params, state.mergeDir, async (tx) => {
      if (landedState.mode === 'cross-branch') await ensureBaseWorktree(ctx, landedState);
      if (await onBaseBranch(ctx, landedState, 'skip')) {
        if (retryUpdate) await saveMergeState(tx, current.id, retryUpdate);
        return null;
      }
      return skipOffBasePush(tx, current, ctx, landedState);
    });
    if (skipped) return { resolved: true, current: skipped };
    return pushRequestedNow
      ? prePushSync(db, stepDef, current, ctx, params, state)
      : reachDone(db, current, ctx, params, state);
  }

  // phase 'done' → proceed to apply, which reads the terminal state.
  return { resolved: true, current: { ...current, mergeResolveState: state } };
}
