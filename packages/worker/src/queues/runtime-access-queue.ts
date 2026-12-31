import { Queue, Worker, type Job } from 'bullmq';
import { and, eq, gte, inArray, or } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  QUEUE_NAMES,
  RUNTIME_ACCESS_JOB_NAMES,
  TERMINAL_TASK_STATUSES,
  appRunnerName,
  ddevRunnerName,
  logger,
  type RuntimeAccessPayload,
} from '@haive/shared';
import { withToolOutput } from '../tool-output-error.js';
import { getDb } from '../db.js';
import { getBullRedis, getRedis } from '../redis.js';
import { pendingDatabaseRestore } from '../repo/database-restore.js';
import { DATABASE_SAVE_STEP_ID } from '../repo/database-snapshots.js';
import { withInteractiveCheckout } from '../repo/interactive-checkout.js';
import {
  bootFailureDetails,
  isBootCommandError,
  serializeBootError,
} from '../sandbox/boot-failure.js';
import { rethrowRelaunchFailure } from '../sandbox/app-relaunch-error.js';
import { resolveTaskDirectAccess } from '../sandbox/_browser-access.js';
import {
  appRunnerHandleForTask,
  ensureAppRunnerStarted,
  publishedContainerPorts,
  readRunnerSpec,
  retireAppRunner,
} from '../sandbox/app-runner.js';
import {
  ddevHoldsUnrestoredWork,
  explicitlyOmitsDatabase,
  readDdevPublishedPorts,
  retireDdevRunner,
  runnerHandleForTask,
} from '../sandbox/ddev-runner.js';
import {
  beginRunnerReplacement,
  runnerSessionOpen,
  withRunnerReplacement,
  withRunnersFenced,
  type RemovalGuard,
} from '../sandbox/runner-activity.js';
import { discoverTaskRunner, findTaskRunner, taskRunnerId } from '../sandbox/runner-probe.js';
import { runnerSettled, type RunnerContainer } from '../sandbox/runtime-runner-reaper.js';
import {
  ensureDdevWithProgress,
  relaunchAppIfDown,
} from '../step-engine/steps/workflow/_app-runtime.js';
import { loadAppBootOutput } from '../step-engine/steps/workflow/_task-meta.js';
import { safeProcessor } from './safe-processor.js';

// A runner's published ports are fixed when it is created, so switching browser access off changes
// nothing for a running one until something replaces or removes it. This takes each runner still
// publishing once nothing uses it, replacing it for a task between two steps (and a DDEV one that a
// database save still needs) and removing it otherwise: the api asks for a check after a save that
// switches access off, and the runtime reaper asks again every pass, so a busy runner, or a
// replacement that failed, is taken later.

const log = logger.child(
  { module: 'runtime-access' },
  { serializers: { err: serializeBootError } },
);

/** Replacements owed, by task id: recorded before a runner is removed, dropped once it runs again or
 *  the task no longer wants it. Not the job's data, which goes with a failed job. */
const OWED_KEY = 'haive:runtime-access:owed';

/** What boots a runner again once it is removed. */
export interface RunnerReplacement {
  app?: { repoSubpath: string; imageTag: string; port?: number };
  ddev?: { repoSubpath: string };
}

async function owedReplacement(taskId: string): Promise<RunnerReplacement | undefined> {
  const recorded = await getRedis().hget(OWED_KEY, taskId);
  return recorded ? (JSON.parse(recorded) as RunnerReplacement) : undefined;
}

/** How long a task is left alone after a replacement failed, or kept a runner something had started
 *  using: a DDEV one dumps the database first. */
const RETRY_AFTER_MS = 10 * 60_000;
const retryAt = new Map<string, number>();

let queue: Queue<RuntimeAccessPayload> | null = null;

async function enqueueReconcile(taskId: string): Promise<void> {
  queue ??= new Queue<RuntimeAccessPayload>(QUEUE_NAMES.RUNTIME_ACCESS, {
    connection: getBullRedis(),
  });
  await queue.add(
    RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK,
    { taskId },
    { jobId: `access-${taskId}`, removeOnComplete: true, removeOnFail: true },
  );
}

interface TaskRunners {
  app: boolean;
  ddev: boolean;
}

/** Which of the task's running runners publish a port for the user's own browser. A DDEV runner
 *  records its router ports as labels; the database port it may also publish belongs to the
 *  database access switch. */
