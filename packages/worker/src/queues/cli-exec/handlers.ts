import { claimDelivery, StaleClaimPrompt } from '../../step-engine/claim-inbox.js';
import {
  assertMuseCodeDispatchAvailable,
  assertMuseCodeProviderAvailable,
  MuseCodeUnavailableError,
} from '../../orchestrator/muse-code-availability.js';
import { toolFailureDetails } from '../../tool-output-error.js';
import { ProviderBuildError } from '../../cli-adapters/prompt-delivery.js';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import { CliAuthLockLostError, type CliAuthLock } from '@haive/database';
import { trackCodexAuthEffect, withCodexAuthEffect } from '../../sandbox/codex-auth-effect.js';
import { calculateInvocationCompletion } from './invocation-completion.js';
import {
  taskWriteTarget,
  setTaskSettlementTimeout,
  withTaskSettlementTransaction,
} from '@haive/shared';
import { taskBudgetColumns } from '@haive/shared/stats-server';
import {
  TaskBudgetAdmissionError,
  deferBudgetInvocation,
  enforceTaskBudgetGate,
  reconcileCompletedTaskBudget,
  type BudgetJob,
} from './task-budget.js';
import { safeProcessor } from '../safe-processor.js';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DelayedError, UnrecoverableError, Worker, type Job, type Queue } from 'bullmq';
import { ReplyError, type Redis } from 'ioredis';
import { and, eq, inArray, isNotNull, isNull, lte, notInArray, sql } from 'drizzle-orm';
import { schema, tryCliAuthLock, type Database } from '@haive/database';
import { cliAuthScope } from '@haive/shared/cli-auth-state';
import { cliLoginLeaseKey } from '@haive/shared/cli-login-lease';
import { CLAUDE_USAGE_OAUTH_SECRET } from '@haive/shared/claude-oauth';
import { safeErrorDetails, safeErrorMessage, safeErrorForTransport } from '@haive/shared/logger';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { scrubWorkerErrorPaths } from '../../repo/stored-error.js';
import {
  CLI_EXEC_JOB_NAMES,
  CLI_LOGIN_REFUSAL_CODES,
  VERSION_REFRESH_KIND,
  VERSION_REFRESH_JOB_ID,
  CLI_POLLABLE_JOB_OPTS,
  CLI_SIGN_OUT_AUTH_WAIT_MS,
  CLI_SIGN_OUT_EXPIRED_MESSAGE,
  CONFIG_CONCURRENCY_CHANNEL,
  CONFIG_KEYS,
  ConfigUnavailableError,
  CONFIG_RUNTIME_LIMITS_CHANNEL,
  QUEUE_NAMES,
  configService,
  ddevRunnerName,
  decryptCliLoginCandidate,
  secretsService,
  createRedisConnection,
  getCliProviderMetadata,
  cliAuthTaskVolumeName,
  resolveCliAuthUserVolumeName,
  lockLoginSet,
  type AuthMode,
  type CliExecJobPayload,
  type CliLoginCreateJobPayload,
  type CliLoginCreateResult,
  type CliProbeJobPayload,
  type CliProbeResult,
  type CliProviderName,
  type CliSignOutJobPayload,
  type InvocationCost,
  type CliSignOutJobResult,
  type RefreshCliVersionsJobPayload,
  type RefreshCliVersionsJobResult,
  type RefreshTrigger,
  type SandboxImageBuildJobPayload,
  type SandboxImageBuildResult,
  type SandboxImageRemoveJobPayload,
  type OllamaProvisionJobPayload,
  type OllamaProvisionResult,
} from '@haive/shared';
import { resolvePause } from '../../orchestrator/pause.js';
import { cleanupTaskScratchWorkspace } from '../../repo/scratch-workspace.js';
import { LEDGER_SUMMARY_MAX_CHARS, recordLedgerEntry } from '../../step-engine/task-ledger.js';
import { appendInvocationStepWarning } from '../../step-engine/step-ownership.js';
import {
  refreshAllCliVersions,
  refreshAllToolVersions,
  refreshFxRates,
  refreshModelPrices,
  refreshOpenRouterModels,
  refreshBrowserVersions,
  refreshRubyVersions,
} from '../../cli-versions/index.js';
import {
  defaultDockerRunner,
  VolumeLookupError,
  volumeRemovalReason,
  type DockerBuildResult,
  type DockerRunner,
} from '../../sandbox/docker-runner.js';
import { SANDBOX_CORE_IMAGE } from '../../sandbox/image-composer.js';
import {
  renderDockerfile,
  resolveImageTag,
  type ImageTagResolution,
} from '../../sandbox/image-cache.js';
import { ensureSandboxCoreImage } from '../../sandbox/sandbox-core-image.js';
import { cliAdapterRegistry } from '../../cli-adapters/registry.js';
import { resolveProviderSecrets } from '../../secrets/provider-secrets.js';
import { provisionOllamaProvider } from '../../sandbox/ollama-provision.js';
import { resolveGitEnv } from '../../secrets/user-git-identity.js';
import { createSandboxLoginContainer } from '../../sandbox/login-container.js';
import { buildSetupTokenCommand } from '../../cli-adapters/setup-token-command.js';
import { learnModelLimitFromFailure } from '../../cli-adapters/model-capabilities.js';
import {
  assignedAgentIdsOf,
  unobservedToolUsage,
  withAssignedAgents,
} from '../../cli-executor/tool-usage.js';
import { getDb } from '../../db.js';
import { getBullRedis, getRedis } from '../../redis.js';
import { publishCliExit } from '../cli-stream-publisher.js';
import {
  CliLoginRequiredError,
  defaultDeps,
  getCliExecQueue,
  log,
  type CliExecDeps,
  type CliExecQueuePayload,
  type ExecutionOutcome,
} from './_shared.js';
import { unknownRequestUsage } from '../../cli-executor/request-usage.js';
import { reserveAgentSlot, type AgentSlot } from './agent-lease.js';
import { STATIC_PARALLEL_AGENTS, currentAgentCap, publishAgentCap } from './agent-pool-cap.js';
import { codexLoginWait, CodexLoginBusyError } from '../../sandbox/codex-credentials.js';
import { enforceRuntimeHolderReserve, markWaiting } from './agent-reserve.js';
import { type CodexLoginWait, codexLoginWaitedMs, deferJob, retryJobWrite } from './defer-job.js';
import { measureKnowledgeRun } from './knowledge-run.js';
import { executeByKind, interpretCliFailure } from './exec-core.js';
import { CLI_RUNNER_WAIT_HEADLINE } from './failure-class.js';
import {
  resolveProviderNameForPayload,
  resumeStepIfLinked,
  STATUS_DEFAULT_MESSAGE,
} from './resolvers.js';
import {
  SandboxImageUnavailableError,
  ensureProviderSandboxImage,
  markProvidersReady,
  probeCliPath,
  removeOrphanedPreviousImage,
  withImageTagLock,
} from './images.js';
import { resolveInvocationCost } from './invocation-cost.js';
import {
  codexAppServerFallbackWarning,
  forgetCodexAppServerVerdictForOtherBinary,
  recordCodexAppServerRuntimeFailure,
} from '../../cli-adapters/codex-app-server-verdict.js';
import { foldCliParkOnResume, markCliParkBegin } from '../cli-park-timing.js';
import { enqueueAdvance, supersedeDeadTaskRuns } from '../task-queue.js';
import { pruneJobSchedulers } from '../job-scheduler-prune.js';
import { agentRulesOf } from '../../orchestrator/agent-rules.js';
import { houseRulesOf } from '../../orchestrator/house-rules.js';
import { scoreHouseRulesInBackground } from '../../orchestrator/house-rules-similarity.js';
import {
  cleanupTaskAuthVolumes,
  codexLoginForRun,
  findTaskAuthVolumes,
  clearTaskAuthPreparationState,
  syncRefreshedAuthToUserVolumes,
} from '../../sandbox/task-auth-volume.js';
import { prepareLoginVolumes } from '../../sandbox/login-destinations.js';
import type { PendingDatabaseRestore } from '@haive/shared/database-restore';
import { omittedRestoreOptions, restoreOptions } from '../../sandbox/ddev-restore-guidance.js';
import { owedDatabaseRestore, pendingDatabaseRestore } from '../../repo/database-restore.js';
import {
  classifyRuntime,
  withDdevProgress,
} from '../../step-engine/steps/workflow/_app-runtime.js';
import {
  DdevSnapshotRestoreError,
  restoreExistingDdevDatabase,
  withDdevRestoreFence,
} from '../../sandbox/ddev-runner.js';
import { findTaskRunner } from '../../sandbox/runner-probe.js';
import { resolveRepoPath } from './app-reach.js';
import { pollTaskCancellation } from '../../step-engine/task-cancellation.js';
import {
  RUNNER_FENCE_WAIT_MS,
  RunnerWaitError,
  whileTaskRunnersBusy,
} from '../../sandbox/runner-activity.js';
import { codeLine } from '../../step-engine/markdown-literal.js';
import {
  heldInvocationIds,
  invocationHasOtherHolder,
  whileInvocationHeld,
} from '../cli-invocation-jobs.js';

/** The auth volume a provider row owns. Both users here (the pre-login chown and sign-out)
 *  must agree with what a task actually mounts, so they resolve it through the same shared
 *  function rather than re-deriving it — a sign-out that computed a different name would
 *  report success while leaving the credential in place. */
function authVolumeFor(
  provider: {
    id: string;
    userId: string;
    name: CliProviderName;
    authMode: AuthMode;
    isolateAuth: boolean;
  },
  pathIndex: number,
): string {
  return resolveCliAuthUserVolumeName(
    {
      userId: provider.userId,
      providerId: provider.id,
      providerName: provider.name,
      authMode: provider.authMode,
      isolateAuth: provider.isolateAuth,
    },
    pathIndex,
  );
}

/** A run writes only the mining row still linked to it: a re-roll moves the row to a new run. */
export function ownMiningRow(agentMiningId: string, invocationId: string) {
  return and(
    eq(schema.taskStepAgentMinings.id, agentMiningId),
    eq(schema.taskStepAgentMinings.cliInvocationId, invocationId),
    // A failed step's release fails the row and keeps the link; a late write must not revive it.
    inArray(schema.taskStepAgentMinings.status, ['pending', 'running']),
  );
}

/** A recap lands only while its run stands, and only on the row version it summarized: a Retry
 *  supersedes a step's runs before it resets the row, so a run queued in between stands. */
export async function writeStepSummary(
  db: Database,
  invocationId: string,
  stepId: string,
  summarizedEndedAt: string | undefined,
  text: string,
): Promise<{ stepId: string; round: number } | null> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ supersededAt: schema.cliInvocations.supersededAt })
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.id, invocationId))
      .for('update');
    if (!run || run.supersededAt) return null;
    const [step] = await tx
      .update(schema.taskSteps)
      .set({ summary: text, updatedAt: new Date() })
      .where(
        and(
          eq(schema.taskSteps.id, stepId),
          eq(schema.taskSteps.status, 'done'),
          summarizedEndedAt ? eq(schema.taskSteps.endedAt, new Date(summarizedEndedAt)) : undefined,
        ),
      )
      .returning({ stepId: schema.taskSteps.stepId, round: schema.taskSteps.round });
    return step ?? null;
  });
}

/** Lands only while its run stands, since a Retry supersedes a step's runs before it resets the row;
 *  a row left `pending` or `skipped` is not the failure it describes. */
async function writeLoginHint(
  db: Database,
  invocationId: string,
  stepId: string,
  hint: CliLoginRequiredError['hint'],
): Promise<void> {
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({ supersededAt: schema.cliInvocations.supersededAt })
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.id, invocationId))
      .for('update');
    if (!run || run.supersededAt) return;
    await tx
      .update(schema.taskSteps)
      .set({ errorHint: hint, updatedAt: new Date() })
      .where(
        and(
          eq(schema.taskSteps.id, stepId),
          notInArray(schema.taskSteps.status, ['pending', 'skipped']),
        ),
      );
  });
}

export async function handleCliExecJob(
  db: Database,
  payload: CliExecJobPayload,
  deps: CliExecDeps = defaultDeps,
  pickup?: BudgetJob,
): Promise<ExecutionOutcome | void> {
  const house: { scoring?: Promise<void> } = {};
  try {
    return await whileInvocationHeld(payload.invocationId, () =>
      admitCliExecJob(db, payload, deps, house, pickup),
    );
  } finally {
    // Every invocation can be the last holder of task scratch, including a scan or a
    // finalized redelivery. Keep this outside the run's error handler: cleanup cannot
    // rewrite a recorded outcome, and boot covers a process that exits before this pass.
    try {
      await cleanupTaskScratchWorkspace(db, payload.taskId);
    } catch (err) {
      log.warn({ err, taskId: payload.taskId }, 'terminal invocation scratch cleanup failed');
    }
    await house.scoring;
  }
}

const CODEX_LOGIN_MAX_WAIT_MS = 20 * 60_000;
const CODEX_LOGIN_RETRY_MS = 30_000;

type InvocationJobData = CliExecJobPayload & CodexLoginWait;

async function deferCodexLogin(
  db: Database,
  payload: InvocationJobData,
  queue: BudgetJob | undefined,
  waitedMs: number,
  reason: 'checking' | 'renewal',
  retryAfterMs?: number,
): Promise<never> {
  if (!queue?.token) throw new CodexLoginBusyError(retryAfterMs, reason);
  const now = Date.now();
  await markWaiting(
    db,
    payload.invocationId,
    retryAfterMs
      ? 'Waiting for the Codex login to reach its renewal window.'
      : reason === 'checking'
        ? 'Another Codex run using this login is checking its credentials.'
        : 'Waiting for another Codex run using this login to finish because the login is about to renew.',
  ).catch((err: unknown) => {
    log.warn({ err, invocationId: payload.invocationId }, 'Codex wait status update failed');
  });
  await deferJob(
    queue.job,
    retryAfterMs ?? CODEX_LOGIN_RETRY_MS,
    queue.token,
    async () => {
      if (payload.codexLoginDeferredAt === undefined)
        await queue.job.updateData?.({
          ...payload,
          ...(waitedMs > 0 && { codexLoginWaitedMs: waitedMs }),
          codexLoginDeferredAt: now,
        });
    },
    now + (queue.codexMaxWaitMs ?? CODEX_LOGIN_MAX_WAIT_MS) - waitedMs,
  );
  throw new DelayedError();
}

