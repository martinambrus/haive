import { canUseMuseCode } from '@haive/shared';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import { toolFailureDetails } from '../tool-output-error.js';
import { KnowledgeRevertError } from '../step-engine/steps/workflow/_kb-commit.js';
import { revertSkippedKnowledge } from './kb-skip.js';
import {
  latestRestoreEvent,
  isRenameBackup,
  owedDatabaseRestore,
} from '@haive/shared/database-restore';
import {
  ClaimParkInputError,
  parkForClaims,
  pollClaimPark,
  CLAIM_PARK_POLL_MS,
} from './task-claim-park.js';
import {
  enqueueClaimParkPoll,
  assertClaimRevivalPrepared,
  requestTaskClaimRelease,
  supersedeClaimParks,
} from '@haive/shared/task-claims';
import {
  attemptsRow,
  loadAttemptPreview,
  observeAttempts,
  loadAttempts,
  finalizeAttempts,
  withAttemptOwner,
} from '../step-engine/steps/workflow/_fix-attempts.js';
import { retryableTaskError } from '../task-retry.js';
import { REDIS_UNAVAILABLE_CODE } from '@haive/shared/constants';
import { composedLspAllowedSet } from '@haive/shared/cli-preferred-provider';
import { ExecutionContractError } from '@haive/shared/modularity';
import { gate3InsightCycle, gate3QaDeferred, recordGate3Check } from './insight-gate3-return.js';
import { isConditionalInsightStep, insightStepActive } from './run-list.js';
import {
  InsightRunListError,
  assertInsightTaskSteps,
  handoffInsightContinuation,
} from './insight-continuation.js';
import {
  validationSuccessor,
  ValidationSnapshotError,
  VALIDATION_RECHECK_EVENT,
} from './validation-recheck.js';
import {
  resolveDispatchIntegrations,
  stepIntegrationRequirements,
  invalidRequirementsFailure,
  hasIntegrationContinuation,
  clearIntegrationWaitCause,
  type IntegrationBlock,
} from '../step-engine/step-integrations.js';
import { LOG_DETAILS_ONLY, safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { scrubWorkerErrorPaths } from '../repo/stored-error.js';
import { safeProcessor } from './safe-processor.js';
import { removeNoFollow } from '@haive/shared/fs-safe';
import { DelayedError, Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import Docker from 'dockerode';
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import {
  isUniqueViolationOf,
  lockStepRows,
  ONE_LIVE_UPGRADE_INDEX,
  OPEN_WAIT_INTO_IDLE_MS,
  CLEAR_STEP_USAGE_STAMP,
  schema,
  type Database,
  type DbTx,
} from '@haive/database';
import {
  archiveFormatSchema,
  APP_RUNNER_LABEL,
  IDE_RUNNER_LABEL,
  INSTALL_LABEL,
  CONFIG_KEYS,
  configService,
  QUEUE_NAMES,
  TASK_DEAD_EVENT,
  TASK_JOB_NAMES,
  STOP_SETTLE_EVENTS,
  setTaskSettlementTimeout,
  withTaskSettlementTransaction,
  ideSessionKey,
  repoIdeSessionId,
  logger,
  ownsLabelValue,
  OPEN_TASK_STATUSES,
  parseAllowanceWatchMode,
  type AbortLeftMergePayload,
  type UndoLeftMergePayload,
  type RepoRagCleanupPayload,
  type RepoResourceCleanupPayload,
  type ExecutionPath,
  type FormSchema,
  type StopSettlePayload,
  type TaskJobPayload,
  type TaskStatus,
  type WorkflowType,
} from '@haive/shared';
import {
  listResidentOllamaModels,
  releaseEmbedModelIfUnused,
  resolveTaskEmbedTarget,
} from '@haive/shared/rag';
import { resolveGlobalKbSettings } from '@haive/shared/global-kb';
import type { CliProviderRecord } from '../cli-adapters/types.js';
import { getDb } from '../db.js';
import {
  moduleDeactivationMessage,
  moduleSchemaFailedMessage,
  moduleSchemaWaitMessage,
} from '../modules/activation.js';
import { completePlanNodesForTask } from '../plan/task-link.js';
import { stampRepositoryOnboarded } from '../repo/onboarded.js';
import { markPlanCodeLinksStale } from '../plan/code-link-staleness.js';
import { resyncAfterTaskEnd } from '../project-state/set-aside.js';
import { getBullRedis, getRedis } from '../redis.js';
import { reapAllSessionsForTask } from '../sandbox/terminal-session-reaper.js';
import { checkGuardMembership, decideGuardEntry, GuardRetry } from '../step-engine/guard-entry.js';
import {
  advanceStep,
  buildStepContext,
  computeGlobalStepIndex,
  stepRegistry,
  registerStepsOnce,
  dagTimeoutInfo,
  finishedStepResult,
  finishedRoutingVerdict,
  isFreshStepEntry,
  willSkipBeforeAdmission,
  dispatchesCli,
  miningTimeoutInfo,
  trailingTimeoutInfo,
  upsertRow,
  resolvePreferredCli,
  type AdvanceStepResult,
  type WorkerDeps,
} from '../step-engine/index.js';
import { releaseRuntimeReservation, runtimeAdmission } from '../sandbox/runtime-admission.js';
import {
  admissionKindFromRuntimeMode,
  classifyRuntime,
} from '../step-engine/steps/workflow/_app-runtime.js';
import { computeFoldContribution } from '@haive/shared/timing';
import type { AgentMiningDispatch, StepDefinition } from '../step-engine/step-definition.js';
import { pauseParkMessage, resolvePause, PAUSE_POLL_MS } from '../orchestrator/pause.js';
import { providerHoldMessage } from '../orchestrator/provider-hold.js';
import {
  AGENT_PERSONA_UNRESOLVED_EVENT,
  checkPinnedStepPersonas,
} from '../orchestrator/persona-start-check.js';
import { dispatchCandidates, resolvePreferredProvider } from '../orchestrator/dispatcher.js';
import { lspDispatchState } from '../lsp/configured-lsp.js';
import { ContainerManager } from '../sandbox/container-manager.js';
import { defaultDockerRunner } from '../sandbox/docker-runner.js';
import {
  cleanupTaskAuthVolumes,
  findTaskAuthVolumes,
  clearTaskAuthPreparationState,
  syncRefreshedAuthToUserVolumes,
} from '../sandbox/task-auth-volume.js';
import { killTaskDdevRunners } from '../sandbox/ddev-runner.js';
import { pruneTaskAccessSnapshots } from '../sandbox/ddev-access-prune.js';
import { REPLAY_MARKER } from '../sandbox/replay-identity.js';
import { cancelTaskReplays } from '../sandbox/replay-sweep.js';
import { killCliSandboxesForTask, listCliSandboxesForTask } from '../sandbox/sandbox-kill.js';
import { supersedeTaskRuns } from '../sandbox/cli-sandbox-fence.js';
import { killTaskAppRunners } from '../sandbox/app-runner.js';
import { killTaskIdeContainers, killRepoIdeRunner } from '../sandbox/ide-runner.js';
import { cleanupAbsentRunner } from '../sandbox/runtime-runner-removal.js';
import { listContainerBatch, removeContainerBatch } from '../sandbox/container-batch-removal.js';
import { ownsTaskRunner } from '../sandbox/runtime-runner-ownership.js';
import { RunnerProbeError } from '../sandbox/runner-probe.js';
import {
  ensureTaskScratchWorkspace,
  cleanupTaskScratchWorkspace,
  taskTypeAllowsNoRepository,
  taskWasCreatedRepoLess,
} from '../repo/scratch-workspace.js';
import { readUncommittedChanges } from '../repo/worktree-changes.js';
import { WorktreeRestoreOwed, WorktreeRefusalWriteError } from '../repo/worktree-restore.js';
import { releaseDagWorktrees } from '../repo/dag-worktree-cleanup.js';
import { removeTaskWorktree, resolveTaskWorktreeForRemoval } from '../repo/worktree-remove.js';
import { findDeferredCleanupSharer } from '../repo/worktree-claims.js';
import { splitRepoStoragePath } from '../repo/worktree-paths.js';
import { decidedWorktreePath, loadTaskWorktreeDecision } from '../repo/task-worktree.js';
import { pinsEnvTemplate } from '../step-engine/steps/env-replicate/_shared.js';
import { discardPlanMerge } from '../step-engine/steps/plan/01-plan-merge.js';
import {
  RagCleanupDeferredError,
  cleanupRagForRepository,
} from '../step-engine/steps/onboarding/_rag-connection.js';
import { rateLimitRefusalFromMessage } from './cli-exec/failure-class.js';
import { latestOutageInvocation } from './_outage-invocation.js';
import {
  buildRunList,
  parseCustomSteps,
  requireTaskStep,
  resolveTaskStep,
  resolveFixLoopTarget,
  taskTypeRuntimeFor,
  type ResolvedTaskContext,
} from './run-list.js';
import {
  PinnedStepSupportError,
  StepNotInRunListError,
  UnresolvedStepError,
} from '../step-engine/registry.js';
import { fixRoundTargetDef } from '../step-engine/fix-consumer.js';
import { enqueueUsagePollTick } from './usage-poll-queue.js';
import { hasUsageWindow } from '@haive/shared/usage-window';
import { refusalResetAt, SERVER_ERROR_COOLOFF_MS } from '../usage-window/allowance-watch.js';
import {
  blockedByActiveStepMessage,
  failedTaskRefusesAdvance,
  gateAnswerSentAfterFailure,
  staleSubmitAction,
} from './_advance-guards.js';
import { reconcileKbAuthorEntryOnTaskEnd } from '../step-engine/steps/_global-kb-promote.js';
import { acceptRemainingReviewFindings } from '../step-engine/steps/workflow/_review-findings.js';
import {
  recordFixLoopRequest,
  recordFixLoopAccepted,
  buildFixLoopEscalationSchema,
  buildOscillationEscalationSchema,
  detectFixLoopOscillation,
  buildGateDirectiveDiagnosis,
  loadRecordedDiagnosisForRound,
  FIX_LOOP_ACTION_FIELD,
  FIX_LOOP_INSTRUCTION_FIELD,
  FIX_LOOP_GATE_SOURCE,
  DEFAULT_MAX_FIX_ROUNDS,
  HUMAN_REJECT_SOURCES,
} from '../step-engine/steps/workflow/_fix-loop.js';
import {
  fixRoundOptionProviders,
  FIX_ROUND_CLI_FIELD,
  FixRoundCliUnavailable,
  fixRoundCliField,
  fixRoundRefusalBody,
  recordFixRoundCliChoice,
} from '../step-engine/steps/workflow/_fix-round-cli.js';
import { enqueueCliInvocation, readQueuedInvocationIds } from './cli-invocation-jobs.js';
export { readQueuedInvocationIds } from './cli-invocation-jobs.js';
import { releaseTaskMergeClaims } from '../step-engine/merge-dir-claim.js';
import { abortLeftMerge, recordLeftOpenMerges } from '../step-engine/left-open-merge.js';
import {
  discardNoChangeCleanupDirectories,
  hasNoChangeCleanupJournal,
} from '../step-engine/no-change-cleanup.js';
import { undoLeftMerge, recordUndoFailure } from '../step-engine/undo-left-merge.js';
import {
  StepSupersededError,
  TERMINAL_TASK_STATUSES,
  lockOwnedStep,
  taskWriteTarget,
  updateOwnedStep,
  type TaskFence,
} from '../step-engine/step-ownership.js';
import {
  admitReopen,
  withClaimRevival,
  holdsNewWork,
  NewWorkHeld,
  MaintenanceStateUnreadable,
  RevivalBusy,
  readMaintenanceState,
  refuseRevive,
} from './_revive-check.js';
import { resetStepAndDownstream } from './_step-reset.js';
import {
  foldAbandonedPark,
  foldCliParkOnResume,
  foldOrphanedCliParkOnBoot,
  foldOtherTaskParks,
  markCliParkBegin,
} from './cli-park-timing.js';
import { unloadTaskOllamaCliModels } from '../sandbox/ollama-provision.js';

let taskQueueInstance: Queue<TaskJobPayload> | null = null;

export function getTaskQueue(): Queue<TaskJobPayload> {
  if (!taskQueueInstance) {
    taskQueueInstance = new Queue<TaskJobPayload>(QUEUE_NAMES.TASK, {
      connection: getBullRedis(),
    });
  }
  return taskQueueInstance;
}

export async function closeTaskQueue(): Promise<void> {
  if (taskQueueInstance) {
    await taskQueueInstance.close();
    taskQueueInstance = null;
  }
}

type DbHandle = Parameters<Parameters<Database['transaction']>[0]>[0];

/** The task a job resolved, so its catch can fail it at the epoch the job holds it at. */
interface HeldTask {
  ctx?: ResolvedTaskContext;
  /** The epoch the job read the task at, before resolving the rest of its context. */
  readEpoch?: number;
  /** A START's claim landed, so the task is one this job started. */
  claimedStepId?: string;
  /** The queue gives this job no further attempt after this one. */
  lastAttempt: boolean;
  /** Only the runner can identify a step it left open for redelivery. */
  retryStepRowId?: string;
  /** A hand-off error must not send an unfinished side effect through the runner again. */
  verifyBeforeRetry?: string;
  /** The original enqueue time distinguishes a later Stop from an answer sent after failure. */
  retryTimestamp?: number;
  expectedEpoch?: number;
}

function stepRetryOptions(held: HeldTask) {
  return {
    canRetry: !held.lastAttempt,
    onRetryStep(rowId: string, action: 'open' | 'verify') {
      if (action === 'verify') held.verifyBeforeRetry = rowId;
      else held.retryStepRowId = rowId;
    },
  };
}

async function resolveTaskContext(
  db: Database,
  taskId: string,
  held?: HeldTask,
): Promise<ResolvedTaskContext | null> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
  });
  if (!task) {
    if (held) logger.warn({ taskId }, 'task job skipped: task not found');
    return null;
  }
  if (held) {
    held.readEpoch = task.orchestrationEpoch ?? 0;
    // Epoch guard: a retry/reset bumps the task's orchestration epoch, so a START or advance-step
    // job that explicitly carries an OLDER epoch is stale — skip it. This enforces the
    // "a retry stops in-flight work first" invariant: it invalidates queued/duplicate jobs
    // from before the retry, while still allowing a legit same-epoch stalled-recovery
    // re-delivery (which the same-step concurrency guard below cannot tell apart). A job
    // with no epoch (un-stamped / pre-deploy enqueue) is allowed — never falsely skipped.
    // Stop preserves the epoch. A retry of an old answer must not use the exception
    // that lets a fresh submit reopen a failed task, even if its form is still parked.
    if (
      (held.expectedEpoch != null && held.expectedEpoch !== held.readEpoch) ||
      (held.retryTimestamp != null &&
        task.status === 'failed' &&
        task.completedAt != null &&
        task.completedAt.getTime() > held.retryTimestamp)
    ) {
      logger.info(
        {
          taskId,
          jobEpoch: held.expectedEpoch,
          taskEpoch: held.readEpoch,
          taskStatus: task.status,
        },
        'task job skipped: superseded before pickup',
      );
      return null;
    }
  }

  let repoPath: string | null = null;
  if (task.repositoryId) {
    const repo = await db.query.repositories.findFirst({
      where: eq(schema.repositories.id, task.repositoryId),
      columns: { storagePath: true, localPath: true },
    });
    repoPath = repo?.storagePath ?? repo?.localPath ?? null;
  } else if (taskTypeAllowsNoRepository(task.type)) {
    // The type says a null repository MAY be a mode; only the task itself says whether it is.
    // An anchored task whose repository was deleted arrives here looking identical — the FK is
    // ON DELETE SET NULL and `cancelOpenTasksForRepo` leaves terminal tasks alone, so a failed
    // anchored task can be retried into this branch and would quietly publish a generic article
    // over an entry someone anchored on purpose. That is the torn state the hard failure below
    // exists for, and the allowlist alone re-admitted it.
    if (!taskWasCreatedRepoLess(task.metadata)) {
      throw new Error(
        `task ${taskId} was anchored to a repository that no longer exists; ` +
          (task.type === 'kb_author'
            ? 're-run it from a new entry to pick another anchor, or author it without one'
            : 'create a new task'),
      );
    }
    // A task type that is ALLOWED to have no repository gets an empty workspace instead of a
    // checkout. `kb_author` writing a cross-project house standard is the case: there is no
    // repo to read, but the CLI still needs a writable working directory.
    //
    // A directory rather than a nullable `repoPath`: the field is `string` on both
    // ResolvedTaskContext and StepContext, so widening it would reach every step in the engine
    // to serve one task type. See ensureTaskScratchWorkspace for the EACCES this also avoids.
    repoPath = await ensureTaskScratchWorkspace(task.userId, task.id);
  }
  if (!repoPath) {
    // Still a hard failure for every other type. A null repositoryId there is a torn state —
    // `tasks.repository_id` is ON DELETE SET NULL — not a mode, and handing a workflow run an
    // empty directory would surface as a baffling agent failure minutes later instead.
    throw new Error(`task ${taskId} has no resolvable repo path`);
  }

  return {
    taskId: task.id,
    userId: task.userId,
    workflowType: task.type as WorkflowType,
    repoPath,
    workspacePath: repoPath,
    cliProviderId: task.cliProviderId,
    ignoreSavedStepClis: task.ignoreSavedStepClis,
    executionPath: (task.executionPath as ExecutionPath | null) ?? null,
    metadata: task.metadata ?? null,
    orchestrationEpoch: task.orchestrationEpoch ?? 0,
    currentStepId: task.currentStepId ?? null,
    currentRound: task.currentRound ?? 0,
    status: task.status,
    completedAt: task.completedAt ?? null,
    ...(await taskTypeRuntimeFor(db, task.type, task.derivedRunPlan)),
    derivedRunPlan: task.derivedRunPlan,
    dataEdgePlan: task.dataEdgePlan,
    executionContract: task.executionContract,
    runListSnapshot: task.runListSnapshot ?? null,
    customSteps: parseCustomSteps(task.customSteps),
    deadAt: task.deadAt ?? null,
  };
}

async function appendEvent(
  db: Database | DbHandle,
  taskId: string,
  taskStepId: string | null,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.insert(schema.taskEvents).values({
    taskId,
    taskStepId,
    eventType,
    payload,
  });
}

/** The pass's name: a Retry clears the row's ended_at and the rerun sets a new one. */
function endedAtOf(row: { endedAt: Date | null }): string | null {
  return row.endedAt?.toISOString() ?? null;
}

/** Appends once per pass (row, type, `endedAt`); auth-volume observations also match
 * epoch plus caller-supplied criteria. A missing `endedAt` never matches. */
async function appendEventOnce(
  db: Database | DbHandle,
  taskId: string,
  taskStepId: string | null,
  eventType: string,
  payload: Record<string, unknown> & { endedAt: string | null },
  extraMatches: readonly SQL[] = [],
): Promise<void> {
  await db.transaction(async (tx) => {
    const [seen] = await tx
      .select({ id: schema.taskEvents.id })
      .from(schema.taskEvents)
      .where(
        and(
          eq(schema.taskEvents.taskId, taskId),
          taskStepId === null
            ? isNull(schema.taskEvents.taskStepId)
            : eq(schema.taskEvents.taskStepId, taskStepId),
          eq(schema.taskEvents.eventType, eventType),
          ...extraMatches,
          sql`${schema.taskEvents.payload} ->> 'endedAt' = ${payload.endedAt}`,
          taskStepId === null
            ? sql`${schema.taskEvents.payload} ->> 'epoch' = ${String(payload.epoch)}`
            : undefined,
        ),
      )
      .limit(1);
    if (!seen) await appendEvent(tx, taskId, taskStepId, eventType, payload);
  });
}

/** Only an admitted task: created drafts still await an explicit Start. */
const STARTABLE_TASK_STATUSES = ['queued'] as const satisfies readonly TaskStatus[];

/** START's claim: the task goes running, pointed at its first step, only while it is still
 *  startable at the epoch START read. The generation marker commits with the claim; false
 *  when anything else holds it and nothing was written. */
async function claimTaskStart(
  db: Database,
  ctx: ResolvedTaskContext,
  first: StepDefinition,
): Promise<boolean> {
  const currentStepIndex = await resolveCurrentStepIndex(
    db,
    ctx.taskId,
    first.metadata.id,
    0,
    computeGlobalStepIndex(first.metadata.workflowType, first.metadata.index),
  );
  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(schema.tasks)
      .set({
        status: 'running',
        // Stamp the FIRST start and never overwrite it, so wall clock accumulates the way work
        // and idle do (the step rows' carried_* survive every reset). handleStartTask runs again
        // on a task-level retry, and re-stamping here restarted the wall clock while work/idle
        // kept every prior run — a task read `wall 44m` against `idle 193h`, and the two could
        // never reconcile.
        startedAt: sql`coalesce(${schema.tasks.startedAt}, now())`,
        // A retry starts from a failed task, whose completedAt markTaskFailed stamped. Preserving
        // started_at makes that stale value load-bearing: wall would freeze at
        // completedAt - startedAt (the api and the task page both end the span at
        // `completedAt ?? now`) instead of ticking. Same clear markTaskRunningWithStep documents.
        completedAt: null,
        currentStepId: first.metadata.id,
        currentStepIndex,
        currentRound: 0,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.tasks.id, ctx.taskId),
          inArray(schema.tasks.status, [...STARTABLE_TASK_STATUSES]),
          eq(schema.tasks.orchestrationEpoch, ctx.orchestrationEpoch),
        ),
      )
      .returning({ id: schema.tasks.id });
    if (claimed === undefined) return false;
    await appendEvent(tx, ctx.taskId, null, 'task.running', {});
    return true;
  });
}

/** current_step_index mirrors the current step's run_seq (buildRunList position — the
 *  run-monotonic order key), NOT step_index (a static per-workflow-type offset that is
 *  not run-monotonic once step families interleave, e.g. an env-replicate prelude spliced
 *  into a workflow). Reads run_seq from the step row; falls back to the caller's static
 *  index only when the row is not yet materialized (advancing to a not-yet-run next step,
 *  whose run_seq is stamped a moment later when it parks — the label is read while parked). */
async function resolveCurrentStepIndex(
  db: Database | DbHandle,
  taskId: string,
  stepId: string,
  round: number,
  fallbackIndex: number,
): Promise<number> {
  const rows = await db
    .select({ runSeq: schema.taskSteps.runSeq })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, stepId),
        eq(schema.taskSteps.round, round),
      ),
    )
    .limit(1);
  return rows[0]?.runSeq ?? fallbackIndex;
}

/** Run a task write that can lift a failed task (no fence, or one that may revive) after the
 *  creation's checks, in one transaction; false when one refused, recorded, or nothing landed.
 *  While the system drains or is in maintenance it throws NewWorkHeld, with nothing written, for a
 *  failed task, and the write of any other never matches one that failed since; it throws
 *  MaintenanceStateUnreadable, with nothing written, when that state cannot be read. */
async function writeReviving(
  db: Database | DbHandle,
  taskId: string,
  stepId: string,
  fence: TaskFence | undefined,
  write: (
    handle: Database | DbHandle,
    held: boolean,
    guardRevival: () => Promise<void>,
  ) => Promise<boolean>,
): Promise<boolean> {
  if (fence && !fence.reviveFailed) return write(db, false, async () => {});
  const refuse = async (reason: string, extra: Record<string, unknown> = {}) => {
    logger.info(
      { taskId, stepId, reason },
      'revive refused: the exclusion on the repository holds',
    );
    await appendEvent(db, taskId, null, 'upgrade.revive_refused', {
      stepId,
      reason,
      ...extra,
    }).catch(() => undefined);
    return false;
  };
  try {
    const refused = await withClaimRevival(db, taskId, async (tx) => {
      const { held } = await admitReopen(tx, taskId);
      const refusal = await refuseRevive(tx, taskId);
      if (refusal) return refusal;
      return (await write(tx, held, () => guardClaimRevival(tx, taskId))) ? null : 'overtaken';
    });
    if (refused === null) return true;
    if (refused === 'overtaken') return false;
    return await refuse(
      refused.reason,
      refused.otherTaskId ? { otherTaskId: refused.otherTaskId } : {},
    );
  } catch (err) {
    if (!isUniqueViolationOf(err, ONE_LIVE_UPGRADE_INDEX)) throw err;
    return refuse('live-upgrade-index');
  }
}

/** Read at the task-write tier, after the step work. Holding the row closes the gap
 * between observing a live task and the status write; only an observed failure needs claims. */
async function guardClaimRevival(handle: DbHandle, taskId: string): Promise<void> {
  // Wait as the following status UPDATE does: an in-flight claim can hold FOR SHARE.
  // Its committed status must be read under this lock before the revival proceeds.
  const [task] = await handle
    .select({ status: schema.tasks.status })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .for('no key update');
  if (task?.status === 'failed') assertClaimRevivalPrepared(taskId);
}

/** Park the task on a step. With a fence, only while it holds, as for markTaskRunningWithStep. */
export async function markTaskWaiting(
  db: Database | DbHandle,
  taskId: string,
  stepId: string,
  stepIndex: number,
  round = 0,
  status: TaskStatus = 'waiting_user',
  fence?: TaskFence,
): Promise<boolean> {
  const currentStepIndex = await resolveCurrentStepIndex(db, taskId, stepId, round, stepIndex);
  return writeReviving(db, taskId, stepId, fence, async (handle, held, guardRevival) => {
    await guardRevival();
    const [parked] = await handle
      .update(schema.tasks)
      .set({
        status,
        currentStepId: stepId,
        currentStepIndex,
        currentRound: round,
        updatedAt: new Date(),
      })
      .where(taskWriteTarget(taskId, fence, held))
      .returning({ id: schema.tasks.id });
    return parked !== undefined;
  });
}

/** Point the running task at a step. With a fence, only while it holds: false when a Retry moved
 *  the task on or a Stop failed it, and nothing was written. A write that can lift a failed
 *  onboarding or upgrade makes the creation's checks under the creation's lock, in the
 *  transaction that writes, and leaves the task failed when one refuses. */
export async function markTaskRunningWithStep(
  db: Database | DbHandle,
  taskId: string,
  stepId: string,
  stepIndex: number,
  round = 0,
  fence?: TaskFence,
): Promise<boolean> {
  const currentStepIndex = await resolveCurrentStepIndex(db, taskId, stepId, round, stepIndex);
  return writeReviving(db, taskId, stepId, fence, async (handle, held, guardRevival) => {
    await guardRevival();
    const [pointed] = await handle
      .update(schema.tasks)
      .set({
        status: 'running',
        currentStepId: stepId,
        currentStepIndex,
        currentRound: round,
        // Clear any stale terminal fields. A worker restart mid-run fails the
        // orphaned step (markTaskFailed), which stamps completedAt + errorMessage
        // and status=failed; the auto-resume then re-enters here to flip back to
        // running. Left unset, the stale completedAt freezes the UI wall clock at
        // failure-minus-start (and kills the live tick, since ticking keys on
        // !completedAt), and the stale errorMessage leaks onto the running task.
        completedAt: null,
        errorMessage: null,
        updatedAt: new Date(),
      })
      // …but never on a CANCELLED or COMPLETED task. Clearing completedAt is what makes this write
      // able to resurrect the dead: a park tick on a cancelled task called this and flipped it back
      // to `running` one poll after the user cancelled, over and over. `failed` stays writable,
      // outside a hold — an answer to a failed task's form legitimately reopens it through here.
      .where(taskWriteTarget(taskId, fence, held))
      .returning({ id: schema.tasks.id });
    return pointed !== undefined;
  });
}

class ParkOvertaken extends Error {}

/** Write a park onto its step row, then point the task at it (or only confirm the job still holds
 *  the task, for a tick whose pointer is right), both under the job's fence and rolled back
 *  together when it no longer holds. A stale advance that parked a row a Retry reset would leave
 *  the park signature the Retry's own advance reads as a live loop, and drops itself behind.
 *  The row first, as a Retry takes rows before the task. `foldRun`, for a step's first park, adds the
 *  run the row holds to its carried_* first (`foldRunIntoCarried`), in the same transaction. */
async function writeFencedPark(
  db: Database | DbHandle,
  ctx: ResolvedTaskContext,
  rowId: string,
  requestedPatch: PgUpdateSetSource<typeof schema.taskSteps>,
  pointer: { stepId: string; stepIndex: number; round: number } | null,
  opts: { foldRun?: boolean; clearIntegrationCause?: boolean } = {},
): Promise<boolean> {
  const fence = { epoch: ctx.orchestrationEpoch };
  try {
    await db.transaction(async (tx) => {
      const patch = { providerWaitProviderId: null, ...requestedPatch };
      if (opts.clearIntegrationCause) {
        // A pending CLI switch resets the envelope without changing the task epoch.
        // Transform the held current value, never the caller's unlocked park snapshot.
        const [held] = await tx
          .select({ integrationWait: schema.taskSteps.integrationWait })
          .from(schema.taskSteps)
          .where(eq(schema.taskSteps.id, rowId))
          .for('no key update');
        if (!held) throw new ParkOvertaken();
        patch.integrationWait = clearIntegrationWaitCause(held.integrationWait);
      }
      if (opts.foldRun) await foldRunIntoCarried(tx, rowId);
      await tx.update(schema.taskSteps).set(patch).where(eq(schema.taskSteps.id, rowId));
      const holds = pointer
        ? await markTaskRunningWithStep(
            tx,
            ctx.taskId,
            pointer.stepId,
            pointer.stepIndex,
            pointer.round,
            fence,
          )
        : (
            await tx
              .select({ id: schema.tasks.id })
              .from(schema.tasks)
              .where(taskWriteTarget(ctx.taskId, fence))
              .for('share')
          ).length > 0;
      if (!holds) throw new ParkOvertaken();
    });
    return true;
  } catch (err) {
    if (err instanceof ParkOvertaken) return false;
    throw err;
  }
}