async function publishingRunners(taskId: string): Promise<TaskRunners> {
  const app = await discoverTaskRunner(appRunnerName(taskId), taskId);
  const ddev = await discoverTaskRunner(ddevRunnerName(taskId), taskId);
  return {
    app: !!app?.running && (await publishedContainerPorts(app.id)).length > 0,
    ddev: !!ddev?.running && (await readDdevPublishedPorts(ddev.id, { strict: true })) !== null,
  };
}

/** Queues a replacement for each task that is owed one, or has a running runner that publishes
 *  ports it may not. */
export async function queueRunnerAccessReconciles(
  runners: RunnerContainer[],
  enqueue: (taskId: string) => Promise<unknown> = enqueueReconcile,
): Promise<void> {
  const owed = new Set(await getRedis().hkeys(OWED_KEY));
  const running = runners.flatMap((r) => (r.running && r.taskId ? [r.taskId] : []));
  for (const taskId of new Set([...owed, ...running])) {
    if ((retryAt.get(taskId) ?? 0) > Date.now()) continue;
    try {
      if (!owed.has(taskId)) {
        if (await resolveTaskDirectAccess(taskId)) continue;
        const published = await publishingRunners(taskId);
        if (!published.app && !published.ddev) continue;
      }
      await enqueue(taskId);
    } catch (err) {
      log.warn({ err, taskId }, 'runner access check failed');
    }
  }
}

/** The step statuses that mean a task is using its runners. A held task's queued CLI run is not
 *  running, and nothing advances a dead task's rows: both are judged on what runs now, as the
 *  runtime reaper judges them. */
export function busyStepStatuses(task: {
  pausedAt?: Date | null;
  budgetParkedAt?: Date | null;
  deadAt?: Date | null;
}): ('running' | 'waiting_cli')[] {
  if (task.deadAt) return [];
  return task.pausedAt || task.budgetParkedAt ? ['running'] : ['running', 'waiting_cli'];
}

const isEnded = (status: string): boolean =>
  (TERMINAL_TASK_STATUSES as readonly string[]).includes(status);

/** Whether a step is about to run on the task's runners: it is between two of them. A held task, a
 *  failed one and one parked at a form or a pull request wait for a person. */
function isAdvancing(task: {
  status: string;
  pausedAt?: Date | null;
  budgetParkedAt?: Date | null;
  deadAt?: Date | null;
}): boolean {
  if (task.pausedAt || task.budgetParkedAt || task.deadAt) return false;
  return task.status === 'running' || task.status === 'queued';
}

/** Whether the task still needs a DDEV runner. Its database save, at the end, exports from the
 *  running runner and never boots one, so a task parked for a person with that save ahead does. */
async function wantsDdevRunner(
  db: Database,
  taskId: string,
  task: Parameters<typeof isAdvancing>[0],
): Promise<boolean> {
  if (isAdvancing(task)) return true;
  if (task.pausedAt || task.budgetParkedAt || task.deadAt) return false;
  if (task.status !== 'waiting_user' && task.status !== 'waiting_pr') return false;
  const save = await db.query.taskDatabaseStates.findFirst({
    where: eq(schema.taskDatabaseStates.taskId, taskId),
    columns: { outcome: true },
  });
  return !save || save.outcome === 'pending';
}

function readTaskState(db: Database, taskId: string) {
  return db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { status: true, pausedAt: true, budgetParkedAt: true, deadAt: true },
  });
}

/** Whether the task still lives and nothing uses its runners. `since` also counts a step that ran,
 *  and a CLI run that started or ended, after it: one that came and went meanwhile may have written
 *  to a database already saved. */
async function runnersFree(db: Database, taskId: string, since?: Date): Promise<boolean> {
  const task = await readTaskState(db, taskId);
  if (!task || isEnded(task.status)) return false;
  const statuses = busyStepStatuses(task);
  if (statuses.length > 0) {
    const step = await db.query.taskSteps.findFirst({
      where: and(eq(schema.taskSteps.taskId, taskId), inArray(schema.taskSteps.status, statuses)),
      columns: { id: true },
    });
    if (step) return false;
  }
  // 11g exports from the running runner, so nothing takes it from under the save form.
  const saving = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, taskId),
      eq(schema.taskSteps.stepId, DATABASE_SAVE_STEP_ID),
      eq(schema.taskSteps.status, 'waiting_form'),
    ),
    columns: { id: true },
  });
  if (saving) return false;
  if (since) {
    const stepped = await db.query.taskSteps.findFirst({
      where: and(
        eq(schema.taskSteps.taskId, taskId),
        or(
          gte(schema.taskSteps.startedAt, since),
          gte(schema.taskSteps.endedAt, since),
          gte(schema.taskSteps.waitingStartedAt, since),
        ),
      ),
      columns: { id: true },
    });
    if (stepped) return false;
    const ran = await db.query.cliInvocations.findFirst({
      where: and(
        eq(schema.cliInvocations.taskId, taskId),
        or(gte(schema.cliInvocations.startedAt, since), gte(schema.cliInvocations.endedAt, since)),
      ),
      columns: { id: true },
    });
    if (ran) return false;
  }
  // Asked before the settled reads, which take their last look at the CLI runs at the end.
  if (await runnerSessionOpen(taskId)) return false;
  return runnerSettled(db, taskId);
}