async function readCliInvocation(db: Database, invocationId: string) {
  const row = await db.query.cliInvocations.findFirst({
    where: eq(schema.cliInvocations.id, invocationId),
    columns: {
      id: true,
      taskId: true,
      taskStepId: true,
      claimContext: true,
      startedAt: true,
      endedAt: true,
      supersededAt: true,
      exitCode: true,
      rawOutput: true,
      parsedOutput: true,
      errorMessage: true,
      tokenUsage: true,
    },
    with: {
      task: { columns: { ...taskBudgetColumns, deadAt: true, orchestrationEpoch: true } },
      cliProvider: {
        columns: {
          name: true,
          id: true,
          userId: true,
          authMode: true,
          envVars: true,
          cliArgs: true,
          isolateAuth: true,
        },
      },
    },
  });
  if (!row) {
    log.warn({ invocationId }, 'cli invocation row missing');
    return;
  }
  // A redelivered job whose invocation was already finalized — cancelled by the
  // user (cancel-active-cli sets ended+superseded) or superseded by a step retry
  // — must NOT re-run: that would spawn a fresh sandbox and burn a CLI call for a
  // row the user already stopped.
  if (row.endedAt || row.supersededAt) {
    log.info({ invocationId }, 'cli invocation already finalized; skipping redelivery');
    // A completion recovered after worker death has only persisted evidence. PR 2
    // deliberately records unknown here: totals alone cannot rebuild requests, and a
    // retained stream may be missing/elided. Never rerun a model to recover usage.
    return {
      outcome: {
        exitCode: row.exitCode,
        rawOutput: row.rawOutput,
        parsedOutput: row.parsedOutput,
        errorMessage: row.errorMessage,
        tokenUsage: row.tokenUsage,
        requestUsage: unknownRequestUsage('recovered-completion'),
      },
    };
  }
  return { row };
}

/** A permanent pin failure clears deadAt before its retryable run cleanup. Neither a dead
 *  nor a failed task may start a queued invocation in that gap. */
async function endedForDeadTask(
  db: Database,
  row: { id: string; taskId: string; task: { status: string; deadAt: Date | null } },
): Promise<boolean> {
  const { task } = row;
  if (
    task.status !== 'failed' &&
    !(task.deadAt && task.status !== 'cancelled' && task.status !== 'completed')
  )
    return false;
  await db.transaction((tx) => supersedeDeadTaskRuns(tx, eq(schema.cliInvocations.id, row.id)));
  log.info(
    { invocationId: row.id, taskId: row.taskId },
    'cli invocation of a dead or failed task ended without running',
  );
  return true;
}

function needsRuntime(payload: CliExecJobPayload, status: string): boolean {
  return payload.purpose !== 'step_summary' && status !== 'completed' && status !== 'cancelled';
}

type TaskStatus = (typeof schema.tasks.$inferSelect)['status'];
const restoreRetry = (
  taskId: string,
  pending: PendingDatabaseRestore | undefined,
  status: TaskStatus,
) =>
  `${CLI_RUNNER_WAIT_HEADLINE} and its database could not be checked. Retry the step when the runtime is ready. If that still fails, check DDEV. ${restoreOptions(taskId, pending, status)}`;
const OMITTED_DB_RUNNING = `${CLI_RUNNER_WAIT_HEADLINE}. DDEV configuration omits db but the database is still running. Check the project and its database before retrying. The restore is still owed.`;
const restoreRefusal = (
  taskId: string,
  pending: PendingDatabaseRestore | undefined,
  status: TaskStatus,
) =>
  `${CLI_RUNNER_WAIT_HEADLINE} and its database is still owed a restore. ${restoreOptions(taskId, pending, status)}`;

async function admitCliExecJob(
  db: Database,
  payload: CliExecJobPayload,
  deps: CliExecDeps,
  house: { scoring?: Promise<void> },
  pickup?: BudgetJob,
): Promise<ExecutionOutcome | void> {
  const before = await readCliInvocation(db, payload.invocationId);
  if (!before?.row) return before?.outcome;
  // Checked before admission and the fence, so dead tasks keep their terminal disposition.
  if (await endedForDeadTask(db, before.row)) return;
  if (before.row.cliProvider?.name === 'muse-code') {
    try {
      await assertMuseCodeDispatchAvailable(db, before.row.taskId, before.row.cliProvider.id);
    } catch (err) {
      if (!(err instanceof MuseCodeUnavailableError)) throw err;
      if (before.row.startedAt && invocationHasOtherHolder(payload.invocationId)) throw err;
      return recordCliFailure(
        db,
        payload,
        err,
        err.message,
        undefined,
        before.row.startedAt ?? undefined,
      );
    }
  }

  // Every run waits out a runner replacement, summaries included (S27): `needsRuntime` gates the
  // owed-restore check inside, never this fence.
  let entered = false;
  try {
    return await whileTaskRunnersBusy(payload.taskId, () => {
      entered = true;
      return runCliExecJob(db, payload, deps, house, pickup);
    });
  } catch (err) {
    // A delayed invocation would keep the step in waiting_cli and block the restore retry.
    if (entered || before.row.startedAt || !(err instanceof RunnerWaitError)) throw err;
    const pending = await pendingDatabaseRestore(db, payload.taskId);
    return recordCliFailure(
      db,
      payload,
      err,
      pending
        ? restoreRetry(payload.taskId, pending, before.row.task.status)
        : `${CLI_RUNNER_WAIT_HEADLINE} and did not become ready. Retry the step when the runtime is ready.`,
    );
  }
}

// Progress can arrive after the restore finishes. Never overwrite a live or finalized run.
function unstartedInvocation(invocationId: string) {
  return and(
    eq(schema.cliInvocations.id, invocationId),
    isNull(schema.cliInvocations.startedAt),
    isNull(schema.cliInvocations.endedAt),
    isNull(schema.cliInvocations.supersededAt),
  );
}

// Boot preserves runtime containers but loses the in-process fence. A CLI can reach the
// serving app directly, so it cannot rely on its first command to trigger recovery.
async function restoreBeforeCli(
  db: Database,
  { taskId, invocationId }: CliExecJobPayload,
  epoch: number,
): Promise<boolean | 'database-omitted-running'> {
  const cancellation = pollTaskCancellation(
    db,
    taskId,
    epoch,
    AbortSignal.timeout(RUNNER_FENCE_WAIT_MS),
  );
  const { signal, throwIfCancelled } = cancellation;
  try {
    let omittedRunning = false;
    const ready = await withDdevRestoreFence(taskId, signal, async () => {
      throwIfCancelled();
      // A previous pickup or ensure may have settled it while we waited for the boot turn.
      if ((await owedDatabaseRestore(db, taskId)) === undefined) return true;
      const presence = await findTaskRunner(ddevRunnerName(taskId), taskId);
      // Nothing is reachable. The agent can fix a broken config and its first ensure restores.
      if (!presence?.running) return true;

      const repoPath = await resolveRepoPath(db, taskId);
      if (!repoPath) throw new Error('Task repository is unavailable for database recovery');
      const runtime = await classifyRuntime({
        db,
        taskId,
        repoPath,
        logger: log,
        signal,
        throwIfCancelled,
        // An unreadable config proves nothing about DDEV: retry rather than admit onto the database.
        strictConfigRead: true,
      });
      throwIfCancelled();
      if (runtime.mode !== 'ddev' || !runtime.repoSubpath) {
        log.warn(
          { taskId, mode: runtime.mode },
          'CLI pickup cannot restore a task that no longer uses DDEV',
        );
        return true;
      }
      const { repoSubpath } = runtime;
      const emitProgress = async (statusMessage: string) => {
        try {
          await db
            .update(schema.cliInvocations)
            .set({ statusMessage })
            .where(unstartedInvocation(invocationId));
        } catch (err) {
          log.warn(
            { cause: safeErrorDetails(err), invocationId },
            'failed to update database restore progress',
          );
        }
      };
      const result = await withDdevProgress({ emitProgress }, 'Restoring the DDEV database…', () =>
        restoreExistingDdevDatabase(taskId, repoSubpath, signal),
      );
      throwIfCancelled();
      if (result === 'database-omitted-running') {
        // The fence needs false to refuse other commands waiting on this runner.
        omittedRunning = true;
        return false;
      }
      if (result === 'database-omitted') {
        log.warn(
          { taskId },
          'CLI pickup leaves the restore owed because this project omits its database',
        );
        return true;
      }
      if (result === 'workspace-mismatch') {
        log.warn({ taskId }, 'CLI pickup cannot restore a DDEV runner for another workspace');
        return true;
      }
      // Never overwrite later work. Tables leave the event outstanding.
      return (await owedDatabaseRestore(db, taskId)) === undefined;
    });
    return omittedRunning ? 'database-omitted-running' : ready;
  } finally {
    cancellation.dispose();
  }
}

