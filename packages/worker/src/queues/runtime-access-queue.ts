import { Queue, Worker, type Job } from 'bullmq';
import { and, eq, gte, inArray } from 'drizzle-orm';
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
import { getDb } from '../db.js';
import { getBullRedis } from '../redis.js';
import { withInteractiveCheckout } from '../repo/interactive-checkout.js';
import { resolveTaskDirectAccess } from '../sandbox/_browser-access.js';
import {
  ensureAppRunnerStarted,
  publishedContainerPorts,
  readRunnerSpec,
  retireAppRunner,
} from '../sandbox/app-runner.js';
import {
  readDdevPublishedPorts,
  restoreEmptyDdevDatabase,
  retireDdevRunner,
  runnerHandleForTask,
} from '../sandbox/ddev-runner.js';
import {
  runnerSessionOpen,
  withRunnersFenced,
  type RemovalGuard,
} from '../sandbox/runner-activity.js';
import { requireRunnerPresence } from '../sandbox/runner-probe.js';
import { runnerSettled, type RunnerContainer } from '../sandbox/runtime-runner-reaper.js';
import {
  ensureDdevWithProgress,
  relaunchAppIfDown,
} from '../step-engine/steps/workflow/_app-runtime.js';
import { loadAppBootOutput } from '../step-engine/steps/workflow/_task-meta.js';
import { safeProcessor } from './safe-processor.js';

// A runner's published ports are fixed when it is created, so switching browser access off changes
// nothing for a running one until something replaces or removes it. This takes each runner still
// publishing once nothing uses it, replacing it for a task between two steps and removing it
// otherwise: the api asks for a check after a save that switches access off, and the runtime reaper
// asks again every pass, so a busy runner is taken later.

const log = logger.child({ module: 'runtime-access' });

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

async function isRunning(name: string): Promise<boolean> {
  const presence = await requireRunnerPresence(name);
  return presence.state === 'present' && presence.running;
}

interface TaskRunners {
  app: boolean;
  ddev: boolean;
}

async function runningRunners(taskId: string): Promise<TaskRunners> {
  return {
    app: await isRunning(appRunnerName(taskId)),
    ddev: await isRunning(ddevRunnerName(taskId)),
  };
}

/** Which of the task's running runners publish a port for the user's own browser. A DDEV runner
 *  records its router ports as labels; the database port it may also publish belongs to the
 *  database access switch. */
async function publishingRunners(taskId: string): Promise<TaskRunners> {
  const running = await runningRunners(taskId);
  return {
    app: running.app && (await publishedContainerPorts(appRunnerName(taskId))).length > 0,
    ddev:
      running.ddev &&
      (await readDdevPublishedPorts(ddevRunnerName(taskId), { strict: true })) !== null,
  };
}

/** Queues a replacement for each task with a running runner that publishes ports it may not. */
export async function queueRunnerAccessReconciles(
  runners: RunnerContainer[],
  enqueue: (taskId: string) => Promise<unknown> = enqueueReconcile,
): Promise<void> {
  const taskIds = new Set(runners.flatMap((r) => (r.running && r.taskId ? [r.taskId] : [])));
  for (const taskId of taskIds) {
    if ((retryAt.get(taskId) ?? 0) > Date.now()) continue;
    try {
      if (await resolveTaskDirectAccess(taskId)) continue;
      const published = await publishingRunners(taskId);
      if (published.app || published.ddev) await enqueue(taskId);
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

function readTaskState(db: Database, taskId: string) {
  return db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { status: true, pausedAt: true, budgetParkedAt: true, deadAt: true },
  });
}

/** Whether the task still lives and nothing uses its runners. `since` also counts a CLI run started
 *  after it: one that came and went meanwhile may have written to a database already saved. */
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
  if (since) {
    const ran = await db.query.cliInvocations.findFirst({
      where: and(
        eq(schema.cliInvocations.taskId, taskId),
        gte(schema.cliInvocations.startedAt, since),
      ),
      columns: { id: true },
    });
    if (ran) return false;
  }
  // Asked before the settled reads, which take their last look at the CLI runs at the end.
  if (await runnerSessionOpen(taskId)) return false;
  return runnerSettled(db, taskId);
}

/** Removes a runner only while it is still free: a DDEV one saves its database first, for minutes,
 *  and anything may start using it meanwhile. New runner execs wait at the fence until it is gone. */
function whileFree(
  db: Database,
  taskId: string,
  since: Date,
  onRemoval: (() => Promise<unknown>) | undefined,
  onRefusal: () => void,
): RemovalGuard {
  return async (remove) => {
    // Written outside the fence: a mark left on a refused job goes with it.
    await onRemoval?.();
    return withRunnersFenced(taskId, async (idle) => {
      if (!(await runnersFree(db, taskId, since)) || !idle()) {
        onRefusal();
        return false;
      }
      await remove();
      return true;
    });
  };
}

/** The same image on the same workspace, then the app 01a booted started again. */
async function replaceAppRunner(
  db: Database,
  taskId: string,
  removalGuard: RemovalGuard,
  kept: () => boolean,
): Promise<void> {
  const name = appRunnerName(taskId);
  const { repoSubpath, imageTag } = await readRunnerSpec(name);
  if (!repoSubpath) throw new Error(`App runner ${name} records no workspace`);
  const boot = await loadAppBootOutput(db, taskId);
  const app = boot?.booted && boot.containerized ? boot : null;
  const published = (await publishedContainerPorts(name))[0]?.split('/')[0];
  const port = app?.port ?? (Number(published) || undefined);
  const handle = await ensureAppRunnerStarted(taskId, repoSubpath, imageTag, port, {
    removalGuard,
  });
  // A kept runner still runs its app, or whatever took it is starting one.
  if (app && !kept()) {
    // No step's Stop signal reaches here, and the install takes minutes.
    const launchStillWanted = async () => {
      const task = await readTaskState(db, taskId);
      return task !== undefined && isAdvancing(task);
    };
    await relaunchAppIfDown({ taskId, logger: log, launchStillWanted }, handle, {
      port: app.port,
      bootCommand: app.bootCommand,
      installCommand: app.installCommand,
    });
  }
}