/** Undo just this write if work arrives before removal starts. */
type UndoRecord = () => Promise<unknown>;

/** Removes a runner only while it is still free: a DDEV one saves its database first, for minutes,
 *  and anything may start using it meanwhile. A replacement keeps execs waiting through boot and restore. */
function whileFree(
  db: Database,
  taskId: string,
  since: Date,
  onRemoval: (() => Promise<UndoRecord | void>) | undefined,
  onRefusal: () => void,
): RemovalGuard {
  return (remove) =>
    withRunnersFenced(taskId, async (idle) => {
      if (!(await runnersFree(db, taskId, since)) || !idle()) {
        onRefusal();
        return false;
      }
      if (onRemoval) {
        const undo = await onRemoval();
        // An exec registers before waiting at the fence. A step can also start during the write.
        let free = false;
        try {
          free = idle() && (await runnersFree(db, taskId, since)) && idle();
        } finally {
          // A failed probe also leaves the original runner in place.
          if (!free) await undo?.();
        }
        if (!free) {
          onRefusal();
          return false;
        }
      }
      beginRunnerReplacement(taskId);
      await remove();
      return true;
    });
}

/** The app 01a booted in a runner of its own, if it did. */
async function bootedApp(db: Database, taskId: string) {
  const boot = await loadAppBootOutput(db, taskId);
  return boot?.booted && boot.containerized ? boot : null;
}

/** What boots an app runner again, read while it still exists. */
async function appRunnerSpec(
  db: Database,
  taskId: string,
): Promise<NonNullable<RunnerReplacement['app']>> {
  const name = appRunnerName(taskId);
  const id = await taskRunnerId({ container: name, taskId });
  const { repoSubpath, imageTag } = await readRunnerSpec(id);
  if (!repoSubpath) throw new Error(`App runner ${name} records no workspace`);
  const published = (await publishedContainerPorts(id))[0]?.split('/')[0];
  const port = (await bootedApp(db, taskId))?.port ?? (Number(published) || undefined);
  return { repoSubpath, imageTag, port };
}

/** A runner that exists is booted by its own labels, since a step may have booted it again since the
 *  record was written; the record is for one that is gone. */
async function specFor<T>(
  taskId: string,
  name: string,
  recorded: T | undefined,
  fromLabels: () => Promise<T>,
): Promise<T> {
  const presence = await findTaskRunner(name, taskId);
  return recorded && !presence ? recorded : fromLabels();
}

/** The same image on the same workspace, then the app 01a booted started again. */
async function replaceAppRunner(
  db: Database,
  taskId: string,
  { repoSubpath, imageTag, port }: NonNullable<RunnerReplacement['app']>,
  removalGuard: RemovalGuard,
  kept: () => boolean,
): Promise<void> {
  // A failed stop or removal leaves the old runner in doubt. Keep the command
  // for exit diagnostics, but give the job a safe message before it reaches BullMQ.
  const guard: RemovalGuard = (remove) =>
    removalGuard(() =>
      remove().catch((cause: unknown) => {
        if (!isBootCommandError(cause)) throw cause;
        if (cause instanceof Error && Object.isExtensible(cause)) withToolOutput(cause);
        const container = appRunnerName(taskId);
        throw Object.assign(new Error(`Could not remove app runner ${container}`, { cause }), {
          bootDetails: { reason: 'app_start_failed', container },
        });
      }),
    );
  const handle = await withRunnerReplacement(taskId, () =>
    ensureAppRunnerStarted(taskId, repoSubpath, imageTag, port, { removalGuard: guard }).catch(
      (err: unknown) => {
        // The removal guard also runs inside ensure. Preserve its non-command failures by identity.
        if (!isBootCommandError(err)) throw err;
        const { projectDir, container } = appRunnerHandleForTask(taskId, repoSubpath);
        rethrowRelaunchFailure(err, projectDir, container);
      },
    ),
  );
  const app = await bootedApp(db, taskId);
  // A kept runner still runs its app, or whatever took it is starting one.
  if (app && !kept()) {
    // No step's Stop signal reaches here, and the install takes minutes.
    const launchStillWanted = async () => {
      const task = await readTaskState(db, taskId);
      return task !== undefined && isAdvancing(task);
    };
    const answered = await relaunchAppIfDown(
      { taskId, logger: log, launchStillWanted },
      handle,
      { port: app.port, bootCommand: app.bootCommand, installCommand: app.installCommand },
      { anyStatus: true },
    ).catch((err: unknown) => rethrowRelaunchFailure(err, handle.projectDir, handle.container));
    if (!answered)
      throw Object.assign(
        new Error(`The app of task ${taskId} did not answer after its relaunch`),
        {
          bootDetails: { reason: 'app_unresponsive', container: handle.container },
        },
      );
  }
}