async function runCliExecJob(
  db: Database,
  payload: InvocationJobData,
  deps: CliExecDeps,
  house: { scoring?: Promise<void> },
  budgetJob?: BudgetJob,
): Promise<ExecutionOutcome | void> {
  // The runner fence can hold a job for an hour. Recheck both the invocation and
  // its task after admission before deciding whether this job can still start.
  const current = await readCliInvocation(db, payload.invocationId);
  if (!current?.row) return current?.outcome;
  const { row } = current;
  if (await endedForDeadTask(db, row)) return;

  // This common entry also covers token-less direct callers and every execution kind.
  await enforceTaskBudgetGate(db, payload.taskId, payload.invocationId, row.task, budgetJob);

  async function deferStartedCodex(
    expectedStart: Date,
    reason: 'checking' | 'renewal',
    retryAfterMs?: number,
  ) {
    const queued = await db.transaction(async (tx) => {
      const [reset] = await tx
        .update(schema.cliInvocations)
        .set({ startedAt: null, timeoutMs: null })
        .where(
          and(
            eq(schema.cliInvocations.id, row.id),
            eq(schema.cliInvocations.startedAt, expectedStart),
            isNull(schema.cliInvocations.endedAt),
            isNull(schema.cliInvocations.supersededAt),
          ),
        )
        .returning({ id: schema.cliInvocations.id });
      if (!reset) return false;
      if (payload.agentMiningId) {
        await tx
          .update(schema.taskStepAgentMinings)
          .set({ status: 'pending', startedAt: null, updatedAt: new Date() })
          .where(ownMiningRow(payload.agentMiningId, row.id));
      }
      if (payload.taskStepId) await markCliParkBegin(tx, payload.taskStepId);
      return true;
    });
    if (queued) return deferCodexLogin(db, payload, budgetJob, waitedMs, reason, retryAfterMs);
    return;
  }
  const timeout = () => new Error('Timed out waiting for the Codex login.');
  const wait =
    !row.startedAt &&
    row.cliProvider?.name === 'codex' &&
    (await codexLoginWait(
      cliAuthTaskVolumeName(payload.taskId, 'codex', 0),
      payload.timeoutMs,
      undefined,
      codexLoginForRun(db, row.cliProvider, payload.taskId, row.id),
    ));
  // Freeze the wait at pickup. If launch loses the login, resume from
  // this total without charging the time spent preparing the run.
  const waitedMs = codexLoginWaitedMs(payload);
  const expired = waitedMs >= (budgetJob?.codexMaxWaitMs ?? CODEX_LOGIN_MAX_WAIT_MS);
  if (wait && !expired) return deferCodexLogin(db, payload, budgetJob, waitedMs, wait);
  if (
    !wait &&
    row.cliProvider?.name === 'codex' &&
    (payload.codexLoginDeferredAt !== undefined || payload.codexLoginWaitedMs !== undefined) &&
    budgetJob?.job.updateData
  ) {
    // A redelivery after admission starts a new wait.
    const data = { ...payload };
    delete data.codexLoginDeferredAt;
    delete data.codexLoginWaitedMs;
    const job = budgetJob.job;
    await retryJobWrite(job, () => job.updateData!(data));
    payload = data;
  }

  if (
    needsRuntime(payload, row.task.status) &&
    (await owedDatabaseRestore(db, payload.taskId)) !== undefined
  ) {
    const ready = await restoreBeforeCli(db, payload, row.task.orchestrationEpoch).catch(
      (err: unknown) => {
        log.warn(
          {
            taskId: payload.taskId,
            invocationId: payload.invocationId,
            cause: safeErrorDetails(err),
          },
          'database recovery before CLI execution failed',
        );
        // A probe or wait that threw established nothing about the database.
        return err instanceof DdevSnapshotRestoreError ? false : undefined;
      },
    );
    // A restore can outlast the step or task that requested it.
    const after = await readCliInvocation(db, payload.invocationId);
    if (!after?.row) return after?.outcome;
    if (await endedForDeadTask(db, after.row)) return;
    if (
      ready !== true ||
      after.row.task.status === 'cancelled' ||
      after.row.task.orchestrationEpoch > row.task.orchestrationEpoch
    ) {
      const pending = await pendingDatabaseRestore(db, payload.taskId);
      const owed = pending?.probeOnly ? null : pending?.snapshot;
      const status = after.row.task.status;
      const failure = new RunnerWaitError(
        !needsRuntime(payload, status)
          ? restoreOptions(payload.taskId, pending, status)
          : ready === 'database-omitted-running'
            ? `${OMITTED_DB_RUNNING} ${omittedRestoreOptions(payload.taskId, owed, pending?.detachedVolume)}`
            : ready === false
              ? restoreRefusal(payload.taskId, pending, status)
              : restoreRetry(payload.taskId, pending, status),
      );
      // A redelivery cannot finalize a run another pickup already owns.
      if (row.startedAt || after.row.startedAt) throw failure;
      return recordCliFailure(db, payload, failure, failure.message);
    }
    await enforceTaskBudgetGate(
      db,
      payload.taskId,
      payload.invocationId,
      after.row.task,
      budgetJob,
    );
  }

  const delivery = claimDelivery(db, row);
  async function rebuildPrompt() {
    const retired = await delivery?.retire();
    if (!retired) return;
    await publishCliExit(row.id, -1);
    if (row.taskStepId) await markCliParkBegin(db, row.taskStepId);
    const { target } = retired;
    if (target)
      await enqueueAdvance(row.taskId, target.userId, target.stepId, target.round, target.epoch);
  }
  if (delivery) {
    if (invocationHasOtherHolder(row.id)) return;
    if (!(await delivery.valid())) return rebuildPrompt();
  }

  // Decided with the prompt at dispatch, recorded when the run starts: a job that never starts was
  // given nothing.
  const agentRules = agentRulesOf(payload.spec);
  const houseRules = houseRulesOf(payload.spec);
  // Also covers jobs queued before dispatch-side assignment recording was deployed.
  const assignedAgentIds = assignedAgentIdsOf(payload.spec);
  const preparationStartedAt = new Date();
  const [started] = await db
    .update(schema.cliInvocations)
    // Run truly begins here. Overwrite any waiting copy a gate wrote while this was held
    // (markWaiting in agent-reserve.ts) with the live default, so a multi-invocation step's
    // blue status banner shows "Waiting for AI analysis…" instead of the stale queued
    // message; the statusUpdater later refines it to the actual tool/activity.
    .set({
      startedAt: preparationStartedAt,
      statusMessage: STATUS_DEFAULT_MESSAGE,
      assignedAgentIds,
      ...(agentRules ? { agentRules } : {}),
      ...(houseRules ? { houseRules } : {}),
    })
    .where(
      and(
        eq(schema.cliInvocations.id, row.id),
        sql`exists (select 1 from ${schema.tasks} where ${schema.tasks.id} = ${schema.cliInvocations.taskId} and (${schema.tasks.budgetParkedAt} is null or ${schema.tasks.status} in ('completed', 'cancelled', 'failed')))`,
        isNull(schema.cliInvocations.endedAt),
        isNull(schema.cliInvocations.supersededAt),
      ),
    )
    .returning({ id: schema.cliInvocations.id });
  // A Retry or a Stop can supersede the run after the read above, and its sandbox kill runs before
  // this job has a container to kill.
  if (!started) {
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, payload.taskId),
      columns: taskBudgetColumns,
    });
    if (task)
      await enforceTaskBudgetGate(db, payload.taskId, payload.invocationId, task, budgetJob);
    const invocation = await db.query.cliInvocations.findFirst({
      where: eq(schema.cliInvocations.id, row.id),
      columns: { endedAt: true, supersededAt: true },
    });
    // Resume may have cleared the latch since the CAS refused. A live row still
    // needs its job: retry admission rather than completing an unstarted summary.
    if (invocation && !invocation.endedAt && !invocation.supersededAt)
      throw new TaskBudgetAdmissionError();
    log.info({ invocationId: payload.invocationId }, 'cli invocation superseded before it started');
    return;
  }
  house.scoring = scoreHouseRulesInBackground(db, row.id, payload.taskId, houseRules);

  // Work resumed: this invocation is now running, so close any waiting_cli park the step
  // accrued (initial queue wait, or a rate-limit/allowance park between waves) by folding
  // the elapsed span into idle_ms. Guarded/atomic — the first invocation of a parallel batch
  // folds; the rest no-op.
  if (payload.taskStepId) await foldCliParkOnResume(db, payload.taskStepId);

  if (payload.agentMiningId) {
    await db
      .update(schema.taskStepAgentMinings)
      .set({ status: 'running', startedAt: new Date(), updatedAt: new Date() })
      .where(ownMiningRow(payload.agentMiningId, row.id));
  }

  let startedAt = Date.now();
  let inputsLoaded = false;
  let outcome: ExecutionOutcome;
  try {
    if (wait) {
      inputsLoaded = true;
      throw timeout();
    }
    const providerSecrets = payload.cliProviderId
      ? await resolveProviderSecrets(db, payload.cliProviderId)
      : {};
    const gitEnv = await resolveGitEnv(db, { userId: payload.userId, taskId: payload.taskId });
    const secrets: Record<string, string> = { ...gitEnv, ...providerSecrets };
    inputsLoaded = true;
    // Dispatch has no decrypted secrets; validate only once the execution env can be assembled.
    if (row.cliProvider?.name === 'muse-code' && row.cliProvider.authMode === 'api_key') {
      const env = { ...(payload.spec as CliCommandSpec).env, ...secrets };
      if (!env.META_API_KEY?.trim()) {
        throw new ProviderBuildError('muse-code', 'Muse Code API key is required');
      }
    }
    startedAt = Date.now();
    const result = await measureKnowledgeRun(db, payload, () =>
      executeByKind(db, payload, deps, secrets, delivery).finally(() => delivery?.flush()),
    );
    const durationMs = Date.now() - startedAt;

    const providerName = await resolveProviderNameForPayload(db, payload);
    const finalErrorMessage = interpretCliFailure(
      result,
      providerName,
      row.cliProvider?.authMode,
      row.cliProvider?.envVars,
      row.cliProvider?.cliArgs,
    );

    // A codex run that found its app-server transport broken sends the rest of this task back to
    // `codex exec` for that provider, so no later dispatch builds app-server again — including the
    // re-dispatch its own transient headline is about to trigger — and tells the person watching,
    // on the step. A run that behaved still reports which codex it ran, and a verdict taken on a
    // different binary is dropped so the next dispatch re-probes. Best-effort throughout: the
    // bookkeeping must never fail the invocation that observed it.
    const codexAppServerFailure = result.codexAppServer?.failure ?? null;
    const codexBinaryVersion = result.codexAppServer?.binaryVersion ?? null;
    if (payload.cliProviderId && (codexAppServerFailure || codexBinaryVersion)) {
      try {
        if (codexAppServerFailure) {
          await recordCodexAppServerRuntimeFailure(
            db,
            payload.taskId,
            payload.cliProviderId,
            codexAppServerFailure,
            codexBinaryVersion,
          );
          log.warn(
            {
              invocationId: row.id,
              providerId: payload.cliProviderId,
              stage: codexAppServerFailure.stage,
              codexBinaryVersion,
            },
            'codex app-server transport failed; the task continues on codex exec',
          );
          if (payload.taskStepId)
            await appendInvocationStepWarning(
              db,
              row.id,
              payload.taskStepId,
              codexAppServerFallbackWarning(codexAppServerFailure, codexBinaryVersion, codeLine),
            );
        } else if (codexBinaryVersion) {
          const dropped = await forgetCodexAppServerVerdictForOtherBinary(
            db,
            payload.taskId,
            payload.cliProviderId,
            codexBinaryVersion,
          );
          if (dropped) {
            log.info(
              { invocationId: row.id, providerId: payload.cliProviderId, codexBinaryVersion },
              'codex binary changed under a stored app-server verdict; the next dispatch re-probes',
            );
          }
        }
      } catch (err) {
        log.warn({ err, invocationId: row.id }, 'failed to record the codex app-server outcome');
      }
    }

    await publishCliExit(payload.invocationId, result.exitCode);

    // What this run cost, decided from the same token buckets and model identity that
    // are being written below. Best-effort by design: a pricing gap must never fail an
    // invocation that already did its work, so a throw here leaves `cost` NULL and the
    // reads fall back to the legacy token_usage path.
    let cost: InvocationCost | null = null;
    try {
      cost = await resolveInvocationCost(db, {
        cliProviderId: payload.cliProviderId ?? null,
        providerName,
        tokenUsage: result.tokenUsage ?? null,
        modelIdentity: result.modelIdentity ?? null,
        requestUsage: result.requestUsage,
      });
    } catch (err) {
      log.warn({ err, invocationId: row.id }, 'invocation cost resolution failed');
    }

    await db.transaction(async (tx) => {
      await tx
        .update(schema.cliInvocations)
        .set({
          ...calculateInvocationCompletion({
            result,
            providerName,
            assignedAgentIds,
            cost,
            durationMs,
            finalErrorMessage,
          }),
          endedAt: new Date(),
        })
        .where(eq(schema.cliInvocations.id, row.id));
      if (payload.agentMiningId) {
        const failed = result.exitCode !== 0 || (finalErrorMessage?.trim().length ?? 0) > 0;
        await tx
          .update(schema.taskStepAgentMinings)
          .set({
            status: failed ? 'failed' : 'done',
            output: result.parsedOutput as unknown,
            rawOutput: result.rawOutput,
            errorMessage: finalErrorMessage,
            endedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(ownMiningRow(payload.agentMiningId, row.id));
      }
    });
    outcome = {
      exitCode: result.exitCode,
      rawOutput: result.rawOutput,
      parsedOutput: result.parsedOutput,
      errorMessage: finalErrorMessage,
      tokenUsage: result.tokenUsage,
      requestUsage: result.requestUsage ?? unknownRequestUsage(),
    };
  } catch (err) {
    if (err instanceof StaleClaimPrompt) return rebuildPrompt();
    if (err instanceof CodexLoginBusyError && expired) err = timeout();
    if (err instanceof CodexLoginBusyError) {
      // A sibling won during preparation, or the token aged into range. Undo
      // only this pickup, never a later delivery, a Stop or a Retry.
      return deferStartedCodex(preparationStartedAt, err.reason, err.retryAfterMs);
    }
    // A failed load is recorded only on the job's known last attempt; else it goes back unrecorded.
    const job = budgetJob?.job as Partial<Pick<Job, 'attemptsMade' | 'opts'>> | undefined;
    const attempts = job?.opts?.attempts;
    const lastAttempt = attempts !== undefined && (job?.attemptsMade ?? 0) + 1 >= attempts;
    if (!inputsLoaded && !lastAttempt) throw err;
    const durationMs = Date.now() - startedAt;
    const safeMessage = scrubWorkerErrorPaths(err);
    const message = inputsLoaded
      ? safeMessage
      : `Could not load the secrets or git identity for this run: ${safeMessage}`;
    return recordCliFailure(db, payload, err, message, { durationMs, assignedAgentIds });
  }

  await reconcileCompletedTaskBudget(db, payload.taskId, row.id);

  // The run is recorded as it ended, so nothing below may rewrite it: an error from here on
  // leaves the step to recovery instead of turning a finished run into a failed one.

  // Record what a model-capability failure (no vision, output-token ceiling) taught us
  // about this provider's model, so the NEXT dispatch carries the remedy. Deliberately
  // here rather than in the step runner: every invocation kind passes through this path,
  // so a mining agent or a DAG coder that discovers the limitation fixes it for the whole
  // task even though only the single-CLI step path auto-retries. Best-effort — a learn
  // must never fail the invocation it was observing.
  if (payload.cliProviderId) {
    try {
      const learnt = await learnModelLimitFromFailure(
        db,
        payload.cliProviderId,
        outcome.errorMessage,
      );
      if (learnt) {
        log.info(
          { invocationId: row.id, providerId: payload.cliProviderId, limits: learnt },
          'learned a model limitation from a failed invocation',
        );
      }
    } catch (err) {
      log.warn(
        { err, invocationId: row.id, providerId: payload.cliProviderId },
        'failed to record model limitation',
      );
    }
  }

  // Best-effort per-step summarizer: write task_steps.summary and stop. This
  // invocation is unlinked (taskStepId=null) so it must not resume the step.
  if (payload.purpose === 'step_summary') {
    // Redact before the cap, which could cut a credential out of the scanner's reach.
    const summaryText = redactCredentialText((outcome.rawOutput ?? '').trim()).slice(
      0,
      LEDGER_SUMMARY_MAX_CHARS,
    );
    if (payload.summaryForStepId && outcome.exitCode === 0 && summaryText) {
      try {
        const step = await writeStepSummary(
          db,
          row.id,
          payload.summaryForStepId,
          payload.summaryForStepEndedAt,
          summaryText,
        );
        // Mirror it into the task ledger so later steps inherit the recap. This pass
        // already ran and is unlinked from token totals, so compaction for the ledger
        // costs no extra call, prompt or tokens.
        if (step) {
          await recordLedgerEntry(
            db,
            payload.taskId,
            payload.summaryForStepId,
            { stepId: step.stepId, round: step.round, text: summaryText, kind: 'summary' },
            { whileStepDone: true },
          );
        }
      } catch (err) {
        log.warn({ err, invocationId: row.id }, 'step summary write failed (best-effort)');
      }
    }
    await cleanupAuthAfterTerminalSummary(db, payload.taskId);
    return outcome;
  }

  // Park-begin candidate: this invocation just ended. If it was the last one running for
  // the step and the step is still waiting_cli (didn't advance — a rate-limit/allowance
  // failure, or more agents still queued), stamp the wait so the ensuing gap bills as idle,
  // not work. Guarded/atomic — no-ops while any sibling invocation is still running.
  if (payload.taskStepId) await markCliParkBegin(db, payload.taskStepId);

  await resumeStepIfLinked(payload, outcome.exitCode === 0, outcome.errorMessage);
  // The BullMQ processor awaits and discards this value; request data never becomes
  // a Redis job returnvalue or a database column.
  return outcome;
}

async function recordCliFailure(
  db: Database,
  payload: CliExecJobPayload,
  err: unknown,
  message: string,
  run?: { durationMs: number; assignedAgentIds: string[] },
  refusedStart?: Date,
): Promise<void> {
  const { invocationId } = payload;
  log.error({ err, invocationId }, 'cli exec failed');
  if (run) await publishCliExit(invocationId, -1);
  const recorded = await db.transaction(async (tx) => {
    const failure = tx.update(schema.cliInvocations).set({
      exitCode: -1,
      errorMessage: message,
      durationMs: run?.durationMs ?? null,
      // No transcript reaches this path, so this is exactly the record the boot backfill
      // would have written from a null stream_log — plus the assignment, which only the
      // dispatch knows and the backfill never could.
      toolUsage: withAssignedAgents(unobservedToolUsage('stream'), run?.assignedAgentIds ?? []),
      endedAt: new Date(),
    });
    const byId = eq(schema.cliInvocations.id, invocationId);
    if (run) await failure.where(byId);
    else {
      // Stop, Retry or another pickup may have won while we waited. Only the winner
      // may close the stream, fail the mining row and resume the step.
      if (refusedStart && invocationHasOtherHolder(invocationId)) return false;
      const [ended] = await failure
        .where(
          refusedStart
            ? and(
                eq(schema.cliInvocations.id, invocationId),
                eq(schema.cliInvocations.startedAt, refusedStart),
                isNull(schema.cliInvocations.endedAt),
                isNull(schema.cliInvocations.supersededAt),
              )
            : unstartedInvocation(invocationId),
        )
        .returning({ id: schema.cliInvocations.id });
      if (!ended) return false;
    }
    if (payload.agentMiningId) {
      await tx
        .update(schema.taskStepAgentMinings)
        .set({
          status: 'failed',
          errorMessage: message,
          endedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(ownMiningRow(payload.agentMiningId, invocationId));
    }
    return true;
  });
  if (!recorded) return;
  if (!run) await publishCliExit(invocationId, -1);
  await reconcileCompletedTaskBudget(db, payload.taskId, invocationId);
  // Summarizer is best-effort: on failure leave summary null and do not resume or
  // retry (taskStepId is null so resumeStepIfLinked is a no-op anyway).
  if (payload.purpose === 'step_summary') {
    await cleanupAuthAfterTerminalSummary(db, payload.taskId);
    return;
  }
  if (err instanceof CliLoginRequiredError && payload.taskStepId) {
    try {
      await writeLoginHint(db, invocationId, payload.taskStepId, err.hint);
    } catch (hintError) {
      // The run's failure is already durable. A display hint must not replace that
      // error or prevent idle accounting and the step's continuation.
      log.warn({ err: hintError, invocationId }, 'failed to record CLI login hint');
    }
  }
  // Park-begin candidate (mirror of the success path): a failed invocation — including a
  // rate-limit/allowance fatal — that leaves the step in waiting_cli should have the ensuing
  // wait billed as idle, not work.
  if (payload.taskStepId) await markCliParkBegin(db, payload.taskStepId);
  await resumeStepIfLinked(payload, false, message);
  if (run) throw err;
}

/** Task completion deliberately does not wait for its best-effort summary invocation. That
 *  makes the normal terminal cleanup race the summary's still-mounted auth volume. Give the
 *  LAST summary to finish a second cleanup pass; earlier summaries simply observe another
 *  running mount and leave it for the last one. Sync credentials again first because the CLI
 *  may have rotated a single-use OAuth refresh token after completion's first sync pass. */
export async function cleanupAuthAfterTerminalSummary(db: Database, taskId: string): Promise<void> {
  try {
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { status: true },
    });
    if (!task || !['completed', 'failed', 'cancelled'].includes(task.status)) return;
    // The auth work gets its OWN catch; scratch is retried in the handler's finally.
    // They are unrelated resources that happen to share a trigger, and credentials are the
    // half more likely to throw — a rotated token, a volume still held. Sharing one try meant
    // one bad sync leaked a repo-less task's workspace for good, since this is the LAST thing
    // that runs for that task.
    try {
      const sync = await syncRefreshedAuthToUserVolumes(db, taskId);
      if (sync?.retainTaskCopy) return;
      const volumes = await findTaskAuthVolumes(taskId);
      await withTaskSettlementTransaction(db, async (tx, signal) => {
        await setTaskSettlementTimeout(tx);
        const [task] = await tx
          .select({ id: schema.tasks.id })
          .from(schema.tasks)
          .where(taskWriteTarget(taskId, { settled: true }))
          .for('no key update');
        if (!task) return;
        signal.throwIfAborted();
        clearTaskAuthPreparationState(taskId);
        const result = await cleanupTaskAuthVolumes(taskId, undefined, volumes, signal);
        if (result.removed.length > 0) {
          log.info(
            { taskId, volumes: result.removed.length },
            'terminal step summary removed deferred task auth volumes',
          );
        }
        if (result.failed.length > 0) {
          log.warn(
            { taskId, volumes: result.failed.map((f) => f.name) },
            'terminal step summary could not remove every deferred task auth volume',
          );
        }
      });
    } catch (err) {
      log.warn({ err, taskId }, 'terminal step summary auth cleanup failed');
    }
    // Scratch cleanup runs for every invocation in handleCliExecJob's finally. Its
    // settlement guard keeps failed recovery workspaces even though auth volumes go.
  } catch (err) {
    // The summary is best-effort and already finalized. Cleanup trouble must not turn its
    // successful task back into a failed queue job; boot's orphan reaper is the final backstop.
    log.warn({ err, taskId }, 'terminal step summary auth cleanup failed');
  }
}

export async function handleProbeJob(
  db: Database,
  payload: CliProbeJobPayload,
): Promise<CliProbeResult> {
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, payload.providerId),
    // Sign-out resets this check stamp without advancing the completed-login generation.
    // Keep its exact database precision for the publication compare-and-set.
    extras: {
      authCheckRevision: sql<string | null>`${schema.cliProviders.authLastCheckedAt}::text`.as(
        'auth_check_revision',
      ),
    },
  });
  if (!provider) {
    return {
      ok: false,
      providerId: payload.providerId,
      targetMode: 'cli',
      cli: { ok: false, error: 'provider not found' },
    };
  }

  // Login awaits its probe while the API owns the scope. No worker lock may span
  // image builds or CLI execution; a Grok Test renewal holds the scope lock only
  // across its grant, as the poller does. Publication below is conditional.
  return probeProvider(db, payload, provider);
}

