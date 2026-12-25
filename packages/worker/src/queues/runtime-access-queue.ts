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
} from '../sandbox/app-runner.js';
import { readDdevPublishedPorts, restoreEmptyDdevDatabase } from '../sandbox/ddev-runner.js';
import { withRunnersFenced, type RemovalGuard } from '../sandbox/runner-activity.js';
import { requireRunnerPresence } from '../sandbox/runner-probe.js';
import { runnerSettled, type RunnerContainer } from '../sandbox/runtime-runner-reaper.js';
import {
  ensureDdevWithProgress,
  relaunchAppIfDown,
} from '../step-engine/steps/workflow/_app-runtime.js';
import { loadAppBootOutput } from '../step-engine/steps/workflow/_task-meta.js';
import { safeProcessor } from './safe-processor.js';

// A runner's published ports are fixed when it is created, so switching browser access off changes
// nothing for a running one until something replaces it. This replaces each runner still publishing,
// once nothing uses it: the api asks for a check after a save that switches access off, and the
// runtime reaper asks again every pass, so a busy runner is taken later.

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

/** Whether the task still lives and nothing uses its runners. `since` also counts a CLI run started
 *  after it: one that came and went meanwhile may have written to a database already saved. */
async function runnersFree(db: Database, taskId: string, since?: Date): Promise<boolean> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { status: true, pausedAt: true, budgetParkedAt: true, deadAt: true },
  });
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
    await relaunchAppIfDown({ taskId, logger: log }, handle, {
      port: app.port,
      bootCommand: app.bootCommand,
      installCommand: app.installCommand,
    });
  }
}

/** The DDEV ensure reconciles the access itself, and saves the database before it replaces. */
async function replaceDdevRunner(
  db: Database,
  taskId: string,
  removalGuard: RemovalGuard,
  finishing: boolean,
): Promise<void> {
  const name = ddevRunnerName(taskId);
  const { repoSubpath } = await readRunnerSpec(name);
  if (!repoSubpath) throw new Error(`DDEV runner ${name} records no workspace`);
  const handle = await ensureDdevWithProgress({ taskId, db }, repoSubpath, { removalGuard });
  if (finishing) await restoreEmptyDdevDatabase(handle, taskId);
}

/** `busy`: left before anything was touched. `deferred`: kept, because something started using it
 *  while the replacement was under way. */
export type RunnerAccessOutcome = 'allowed' | 'nothing' | 'busy' | 'deferred' | 'replaced';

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
  if (!replacing && (await resolveTaskDirectAccess(taskId))) return 'allowed';
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, status: true },
  });
  // The reaper removes an ended task's runners, and a snapshot saved for one outlives its cleanup.
  if (!task || isEnded(task.status)) return 'nothing';
  return withInteractiveCheckout(db, task.repositoryId, async (check) => {
    await check();
    const since = new Date();
    const todo = replacing ? await runningRunners(taskId) : await publishingRunners(taskId);
    if (!todo.app && !todo.ddev) return 'nothing';
    if (!replacing && !(await runnersFree(db, taskId))) return 'busy';
    let kept = false;
    const guard = whileFree(db, taskId, since, onRemoval, () => (kept = true));
    if (todo.app) await replaceAppRunner(db, taskId, guard, () => kept);
    if (todo.ddev) await replaceDdevRunner(db, taskId, guard, replacing);
    if (kept) return 'deferred';
    if (!(await resolveTaskDirectAccess(taskId))) {
      const left = await publishingRunners(taskId);
      if (left.app || left.ddev)
        throw new Error(`A runner of task ${taskId} still publishes ports`);
    }
    await check();
    log.info(
      { taskId },
      'replaced a runner that published ports its browser access no longer allows',
    );
    return 'replaced';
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