/** The workspace a task's DDEV runner records it serves. */
async function ddevWorkspace(taskId: string): Promise<string> {
  const name = ddevRunnerName(taskId);
  const { repoSubpath } = await readRunnerSpec(await taskRunnerId({ container: name, taskId }));
  if (!repoSubpath) throw new Error(`DDEV runner ${name} records no workspace`);
  return repoSubpath;
}

/** A DDEV runner that is gone holds nothing. */
async function holdsUnrestoredWork(taskId: string): Promise<boolean> {
  const presence = await findTaskRunner(ddevRunnerName(taskId), taskId);
  if (!presence) return false;
  return ddevHoldsUnrestoredWork(runnerHandleForTask(taskId, await ddevWorkspace(taskId)), taskId);
}

/** `busy`: left before anything was touched. `deferred`: something uses the runner, so it was kept,
 *  or the replacement an earlier run recorded waits. */
export type RunnerAccessOutcome =
  'allowed' | 'nothing' | 'busy' | 'deferred' | 'replaced' | 'removed';

export interface RunnerAccessOptions {
  /** What an earlier run was replacing: boot it again, whatever is left of it. */
  replacing?: RunnerReplacement;
  /** Runs right before a runner is removed, with what boots its replacement. */
  onRemoval?: (plan: RunnerReplacement) => Promise<UndoRecord | void>;
}

export async function reconcileRunnerAccess(
  taskId: string,
  { replacing, onRemoval }: RunnerAccessOptions = {},
): Promise<RunnerAccessOutcome> {
  const allowed = await resolveTaskDirectAccess(taskId);
  if (!replacing && allowed) return 'allowed';
  const db = getDb();
  const owner = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, status: true },
  });
  // The reaper removes an ended task's runners, and a snapshot saved for one outlives its cleanup.
  if (!owner || isEnded(owner.status)) return 'nothing';
  return withInteractiveCheckout(db, owner.repositoryId, async (check) => {
    await check();
    const since = new Date();
    // Read here, since the checkout can have been waited for.
    const task = await readTaskState(db, taskId);
    if (!task || isEnded(task.status)) return 'nothing';
    // A runner is booted only for a task that will use it. Any other loses the runner, and its next
    // use creates one.
    const advancing = isAdvancing(task);
    const ddevWanted = await wantsDdevRunner(db, taskId, task);
    // What an earlier run was replacing is booted again, gone or stopped as it may be.
    const resume: RunnerReplacement = {
      app: advancing ? replacing?.app : undefined,
      ddev: ddevWanted ? replacing?.ddev : undefined,
    };
    const resuming = Boolean(resume.app || resume.ddev);
    if (allowed && !resuming) return 'nothing';
    const publishing = allowed ? { app: false, ddev: false } : await publishingRunners(taskId);
    const todo = {
      app: publishing.app || Boolean(resume.app),
      ddev: publishing.ddev || Boolean(resume.ddev),
    };
    if (!todo.app && !todo.ddev) return 'nothing';
    // A runner that survived what cut the earlier run off may be serving again.
    if (!(await runnersFree(db, taskId))) return resuming ? 'deferred' : 'busy';
    const plan: RunnerReplacement = {
      app:
        todo.app && advancing
          ? await specFor(taskId, appRunnerName(taskId), resume.app, () =>
              appRunnerSpec(db, taskId),
            )
          : undefined,
      ddev:
        todo.ddev && ddevWanted
          ? await specFor(taskId, ddevRunnerName(taskId), resume.ddev, async () => ({
              repoSubpath: await ddevWorkspace(taskId),
            }))
          : undefined,
    };
    let kept = false;
    const guard = (mark?: () => Promise<UndoRecord | void>) =>
      whileFree(db, taskId, since, mark, () => (kept = true));
    // Only a replacement leaves something to finish, so only it is recorded.
    const mark = onRemoval && (() => onRemoval(plan));
    if (todo.app) {
      if (plan.app) await replaceAppRunner(db, taskId, plan.app, guard(mark), () => kept);
      else if (!(await retireAppRunner(taskId, guard()))) kept = true;
    }
    if (todo.ddev) {
      // Checked here for every way this removes it: a runner that is not serving cannot be counted.
      if (await holdsUnrestoredWork(taskId)) {
        log.warn({ taskId }, 'kept a DDEV runner whose database is still owed a restore');
        kept = true;
      } else if (plan.ddev) {
        // The ensure reconciles the access itself, and saves the database before it replaces.
        const { repoSubpath } = plan.ddev;
        const ready = await withRunnerReplacement(taskId, async () => {
          const handle = await ensureDdevWithProgress({ taskId, db }, repoSubpath, {
            removalGuard: guard(mark),
            handlesPendingRestore: true,
          });
          // Reuse leaves a restore owed when existing tables could hold later work.
          // Keep the replacement recorded until its database has actually recovered.
          const pending = await pendingDatabaseRestore(db, taskId);
          if (!pending) return true;
          // An omitted replacement has no database to restore. The detached
          // volume and backup remain owed independently of this access change.
          return (
            !!pending.detachedVolume &&
            (await explicitlyOmitsDatabase(handle)) &&
            !(await ddevHoldsUnrestoredWork(handle, taskId, db))
          );
        });
        if (!ready) return 'deferred';
      } else await retireDdevRunner(taskId, await ddevWorkspace(taskId), guard());
    }
    if (kept) return 'deferred';
    if (!(await resolveTaskDirectAccess(taskId))) {
      const left = await publishingRunners(taskId);
      if (left.app || left.ddev)
        throw new Error(`A runner of task ${taskId} still publishes ports`);
    }
    await check();
    const outcome = plan.app || plan.ddev ? 'replaced' : 'removed';
    log.info(
      { taskId, outcome },
      'took down a runner that published ports its browser access no longer allows',
    );
    return outcome;
  });
}