async function probeProvider(
  db: Database,
  payload: CliProbeJobPayload,
  provider: typeof schema.cliProviders.$inferSelect & { authCheckRevision: string | null },
): Promise<CliProbeResult> {
  await assertMuseCodeProviderAvailable(provider, payload.userId);
  if (!cliAdapterRegistry.has(provider.name)) {
    return {
      ok: false,
      providerId: payload.providerId,
      targetMode: 'cli',
      cli: { ok: false, error: `no adapter registered for ${provider.name}` },
    };
  }
  const adapter = cliAdapterRegistry.get(provider.name);
  const candidateOnly = payload.oauthCandidate !== undefined;
  let secrets: Record<string, string>;
  if (candidateOnly) {
    // Bind the encrypted transport to this login and owner. Neither the active secret nor
    // the shared auth volume may rescue an invalid capture. Decode failures never echo data.
    if (provider.userId !== payload.userId || provider.name !== 'claude-code') {
      throw new Error('Invalid login candidate');
    }
    secrets = {
      CLAUDE_CODE_OAUTH_TOKEN: decryptCliLoginCandidate(
        payload.oauthCandidate!,
        payload.userId,
        payload.providerId,
        await secretsService.getMasterKek(),
      ),
    };
  } else {
    secrets = await resolveProviderSecrets(db, payload.providerId);
  }

  const probed = await probeCliPath(db, adapter, provider, secrets, {
    candidateOnly,
  });
  // CLI diagnostics can echo its environment. A candidate's raw output never enters the
  // persisted queue result, provider health, or logs, including version/unknown failures.
  const cli = candidateOnly
    ? {
        ok: probed.ok === true && probed.authStatus === 'ok',
        authStatus: probed.authStatus,
        durationMs: probed.durationMs,
        authMessage:
          probed.ok && probed.authStatus === 'ok'
            ? 'Candidate authentication verified'
            : 'Candidate authentication could not be verified',
        ...(!(probed.ok && probed.authStatus === 'ok')
          ? { error: 'Candidate authentication could not be verified' }
          : {}),
      }
    : probed;
  const result: CliProbeResult = {
    ok: cli.ok === true,
    providerId: payload.providerId,
    targetMode: 'cli',
    cli,
  };

  if (!candidateOnly && cli.authStatus) {
    await db
      .update(schema.cliProviders)
      .set({
        authStatus: cli.authStatus,
        authMessage: cli.authMessage ?? null,
        authLastCheckedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.cliProviders.id, provider.id),
          eq(schema.cliProviders.authGeneration, provider.authGeneration),
          eq(schema.cliProviders.authMode, provider.authMode),
          eq(schema.cliProviders.isolateAuth, provider.isolateAuth),
          sql`${schema.cliProviders.authLastCheckedAt} IS NOT DISTINCT FROM ${provider.authCheckRevision}::timestamp`,
        ),
      );
  }

  return result;
}

export async function handleBuildSandboxImageJob(
  db: Database,
  payload: SandboxImageBuildJobPayload,
): Promise<SandboxImageBuildResult> {
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, payload.providerId),
  });
  if (!provider) {
    return { ok: false, providerId: payload.providerId, error: 'provider not found' };
  }

  const cliVersion = provider.cliVersion || null;
  let resolution: ImageTagResolution | null;
  try {
    resolution = resolveImageTag({
      name: provider.name as CliProviderName,
      cliVersion,
      providerId: provider.id,
      sandboxDockerfileExtra: provider.sandboxDockerfileExtra,
    });
  } catch (err) {
    const error = safeErrorMessage(err);
    const wrote = await writeWhileWanted(
      db,
      provider.id,
      { refused: provider },
      {
        sandboxImageBuildStatus: 'failed',
        sandboxImageBuildError: error,
      },
    );
    log.warn({ err, providerId: provider.id }, 'sandbox image configuration refused');
    return { ok: false, providerId: provider.id, error: wrote ? error : SUPERSEDED_BUILD };
  }

  if (!resolution) {
    const wrote = await writeWhileWanted(db, provider.id, null, {
      sandboxImageTag: null,
      sandboxImageBuildStatus: 'idle',
      sandboxImageBuildError: null,
      sandboxImageBuiltAt: null,
    });
    if (!wrote) return { ok: false, providerId: provider.id, error: SUPERSEDED_BUILD };
    await removeOnceBuilt(db, provider.id, provider.sandboxImageTag, null);
    log.info(
      { providerId: provider.id },
      'sandbox image build skipped (no install lines, no extras)',
    );
    return { ok: true, providerId: provider.id };
  }

  const { tag: imageTag, shared } = resolution;
  const previousDbTag = provider.sandboxImageTag;
  type Claimed = Awaited<ReturnType<typeof markProvidersReady>> | null;
  // Only while the image stands, in the tag's turn, which a removal of the tag also takes.
  const claimNow = async (): Promise<Claimed> => {
    if (!(await defaultDockerRunner.inspect(imageTag)).exists) return null;
    return markProvidersReady(db, imageTag, provider.id, shared);
  };
  const claim = () => withImageTagLock(imageTag, claimNow);
  const removeReplaced = async (replaced: string[]) => {
    for (const tag of replaced) await removeOnceBuilt(db, provider.id, tag, imageTag);
  };
  // Built for a config the provider has since left: its image goes unless a row names it, and a
  // caller waiting to run it hears why.
  const superseded = async (): Promise<SandboxImageBuildResult> => {
    await removeOnceBuilt(db, provider.id, imageTag, null);
    log.info({ providerId: provider.id, imageTag }, 'sandbox image built for a config since left');
    return { ok: false, providerId: provider.id, error: SUPERSEDED_BUILD };
  };

  // The row keeps naming the image it has until this one exists, so a failed build leaves it there.
  const started = await writeWhileWanted(db, provider.id, imageTag, {
    sandboxImageBuildStatus: 'building',
    sandboxImageBuildError: null,
  });
  if (!started) return { ok: false, providerId: provider.id, error: SUPERSEDED_BUILD };

  try {
    if (!payload.force) {
      const claimed = await claim();
      if (claimed) {
        await removeReplaced(claimed.replaced);
        if (!claimed.self) return await superseded();
        log.info({ providerId: provider.id, imageTag, shared }, 'sandbox image cache hit');
        return { ok: true, providerId: provider.id, imageTag };
      }
    }

    let ownClaim: Claimed | undefined;
    let build = inFlightBuilds.get(imageTag);
    if (build) {
      log.info({ providerId: provider.id, imageTag }, 'joining a sandbox image build of this tag');
    } else {
      // The build and its claim share one turn, so a removal of the tag never falls between them.
      const started = withImageTagLock(imageTag, async () => {
        const built = await buildImage(resolution, provider.id);
        if (built.exitCode === 0) ownClaim = await claimNow();
        return built;
      });
      build = started;
      inFlightBuilds.set(imageTag, started);
      const settle = () => {
        if (inFlightBuilds.get(imageTag) === started) inFlightBuilds.delete(imageTag);
      };
      started.then(settle, settle);
    }

    const result = await build;
    const claimed =
      result.exitCode === 0 ? (ownClaim !== undefined ? ownClaim : await claim()) : null;
    if (claimed) {
      await removeReplaced(claimed.replaced);
      if (!claimed.self) return await superseded();
      log.info(
        { providerId: provider.id, imageTag, durationMs: result.durationMs },
        'sandbox image build succeeded',
      );
      return {
        ok: true,
        providerId: provider.id,
        imageTag,
        durationMs: result.durationMs,
      };
    }

    const errMsg =
      result.exitCode === 0
        ? 'the image was removed before this build could record it; build it again'
        : (result.error ?? result.stderr ?? `exit ${result.exitCode}`).slice(-4000);
    await writeWhileWanted(db, provider.id, imageTag, {
      sandboxImageBuildStatus: 'failed',
      sandboxImageBuildError: errMsg,
    });
    log.warn(
      { providerId: provider.id, imageTag, exitCode: result.exitCode },
      'sandbox image build failed',
    );
    return {
      ok: false,
      providerId: provider.id,
      error: errMsg,
      durationMs: result.durationMs,
    };
  } catch (err) {
    const errMsg = safeErrorMessage(err);
    await writeWhileWanted(db, provider.id, imageTag, {
      sandboxImageBuildStatus: 'failed',
      sandboxImageBuildError: errMsg,
    });
    log.error({ err, providerId: provider.id }, 'sandbox image build threw');
    return { ok: false, providerId: provider.id, error: errMsg };
  } finally {
    // A provider deleted before this build registered, or while it ran, may have had its removal
    // find no build to wait for, and a build that did not succeed leaves the tag it was replacing.
    try {
      const stillThere = await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider.id),
        columns: { id: true },
      });
      if (!stillThere) {
        for (const tag of new Set([imageTag, previousDbTag])) {
          if (tag) await removeOnceBuilt(db, provider.id, tag, null);
        }
      }
    } catch (err) {
      log.warn({ err, providerId: provider.id }, "could not remove a deleted provider's images");
    }
  }
}