/** Integration parks share the existing delayed advance and stalled-redrive owner. */
export async function parkForIntegrations(
  db: Database,
  ctx: ResolvedTaskContext,
  stepDef: StepDefinition,
  row: typeof schema.taskSteps.$inferSelect,
  block: IntegrationBlock,
): Promise<boolean> {
  const causes = block.wait.causes
    .map(
      (c) =>
        `${c.requirementId} (${[c.categoryId, c.providerId].filter((id) => id !== null).join(' / ') || 'integration'}): ${c.reason}`,
    )
    .join('; ');
  const message =
    block.kind === 'dead'
      ? `A required integration provider is not installed: ${causes}. Ask an administrator to restore its module and restart the worker.`
      : `Waiting for required integrations: ${causes}. Check Settings → Integrations to reconnect or choose an account; ask an administrator to enable or reactivate its provider. This step resumes automatically when its requirements resolve.`;
  const landed = await db.transaction(async (tx) => {
    // Read after the lock: duplicate blocks must neither fold a park twice nor overwrite
    // a Stop/Skip, a Retry's unmarked pending row, or an invocation dispatched since.
    const [held] = await tx
      .select()
      .from(schema.taskSteps)
      .where(
        and(
          eq(schema.taskSteps.id, row.id),
          or(
            inArray(schema.taskSteps.status, ['running', 'waiting_cli']),
            and(
              eq(schema.taskSteps.status, 'pending'),
              isNotNull(schema.taskSteps.integrationWait),
            ),
          ),
          sql`NOT EXISTS (SELECT 1 FROM ${schema.cliInvocations} WHERE ${schema.cliInvocations.taskStepId} = ${row.id}
        AND ${schema.cliInvocations.endedAt} IS NULL AND ${schema.cliInvocations.supersededAt} IS NULL)`,
        ),
      )
      .for('no key update');
    if (!held) return false;
    const [task] = await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(
        and(
          taskWriteTarget(ctx.taskId, { epoch: ctx.orchestrationEpoch }),
          isNull(schema.tasks.deadAt),
        ),
      )
      .for('share');
    if (!task) return false;
    const already = held.status === 'pending' && held.waitingStartedAt !== null;
    const holds = await writeFencedPark(
      tx,
      ctx,
      held.id,
      {
        status: 'pending',
        integrationWait: { ...block.wait, continuation: true },
        ...(already
          ? {}
          : {
              startedAt: null,
              endedAt: null,
              idleMs: 0,
              userActiveMs: 0,
              waitingStartedAt: new Date(),
            }),
        statusMessage: message,
        updatedAt: new Date(),
      },
      ctx.currentStepId === stepDef.metadata.id && ctx.currentRound === row.round
        ? null
        : { stepId: stepDef.metadata.id, stepIndex: row.stepIndex, round: row.round },
      { foldRun: !already },
    );
    if (!holds) return false;
    if (block.kind === 'dead')
      return markTaskDead(tx, ctx.taskId, message, {
        epoch: ctx.orchestrationEpoch,
        stepId: stepDef.metadata.id,
        round: row.round,
      });
    return true;
  });
  if (!landed) return false;
  if (block.kind === 'dead') {
    await killCliSandboxesForTask(ctx.taskId);
    await resyncAfterTaskEnd(db, ctx.taskId);
  } else {
    await enqueueAdvance(
      ctx.taskId,
      ctx.userId,
      stepDef.metadata.id,
      row.round,
      ctx.orchestrationEpoch,
      { delayMs: 30_000 },
    );
  }
  return true;
}

async function foldRunIntoCarried(tx: DbTx, rowId: string): Promise<void> {
  // Locked by this read and held to commit, so the row is current: the caller's read predates the
  // lock, and a fold from it would overwrite what a peer added to carried_* or idle_ms in between.
  const [held] = await tx
    .select()
    .from(schema.taskSteps)
    .where(eq(schema.taskSteps.id, rowId))
    .for('no key update');
  if (!held) return;
  const fold = computeFoldContribution(held, Date.now());
  await tx
    .update(schema.taskSteps)
    .set({
      carriedWorkMs: held.carriedWorkMs + fold.workMs,
      carriedIdleMs: held.carriedIdleMs + fold.idleMs,
      carriedUserActiveMs: held.carriedUserActiveMs + fold.userActiveMs,
    })
    .where(eq(schema.taskSteps.id, rowId));
}

/** Complete the task, only while the fence of the pass that finished it holds: a Retry that moved
 *  it on owns it, a Stop that failed it stands, and completing it would also reap its workspace. */
export async function markTaskCompleted(
  db: Database,
  taskId: string,
  fence: TaskFence,
): Promise<void> {
  const [completed] = await db
    .update(schema.tasks)
    .set({
      status: 'completed',
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(taskWriteTarget(taskId, fence))
    .returning({ id: schema.tasks.id });
  if (!completed) {
    logger.info(
      { taskId, epoch: fence.epoch },
      'task not completed: a Retry moved it on or a Stop failed it',
    );
    return;
  }
  requestTaskClaimRelease(db, taskId);
  await cleanupTaskContainers(db, taskId, 'completed');
  await maybeUnloadTaskEmbedModel(db, taskId);
  await unloadTaskOllamaCliModels(db, taskId);
  // BOOKKEEPING, and it cannot un-complete the task. The status is already stamped, and a
  // throw here used to reach the queue's catch and call markTaskFailed — turning a finished
  // run into a failed one on a plan-node write, and (because `failed` keeps its recovery
  // surfaces) stranding them on a workspace the reap had already taken. `stampRepositoryOnboarded`
  // was the only one of the three that already swallowed its own errors; the guarantee now
  // covers all of them, stated here rather than left to each function's internals.
  try {
    // Hooked to COMPLETION specifically: cancel and fail write through their own
    // functions, so an abandoned task can never green a plan node.
    await completePlanNodesForTask(db, taskId);
    // Same hook, same reason: only a run that FINISHED may say the repository is onboarded.
    // The four on-disk markers appear at step 07 of 27 and cannot tell a finished run from a
    // cancelled or a live one.
    await stampRepositoryOnboarded(db, taskId);
    // The code-link staleness pass ALSO runs here, not only in 11c-rag-reindex.
    // 11c lives in PLAN_TASKLIST_EXTRA rather than SPINE, so a quick_bugfix task
    // never reaches it, and it is user-skippable on the paths that do — either way
    // a task would finish having changed the very files a plan link points at
    // while the link still claimed to be current. Idempotent (it only touches rows
    // that are not already stale), so the earlier mid-run call stays for its flush.
    await markPlanCodeLinksStale(db, taskId);
  } catch (err) {
    logger.warn({ err, taskId }, 'task completion bookkeeping failed; task stays completed');
  }
  await resyncAfterTaskEnd(db, taskId);
  // PUBLISHED here rather than by each caller. Both of them used to emit this immediately after
  // calling us, which put a fallible insert AFTER the point where completion looked final: a
  // throw there reached the queue's catch and called markTaskFailed, so the reap below had
  // already taken the workspace of a task that ended up `failed` with its recovery surfaces
  // enabled. One place, ahead of the reap, and unable to un-complete the task.
  try {
    await appendEvent(db, taskId, null, 'task.completed', {});
  } catch (err) {
    logger.warn({ err, taskId }, 'task.completed event not recorded; task stays completed');
  }
  // LAST, and now safe from every side: nothing after this point can turn `completed` into
  // `failed`, so both this reap and the summary-triggered one read a settled outcome.
  try {
    await cleanupTaskScratchWorkspace(db, taskId);
  } catch (err) {
    logger.warn({ err, taskId }, 'cleanup-scratch-workspace failed');
  }
}

/** Fail an open task, preserving an existing failure, cancellation or completion. With `epoch`, only while the task is
 *  still at it, as a step's own failure is, and with `statuses` only from one of them; false when
 *  nothing was written. */
export async function markTaskFailed(
  db: Database,
  taskId: string,
  message: string,
  epoch?: number,
  statuses?: readonly TaskStatus[],
): Promise<boolean> {
  if (!(await writeTaskFailed(db, taskId, message, epoch, statuses))) return false;
  await settleFailedTask(db, taskId);
  return true;
}

async function writeTaskFailed(
  db: Database | DbHandle,
  taskId: string,
  message: string,
  epoch?: number,
  statuses?: readonly TaskStatus[],
): Promise<boolean> {
  const [failed] = await db
    .update(schema.tasks)
    .set({
      status: 'failed',
      errorMessage: scrubWorkerErrorPaths(message),
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.tasks.id, taskId),
        // Stop keeps the epoch and may leave the source step done. Preserve its
        // failure stamp: settlement and stop attribution both depend on it.
        notInArray(schema.tasks.status, [...TERMINAL_TASK_STATUSES, 'failed']),
        ...(epoch === undefined ? [] : [eq(schema.tasks.orchestrationEpoch, epoch)]),
        ...(statuses ? [inArray(schema.tasks.status, [...statuses])] : []),
      ),
    )
    .returning({ id: schema.tasks.id });
  return failed !== undefined;
}

export type TaskCancelOutcome = 'cancelled' | 'already_cancelled' | 'completed' | 'gone';

/** Cancel the task, decided under the task row's lock. `completed` is terminal and the cancelled
 *  teardown would remove what a completed task keeps, so it is left as it is. An already-cancelled
 *  task keeps its stamps (no completed_at rewrite, no second epoch bump) but still gets the event
 *  the stalled re-drive paces its retries on. */
export async function markTaskCancelled(db: Database, taskId: string): Promise<TaskCancelOutcome> {
  const outcome = await db.transaction(async (tx) => {
    // Retry can hold DAG rows while waiting for the task. Serialize with it and the
    // executor on the ordered step batch before taking either the task or issue rows.
    await lockStepRows(tx, eq(schema.taskSteps.taskId, taskId));
    const [task] = await tx
      .select({ status: schema.tasks.status, pausedAt: schema.tasks.pausedAt })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .for('no key update');
    if (!task) return 'gone';
    if (task.status === 'completed') return 'completed';
    if (task.status !== 'cancelled') {
      const now = new Date();
      await tx
        .update(schema.tasks)
        .set({
          status: 'cancelled',
          pausedAt: null,
          completedAt: now,
          // Same epoch bump the api's cancelTaskRow makes, for a cancel that starts worker-side
          // (abort): it invalidates every advance-step job still queued for this task, so no park
          // loop can keep re-driving — and resurrecting — a cancelled task.
          orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.tasks.id, taskId));
    }
    // Also heal an older API's cancelled row without restamping completion or cooldown.
    if (task.status === 'cancelled' && task.pausedAt) {
      await tx.update(schema.tasks).set({ pausedAt: null }).where(eq(schema.tasks.id, taskId));
    }
    // The coder outcome has no cancelled value. A skipped resolution records deliberate
    // abandonment and keeps a Retry from treating this as a recoverable coder failure.
    // The API can already have cancelled the task without settling its issues.
    const endedAt = new Date();
    await tx
      .update(schema.taskDagIssues)
      .set({
        outcome: 'failed_unrecoverable',
        resolution: 'skipped',
        reviewStatus: 'skipped',
        errorMessage: 'Task cancelled',
        endedAt,
        updatedAt: endedAt,
      })
      .where(
        and(
          eq(schema.taskDagIssues.taskId, taskId),
          inArray(schema.taskDagIssues.outcome, ['pending', 'running']),
        ),
      );
    await appendEvent(tx, taskId, null, 'task.cancelled', { source: 'worker' });
    return task.status === 'cancelled' ? ('already_cancelled' as const) : ('cancelled' as const);
  });
  if (outcome !== 'gone') requestTaskClaimRelease(db, taskId);
  return outcome;
}

/** With no unresolved id, `unlistedStepId` is a registered step outside the run list. */
export function deadReasonFor(ids: readonly string[], unlistedStepId?: string): string {
  if (ids.length === 0 && unlistedStepId !== undefined) {
    return `the run list does not include the step the task is on: ${unlistedStepId}`;
  }
  return `the run list names ${ids.length === 1 ? 'a step' : 'steps'} this install does not register: ${ids.join(', ')}`;
}

/** Ends and supersedes the open runs matching `runs`; one another transaction holds is skipped, as a Retry takes runs before steps. */
export async function supersedeDeadTaskRuns(tx: DbHandle, runs: SQL | undefined): Promise<void> {
  const open = await tx
    .select({ id: schema.cliInvocations.id })
    .from(schema.cliInvocations)
    .where(
      and(runs, isNull(schema.cliInvocations.endedAt), isNull(schema.cliInvocations.supersededAt)),
    )
    .for('update', { skipLocked: true });
  if (open.length === 0) return;
  const now = new Date();
  await tx
    .update(schema.cliInvocations)
    .set({
      exitCode: 137,
      errorMessage: 'cancelled: the task is dead',
      endedAt: now,
      supersededAt: now,
    })
    .where(
      inArray(
        schema.cliInvocations.id,
        open.map((run) => run.id),
      ),
    );
}

/** Mark the task dead: it is neither failed nor completed, keeps its status and epoch, and tears
 *  nothing down, so a revive finds it as it was. Only while the task is not cancelled or completed,
 *  still at the epoch, and not already dead; false when nothing was written. Every open run of it is
 *  superseded; whoever owns the outermost transaction kills its CLI sandboxes once that commits. */
export async function markTaskDead(
  db: Database | DbHandle,
  taskId: string,
  reason: string,
  fence: {
    epoch: number;
    unresolved?: string[];
    stepId?: string;
    round?: number;
    statuses?: readonly TaskStatus[];
  },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [dead] = await tx
      .update(schema.tasks)
      .set({ deadAt: new Date(), deadReason: reason, updatedAt: new Date() })
      .where(
        and(
          taskWriteTarget(taskId, { epoch: fence.epoch, reviveFailed: true }),
          isNull(schema.tasks.deadAt),
          ...(fence.statuses ? [inArray(schema.tasks.status, [...fence.statuses])] : []),
        ),
      )
      .returning({ id: schema.tasks.id });
    if (!dead) return false;
    await supersedeDeadTaskRuns(tx, eq(schema.cliInvocations.taskId, taskId));
    await appendEvent(tx, taskId, null, TASK_DEAD_EVENT, {
      reason,
      unresolved: fence.unresolved ?? [],
      stepId: fence.stepId ?? null,
      round: fence.round ?? null,
      epoch: fence.epoch,
    });
    logger.warn({ taskId, epoch: fence.epoch, reason }, 'task is dead');
    return true;
  });
}

/** Mark the task dead from a hand-off, while the finished step's row is still the pass's own: a
 *  Retry writes the steps before the epoch, as routableFixLoopTarget's failure does. Records only
 *  the `ids` that do not resolve. */
async function markTaskDeadOnStep(
  db: Database,
  ctx: ResolvedTaskContext,
  rowId: string,
  round: number,
  stepId: string,
  ids: string[],
): Promise<void> {
  const unresolved = ids.filter((id) => !resolveTaskStep(ctx, id));
  const marked = await db.transaction(async (tx) => {
    if (!(await lockOwnedStep(tx, rowId))) return false;
    return markTaskDead(tx, ctx.taskId, deadReasonFor(unresolved, stepId), {
      epoch: ctx.orchestrationEpoch,
      unresolved,
      stepId,
      round,
    });
  });
  if (marked) await killCliSandboxesForTask(ctx.taskId);
  if (marked) await resyncAfterTaskEnd(db, ctx.taskId);
}

/** A job that met an unresolved step marks the task dead under its step row's lock: a Retry resets
 *  the row and moves the epoch in one transaction, so after the lock the epoch fence catches it,
 *  while Skip and Stop leave the row skipped or failed without moving the epoch. */
export async function markTaskDeadFromJob(
  db: Database,
  taskId: string,
  reason: string,
  opts: { epoch: number; unresolved: string[]; stepId?: string; round?: number },
): Promise<void> {
  const [row] = opts.stepId
    ? await db
        .select({ id: schema.taskSteps.id })
        .from(schema.taskSteps)
        .where(
          and(
            eq(schema.taskSteps.taskId, taskId),
            eq(schema.taskSteps.stepId, opts.stepId),
            eq(schema.taskSteps.round, opts.round ?? 0),
          ),
        )
        .limit(1)
    : [];
  if (!row) {
    const marked = await markTaskDead(db, taskId, reason, opts);
    if (marked) await killCliSandboxesForTask(taskId);
    if (marked) await resyncAfterTaskEnd(db, taskId);
    return;
  }
  const marked = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: schema.taskSteps.id })
      .from(schema.taskSteps)
      .where(
        and(
          eq(schema.taskSteps.id, row.id),
          notInArray(schema.taskSteps.status, ['skipped', 'failed']),
        ),
      )
      .for('update');
    if (!locked) return false;
    return markTaskDead(tx, taskId, reason, opts);
  });
  if (marked) await killCliSandboxesForTask(taskId);
  if (marked) await resyncAfterTaskEnd(db, taskId);
}

/** The step a fix round re-enters, or null: after failing the task because it cannot be reached, or,
 *  with `onLost` called first, because the source row or the task was taken. */
async function routableFixLoopTarget(
  db: Database,
  ctx: ResolvedTaskContext,
  sourceRowId: string,
  onLost?: () => Promise<void>,
  onUnroutable?: (tx: DbHandle) => Promise<void>,
): Promise<StepDefinition | null> {
  const resolved = resolveFixLoopTarget({
    taskType: ctx.workflowType,
    fixLoop: ctx.fixLoop,
    runList: await buildRunList(ctx, db),
    registry: stepRegistry,
    executionContract: ctx.executionContract,
  });
  const id = resolved.ok ? resolved.def.metadata.id : null;
  const off = id
    ? ((await moduleDeactivationMessage(db, id)) ?? moduleSchemaFailedMessage(id))
    : null;
  if (resolved.ok && off === null) return resolved.def;
  const reason = resolved.ok
    ? `fix loop target ${id} of task type ${ctx.workflowType} cannot run: ${off}`
    : resolved.reason;
  // Taken under the source row like the hand-off it replaces, as a Retry takes the steps first.
  const failed = await db.transaction(async (tx) => {
    if (!(await lockOwnedStep(tx, sourceRowId))) return false;
    if (!(await writeTaskFailed(tx, ctx.taskId, reason, ctx.orchestrationEpoch))) {
      return false;
    }
    await onUnroutable?.(tx);
    await appendEvent(tx, ctx.taskId, sourceRowId, 'fix_loop.unroutable', {
      reason,
    });
    return true;
  });
  if (failed) await settleFailedTask(db, ctx.taskId);
  else await onLost?.();
  return null;
}

/** What a task that ended failed releases. */
async function settleFailedTask(
  db: Database,
  taskId: string,
  stoppedFailure?: { status: string; completedAt: Date | null },
): Promise<void> {
  requestTaskClaimRelease(db, taskId);
  // Capture the failure before any teardown: a later Stop must keep its own request pending.
  let failure = stoppedFailure;
  if (!failure) {
    try {
      failure = await db.query.tasks.findFirst({
        where: eq(schema.tasks.id, taskId),
        columns: { status: true, completedAt: true },
      });
    } catch (err) {
      // Keep a Stop's request pending for the sweep, but never block failure teardown.
      logger.warn({ err, taskId }, 'failed-task settlement could not capture the failure');
    }
  }
  await cleanupTaskContainers(db, taskId, 'failed');
  await resyncAfterTaskEnd(db, taskId);
  await maybeUnloadTaskEmbedModel(db, taskId);
  await unloadTaskOllamaCliModels(db, taskId);
  // A failed kb_author enrich leaves its global KB entry stuck in 'enriching'; mark
  // it 'failed' so the KB view can show a retry / go-to-task affordance.
  await reconcileKbAuthorEntryOnTaskEnd(db, taskId, 'failed', logger);
  // Resource sections log their failures; the finish marker acknowledges this teardown pass.
  if (failure?.status === 'failed' && failure.completedAt) {
    const failedAt = failure.completedAt.toISOString();
    // An ordinary failed task has no request. Both its pass and the Stop job may settle it;
    // recording their completion is harmless, and cannot acknowledge a different failure.
    try {
      await db.execute(sql`
        insert into ${schema.taskEvents} (task_id, event_type, payload)
        select ${schema.tasks.id}, ${STOP_SETTLE_EVENTS.FINISHED},
               jsonb_build_object('failedAt', ${failedAt}::text)
        from ${schema.tasks}
        where ${schema.tasks.id} = ${taskId}
          and ${schema.tasks.status} = 'failed'
          and ${schema.tasks.completedAt} = ${failedAt}::timestamp
          and exists (select 1 from ${schema.taskEvents}
            where ${schema.taskEvents.taskId} = ${schema.tasks.id}
              and ${schema.taskEvents.eventType} = ${STOP_SETTLE_EVENTS.REQUESTED}
              and ${schema.taskEvents.payload}->>'failedAt' = ${failedAt})
          and not exists (select 1 from ${schema.taskEvents}
            where ${schema.taskEvents.taskId} = ${schema.tasks.id}
              and ${schema.taskEvents.eventType} = ${STOP_SETTLE_EVENTS.FINISHED}
              and ${schema.taskEvents.payload}->>'failedAt' = ${failedAt})
      `);
    } catch (err) {
      logger.warn({ err, taskId }, 'Stop settlement finish not recorded; request stays pending');
    }
  }
}

/** After a task reaches a terminal state, evict its RAG embedding model from
 *  Ollama so the GPU is freed — but only when it is still resident AND no other
 *  live task uses the SAME (url, model). The resolve + residency + live-task gate
 *  lives in @haive/shared/rag (shared with the worker-boot reconciler and the API
 *  global-KB release endpoint, which targets only the global-KB model). Best-effort
 *  and self-contained: never throws, so it cannot break the terminal transition.
 *  Repo-RAG cleanup has boot reconciliation and the 30-minute keep_alive as backstops;
 *  the global-KB model has its own lifecycle. */
async function maybeUnloadTaskEmbedModel(db: Database, taskId: string): Promise<void> {
  try {
    const target = await resolveTaskEmbedTarget(db, taskId);
    if (!target) return;
    const status = await releaseEmbedModelIfUnused(db, {
      url: target.url,
      model: target.model,
      settlingTaskId: taskId,
    });
    logger.info({ taskId, model: target.model, status }, 'ollama embed model release');
  } catch (err) {
    logger.warn({ err, taskId }, 'ollama embed model unload failed');
  }
}

/** Worker-boot recovery for the embed-model unload. A cancel/complete/fail can die
 *  mid-transition (worker crash, redeploy, tsx-watch restart) AFTER marking the
 *  task terminal but BEFORE `maybeUnloadTaskEmbedModel` runs, leaving the model
 *  pinned on its last keep_alive (the bug that motivated this). On boot, reconcile
 *  residency to intent: for every Ollama endpoint Haive knows (global-KB settings +
 *  the distinct repo-RAG 04-tooling targets), evict each resident embed model that
 *  no live task needs. The global-KB model is kept while a global-KB sync is in
 *  flight. Idempotent + best-effort; never throws, so it cannot block boot. */
export async function reconcileEmbedModelResidency(db: Database): Promise<void> {
  try {
    const settings = await resolveGlobalKbSettings();
    const globalKbUrl = settings.enabled ? settings.ollamaUrl : null;
    const globalKbModel = settings.enabled ? settings.embedModel : null;

    // Distinct repo-RAG (url, model) targets ever configured — realistically one.
    const rows = (await db.execute(sql`
      SELECT DISTINCT
        output->'tooling'->>'ollamaUrl' AS url,
        output->'tooling'->>'embeddingModel' AS model
      FROM task_steps
      WHERE step_id = '04-tooling-infrastructure'
        AND output->'tooling'->>'ollamaUrl' IS NOT NULL
        AND output->'tooling'->>'embeddingModel' IS NOT NULL
    `)) as unknown as Array<{ url: string; model: string }>;

    const byUrl = new Map<string, Set<string>>();
    const add = (url: string | null, model: string | null): void => {
      if (!url || !model) return;
      if (!byUrl.has(url)) byUrl.set(url, new Set());
      byUrl.get(url)!.add(model);
    };
    for (const r of rows) add(r.url, r.model);
    add(globalKbUrl, globalKbModel);
    if (byUrl.size === 0) return;

    // An in-flight global-KB sync legitimately keeps the global-KB model resident.
    const kbQueue = new Queue(QUEUE_NAMES.GLOBAL_KB_SYNC, { connection: getBullRedis() });
    let kbSyncActive = 0;
    try {
      kbSyncActive = (await kbQueue.getActiveCount()) + (await kbQueue.getWaitingCount());
    } finally {
      await kbQueue.close().catch(() => {});
    }

    let unloaded = 0;
    for (const [url, models] of byUrl) {
      const resident = await listResidentOllamaModels(url);
      if (!resident) continue; // unreachable, or nothing loaded
      for (const model of models) {
        if (!resident.includes(model)) continue;
        const alsoInUse = kbSyncActive > 0 && url === globalKbUrl && model === globalKbModel;
        const status = await releaseEmbedModelIfUnused(db, { url, model, alsoInUse });
        if (status === 'unloaded') unloaded += 1;
      }
    }
    logger.info(
      { endpoints: byUrl.size, kbSyncActive, unloaded },
      'embed-model residency reconciled on boot',
    );
  } catch (err) {
    logger.warn({ err }, 'embed-model residency reconciliation on boot failed');
  }
}

export type ContainerCleanupRunner = (db: Database, taskId: string) => Promise<number>;

let containerCleanupRunner: ContainerCleanupRunner | null = null;

export function setContainerCleanupRunner(runner: ContainerCleanupRunner | null): void {
  containerCleanupRunner = runner;
}

/** True unless the worktree is known to hold nothing uncommitted: a missing record or an unreadable status keeps it. */
async function worktreeMayHoldWork(worktreePath: string | null, taskId: string): Promise<boolean> {
  if (!worktreePath) return true;
  const held = await readUncommittedChanges(worktreePath, 0);
  if (held !== null && held.count === 0) return false;
  logger.warn(
    { taskId, worktreePath, uncommitted: held?.count ?? null },
    'worktree kept on completion: uncommitted changes or unreadable status',
  );
  return true;
}

/** The completion policy shared by removal and its deferred-cleanup event. */
async function completionWorktreeCleanup(
  db: Database,
  taskId: string,
): Promise<{ removeWorktree: boolean; worktreePath: string | null }> {
  const completed =
    (await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { type: true, runListSnapshot: true, worktreePath: true },
    })) ?? null;

  // run_app has no 12-worktree-cleanup, so its Finish would otherwise leak the
  // worktree; workflow completion still defers to step 12 (whose `keep` choice must
  // be respected). A custom type that sets a worktree up and has no step 12 leaks it
  // the same way, but unlike run_app it is only reaped while clean. On 'failed' the
  // runtime is kept for recovery, so a later cancel reaps it then.
  const runList = completed?.runListSnapshot ?? [];
  const customWithoutCleanup =
    completed !== null &&
    completed.type !== 'run_app' &&
    completed.type !== 'workflow' &&
    runList.includes('01-worktree-setup') &&
    !runList.includes('12-worktree-cleanup') &&
    !runList.includes('12-no-change-cleanup');
  let removeWorktree = completed?.type === 'run_app';
  if (customWithoutCleanup) {
    removeWorktree = !(await worktreeMayHoldWork(completed?.worktreePath ?? null, taskId));
  }
  return { removeWorktree, worktreePath: completed?.worktreePath ?? null };
}

/** The worktree half of task cleanup, split out so its decision is testable without docker. */
export async function releaseTaskWorktree(
  db: Database,
  taskId: string,
  reason: 'completed' | 'failed' | 'cancelled',
  staged = false,
): Promise<void> {
  if (reason === 'failed') return;
  await releaseDagWorktrees(db, taskId, reason).catch((err: unknown) => {
    logger.warn({ taskId, reason, ...safeErrorDetails(err) }, 'DAG worktree cleanup failed');
  });
  if (!staged) await releaseIntegrationWorktree(db, taskId, reason);
}

async function releaseIntegrationWorktree(
  db: Database,
  taskId: string,
  reason: 'completed' | 'cancelled',
) {
  if (reason === 'cancelled' || (await completionWorktreeCleanup(db, taskId)).removeWorktree) {
    try {
      const wt = await removeTaskWorktree(db, taskId);
      if (wt.removed) {
        await appendEvent(db, taskId, null, 'worktree.removed', {
          reason,
          worktreePath: wt.worktreePath,
          method: wt.method,
          branch: wt.branch,
          branchDeleted: wt.branchDeleted,
        });
      } else if (wt.cause === 'submodule_history' || wt.cause === 'locked') {
        await appendEvent(db, taskId, null, 'worktree.cleanup_deferred', {
          reason: wt.cause,
          ...(wt.cause === 'locked' ? { message: wt.error } : {}),
          taskEndReason: reason,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          removed: false,
          branchDeleted: false,
        });
      } else if (wt.error) {
        logger.warn(
          { taskId, reason, worktreePath: wt.worktreePath, ...wt.details },
          'worktree removal failed',
        );
      }
    } catch (err) {
      if (err instanceof WorktreeRefusalWriteError) throw err;
      logger.warn({ taskId, reason, ...safeErrorDetails(err) }, 'cleanup-task-worktree failed');
    }
  }
}

const RESTORE_CLEANUP = 'cleanup-discarded-restore';
type RestoreCleanup = TaskJobPayload & { receiptId: string };

export async function enqueueRestoreCleanup(data: RestoreCleanup) {
  await getTaskQueue().add(RESTORE_CLEANUP, data, {
    jobId: 'cleanup-restore-' + data.receiptId,
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: true,
    removeOnFail: true,
  });
}

async function cleanupDiscardedRestore(db: Database, data: RestoreCleanup) {
  const { taskId, userId, receiptId } = data;
  // The job may arrive before the discard commits. Wait for the writer and
  // reject an orphaned enqueue after rollback or a superseded receipt.
  const reason = await db.transaction(async (tx) => {
    const [task] = await tx
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)))
      .for('share');
    if (!task || (task.status !== 'cancelled' && task.status !== 'completed')) return;
    const latest = await latestRestoreEvent(tx, taskId);
    if (latest?.id !== receiptId || latest.payload?.outcome !== 'discard_rename') return;
    return task.status;
  });
  if (!reason) return;
  // Days may have passed since the task ended: a later task may have adopted the directory.
  const tree = await resolveTaskWorktreeForRemoval(db, taskId);
  if (tree) {
    const sharer = await findDeferredCleanupSharer(db, {
      worktreePath: tree.worktreePath,
      taskId,
      repositoryId: tree.repositoryId,
      branchName: tree.branch,
    });
    if (sharer) {
      logger.warn(
        { taskId, worktreePath: tree.worktreePath, sharerTaskId: sharer.id },
        'deferred worktree cleanup skipped: another task records the same worktree',
      );
      return;
    }
  }
  if ((await listCliSandboxesForTask(taskId))?.length !== 0)
    throw new Error('Cannot verify sandbox teardown for worktree cleanup.');
  await reapTaskTerminals(db, taskId);
  if (reason === 'cancelled') await releaseCancelledWorktree(db, taskId);
  else await releaseIntegrationWorktree(db, taskId, reason);
}

