import { Queue, Worker, type Job } from 'bullmq';
import { and, eq, inArray } from 'drizzle-orm';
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
import { readDdevPublishedPorts } from '../sandbox/ddev-runner.js';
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

/** How long a task whose replacement failed is left alone: a DDEV one dumps the database first. */
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;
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

/** Which of the task's running runners publish a port for the user's own browser. A DDEV runner
 *  records its router ports as labels; the database port it may also publish belongs to the
 *  database access switch. */
async function publishingRunners(taskId: string): Promise<{ app: boolean; ddev: boolean }> {
  const app = appRunnerName(taskId);
  const ddev = ddevRunnerName(taskId);
  return {
    app: (await isRunning(app)) && (await publishedContainerPorts(app)).length > 0,
    ddev:
      (await isRunning(ddev)) && (await readDdevPublishedPorts(ddev, { strict: true })) !== null,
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

async function runnerInUse(db: Database, taskId: string): Promise<boolean> {
  const step = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, taskId),
      inArray(schema.taskSteps.status, ['running', 'waiting_cli']),
    ),
    columns: { id: true },
  });
  return !!step || !(await runnerSettled(db, taskId));
}

/** The same image on the same workspace, then the app 01a booted started again. */
async function replaceAppRunner(db: Database, taskId: string): Promise<void> {
  const name = appRunnerName(taskId);
  const { repoSubpath, imageTag } = await readRunnerSpec(name);
  if (!repoSubpath) throw new Error(`App runner ${name} records no workspace`);
  const boot = await loadAppBootOutput(db, taskId);
  const app = boot?.booted && boot.containerized ? boot : null;
  const published = (await publishedContainerPorts(name))[0]?.split('/')[0];
  const port = app?.port ?? (Number(published) || undefined);
  const handle = await ensureAppRunnerStarted(taskId, repoSubpath, imageTag, port);
  if (app) {
    await relaunchAppIfDown({ taskId, logger: log }, handle, {
      port: app.port,
      bootCommand: app.bootCommand,
      installCommand: app.installCommand,
    });
  }
}

/** The DDEV ensure reconciles the access itself, and saves the database before it replaces. */
async function replaceDdevRunner(db: Database, taskId: string): Promise<void> {
  const name = ddevRunnerName(taskId);
  const { repoSubpath } = await readRunnerSpec(name);
  if (!repoSubpath) throw new Error(`DDEV runner ${name} records no workspace`);
  await ensureDdevWithProgress({ taskId, db }, repoSubpath);
}

export type RunnerAccessOutcome = 'allowed' | 'nothing' | 'busy' | 'replaced';

export async function reconcileRunnerAccess(taskId: string): Promise<RunnerAccessOutcome> {
  if (await resolveTaskDirectAccess(taskId)) return 'allowed';
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, status: true },
  });
  // The reaper removes an ended task's runners, and a snapshot saved for one outlives its cleanup.
  if (!task || (TERMINAL_TASK_STATUSES as readonly string[]).includes(task.status))
    return 'nothing';
  return withInteractiveCheckout(db, task.repositoryId, async (check) => {
    await check();
    const published = await publishingRunners(taskId);
    if (!published.app && !published.ddev) return 'nothing';
    if (await runnerInUse(db, taskId)) return 'busy';
    if (published.app) await replaceAppRunner(db, taskId);
    if (published.ddev) await replaceDdevRunner(db, taskId);
    const left = await publishingRunners(taskId);
    if (left.app || left.ddev) throw new Error(`A runner of task ${taskId} still publishes ports`);
    await check();
    log.info(
      { taskId },
      'replaced a runner that published ports its browser access no longer allows',
    );
    return 'replaced';
  });
}

/** One job: a failure waits before the next check queues this task again. */
export async function runRunnerAccessJob(taskId: string): Promise<RunnerAccessOutcome> {
  try {
    const outcome = await reconcileRunnerAccess(taskId);
    retryAt.delete(taskId);
    return outcome;
  } catch (err) {
    retryAt.set(taskId, Date.now() + RETRY_AFTER_FAILURE_MS);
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
    log.warn({ jobId: job?.id, taskId: job?.data?.taskId, err }, 'runtime-access job failed');
  });
  return worker;
}