/** Builds of each tag in flight in this process, which is the one worker the queued jobs and the
 *  inline dispatch build both run in: a provider that needs an image another is building joins
 *  that build instead of starting a second. */
const inFlightBuilds = new Map<string, Promise<DockerBuildResult>>();

/** Remove the image a deleted provider named, unless another provider names it too. */
export async function handleRemoveSandboxImageJob(
  db: Database,
  payload: SandboxImageRemoveJobPayload,
): Promise<void> {
  if (inFlightBuilds.has(payload.imageTag)) {
    log.info(payload, "waiting for the build of a deleted provider's tag before removing it");
  }
  await removeOnceBuilt(db, payload.providerId, payload.imageTag, null);
}

/** Remove `tag`'s image unless a provider names it, once a build of it running here has ended,
 *  whatever it ended in: that build claims the tag in the tag's turn, which the removal takes after. */
async function removeOnceBuilt(
  db: Database,
  providerId: string,
  tag: string | null,
  newTag: string | null,
): Promise<void> {
  const building = tag ? inFlightBuilds.get(tag) : undefined;
  if (building) {
    await building.then(
      () => undefined,
      () => undefined,
    );
  }
  await removeOrphanedPreviousImage(db, { providerId, previousDbTag: tag, newTag });
}

const SUPERSEDED_BUILD =
  'the provider changed, and now asks for another image than this build makes';

type ImageConfig = Pick<
  typeof schema.cliProviders.$inferSelect,
  'name' | 'cliVersion' | 'sandboxDockerfileExtra'
>;

/** Write only while the locked config still asks for this tag (null: no image), or still
 *  equals the refused config. A refusal wants no buildable tag, distinct from no image. */
async function writeWhileWanted(
  db: Database,
  providerId: string,
  wanted: string | null | { refused: ImageConfig },
  set: Partial<typeof schema.cliProviders.$inferInsert>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        name: schema.cliProviders.name,
        cliVersion: schema.cliProviders.cliVersion,
        sandboxDockerfileExtra: schema.cliProviders.sandboxDockerfileExtra,
      })
      .from(schema.cliProviders)
      .where(eq(schema.cliProviders.id, providerId))
      .for('update');
    if (!row) return false;
    if (wanted !== null && typeof wanted === 'object') {
      const { refused } = wanted;
      if (
        row.name !== refused.name ||
        row.cliVersion !== refused.cliVersion ||
        row.sandboxDockerfileExtra !== refused.sandboxDockerfileExtra
      )
        return false;
    } else {
      let wants: string | null;
      try {
        wants =
          resolveImageTag({
            name: row.name as CliProviderName,
            cliVersion: row.cliVersion || null,
            providerId,
            sandboxDockerfileExtra: row.sandboxDockerfileExtra,
          })?.tag ?? null;
      } catch {
        return false;
      }
      if (wants !== wanted) return false;
    }
    await tx
      .update(schema.cliProviders)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(schema.cliProviders.id, providerId));
    return true;
  });
}

/** One docker build of `resolution`'s tag. The builder alone removes the image the tag named
 *  before, since a provider that joined the build has nothing of its own to replace. */
async function buildImage(
  resolution: ImageTagResolution,
  providerId: string,
): Promise<DockerBuildResult> {
  const imageTag = resolution.tag;
  const previousInspect = await defaultDockerRunner.inspect(imageTag);
  const previousImageId = previousInspect.exists ? previousInspect.imageId : null;

  const dockerfileContent = renderDockerfile(resolution);
  const buildDir = join(tmpdir(), `haive-sandbox-build-${randomUUID()}`);
  const dockerfilePath = join(buildDir, 'Dockerfile');

  try {
    // Every rendered Dockerfile here is `FROM haive-cli-sandbox:latest`, which is built
    // locally and pushed nowhere — so a pruned host makes docker try to PULL it and the
    // build dies on "pull access denied". Inside the try so the failure lands in
    // sandbox_image_build_error like any other build failure.
    await ensureSandboxCoreImage();
    await mkdir(buildDir, { recursive: true });
    await writeFile(dockerfilePath, dockerfileContent, 'utf8');

    log.info({ providerId, imageTag, shared: resolution.shared }, 'building sandbox image');
    const result = await defaultDockerRunner.build({
      contextDir: buildDir,
      dockerfilePath,
      tag: imageTag,
      timeoutMs: 20 * 60 * 1000,
    });

    if (
      result.exitCode === 0 &&
      previousImageId &&
      result.imageId &&
      previousImageId !== result.imageId
    ) {
      const removeResult = await defaultDockerRunner.remove(previousImageId);
      if (!removeResult.ok) {
        log.warn(
          {
            providerId,
            imageTag,
            previousImageId,
            ...toolFailureDetails(removeResult),
          },
          'failed to remove previous sandbox image',
        );
      } else {
        log.info({ providerId, imageTag, previousImageId }, 'removed previous sandbox image');
      }
    }
    return result;
  } finally {
    rm(buildDir, { recursive: true, force: true }).catch((err: unknown) => {
      log.warn({ err, buildDir }, 'failed to cleanup sandbox build dir');
    });
  }
}

export async function handleRefreshCliVersionsJob(
  db: Database,
  trigger: RefreshTrigger = 'unknown',
): Promise<RefreshCliVersionsJobResult> {
  const runId = randomUUID();
  const started = {
    kind: VERSION_REFRESH_KIND,
    runId,
    trigger,
    startedAt: new Date(),
    finishedAt: null,
    result: null,
  };
  // Record before remote work, best-effort: a result-store outage must not prevent
  // sources from refreshing. A later throw or process death leaves an unfinished run.
  try {
    // An older run whose start write lands after a newer one's leaves the newer row in place.
    await db
      .insert(schema.refreshRuns)
      .values(started)
      .onConflictDoUpdate({
        target: schema.refreshRuns.kind,
        set: started,
        setWhere: lte(schema.refreshRuns.startedAt, started.startedAt),
      });
  } catch (err) {
    log.warn({ err, runId }, 'failed to record refresh start');
  }
  // The OpenRouter model catalog rides this job rather than getting its own: it is
  // the same kind of cached remote list on the same cadence, and reusing the job
  // means the provider form's existing "refresh versions" button refreshes it too.
  // Each refresher records its own failure and returns rather than throwing, so one
  // unreachable source cannot fail the job or wipe the other two caches.
  const [cli, tools, openrouter, browsers, ruby] = await Promise.all([
    refreshAllCliVersions(db),
    refreshAllToolVersions(db),
    refreshOpenRouterModels(db),
    // Beside the others, not after: unlike refreshModelPrices below it reads none of their
    // caches, so it has nothing to race.
    refreshBrowserVersions(db),
    // Same reasoning: the Ruby interpreter catalog reads no other cache. It rides this job
    // rather than getting its own for the same reason the browser catalog does — same kind
    // of cached remote list, same cadence, same refresh button.
    refreshRubyVersions(db),
  ]);
  // Model prices and FX ride the same job for the same reasons, but SEQUENTIALLY after
  // the catalog rather than beside it: refreshModelPrices reads openrouter_model_cache
  // for the gateway's own resale rates instead of re-fetching that 4 MB payload, so it
  // must see the refresh above rather than race it. Both follow the same
  // record-the-error-and-return contract, so neither can fail the job.
  const prices = await refreshModelPrices(db, openrouter);
  const fx = await refreshFxRates(db);
  const result: RefreshCliVersionsJobResult = {
    runId,
    startedAt: started.startedAt.toISOString(),
    ...(prices.skipped?.length ? { skipped: prices.skipped } : {}),
    ...(prices.unsupported?.length ? { unsupported: prices.unsupported } : {}),
    ok: cli.ok && tools.ok && openrouter.ok && browsers.ok && ruby.ok && prices.ok && fx.ok,
    refreshed: [
      ...cli.refreshed,
      ...tools.refreshed,
      ...openrouter.refreshed,
      ...browsers.refreshed,
      ...ruby.refreshed,
      ...prices.refreshed,
      ...fx.refreshed,
    ],
    errors: [
      ...cli.errors,
      ...tools.errors,
      ...openrouter.errors,
      ...browsers.errors,
      ...ruby.errors,
      ...prices.errors,
      ...fx.errors,
    ].map(({ name, error }) => ({ name, error: safeErrorMessage(error).slice(0, 2000) })),
  };
  // A newer start owns the row even when an older overlapping run finishes last.
  try {
    await db
      .update(schema.refreshRuns)
      .set({ finishedAt: new Date(), result })
      .where(
        and(eq(schema.refreshRuns.kind, VERSION_REFRESH_KIND), eq(schema.refreshRuns.runId, runId)),
      );
  } catch (err) {
    log.warn({ err, runId }, 'failed to record refresh completion');
  }
  return result;
}

/** Whether the api session that queued a login still holds its lease, the key the login container
 *  reaper reads. Only a read that says the key is gone ends the login: one that fails counts as held,
 *  and the reaper still removes whatever such a job creates. */
export async function loginLeaseHeld(
  leaseId: string,
  redis?: Pick<Redis, 'exists'>,
): Promise<boolean> {
  try {
    return (await (redis ?? getRedis()).exists(cliLoginLeaseKey(leaseId))) === 1;
  } catch {
    return true;
  }
}

export async function handleLoginCreateJob(
  db: Database,
  payload: CliLoginCreateJobPayload,
  leaseHeld: (leaseId: string) => Promise<boolean> = loginLeaseHeld,
): Promise<CliLoginCreateResult> {
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, payload.providerId),
  });
  if (!provider) return { ok: false, error: 'provider not found' };
  if (provider.userId !== payload.userId) {
    return { ok: false, error: 'provider not owned by user' };
  }
  if (!cliAdapterRegistry.has(provider.name)) {
    return { ok: false, error: `no adapter registered for ${provider.name}` };
  }

  await assertMuseCodeProviderAvailable(provider, payload.userId);

  // The API owns admission; worker-side tracking survives release of that delegated backend.
  const adapter = cliAdapterRegistry.get(provider.name);
  const executable =
    provider.wrapperPath?.trim() || provider.executablePath?.trim() || adapter.defaultExecutable;

  let commandSpec;
  try {
    commandSpec = buildSetupTokenCommand(provider, executable);
  } catch (err) {
    return { ok: false, error: safeErrorMessage(err) };
  }

  // The api session that queued this job may be gone by the time it runs or has built an image: it
  // closed, hit its startup limit, or this is a redelivery after a worker crash. Its lease is gone
  // too, and nothing is left to log in to, so no build is started for it and the auth volume and
  // Docker are left alone. A build that is already running goes on: the next Log in uses it.
  const { leaseId } = payload;
  const sessionEnded = async (): Promise<boolean> =>
    leaseId ? !(await leaseHeld(leaseId)) : false;
  const ended = (): CliLoginCreateResult => {
    log.info({ providerId: provider.id }, 'login abandoned: its api session has ended');
    return { ok: false, error: 'login attempt ended before the login container was created' };
  };
  if (await sessionEnded()) return ended();

  // The login runs in the image the provider Test uses, through the same call: one on the host is
  // used as it is whatever the row says, a missing one is built here (joining a build of its tag
  // already running in this worker), and one being built elsewhere or whose build failed ends the
  // login with a code the dialog maps to the providers list's reason. Before the auth volume is
  // touched, so a refused login leaves the volume alone.
  let imageTag: string | null;
  try {
    imageTag = await ensureProviderSandboxImage(db, provider);
  } catch (err) {
    if (err instanceof SandboxImageUnavailableError) {
      log.warn({ err, providerId: provider.id }, 'login refused: sandbox image unavailable');
      return {
        ok: false,
        error: safeErrorMessage(err),
        code:
          err.reason === 'building'
            ? CLI_LOGIN_REFUSAL_CODES.SANDBOX_IMAGE_BUILDING
            : CLI_LOGIN_REFUSAL_CODES.SANDBOX_IMAGE_FAILED,
      };
    }
    log.error({ err, providerId: provider.id }, 'login sandbox image could not be ensured');
    return { ok: false, error: safeErrorMessage(err) };
  }
  if (!imageTag) return { ok: false, error: 'no sandbox image is configured for this provider' };
  if (await sessionEnded()) return ended();

  return trackCodexAuthEffect(provider, async () => {
    // A login made for another address is removed before this one mounts the volume.
    try {
      const refusal = await prepareLoginVolumes(
        db,
        provider,
        defaultDockerRunner,
        payload.authLockPid,
      );
      if (refusal) return { ok: false, error: refusal };
    } catch (err) {
      log.error({ err, providerId: provider.id }, 'login auth volume could not be prepared');
      return { ok: false, error: safeErrorMessage(err) };
    }

    // Ensure the per-user auth volume(s) are owned by the sandbox user (uid 1000)
    // before the login container (which runs as `node`) mounts them. Docker
    // creates fresh named-volume mountpoints root-owned, which blocks native CLIs
    // such as agy from writing their credential files on first login. Mirrors the
    // chown ensureTaskAuthVolumes performs for per-task volumes; creates the empty
    // volume node-owned if it does not exist yet. Best-effort: failures are logged.
    const authHelperImage = process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE;
    const authMeta = getCliProviderMetadata(provider.name);
    for (let idx = 0; idx < authMeta.authConfigPaths.length; idx += 1) {
      const vol = authVolumeFor(provider, idx);
      try {
        const chownRes = await withCodexAuthEffect(
          db,
          provider,
          () =>
            trackCodexAuthEffect(
              provider,
              () =>
                defaultDockerRunner.run({
                  image: authHelperImage,
                  cmd: ['sh', '-c', 'chown -R 1000:1000 /v'],
                  mounts: [{ source: vol, target: '/v', readOnly: false }],
                  entrypoint: '',
                  user: 'root',
                  timeoutMs: 30_000,
                  labels: {
                    'haive.auth.scope': cliAuthScope(provider),
                    'haive.auth.effect': 'login-chown',
                  },
                }),
              (result) =>
                result.containerRemoval === 'gone' ||
                (result.containerRemoval !== 'unknown' &&
                  !result.timedOut &&
                  result.exitCode !== null),
            ),
          payload.authLockPid,
        );
        if (chownRes.exitCode !== 0) {
          log.warn(
            { vol, exitCode: chownRes.exitCode, reason: 'auth_volume_chown_failed' },
            'login auth volume chown exited non-zero',
          );
        }
      } catch (err) {
        log.warn(
          { cause: safeErrorDetails(err), vol, exitCode: null, reason: 'auth_volume_chown_failed' },
          'login auth volume chown failed',
        );
      }
    }

    try {
      const Docker = (await import('dockerode')).default;
      const docker = new Docker();
      const created = await createSandboxLoginContainer(db, {
        leaseId: payload.leaseId,
        authLockPid: payload.authLockPid,
        provider,
        commandSpec,
        imageTag,
        docker,
      });
      return {
        ok: true,
        containerRowId: created.containerRowId,
        dockerContainerId: created.dockerContainerId,
      };
    } catch (err) {
      log.error({ err, providerId: provider.id }, 'login container create failed');
      return { ok: false, error: safeErrorMessage(err) };
    }
  });
}