export const TASK_TERMINAL_REAP_ATTEMPTS = 3;
export const TASK_TERMINAL_REAP_RETRY_MS = 250;

/** Each attempt uses the finite client: the reap holds a task-row settlement lock. */
export async function reapTaskTerminals(
  db: Database,
  taskId: string,
  tuning: { attempts?: number; retryMs?: number } = {},
): Promise<number> {
  const attempts = tuning.attempts ?? TASK_TERMINAL_REAP_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await reapAllSessionsForTask(getRedis(), new Docker(), taskId, db);
    } catch (err) {
      if (
        attempt >= attempts ||
        (err as { code?: unknown } | null)?.code !== REDIS_UNAVAILABLE_CODE
      )
        throw err;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, tuning.retryMs ?? TASK_TERMINAL_REAP_RETRY_MS),
      );
    }
  }
}

async function cleanupTaskContainers(
  db: Database,
  taskId: string,
  reason: 'completed' | 'failed' | 'cancelled',
): Promise<void> {
  let teardownFailure:
    | {
        error: unknown;
        reason: 'editor_teardown_failed' | 'runner_teardown_failed' | 'terminal_reap_failed';
      }
    | undefined;
  if (reason === 'cancelled') {
    try {
      const [replays, others] = await Promise.all([
        cancelTaskReplays(taskId),
        killSandboxContainersByTaskLabel(taskId),
      ]);
      const killed = replays + others;
      if (killed > 0) {
        await appendEvent(db, taskId, null, 'sandbox_containers.killed', { reason, count: killed });
      }
    } catch (err) {
      logger.warn({ err, taskId, reason }, 'kill-sandbox-containers failed');
    }
  }

  try {
    let destroyed = 0;
    if (containerCleanupRunner) {
      destroyed = await containerCleanupRunner(db, taskId);
    } else {
      destroyed = await defaultContainerCleanup(db, taskId);
    }
    if (destroyed > 0) {
      await appendEvent(db, taskId, null, 'containers.destroyed', {
        reason,
        count: destroyed,
      });
    }
  } catch (err) {
    logger.warn({ err, taskId, reason }, 'cleanup-task-containers failed');
  }

  // Per-task DDEV nested-Docker runners. Keep them alive on 'failed' so recovery
  // (retry / retry-with-AI / skip) can act on the SAME env + already-imported DB;
  // tear down only on a definitive end (completed / cancelled, incl. abort which
  // cancels). `-v` drops the runner's anon /var/lib/docker volume too.
  if (reason !== 'failed') {
    let runnersRemoved = false;
    try {
      const killed = await killTaskDdevRunners(taskId);
      runnersRemoved = true;
      if (killed > 0) {
        await appendEvent(db, taskId, null, 'ddev_runners.destroyed', { reason, count: killed });
      }
    } catch (err) {
      logger.warn({ err, taskId, reason }, 'cleanup-ddev-runners failed');
      teardownFailure ??= { error: err, reason: 'runner_teardown_failed' };
    }
    // Only once the runners are confirmed gone: one left behind may still be writing a snapshot.
    if (runnersRemoved) {
      try {
        const count = await pruneTaskAccessSnapshots(db, taskId);
        if (count > 0) {
          await appendEvent(db, taskId, null, 'ddev_access_snapshots.pruned', { reason, count });
        }
      } catch (err) {
        logger.warn({ err, taskId, reason }, 'prune-ddev-access-snapshots failed');
      }
    } else {
      logger.warn({ taskId, reason }, 'ddev runner removal not confirmed, access snapshots kept');
    }
    // Per-task app-runners (non-DDEV runtime). Same keep-alive-on-'failed'
    // semantics as the DDEV runner so recovery can reuse the running app.
    try {
      const killedApps = await killTaskAppRunners(taskId);
      if (killedApps > 0) {
        await appendEvent(db, taskId, null, 'app_runners.destroyed', { reason, count: killedApps });
      }
    } catch (err) {
      logger.warn({ err, taskId, reason }, 'cleanup-app-runners failed');
      teardownFailure ??= { error: err, reason: 'runner_teardown_failed' };
    }
    // Per-task browser IDE (code-server). Keep on 'failed' like the runtimes so the
    // user can still inspect/edit after a failure; tear down (container + per-task
    // user-data volume) and drop the session entry on a definitive end.
    try {
      const killedIde = await killTaskIdeContainers(taskId, db, { requireRemoval: true });
      await getRedis()
        .del(ideSessionKey(taskId))
        .catch(() => undefined);
      if (killedIde > 0) {
        await appendEvent(db, taskId, null, 'ide_containers.destroyed', {
          reason,
          count: killedIde,
        });
      }
    } catch (err) {
      logger.warn({ err, taskId, reason }, 'cleanup-ide-containers failed');
      teardownFailure ??= { error: err, reason: 'editor_teardown_failed' };
    }
  }

  // Capture any credential the in-task CLI refreshed BEFORE the task volume that holds it
  // is destroyed below. codex rotates its OAuth tokens single-use, so without this the
  // user volume keeps the token the task already consumed — which kills the usage meter
  // (the poller reads the user volume) and hands the next task a dead refresh token.
  let retainTaskCopy = true;
  try {
    const sync = await syncRefreshedAuthToUserVolumes(db, taskId);
    retainTaskCopy = sync?.retainTaskCopy ?? false;
  } catch (err) {
    logger.warn({ err, taskId, reason }, 'sync-refreshed-auth-to-user-volumes failed');
  }

  try {
    const volumes = retainTaskCopy ? null : await findTaskAuthVolumes(taskId);
    if (volumes)
      await withTaskSettlementTransaction(db, async (tx, signal) => {
        await setTaskSettlementTimeout(tx);
        const [task] = await tx
          .select({
            id: schema.tasks.id,
            completedAt: schema.tasks.completedAt,
            epoch: schema.tasks.orchestrationEpoch,
          })
          .from(schema.tasks)
          .where(taskWriteTarget(taskId, { settled: true }))
          .for('no key update');
        if (!task) return;
        // Retry writes this row last. Hold it through removal and cache invalidation;
        // no step/run row or repository lock is acquired inside this section.
        try {
          const { removed, failed } = await cleanupTaskAuthVolumes(
            taskId,
            undefined,
            volumes,
            signal,
          );
          if (removed.length > 0 || failed.length > 0) {
            await appendEventOnce(
              tx,
              taskId,
              null,
              'auth_volumes.destroyed',
              {
                endedAt: task.completedAt?.toISOString() ?? null,
                epoch: String(task.epoch),
                reason,
                removed: removed.length,
                failed: failed.length,
              },
              [
                sql`${schema.taskEvents.payload} ->> 'removed' = ${String(removed.length)}`,
                sql`${schema.taskEvents.payload} ->> 'failed' = ${String(failed.length)}`,
              ],
            );
          }
        } finally {
          if (!signal.aborted) clearTaskAuthPreparationState(taskId);
        }
      });
  } catch (err) {
    logger.warn({ err, taskId, reason }, 'cleanup-task-auth-volumes failed');
  }

  // The empty workspace a repo-less task ran in. Reaped here and not in the worktree branch
  // below because it is NOT a worktree — no step owns it, nothing else sweeps it, and it sits
  // on the shared repos volume where a leak would accumulate one directory per task. Defers to
  // the last step summary when one is still in flight; see cleanupTaskScratchWorkspace.
  //
  // NOT reaped here. `cleanupTaskScratchWorkspace` refuses any task that is not settled, and at
  // this point a COMPLETING task has its status stamped but still has fallible bookkeeping to
  // run — a throw there turns it `failed`, whose recovery surfaces need the workspace. The call
  // lives at the end of markTaskCompleted and on the cancel path instead.

  // Reap the env template + image ONLY on cancel. cleanupTaskEnvImage deletes the
  // env_templates ROW (not just the docker image), and that row is a reusable
  // deliverable: env-replicate builds it (status ready + built image) for later tasks
  // to reuse via tasks.env_template_id. Reaping on completion deleted a freshly built
  // template before anything could reuse it — and env-replicate runs as the prelude of
  // a 'workflow' task, so it cannot be told apart by task type. Reaping genuinely
  // leaked per-task build images on completion needs a separate path that does not
  // drop the reusable row.
  if (reason === 'cancelled') {
    try {
      await cleanupTaskEnvImage(db, taskId, reason);
    } catch (err) {
      logger.warn({ err, taskId, reason }, 'cleanup-task-env-image failed');
    }
  }

  // Force-tear-down any open interactive terminal sessions for this task. The WS
  // owner sees its out-channel close as the container is removed here. Runs on
  // 'failed' too, which does NOT disable the tab (the shell stays reachable there
  // for recovery) — it only drops the live tmux session, and the next attach
  // rebuilds a container via ensureShellContainer.
  try {
    const reaped = await reapTaskTerminals(db, taskId);
    if (reaped > 0) {
      await appendEvent(db, taskId, null, 'terminal_sessions.destroyed', {
        reason,
        count: reaped,
      });
    }
  } catch (err) {
    logger.warn({ err, taskId, reason }, 'cleanup-terminal-sessions failed; keeping worktree');
    teardownFailure ??= { error: err, reason: 'terminal_reap_failed' };
  }

  if (teardownFailure) {
    if (reason === 'cancelled') throw teardownFailure.error;
    if (reason === 'completed') {
      // Completion has no teardown redrive. Activity exposes a structural retained-tree event.
      try {
        const decision = await completionWorktreeCleanup(db, taskId);
        if (decision.removeWorktree && decision.worktreePath)
          await appendEvent(db, taskId, null, 'worktree.cleanup_deferred', {
            reason: teardownFailure.reason,
            taskEndReason: reason,
            worktreePath: decision.worktreePath,
          });
      } catch (eventError) {
        logger.error({ err: eventError, taskId }, 'retained worktree event not recorded');
      }
    }
    return;
  }

  // After the reap, so no live shell can write into the tree between the clean check and removal.
  // Cancel also waits for the sandbox listing before releasing a running coder's directory.
  if (reason === 'completed') await releaseTaskWorktree(db, taskId, reason);
}

async function releaseCancelledWorktree(db: Database, taskId: string) {
  // A staged tree looks absent at the original path. Ordinary removal would
  // prune its registration and could delete its branch before the staged check.
  const kept = await discardNoChangeCleanupDirectories(db, taskId);
  if (kept) logger.warn({ taskId }, kept.message);
  else await releaseIntegrationWorktree(db, taskId, 'cancelled');
}

async function cleanupTaskEnvImage(
  db: Database,
  taskId: string,
  reason: 'completed' | 'failed' | 'cancelled',
): Promise<void> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { envTemplateId: true },
  });
  const envTemplateId = task?.envTemplateId;
  if (!envTemplateId) return;

  const others = await db
    .select({ id: schema.tasks.id, status: schema.tasks.status })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.envTemplateId, envTemplateId), ne(schema.tasks.id, taskId)));
  // A failed sibling can retry. A completed sibling keeps its template for reuse
  // by later tasks. Deleting the shared row would clear both links (ON DELETE
  // SET NULL). Only a cancelled sibling releases its pin during teardown.
  const stillLive = others.some((t) => pinsEnvTemplate(t.status));
  if (stillLive) return;

  const tpl = await db.query.envTemplates.findFirst({
    where: eq(schema.envTemplates.id, envTemplateId),
    columns: { imageTag: true },
  });
  if (!tpl?.imageTag) {
    await db.delete(schema.envTemplates).where(eq(schema.envTemplates.id, envTemplateId));
    return;
  }

  const result = await defaultDockerRunner.remove(tpl.imageTag);
  if (!result.ok) {
    logger.warn(
      {
        taskId,
        cleanupReason: reason,
        imageTag: tpl.imageTag,
        envTemplateId,
        ...toolFailureDetails(result),
      },
      'env image removal failed',
    );
    return;
  }

  await db.delete(schema.envTemplates).where(eq(schema.envTemplates.id, envTemplateId));
  await appendEvent(db, taskId, null, 'env_image.destroyed', {
    reason,
    imageTag: tpl.imageTag,
    envTemplateId,
  });
}

export async function killSandboxContainersByTaskLabel(taskId: string): Promise<number> {
  const { stdout: list, cause } = await listContainerBatch([
    '--filter',
    `label=haive.task.id=${taskId}`,
    '--format',
    `{{.ID}}\t{{.Label "${INSTALL_LABEL}"}}\t{{.Label "haive.ddev"}}\t{{.Label "${APP_RUNNER_LABEL}"}}\t{{.Label "${IDE_RUNNER_LABEL}"}}\t{{.Names}}\t${REPLAY_MARKER}`,
  ]);
  if (list === null) {
    logger.warn({ taskId, cause }, 'cancel container listing failed');
    return 0;
  }
  const ids: string[] = [];
  const ddevIds: string[] = [];
  const runtimeNames: string[] = [];
  for (const line of list.split('\n')) {
    const [id, install, ddev, app, ide, name, replay] = line.split('\t');
    if (!id || replay) continue;
    // The task label is daemon-global. Runners need DB proof for a legacy container;
    // CLI sandboxes retain the default install's existing unlabeled compatibility rule.
    const owned =
      ddev || app || ide ? await ownsTaskRunner(id, install, taskId) : ownsLabelValue(install);
    if (!owned) continue;
    (ddev ? ddevIds : ids).push(id);
    if ((ddev || app) && name) runtimeNames.push(name);
  }
  // Cancel discards DDEV. Include its anonymous store here because dedicated cleanup
  // can only remove volumes for containers that survived this first pass.
  const [removed, removedDdev] = await Promise.all([remove(ids, false), remove(ddevIds, true)]);
  // The dedicated task-end sweeps may now find nothing. Check each name independently
  // because a batch can succeed only in part, or a successor can already own the name.
  await Promise.all(runtimeNames.map((name) => cleanupAbsentRunner(name)));
  return removed + removedDdev;

  async function remove(targets: string[], volumes: boolean): Promise<number> {
    if (!targets.length) return 0;
    // A DDEV runner's nested Docker store is slow to tear down.
    const { removed, unconfirmedIds, cause } = await removeContainerBatch(targets, {
      volumes,
      timeoutMs: volumes ? 90_000 : 30_000,
    });
    if (cause !== null)
      logger.warn({ taskId, unconfirmedIds, cause }, 'cancel container removal failed');
    return removed;
  }
}

async function defaultContainerCleanup(db: Database, taskId: string): Promise<number> {
  const manager = new ContainerManager({ db });
  const rows = await manager.getByTask(taskId);
  let destroyed = 0;
  for (const row of rows) {
    if (row.status === 'destroyed') continue;
    try {
      await manager.destroy(row.id, { force: true });
      destroyed += 1;
    } catch (err) {
      logger.warn({ err, containerId: row.id, taskId }, 'container destroy failed');
    }
  }
  return destroyed;
}

/** Poll interval for a step parked on the runtime-admission pre-check (no free runtime slot).
 *  The delayed advance re-checks admission; matches the in-process gate's repump cadence. */
const RUNTIME_PARK_POLL_MS = 15_000;

/** Poll interval for a step held on a disabled CLI provider. Like the pause hold it waits on a
 *  person, here enabling the provider in settings or switching the step's CLI. */
const PROVIDER_HOLD_POLL_MS = 30_000;

/** Poll interval for a module step waiting on its module's schema setup on this worker. */
const MODULE_SCHEMA_POLL_MS = 5_000;

export async function enqueueAdvance(
  taskId: string,
  userId: string,
  stepId: string,
  round = 0,
  epoch?: number,
  opts?: { delayMs?: number; deduplicate?: boolean; claimWaitId?: string },
): Promise<void> {
  const queue = getTaskQueue();
  if (opts?.claimWaitId)
    return enqueueClaimParkPoll(
      queue,
      opts.claimWaitId,
      { taskId, userId, stepId, round, epoch },
      opts.delayMs,
    );
  await queue.add(
    TASK_JOB_NAMES.ADVANCE_STEP,
    { taskId, userId, stepId, round, epoch },
    {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 100,
      ...(opts?.delayMs ? { delay: opts.delayMs } : {}),
      ...(opts?.deduplicate
        ? { deduplication: { id: `advance-${taskId}-${stepId}-${round}-${epoch}` } }
        : {}),
    },
  );
}

/** The advance of a recovery re-drive (the stalled sweep, boot recovery, a dead task's revival):
 *  each bumped the epoch for this one enqueue, so the id belongs to it alone, and an add retried
 *  after the first one was lost on the way back collapses onto that job instead of queueing a
 *  second. BullMQ frees a deduplication id when its job completes, fails or is removed. A plain
 *  jobId would not: the completed job is kept (removeOnComplete) and an add of its id is dropped
 *  silently. Not for a park tick, a continuation or a hand-off, which share one epoch: a successor
 *  added while its predecessor is active would collapse onto it and end the chain. */
export const enqueueRedrive = (
  taskId: string,
  userId: string,
  stepId: string,
  round: number,
  epoch: number,
): Promise<void> => enqueueAdvance(taskId, userId, stepId, round, epoch, { deduplicate: true });

/** Queue a START as the api's task routes do; the claim makes a duplicate one a no-op. */
export async function enqueueStart(taskId: string, userId: string): Promise<void> {
  await getTaskQueue().add(
    TASK_JOB_NAMES.START,
    { taskId, userId },
    {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    },
  );
}

/** Queue a CANCEL as the api's cancel routes do; the teardown is idempotent. */
export async function enqueueCancel(taskId: string, userId: string): Promise<void> {
  await getTaskQueue().add(
    TASK_JOB_NAMES.CANCEL,
    { taskId, userId },
    { deduplication: { id: `cancel-${taskId}` }, removeOnComplete: 50, removeOnFail: 50 },
  );
}

/** Same live-job deduplication id and retries as the api's original Stop enqueue. */
export async function enqueueStopSettle(
  taskId: string,
  userId: string,
  failedAt: string,
): Promise<void> {
  const payload: StopSettlePayload = { taskId, userId, failedAt };
  await getTaskQueue().add(TASK_JOB_NAMES.SETTLE_STOPPED, payload, {
    deduplication: { id: `stop-settle-${taskId}-${Date.parse(failedAt)}` },
    attempts: 3,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: 50,
    removeOnFail: 50,
  });
}

/** Queue a deleted repository's cleanup again, as the api's delete does; both handlers are idempotent. */
export async function enqueueRepoCleanup(
  kind: 'rag' | 'resources',
  payload: RepoRagCleanupPayload | RepoResourceCleanupPayload,
  jobId: string,
): Promise<void> {
  const queue = getTaskQueue() as unknown as Queue<
    RepoRagCleanupPayload | RepoResourceCleanupPayload
  >;
  await queue.add(
    kind === 'rag' ? TASK_JOB_NAMES.CLEANUP_REPO_RAG : TASK_JOB_NAMES.CLEANUP_REPO_RESOURCES,
    payload,
    kind === 'rag'
      ? {
          jobId,
          removeOnComplete: 50,
          removeOnFail: 50,
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
        }
      : { jobId, removeOnComplete: 50, removeOnFail: 50 },
  );
}

async function loadProviders(
  db: Database | DbHandle,
  userId: string,
): Promise<CliProviderRecord[]> {
  const rows = await db
    .select()
    .from(schema.cliProviders)
    .where(eq(schema.cliProviders.userId, userId));
  return rows;
}

// The preview and the refreshed field must describe the same step whose providers we check.
async function fixRoundOptions(
  db: Database | DbHandle,
  ctx: ResolvedTaskContext,
  round: number,
  target = fixRoundTargetDef(ctx.executionContract, stepRegistry),
) {
  return {
    round,
    targetTitle: target?.metadata.title,
    providers: await fixRoundOptionProviders(
      db,
      ctx.userId,
      ctx.taskId,
      await loadProviders(db, ctx.userId),
      target,
    ),
  };
}

/** Provider directory used by the start-time persona check, after the composed saved-pick skip. */
export async function personaProviderNameFor(
  db: Database,
  ctx: ResolvedTaskContext,
  stepId: string,
  providers: CliProviderRecord[],
) {
  const { cliProviderId, savedPreference } = await resolvePreferredCli(
    db,
    ctx.userId,
    stepId,
    ctx.cliProviderId,
    providers,
    'default',
    ctx.taskId,
    ctx.ignoreSavedStepClis,
  );
  const { composedProviderIds } = await lspDispatchState(db, ctx.taskId, [], false);
  const preferred = resolvePreferredProvider({
    providers,
    preferredProviderId: cliProviderId,
    savedPreference,
    composedLspProviderIds: composedProviderIds,
  });
  if (preferred.kind !== 'use') return null;
  const selected = providers.find((p) => p.id === preferred.providerId);
  if (selected && !cliAdapterRegistry.has(selected.name)) return null;
  const museAllowed =
    !providers.some((p) => p.name === 'muse-code') ||
    (await canUseMuseCode(ctx.userId, (key) => configService.getFresh(key)));
  if (selected?.name === 'muse-code' && !museAllowed) return null;
  providers = providers.filter((p) => p.name !== 'muse-code' || museAllowed);
  const allowed = composedLspAllowedSet(providers, composedProviderIds);
  const needsVision = ctx.customSteps?.[stepId]?.capabilities.includes('vision') === true;
  const first = dispatchCandidates(
    providers.filter((p) => !allowed || allowed.has(p.id)),
    preferred.providerId,
    { needsVision },
  ).next();
  return first.done ? null : first.value.provider.name;
}

/** The hold message for a fresh step whose resolved CLI is a listed provider that is switched
 *  off, else null. The provider is the one the dispatcher would run, so a saved pick the composed
 *  lock skips is not it. Only a step that dispatches a CLI or reads the default one is asked, and
 *  a step that will only skip is never held. */
export async function providerHoldFor(
  db: Database,
  ctx: ResolvedTaskContext,
  stepDef: StepDefinition,
  round: number,
  runIdx: number,
): Promise<{ message: string; providerId: string } | null> {
  if (!dispatchesCli(stepDef) && stepDef.metadata.providerSensitive !== true) return null;
  const providers = await loadProviders(db, ctx.userId);
  const { cliProviderId, savedPreference } = await resolvePreferredCli(
    db,
    ctx.userId,
    stepDef.metadata.id,
    ctx.cliProviderId,
    providers,
    'default',
    ctx.taskId,
    ctx.ignoreSavedStepClis,
    round,
  ).catch(async (err: unknown) => {
    // The round's chosen CLI went away after the gate. The task fails on this refusal, so
    // its row must exist first: Retry re-runs the step at this round only when it finds one,
    // and otherwise replays the task from START.
    if (err instanceof FixRoundCliUnavailable)
      await upsertRow(db, ctx.taskId, stepDef, round, runIdx >= 0 ? runIdx : undefined);
    throw err;
  });
  // Only a saved pick can be skipped by the composed lock, so only then is the lock's set read.
  const preferred = resolvePreferredProvider({
    providers,
    preferredProviderId: cliProviderId,
    savedPreference,
    composedLspProviderIds: savedPreference
      ? (await lspDispatchState(db, ctx.taskId, [], false)).composedProviderIds
      : null,
  });
  const held = preferred.kind === 'disabled' ? preferred.provider.id : null;
  const message = providerHoldMessage(providers, held);
  if (message === null) return null;
  const skips = await willSkipBeforeAdmission(
    { ...ctx, db, stepDef, round, providers },
    await upsertRow(db, ctx.taskId, stepDef, round, runIdx >= 0 ? runIdx : undefined),
  );
  return skips || !held ? null : { message, providerId: held };
}

const workerDeps: WorkerDeps = {
  enqueueCliInvocation: (payload, jobId) => enqueueCliInvocation(getDb(), payload, jobId),
};

/** A failed step's hand-off: fail the task at the epoch its pass ran under (and only from
 *  `statuses`, when given), then record what the failure was and arm its recovery. Nothing retries
 *  that record once the task is failed, so each part is written whatever became of the other. */
export async function finishFailedStep(
  db: Database,
  task: { taskId: string; orchestrationEpoch: number },
  stepId: string,
  row: { id: string; errorHint?: { type: string } | null },
  error: string,
  statuses?: readonly TaskStatus[],
): Promise<boolean> {
  if (!(await markTaskFailed(db, task.taskId, error, task.orchestrationEpoch, statuses))) {
    return false;
  }
  try {
    // An earlier optional CLI failure cannot turn a personal edit into a provider retry.
    if (row.errorHint?.type !== 'knowledge_overlap')
      await recordFailedStepHint(db, task.taskId, task.orchestrationEpoch, stepId, row);
  } catch (err) {
    logger.warn({ err, taskId: task.taskId, stepId }, 'failed-step hint not recorded');
  }
  try {
    await appendEvent(db, task.taskId, row.id, 'step.failed', { stepId, error });
  } catch (err) {
    logger.warn({ err, taskId: task.taskId, stepId }, 'step.failed event not recorded');
  }
  return true;
}

/** Arm the allowance watch on the failure this pass wrote: at its epoch and while still failed. The
 *  teardown before it can outlast a Retry clicked on that failure, which the watch must not follow. */
async function armAllowanceWatch(
  db: Database,
  taskId: string,
  epoch: number,
  watch: {
    awaitingAllowanceProviderId: string;
    awaitingProviderReason: 'rate_limit' | 'server_error';
    awaitingProviderSince: Date;
    allowanceResetAt: Date | null;
  },
): Promise<boolean> {
  const [armed] = await db
    .update(schema.tasks)
    .set({ ...watch, allowanceReplenishedAt: null, updatedAt: watch.awaitingProviderSince })
    .where(
      and(
        eq(schema.tasks.id, taskId),
        eq(schema.tasks.orchestrationEpoch, epoch),
        eq(schema.tasks.status, 'failed'),
      ),
    )
    .returning({ id: schema.tasks.id });
  return armed !== undefined;
}

class HintOverruled extends Error {}

/** A hint describes one outcome of one pass, so it lands only while that outcome stands: the row
 *  as the pass left it, then the task held under the pass's fence, steps before task as a Retry
 *  takes them. A reset clears a hint written before it, but not one written after. */
async function writeStepHint(
  db: Database,
  row: SQL | undefined,
  task: SQL | undefined,
  errorHint: NonNullable<(typeof schema.taskSteps.$inferInsert)['errorHint']>,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [written] = await tx
        .update(schema.taskSteps)
        .set({ errorHint, updatedAt: new Date() })
        .where(row)
        .returning({ id: schema.taskSteps.id });
      if (!written) return;
      const [held] = await tx
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(task)
        .for('share');
      if (!held) throw new HintOverruled();
    });
  } catch (err) {
    if (!(err instanceof HintOverruled)) throw err;
  }
}

async function recordFailedStepHint(
  db: Database,
  taskId: string,
  epoch: number,
  stepId: string,
  row: { id: string },
): Promise<void> {
  const failedRow = and(eq(schema.taskSteps.id, row.id), eq(schema.taskSteps.status, 'failed'));
  const failedTask = and(
    eq(schema.tasks.id, taskId),
    eq(schema.tasks.orchestrationEpoch, epoch),
    eq(schema.tasks.status, 'failed'),
  );
  // Provider-outage hint: if the step failed on a fatal rate-limit/quota or 5xx
  // server failure, attach a structured errorHint so the UI shows an
  // "outage — retry when the provider recovers" banner instead of implying a code
  // defect. Read from the failing INVOCATION's errorMessage (the raw fatal headline
  // lives there; the step message may be prefixed e.g. "cli invocation failed: …"),
  // so this works for the DAG, single-terminal, and merge fail paths alike. Auth is
  // left to its existing textual message + the cli_login_required hint.
  const outage = await latestOutageInvocation(db, row.id);
  if (outage) {
    const provider = outage.cliProviderId
      ? await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, outage.cliProviderId),
          columns: { name: true, authMode: true, envVars: true, cliArgs: true },
        })
      : undefined;
    const providerName = provider?.name;
    try {
      await writeStepHint(db, failedRow, failedTask, {
        type: 'provider_unavailable',
        reason: outage.reason,
        providerName,
      });
    } catch (err) {
      logger.warn({ err, taskId, stepId }, 'provider-outage hint not recorded');
    }

    // Provider-outage watch: arm a SILENT watch on the task so the usage poller can act
    // once the provider recovers. No event/notification here — the task-failed
    // notification already told the user it stopped. Gated by the global watch mode:
    // 'off' means the admin wants no monitoring at all, so nothing is armed and the
    // poller has nothing to find (the errorHint banner above still writes either way).
    //
    // A mode that cannot be read, a ConfigUnavailableError among it, arms as if unset. The mode
    // does not guard the task here: checkProviderRecovery reads it on every tick and leaves an
    // armed row alone while it is 'off', so a row armed on a guess waits inertly, whereas a skipped
    // arm is lost for good, since nothing retries this once the task is failed (finishFailedStep).
    const watchMode = parseAllowanceWatchMode(
      await configService.get(CONFIG_KEYS.ALLOWANCE_WATCH_MODE).catch((err: unknown) => {
        logger.warn({ err, taskId }, 'allowance watch mode unreadable; arming as if unset');
        return null;
      }),
    );
    const armedAt = new Date();
    if (
      watchMode !== 'off' &&
      outage.reason === 'rate_limit' &&
      outage.cliProviderId &&
      hasUsageWindow(providerName, provider?.authMode, provider?.envVars, provider?.cliArgs)
    ) {
      // Rate limit: capture the window the task is blocked until (latest reset over the
      // exhausted windows) so the poller can fire on the authoritative vendor reset,
      // not just a %-drop.
      const [snap] = await db
        .select({
          status: schema.usageWindowSnapshots.status,
          fetchedAt: schema.usageWindowSnapshots.fetchedAt,
          fiveHourPct: schema.usageWindowSnapshots.fiveHourPct,
          fiveHourResetAt: schema.usageWindowSnapshots.fiveHourResetAt,
          sevenDayPct: schema.usageWindowSnapshots.sevenDayPct,
          sevenDayResetAt: schema.usageWindowSnapshots.sevenDayResetAt,
          dailyPct: schema.usageWindowSnapshots.dailyPct,
          dailyResetAt: schema.usageWindowSnapshots.dailyResetAt,
        })
        .from(schema.usageWindowSnapshots)
        .where(eq(schema.usageWindowSnapshots.providerId, outage.cliProviderId))
        .limit(1)
        .catch((err: unknown) => {
          logger.warn({ err, taskId }, 'usage snapshot unreadable; arming with no reset time');
          return [];
        });
      const resetAt = refusalResetAt({
        refusal: rateLimitRefusalFromMessage(outage.errorMessage),
        reading: snap ?? null,
        // The refusal, not the arm: the task's cleanup runs between them.
        since: outage.endedAt ?? armedAt,
      });
      const armed = await armAllowanceWatch(db, taskId, epoch, {
        awaitingAllowanceProviderId: outage.cliProviderId,
        awaitingProviderReason: 'rate_limit',
        awaitingProviderSince: armedAt,
        allowanceResetAt: resetAt,
      });
      // Refresh the snapshot now, and wake the poller AT the reset so detection isn't up
      // to a full 5-min tick late. Both are best-effort (the repeatable tick is the floor).
      if (armed) {
        await enqueueUsagePollTick();
        if (resetAt && resetAt.getTime() > Date.now()) {
          await enqueueUsagePollTick({ delayMs: resetAt.getTime() - Date.now() });
        }
      }
    } else if (watchMode !== 'off' && outage.reason === 'server_error' && outage.cliProviderId) {
      // Server error: no quota meter to read, so recovery is judged by serverErrorVerdict
      // (cool-off, plus a post-failure OK usage snapshot where one is readable). That works
      // for every CLI, so unlike the rate-limit arm this is not gated on hasUsageWindow.
      const cooloffEnd = new Date(armedAt.getTime() + SERVER_ERROR_COOLOFF_MS);
      const armed = await armAllowanceWatch(db, taskId, epoch, {
        awaitingAllowanceProviderId: outage.cliProviderId,
        awaitingProviderReason: 'server_error',
        awaitingProviderSince: armedAt,
        allowanceResetAt: cooloffEnd,
      });
      // Wake the poller when the cool-off ends rather than waiting out the repeatable tick.
      if (armed) await enqueueUsagePollTick({ delayMs: SERVER_ERROR_COOLOFF_MS });
    }
  } else {
    // Budget-timeout hint: the step's CLI was SIGKILLed at its budget on every rung of
    // the escalating ladder, so the failure is "this pass needs more time", not a code
    // defect or an outage. Surfacing it structurally lets the UI offer a retry with a
    // user-chosen budget instead of the same doomed ladder.
    //
    // NOT read from endedInvs above: that query excludes superseded rows, and every
    // re-dispatched timeout IS superseded — it would always report one attempt. The
    // step runner's own counter is the single source of truth for how many rungs
    // burned, so the hint and the dispatch that produced it cannot disagree.
    const timeouts = await trailingTimeoutInfo(db, row.id);
    if (timeouts.attempts > 0) {
      await writeStepHint(db, failedRow, failedTask, {
        type: 'cli_timeout',
        stepId,
        lastBudgetMinutes: timeouts.lastBudgetMinutes ?? 0,
        attempts: timeouts.attempts,
      });
    }
  }
}

