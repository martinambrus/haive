import { safeProcessor } from './safe-processor.js';
import { Worker, type Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  CONFIG_KEYS,
  IDE_ENSURE_JOB_NAMES,
  QUEUE_NAMES,
  configService,
  logger,
  safeErrorDetails,
  ideSessionKey,
  repoIdeSessionId,
  type IdeEnsurePayload,
  type IdeEnsureResult,
} from '@haive/shared';
import { getDb } from '../db.js';
import { getBullRedis, getRedis } from '../redis.js';
import { ensureIdeRunnerStarted, ensureRepoIdeRunnerStarted } from '../sandbox/ide-runner.js';
import { resolveIdeSettingsJson } from '../sandbox/ide-settings.js';

// The worker side of the Editor-tab "ensure IDE" handshake. The api enqueues a job
// here when the user opens the editor; the worker lazily launches the task's
// code-server container (the api cannot — spawning task containers is worker-only)
// and returns once it is up. jobId-coalesced per task so rapid reopens share one
// boot. Mirrors runtime-ensure-queue.

const log = logger.child({ module: 'ide-ensure' });

/** Ensure the task's IDE container is up. Honors the global kill-switch and
 *  reports a reason when the IDE can't start (disabled, or no editable repo).
 *  Idempotent. */
export async function ensureIdeForTask(taskId: string, userId: string): Promise<IdeEnsureResult> {
  const enabled = await configService.getBoolean(CONFIG_KEYS.IDE_ENABLED, true);
  if (!enabled) return { ok: false, reason: 'disabled' };
  const db = getDb();
  // Never (re)start an editor for a task that has ended: its worktree/branch is
  // reaped on cancel/complete, so a fresh editor would be a dangling, broken
  // session rooted at a path that no longer exists. 'failed' stays editable for
  // recovery (its runtime is kept) — mirrors the killTaskIdeContainers teardown
  // gate (reason !== 'failed') and the Editor tab's read-only fallback.
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { status: true },
  });
  if (task && (task.status === 'completed' || task.status === 'cancelled')) {
    return { ok: false, reason: 'task-ended' };
  }
  const settingsJson = await resolveIdeSettingsJson(db, userId, taskId);
  const handle = await ensureIdeRunnerStarted(db, taskId, userId, settingsJson);
  if (!handle) return { ok: false, reason: 'no-editable-repo' };
  await registerIdeSession(taskId);
  return { ok: true };
}

export function startIdeEnsureWorker(): Worker<IdeEnsurePayload, IdeEnsureResult> {
  const worker = new Worker<IdeEnsurePayload, IdeEnsureResult>(
    QUEUE_NAMES.IDE_ENSURE,
    safeProcessor(async (job: Job<IdeEnsurePayload>) => {
      if (job.name !== IDE_ENSURE_JOB_NAMES.ENSURE) {
        throw new Error(`Unknown ide-ensure job: ${job.name}`);
      }
      if (job.data.repositoryId) return ensureIdeForRepo(job.data.repositoryId, job.data.userId);
      return ensureIdeForTask(job.data.taskId!, job.data.userId);
    }),
    { connection: getBullRedis(), concurrency: 3 },
  );
  worker.on('failed', (job, err) => {
    log.warn(
      { jobId: job?.id, taskId: job?.data?.taskId, cause: safeErrorDetails(err) },
      'ide-ensure job failed',
    );
  });
  return worker;
}

export async function ensureIdeForRepo(
  repositoryId: string,
  userId: string,
): Promise<IdeEnsureResult> {
  const enabled = await configService.getBoolean(CONFIG_KEYS.IDE_ENABLED, true);
  if (!enabled) return { ok: false, reason: 'disabled' };
  const db = getDb();
  const settingsJson = await resolveIdeSettingsJson(db, userId);
  const handle = await ensureRepoIdeRunnerStarted(db, repositoryId, userId, settingsJson);
  if (!handle) return { ok: false, reason: 'no-editable-repo' };
  await registerIdeSession(repoIdeSessionId(repositoryId));
  return { ok: true };
}

// A cold boot may finish after the page closes, before any editor WebSocket opens.
// Register it now so the idle reaper can still reclaim the container in that case.
async function registerIdeSession(sessionId: string): Promise<void> {
  await getRedis().hset(ideSessionKey(sessionId), 'lastSeenAt', String(Date.now()));
}