const CLI_SIGN_OUT_SCOPE_CHANGED_MESSAGE =
  "Sign-out stopped: this CLI's sign-in settings changed while it was interrupted. Some credentials may already be removed. Sign out again.";

interface SignOutRetirement {
  scope: string;
  generation: string;
  deadline: number;
  result?: CliSignOutJobResult;
  error?: string;
}

async function retireSignOutMarker(
  db: Database,
  payload: CliSignOutJobPayload,
  scope: string,
  generation: string,
  lock: CliAuthLock,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lock.assertHeld();
    await tx
      .update(schema.cliProviders)
      .set({ authSignOutScope: null })
      .where(
        and(
          eq(schema.cliProviders.id, payload.providerId),
          eq(schema.cliProviders.userId, payload.userId),
          eq(schema.cliProviders.authSignOutScope, scope),
          eq(schema.cliProviders.authGeneration, generation),
        ),
      );
    await lock.assertHeld();
  });
}

async function deferSignOutRetirement(job: Job, retirement: SignOutRetirement): Promise<boolean> {
  if (Date.now() >= retirement.deadline) return false;
  try {
    await deferJob(
      job,
      2_000,
      job.token!,
      () =>
        job.updateData({
          ...job.data,
          signOutRetirement: retirement,
          signOutWaitReason: 'auth_busy',
        }),
      retirement.deadline,
    );
    return true;
  } catch (err) {
    log.error({ err, jobId: job.id }, 'sign-out marker retirement deferral failed');
    return false;
  }
}

export async function handleSignOutJob(
  db: Database,
  payload: CliSignOutJobPayload,
  runner: DockerRunner = defaultDockerRunner,
  job?: Job,
): Promise<CliSignOutJobResult> {
  const saved: SignOutRetirement | undefined = job?.data?.signOutRetirement;
  if (saved) {
    // An older worker may have deferred this job with Docker output in the result.
    // Classify it before either saving it again or returning it to the web.
    const retirement = { ...saved };
    if (saved.result) {
      retirement.result = {
        ...saved.result,
        failed: saved.result.failed.map(({ name, stderr }) => ({
          name,
          stderr: stderr === 'timed out' ? 'timed out' : volumeRemovalReason({ stderr }),
        })),
      };
    }
    let lock: CliAuthLock | null = null;
    let retired = false;
    try {
      lock = await tryCliAuthLock(db, retirement.scope);
      if (lock) {
        await retireSignOutMarker(db, payload, retirement.scope, retirement.generation, lock);
        retired = true;
      }
    } catch (err) {
      log.error({ err, providerId: payload.providerId }, 'sign-out marker retirement failed');
    } finally {
      try {
        await lock?.();
      } catch (err) {
        log.warn({ err, providerId: payload.providerId }, 'sign-out lock release failed');
      }
    }
    if (!retired) {
      if (await deferSignOutRetirement(job!, retirement)) throw new DelayedError();
      log.warn(
        { providerId: payload.providerId, scope: retirement.scope },
        'sign-out marker left: retirement deadline passed or deferral failed',
      );
    }
    if (retirement.error !== undefined) throw new UnrecoverableError(retirement.error);
    return retirement.result!;
  }
  return runSignOutJob(db, payload, runner, job);
}

async function retireFailedResumedSignOut(
  db: Database,
  payload: CliSignOutJobPayload,
  job: Job,
  failure: unknown,
): Promise<void> {
  const scope = job.data.signOutScope;
  if (typeof scope !== 'string') return;
  let lock: CliAuthLock | null = null;
  let retirement: SignOutRetirement | undefined;
  let retired = false;
  try {
    const row = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, payload.providerId),
    });
    if (
      !row ||
      row.userId !== payload.userId ||
      row.authSignOutScope !== scope ||
      (payload.authGeneration !== undefined && payload.authGeneration !== row.authGeneration)
    )
      return;
    retirement = {
      scope,
      generation: row.authGeneration,
      deadline:
        (job.timestamp ?? job.data.authContentionStartedAt ?? Date.now()) +
        CLI_SIGN_OUT_AUTH_WAIT_MS,
      error: safeErrorMessage(failure),
    };
    lock = await tryCliAuthLock(db, scope);
    if (lock) {
      await retireSignOutMarker(db, payload, scope, row.authGeneration, lock);
      retired = true;
    }
  } catch (err) {
    log.error({ err, providerId: payload.providerId, scope }, 'sign-out marker retirement failed');
  } finally {
    try {
      await lock?.();
    } catch (err) {
      log.warn({ err, providerId: payload.providerId }, 'sign-out lock release failed');
    }
  }
  if (retirement && !retired) {
    log.warn(
      { err: failure, providerId: payload.providerId, jobId: job.id },
      'sign-out failed; marker retirement deferred',
    );
    if (await deferSignOutRetirement(job, retirement)) throw new DelayedError();
    log.warn(
      { providerId: payload.providerId, scope },
      'sign-out marker left: retirement deadline passed or deferral failed',
    );
  }
}

async function runSignOutJob(
  db: Database,
  payload: CliSignOutJobPayload,
  runner: DockerRunner = defaultDockerRunner,
  job?: Job,
): Promise<CliSignOutJobResult> {
  // BullMQ's timestamp survives every deferred retry, including time behind agent work.
  const enqueuedAt = job?.timestamp ?? job?.data?.authContentionStartedAt;
  const resuming = job?.data?.signOutStarted === true;
  // A stalled worker can be redelivered after the start window with cleanup half done.
  const deadline =
    resuming || enqueuedAt === undefined ? undefined : enqueuedAt + CLI_SIGN_OUT_AUTH_WAIT_MS;
  const assertInWindow = () => {
    if (deadline !== undefined && Date.now() >= deadline)
      throw new UnrecoverableError(CLI_SIGN_OUT_EXPIRED_MESSAGE);
  };
  let provider: typeof schema.cliProviders.$inferSelect | undefined;
  let lockedScope: string;
  let release: CliAuthLock | null;
  let contended = false;
  try {
    assertInWindow();
    provider = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, payload.providerId),
    });
    if (!provider || provider.userId !== payload.userId)
      return { ok: false, reason: 'provider_not_found', removed: [], failed: [] };

    lockedScope = cliAuthScope(provider);
    release = await tryCliAuthLock(db, lockedScope);
    if (!release) {
      contended = true;
      if (!job) throw new Error('CLI authentication is busy');
      const startedAt = enqueuedAt ?? Date.now();
      const waitedMs = Date.now() - startedAt;
      const attempt = (job.data?.authContentionAttempts ?? 0) + 1;
      const delayMs = Math.min(2_000 * 2 ** Math.min(attempt - 1, 3), 15_000);
      log.debug(
        { providerId: provider.id, scope: cliAuthScope(provider), attempt, waitedMs, delayMs },
        'cli sign-out deferred: a sign-in or credential update holds authentication',
      );
      await deferJob(
        job,
        delayMs,
        job.token!,
        () =>
          job.updateData({
            ...job.data,
            authContentionStartedAt: startedAt,
            authContentionAttempts: attempt,
            signOutWaitReason: 'auth_busy',
          }),
        deadline,
      );
      throw new DelayedError();
    }
  } catch (err) {
    if (
      resuming &&
      job &&
      !contended &&
      !(err instanceof DelayedError) &&
      (err instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts?.attempts ?? 1))
    ) {
      await retireFailedResumedSignOut(db, payload, job, err);
    }
    throw err;
  }
  const markerScope = resuming ? job?.data?.signOutScope : lockedScope;
  let markerGeneration = provider.authGeneration;
  let ownsMarker =
    resuming &&
    typeof markerScope === 'string' &&
    provider.authSignOutScope === markerScope &&
    (payload.authGeneration === undefined || payload.authGeneration === markerGeneration);
  let markerRetired = false;
  let retireMarker = false;
  let outcome: Pick<SignOutRetirement, 'result' | 'error'> = {};
  let failure: unknown;
  try {
    // The read before the lock is only for its namespace. A login may have completed
    // while it was being acquired, so judge the generation only from this fresh row.
    provider = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, payload.providerId),
    });
    if (!provider || provider.userId !== payload.userId)
      return { ok: false, reason: 'provider_not_found', removed: [], failed: [] };
    // A settings change between the read above and the lock moved the row to another scope:
    // retry under that scope's lock rather than remove its volumes under this one.
    if (cliAuthScope(provider) !== lockedScope) {
      if (!job) throw new Error('CLI authentication settings changed');
      log.debug({ providerId: provider.id }, 'cli sign-out retried: auth settings changed');
      const attempts = job.data?.authScopeChangeAttempts ?? 0;
      if (attempts >= 5) {
        throw new UnrecoverableError(
          resuming
            ? CLI_SIGN_OUT_SCOPE_CHANGED_MESSAGE
            : 'CLI authentication settings kept changing. Nothing was removed. Try signing out again.',
        );
      }
      await deferJob(
        job,
        1_000,
        job.token!,
        () =>
          job.updateData({
            ...job.data,
            authScopeChangeAttempts: attempts + 1,
            signOutWaitReason: 'settings_changed',
          }),
        deadline,
      );
      throw new DelayedError();
    }
    if (
      payload.authGeneration !== undefined &&
      payload.authGeneration !== provider.authGeneration
    ) {
      log.info({ providerId: provider.id }, 'cli sign-out superseded by a newer login');
      return { ok: true, superseded: true, removed: [], failed: [] };
    }
    assertInWindow();
    if (
      resuming &&
      job?.data?.signOutScope !== undefined &&
      job.data.signOutScope !== lockedScope
    ) {
      // The settings changed while the sign-out was interrupted: the volumes it would remove now
      // may be another profile's, and the ones it started on are no longer derivable. Stop.
      throw new UnrecoverableError(CLI_SIGN_OUT_SCOPE_CHANGED_MESSAGE);
    }
    if (job && !resuming) {
      // Persist BEFORE any container, volume or secret removal; a restart must resume it, on
      // the scope it started on.
      await retryJobWrite(job, () =>
        job.updateData({ ...job.data, signOutStarted: true, signOutScope: lockedScope }),
      );
      assertInWindow();
    }
    if (provider.name === 'codex' && provider.authMode === 'subscription') {
      await db.transaction(async (tx) => {
        await release.assertHeld();
        await tx
          .update(schema.cliProviders)
          .set({ authSignOutScope: lockedScope })
          .where(eq(schema.cliProviders.id, provider!.id));
        await release.assertHeld();
      });
    }
    ownsMarker = provider.name === 'codex' && provider.authMode === 'subscription';
    if (ownsMarker) markerGeneration = provider.authGeneration;
    const meta = getCliProviderMetadata(provider.name);
    const removed: string[] = [];
    const failed: { name: string; stderr: string }[] = [];
    for (let idx = 0; idx < meta.authConfigPaths.length; idx += 1) {
      const primary = authVolumeFor(provider, idx);
      const prefix = `${primary}_retired_`;
      if (provider.name === 'grok' && !runner.volumeList)
        throw new Error('Grok sign-out requires auth volume listing');
      const retired = provider.name === 'grok' ? await runner.volumeList!(prefix) : [];
      for (const name of [primary, ...retired.filter((name) => name.startsWith(prefix))]) {
        // Only a successful lookup proves that a previous delivery removed the volume.
        let exists: boolean;
        try {
          exists = await runner.volumeExists(name, { throwOnFailure: true });
        } catch (err) {
          const lookup = err instanceof VolumeLookupError ? err : undefined;
          const reason = lookup?.timedOut ? 'timed out' : 'failed';
          log.warn(
            { volume: name, exitCode: lookup?.exitCode ?? null, reason, ...safeErrorDetails(err) },
            'cli sign-out volume lookup failed',
          );
          failed.push({ name, stderr: reason });
          continue;
        }
        if (!exists) {
          if (resuming) removed.push(name);
          continue;
        }
        // Exactly the hazard `cleanupTaskAuthVolumes` guards, on the volume class that
        // outlives every task: a worker killed between `docker create` and `docker start`
        // leaves a Created auth helper mounting this volume, and `docker volume rm --force`
        // then fails forever. A task volume gets swept because it is removed at task end;
        // a per-user one is only ever removed HERE, so without this the strays accumulate
        // and sign-out is the one operation that can never succeed. MEASURED on the dev
        // install: two helpers stranded on `haive_cli_auth_<user>_codex_0`. Stopped users
        // only — a running login or probe container is deliberately spared.
        await release.assertHeld();
        const containerCleanup = await runner.removeStoppedContainersUsingVolume?.(name);
        if (containerCleanup && !containerCleanup.ok) {
          log.warn(
            {
              volume: name,
              exitCode: containerCleanup.exitCode ?? null,
              reason: 'auth_helper_cleanup_failed',
            },
            'stopped auth helper container cleanup failed',
          );
        } else if (containerCleanup && containerCleanup.removed.length > 0) {
          log.info(
            { volume: name, containers: containerCleanup.removed.length },
            'removed stopped auth helper containers',
          );
        }
        await release.assertHeld();
        let result = await runner.volumeRemove(name);
        // A closed login socket can release its scope while its 30 s chown helper still
        // mounts this volume. Retry refusals with 31 s total backoff, without parsing
        // Docker's stderr or stopping live containers. Only the final refusal needs a warning.
        for (const delayMs of [1_000, 2_000, 4_000, 8_000, 16_000]) {
          if (result.ok) break;
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          await release.assertHeld();
          result = await runner.volumeRemove(name);
        }
        // The web displays the historical stderr field verbatim, so only store a fixed reason.
        if (result.ok) removed.push(name);
        else {
          const reason = volumeRemovalReason(result);
          log.warn(
            { volume: name, exitCode: result.exitCode ?? null, reason },
            'cli sign-out volume removal failed',
          );
          failed.push({ name, stderr: reason });
        }
      }
    }

    // Claude's subscription login lives in the env-injected CLAUDE_CODE_OAUTH_TOKEN secret
    // (the login flow even strips it out of envVars), NOT in a volume file — so removing
    // volumes alone leaves the provider authenticated and the next login skips browser auth.
    // Delete the login token and the usage grant and snapshot of every row sharing the login
    // to log out for real. A user-entered BYOK key (apiKeyEnvName, e.g. ANTHROPIC_AUTH_TOKEN)
    // is not a login artifact -> kept. A volume that could not be removed leaves the login and
    // its status as they were, so a retry finishes the whole sign-out.
    await release.assertHeld();
    const target = provider;
    let tokensDeleted = false;
    if (failed.length === 0) {
      await db.transaction(async (tx) => {
        const ids = (await lockLoginSet(tx, target)).map((m) => m.id);
        if (target.name === 'claude-code') {
          const logins = await tx
            .delete(schema.cliProviderSecrets)
            .where(
              and(
                inArray(schema.cliProviderSecrets.providerId, ids),
                eq(schema.cliProviderSecrets.secretName, 'CLAUDE_CODE_OAUTH_TOKEN'),
              ),
            )
            .returning({ id: schema.cliProviderSecrets.id });
          const grants = await tx
            .delete(schema.cliProviderSecrets)
            .where(
              and(
                inArray(schema.cliProviderSecrets.providerId, ids),
                eq(schema.cliProviderSecrets.secretName, CLAUDE_USAGE_OAUTH_SECRET),
              ),
            )
            .returning({ id: schema.cliProviderSecrets.id });
          tokensDeleted = logins.length + grants.length > 0;
          await tx
            .delete(schema.usageWindowSnapshots)
            .where(inArray(schema.usageWindowSnapshots.providerId, ids));
        }
        await release.assertHeld();
        await tx
          .update(schema.cliProviders)
          .set({
            authStatus: 'unknown',
            authSignOutScope: null,
            authMessage: null,
            // Always advance the check stamp, even when two writes share a clock tick.
            authLastCheckedAt: sql`greatest(clock_timestamp()::timestamp, ${schema.cliProviders.authLastCheckedAt} + interval '1 microsecond')`,
            updatedAt: new Date(),
          })
          .where(inArray(schema.cliProviders.id, ids));
        await release.assertHeld();
      });
      markerRetired = true;
    }

    retireMarker = true;
    log.info(
      { providerId: provider.id, removedCount: removed.length, failedCount: failed.length },
      'cli sign-out completed',
    );
    outcome.result = {
      ok: failed.length === 0,
      removed,
      failed,
      ...(tokensDeleted ? { tokensDeleted } : {}),
    };
    return outcome.result;
  } catch (err) {
    retireMarker =
      err instanceof UnrecoverableError ||
      !!(
        job &&
        !(err instanceof DelayedError) &&
        job.attemptsMade + 1 >= (job.opts?.attempts ?? 1)
      );
    outcome.error = safeErrorMessage(err);
    failure = err;
    throw err;
  } finally {
    let released = false;
    let deferRetirement = false;
    try {
      if (ownsMarker && retireMarker && !markerRetired) {
        // A resumed delivery owns the persisted row/scope/generation too, even when
        // it fails before rewriting the marker. Never retire under a different scope.
        let cleanupLock: CliAuthLock | undefined =
          markerScope === lockedScope ? release : undefined;
        let triedCleanupLock = false;
        try {
          for (let attempt = 0; attempt < 2 && !markerRetired; attempt += 1) {
            if (!cleanupLock) {
              if (!released) {
                released = true;
                await release();
              }
              if (triedCleanupLock) break;
              triedCleanupLock = true;
              cleanupLock = (await tryCliAuthLock(db, markerScope!)) ?? undefined;
              if (!cleanupLock) {
                deferRetirement = true;
                break;
              }
            }
            const heldLock = cleanupLock;
            try {
              await retireSignOutMarker(db, payload, markerScope!, markerGeneration, heldLock);
              markerRetired = true;
            } catch (err) {
              if (!(err instanceof CliAuthLockLostError)) throw err;
              // A loss at either transaction assertion rolls back retirement. Retry
              // under a new scope lock before letting this final delivery end.
              if (heldLock === release) released = true;
              await heldLock();
              cleanupLock = undefined;
              deferRetirement = true;
            }
          }
        } finally {
          if (cleanupLock && cleanupLock !== release) await cleanupLock();
        }
      }
    } catch (err) {
      // Cleanup must never turn a committed success into failure or replace its diagnosis.
      log.error(
        { err, providerId: payload.providerId, scope: markerScope },
        'sign-out marker retirement failed',
      );
    } finally {
      if (!released) {
        try {
          await release();
        } catch (err) {
          log.warn({ err, providerId: payload.providerId }, 'sign-out lock release failed');
        }
      }
    }
    if (deferRetirement && !markerRetired && job) {
      // The DelayedError replaces the job's error, so log it before deferring.
      if (failure !== undefined) {
        log.warn(
          { err: failure, providerId: payload.providerId, jobId: job.id },
          'sign-out failed; marker retirement deferred',
        );
      }
      if (
        await deferSignOutRetirement(job, {
          scope: markerScope!,
          generation: markerGeneration,
          deadline: (enqueuedAt ?? Date.now()) + CLI_SIGN_OUT_AUTH_WAIT_MS,
          ...outcome,
        })
      )
        throw new DelayedError();
      log.warn(
        { providerId: payload.providerId, scope: markerScope },
        'sign-out marker left: retirement deadline passed or deferral failed',
      );
    }
  }
}