/** A write handleResult makes to the row a pass left, through the pass's own ownership check:
 *  false, having written nothing, once a Retry or a Skip took the row. */
async function writeOwnedRow(
  db: Database,
  rowId: string,
  patch: Parameters<typeof updateOwnedStep>[2],
): Promise<boolean> {
  try {
    await updateOwnedStep(db, rowId, patch);
    return true;
  } catch (err) {
    if (err instanceof StepSupersededError) return false;
    throw err;
  }
}

/** Where handleResult's hand-off can lose a fenced write, and whether the write was on the pass's
 *  row, which is then read too: the fix target can lose either and reads both. */
const LOST_HANDOFF_READS_ROW = {
  waiting_form_row: true,
  waiting_form_task: false,
  waiting_cli_row: true,
  waiting_cli_task: false,
  oscillation_row: true,
  oscillation_task: false,
  round_cap_row: true,
  round_cap_task: false,
  fix_target: true,
  revalidation_target: true,
  successor_task: false,
  validation_snapshot: true,
  attempt_scoring: true,
  insight_run_list: true,
} as const;

type LostHandoffSite = keyof typeof LOST_HANDOFF_READS_ROW;

const ROW_TAKEN: Partial<Record<string, string>> = {
  pending: 'row_reset',
  skipped: 'row_skipped',
  failed: 'row_stopped',
};

const TASK_ENDED: Partial<Record<string, string>> = {
  failed: 'task_failed',
  cancelled: 'task_cancelled',
  completed: 'task_completed',
};

const LOST_HANDOFF = 'step result not handed off: a fenced write found no row to update';

/** Says why a hand-off write found nothing to update. A Retry, a Skip, a Stop, a Cancel or a dead
 *  mark that took the row or the task is routine (info); a row or task that is gone, or a loss
 *  nothing explains, is not (warn). The columns alone decide the level and the reason: the first
 *  that applies of the row's status, the task's status, its epoch, a dead mark. The task's status
 *  comes before its epoch because a Cancel moves the epoch too. Never throws: the hand-off returns
 *  either way, and a read that fails must not fail a healthy task. */
async function logLostHandoff(
  db: Database,
  ctx: ResolvedTaskContext,
  stepId: string,
  rowId: string,
  site: LostHandoffSite,
): Promise<void> {
  const at = { taskId: ctx.taskId, stepId, rowId, site };
  try {
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { status: true, orchestrationEpoch: true, deadAt: true },
    });
    const row =
      task && LOST_HANDOFF_READS_ROW[site]
        ? await db.query.taskSteps.findFirst({
            where: eq(schema.taskSteps.id, rowId),
            columns: { status: true },
          })
        : undefined;
    const seen = {
      rowStatus: row?.status,
      taskStatus: task?.status,
      jobEpoch: ctx.orchestrationEpoch,
      taskEpoch: task?.orchestrationEpoch,
    };
    const routine =
      (row ? ROW_TAKEN[row.status] : undefined) ??
      (task ? TASK_ENDED[task.status] : undefined) ??
      (task && task.orchestrationEpoch !== ctx.orchestrationEpoch ? 'epoch_moved' : undefined) ??
      (task?.deadAt ? 'task_dead' : undefined);
    if (routine) {
      logger.info({ ...at, reason: routine, ...seen }, LOST_HANDOFF);
      return;
    }
    const reason = !task
      ? 'task_gone'
      : LOST_HANDOFF_READS_ROW[site] && !row
        ? 'row_gone'
        : 'unexplained';
    logger.warn({ ...at, reason, ...seen }, LOST_HANDOFF);
  } catch (err) {
    logger.warn(
      { err, ...at, reason: 'read_failed', jobEpoch: ctx.orchestrationEpoch },
      'step result not handed off: why could not be read',
    );
  }
}

async function taskEpochMoved(db: Database, ctx: ResolvedTaskContext): Promise<boolean> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, ctx.taskId),
    columns: { orchestrationEpoch: true },
  });
  return task !== undefined && task.orchestrationEpoch !== ctx.orchestrationEpoch;
}

/** Applied to the final answers too: presets are resolved inside the step runner. */
function assertInsightSelection(
  ctx: ResolvedTaskContext,
  steps: readonly StepDefinition[],
  stepId: string,
  values: import('@haive/shared').FormValues | null | undefined,
): void {
  if (
    (stepId === '08e-insights-triage' || stepId === '10-gate-3-commit') &&
    Array.isArray(values?.selectedInsights) &&
    values.selectedInsights.length > 0
  )
    assertInsightTaskSteps(ctx, steps, stepId === '10-gate-3-commit');
}

/** Automatic choices are known only after classification; preflight the writer wave. */
function assertInsightDispatch(
  ctx: ResolvedTaskContext,
  steps: readonly StepDefinition[],
  stepId: string,
  dispatches: readonly AgentMiningDispatch[],
): void {
  if (stepId === '08e-insights-triage' && dispatches.some((d) => d.roleKey === 'implementer'))
    assertInsightTaskSteps(ctx, steps);
}

/** Refusals belong to the source row so Retry targets the failed step. */
async function failStepTransition(
  db: Database,
  ctx: ResolvedTaskContext,
  row: typeof schema.taskSteps.$inferSelect,
  message: string,
  hint?: KnowledgeRevertError['hint'],
): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      const [failed] = await tx
        .update(schema.taskSteps)
        .set({
          status: 'failed',
          errorMessage: message,
          ...(hint ? { errorHint: hint } : {}),
          endedAt: new Date(),
          updatedAt: new Date(),
          integrationWait: null,
          ...CLEAR_STEP_USAGE_STAMP,
        })
        .where(
          and(
            eq(schema.taskSteps.id, row.id),
            eq(schema.taskSteps.status, row.status),
            eq(schema.taskSteps.rerunGeneration, row.rerunGeneration),
          ),
        )
        .returning({ id: schema.taskSteps.id });
      if (!failed) throw new ParkOvertaken();
      const held = await tx
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(
          and(
            taskWriteTarget(ctx.taskId, { epoch: ctx.orchestrationEpoch }),
            eq(schema.tasks.userId, ctx.userId),
            row.status === 'skipped' &&
              (row.stepId === '07c-ddev-reconcile' || row.stepId === '01e-external-kb-sync')
              ? and(
                  eq(schema.tasks.currentStepId, row.stepId),
                  eq(schema.tasks.currentRound, row.round),
                )
              : undefined,
            isNull(schema.tasks.deadAt),
          ),
        )
        .for('share');
      if (held.length === 0) throw new ParkOvertaken();
    });
  } catch (err) {
    if (!(err instanceof ParkOvertaken)) throw err;
    return false;
  }
  await finishFailedStep(
    db,
    ctx,
    row.stepId,
    hint ? { id: row.id, errorHint: hint } : row,
    message,
    OPEN_TASK_STATUSES,
  );
  return true;
}

// A skipped row is already durable. Failing the task here would cause the
// advance guard to discard the delivery that should finish its cleanup.
class KnowledgeCleanupRetry extends Error {}

export async function handleResult(
  db: Database,
  ctx: ResolvedTaskContext,
  stepId: string,
  result: AdvanceStepResult,
  opts: { redrive?: boolean } = {},
): Promise<void> {
  if (ctx.derivedRunPlan != null) {
    const fresh = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { executionPath: true, runListSnapshot: true },
    });
    if (fresh) {
      ctx.executionPath = fresh.executionPath as ExecutionPath | null;
      ctx.runListSnapshot = fresh.runListSnapshot;
    }
  }
  const stepDef = requireTaskStep(ctx, stepId);
  // A first pass appends; only a re-driven hand-off can repeat the events its pass already wrote.
  const record = opts.redrive ? appendEventOnce : appendEvent;
  // The pass ran under the epoch its job was picked up at. A Retry, a reset or a cancel that moved
  // the task on while it ran owns the task now, so this result hands nothing off.
  if (result.status !== 'superseded' && (await taskEpochMoved(db, ctx))) {
    logger.info(
      { taskId: ctx.taskId, stepId, status: result.status },
      'step result dropped: the task moved to a newer epoch while the pass ran',
    );
    return;
  }
  const logLost = (site: LostHandoffSite) => logLostHandoff(db, ctx, stepId, result.row.id, site);
  switch (result.status) {
    case 'claim_blocked': {
      const params = {
        db,
        taskId: ctx.taskId,
        userId: ctx.userId,
        repoPath: ctx.repoPath,
        workspacePath: ctx.workspacePath,
        cliProviderId: ctx.cliProviderId,
        stepDef,
        round: result.row.round,
        epoch: ctx.orchestrationEpoch,
      };
      const claimCtx = await buildStepContext(
        params,
        result.row,
        new AbortController().signal,
        () => {},
      );
      let parked;
      try {
        parked = await parkForClaims(claimCtx, result.row, result.units);
      } catch (error) {
        if (!(error instanceof ClaimParkInputError)) throw error;
        await failStepTransition(db, ctx, result.row, error.message);
        return;
      }
      const parkedRow =
        parked.status === 'parked'
          ? await db.query.taskSteps.findFirst({
              where: eq(schema.taskSteps.id, result.row.id),
              columns: { claimWaitId: true },
            })
          : null;
      if (parked.status !== 'superseded')
        await enqueueAdvance(
          ctx.taskId,
          ctx.userId,
          stepId,
          result.row.round,
          ctx.orchestrationEpoch,
          { delayMs: CLAIM_PARK_POLL_MS, claimWaitId: parkedRow?.claimWaitId ?? undefined },
        );
      return;
    }
    case 'integration_blocked': {
      await parkForIntegrations(db, ctx, stepDef, result.row, result.block);
      return;
    }
    case 'deferred': {
      await enqueueAdvance(
        ctx.taskId,
        ctx.userId,
        stepId,
        result.row.round,
        ctx.orchestrationEpoch,
        {
          delayMs: result.delayMs ?? MODULE_SCHEMA_POLL_MS,
        },
      );
      return;
    }
    case 'superseded': {
      // A Retry or Skip took the row over; the pass that replaced this one carries the task. A Stop
      // took it by failing the task, which moves no epoch, and a pass it stopped mid-apply is the
      // only one left to release what the failed task holds.
      const task = await db.query.tasks.findFirst({
        where: taskWriteTarget(ctx.taskId, { settled: true, epoch: ctx.orchestrationEpoch }),
        columns: { status: true, orchestrationEpoch: true },
      });
      if (task?.status === 'failed' && task.orchestrationEpoch === ctx.orchestrationEpoch)
        await settleFailedTask(db, ctx.taskId);
      logger.info({ taskId: ctx.taskId, stepId }, 'step pass superseded; nothing to hand off');
      return;
    }
    case 'done':
    case 'skipped': {
      if (result.status === 'skipped' && stepId === '01e-external-kb-sync') {
        try {
          if (!(await revertSkippedKnowledge(db, ctx, result.row))) return;
        } catch (error) {
          if (!(error instanceof KnowledgeRevertError))
            throw new KnowledgeCleanupRetry('Retry skipped knowledge cleanup.', { cause: error });
          await failStepTransition(
            db,
            ctx,
            result.row,
            scrubWorkerErrorPaths(safeErrorMessage(error)),
            error.hint,
          );
          return;
        }
      }
      if (result.status === 'skipped' && stepId === '07c-ddev-reconcile') {
        const snapshot = await owedDatabaseRestore(db, ctx.taskId);
        if (isRenameBackup(ctx.taskId, snapshot ?? null)) {
          await failStepTransition(
            db,
            ctx,
            result.row,
            `Restore ${snapshot} or confirm Discard rename restore before skipping DDEV reconcile.`,
          );
          return;
        }
      }
      // A fan-out step DEGRADES on a dead agent rather than failing (a reviewer that died
      // is not evidence the code is wrong), so its budget kills would otherwise leave no
      // trace the UI can act on: the hint below is written only on the failed branch, and
      // the "Retry with longer timeout" button is the only way to set an override. Record
      // it here so a step that finished incomplete can still be re-run with more time.
      //
      // `dagExecute` belongs here for the same reason and had been left out: with review on
      // it skips an issue its coder could not finish and checkpoints the level, so a
      // budget-killed coder also ends on this branch — same symptom, same remedy, and its
      // own reader because the two fan-outs live in different tables.
      if (result.status === 'done' && (stepDef.agentMining || stepDef.dagExecute)) {
        const mined = stepDef.agentMining
          ? await miningTimeoutInfo(db, result.row.id)
          : await dagTimeoutInfo(db, result.row.id);
        if (mined.attempts > 0) {
          await writeStepHint(
            db,
            and(eq(schema.taskSteps.id, result.row.id), eq(schema.taskSteps.status, 'done')),
            taskWriteTarget(ctx.taskId, { epoch: ctx.orchestrationEpoch }),
            {
              type: 'cli_timeout',
              stepId,
              lastBudgetMinutes: mined.lastBudgetMinutes ?? 0,
              attempts: mined.attempts,
            },
          );
        }
      }
      // A step completed → real progress; clear the consecutive auto-resume counter so only
      // back-to-back auto-resumes with no progress in between reach the anti-thrash cap.
      await db
        .update(schema.tasks)
        .set({ allowanceAutoResumeCount: 0 })
        .where(and(eq(schema.tasks.id, ctx.taskId), ne(schema.tasks.allowanceAutoResumeCount, 0)));
      const steps = await buildRunList(ctx, db);
      const idx = steps.findIndex((s) => s.metadata.id === stepId);
      if (idx < 0) {
        await markTaskDeadOnStep(db, ctx, result.row.id, result.row.round, stepId, [stepId]);
        return;
      }
      if (
        stepId === '09-gate-2-verify-approval' &&
        (result.row.output as { decision?: string } | null)?.decision === 'approve'
      )
        await recordGate3Check(db, ctx, result.row, 'gate2_approved');
      let successor;
      try {
        successor = await validationSuccessor(
          db,
          ctx,
          stepId,
          result.row.round,
          steps,
          result.row.output,
        );
      } catch (err) {
        if (!(err instanceof ValidationSnapshotError)) throw err;
        // Snapshot failure belongs to this step's hand-off, so Retry can rerun it.
        // As with every failed step, finishFailedStep also fails and settles its task.
        if (!(await failStepTransition(db, ctx, result.row, err.message)))
          await logLost('validation_snapshot');
        return;
      }
      if (successor.evaluateFixLoop) {
        // Runtime rechecks have their own cross-round bound. At that bound, restore
        // the ordinary verdict, including suppression, oscillation and the fix cap.
        const verdict = await finishedRoutingVerdict(db, ctx.taskId, stepDef, {
          ...(result.row.output as Record<string, unknown>),
          runtimeChanged: false,
        });
        if (verdict?.kind === 'loop_back') {
          const { kind: _kind, ...routing } = verdict;
          return handleResult(
            db,
            ctx,
            stepId,
            { status: 'loop_back', row: result.row, sourceStepId: stepId, ...routing },
            opts,
          );
        }
      }
      // Skip only gate 2 after a successful insight check round. Preserve every
      // configured step on either side of it, including custom safety checks.
      if (
        stepId === '08e-insights-triage' ||
        successor.next?.metadata.id === '09-gate-2-verify-approval'
      ) {
        const cycle = await gate3InsightCycle(db, ctx.taskId, result.row.round);
        if (
          cycle &&
          !cycle.verifyFailed &&
          !successor.recheck &&
          successor.next?.metadata.id === '09-gate-2-verify-approval' &&
          // An accepted QA review deferred its findings to gate 2: keep it.
          !(await gate3QaDeferred(db, ctx.taskId, cycle.request.round, result.row.round))
        ) {
          successor = { next: steps[steps.indexOf(successor.next) + 1], round: result.row.round };
        } else if (
          cycle?.verifyFailed &&
          stepId === '08e-insights-triage' &&
          !steps.some((s) => s.metadata.id === '09-gate-2-verify-approval')
        ) {
          if (
            !(await failStepTransition(
              db,
              ctx,
              result.row,
              'Verification failed during insight checks. This task has no gate-2 approval step; inspect the failure and repair the task type before Retry.',
            ))
          )
            await logLost('insight_run_list');
          return;
        }
      }
      await record(db, ctx.taskId, result.row.id, `step.${result.status}`, {
        stepId,
        endedAt: endedAtOf(result.row),
      });
      const { next, round: nextRound } = successor;
      if (next) {
        if (successor.recheck) {
          const reset = await resetStepAndDownstream(
            db,
            ctx.taskId,
            next.metadata.id,
            nextRound,
            ctx.orchestrationEpoch,
            false,
            [],
            ctx.executionContract,
          );
          if (reset === 'superseded') return;
          if (reset) ctx.orchestrationEpoch = reset.newEpoch;
        }
        const point = (handle: Database | DbTx) =>
          markTaskRunningWithStep(
            handle,
            ctx.taskId,
            next.metadata.id,
            computeGlobalStepIndex(next.metadata.workflowType, next.metadata.index),
            nextRound,
            { epoch: ctx.orchestrationEpoch },
          );
        // No Git/FS read runs while the source row or task is locked.
        const pointed = successor.recheck
          ? await db.transaction(async (tx) => {
              if (result.status === 'done' && !(await lockOwnedStep(tx, result.row.id)))
                return false;
              if (!(await point(tx))) return false;
              await appendEvent(tx, ctx.taskId, result.row.id, VALIDATION_RECHECK_EVENT, {
                round: nextRound,
                ...successor.recheck,
              });
              return true;
            })
          : await point(db);
        if (!pointed) {
          await logLost(successor.recheck ? 'revalidation_target' : 'successor_task');
          return;
        }
        await enqueueAdvance(
          ctx.taskId,
          ctx.userId,
          next.metadata.id,
          nextRound,
          ctx.orchestrationEpoch,
        );
      } else if (ctx.derivedRunPlan != null && ctx.executionPath === null) {
        await finishFailedStep(
          db,
          ctx,
          stepId,
          result.row,
          'derived_path_unselected: The derived workflow reached the end of its prefix without selecting a path.',
          OPEN_TASK_STATUSES,
        );
      } else {
        try {
          const pending = (await loadAttempts(db, ctx.taskId)).some(
            (a) => !a.issueId && !a.score && a.round <= result.row.round,
          );
          if (pending) {
            await withAttemptOwner(
              {
                db,
                taskId: ctx.taskId,
                taskStepId: result.row.id,
                epoch: ctx.orchestrationEpoch,
                rerunGeneration: result.row.rerunGeneration,
              },
              (tx) => finalizeAttempts(tx, ctx.taskId, result.row.round),
              result.status === 'skipped',
            );
          }
        } catch (err) {
          if (err instanceof StepSupersededError) {
            await logLost('attempt_scoring');
            return;
          }
          logger.warn(
            { err, taskId: ctx.taskId },
            'fix attempt measurement failed; task completes',
          );
        }
        await markTaskCompleted(db, ctx.taskId, { epoch: ctx.orchestrationEpoch });
      }
      return;
    }
    case 'waiting_form': {
      // Every form producer stamps the wait in its park UPDATE. Keep that marker:
      // moving it here refuses answers read during the hand-off, or reopens a wait
      // an answer already closed. Still check ownership before handing the task off.
      if (!(await writeOwnedRow(db, result.row.id, {}))) {
        await logLost('waiting_form_row');
        return;
      }
      // A step with no form of its own also parks here, on the synthesized confirm (manual mode,
      // apply boundary). parkTaskStatus describes the step's own form only.
      const ownFormParked =
        stepDef.parkTaskStatus !== undefined &&
        stepDef.form?.(
          await buildStepContext(
            {
              db,
              taskId: ctx.taskId,
              userId: ctx.userId,
              repoPath: ctx.repoPath,
              workspacePath: ctx.workspacePath,
              cliProviderId: ctx.cliProviderId,
              stepDef,
              round: result.row.round,
              epoch: ctx.orchestrationEpoch,
            },
            result.row,
            new AbortController().signal,
            () => {},
          ),
          result.row.detectOutput,
        ) != null;
      const parked = await markTaskWaiting(
        db,
        ctx.taskId,
        stepId,
        computeGlobalStepIndex(stepDef.metadata.workflowType, stepDef.metadata.index),
        result.row.round,
        ownFormParked ? stepDef.parkTaskStatus : undefined,
        { epoch: ctx.orchestrationEpoch },
      );
      if (!parked) {
        await logLost('waiting_form_task');
        return;
      }
      await appendEvent(db, ctx.taskId, result.row.id, 'step.waiting_form', { stepId });
      return;
    }
    case 'waiting_cli': {
      // One transaction, the row taken before the task as a Retry takes them: the row write below is
      // guarded only on `running`, so a Stop and Resume landing after the task write would otherwise
      // park the row they reopened.
      const lost = await db.transaction(async (tx) => {
        if (!(await lockOwnedStep(tx, result.row.id))) return 'waiting_cli_row';
        const [marked] = await tx
          .update(schema.tasks)
          .set({
            status: 'running',
            currentStepId: stepId,
            // run_seq (run-monotonic), not step_index; result.row is this step's own row.
            currentStepIndex:
              result.row.runSeq ??
              computeGlobalStepIndex(stepDef.metadata.workflowType, stepDef.metadata.index),
            currentRound: result.row.round,
            updatedAt: new Date(),
          })
          .where(taskWriteTarget(ctx.taskId, { epoch: ctx.orchestrationEpoch }))
          .returning({ id: schema.tasks.id });
        if (!marked) return 'waiting_cli_task';
        // Assert the parked status on the ROW first. It can still read `running` here, which makes
        // the park below a silent no-op (markCliParkBegin is guarded on status = waiting_cli): a
        // first run or a form submission flips the row to `running` (step-runner.ts), and the
        // mining fan-out barrier then returns waiting_cli WITHOUT writing the row. Continuations
        // used to flip it too, so every wave after the first parked unmarked and billed its whole
        // inter-wave queue wait as WORK instead of idle (observed 2026-08-19 on
        // 09_5-skill-generation: three step.waiting_cli events, waiting_started_at still null).
        // The returned status is the authoritative outcome for the step, so write it; guarded to
        // `running` so a concurrent terminal write is never clobbered.
        await tx
          .update(schema.taskSteps)
          .set({ status: 'waiting_cli', updatedAt: new Date() })
          .where(
            and(eq(schema.taskSteps.id, result.row.id), eq(schema.taskSteps.status, 'running')),
          );
        // Park-begin candidate: the step just entered waiting_cli. If its invocations are still
        // only queued (none running yet — e.g. deferred by the per-task agent cap), stamp the
        // wait as idle; the first invocation to start running folds it back. Guarded/atomic, so
        // it no-ops if an invocation is already running (re-entry while agents are mid-flight).
        await markCliParkBegin(tx, result.row.id);
        return null;
      });
      if (lost) {
        await logLost(lost);
        return;
      }
      await appendEvent(db, ctx.taskId, result.row.id, 'step.waiting_cli', { stepId });
      return;
    }
    case 'loop_back': {
      // Mirror the advance guard for a direct replay of this hand-off: after entry the
      // pointer has moved, and after escalation the source is already a parked gate.
      // Check both in the existing task read before appending any events. A real Retry
      // restores the pointer and resets the source, so its new diagnosis still lands.
      const logRefusal = (reason: string) =>
        logger.info(
          { taskId: ctx.taskId, stepId, round: result.row.round, reason },
          'fix loop not entered: hand-off refused',
        );
      const taskRow = await db.query.tasks.findFirst({
        where: eq(schema.tasks.id, ctx.taskId),
        columns: { maxFixRounds: true, currentStepId: true, currentRound: true },
        extras: {
          sourceParked: sql<boolean>`exists (
            select 1 from ${schema.taskSteps} as loop_source
            where loop_source.id = ${result.row.id}
              and loop_source.status = 'waiting_form'
          )`.as('source_parked'),
        },
      });
      if (!taskRow) {
        logRefusal('task_missing');
        return;
      }
      if (
        taskRow.currentStepId != null &&
        (taskRow.currentStepId !== stepId || taskRow.currentRound !== result.row.round)
      ) {
        logRefusal('task_pointer_moved');
        return;
      }
      if (taskRow.sourceParked) {
        logRefusal('source_parked');
        return;
      }
      if (stepId === '08-phase-5-verify')
        await recordGate3Check(db, ctx, result.row, 'verify_failed');
      // A downstream step found a blocking defect. Bump the round and re-enter at the
      // implementation step (which re-runs in fix mode with this diagnosis); the
      // forward walk then re-runs the whole post-implementation chain as round-N rows.
      const nextRound = result.row.round + 1;
      const cap = taskRow.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS;
      const recordLoopBack = (tx: DbHandle) =>
        record(tx, ctx.taskId, result.row.id, 'step.loop_back', {
          stepId,
          sourceStepId: result.sourceStepId,
          round: nextRound,
          endedAt: endedAtOf(result.row),
        });
      const parkEscalation = async (
        formSchema: FormSchema,
        eventType: string,
        payload: Record<string, unknown>,
        site: 'oscillation' | 'round_cap',
      ) => {
        let lost: LostHandoffSite = `${site}_row`;
        try {
          await db.transaction(async (tx) => {
            // No runs are changed here. Take the source step before the task, as
            // Retry/Stop do; every publication write commits or rolls back together.
            if (!(await lockOwnedStep(tx, result.row.id)))
              throw new StepSupersededError(result.row.id);
            const source = await tx.query.taskSteps.findFirst({
              where: eq(schema.taskSteps.id, result.row.id),
              columns: { status: true },
            });
            if (source?.status === 'waiting_form') throw new StepSupersededError(result.row.id);
            const [current] = await tx
              .select({
                currentStepId: schema.tasks.currentStepId,
                currentRound: schema.tasks.currentRound,
              })
              .from(schema.tasks)
              .where(eq(schema.tasks.id, ctx.taskId))
              .for('no key update');
            lost = `${site}_task`;
            if (
              !current ||
              (current.currentStepId != null &&
                (current.currentStepId !== stepId || current.currentRound !== result.row.round))
            )
              throw new StepSupersededError(result.row.id);
            await updateOwnedStep(tx, result.row.id, {
              status: 'waiting_form',
              formSchema,
              formValues: null,
              endedAt: null,
              waitingStartedAt: new Date(),
            });
            await recordFixLoopRequest(tx, ctx.taskId, result.row.id, {
              diagnosis: result.diagnosis,
              sourceStepId: result.sourceStepId,
              round: nextRound,
              guidance: result.guidance,
              unfencedLegacy: result.unfencedLegacy,
            });
            const attemptSummary = await observeAttempts(tx, ctx.taskId, async (measurement) =>
              attemptsRow(await loadAttemptPreview(measurement, ctx.taskId)),
            );
            if (attemptSummary) {
              formSchema.statusSummary = [...(formSchema.statusSummary ?? []), attemptSummary];
              await updateOwnedStep(tx, result.row.id, { formSchema });
            }
            if (
              !(await markTaskWaiting(
                tx,
                ctx.taskId,
                stepId,
                computeGlobalStepIndex(stepDef.metadata.workflowType, stepDef.metadata.index),
                result.row.round,
                'waiting_user',
                { epoch: ctx.orchestrationEpoch },
              ))
            )
              throw new StepSupersededError(result.row.id);
            await recordLoopBack(tx);
            await appendEvent(tx, ctx.taskId, result.row.id, eventType, payload);
          });
        } catch (err) {
          if (!(err instanceof StepSupersededError)) throw err;
          await logLost(lost);
        }
      };
      // Oscillation guard: before the round cap, catch a non-converging loop (two checks
      // with contradictory criteria ping-ponging) and escalate to the SAME Continue/Accept/
      // Abort gate early instead of burning every round. Skipped for uncapped human restarts
      // (the developer is already the bound). Mirrors the cap-reached branch below.
      if (!result.uncapped) {
        const osc = await detectFixLoopOscillation(
          db,
          ctx.taskId,
          result.sourceStepId,
          result.diagnosis,
          nextRound,
        );
        if (osc.tripped && osc.conflictingDiagnoses) {
          const cliOptions = await fixRoundOptions(db, ctx, nextRound);
          await parkEscalation(
            buildOscillationEscalationSchema(
              result.sourceStepId,
              osc.conflictingStepId ?? 'another step',
              osc.conflictingDiagnoses[0],
              osc.conflictingDiagnoses[1],
              result.guidance,
              osc.conflictingGuidance,
              {
                a: HUMAN_REJECT_SOURCES.has(result.sourceStepId) && !result.unfencedLegacy,
                b: osc.conflictingPerson === true,
              },
              cliOptions,
            ),
            'fix_loop.oscillation_detected',
            {
              sourceStepId: result.sourceStepId,
              conflictingStepId: osc.conflictingStepId,
              round: nextRound,
            },
            'oscillation',
          );
          return;
        }
      }
      // Uncapped restarts (human gate-2 reject) skip the cap entirely — the developer is
      // the bound, not max_fix_rounds — and fall through to re-enter implementation below.
      // Count fix rounds actually entered (each appends fix_loop.started) rather than the
      // absolute round: a human spec revision forks the round forward without spending the
      // auto-fix budget, so keying the cap on nextRound would silently cost a fix attempt.
      const startedRows = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.taskEvents)
        .where(
          and(
            eq(schema.taskEvents.taskId, ctx.taskId),
            eq(schema.taskEvents.eventType, 'fix_loop.started'),
          ),
        );
      const priorFixRounds = startedRows[0]?.n ?? 0;
      if (!result.uncapped && priorFixRounds + 1 > cap) {
        // Cap reached → escalate to an interactive gate (Continue / Accept / Abort)
        // parked on the source step, instead of failing. Record the fix request for the
        // next round once the gate is parked (an answer to it waits behind this job) so
        // "Continue" can re-enter implementation immediately; it is simply never read if
        // the user accepts or aborts.
        const cliOptions = await fixRoundOptions(db, ctx, nextRound);
        await parkEscalation(
          buildFixLoopEscalationSchema(
            result.sourceStepId,
            result.diagnosis,
            cap,
            result.guidance,
            HUMAN_REJECT_SOURCES.has(result.sourceStepId) && !result.unfencedLegacy,
            cliOptions,
          ),
          'fix_loop.escalated',
          { sourceStepId: result.sourceStepId, rounds: cap, round: nextRound },
          'round_cap',
        );
        return;
      }
      const target = await routableFixLoopTarget(
        db,
        ctx,
        result.row.id,
        () => logLost('fix_target'),
        recordLoopBack,
      );
      if (!target) return;
      const steps = await buildRunList(ctx, db);
      const targetIndex = steps.findIndex((step) => step.metadata.id === target.metadata.id);
      if (targetIndex < 0) throw new StepNotInRunListError(target.metadata.id);
      const resetRange = steps.slice(targetIndex).map((step) => step.metadata.id);
      // Reset runs first, then all overlapping step rows (including the source) in
      // one id-ordered batch, and the task row last. Every refusal rolls back the
      // reset, so a loser cannot disturb the winner's target or advance epoch.
      let entered;
      let refusalReason = 'task_write_refused';
      try {
        entered = await db.transaction(async (tx) => {
          const refuse = (reason: string): never => {
            refusalReason = reason;
            throw new StepSupersededError(result.row.id);
          };
          // As in Continue, a validation-only round may have checks but no target.
          // Reset its first existing row in run-list order, holding the source too.
          // A genuinely new round has no row anywhere in this range: reset is a no-op.
          const prior = await tx.query.taskSteps.findMany({
            where: and(
              eq(schema.taskSteps.taskId, ctx.taskId),
              eq(schema.taskSteps.round, nextRound),
              inArray(schema.taskSteps.stepId, resetRange),
            ),
            columns: { stepId: true },
          });
          const firstExisting = resetRange.find((id) => prior.some((row) => row.stepId === id));
          const reset = await resetStepAndDownstream(
            tx,
            ctx.taskId,
            firstExisting ?? target.metadata.id,
            nextRound,
            ctx.orchestrationEpoch,
            false,
            [result.row.id],
            ctx.executionContract,
          );
          if (reset === 'superseded') return refuse('reset_superseded');
          if (!(await lockOwnedStep(tx, result.row.id))) refuse('source_not_owned');
          const current = await tx.query.tasks.findFirst({
            where: eq(schema.tasks.id, ctx.taskId),
            columns: { currentStepId: true, currentRound: true },
          });
          if (!current) return refuse('task_missing_under_lock');
          if (
            current.currentStepId != null &&
            (current.currentStepId !== stepId || current.currentRound !== result.row.round)
          )
            refuse('task_pointer_moved_under_lock');
          const epoch = reset?.newEpoch ?? ctx.orchestrationEpoch;
          const pointed = await markTaskRunningWithStep(
            tx,
            ctx.taskId,
            target.metadata.id,
            computeGlobalStepIndex(target.metadata.workflowType, target.metadata.index),
            nextRound,
            { epoch },
          );
          // Roll back the reset too when a Stop or Retry refuses the pointer write.
          if (!pointed) refuse('task_write_refused');
          await recordLoopBack(tx);
          await recordFixLoopRequest(tx, ctx.taskId, result.row.id, {
            diagnosis: result.diagnosis,
            sourceStepId: result.sourceStepId,
            round: nextRound,
            guidance: result.guidance,
            unfencedLegacy: result.unfencedLegacy,
          });
          await appendEvent(tx, ctx.taskId, result.row.id, 'fix_loop.started', {
            sourceStepId: result.sourceStepId,
            round: nextRound,
          });
          return { epoch };
        });
      } catch (err) {
        if (!(err instanceof StepSupersededError)) throw err;
        logRefusal(refusalReason);
        return;
      }
      ctx.orchestrationEpoch = entered.epoch;
      await enqueueAdvance(
        ctx.taskId,
        ctx.userId,
        target.metadata.id,
        nextRound,
        ctx.orchestrationEpoch,
      );
      return;
    }
    case 'revise': {
      if (
        stepId === '10-gate-3-commit' &&
        result.targetStepId === '09-gate-2-verify-approval' &&
        !(await buildRunList(ctx, db)).some((s) => s.metadata.id === result.targetStepId)
      ) {
        if (
          !(await failStepTransition(
            db,
            ctx,
            result.row,
            'A new gate-2 approval is required after failed insight verification, but this task has no gate-2 step. Repair the task type before Retry.',
          ))
        )
          await logLost('insight_run_list');
        return;
      }
      if (result.continuation) {
        let route;
        try {
          route = await handoffInsightContinuation(
            db,
            ctx,
            result.row,
            result.continuation,
            await buildRunList(ctx, db),
          );
        } catch (err) {
          if (!(err instanceof InsightRunListError) && !(err instanceof ValidationSnapshotError))
            throw err;
          if (!(await failStepTransition(db, ctx, result.row, err.message)))
            await logLost(
              err instanceof ValidationSnapshotError ? 'validation_snapshot' : 'insight_run_list',
            );
          return;
        }
        if (!route) {
          await logLost('revalidation_target');
          return;
        }
        ctx.orchestrationEpoch = route.epoch;
        await enqueueAdvance(
          ctx.taskId,
          ctx.userId,
          route.next.metadata.id,
          route.round,
          route.epoch,
        );
        return;
      }
      // A review step asked to revise an EARLIER generator step instead of failing
      // (e.g. gate-1 reject → re-plan 04, 03c reject → re-mine 03b). No cap, because the
      // loop is human-gated (the review form re-parks every cycle). The target reads its
      // revise feedback from task_events, which survives across rounds.
      const target = resolveTaskStep(ctx, result.targetStepId);
      if (!target) {
        await markTaskDeadOnStep(db, ctx, result.row.id, result.row.round, stepId, [
          result.targetStepId,
        ]);
        return;
      }
      // The learning loop (11-phase-8-learning) revises ITSELF — keep it in place in the
      // SAME round (iterative draft polish, one card). The spec gates revise an EARLIER
      // step, so FORK a new round: each attempt becomes its own forward card (history
      // preserved, per-card timer, terminal re-opens on the fresh row) — mirrors loop_back.
      const selfLoop = result.targetStepId === result.sourceStepId;
      const targetRound = selfLoop ? result.row.round : result.row.round + 1;
      // A late editor can leave a validation-only round with no revise target
      // row. Reset from the first existing downstream row, as Continue does.
      let resetFrom = result.targetStepId;
      if (!selfLoop) {
        const steps = await buildRunList(ctx, db);
        const targetIndex = steps.findIndex((step) => step.metadata.id === result.targetStepId);
        if (targetIndex < 0) throw new StepNotInRunListError(result.targetStepId);
        const resetRange = steps.slice(targetIndex).map((step) => step.metadata.id);
        const prior = await db.query.taskSteps.findMany({
          where: and(
            eq(schema.taskSteps.taskId, ctx.taskId),
            eq(schema.taskSteps.round, targetRound),
            inArray(schema.taskSteps.stepId, resetRange),
          ),
          columns: { stepId: true },
        });
        resetFrom = resetRange.find((id) => prior.some((row) => row.stepId === id)) ?? resetFrom;
      }
      // Reset runs, then the ordered step batch (including the source), then
      // the task. A refused handoff rolls back both the reset and its event.
      let entered;
      let refusalReason = 'task_write_refused';
      try {
        entered = await db.transaction(async (tx) => {
          const refuse = (reason: string): never => {
            refusalReason = reason;
            throw new StepSupersededError(result.row.id);
          };
          const reset = await resetStepAndDownstream(
            tx,
            ctx.taskId,
            resetFrom,
            targetRound,
            ctx.orchestrationEpoch,
            false,
            [result.row.id],
            ctx.executionContract,
          );
          if (reset === 'superseded') return refuse('reset_superseded');
          // A self-revise resets its own row to pending under the reset's batch.
          // A fork keeps the source as it was and must still own it after that batch.
          if (!selfLoop && !(await lockOwnedStep(tx, result.row.id))) refuse('source_not_owned');
          if (selfLoop && !reset) return { missing: true as const };
          const current = await tx.query.tasks.findFirst({
            where: eq(schema.tasks.id, ctx.taskId),
            columns: { currentStepId: true, currentRound: true },
          });
          if (!current) return refuse('task_missing_under_lock');
          if (
            current.currentStepId != null &&
            (current.currentStepId !== stepId || current.currentRound !== result.row.round)
          )
            refuse('task_pointer_moved_under_lock');
          const epoch = reset?.newEpoch ?? ctx.orchestrationEpoch;
          const pointed = await markTaskRunningWithStep(
            tx,
            ctx.taskId,
            target.metadata.id,
            computeGlobalStepIndex(target.metadata.workflowType, target.metadata.index),
            targetRound,
            { epoch },
          );
          if (!pointed) refuse('task_write_refused');
          await record(tx, ctx.taskId, result.row.id, 'step.revise', {
            stepId,
            sourceStepId: result.sourceStepId,
            targetStepId: result.targetStepId,
            round: targetRound,
            endedAt: endedAtOf(result.row),
          });
          return { epoch };
        });
      } catch (err) {
        if (!(err instanceof StepSupersededError)) throw err;
        logger.info(
          {
            taskId: ctx.taskId,
            stepId,
            targetStepId: result.targetStepId,
            round: result.row.round,
            reason: refusalReason,
          },
          'revise not entered: its source or task moved before the hand-off',
        );
        return;
      }
      // An in-place self-revise requires its existing row. A fork may have none.
      if ('missing' in entered) {
        await markTaskFailed(
          db,
          ctx.taskId,
          `revise: target step ${result.targetStepId} not found at round ${result.row.round}`,
          ctx.orchestrationEpoch,
        );
        return;
      }
      // Only a committed handoff transfers this job to the reset's new epoch.
      ctx.orchestrationEpoch = entered.epoch;
      await enqueueAdvance(
        ctx.taskId,
        ctx.userId,
        target.metadata.id,
        targetRound,
        ctx.orchestrationEpoch,
      );
      return;
    }
    case 'failed': {
      await finishFailedStep(db, ctx, stepId, result.row, result.error, ['running']);
      return;
    }
  }
}