/** The workspace a task's DDEV runner records it serves. */
async function ddevWorkspace(taskId: string): Promise<string> {
  const name = ddevRunnerName(taskId);
  const { repoSubpath } = await readRunnerSpec(name);
  if (!repoSubpath) throw new Error(`DDEV runner ${name} records no workspace`);
  return repoSubpath;
}

/** The DDEV ensure reconciles the access itself, and saves the database before it replaces. */
async function replaceDdevRunner(
  db: Database,
  taskId: string,
  removalGuard: RemovalGuard,
  finishing: boolean,
): Promise<void> {
  const repoSubpath = await ddevWorkspace(taskId);
  const handle = await ensureDdevWithProgress({ taskId, db }, repoSubpath, { removalGuard });
  if (finishing) await restoreEmptyDdevDatabase(handle, taskId);
}

/** A replacement cut off between `ddev start` and its restore leaves an empty database, which a
 *  task that will not be booted again must still get back. */
async function fillEmptyDdevDatabase(taskId: string): Promise<void> {
  if (!(await isRunning(ddevRunnerName(taskId)))) return;
  const handle = runnerHandleForTask(taskId, await ddevWorkspace(taskId));
  await restoreEmptyDdevDatabase(handle, taskId);
}

/** `busy`: left before anything was touched. `deferred`: kept, because something started using it
 *  while the replacement or removal was under way. */
export type RunnerAccessOutcome =
  'allowed' | 'nothing' | 'busy' | 'deferred' | 'replaced' | 'removed';

export interface RunnerAccessOptions {
  /** A redelivered job: finish the replacement it had begun, whatever is published now. */
  replacing?: boolean;
  /** Runs right before a runner is removed. */
  onRemoval?: () => Promise<unknown>;
}

export async function reconcileRunnerAccess(
  taskId: string,
  { replacing = false, onRemoval }: RunnerAccessOptions = {},
): Promise<RunnerAccessOutcome> {
  const allowed = await resolveTaskDirectAccess(taskId);
  if (!replacing && allowed) return 'allowed';
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: {
      repositoryId: true,
      status: true,
      pausedAt: true,
      budgetParkedAt: true,
      deadAt: true,
    },
  });
  // The reaper removes an ended task's runners, and a snapshot saved for one outlives its cleanup.
  if (!task || isEnded(task.status)) return 'nothing';
  return withInteractiveCheckout(db, task.repositoryId, async (check) => {
    await check();
    const since = new Date();
    // A new runner is booted only for a task a step is about to run on. Any other loses the runner,
    // and its next use creates one.
    const advancing = isAdvancing(task);
    const finishing = replacing && advancing;
    if (replacing && !advancing) await fillEmptyDdevDatabase(taskId);
    if (allowed && !finishing) return 'nothing';
    const todo = finishing ? await runningRunners(taskId) : await publishingRunners(taskId);
    if (!todo.app && !todo.ddev) return 'nothing';
    if (!finishing && !(await runnersFree(db, taskId))) return 'busy';
    let kept = false;
    // Only a replacement leaves something to finish after a restart, so only it marks the job.
    const mark = advancing ? onRemoval : undefined;
    const guard = whileFree(db, taskId, since, mark, () => (kept = true));
    if (todo.app) {
      if (advancing) await replaceAppRunner(db, taskId, guard, () => kept);
      else if (!(await retireAppRunner(taskId, guard))) kept = true;
    }
    if (todo.ddev) {
      if (advancing) await replaceDdevRunner(db, taskId, guard, finishing);
      else await retireDdevRunner(taskId, await ddevWorkspace(taskId), guard);
    }
    if (kept) return 'deferred';
    if (!(await resolveTaskDirectAccess(taskId))) {
      const left = await publishingRunners(taskId);
      if (left.app || left.ddev)
        throw new Error(`A runner of task ${taskId} still publishes ports`);
    }
    await check();
    const outcome = advancing ? 'replaced' : 'removed';
    log.info(
      { taskId, outcome },
      'took down a runner that published ports its browser access no longer allows',
    );
    return outcome;
  });
}

/** One job: a failure or a kept runner waits before the next check queues this task again. */
export async function runRunnerAccessJob(
  taskId: string,
  options: RunnerAccessOptions = {},
): Promise<RunnerAccessOutcome> {
  try {
    const outcome = await reconcileRunnerAccess(taskId, options);
    if (outcome === 'deferred') retryAt.set(taskId, Date.now() + RETRY_AFTER_MS);
    else retryAt.delete(taskId);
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
      if (job.name === RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK && job.data.taskId) {
        const { taskId, replacing } = job.data;
        return runRunnerAccessJob(taskId, {
          replacing,
          onRemoval: () => job.updateData({ taskId, replacing: true }),
        });
      }
      throw new Error(`Unknown runtime-access job: ${job.name}`);
    }),
    // Two at a time: a DDEV replacement is minutes of cold boot, and admission prices each one.
    { connection: getBullRedis(), concurrency: 2 },
  );
  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, taskId: job?.data?.taskId, err }, 'runtime-access job failed');
  });
  return worker;
}