const VERSION_REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

export async function scheduleCliVersionRefresh(): Promise<void> {
  const queue = getCliExecQueue();
  // Idempotent: keyed on VERSION_REFRESH_JOB_ID, so a restart updates the one scheduler.
  await queue.upsertJobScheduler(
    VERSION_REFRESH_JOB_ID,
    { every: VERSION_REFRESH_INTERVAL_MS },
    {
      name: CLI_EXEC_JOB_NAMES.REFRESH_VERSIONS,
      data: { trigger: 'scheduled' } satisfies RefreshCliVersionsJobPayload,
      opts: CLI_POLLABLE_JOB_OPTS,
    },
  );
  await pruneJobSchedulers(queue, [VERSION_REFRESH_JOB_ID]);
  // Boot kick, so a fresh install populates the caches without waiting up to 12h for the
  // scheduler. Skipped when a refresh is already in flight.
  //
  // MEASURED 2026-08-24: under `tsx watch` a boot happens on every source edit, and this kick
  // had no dedup, so each one enqueued another refresh. The Worker's
  // `lockDuration` is 30 min — right for an INVOKE agent, and applied to every job name in the
  // queue — so each refresh SIGKILLed by the next reload stayed uncollectable in `active` for
  // half an hour. Four boots inside one lock window left four refreshes holding every slot on
  // an otherwise idle machine, and the sign-in dialog reported them as "4 jobs are using them
  // all", pointing at the user's own paused tasks.
  if (await versionRefreshInFlight(queue)) {
    log.info('version refresh already in flight; skipping boot kick');
    return;
  }
  await queue.add(
    CLI_EXEC_JOB_NAMES.REFRESH_VERSIONS,
    { trigger: 'boot' } satisfies RefreshCliVersionsJobPayload,
    CLI_POLLABLE_JOB_OPTS,
  );
}

/** Whether a version refresh is already queued or running.
 *
 *  Scans `prioritized` alongside `wait`: this queue prices INVOKE jobs, and BullMQ files a job
 *  carrying a priority under `prioritized` rather than `wait`, so a name filter over `wait`
 *  alone can read 0 while jobs exist. A refresh itself is unprioritized, but the check states
 *  the queue's own invariant rather than this one caller's expectation.
 *
 *  `delayed` is deliberately NOT scanned. `upsertJobScheduler` above parks the next 12-hourly
 *  tick there the moment it runs, so counting it would make this always true and the boot kick
 *  dead on every install — MEASURED: the first build of this check skipped the kick on a queue
 *  that was otherwise empty, and the caches kept a `fetched_at` from before the restart. Nothing
 *  defers a refresh (the gates are INVOKE-only), so a delayed refresh is always future work
 *  rather than something already trying to run.
 *
 *  Deliberately not a fixed `jobId`: a retained failed refresh would keep that
 *  id in the failed set, and every later `add` for it would silently return the old job instead
 *  of running — trading a slot leak for a refresh that never runs again. Fails OPEN, since a
 *  duplicate refresh is cheap and no refresh at all is not. */
async function versionRefreshInFlight(queue: Queue<CliExecQueuePayload>): Promise<boolean> {
  try {
    const jobs = await queue.getJobs(['active', 'wait', 'prioritized']);
    return jobs.some((job) => job?.name === CLI_EXEC_JOB_NAMES.REFRESH_VERSIONS);
  } catch (err) {
    log.warn({ err }, 'version-refresh in-flight check failed; enqueueing anyway');
    return false;
  }
}

/** How often auto-sized concurrency re-reads the runtime pool. Runners come and go outside any
 *  config change (a boot, a teardown, the reaper), and none of those publish on the concurrency
 *  channel — without this poll the agent pool would only retune when an admin touched a setting. */
const AGENT_CONCURRENCY_POLL_MS = 30_000;

export { agentPoolCap, currentAgentCap } from './agent-pool-cap.js';

/** Pull/build a provider's in-stack Ollama model after a create/edit so it is
 *  ready without a worker restart. Delegates to provisionOllamaProvider, which
 *  updates model_provision_status. No-op for non-ollama providers. */
async function handleProvisionOllamaModelJob(
  db: Database,
  payload: OllamaProvisionJobPayload,
): Promise<OllamaProvisionResult> {
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, payload.providerId),
    columns: { id: true, userId: true, name: true, model: true, modelfile: true, envVars: true },
  });
  if (!provider) {
    return { ok: false, providerId: payload.providerId, error: 'provider not found' };
  }
  if (provider.name !== 'ollama') {
    return { ok: true, providerId: payload.providerId };
  }
  return provisionOllamaProvider(db, provider);
}

/** How long to defer a job that hit its task's agent cap before BullMQ retries it. */
const TASK_AGENT_CAP_DEFER_MS = 4000;

/** How long to defer a job whose task is PAUSED. Far longer than the agent-cap defer: that one
 *  waits on a sibling agent finishing seconds from now, this one waits on a human clicking
 *  Resume, so re-checking every 4s would be pure churn for the whole hold. */
const PAUSE_DEFER_MS = 30_000;
/** How long a refused INVOKE keeps retrying before it defers, and how often. A slot held by a job
 *  a later gate turns away frees within milliseconds, and should go to a peer that is still here. */
const LANE_RETRY_WINDOW_MS = 1_000;
const LANE_RETRY_POLL_MS = 50;

/** Pause gate, enforced at job pickup. A paused task's queued invocations must not start —
 *  that is what "we will not round robin into it with the next CLI call" means: the slot they
 *  would have taken goes to an unpaused task instead, which is the entire point of pausing.
 *
 *  Deferring (rather than failing) is what makes it reversible: the job goes back to delayed
 *  and BullMQ redelivers it, so a Resume needs no re-drive of any kind. Invocations already
 *  RUNNING are untouched — handleCliExecJob has already stamped started_at by then and this
 *  never sees them again.
 *
 *  This is also the backstop that makes the advance gate's "let continuations through" rule
 *  safe: a step left `running` by a dead worker is re-driven by the boot reconciler, passes
 *  that gate as a continuation, and can dispatch a fresh invocation — which lands here and is
 *  held before it ever spawns a sandbox.
 *
 *  Unlike enforceTaskAgentCap this does NOT exempt `step_summary`. That exemption is right for
 *  the cap — it defers for seconds, so skipping it just avoids delaying a summary — but wrong
 *  here: a hold lasts until a human ends it, a summary is still a real CLI call against the
 *  subscription this feature exists to protect, and "paused" that keeps spending is not paused.
 *  Deferring one costs nothing, because the job redelivers on resume and nothing awaits it (the
 *  enqueue is best-effort with a null taskStepId, and handleCliExecJob's step_summary branch
 *  never resumes a step). Observed as a defect first: two summaries ran under a global pause.
 *
 *  Fail-open on every error, a defer the store refuses included once `deferJob` has retried it
 *  for its window. The `!token` skip has to stay — moveToDelayed cannot be called without a
 *  worker token, so there is no way to hold the job at all. */
/** Extra worker slots reserved for the jobs that are not sandboxed agents — version refreshes,
 *  auth probes, sign-ins, sign-outs, image builds, ollama pulls. The pool they used to share is
 *  sized in agent RAM (2048 MB apiece), and none of these is an agent, so a full pool must not
 *  be what stops a user signing a CLI in.
 *
 *  "Light" is about WHO SIZED THE POOL, not about cost: a sandbox image build is genuinely
 *  heavy. It is in the lane anyway because it could already run concurrently with agents before
 *  this existed, and the alternative — ranking two job kinds against one cap — buys less than it
 *  complicates. Worst case is agentCap agents plus three builds, which needs three providers set
 *  up at the same moment; if that is ever observed, give BUILD_SANDBOX_IMAGE its own cap rather
 *  than shrinking the lane and putting sign-ins back behind agents.
 *
 *  MEASURED 2026-08-24: four `cli-refresh-versions` jobs sat in BullMQ `active` holding every
 *  slot on an otherwise idle machine — zero live invocations existed — while the sign-in dialog
 *  told the user "4 jobs are using them all" and pointed them at their own paused tasks. See
 *  `scheduleCliVersionRefresh` for how they accumulated. This lane is the containment: an
 *  orphaned light job can no longer take a slot an agent is sized for, and one light slot
 *  survives for the next sign-in.
 *
 *  Small on purpose. This is a lane so light work is never blocked BY agents, not a pool.
 *
 *  Everything that is not INVOKE rides it — probe, refresh, login, sign-out, image build, ollama
 *  provision — because INVOKE is the only job name that spawns a sandboxed agent. */