class GateAnswerOvertaken extends Error {
  constructor(
    readonly code: 'revive_refused' | 'task_moved',
    readonly refusal?: string,
  ) {
    super(code);
  }
}

/** Resolve a fix-loop escalation gate decision parked on the source step (the step that
 *  found the defect at the round cap): continue (one more round), accept (stand down the
 *  loop + advance), or abort (fail). Mirrors the revise route's submit-driven routing. */
export async function resolveFixLoopGate(
  db: Database,
  ctx: ResolvedTaskContext,
  gateRow: typeof schema.taskSteps.$inferSelect,
  action: string,
  round: number,
  /** Free text the user typed on the gate. Applies to 'continue' only — 'accept' skips the
   *  implementation step and 'abort' fails the task, so there is nothing for it to reach. */
  instruction: string,
  cliProviderId?: string,
): Promise<void> {
  // A Retry that reset the gate took it over, and its own pass decides what runs next.
  const closeGate = () => writeOwnedRow(db, gateRow.id, { status: 'done', endedAt: new Date() });
  const notApplied = (reason: string, detail: Record<string, unknown> = {}) =>
    logger.warn(
      { taskId: ctx.taskId, stepId: gateRow.stepId, round, action, reason, ...detail },
      'fix-loop gate answer not applied',
    );

  if (action === 'abort') {
    if (!(await closeGate())) {
      notApplied('row_not_owned');
      return;
    }
    await appendEvent(db, ctx.taskId, gateRow.id, 'fix_loop.aborted', { round });
    await markTaskFailed(
      db,
      ctx.taskId,
      `Fix loop aborted by the user at round ${round}.`,
      ctx.orchestrationEpoch,
    );
    return;
  }

  // The answer reopens a task that failed while its gate waited (failedTaskRefusesAdvance).
  const fence = { epoch: ctx.orchestrationEpoch, reviveFailed: ctx.status === 'failed' };

  // The close, the record and the reopen share one transaction, under the fence and the repository
  // lock first when the task failed, so a refused reopen leaves the gate parked, nothing recorded.
  const reopen = async (
    target: StepDefinition,
    targetRound: number,
    record: (tx: DbHandle) => Promise<void>,
    resetRange?: readonly string[],
  ): Promise<boolean> => {
    let applied = false;
    let appliedEpoch = fence.epoch;
    try {
      await withClaimRevival(db, ctx.taskId, async (tx) => {
        if (fence.reviveFailed) {
          await admitReopen(tx, ctx.taskId);
          const refusal = await refuseRevive(tx, ctx.taskId);
          if (refusal) throw new GateAnswerOvertaken('revive_refused', refusal.reason);
        }
        try {
          // The savepoint lets an unavailable CLI re-offer the gate without retaining a
          // reset. Reset takes the source with its ordered step batch before closing it;
          // gate close, target reset, choice, events and pointer all commit together.
          await tx.transaction(async (attempt) => {
            if (resetRange) {
              // A validation-only round can have checks but no implementation row.
              // Start at its first existing row in run-list order, on this savepoint.
              const prior = await attempt.query.taskSteps.findMany({
                where: and(
                  eq(schema.taskSteps.taskId, ctx.taskId),
                  eq(schema.taskSteps.round, targetRound),
                  inArray(schema.taskSteps.stepId, [...resetRange]),
                ),
                columns: { stepId: true },
              });
              const firstExisting = resetRange.find((id) => prior.some((row) => row.stepId === id));
              const reset = await resetStepAndDownstream(
                attempt,
                ctx.taskId,
                firstExisting ?? target.metadata.id,
                targetRound,
                fence.epoch,
                false,
                [gateRow.id],
                ctx.executionContract,
              );
              if (reset === 'superseded') throw new GateAnswerOvertaken('task_moved');
              appliedEpoch = reset?.newEpoch ?? fence.epoch;
            }
            await updateOwnedStep(attempt, gateRow.id, { status: 'done', endedAt: new Date() });
            await record(attempt);
            const pointed = await markTaskRunningWithStep(
              attempt,
              ctx.taskId,
              target.metadata.id,
              computeGlobalStepIndex(target.metadata.workflowType, target.metadata.index),
              targetRound,
              { ...fence, epoch: appliedEpoch },
            );
            if (!pointed) throw new GateAnswerOvertaken('task_moved');
          });
        } catch (err) {
          if (!(err instanceof FixRoundCliUnavailable)) throw err;
          const form = gateRow.formSchema as FormSchema;
          const title = 'CLI choice could not be applied';
          const field = fixRoundCliField(await fixRoundOptions(tx, ctx, targetRound, target));
          await updateOwnedStep(tx, gateRow.id, {
            status: 'waiting_form',
            endedAt: null,
            formValues: null,
            waitingStartedAt: new Date(),
            formSchema: {
              ...form,
              fields: form.fields.map((f) => {
                if (f.id === FIX_ROUND_CLI_FIELD) return field;
                // Prefill only the editor so clearing the text on resubmit stays authoritative.
                if (f.id === FIX_LOOP_INSTRUCTION_FIELD && f.type === 'textarea')
                  return { ...f, initialValue: instruction };
                return f;
              }),
              infoSections: [
                {
                  title,
                  body: fixRoundRefusalBody(err),
                  defaultOpen: true,
                },
                ...(form.infoSections ?? []).filter((s) => s.title !== title),
              ],
            },
          });
          if (fence.reviveFailed) await guardClaimRevival(tx, ctx.taskId);
          const [parked] = await tx
            .update(schema.tasks)
            .set({
              status: 'waiting_user',
              completedAt: null,
              errorMessage: null,
              updatedAt: new Date(),
            })
            .where(taskWriteTarget(ctx.taskId, fence))
            .returning({ id: schema.tasks.id });
          if (!parked) throw new GateAnswerOvertaken('task_moved');
          notApplied('cli_unavailable');
          return;
        }
        applied = true;
      });
      if (applied) ctx.orchestrationEpoch = appliedEpoch;
      return applied;
    } catch (err) {
      if (err instanceof GateAnswerOvertaken) {
        notApplied(err.code, err.refusal ? { refusal: err.refusal } : {});
        return false;
      }
      if (err instanceof StepSupersededError) {
        notApplied('row_not_owned');
        return false;
      }
      throw err;
    }
  };

  if (action === 'accept') {
    // Stand down every later fix-loop check + advance forward from the source step so the
    // remaining chain runs to gate 2 with the issues recorded but unresolved.
    const steps = await buildRunList(ctx, db);
    const idx = steps.findIndex((s) => s.metadata.id === gateRow.stepId);
    const next = idx < 0 ? undefined : steps[idx + 1];
    if (next) {
      const landed = await reopen(next, round, async (tx) => {
        await recordFixLoopAccepted(tx, ctx.taskId, gateRow.id);
        // A decision on this round's findings commits with the gate and pointer.
        // The helper's savepoint keeps telemetry failure from aborting that decision.
        await acceptRemainingReviewFindings(tx, ctx.taskId, round, 'fix-loop-gate');
        // The step id lets a later round's row of the same step find this Accept.
        await appendEvent(tx, ctx.taskId, gateRow.id, 'fix_loop.accepted', {
          round,
          stepId: gateRow.stepId,
        });
      });
      if (!landed) return;
      await enqueueAdvance(ctx.taskId, ctx.userId, next.metadata.id, round, ctx.orchestrationEpoch);
      return;
    }
    if (!(await closeGate())) {
      notApplied('row_not_owned');
      return;
    }
    await recordFixLoopAccepted(db, ctx.taskId, gateRow.id);
    await acceptRemainingReviewFindings(db, ctx.taskId, round, 'fix-loop-gate');
    await appendEvent(db, ctx.taskId, gateRow.id, 'fix_loop.accepted', {
      round,
      stepId: gateRow.stepId,
    });
    if (idx < 0) {
      await markTaskDeadOnStep(db, ctx, gateRow.id, round, gateRow.stepId, [gateRow.stepId]);
      return;
    }
    await markTaskCompleted(db, ctx.taskId, fence);
    return;
  }

  // 'continue' (default): grant one more round — re-enter implementation at round + 1.
  // The fix request for that round was recorded when the gate was raised.
  const target = await routableFixLoopTarget(db, ctx, gateRow.id);
  if (!target) {
    await closeGate();
    notApplied('no_routable_target');
    return;
  }
  const steps = await buildRunList(ctx, db);
  const targetIndex = steps.findIndex((step) => step.metadata.id === target.metadata.id);
  if (targetIndex < 0) throw new StepNotInRunListError(target.metadata.id);
  const resetRange = steps.slice(targetIndex).map((step) => step.metadata.id);
  const nextRound = round + 1;
  // A directive typed at the gate supersedes that recorded request. Written as a NEW event for
  // the same round rather than mutating the old one: task_events is append-only, and
  // loadFixLoopDiagnosis scans newest-first and takes the first row matching the round, so this
  // one wins with no schema change. Re-fingerprinting the round also stops the oscillation guard
  // from re-tripping on text the user has now arbitrated.
  const directive = instruction.trim();
  const prior =
    directive.length > 0 ? await loadRecordedDiagnosisForRound(db, ctx.taskId, nextRound) : null;
  const landed = await reopen(
    target,
    nextRound,
    async (tx) => {
      await recordFixRoundCliChoice(tx, ctx.userId, ctx.taskId, target, nextRound, cliProviderId);
      if (prior) {
        await recordFixLoopRequest(tx, ctx.taskId, gateRow.id, {
          diagnosis: buildGateDirectiveDiagnosis(directive, prior.diagnosis),
          sourceStepId: FIX_LOOP_GATE_SOURCE,
          round: nextRound,
          guidance: prior.guidance,
        });
      }
      await appendEvent(tx, ctx.taskId, gateRow.id, 'fix_loop.continued', {
        round: nextRound,
        directed: directive.length > 0,
      });
    },
    resetRange,
  );
  if (!landed) return;
  await enqueueAdvance(
    ctx.taskId,
    ctx.userId,
    target.metadata.id,
    nextRound,
    ctx.orchestrationEpoch,
  );
}

/** The fix-loop gate decision a submit carries: the job's formValues, else the row's saved ones. */
function readFixLoopGateAction(
  payload: TaskJobPayload,
  existing: { formValues: unknown } | undefined,
): { action: string; instruction: string; cliProviderId?: string } | null {
  const gateValues =
    payload.formValues ?? (existing?.formValues as Record<string, unknown> | null) ?? null;
  const action = gateValues?.[FIX_LOOP_ACTION_FIELD];
  if (typeof action !== 'string') return null;
  const raw = gateValues?.[FIX_LOOP_INSTRUCTION_FIELD];
  const provider = gateValues?.[FIX_ROUND_CLI_FIELD];
  return {
    action,
    instruction: typeof raw === 'string' ? raw : '',
    cliProviderId: typeof provider === 'string' ? provider : undefined,
  };
}

async function handleStartTask(
  db: Database,
  payload: TaskJobPayload,
  held: HeldTask,
): Promise<void> {
  const ctx = await resolveTaskContext(db, payload.taskId, held);
  if (!ctx) return;
  held.ctx = ctx;
  if (ctx.deadAt) {
    logger.info({ taskId: ctx.taskId }, 'start-task skipped: the task is dead');
    return;
  }
  if (ctx.status !== 'queued') {
    logger.info(
      { taskId: ctx.taskId, taskStatus: ctx.status },
      'start-task skipped: task is not queued',
    );
    return;
  }
  let steps: StepDefinition[];
  try {
    steps = await buildRunList(ctx, db);
  } catch (err) {
    if (!(err instanceof UnresolvedStepError) && !(err instanceof ExecutionContractError))
      throw err;
    // Before the claim, so a redelivered START on a task already running must not touch it.
    const marked = await markTaskDead(
      db,
      ctx.taskId,
      err instanceof PinnedStepSupportError ||
        err instanceof StepNotInRunListError ||
        err instanceof ExecutionContractError
        ? err.message
        : deadReasonFor(err.ids),
      {
        epoch: ctx.orchestrationEpoch,
        unresolved: err instanceof UnresolvedStepError ? err.ids : [],
        statuses: STARTABLE_TASK_STATUSES,
      },
    );
    if (marked) await killCliSandboxesForTask(ctx.taskId);
    if (marked) await resyncAfterTaskEnd(db, ctx.taskId);
    return;
  }
  const first = steps[0];
  if (!first) {
    await markTaskFailed(
      db,
      ctx.taskId,
      `no steps registered for workflow ${ctx.workflowType}`,
      ctx.orchestrationEpoch,
      STARTABLE_TASK_STATUSES,
    );
    return;
  }
  // A START redelivered or queued twice finds the task already started, and must not restart it.
  if (!(await claimTaskStart(db, ctx, first))) {
    logger.info(
      { taskId: ctx.taskId, taskStatus: ctx.status, epoch: ctx.orchestrationEpoch },
      'start-task skipped: the task is no longer waiting to start',
    );
    return;
  }
  held.claimedStepId = first.metadata.id;
  let startProviders: CliProviderRecord[] | undefined;
  await checkPinnedStepPersonas({
    db,
    taskId: ctx.taskId,
    repoPath: ctx.repoPath,
    customSteps: ctx.customSteps,
    runList: steps.map((s) => s.metadata.id),
    derivedRunPlan: ctx.derivedRunPlan,
    providerNameFor: async (stepId) => {
      startProviders ??= await loadProviders(db, ctx.userId);
      return personaProviderNameFor(db, ctx, stepId, startProviders);
    },
    record: (unresolved) =>
      appendEvent(db, ctx.taskId, null, AGENT_PERSONA_UNRESOLVED_EVENT, { ...unresolved }),
  });

  // This handler calls advanceStep DIRECTLY, so it bypasses handleAdvanceStep's pause gate
  // entirely — without this a task created (or retried) while paused would run its whole first
  // step. Hand the first step to the normal advance path instead and let that gate park it,
  // which also gives the task the poll loop it needs to resume itself.
  if (
    (await resolvePause(db, ctx.taskId)) ||
    (await moduleSchemaWaitMessage(db, first.metadata.id)) !== null ||
    (await providerHoldFor(db, ctx, first, 0, 0)) !== null
  ) {
    await enqueueAdvance(ctx.taskId, ctx.userId, first.metadata.id, 0, ctx.orchestrationEpoch);
    return;
  }
  // START runs its first step itself rather than through an advance, so it takes that step's hold
  // too: a pass a Stop cut off can still be on the step when a Retry queues this START.
  const release = await takeStepHold(stepHoldKey(ctx.taskId, first.metadata.id, 0));
  try {
    // The task is live, so a deactivation must count it; one already under way is waited out.
    const moduleDeactivation = await moduleDeactivationMessage(db, first.metadata.id, {
      lock: true,
    });
    const providers = await loadProviders(db, ctx.userId);
    const result = await advanceStep({
      ...stepRetryOptions(held),
      db,
      taskId: ctx.taskId,
      userId: ctx.userId,
      repoPath: ctx.repoPath,
      workspacePath: ctx.workspacePath,
      cliProviderId: ctx.cliProviderId,
      ignoreSavedStepClis: ctx.ignoreSavedStepClis,
      stepDef: first,
      validateResolvedForm: (values) =>
        assertInsightSelection(ctx, steps, first.metadata.id, values),
      validateMiningDispatch: (dispatches) =>
        assertInsightDispatch(ctx, steps, first.metadata.id, dispatches),
      // first === steps[0], so its run-list position (run_seq) is 0.
      runSeq: 0,
      providers,
      deps: workerDeps,
      epoch: ctx.orchestrationEpoch,
      moduleDeactivation,
    });
    held.verifyBeforeRetry = result.verifyBeforeRetry;
    await handleResult(db, ctx, first.metadata.id, result);
  } finally {
    release();
  }
}

/** The runtime this step's admission must budget for, or null when it will spawn none.
 *
 *  A declared kind ('ddev'/'app') is taken as-is — the step boots that runner itself. An
 *  'if-serving' step can rule out a boot or name a recovery runner first. Otherwise it
 *  defers to classifyRuntime, the SAME predicate ensureAppServing uses to
 *  decide whether it boots anything: 'none' (no .ddev/config.yaml, no 01a-app-boot row) and
 *  'host' (legacy on-worker boot, no container) both mean no runner will exist, so the step must
 *  not queue for a slot it will never use. Gating on the static flag instead parked plain
 *  code-only tasks — 07/07b/08 are in every execution path's SPINE — behind a pool they cost
 *  nothing in.
 *
 *  Fails SAFE: a classification error keeps the gate (as 'ddev', the heavier weight) rather than
 *  waving a possibly-real runner past the pool. */
async function resolveAdmissionRuntimeKind(
  db: Database,
  ctx: ResolvedTaskContext,
  step: StepDefinition,
  round: number,
  hasDetection: boolean,
): Promise<'ddev' | 'app' | null> {
  if (step.needsRuntime !== 'if-serving') return step.needsRuntime ?? null;
  try {
    const input = { db, taskId: ctx.taskId, repoPath: ctx.repoPath, round };
    if (step.runtimeForAdmission) {
      const kind = await step.runtimeForAdmission(input, hasDetection);
      if (kind !== 'if-serving') return kind;
    }
    const spec = await classifyRuntime({ ...input, logger });
    return admissionKindFromRuntimeMode(spec.mode);
  } catch (err) {
    logger.warn(
      { err, taskId: ctx.taskId },
      'runtime classification failed; gating this step as a ddev runtime',
    );
    return 'ddev';
  }
}

/** Has the orchestrator moved past `(stepId, round)`?
 *
 *  True only on EVIDENCE — the task points at a different step or round. A null
 *  `currentStepId` (a task that has not advanced yet) is NOT evidence and answers false,
 *  so a duplicate delivery there still re-drives its hand-off rather than stranding.
 *
 *  Exported for the unit test: handleAdvanceStep itself needs the whole worker surface
 *  (db, queues, registry, providers) to call, so the predicate is the testable part. */