/** One job: a failure or a kept runner waits before the next check queues this task again. A
 *  replacement recorded as owed stays so until the runner runs or the task no longer wants it. */
export async function runRunnerAccessJob(taskId: string): Promise<RunnerAccessOutcome> {
  try {
    const replacing = await owedReplacement(taskId);
    let recorded = false;
    const outcome = await reconcileRunnerAccess(taskId, {
      replacing,
      onRemoval: async (plan) => {
        // Both runners share one plan. A second refusal must keep the first removal recorded.
        if (recorded) return;
        await getRedis().hset(OWED_KEY, taskId, JSON.stringify(plan));
        recorded = true;
        return async () => {
          recorded = false;
          if (replacing) await getRedis().hset(OWED_KEY, taskId, JSON.stringify(replacing));
          else await getRedis().hdel(OWED_KEY, taskId);
        };
      },
    });
    if (outcome === 'deferred') retryAt.set(taskId, Date.now() + RETRY_AFTER_MS);
    else {
      retryAt.delete(taskId);
      await getRedis().hdel(OWED_KEY, taskId);
    }
    return outcome;
  } catch (err) {
    retryAt.set(taskId, Date.now() + RETRY_AFTER_MS);
    throw err;
  }
}

export function startRuntimeAccessWorker(
  listRunners: () => Promise<RunnerContainer[]>,
): Worker<RuntimeAccessPayload> {
  const worker = new Worker<RuntimeAccessPayload>(
    QUEUE_NAMES.RUNTIME_ACCESS,
    safeProcessor(async (job: Job<RuntimeAccessPayload>) => {
      if (job.name === RUNTIME_ACCESS_JOB_NAMES.SWEEP)
        return queueRunnerAccessReconciles(await listRunners());
      if (job.name === RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK && job.data.taskId)
        return runRunnerAccessJob(job.data.taskId);
      throw new Error(`Unknown runtime-access job: ${job.name}`);
    }),
    // Two at a time: a DDEV replacement is minutes of cold boot, and admission prices each one.
    { connection: getBullRedis(), concurrency: 2 },
  );
  worker.on('failed', (job, err) => {
    log.warn(
      {
        jobId: job?.id,
        taskId: job?.data?.taskId,
        ...bootFailureDetails(err),
        err,
      },
      'runtime-access job failed',
    );
  });
  return worker;
}