const LIGHT_JOB_LANE = 3;

/** Hold INVOKE to the agent cap now that the worker runs wider than it.
 *
 *  The Worker's concurrency is agentCap + LIGHT_JOB_LANE so a light job always has somewhere to
 *  run; without this gate that widening would also let agentCap+LIGHT_JOB_LANE agents run.
 *  Admission reserves `invoke:<jobId>:<token>` in the pool hash the step-command leases share,
 *  one script for both, so the cap is exact; the caller releases the returned slot when the job
 *  leaves the processor. A refused job retries for LANE_RETRY_WINDOW_MS before it defers, since
 *  the processor reserves ahead of the gates that may turn a holder away. A Redis failure lets
 *  the job through with no slot, and so does a defer the store keeps refusing past `deferJob`'s
 *  window. */
export async function enforceAgentLaneCap(
  _db: Database,
  job: Job<CliExecQueuePayload>,
  token: string | undefined,
  agentCap: number,
): Promise<AgentSlot | undefined> {
  if (!token) return undefined;
  const field = `invoke:${job.id ?? ''}:${token}`;
  const retryUntil = Date.now() + LANE_RETRY_WINDOW_MS;
  for (;;) {
    let slot: AgentSlot | null;
    try {
      slot = await reserveAgentSlot(field, agentCap);
    } catch (err) {
      log.warn({ err }, 'agent-lane reserve failed; allowing job');
      return undefined;
    }
    if (slot) return slot;
    if (Date.now() >= retryUntil) break;
    await new Promise((resolve) => setTimeout(resolve, LANE_RETRY_POLL_MS));
  }
  try {
    await deferJob(job, PAUSE_DEFER_MS, token);
  } catch (err) {
    log.warn({ err }, 'agent-lane defer failed; allowing job');
    return undefined;
  }
  log.info({ jobId: job.id, agentCap }, 'agent pool full; deferring invocation');
  throw new DelayedError();
}

/** Numeric where both ids are BullMQ's own counter, lexical otherwise: a custom `jobId` is a
 *  slug, and `'10' < '9'` would order the counter wrong. */
export function compareJobIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

async function enforcePauseGate(
  db: Database,
  payload: CliExecJobPayload,
  job: Job<CliExecQueuePayload>,
  token: string | undefined,
): Promise<void> {
  if (!token) return;
  const pause = await resolvePause(db, payload.taskId, payload.invocationId, job);
  if (!pause) return;
  // Budget deferral is strict: never use manual pause's failure-open fallback.
  if (pause === 'budget' || pause === 'budget_unreadable')
    await deferBudgetInvocation(payload.taskId, payload.invocationId, { job, token });
  try {
    await deferJob(job, PAUSE_DEFER_MS, token);
  } catch (err) {
    log.warn({ err, taskId: payload.taskId }, 'pause defer failed; allowing job');
    return;
  }
  if (pause === 'unreadable') {
    log.warn(
      { taskId: payload.taskId, invocationId: payload.invocationId },
      'pause state unreadable; deferring invocation',
    );
  } else {
    log.info(
      { taskId: payload.taskId, invocationId: payload.invocationId },
      'task is paused; deferring invocation',
    );
  }
  throw new DelayedError();
}

/** Per-task agent cap, enforced at job pickup. Counts the task's currently-running CLI
 *  invocations (started, not ended/superseded, with a handler of this worker on them); if at/over
 *  the admin MAX_PARALLEL_AGENTS_PER_TASK cap, move this job back to delayed so its slot frees
 *  for other tasks/users, then throw DelayedError so BullMQ treats it as deferred (not failed) and
 *  redelivers it later. The cap read fails closed on an unavailable config store or a Redis error
 *  reply (the job is deferred, since the cap cannot be checked); every other error, a missing worker token, or the
 *  step_summary helper lets the job run rather than block, and so does a defer the store keeps
 *  refusing past `deferJob`'s window.
 *  ended_at is set on every terminal outcome, so a finished agent stops counting. A started row no
 *  handler holds runs no agent (one left by a throw before the run's try, or by a dead worker), and
 *  counting it would defer its own redelivery for good. In-process, like the queue's single
 *  worker. */
async function enforceTaskAgentCap(
  db: Database,
  payload: CliExecJobPayload,
  job: Job<CliExecQueuePayload>,
  token: string | undefined,
): Promise<void> {
  if (payload.purpose === 'step_summary' || !token) return;
  let cap: number;
  try {
    cap = Math.max(
      1,
      Math.floor(await configService.getNumber(CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK, 5)),
    );
  } catch (err) {
    // A store outage or a refused read (a Redis error reply) holds the job; any other error
    // means an uninitialised config service, which does not block it.
    if (!(err instanceof ConfigUnavailableError || err instanceof ReplyError)) return;
    try {
      await deferJob(job, TASK_AGENT_CAP_DEFER_MS, token);
    } catch (deferErr) {
      log.warn(
        { err: deferErr, taskId: payload.taskId },
        'per-task cap defer failed; allowing job',
      );
      return;
    }
    log.warn(
      { err, taskId: payload.taskId, invocationId: payload.invocationId },
      'per-task agent cap unreadable; deferring invocation',
    );
    throw new DelayedError();
  }
  let running: number;
  try {
    const rows = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.cliInvocations)
      .where(
        and(
          eq(schema.cliInvocations.taskId, payload.taskId),
          isNotNull(schema.cliInvocations.startedAt),
          isNull(schema.cliInvocations.endedAt),
          isNull(schema.cliInvocations.supersededAt),
          inArray(schema.cliInvocations.id, heldInvocationIds()),
        ),
      );
    running = rows[0]?.n ?? 0;
  } catch (err) {
    log.warn({ err, taskId: payload.taskId }, 'per-task cap count failed; allowing job');
    return;
  }
  if (running < cap) return;
  try {
    await deferJob(job, TASK_AGENT_CAP_DEFER_MS, token);
  } catch (err) {
    log.warn({ err, taskId: payload.taskId }, 'per-task cap defer failed; allowing job');
    return;
  }
  log.debug(
    { taskId: payload.taskId, invocationId: payload.invocationId, running, cap },
    'per-task agent cap reached; deferring invocation',
  );
  throw new DelayedError();
}

export async function startCliExecWorker(
  deps: CliExecDeps = defaultDeps,
): Promise<
  Worker<
    CliExecQueuePayload,
    | CliProbeResult
    | SandboxImageBuildResult
    | RefreshCliVersionsJobResult
    | CliLoginCreateResult
    | OllamaProvisionResult
    | void
  >
> {
  // Max parallel agent/CLI invocations. A positive MAX_PARALLEL_AGENTS pins it; at 0 it is
  // sized from the host budget the runtime pool is NOT holding. Falls back to the fixed
  // default when config isn't initialized (e.g. focused smoke tests).
  let agentCap = STATIC_PARALLEL_AGENTS;
  let concurrency = STATIC_PARALLEL_AGENTS + LIGHT_JOB_LANE;
  try {
    agentCap = await currentAgentCap();
    publishAgentCap(agentCap);
    concurrency = agentCap + LIGHT_JOB_LANE;
  } catch {
    /* config not initialized — keep the default */
  }
  const worker = new Worker<
    CliExecQueuePayload,
    | CliProbeResult
    | SandboxImageBuildResult
    | RefreshCliVersionsJobResult
    | CliLoginCreateResult
    | CliSignOutJobResult
    | OllamaProvisionResult
    | void
  >(
    QUEUE_NAMES.CLI_EXEC,
    safeProcessor(async (job: Job<CliExecQueuePayload>, token?: string) => {
      const db = getDb();
      if (job.name === CLI_EXEC_JOB_NAMES.INVOKE) {
        const payload = job.data as CliExecJobPayload;
        // Agent-pool cap: the worker runs LIGHT_JOB_LANE wider than the pool so a sign-in is
        // never stuck behind agents, and this is what still holds AGENTS to the pool size.
        // First, with no await before it: BullMQ activates in priority order, so the slots are
        // reserved in that order too. Held until the job leaves the processor, whatever happens.
        const slot = await enforceAgentLaneCap(db, job, token, agentCap);
        try {
          // Paused task (or global switch): throws DelayedError on defer, freeing the slot it
          // held for those few milliseconds; no-op when the task is live.
          await enforcePauseGate(db, payload, job, token);
          // Per-task cap: if this task already runs its max parallel agents, defer
          // the job (freeing the slot for others) and let BullMQ redeliver it.
          // Throws DelayedError on defer; no-op when under the cap.
          await enforceTaskAgentCap(db, payload, job, token);
          // Runtime-holder reserve: a task holding no live runtime runner yields the slot to one
          // that does, so a primed DDEV environment is not left idle holding gigabytes it can only
          // release by finishing. Last of the three because it is the only one that reads docker.
          // Throws DelayedError on defer; no-op when this task holds a runner or none does.
          await enforceRuntimeHolderReserve(db, payload, job, token);
          // Gates can replace job.data when clearing admission markers.
          await handleCliExecJob(db, job.data as CliExecJobPayload, deps, { job, token });
        } finally {
          await slot?.release();
        }
        return;
      }
      if (job.name === CLI_EXEC_JOB_NAMES.PROBE) {
        return handleProbeJob(db, job.data as CliProbeJobPayload).catch((err) => {
          throw safeErrorForTransport(err, job);
        });
      }
      if (job.name === CLI_EXEC_JOB_NAMES.BUILD_SANDBOX_IMAGE) {
        return handleBuildSandboxImageJob(db, job.data as SandboxImageBuildJobPayload);
      }
      if (job.name === CLI_EXEC_JOB_NAMES.REMOVE_SANDBOX_IMAGE) {
        return handleRemoveSandboxImageJob(db, job.data as SandboxImageRemoveJobPayload);
      }
      if (job.name === CLI_EXEC_JOB_NAMES.REFRESH_VERSIONS) {
        return handleRefreshCliVersionsJob(db, (job.data as RefreshCliVersionsJobPayload).trigger);
      }
      if (job.name === CLI_EXEC_JOB_NAMES.LOGIN_CREATE) {
        return handleLoginCreateJob(db, job.data as CliLoginCreateJobPayload).catch((err) => {
          throw safeErrorForTransport(err, job);
        });
      }
      if (job.name === CLI_EXEC_JOB_NAMES.SIGN_OUT) {
        return handleSignOutJob(db, job.data as CliSignOutJobPayload, defaultDockerRunner, job);
      }
      if (job.name === CLI_EXEC_JOB_NAMES.PROVISION_OLLAMA_MODEL) {
        return handleProvisionOllamaModelJob(db, job.data as OllamaProvisionJobPayload);
      }
      throw new Error(`unknown cli-exec job ${job.name}`);
    }),
    {
      connection: getBullRedis(),
      concurrency,
      // CLI execs run for minutes; default 30s lock would expire and cause
      // BullMQ to redeliver the job to a new worker pid (after a tsx watch
      // restart, SIGKILL, etc.), spawning a duplicate sandbox container for
      // the same job. 30 min covers thinking time + restart gaps.
      lockDuration: 30 * 60 * 1000,
      // Default maxStalledCount=1 marks a job UnrecoverableError after a
      // single stall event — too aggressive when worker restarts during
      // tsx-watch dev. Allow many redeliveries; the boot reaper kills any
      // orphan container so each redelivery starts fresh.
      maxStalledCount: 10,
    },
  );

  worker.on('completed', (job) => {
    log.info({ jobId: job.id, name: job.name }, 'cli-exec job completed');
  });
  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, name: job?.name, err }, 'cli-exec job failed');
  });

  // Live-retune concurrency (BullMQ v5 honors the runtime setter; lowering lets in-flight jobs
  // drain). The boot read above is the always-correct fallback on restart.
  const applyConcurrency = async (): Promise<void> => {
    let next: number;
    try {
      // The retune tracks the AGENT pool; the worker always runs LIGHT_JOB_LANE wider so a
      // sign-in or version refresh is never queued behind agents.
      agentCap = await currentAgentCap();
      publishAgentCap(agentCap);
      next = agentCap + LIGHT_JOB_LANE;
    } catch (err) {
      log.warn({ err }, 'cli-exec concurrency resolve failed; keeping the current value');
      return;
    }
    if (next === (worker as { concurrency: number }).concurrency) return;
    try {
      (worker as { concurrency: number }).concurrency = next;
      log.info({ concurrency: next }, 'cli-exec concurrency retuned');
    } catch (err) {
      log.warn({ err, next }, 'cli-exec concurrency retune failed (restart to apply)');
    }
  };

  // Poll: when auto-sized, the number moves with runtime occupancy, and a runner booting or
  // being reaped publishes nothing. Cheap (one docker ps + cached config) and a no-op while
  // MAX_PARALLEL_AGENTS is pinned.
  const poll = setInterval(() => void applyConcurrency(), AGENT_CONCURRENCY_POLL_MS);
  if (poll.unref) poll.unref();
  worker.on('closing', () => clearInterval(poll));

  // Push: an admin changing MAX_PARALLEL_AGENTS (either channel also carries weight/budget
  // changes) retunes immediately instead of waiting out the poll. The published value is
  // ignored — resolveAgentConcurrency re-reads it, because 0 means "size it yourself".
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    const sub = createRedisConnection(redisUrl);
    sub.on('message', () => {
      configService.clearCache();
      void applyConcurrency();
    });
    Promise.all([
      sub.subscribe(CONFIG_CONCURRENCY_CHANNEL),
      sub.subscribe(CONFIG_RUNTIME_LIMITS_CHANNEL),
    ]).catch((err) => {
      log.warn({ err }, 'cli-exec concurrency subscribe failed');
    });
    worker.on('closing', () => {
      void sub.quit().catch(() => {});
    });
  }

  log.info({ concurrency }, 'cli-exec worker started');
  return worker;
}