export function advanceChainHasMoved(
  task: { currentStepId: string | null; currentRound: number },
  stepId: string,
  round: number,
): boolean {
  if (task.currentStepId === null) return false;
  return task.currentStepId !== stepId || task.currentRound !== round;
}

const FAILED_ADVANCE_SKIPPED = 'advance-step skipped: the task failed and nothing has reopened it';

async function handleAdvanceStep(
  db: Database,
  payload: TaskJobPayload,
  jobId: string | undefined,
  jobTimestamp: number | undefined,
  held: HeldTask,
): Promise<void> {
  const ctx = await resolveTaskContext(db, payload.taskId, held);
  if (!ctx) return;
  held.ctx = ctx;
  // Terminal task: nothing may advance it, ever. Cancel does not purge the task's queued or
  // delayed advance jobs, so a park loop kept ticking on a cancelled task and the park's own
  // pointer stamp (markTaskRunningWithStep, which clears completedAt by design for auto-resume)
  // flipped it back to `running` one poll after the user cancelled it — repeatedly, re-destroying
  // its worktree and auth volumes each round. Cancel now also bumps the epoch so these jobs are
  // dropped as stale; this guard is what protects the ones already in flight.
  if (ctx.status === 'cancelled' || ctx.status === 'completed') {
    logger.info(
      { taskId: ctx.taskId, stepId: payload.stepId, taskStatus: ctx.status },
      'advance-step skipped: task is terminal',
    );
    return;
  }
  if (ctx.deadAt) {
    logger.info(
      { taskId: ctx.taskId, stepId: payload.stepId },
      'advance-step skipped: the task is dead',
    );
    return;
  }
  if (!payload.stepId) {
    throw new Error('advance-step requires stepId');
  }

  // A claimed START owes only a running task its first hand-off. A park that
  // committed despite a lost reply must keep its marker and its waiting status.
  if (held.claimedStepId && ctx.status !== 'running') return;
  const round = payload.round ?? 0;

  // Every advance with no answer is queued for the step the task points at, so one for a step and
  // round it has moved past is left over, such as one queued before a restart for a row boot
  // requeued as abandoned, and must not claim that row and point the task back at it.
  if (payload.formValues == null && advanceChainHasMoved(ctx, payload.stepId, round)) {
    await foldAbandonedPark(db, ctx.taskId, payload.stepId, round);
    logger.warn(
      {
        taskId: ctx.taskId,
        stepId: payload.stepId,
        round,
        currentStepId: ctx.currentStepId,
        currentRound: ctx.currentRound,
      },
      'advance-step skipped: the task has moved past this step',
    );
    return;
  }

  const stepDef = resolveTaskStep(ctx, payload.stepId);
  if (!stepDef) {
    // Only the step the task stands on can kill it; any other job, answered ones included, is stale.
    if (payload.stepId !== ctx.currentStepId || round !== ctx.currentRound) {
      logger.warn(
        { taskId: ctx.taskId, stepId: payload.stepId, round, currentStepId: ctx.currentStepId },
        'advance-step skipped: an unregistered step the task is not on',
      );
      return;
    }
    await markTaskDeadFromJob(db, ctx.taskId, deadReasonFor([payload.stepId]), {
      epoch: ctx.orchestrationEpoch,
      unresolved: [payload.stepId],
      stepId: payload.stepId,
      round,
    });
    return;
  }

  // Concurrency guard: only one step of a task may execute at a time. A stale or
  // re-delivered advance-step — e.g. a queued job that survived a Retry/reset and
  // is replayed on worker restart — must NOT run a step while another is already
  // active; that is exactly how two steps end up running in parallel. handleResult
  // marks the prior step terminal BEFORE enqueuing the next, so a legitimate
  // hand-off never sees another active step here. Skipping returns normally, so
  // the stale job completes (leaves the queue) and is never re-delivered.
  const otherActive = await db
    .select({
      id: schema.taskSteps.id,
      stepId: schema.taskSteps.stepId,
      status: schema.taskSteps.status,
    })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, ctx.taskId),
        ne(schema.taskSteps.stepId, payload.stepId),
        inArray(schema.taskSteps.status, ['running', 'waiting_cli', 'waiting_form']),
      ),
    )
    .limit(1);
  if (otherActive[0]) {
    logger.warn(
      {
        taskId: ctx.taskId,
        stepId: payload.stepId,
        activeStepId: otherActive[0].stepId,
        activeStatus: otherActive[0].status,
      },
      'advance-step skipped: another step is already active (stale/duplicate job)',
    );
    // This advance was the parked step's poll tick, and skipping ends the chain (no re-enqueue
    // below). Close its park: it is blocked behind the active step now, not queued for a slot,
    // and an open marker with no loop to fold it would tick idle for as long as the other step
    // works — billing the same wall clock twice.
    await foldAbandonedPark(db, ctx.taskId, payload.stepId, round);
    // Say so on the BLOCKER's row. Skipping used to be silent in the DB, so a task whose
    // active step had died kept showing that step's last message ("Waiting for AI analysis…")
    // while nothing ran — no signal anywhere that an advance was being refused. Best-effort:
    // a failed write must not turn a skip into a job failure.
    await db
      .update(schema.taskSteps)
      .set({
        statusMessage: blockedByActiveStepMessage(payload.stepId),
        updatedAt: new Date(),
      })
      .where(eq(schema.taskSteps.id, otherActive[0].id))
      .catch((err) => logger.warn({ err, taskId: ctx.taskId }, 'block-reason write failed'));
    return;
  }

  const existingRows = await db
    .select()
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, ctx.taskId),
        eq(schema.taskSteps.stepId, payload.stepId),
        eq(schema.taskSteps.round, round),
      ),
    )
    .limit(1);
  const existing = existingRows[0];

  // An advance queued before the task failed, such as one a fan-out's agent queued and the step's
  // hold deferred behind the pass that then failed the step, would otherwise revive the task and run
  // the step again.
  const gateAnswerAfterFailure = gateAnswerSentAfterFailure(
    readFixLoopGateAction(payload, undefined) !== null,
    ctx.completedAt,
    jobTimestamp,
  );
  const maintenance = ctx.status === 'failed' ? await readMaintenanceState(ctx.taskId) : 'normal';
  if (maintenance === 'unreadable') throw new MaintenanceStateUnreadable();
  const newWorkHeld = ctx.status === 'failed' && holdsNewWork(maintenance);
  if (
    failedTaskRefusesAdvance(
      ctx.status,
      existing?.status,
      payload.formValues != null,
      gateAnswerAfterFailure,
      newWorkHeld,
    )
  ) {
    logger.info(
      {
        taskId: ctx.taskId,
        stepId: payload.stepId,
        round,
        rowStatus: existing?.status ?? null,
        newWorkHeld,
      },
      FAILED_ADVANCE_SKIPPED,
    );
    return;
  }

  // Every write that reopens a failed row changes its status first, so an advance finding one is
  // the job that died between failing the step and failing the task: finish that, as the re-driver would.
  if (existing?.status === 'failed') {
    const finished = await finishFailedStep(
      db,
      ctx,
      payload.stepId,
      existing,
      existing.errorMessage ?? 'the step failed',
      ['running'],
    );
    logger.warn(
      { taskId: ctx.taskId, stepId: payload.stepId, round, finished },
      'advance-step: the row had failed; failed the task instead of running it',
    );
    return;
  }

  // Already finalized at this round — a duplicate delivery must NOT re-run apply().
  // A second job that arrives after the first finished, or was deferred behind it
  // (holdStepAdvance), finds the row done here. MEASURED on 08-phase-5-verify before
  // this guard: two step.done events 0.63s apart with no retry between, so its verify
  // commands ran twice. Free on a repo with no test runner, a duplicated test suite on
  // one that has them. It slipped the other-active guard by a hair too — that read ran
  // in the same instant the successor's row was being created, so it saw nothing active.
  //
  // Re-drive the hand-off ONLY on evidence the chain has not moved (the task still
  // points at this step + round), with the result the row finished with
  // (finishedStepResult). Re-driving unconditionally would enqueue an advance
  // for an already-done successor, which would re-drive ITS successor, cascading; never
  // re-driving would strand the chain when a job dies between advanceStep and
  // handleResult (adjacent lines in one try block). Same rule as the pause guard below:
  // act on positive evidence, not on a bare mismatch.
  if (existing?.status === 'done') {
    const chainMoved = advanceChainHasMoved(ctx, payload.stepId, round);
    const gate = chainMoved ? null : readFixLoopGateAction(payload, existing);
    const redriven =
      chainMoved || gate ? null : await finishedStepResult(db, ctx.taskId, stepDef, existing);
    logger.warn(
      {
        taskId: ctx.taskId,
        stepId: payload.stepId,
        round,
        chainMoved,
        path: gate ? 'gate' : redriven ? 'redriven' : 'none',
        redrivenStatus: redriven?.status ?? null,
      },
      'advance-step skipped: step already done (duplicate delivery)',
    );
    if (gate) {
      await resolveFixLoopGate(
        db,
        ctx,
        existing,
        gate.action,
        round,
        gate.instruction,
        gate.cliProviderId,
      );
    } else if (redriven) {
      await handleResult(db, ctx, payload.stepId, redriven, { redrive: true });
    }
    return;
  }

  // The park already spent the one-shot pause. Re-entering the runner on a
  // lost hand-off could auto-submit the form or invalidate an answer in flight.
  // A retry finishes only a park written after its job was queued. An older park
  // is what the job came for (an auto-continue wake-up), so it runs normally.
  const resumePark =
    (held.claimedStepId ||
      (held.retryTimestamp != null &&
        existing?.waitingStartedAt != null &&
        existing.waitingStartedAt.getTime() >= held.retryTimestamp)) &&
    payload.formValues == null &&
    existing?.status === 'waiting_form' &&
    existing.waitingStartedAt != null;
  const stale = staleSubmitAction(existing, payload.formValues != null, jobTimestamp, ctx.status);
  if (stale !== 'proceed') {
    logger.warn(
      { taskId: ctx.taskId, stepId: payload.stepId, round, jobId, stale },
      'advance-step skipped: a submit sent before this form was reopened',
    );
    if (stale === 'drop') return;
  }
  if ((resumePark || stale === 'repark') && existing) {
    await handleResult(db, ctx, payload.stepId, {
      status: 'waiting_form',
      row: existing,
      formSchema: existing.formSchema as FormSchema,
    });
    return;
  }

  // Finalized out-of-band — a user Skip via the api set this step to 'skipped'.
  // Don't re-run it; advance to the next step from the registry run list (the api
  // can't see unmaterialized future steps to compute the next step itself).
  if (existing?.status === 'skipped') {
    // The row is terminal before any delivery hands it off, so every delivery may repeat the event.
    await handleResult(
      db,
      ctx,
      payload.stepId,
      { status: 'skipped', row: existing },
      { redrive: true },
    );
    return;
  }

  // Fix-loop escalation gate: a submission carrying the gate's decision field resolves
  // the action (continue / accept / abort) here instead of re-running the parked step.
  const gate = readFixLoopGateAction(payload, existing);
  if (existing && gate) {
    await resolveFixLoopGate(
      db,
      ctx,
      existing,
      gate.action,
      round,
      gate.instruction,
      gate.cliProviderId,
    );
    return;
  }

  const formValues = payload.formValues ?? existing?.formValues ?? undefined;

  // Stamp the step's position in the run list as run_seq (the run-order display key).
  const runList = await buildRunList(ctx, db);
  const runIdx = runList.findIndex((s) => s.metadata.id === payload.stepId);
  const entryGuard = await decideGuardEntry(db, ctx, payload.stepId, round, existing, runList);
  if (entryGuard.kind === 'skipped') {
    await handleResult(
      db,
      ctx,
      payload.stepId,
      { status: 'skipped', row: entryGuard.entry },
      { redrive: true },
    );
    return;
  }
  if (entryGuard.kind === 'retry') {
    if (held.lastAttempt) {
      await failStepTransition(
        db,
        ctx,
        entryGuard.row,
        'guard-decision-invalid: retries-exhausted',
      );
      return;
    }
    throw new GuardRetry();
  }
  if (entryGuard.kind === 'refused') {
    await failStepTransition(
      db,
      ctx,
      entryGuard.row,
      `guard-decision-invalid: ${entryGuard.reason}`,
    );
    return;
  }
  if (entryGuard.kind === 'stale') {
    logger.info({ taskId: ctx.taskId, stepId: payload.stepId }, 'guard entry superseded');
    return;
  }
  const memberRefusal = await checkGuardMembership(db, ctx, payload.stepId, round);
  if (memberRefusal) {
    const row =
      existing ??
      (await upsertRow(db, ctx.taskId, stepDef, round, runIdx >= 0 ? runIdx : undefined));
    await failStepTransition(db, ctx, row, `guard-member-refused: ${memberRefusal.reason}`);
    return;
  }
  // Refuse an old/custom pin before allowing its human selection to dispatch an editor.
  if (
    (payload.stepId === '08e-insights-triage' || payload.stepId === '10-gate-3-commit') &&
    Array.isArray(formValues?.selectedInsights) &&
    formValues.selectedInsights.length > 0
  ) {
    try {
      assertInsightSelection(ctx, runList, payload.stepId, formValues);
    } catch (err) {
      if (!(err instanceof InsightRunListError)) throw err;
      const row =
        existing ??
        (await upsertRow(db, ctx.taskId, stepDef, round, runIdx >= 0 ? runIdx : undefined));
      await failStepTransition(db, ctx, row, err.message);
      return;
    }
  }

  // Pause gate (per-task Pause button, or the admin global switch). Held at the STEP BOUNDARY:
  // it fires only for an advance that would START new work — no row yet, or a row still
  // `pending`. Every other status is a CONTINUATION of work already paid for and runs through:
  // resumeStepIfLinked re-drives a `waiting_cli` step so its apply() can consume the invocation
  // that just ended, and a form submit re-drives `waiting_form`. That is what makes "pause after
  // the current CLI execution finishes" literally true — the run in flight completes, its step
  // reaches `done`, and the NEXT step is the one held. Holding the continuation instead would
  // strand the task at `waiting_cli` with an ended invocation, which is exactly the shape the
  // boot reconciler re-dispatches, so it would eventually burn a fresh CLI call anyway.
  //
  // Placed BEFORE the runtime-admission block so the two parks can never both own the loop: this
  // one returns, so a held task never reaches the admission gate. Deliberately AFTER the
  // terminal/epoch/other-active/duplicate guards — a stale or duplicate advance must still be
  // dropped rather than converted into a second park loop.
  // Claim polls retain their stamp and take these same pause/provider gates below,
  // before the continuation can merge or publish its journal.
  const fresh = existing == null || (existing.status === 'pending' && !existing.claimWaitId);
  // A newly reachable dormant tail is a skip, so it must not introduce a pause/provider hold.
  const dormantInsight =
    fresh &&
    isConditionalInsightStep(ctx, payload.stepId) &&
    !(await insightStepActive(db, ctx.taskId, round, payload.stepId));
  const pause = fresh && !dormantInsight ? await resolvePause(db, ctx.taskId) : null;
  if (
    !pause &&
    existing?.status === 'pending' &&
    hasIntegrationContinuation(existing.integrationWait) &&
    invalidRequirementsFailure(stepDef) === null
  ) {
    const resolution = await resolveDispatchIntegrations(
      db,
      ctx.taskId,
      stepIntegrationRequirements(stepDef),
    );
    if (!resolution.ok && resolution.blocked) {
      await parkForIntegrations(db, ctx, stepDef, existing, resolution.blocked);
      return;
    }
    // A resolved account or an unrelated hard failure goes through the runner's current
    // resolver. Never use the account captured when the wait began.
  }
  const schemaWait = pause ? null : await moduleSchemaWaitMessage(db, payload.stepId);
  if (schemaWait !== null && !fresh) {
    // A started row keeps its status (a pending park would ask shouldRun again on resume),
    // so only its advance waits.
    await enqueueAdvance(ctx.taskId, ctx.userId, payload.stepId, round, ctx.orchestrationEpoch, {
      delayMs: MODULE_SCHEMA_POLL_MS,
    });
    logger.debug(
      { taskId: ctx.taskId, stepId: payload.stepId, round },
      'module schema: deferred a continuation (schema setup has not finished)',
    );
    return;
  }
  const providerWait =
    pause || schemaWait !== null || !fresh || dormantInsight
      ? null
      : await providerHoldFor(db, ctx, stepDef, round, runIdx);
  const hold = pause
    ? { message: pauseParkMessage(pause), pollMs: PAUSE_POLL_MS, label: 'pause', scope: pause }
    : schemaWait !== null
      ? {
          message: schemaWait,
          pollMs: MODULE_SCHEMA_POLL_MS,
          label: 'module schema',
          scope: undefined,
        }
      : providerWait !== null
        ? {
            message: providerWait.message,
            pollMs: PROVIDER_HOLD_POLL_MS,
            label: 'provider hold',
            scope: undefined,
          }
        : null;
  if (hold) {
    // Same duplicate-park-loop rule the runtime park uses, and for the same reason: a park
    // re-drives itself on a delayed job, so two advances for one task would each spawn a loop
    // and both tick a wait. Drop only on EVIDENCE that another loop owns the task (the
    // pointed-at step is itself live or parked) — a bare current_step_id mismatch is normal for
    // a step that parks before it ever runs, and acting on that alone wedges the task.
    if (
      ctx.currentStepId !== null &&
      (payload.stepId !== ctx.currentStepId || round !== ctx.currentRound) &&
      (await isStepLive(db, ctx.taskId, ctx.currentStepId, ctx.currentRound))
    ) {
      await foldAbandonedPark(db, ctx.taskId, payload.stepId, round);
      logger.info(
        { taskId: ctx.taskId, stepId: payload.stepId, round, scope: hold.scope },
        `${hold.label}: dropped a duplicate park loop (another live step owns this task)`,
      );
      return;
    }
    const row = await upsertRow(db, ctx.taskId, stepDef, round, runIdx >= 0 ? runIdx : undefined);
    const message = hold.message;
    // `pending` + a live waiting_started_at is the park signature computeStepContribution bills
    // as IDLE, so a hold costs the task no phantom work. deriveSlotWait reads the same shape as
    // a runtime-slot wait, which is why it takes an explicit `paused` flag and returns null.
    const alreadyParked = row.status === 'pending' && row.waitingStartedAt !== null;
    const pointer = {
      stepId: payload.stepId,
      stepIndex: computeGlobalStepIndex(stepDef.metadata.workflowType, stepDef.metadata.index),
      round,
    };
    let holds: boolean;
    if (alreadyParked) {
      // Re-park tick: refresh the copy + the updated_at heartbeat only. Re-stamping the marker
      // would restart the wait clock every poll, and re-folding would double-count the open park.
      holds = await writeFencedPark(
        db,
        ctx,
        row.id,
        {
          statusMessage: message,
          providerWaitProviderId: providerWait?.providerId ?? null,
          updatedAt: new Date(),
        },
        payload.stepId !== ctx.currentStepId || round !== ctx.currentRound ? pointer : null,
        { clearIntegrationCause: !pause },
      );
    } else {
      // First park: fold whatever the row carried into carried_* (an OPEN span reclassifies to
      // idle, so a step interrupted mid-run cannot bill the hold as work), reset the live timing
      // and open the marker. iterations/output/detect are PRESERVED — a pause is a hold, not a
      // reset, so the step resumes rather than re-running from scratch.
      holds = await writeFencedPark(
        db,
        ctx,
        row.id,
        {
          status: 'pending',
          startedAt: null,
          endedAt: null,
          idleMs: 0,
          waitingStartedAt: new Date(),
          userActiveMs: 0,
          statusMessage: message,
          providerWaitProviderId: providerWait?.providerId ?? null,
          updatedAt: new Date(),
        },
        pointer,
        { foldRun: true, clearIntegrationCause: !pause },
      );
    }
    if (!holds) {
      logger.info(
        { taskId: ctx.taskId, stepId: payload.stepId, round },
        `${hold.label}: park dropped (a Retry or a Stop overtook this advance)`,
      );
      return;
    }
    await foldOtherTaskParks(db, ctx.taskId, row.id);
    // The poll loop IS the resume mechanism: clearing paused_at (or flipping the admin switch
    // off) needs no sweep and no re-drive, because the next tick simply falls through. Delayed
    // BullMQ jobs survive a worker restart, so a hold outlives a redeploy.
    await enqueueAdvance(ctx.taskId, ctx.userId, payload.stepId, round, ctx.orchestrationEpoch, {
      delayMs: hold.pollMs,
    });
    const parkedFields = { taskId: ctx.taskId, stepId: payload.stepId, round, scope: hold.scope };
    if (pause === 'unreadable') {
      logger.warn(parkedFields, 'pause: parked step (the pause state cannot be read)');
    } else if (pause) {
      logger.info(parkedFields, 'pause: parked step (task is held)');
    } else if (providerWait !== null) {
      if (alreadyParked) {
        logger.debug(parkedFields, 'provider hold: still parked (the CLI provider is disabled)');
      } else {
        logger.info(parkedFields, 'provider hold: parked step (the CLI provider is disabled)');
      }
    } else if (alreadyParked) {
      logger.debug(parkedFields, 'module schema: still parked (schema setup has not finished)');
    } else {
      logger.info(parkedFields, 'module schema: parked step (schema setup has not finished)');
    }
    return;
  }

  // A claim poll owns its retained inputs and stamp. It reaches the continuation
  // before runtime admission or ordinary pending pickup can start implementation.
  if (existing?.claimWaitId) {
    const params = {
      db,
      taskId: ctx.taskId,
      userId: ctx.userId,
      repoPath: ctx.repoPath,
      workspacePath: ctx.workspacePath,
      cliProviderId: ctx.cliProviderId,
      ignoreSavedStepClis: ctx.ignoreSavedStepClis,
      stepDef,
      round,
      providers: await loadProviders(db, ctx.userId),
      deps: workerDeps,
      epoch: ctx.orchestrationEpoch,
    };
    // The release sync merges into, and proves ancestry in, the task's own worktree; the shared
    // params stay on the repository root, as every other dispatch builds them.
    const pointer = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { worktreeBranch: true, worktreePath: true },
    });
    const worktree = decidedWorktreePath(
      await loadTaskWorktreeDecision(db, {
        taskId: ctx.taskId,
        columnBranch: pointer?.worktreeBranch,
        columnPath: pointer?.worktreePath,
      }),
      ctx.repoPath,
    );
    const claimCtx = await buildStepContext(
      { ...params, workspacePath: worktree ?? ctx.repoPath },
      existing,
      new AbortController().signal,
      () => {},
    );
    await pollClaimPark(claimCtx, existing, params, {
      hold: async () => {
        const pause = await resolvePause(db, ctx.taskId);
        if (pause) return { message: pauseParkMessage(pause), pollMs: PAUSE_POLL_MS };
        const provider = await providerHoldFor(db, ctx, stepDef, round, runIdx);
        return provider
          ? {
              message: provider.message,
              pollMs: PROVIDER_HOLD_POLL_MS,
              providerId: provider.providerId,
            }
          : null;
      },
      enqueueAdvance: (delayMs) =>
        enqueueAdvance(
          ctx.taskId,
          ctx.userId,
          payload.stepId!,
          round,
          ctx.orchestrationEpoch,
          delayMs ? { delayMs, claimWaitId: existing.claimWaitId! } : undefined,
        ),
    });
    return;
  }

  // Runtime-pool admission (task level): a step that brings up the per-task runtime must not
  // overcommit the machine-aware runtime limit. When the pool is full and this task holds no
  // runner yet, PARK — surface the wait on the step row, release this worker, and re-drive the
  // advance after a short delay (the delayed job persists across restarts). A task already
  // holding its runner, or a free slot, is admitted immediately, so only the FIRST bring-up (or
  // a re-boot after the runner was reaped) can park. The in-process acquireRuntimeSlot gate
  // remains the last-resort backstop for the rare pre-check -> cold-boot race. A null kind means
  // this step will spawn no runner at all, so it takes no gate, no queue ticket and no
  // reservation — see resolveAdmissionRuntimeKind.
  // A step of a deactivated module asks its shouldRun nothing and takes no slot here;
  // advanceStep fails its row.
  const moduleDeactivation = await moduleDeactivationMessage(db, payload.stepId);
  const moduleOff =
    moduleDeactivation !== null || moduleSchemaFailedMessage(payload.stepId) !== null;
  // A fresh step whose own shouldRun says skip takes no slot, ticket or preemption first.
  const skipsBeforeAdmission =
    !moduleOff &&
    stepDef.needsRuntime &&
    stepDef.shouldRun &&
    (existing == null || isFreshStepEntry(existing.status))
      ? await willSkipBeforeAdmission(
          { ...ctx, db, stepDef, round, providers: await loadProviders(db, ctx.userId) },
          await upsertRow(db, ctx.taskId, stepDef, round, runIdx >= 0 ? runIdx : undefined),
        )
      : false;
  const runtimeKind =
    stepDef.needsRuntime && !moduleOff && !skipsBeforeAdmission
      ? await resolveAdmissionRuntimeKind(db, ctx, stepDef, round, existing?.detectOutput != null)
      : null;
  if (runtimeKind) {
    const admission = await runtimeAdmission(ctx.taskId, runtimeKind);
    if (admission.decision === 'park') {
      // One park loop per task. A park re-drives itself on a delayed job, so a second advance
      // for the same task would re-park forever alongside the real loop — two loops re-parking
      // one task every 15s, both ticking a wait (observed: 06a-db-migrate round 0 alongside
      // 07b-phase-4-validate round 1). The epoch guard cannot catch that: reconcile re-drives an
      // abandoned step at the task's CURRENT epoch, so both jobs look live.
      //
      // Dropping requires EVIDENCE that another loop owns the task, never just a current_step_id
      // mismatch. That pointer is stamped only by a step that actually RUNS, so a step which
      // parks before running leaves it addressing an earlier step — and a mismatch-only rule
      // killed the ONLY loop of such a task, wedging it with no queued advance at all
      // (bf88b9a5: pointer at 07-phase-2-implement while its live park sat on 06a-db-migrate).
      // So drop only when the pointed-at step is ITSELF live or parked; the park below then
      // stamps the pointer, which makes the loops converge — the first to park owns the task and
      // the other drops itself on its next tick.
      if (
        ctx.currentStepId !== null &&
        (payload.stepId !== ctx.currentStepId || round !== ctx.currentRound) &&
        (await isStepLive(db, ctx.taskId, ctx.currentStepId, ctx.currentRound))
      ) {
        await foldAbandonedPark(db, ctx.taskId, payload.stepId, round);
        logger.info(
          {
            taskId: ctx.taskId,
            stepId: payload.stepId,
            round,
            currentStepId: ctx.currentStepId,
            currentRound: ctx.currentRound,
          },
          'runtime admission: dropped a duplicate park loop (another live step owns this task)',
        );
        return;
      }
      const row = await upsertRow(db, ctx.taskId, stepDef, round, runIdx >= 0 ? runIdx : undefined);
      // Report the REAL queue: position among the parked tasks and how many are parked. The
      // previous line printed `busy - max + 1` as "N ahead in the queue", which is the number of
      // runners that must free — always 1 at an exactly-full pool, whether one task waits or ten
      // — and read as "one slot away". Both numbers come from the FIFO park queue and the poll
      // re-runs every RUNTIME_PARK_POLL_MS, so the position counts down as capacity frees. The
      // MB figures say WHY it waits: a light runner queued behind a DDEV reads very differently
      // from one that cannot fit at all.
      const parkMessage = admission.sizingFailed
        ? 'Runtime limits could not be read. This step will retry automatically. An admin should check the worker log or the runtime settings.'
        : admission.listingFailed
          ? 'Waiting for Docker to list running containers so runtime capacity can be checked'
          : admission.unreadable
            ? 'Waiting for the configuration store — the runtime limits cannot be read, so this step is held until they can'
            : `Waiting for a free runtime slot — #${admission.position} of ${admission.waiting} ` +
              `waiting (${admission.busyMb} MB of ${admission.budgetMb} MB in use, ` +
              `this one needs ${admission.myWeightMb} MB)`;
      // `pending` + a live waiting_started_at is this park's structural signature: every other
      // pending writer nulls the marker, so deriveSlotWait (@haive/shared) reads exactly this
      // row as "queued for a runtime slot" and computeStepContribution bills the open wait as
      // idle. The re-park below must therefore keep the SAME marker instead of re-stamping it.
      const alreadyParked = row.status === 'pending' && row.waitingStartedAt !== null;
      const pointer = {
        stepId: payload.stepId,
        stepIndex: computeGlobalStepIndex(stepDef.metadata.workflowType, stepDef.metadata.index),
        round,
      };
      let holds: boolean;
      if (alreadyParked) {
        // Re-park (once per RUNTIME_PARK_POLL_MS): refresh the queue-position copy and the
        // updated_at heartbeat only — that heartbeat is what distinguishes "still queued" from
        // "the poll loop died and the task is wedged" (deriveSlotWait's `stale`). Deliberately
        // NOT the fold+reset below: re-running it would fold the open park into carried_idle
        // while the marker kept ticking (double count), and re-stamping the marker would
        // restart the wait clock every poll so the reported wait never grew past 15s.
        // Re-assert the pointer if it drifted while this step stayed parked. The stamp below runs
        // on the FIRST park only, so a pointer left addressing some other step (a `done` row, say
        // — nothing re-points it back) would keep deriveSlotWait from finding this park at all and
        // the queued badge would silently vanish. Guarded, so a matching pointer writes nothing.
        holds = await writeFencedPark(
          db,
          ctx,
          row.id,
          { statusMessage: parkMessage, updatedAt: new Date() },
          payload.stepId !== ctx.currentStepId || round !== ctx.currentRound ? pointer : null,
          { clearIntegrationCause: true },
        );
      } else {
        // First park: re-queue the step to a clean PENDING state, not just a message. A step
        // parked after an interrupted run is still `running` with an open started_at, which
        // bills the whole park as phantom work AND renders as running (expanded terminals,
        // buried banner). Fold the open run's timing into carried_* (computeFoldContribution
        // reclassifies an OPEN span to idle, so the phantom "work" becomes carried_idle and
        // work+idle still reconciles with wall), then reset the live timing and OPEN the park
        // marker. iterations/output/detect are PRESERVED so it RESUMES when a slot frees — a
        // park is a transient resource wait, not a reset (the pending->running re-run folds the
        // park into carried_idle_ms and stamps a fresh started_at, step-runner.ts).
        // A parked step IS what the task is working on, so point current_step_id/current_round at
        // it. Only a step that RUNS stamped them before, which left the pointer addressing an
        // earlier step for the whole park — that stale pointer is what the drop rule above and
        // deriveSlotWait (@haive/shared) both read, so a parked step showed no queued badge and
        // could have its own loop mistaken for a duplicate. First park only: a re-park must not
        // rewrite the task row every 15s, and by then the pointer is already correct.
        holds = await writeFencedPark(
          db,
          ctx,
          row.id,
          {
            status: 'pending',
            startedAt: null,
            endedAt: null,
            idleMs: 0,
            waitingStartedAt: new Date(),
            userActiveMs: 0,
            statusMessage: parkMessage,
            updatedAt: new Date(),
          },
          pointer,
          { foldRun: true, clearIntegrationCause: true },
        );
      }
      if (!holds) {
        logger.info(
          { taskId: ctx.taskId, stepId: payload.stepId, round },
          'runtime admission: park dropped (a Retry or a Stop overtook this advance)',
        );
        return;
      }
      // Exactly one open park marker per task: close any left by a loop that vanished without
      // folding (a park chain ends whenever its advance is skipped or dropped, and a dead loop
      // cannot close its own marker), so no wait keeps ticking for a step nothing drives. On EVERY
      // tick, not just the first park — a leftover can appear after this step first parked (that
      // is exactly how it happens: the rival loop dies later), and the statement matches no rows
      // in the normal case.
      await foldOtherTaskParks(db, ctx.taskId, row.id);
      await enqueueAdvance(ctx.taskId, ctx.userId, payload.stepId, round, ctx.orchestrationEpoch, {
        delayMs: RUNTIME_PARK_POLL_MS,
      });
      if (admission.unreadable) {
        logger.warn(
          { taskId: ctx.taskId, stepId: payload.stepId, runtimeKind },
          'runtime admission: parked step (capacity cannot be read)',
        );
        return;
      }
      logger.info(
        {
          taskId: ctx.taskId,
          stepId: payload.stepId,
          runtimeKind,
          busyMb: admission.busyMb,
          budgetMb: admission.budgetMb,
          myWeightMb: admission.myWeightMb,
          position: admission.position,
          waiting: admission.waiting,
        },
        'runtime admission: parked step (pool full, no free capacity)',
      );
      return;
    }
  }

  // The worker is about to EXECUTE this step, so the task is running — say so before the work
  // starts. Nothing else on this path does: the api's /submit writes the step row and enqueues
  // this job without touching `tasks`, and handleResult only flips back to running when it hands
  // off to the NEXT step (or on waiting_cli). A form submit therefore left the task at
  // `waiting_user` for the whole apply(), so 01c-ddev-env advertised "waiting on user" in the
  // listing for the ~2 min its DDEV boot ran while the step row already said `running`. Covers
  // every re-entry (submit / clarify / resume / retry) in one place and re-asserts the
  // current_step pointer. Idempotent on the forward walk (handleResult already stamped it), and
  // a step that parks straight into waiting_form/waiting_pr is re-marked by handleResult after.
  const running = await markTaskRunningWithStep(
    db,
    ctx.taskId,
    payload.stepId,
    computeGlobalStepIndex(stepDef.metadata.workflowType, stepDef.metadata.index),
    round,
    {
      epoch: ctx.orchestrationEpoch,
      reviveFailed: ctx.status === 'failed',
    },
  ).catch(async (err: unknown) => {
    // The fenced reopen can throw (MaintenanceStateUnreadable); the reservation would otherwise
    // hold a slot for its 45-min expiry, since the try/finally below is not reached.
    if (runtimeKind) await releaseRuntimeReservation(ctx.taskId);
    throw err;
  });
  if (!running) {
    logger.info(
      { taskId: ctx.taskId, stepId: payload.stepId, round },
      'advance-step skipped: a Retry or a Stop overtook it before the step ran',
    );
    if (runtimeKind) await releaseRuntimeReservation(ctx.taskId);
    return;
  }
  // Now that the task is live a deactivation must count it, and one already under way is waited
  // out; on can still turn off here, never the reverse, which would run a step admission skipped.
  try {
    const moduleDecision =
      moduleDeactivation ?? (await moduleDeactivationMessage(db, payload.stepId, { lock: true }));
    const providers = await loadProviders(db, ctx.userId);
    const result = await advanceStep({
      ...stepRetryOptions(held),
      db,
      taskId: ctx.taskId,
      userId: ctx.userId,
      repoPath: ctx.repoPath,
      workspacePath: ctx.workspacePath,
      cliProviderId: ctx.cliProviderId,
      ignoreSavedStepClis: ctx.ignoreSavedStepClis,
      stepDef,
      runtimeAdmitted: runtimeKind !== null,
      validateResolvedForm: (values) =>
        assertInsightSelection(ctx, runList, stepDef.metadata.id, values),
      validateMiningDispatch: (dispatches) =>
        assertInsightDispatch(ctx, runList, stepDef.metadata.id, dispatches),
      round,
      runSeq: runIdx >= 0 ? runIdx : undefined,
      formValues,
      providers,
      deps: workerDeps,
      epoch: ctx.orchestrationEpoch,
      moduleDeactivation: moduleDecision,
    });
    held.verifyBeforeRetry = result.verifyBeforeRetry;
    await handleResult(db, ctx, payload.stepId, result);
  } finally {
    // Drop the slot reservation this step's admission took. The boot path already releases it
    // as soon as its runner is up or the boot failed; this covers the admitted step that never
    // booted one at all (warm reuse, an early throw, a form gate), which would otherwise hold a
    // slot out of the pool until the 45-min expiry. Idempotent — a second release is a no-op.
    if (runtimeKind) await releaseRuntimeReservation(ctx.taskId);
  }
}

/** Recover steps orphaned by a prior worker that died mid-step (graceful restart,
 *  crash, or power loss). On boot no worker is alive and any sandbox was just reaped,
 *  so a stuck step never resumes on its own. Two passes:
 *
 *  1. `waiting_cli`: resolveLlmPhase is waiting on an invocation with endedAt=null
 *     that will never complete. Mark that dead invocation ended (also makes any
 *     re-delivered cli-exec job a no-op — handlers skip ended invocations) and
 *     re-drive: a step whose CLI DID finish + record resumes (exit 0 → apply →
 *     advance), an orphaned one fails (retryable).
 *  2. `running`: the advance-step JOB itself died mid-execution. `bootRecoveryAction`
 *     decides: a step with agent work behind it is demoted to `waiting_cli` and recovered as
 *     pass 1 recovers a parked step; one without is reset (resetStepAndDownstream also bumps
 *     the task's orchestration epoch) and re-driven at the NEW epoch. Either way the zombie
 *     job, sitting in BullMQ's active list under a 30-min lock, is skipped by the epoch guard
 *     when BullMQ eventually redelivers it. No BullMQ/redis surgery, so it is safe regardless
 *     of worker count.
 *
 *  `waiting_form` user gates are durable (no in-flight job) and left untouched.
 *
 *  Both passes re-drive ONLY the task's current step. A task can carry orphans from a chain it
 *  has since abandoned — a task-level retry kills its in-flight chain by bumping the epoch, and
 *  a fix loop leaves earlier rounds behind — and re-driving one of those hands the task a SECOND
 *  orchestration loop: pass 1 enqueues at the task's current epoch, so the epoch guard sees both
 *  as live, and pass 2's resetStepAndDownstream on an abandoned upstream row would reset the
 *  live chain and invalidate the real loop's queued job. An abandoned orphan still has to leave
 *  the blocking statuses (the other-step-active guard refuses every advance while any sibling
 *  sits in running/waiting_cli/waiting_form, which would wedge the task), so it gets the same
 *  fold-and-requeue the runtime park uses: timing folded into carried_*, row back to `pending`,
 *  no downstream cascade, no epoch bump, no re-drive. */
/** Is this row the step the task is actually working on? The single rule behind both duplicate-
 *  loop defences (boot reconcile, and the park branch's refusal to re-park a step the task has
 *  moved past), split out so it is directly testable. A null current step means the task never
 *  advanced, so no competing loop can be identified — treat it as current and keep the
 *  historical recover-everything behaviour rather than risk wedging it. */
export function isCurrentStep(row: {
  stepId: string;
  round: number;
  currentStepId: string | null;
  currentRound: number;
}): boolean {
  if (row.currentStepId === null) return true;
  return row.stepId === row.currentStepId && row.round === row.currentRound;
}

/** What boot recovery does with a step left `running`. One the task has moved past is requeued. One
 *  with agent work behind it is a parked step whose park write was lost, a pass having sent work
 *  and died before recording `waiting_cli`: it is demoted and recovered with the parked steps. The
 *  rest ran nothing an agent did and are reset to run again. */
export function bootRecoveryAction(row: {
  current: boolean;
  cliWork: boolean;
}): 'requeue' | 'demote' | 'reset' {
  if (!row.current) return 'requeue';
  return row.cliWork ? 'demote' : 'reset';
}

/** Whether a step has agent work a reset would throw away: a finished loop pass, an agent row, or
 *  a run of its own that nothing has superseded. */
export async function hasCliWork(
  db: Database,
  taskStepId: string,
  iterationCount: number,
  stepId?: string,
): Promise<boolean> {
  if (iterationCount > 0) return true;
  const [agent] = await db
    .select({ id: schema.taskStepAgentMinings.id })
    .from(schema.taskStepAgentMinings)
    .where(eq(schema.taskStepAgentMinings.taskStepId, taskStepId))
    .limit(1);
  if (agent) return true;
  // Sync intent AND released+applied are durable work. A crash after applied but
  // before the step finishes must demote, preserving approved inputs and the journal;
  // worker-restarts.md permits reset only when nothing durable would be discarded.
  // A settled non-applied or stale-generation park has no such authority (reset).
  const [continuation] = await db
    .select({ id: schema.taskClaimParks.id })
    .from(schema.taskClaimParks)
    .innerJoin(schema.taskSteps, eq(schema.taskSteps.id, schema.taskClaimParks.taskStepId))
    .where(
      and(
        eq(schema.taskClaimParks.taskStepId, taskStepId),
        eq(schema.taskSteps.claimWaitId, schema.taskClaimParks.id),
        or(
          inArray(schema.taskClaimParks.state, ['waiting', 'resuming']),
          and(
            eq(schema.taskClaimParks.state, 'released'),
            sql`${schema.taskClaimParks.resumeState}->>'applied' = 'true'`,
          ),
        ),
        sql`${schema.taskClaimParks.resumeState}->'source'->>'stepGeneration' = ${schema.taskSteps.rerunGeneration}::text`,
      ),
    )
    .limit(1);
  if (continuation) return true;
  if (stepId === '06c-dag-execute') {
    // Selection commits before the first worktree/run. Recovery must preserve
    // this pre-dispatch cut even when no invocation exists yet.
    const [batch] = await db
      .select({ id: schema.taskDagPlans.id })
      .from(schema.taskDagPlans)
      .innerJoin(schema.taskSteps, eq(schema.taskSteps.taskId, schema.taskDagPlans.taskId))
      .where(
        and(
          eq(schema.taskSteps.id, taskStepId),
          sql`${schema.taskDagPlans.executionBatch}->>'stepRowId' = ${taskStepId}::text`,
          sql`${schema.taskDagPlans.executionBatch}->>'plannerStepId' = ${schema.taskDagPlans.taskStepId}::text`,
        ),
      )
      .limit(1);
    if (batch) return true;
  }
  if (stepId === '08e-insights-triage' || stepId === '10-gate-3-commit') {
    // An insight intent is required state even before its mining reservation exists. Keep
    // its approved snapshot and answers when recovering that pre-dispatch crash window.
    const [intent] = await db
      .select({ id: schema.taskEvents.id })
      .from(schema.taskEvents)
      .innerJoin(schema.taskSteps, eq(schema.taskEvents.taskStepId, schema.taskSteps.id))
      .where(
        and(
          eq(schema.taskEvents.taskStepId, taskStepId),
          or(
            and(
              eq(schema.taskEvents.eventType, 'insight.batch'),
              sql`${schema.taskEvents.payload}->>'stage' = 'intent'`,
            ),
            eq(schema.taskEvents.eventType, 'insight.auto_round_started'),
          ),
          sql`${schema.taskEvents.payload}->>'generation' = ${schema.taskSteps.rerunGeneration}::text`,
        ),
      )
      .limit(1);
    if (intent) return true;
  }
  const [run] = await db
    .select({ id: schema.cliInvocations.id })
    .from(schema.cliInvocations)
    .where(
      and(
        eq(schema.cliInvocations.taskStepId, taskStepId),
        isNull(schema.cliInvocations.supersededAt),
      ),
    )
    .limit(1);
  return run !== undefined;
}

/** Does this (step, round) row currently own the task's orchestration — actively working
 *  (running / waiting_cli / waiting_form) or holding a runtime-slot park (pending + marker)?
 *  A missing row answers false. Used as the EVIDENCE half of the duplicate-park rule: a
 *  current_step_id mismatch alone must never drop a loop, because that pointer is stale for
 *  the whole time a step parks before it first runs. */
async function isStepLive(
  db: Database,
  taskId: string,
  stepId: string,
  round: number,
): Promise<boolean> {
  const rows = await db
    .select({
      status: schema.taskSteps.status,
      waitingStartedAt: schema.taskSteps.waitingStartedAt,
    })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, stepId),
        eq(schema.taskSteps.round, round),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return false;
  if (row.status === 'running' || row.status === 'waiting_cli' || row.status === 'waiting_form') {
    return true;
  }
  return row.status === 'pending' && row.waitingStartedAt !== null;
}

const ABANDONED_RUN_MESSAGE =
  'CLI invocation superseded by a worker restart (the task had moved past its step)';

/** Requeue an orphan the task has moved past: fold its dead run into carried_* and put the row
 *  back to a clean `pending`. It must not stay in running/waiting_cli, because the
 *  other-step-active guard refuses every advance while a sibling sits there — the task would
 *  wedge. Deliberately narrower than resetStepAndDownstream: one row, no downstream cascade, no
 *  epoch bump, so the live chain and its queued advance are untouched. computeFoldContribution
 *  reclassifies the open (never-closed) run as idle, so the crash downtime does not land in
 *  carried_work. iterations/output/detect are preserved, as in the runtime park. */
async function requeueAbandonedOrphan(db: Database, taskStepId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // The row's open runs first and the row after, the order a Retry takes them in: a pass holds a
    // run and then wants its row (writeLoginHint), so holding the row while waiting for a run is a
    // cycle. Locked only here; they are ended below once the guarded flip has landed, so a row that
    // is no longer waiting_cli or running keeps them.
    const open = and(
      eq(schema.cliInvocations.taskStepId, taskStepId),
      isNull(schema.cliInvocations.endedAt),
      isNull(schema.cliInvocations.supersededAt),
    );
    await tx
      .select({ id: schema.cliInvocations.id })
      .from(schema.cliInvocations)
      .where(open)
      .for('no key update');
    // Locked by this read and held to commit, so the row is current: a read before the tx would
    // predate the lock, and folding from it would overwrite a peer's carried_* or idle_ms change.
    const [row] = await tx
      .select()
      .from(schema.taskSteps)
      .where(eq(schema.taskSteps.id, taskStepId))
      .limit(1)
      .for('no key update');
    if (!row) return;
    const fold = computeFoldContribution(row, Date.now());
    const [requeued] = await tx
      .update(schema.taskSteps)
      .set({
        status: 'pending',
        startedAt: null,
        endedAt: null,
        idleMs: 0,
        waitingStartedAt: null,
        userActiveMs: 0,
        carriedWorkMs: row.carriedWorkMs + fold.workMs,
        carriedIdleMs: row.carriedIdleMs + fold.idleMs,
        carriedUserActiveMs: row.carriedUserActiveMs + fold.userActiveMs,
        statusMessage: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.taskSteps.id, taskStepId),
          inArray(schema.taskSteps.status, ['waiting_cli', 'running']),
        ),
      )
      .returning({ id: schema.taskSteps.id });
    if (!requeued) return;
    // Only this row's own park. A requeue keeps the output and generation, so a 06b row's
    // dependency edges must stay live for its re-run (no whole-row generation supersede).
    await supersedeClaimParks(tx, row.taskId, [{ id: row.id, claimWaitId: row.claimWaitId }]);
    // A run the row still has would resume it once it ends, stamped with the task's epoch at that
    // moment, and the other-step guard cannot refuse that while the current step is still pending.
    const now = new Date();
    await tx
      .update(schema.cliInvocations)
      .set({ supersededAt: now, endedAt: now, errorMessage: ABANDONED_RUN_MESSAGE })
      .where(open);
  });
}

/** What boot recovery needs from BullMQ, injectable so a test can drive the re-drive branch
 *  without Redis. */
export interface ReconcileDeps {
  enqueueAdvance: (
    taskId: string,
    userId: string,
    stepId: string,
    round: number,
    epoch: number,
  ) => Promise<void>;
  /** Every invocation a cli-exec job still owes a run, or null when the queue could not be read. */
  queuedInvocationIds: () => Promise<Set<string> | null>;
  /** Waits before each further attempt at queueing a re-drive. */
  redriveRetryDelaysMs?: number[];
}

export const REDRIVE_RETRY_DELAYS_MS = [1_000, 3_000];

/** Run `attempt`, waiting each delay in turn before trying again; the last failure is thrown. */
export async function retrying(attempt: () => Promise<void>, delaysMs: number[]): Promise<void> {
  for (let tried = 0; ; tried++) {
    try {
      return await attempt();
    } catch (err) {
      const delay = delaysMs[tried];
      if (delay === undefined) throw err;
      logger.warn({ err }, 'boot re-drive could not be queued; retrying');
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

const NEVER_QUEUED_ORPHAN_MESSAGE =
  'CLI invocation orphaned by a worker restart (the worker exited before it was queued)';

/** A step parked on its CLI that boot finds with no worker behind it. */
export interface ParkedOrphan {
  taskStepId: string;
  taskId: string;
  stepId: string;
  round: number;
  userId: string;
  epoch: number;
  currentStepId: string | null;
  currentRound: number;
}

/** Recover one parked step: end its orphaned runs, then requeue it when the task has moved past
 *  it, or fence the task and re-drive it. `queued` is every invocation a cli-exec job still owes
 *  a run, or null when the queue could not be read. `bornBefore`, for a pass that runs beside a
 *  live worker, leaves every run that started or was recorded since alone. True when it re-drove
 *  the step. */
export async function recoverParkedStep(
  db: Database,
  s: ParkedOrphan,
  queued: Set<string> | null,
  deps: ReconcileDeps,
  bornBefore?: Date,
): Promise<boolean> {
  // Mark EVERY live invocation for this step orphaned, not just the latest — a
  // fan-out step (agent-mining review / DAG) has N in-flight invocations after a
  // crash, and leaving the siblings ended_at NULL makes the mining barrier count
  // them as still-in-flight forever. Safe: sandbox containers are reaped before the
  // workers start (index.ts), so none is genuinely running at reconcile time. The
  // per-phase resolvers then classify each orphan and re-dispatch it (bounded).
  //
  // STARTED runs only. A `started_at IS NULL` row is QUEUED, not orphaned: it spawned
  // no container (so the boot reap killed nothing of its) and its BullMQ job survives
  // the restart in Redis, so the queue still owes it a run — and handleCliExecJob
  // no-ops a redelivered job whose row was already finalized, so ending it here only
  // throws the run away. Under GLOBAL_PAUSE this is not an edge case: the pickup gate
  // holds every invocation at started_at NULL by design, so without this filter each
  // worker restart during a pause window invents one orphan per parked step and three
  // of them spend MAX_ORPHAN_REDISPATCH on runs that never happened. Same invariant
  // enforceTaskAgentCap and foldOrphanedCliParkOnBoot already use for "actually live".
  await db
    .update(schema.cliInvocations)
    .set({
      endedAt: new Date(),
      errorMessage: 'CLI invocation orphaned by a worker restart (worker exited mid-run)',
    })
    .where(
      and(
        eq(schema.cliInvocations.taskStepId, s.taskStepId),
        isNotNull(schema.cliInvocations.startedAt),
        isNull(schema.cliInvocations.endedAt),
        isNull(schema.cliInvocations.supersededAt),
        ...(bornBefore ? [lt(schema.cliInvocations.startedAt, bornBefore)] : []),
      ),
    );
  // A never-started run that no cli-exec job owes any more: the worker died between
  // recording it and queueing it, so nothing will ever run it and the step would wait on it
  // for good. Ended as an orphan like the started ones, so each step kind's own recovery
  // takes it — and one that never started charges no LLM orphan budget. When the queue
  // could not be read none is ended, which is how every such row was treated before.
  if (queued) {
    const unstarted = await db
      .select({ id: schema.cliInvocations.id })
      .from(schema.cliInvocations)
      .where(
        and(
          eq(schema.cliInvocations.taskStepId, s.taskStepId),
          isNull(schema.cliInvocations.startedAt),
          isNull(schema.cliInvocations.endedAt),
          isNull(schema.cliInvocations.supersededAt),
          ...(bornBefore ? [lt(schema.cliInvocations.createdAt, bornBefore)] : []),
        ),
      );
    const neverQueued = unstarted.map((r) => r.id).filter((id) => !queued.has(id));
    if (neverQueued.length > 0) {
      await db
        .update(schema.cliInvocations)
        .set({ endedAt: new Date(), errorMessage: NEVER_QUEUED_ORPHAN_MESSAGE })
        .where(
          and(
            inArray(schema.cliInvocations.id, neverQueued),
            isNull(schema.cliInvocations.startedAt),
            isNull(schema.cliInvocations.endedAt),
          ),
        );
      logger.warn(
        { taskId: s.taskId, stepId: s.stepId, invocationIds: neverQueued },
        'ended cli invocations the worker recorded but never queued',
      );
    }
  }
  // Abandoned chain: this row is not what the task is working on, so re-driving it would
  // add a second orchestration loop (see the pass note above). Requeue it instead.
  if (!isCurrentStep(s)) {
    await requeueAbandonedOrphan(db, s.taskStepId);
    logger.info(
      {
        taskId: s.taskId,
        stepId: s.stepId,
        round: s.round,
        currentStepId: s.currentStepId,
        currentRound: s.currentRound,
      },
      'requeued an abandoned waiting_cli orphan (task has moved on; not re-driven)',
    );
    return false;
  }
  // The step is now parked with NO invocation running — the state markCliParkBegin exists
  // for — but the park did not start now, it started when the worker died. Fold that dead
  // gap into idle_ms so the downtime bills as idle instead of work. Order matters: AFTER
  // the update above (its NOT EXISTS guard is what proves no CLI is live) and BEFORE
  // enqueueAdvance (so the re-driven step cannot start an invocation into an unmarked park).
  await foldOrphanedCliParkOnBoot(db, s.taskStepId);
  // Compare-and-swap on the state this pass read: every older queued advance goes stale, and
  // a retry or resume the api took during boot keeps the task instead of this re-drive.
  const [fenced] = await db
    .update(schema.tasks)
    .set({
      orchestrationEpoch: sql`${schema.tasks.orchestrationEpoch} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.tasks.id, s.taskId),
        eq(schema.tasks.status, 'running'),
        isNull(schema.tasks.deadAt),
        eq(schema.tasks.orchestrationEpoch, s.epoch),
        sql`${schema.tasks.currentStepId} IS NOT DISTINCT FROM ${s.currentStepId}`,
        eq(schema.tasks.currentRound, s.currentRound),
      ),
    )
    .returning({ epoch: schema.tasks.orchestrationEpoch });
  if (!fenced) {
    // Lost to an api action taken during boot. One that moved the task to another step left
    // this row abandoned like those requeued above, where it would block that step's advance.
    const [task] = await db
      .select({
        status: schema.tasks.status,
        currentStepId: schema.tasks.currentStepId,
        currentRound: schema.tasks.currentRound,
      })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, s.taskId))
      .limit(1);
    if (task?.status === 'running' && !isCurrentStep({ ...s, ...task })) {
      await requeueAbandonedOrphan(db, s.taskStepId);
      logger.info(
        { taskId: s.taskId, stepId: s.stepId, currentStepId: task.currentStepId },
        'requeued a waiting_cli orphan the task left during boot (not re-driven)',
      );
    }
    return false;
  }
  try {
    // Retried, because nothing else drives the step once this pass has ended its runs: a
    // redelivered cli-exec job exits on the finalized invocation before it can resume it.
    await retrying(
      () => deps.enqueueAdvance(s.taskId, s.userId, s.stepId, s.round, fenced.epoch),
      deps.redriveRetryDelaysMs ?? REDRIVE_RETRY_DELAYS_MS,
    );
  } catch (err) {
    // No job carries the new epoch, so hand the task back to the one the advances queued
    // before the restart carry, rather than leave them stale with nothing to drive it.
    await db
      .update(schema.tasks)
      .set({ orchestrationEpoch: s.epoch, updatedAt: new Date() })
      .where(and(eq(schema.tasks.id, s.taskId), eq(schema.tasks.orchestrationEpoch, fenced.epoch)));
    throw err;
  }
  logger.info(
    { taskId: s.taskId, stepId: s.stepId, epoch: fenced.epoch },
    'reconciled orphaned waiting_cli step',
  );
  return true;
}

export async function reconcileOrphanedSteps(
  db: Database,
  deps: ReconcileDeps = {
    enqueueAdvance: enqueueRedrive,
    queuedInvocationIds: readQueuedInvocationIds,
  },
): Promise<void> {
  // Includes the approved pre-form checkpoint: running task, waiting_cli step,
  // no live invocation, null answers/schema and pauseFormOnRetry held. No run is
  // required here; recovery must re-enter preparation after death before insert.
  const stuckCli = await db
    .select({
      taskStepId: schema.taskSteps.id,
      taskId: schema.taskSteps.taskId,
      stepId: schema.taskSteps.stepId,
      round: schema.taskSteps.round,
      userId: schema.tasks.userId,
      epoch: schema.tasks.orchestrationEpoch,
      currentStepId: schema.tasks.currentStepId,
      currentRound: schema.tasks.currentRound,
    })
    .from(schema.taskSteps)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
    .where(
      and(
        eq(schema.taskSteps.status, 'waiting_cli'),
        eq(schema.tasks.status, 'running'),
        isNull(schema.tasks.deadAt),
      ),
    );
  if (stuckCli.length > 0)
    logger.warn(
      { count: stuckCli.length },
      'reconciling waiting_cli steps orphaned by worker restart',
    );
  // Read once, and only when a parked step needs it: pass 2 can demote one too.
  let queued: Set<string> | null | undefined;
  const owed = async () =>
    queued === undefined ? (queued = await deps.queuedInvocationIds()) : queued;
  for (const s of stuckCli) {
    try {
      await recoverParkedStep(db, s, await owed(), deps);
    } catch (err) {
      logger.error({ err, taskId: s.taskId, stepId: s.stepId }, 'reconcile orphaned step failed');
    }
  }

  // Pass 2: steps left `running` because the advance-step job died mid-execution.
  const stuckRunning = await db
    .select({
      taskStepId: schema.taskSteps.id,
      taskId: schema.taskSteps.taskId,
      stepId: schema.taskSteps.stepId,
      round: schema.taskSteps.round,
      userId: schema.tasks.userId,
      epoch: schema.tasks.orchestrationEpoch,
      currentStepId: schema.tasks.currentStepId,
      currentRound: schema.tasks.currentRound,
      iterationCount: schema.taskSteps.iterationCount,
      executionContract: schema.tasks.executionContract,
    })
    .from(schema.taskSteps)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
    .where(
      and(
        eq(schema.taskSteps.status, 'running'),
        eq(schema.tasks.status, 'running'),
        isNull(schema.tasks.deadAt),
      ),
    );
  if (stuckRunning.length > 0)
    logger.warn(
      { count: stuckRunning.length },
      'reconciling running steps orphaned by worker restart',
    );
  for (const s of stuckRunning) {
    try {
      const current = isCurrentStep(s);
      const action = bootRecoveryAction({
        current,
        cliWork: current && (await hasCliWork(db, s.taskStepId, s.iterationCount, s.stepId)),
      });
      // Abandoned chain: requeue the row so it stops blocking the other-step-active guard, but
      // do NOT reset its downstream or bump the epoch — this row is upstream of whatever the
      // task is really working on, so the cascade would wipe the live chain and the bump would
      // invalidate the real loop's queued advance.
      if (action === 'requeue') {
        await requeueAbandonedOrphan(db, s.taskStepId);
        logger.info(
          {
            taskId: s.taskId,
            stepId: s.stepId,
            round: s.round,
            currentStepId: s.currentStepId,
            currentRound: s.currentRound,
          },
          'requeued an abandoned running orphan (task has moved on; not re-driven)',
        );
        continue;
      }
      // Guarded, so a row something else moved is left to it.
      if (action === 'demote') {
        const [demoted] = await db
          .update(schema.taskSteps)
          .set({ status: 'waiting_cli', updatedAt: new Date() })
          .where(and(eq(schema.taskSteps.id, s.taskStepId), eq(schema.taskSteps.status, 'running')))
          .returning({ id: schema.taskSteps.id });
        if (demoted) await recoverParkedStep(db, s, await owed(), deps);
        continue;
      }
      // resetStepAndDownstream supersedes the step's open invocations, resets it to
      // pending, and bumps the task epoch, so the orphaned zombie advance job is dropped as
      // stale when it is redelivered; re-drive at that new epoch.
      // At the epoch this pass read, like the fence above: a Retry the api took during boot keeps
      // the task.
      const reset = await resetStepAndDownstream(
        db,
        s.taskId,
        s.stepId,
        s.round,
        s.epoch,
        true,
        [],
        s.executionContract,
      );
      if (!reset || reset === 'superseded') continue;
      await deps.enqueueAdvance(s.taskId, s.userId, s.stepId, s.round, reset.newEpoch);
      logger.info(
        { taskId: s.taskId, stepId: s.stepId, epoch: reset.newEpoch },
        'reconciled orphaned running step',
      );
    } catch (err) {
      logger.error(
        { err, taskId: s.taskId, stepId: s.stepId },
        'reconcile orphaned running step failed',
      );
    }
  }
}

/** Backfill task_steps.run_seq for rows created before it was stamped. run_seq is the
 *  step's index in buildRunList — the run-order display key the step list sorts by. Only
 *  non-terminal tasks are processed (the lists a user is actively watching); terminal tasks
 *  keep run_seq null and fall back to created_at ordering (their single-pass display was
 *  already correct). Per-task try/catch so one task with an unresolvable repo cannot abort
 *  the pass. One-time: once stamped, a task's rows are no longer null and are skipped next
 *  boot. All rounds of a step share its run-list position, so the update keys on step_id. */
export async function backfillMissingRunSeq(db: Database): Promise<void> {
  const tasks = await db
    .selectDistinct({ taskId: schema.taskSteps.taskId })
    .from(schema.taskSteps)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
    .where(
      and(
        isNull(schema.taskSteps.runSeq),
        isNull(schema.tasks.deadAt),
        inArray(schema.tasks.status, ['created', 'running', 'waiting_user', 'failed']),
      ),
    );
  if (tasks.length === 0) return;
  logger.info({ count: tasks.length }, 'backfilling run_seq for non-terminal tasks');
  for (const { taskId } of tasks) {
    try {
      const ctx = await resolveTaskContext(db, taskId);
      if (!ctx) continue;
      const runList = await buildRunList(ctx, db);
      for (let i = 0; i < runList.length; i++) {
        await db
          .update(schema.taskSteps)
          .set({ runSeq: i })
          .where(
            and(
              eq(schema.taskSteps.taskId, taskId),
              eq(schema.taskSteps.stepId, runList[i]!.metadata.id),
              isNull(schema.taskSteps.runSeq),
            ),
          );
      }
    } catch (err) {
      logger.warn({ err, taskId }, 'run_seq backfill failed for task');
    }
  }
}

/** Settles a task a Stop failed when no pass was running, so nothing else would. A Retry moves the
 *  task off failed and any later failure stamps its own instant and settles itself, so either
 *  leaves nothing to do. It never writes the task row, and runTaskJob's catch skips this name so
 *  a failed settlement is never the task's failure. */
async function handleSettleStoppedTask(db: Database, payload: StopSettlePayload): Promise<void> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, payload.taskId),
    columns: { status: true, completedAt: true },
  });
  if (task?.status !== 'failed' || task.completedAt?.getTime() !== Date.parse(payload.failedAt)) {
    logger.info(
      { taskId: payload.taskId },
      'stop settlement skipped: the task is no longer the one the Stop failed',
    );
    return;
  }
  await settleFailedTask(db, payload.taskId, task);
}

async function handleCancelTask(db: Database, payload: TaskJobPayload): Promise<void> {
  const outcome = await markTaskCancelled(db, payload.taskId);
  if (outcome === 'completed' || outcome === 'gone') {
    logger.info(
      { taskId: payload.taskId, outcome },
      'cancel ignored: the task is completed or no longer exists',
    );
    return;
  }
  const now = new Date();
  // The task is terminal now, but its active/parked step rows are still in a
  // non-terminal state (e.g. a run_app hold step left at waiting_form) — that
  // shows a live form on a cancelled task. step_status has no 'cancelled' value,
  // so mark them failed (mirrors the Stop path) with a clear reason. Only
  // non-terminal rows are touched, so re-running this is a no-op.
  const open = and(
    eq(schema.taskSteps.taskId, payload.taskId),
    inArray(schema.taskSteps.status, ['pending', 'running', 'waiting_form', 'waiting_cli']),
  );
  // The rows go through `lockStepRows` first, in id order like every other writer of several rows
  // of one task: a bulk UPDATE alone locks them in scan order and meets a batch taker halfway
  // (40P01). No task row is held here (markTaskCancelled committed above), so this waits for
  // nothing a pass wants. The UPDATE keeps the predicate, so a row opened since the batch is ended too.
  await db.transaction(async (tx) => {
    await lockStepRows(tx, open);
    const ended = await tx
      .update(schema.taskSteps)
      .set({
        status: 'failed',
        errorMessage: 'Task cancelled',
        ...CLEAR_STEP_USAGE_STAMP,
        endedAt: now,
        // The fold of cancelTaskRow (api/lib/cancel-task.ts), the same OPEN_WAIT_INTO_IDLE_MS:
        // stamping ended_at over a live waiting_started_at would turn the whole recorded park back
        // into work, because computeStepContribution only counts an open wait while ended_at is
        // null. Clearing the marker in the same statement keeps this idempotent — the api path
        // usually folded it already, and a second pass adds 0 because the NULL marker is a wait of 0.
        idleMs: OPEN_WAIT_INTO_IDLE_MS,
        waitingStartedAt: null,
        integrationWait: null,
        updatedAt: now,
      })
      .where(open)
      .returning({ id: schema.taskSteps.id, claimWaitId: schema.taskSteps.claimWaitId });
    await supersedeClaimParks(tx, payload.taskId, ended);
  });
  // Before the kill and the listing: a run still queued reads this right before it creates its sandbox.
  await supersedeTaskRuns(db, payload.taskId);
  let terminalCleanupFailed = false;
  let terminalCleanupFailure: unknown;
  try {
    await cleanupTaskContainers(db, payload.taskId, 'cancelled');
  } catch (err) {
    terminalCleanupFailed = true;
    terminalCleanupFailure = err;
  }
  await killCliSandboxesForTask(payload.taskId);
  // The cleanup above swallows docker failures, so the claims and the finish record wait for a
  // listing that shows no sandbox of the task left: a fixer still running may write into the dir.
  const sandboxesGone = (await listCliSandboxesForTask(payload.taskId))?.length === 0;
  let discardFailed = false;
  let discardFailure: unknown;
  let staged = false;
  if (sandboxesGone && !terminalCleanupFailed) {
    // Report only merges that survive removal. A staged integration tree must wait for the
    // backup check below, but its sibling issue trees are independent of that journal.
    try {
      staged = await hasNoChangeCleanupJournal(db, payload.taskId);
      await releaseTaskWorktree(db, payload.taskId, 'cancelled', staged);
    } catch (err) {
      terminalCleanupFailed = true;
      terminalCleanupFailure = err;
    }
  }
  if (sandboxesGone && !terminalCleanupFailed) {
    await recordLeftOpenMerges(db, payload.taskId);
    await releaseTaskMergeClaims(db, payload.taskId);
    await discardPlanMerge(db, payload.taskId);
    await resyncAfterTaskEnd(db, payload.taskId);
    try {
      await cleanupTaskScratchWorkspace(db, payload.taskId);
    } catch (err) {
      logger.warn({ err, taskId: payload.taskId }, 'cleanup-scratch-workspace failed');
    }
    try {
      if (staged) await releaseCancelledWorktree(db, payload.taskId);
    } catch (err) {
      // A recorded restore refusal retains the staged backup until Discard.
      // Other failures (including writing that refusal) still need redelivery.
      if (!(err instanceof WorktreeRestoreOwed)) {
        discardFailed = true;
        discardFailure = err;
      }
    }
  }
  await maybeUnloadTaskEmbedModel(db, payload.taskId);
  await unloadTaskOllamaCliModels(db, payload.taskId);
  // A cancelled kb_author enrich should not leave an orphan global KB entry behind;
  // delete its unfinished entry, including one already marked failed by a Stop or worker failure.
  await reconcileKbAuthorEntryOnTaskEnd(db, payload.taskId, 'cancelled', logger);
  if (!sandboxesGone) {
    throw new Error(
      'the cancelled task still has a sandbox container or docker could not list them; its merge dir claims are kept and the stalled re-drive repeats the cancel',
    );
  }
  if (terminalCleanupFailed) throw terminalCleanupFailure;
  if (discardFailed) throw discardFailure;
  // The teardown above reads this task's rows, so whoever deletes them waits for this record.
  await appendEvent(db, payload.taskId, null, 'task.cancel_finished', { source: 'worker' });
}

async function handleCleanupRepoRag(db: Database, payload: RepoRagCleanupPayload): Promise<void> {
  let result: Awaited<ReturnType<typeof cleanupRagForRepository>>;
  try {
    result = await cleanupRagForRepository(db, payload);
  } catch (err) {
    if (err instanceof RagCleanupDeferredError) {
      logger.warn(
        { repositoryId: payload.repositoryId, ...safeErrorDetails(err) },
        'repo rag cleanup deferred',
      );
      await refundRepoCleanupAttempt(db, payload);
    }
    throw err;
  }
  logger.info(
    {
      repositoryId: payload.repositoryId,
      userId: payload.userId,
      dropped: result.dropped,
      kept: result.kept,
    },
    'repo rag cleanup complete',
  );
  await dropRepoCleanupRow(db, payload.cleanupId);
}

// A persistent editor failure must eventually spend attempts. A live RAG sync
// can renew its lock indefinitely, so waiting for it always earns a refund.
export const PROBE_REFUND_WINDOW_MS = 2 * 60 * 60_000;

type ProbeCleanupPayload = RepoResourceCleanupPayload & { firstProbeRefundAt?: number };

/** @internal Exported for the window boundary test; `windowMs` is injectable for it. */
export async function refundRepoCleanupAttempt(
  db: Database,
  cleanup: RepoRagCleanupPayload | ProbeCleanupPayload,
  windowMs = PROBE_REFUND_WINDOW_MS,
): Promise<void> {
  const { cleanupId, claimStamp, ...payload } = cleanup;
  if (!cleanupId || !claimStamp) return;
  const claimed = new Date(claimStamp);
  // The sweep copies the stored payload into every claim. Start the window
  // with the first refund so downtime before cleanup cannot consume it.
  const probe = 'taskIds' in payload;
  const start = probe ? payload.firstProbeRefundAt : undefined;
  if (start !== undefined && claimed.getTime() - start >= windowMs) return;
  try {
    // Moving the stamp consumes the claim, so a redelivered job cannot refund it twice.
    await db
      .update(schema.repoCleanups)
      .set({
        ...(probe &&
          start === undefined && { payload: { ...payload, firstProbeRefundAt: Date.now() } }),
        attempts: sql`greatest(${schema.repoCleanups.attempts} - 1, 0)`,
        lastEnqueuedAt: new Date(claimed.getTime() + 1),
      })
      .where(
        and(eq(schema.repoCleanups.id, cleanupId), eq(schema.repoCleanups.lastEnqueuedAt, claimed)),
      );
  } catch (refundErr) {
    logger.warn(
      { cleanupId, ...safeErrorDetails(refundErr) },
      'repo cleanup attempt refund failed',
    );
  }
}

async function dropRepoCleanupRow(db: Database, cleanupId: string | undefined): Promise<void> {
  if (!cleanupId) return;
  await db.delete(schema.repoCleanups).where(eq(schema.repoCleanups.id, cleanupId));
}

const WORKER_REPO_STORAGE_ROOT = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';

/** Tear down the Docker resources + workspace files a deleted repository left
 *  behind. Best-effort + idempotent: it races the repo's CANCEL jobs (already-
 *  removed = no-op) and runs after the repo row is gone, working off the ids and
 *  paths captured at delete time. */
async function handleCleanupRepoResources(
  db: Database,
  payload: RepoResourceCleanupPayload,
): Promise<void> {
  let firstProbeError: RunnerProbeError | undefined;
  let editorCleanupFailed = false;
  let editorContainerCleanupFailed = false;
  let runnerCleanupFailed = false;
  let workspaceCleanupFailed = false;
  async function cleanupRunner(
    taskId: string,
    kind: 'ddev' | 'app',
    kill: (id: string) => Promise<number>,
  ) {
    try {
      await kill(taskId);
    } catch (err) {
      logger.warn(
        { ...safeErrorDetails(err), taskId, kind },
        'repo-cleanup: runner teardown failed',
      );
      runnerCleanupFailed = true;
      if (err instanceof RunnerProbeError) firstProbeError ??= err;
    }
  }
  async function cleanupEditor(taskId?: string): Promise<void> {
    const { repositoryId } = payload;
    try {
      if (taskId !== undefined) {
        await killTaskIdeContainers(taskId, db, {
          requireRemoval: true,
          onVolumeFailure: () => {
            editorCleanupFailed = true;
          },
        });
      } else if (!(await killRepoIdeRunner(repositoryId))) {
        editorCleanupFailed = true;
      }
    } catch (err) {
      logger.warn(
        { ...safeErrorDetails(err), repositoryId, taskId },
        'repo-cleanup: editor teardown failed',
      );
      editorContainerCleanupFailed = true;
      if (err instanceof RunnerProbeError) {
        // Keep this session for retry without delaying unrelated cleanup.
        firstProbeError ??= err;
        return;
      }
      // A runner collision can stop teardown before it even attempts volume removal.
      editorCleanupFailed = true;
    }
    await getRedis()
      .del(ideSessionKey(taskId ?? repoIdeSessionId(repositoryId)))
      .catch((err) =>
        logger.warn({ err, repositoryId, taskId }, 'repo-cleanup: editor session cleanup failed'),
      );
  }

  await cleanupEditor();
  // Include failed tasks whose runners and editor were kept for recovery.
  for (const taskId of payload.taskIds) {
    await cleanupRunner(taskId, 'ddev', killTaskDdevRunners);
    await cleanupRunner(taskId, 'app', killTaskAppRunners);
    await cleanupEditor(taskId);
  }

  // Env images no longer referenced by any task OUTSIDE this repo's captured set
  // (ref-counted so a shared/global image another repo still uses is kept).
  const deleted = new Set(payload.taskIds);
  for (const envTemplateId of payload.envTemplateIds) {
    try {
      const refs = await db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.envTemplateId, envTemplateId));
      if (refs.some((r) => !deleted.has(r.id))) continue; // still used elsewhere
      const tpl = await db.query.envTemplates.findFirst({
        where: eq(schema.envTemplates.id, envTemplateId),
        columns: { imageTag: true },
      });
      const imageTag = tpl?.imageTag ?? payload.envImageTags?.[envTemplateId];
      // A retry after a probe error reaches this loop again with the row already gone and only
      // the captured tag left. A default tag is built from the template name, so a template
      // built since may hold it now: its image is not ours to remove.
      const reused =
        imageTag &&
        (await db.query.envTemplates.findFirst({
          where: and(
            eq(schema.envTemplates.imageTag, imageTag),
            ne(schema.envTemplates.id, envTemplateId),
          ),
          columns: { id: true },
        }));
      if (imageTag && !reused) {
        const result = await defaultDockerRunner.remove(imageTag);
        if (!result.ok) {
          logger.warn(
            { envTemplateId, imageTag, ...toolFailureDetails(result) },
            'repo-cleanup: env image removal failed',
          );
          continue;
        }
      }
      await db.delete(schema.envTemplates).where(eq(schema.envTemplates.id, envTemplateId));
    } catch (err) {
      logger.warn({ err, envTemplateId }, 'repo-cleanup: env image cleanup failed');
    }
  }

  // Workspace files in the haive_repos volume. NEVER touch /host-fs local-path
  // repos (the user's real directories) — gate on the repo-storage root.
  const workspace = payload.storagePath
    ? splitRepoStoragePath(WORKER_REPO_STORAGE_ROOT, payload.storagePath)
    : null;
  // A task editor can still mount a subtree even after the repository editor is gone.
  if (workspace && !firstProbeError && !editorContainerCleanupFailed && !runnerCleanupFailed) {
    // The USER directory is the anchor: it and the storage root above it are the worker's own,
    // while the repository directory below it is a tree sandboxed agents write.
    await removeNoFollow(workspace.anchor, workspace.rel, {
      recursive: true,
      repairPermissions: true,
    }).catch((err: unknown) => {
      workspaceCleanupFailed = true;
      logger.warn({ err, path: payload.storagePath }, 'repo-cleanup: workspace rm failed');
    });
  }

  for (const ext of archiveFormatSchema.options) {
    const rel = `_uploads/${payload.userId}/${payload.repositoryId}.${ext}`;
    await removeNoFollow(WORKER_REPO_STORAGE_ROOT, rel).catch((err: unknown) =>
      logger.warn({ err, rel }, 'repo-cleanup: upload archive rm failed'),
    );
  }

  if (firstProbeError) {
    await refundRepoCleanupAttempt(db, payload);
    throw firstProbeError;
  }
  // Keep the row for redriveRepoCleanups without refunding the attempt.
  // A later editor's success cannot clear an earlier failure.
  if (editorCleanupFailed || runnerCleanupFailed || workspaceCleanupFailed) return;

  logger.info(
    {
      repositoryId: payload.repositoryId,
      tasks: payload.taskIds.length,
      envTemplates: payload.envTemplateIds.length,
    },
    'repo resource cleanup complete',
  );
  await dropRepoCleanupRow(db, payload.cleanupId);
}

/** A START whose job data fenceTaskRetry stamped after it claimed the first step. */
type ClaimedStartPayload = TaskJobPayload & { claimedStart?: true };

type TaskWorkerPayload =
  | ClaimedStartPayload
  | AbortLeftMergePayload
  | UndoLeftMergePayload
  | RepoRagCleanupPayload
  | RepoResourceCleanupPayload;

/** Steps whose advance this process is running, by task, step and round. */
const advancingSteps = new Set<string>();

const stepHoldKey = (taskId: string, stepId: string, round: number) =>
  `${taskId}:${stepId}:${round}`;

/** Whether a pass of this process is on the step. The stalled sweep leaves such a step alone: its
 *  queue read cannot see a pass whose job Redis lost while the handler went on. */
export const stepAdvanceHeld = (taskId: string, stepId: string, round: number): boolean =>
  advancingSteps.has(stepHoldKey(taskId, stepId, round));

/** How long an advance waits before trying a step another advance holds again. */
const ADVANCE_DEFER_MS = 5_000;

/** How often an advance that could not be deferred checks whether the holder let go. */
const ADVANCE_WAIT_MS = 500;

/**
 * Hold a step's advances to one at a time in this process, or defer this job while another holds
 * them. A step parked on its CLI stays `waiting_cli` through apply, and a fan-out's agents each
 * queue an advance as they finish, so two advances of one step can reach apply together. The later
 * one is deferred rather than dropped: the one running may be a barrier check that parks without
 * seeing what the later one was queued for.
 *
 * A job that cannot be deferred (no token, or the move itself failed) waits here for the holder
 * instead. Running beside it is what the hold exists to prevent, and failing the attempt could lose
 * the advance, since its retries (3, backed off 5 s then 10 s) run out long before a holder's apply
 * does. Answers the release, or null for a job with no step to hold. In-process, like the queue's
 * single worker: a worker that died holds nothing.
 */
export async function holdStepAdvance(
  job: Pick<Job<TaskWorkerPayload>, 'id' | 'data' | 'moveToDelayed'>,
  token: string | undefined,
): Promise<(() => void) | null> {
  const { taskId, stepId, round } = job.data as TaskJobPayload;
  if (!stepId) return null;
  const key = stepHoldKey(taskId, stepId, round ?? 0);
  if (advancingSteps.has(key) && token) {
    let deferred = false;
    try {
      await job.moveToDelayed(Date.now() + ADVANCE_DEFER_MS, token);
      deferred = true;
    } catch (err) {
      logger.warn({ err, taskId, stepId, round }, 'advance defer failed; waiting for the holder');
    }
    if (deferred) {
      logger.debug(
        { taskId, stepId, round, jobId: job.id },
        'step advance held elsewhere; deferring',
      );
      throw new DelayedError();
    }
  }
  return takeStepHold(key);
}

/** Take a step's hold in this process once the pass that has it lets go. */
async function takeStepHold(key: string): Promise<() => void> {
  // Nothing may await between the last check and the add, or two waiters could both take it.
  while (advancingSteps.has(key)) {
    await new Promise((resolve) => setTimeout(resolve, ADVANCE_WAIT_MS));
  }
  advancingSteps.add(key);
  return () => advancingSteps.delete(key);
}

/** One task-queue job. The hold is taken outside the job's own try: a deferral is not a failure,
 *  and that catch fails the task. */
export async function processTaskJob(job: Job<TaskWorkerPayload>, token?: string): Promise<void> {
  // Only a START that already claimed its first step carries the marker, that step and epoch.
  // Resume it under the same hold and attempt budget as an ordinary advance. An epoch alone
  // does not prove a claim: the marker is written only by fenceTaskRetry.
  const payload = job.data as ClaimedStartPayload;
  const claimedStepId =
    job.name === TASK_JOB_NAMES.START && payload.claimedStart === true && payload.epoch != null
      ? payload.stepId
      : undefined;
  const release =
    job.name === TASK_JOB_NAMES.ADVANCE_STEP || claimedStepId
      ? await holdStepAdvance(job, token)
      : null;
  try {
    await runTaskJob(job, claimedStepId);
  } catch (err) {
    if (err instanceof RevivalBusy || err instanceof MaintenanceStateUnreadable) {
      logger.info(
        { err, taskId: (job.data as TaskJobPayload).taskId },
        'task revival held; retrying later',
      );
      if (token) {
        await job.moveToDelayed(Date.now() + 30_000, token);
        throw new DelayedError();
      }
    }
    throw err;
  } finally {
    release?.();
  }
}

async function hasDurableStepOutcome(db: Database, rowId: string): Promise<boolean> {
  try {
    const [row] = await db
      .select({
        status: schema.taskSteps.status,
        waitingStartedAt: schema.taskSteps.waitingStartedAt,
      })
      .from(schema.taskSteps)
      .where(eq(schema.taskSteps.id, rowId))
      .limit(1);
    if (!row) return false;
    return (
      row.status === 'done' ||
      row.status === 'failed' ||
      row.status === 'skipped' ||
      (row.waitingStartedAt != null &&
        (row.status === 'waiting_form' || row.status === 'waiting_cli' || row.status === 'pending'))
    );
  } catch (err) {
    logger.warn({ rowId, ...safeErrorDetails(err) }, 'could not confirm step outcome for retry');
    return false;
  }
}

async function fenceTaskRetry(
  job: Job<TaskWorkerPayload>,
  payload: TaskJobPayload,
  held: HeldTask,
): Promise<boolean> {
  // START, first submits and clarifications can arrive unstamped. Persist the
  // original pickup epoch, never a later reset's, across backoff and worker death.
  // Before the first successful task read there is no ownership to preserve.
  if (held.readEpoch === undefined) return true;
  const stamped = payload as ClaimedStartPayload;
  if (
    payload.epoch != null &&
    (!held.claimedStepId ||
      (payload.stepId === held.claimedStepId && stamped.claimedStart === true))
  )
    return true;
  try {
    await job.updateData({
      ...payload,
      epoch: held.readEpoch,
      ...(held.claimedStepId
        ? { stepId: held.claimedStepId, round: 0, claimedStart: true as const }
        : {}),
    });
    return true;
  } catch (err) {
    logger.warn(
      { taskId: payload.taskId, jobId: job.id, ...safeErrorDetails(err) },
      'could not fence task retry',
    );
    return false;
  }
}

/** A refused retry save ends the pass the runner left open. Lock the step
 *  before the task, as Retry does, so a lost epoch or a Stop preserves both. */
async function failUnfencedPass(
  db: Database,
  taskId: string,
  epoch: number,
  rowId: string,
  message: string,
): Promise<void> {
  const failed = await db.transaction(async (tx) => {
    const open = and(
      eq(schema.taskSteps.id, rowId),
      eq(schema.taskSteps.taskId, taskId),
      inArray(schema.taskSteps.status, ['pending', 'running', 'waiting_cli', 'waiting_form']),
    );
    const [row] = await tx
      .select({ id: schema.taskSteps.id })
      .from(schema.taskSteps)
      .where(open)
      .for('no key update');
    if (!(await writeTaskFailed(tx, taskId, message, epoch, OPEN_TASK_STATUSES))) return false;
    if (row) {
      await foldCliParkOnResume(tx, rowId);
      const now = new Date();
      await tx
        .update(schema.taskSteps)
        .set({
          status: 'failed',
          statusMessage: null,
          errorMessage: scrubWorkerErrorPaths(message),
          endedAt: now,
          updatedAt: now,
          integrationWait: null,
          aiFixContext: null,
          ...CLEAR_STEP_USAGE_STAMP,
        })
        .where(open)
        .returning({ id: schema.taskSteps.id });
    }
    return true;
  });
  if (failed) await settleFailedTask(db, taskId);
}

async function runTaskJob(job: Job<TaskWorkerPayload>, claimedStepId?: string): Promise<void> {
  const db = getDb();
  const payload = job.data as TaskJobPayload;
  const held: HeldTask = {
    lastAttempt: (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1),
    retryTimestamp: job.attemptsMade > 0 ? job.timestamp : undefined,
    expectedEpoch: payload.epoch,
    claimedStepId,
  };
  try {
    if (job.name === RESTORE_CLEANUP) {
      await cleanupDiscardedRestore(db, job.data as RestoreCleanup);
      return;
    }
    if (job.name === TASK_JOB_NAMES.CLEANUP_REPO_RAG) {
      await handleCleanupRepoRag(db, job.data as RepoRagCleanupPayload);
      return;
    }
    if (job.name === TASK_JOB_NAMES.CLEANUP_REPO_RESOURCES) {
      await handleCleanupRepoResources(db, job.data as RepoResourceCleanupPayload);
      return;
    }

    if (job.name === TASK_JOB_NAMES.ABORT_LEFT_MERGE) {
      await abortLeftMerge(db, job.data as AbortLeftMergePayload);
      return;
    }

    if (job.name === TASK_JOB_NAMES.UNDO_LEFT_MERGE) {
      try {
        await undoLeftMerge(db, job.data as UndoLeftMergePayload);
      } catch (err) {
        if ((job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1))
          await recordUndoFailure(db, job.data as UndoLeftMergePayload, err);
        throw err;
      }
      return;
    }

    if (job.name === TASK_JOB_NAMES.START && !claimedStepId) {
      await handleStartTask(db, payload, held);
    } else if (job.name === TASK_JOB_NAMES.ADVANCE_STEP || claimedStepId) {
      await handleAdvanceStep(db, payload, job.id, job.timestamp, held).catch((err: unknown) => {
        if (!(err instanceof NewWorkHeld)) throw err;
        logger.info(
          {
            taskId: payload.taskId,
            stepId: payload.stepId,
            round: payload.round ?? 0,
            newWorkHeld: true,
            state: err.state,
          },
          FAILED_ADVANCE_SKIPPED,
        );
      });
    } else if (job.name === TASK_JOB_NAMES.CANCEL) {
      await handleCancelTask(db, payload);
    } else if (job.name === TASK_JOB_NAMES.SETTLE_STOPPED) {
      await handleSettleStoppedTask(db, payload as StopSettlePayload);
    } else {
      throw new Error(`unknown task job ${job.name}`);
    }
  } catch (err) {
    if (err instanceof KnowledgeCleanupRetry) throw err.cause;
    if (
      err instanceof RagCleanupDeferredError ||
      err instanceof RevivalBusy ||
      err instanceof MaintenanceStateUnreadable ||
      err instanceof GuardRetry
    )
      throw err;
    const { taskId, stepId, round } = payload;
    const advances = job.name === TASK_JOB_NAMES.START || job.name === TASK_JOB_NAMES.ADVANCE_STEP;
    const deadTask = err instanceof UnresolvedStepError || err instanceof ExecutionContractError;
    if (
      advances &&
      !deadTask &&
      !held.lastAttempt &&
      retryableTaskError(err) &&
      (!held.verifyBeforeRetry || (await hasDurableStepOutcome(db, held.verifyBeforeRetry))) &&
      (await fenceTaskRetry(job, payload, held))
    ) {
      logger.error({ taskId, jobName: job.name, err }, 'task job failed; retrying');
      throw err;
    }
    const message = safeErrorMessage(err);
    logger.error({ taskId, jobName: job.name, err }, 'task job failed');
    if (taskId && advances) {
      // Only at the epoch this job holds the task at: a Retry that moved it on owns it now.
      // An unstamped job whose task read failed has no epoch at which it may write.
      const epoch = held.ctx?.orchestrationEpoch ?? payload.epoch ?? held.readEpoch;
      // A START that claimed nothing holds no task: it fails only one nobody has started.
      const unclaimed = job.name === TASK_JOB_NAMES.START && !held.claimedStepId;
      if (epoch !== undefined) {
        if (deadTask) {
          const dead = await markTaskDeadFromJob(
            db,
            taskId,
            err instanceof PinnedStepSupportError ||
              err instanceof StepNotInRunListError ||
              err instanceof ExecutionContractError
              ? err.message
              : deadReasonFor(err.ids),
            {
              epoch,
              unresolved: err instanceof UnresolvedStepError ? err.ids : [],
              stepId,
              round,
            },
          ).then(
            () => true,
            (deadErr) => {
              logger.warn({ err: deadErr, taskId }, 'markTaskDead during catch failed');
              return false;
            },
          );
          if (dead) return;
        }
        const statuses = unclaimed ? STARTABLE_TASK_STATUSES : OPEN_TASK_STATUSES;
        const failure = held.retryStepRowId
          ? failUnfencedPass(db, taskId, epoch, held.retryStepRowId, message)
          : markTaskFailed(db, taskId, message, epoch, statuses);
        await failure.catch((cleanupErr) => {
          logger.warn({ err: cleanupErr, taskId }, 'markTaskFailed during catch failed');
        });
      }
    }
    // BullMQ would otherwise deliver permanent failures again, including
    // answers that could reopen the very task this catch just failed.
    if (advances && !held.lastAttempt) {
      // The original was logged above. Its display copy can contain tool
      // output and the new BullMQ error no longer carries its log policy.
      throw Object.assign(new UnrecoverableError(message), { [LOG_DETAILS_ONLY]: true });
    }
    throw err;
  }
}

export function startTaskWorker(): Worker<TaskWorkerPayload> {
  registerStepsOnce();
  const worker = new Worker<TaskWorkerPayload>(QUEUE_NAMES.TASK, safeProcessor(processTaskJob), {
    connection: getBullRedis(),
    concurrency: 5,
    // Task jobs orchestrate step runs which can wait minutes on CLI execs.
    // Match cli-exec lockDuration so a worker restart doesn't cause job
    // redelivery + duplicate step processing.
    lockDuration: 30 * 60 * 1000,
    maxStalledCount: 10,
  });

  worker.on('completed', (job) => {
    logger.info({ jobId: job.id, name: job.name }, 'task job completed');
  });
  worker.on('failed', (job, err) => {
    logger.warn({ jobId: job?.id, jobName: job?.name, err }, 'task job failed');
  });

  return worker;
}
