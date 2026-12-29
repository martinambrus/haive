import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import { safeErrorDetails, scrubControlOutput } from '@haive/shared/logger';
import { safeProcessor } from './safe-processor.js';
import { Worker, type Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  QUEUE_NAMES,
  DDEV_CONTROL_JOB_NAMES,
  logger,
  type DdevControlPayload,
  type DdevControlResult,
} from '@haive/shared';
import { getDb } from '../db.js';
import { getBullRedis } from '../redis.js';
import { HOST_REPO_ROOT, WORKER_REPO_STORAGE_ROOT } from '../repo/worktree-git-boundary.js';
import { withInteractiveCheckout } from '../repo/interactive-checkout.js';
import { resolveDdevWorkspace } from '../step-engine/steps/workflow/_task-meta.js';
import {
  ddevExec,
  runnerHandleForTask,
  ensureDdevStarted,
  probeDdevRecovery,
} from '../sandbox/ddev-runner.js';
import { RUNNER_MOUNTS_VERSION, readRunnerMountsVersion } from '../sandbox/runner-mounts.js';
import { runnerFenced } from '../sandbox/runner-activity.js';

// Worker side of the ddev-control MCP. The api enqueues a job here when a task's AI
// CLI calls ddev_status / ddev_logs / ddev_restart; the worker resolves the per-task
// DDEV runner handle and runs the matching `ddev` command via ddevExec — the api can't
// (docker access is worker-only), mirroring the runtime-ensure handshake.

const log = logger.child({ module: 'ddev-control' });

// A line sink selects streaming execution and its bounded tail. The control job
// has no progress subscriber, and the lines can contain private runner output.
const discardProgress = () => {};

// Where the worker, the Docker daemon and the repository mounts keep server-side files.
const SERVER_PATH_ROOTS = [WORKER_REPO_STORAGE_ROOT, HOST_REPO_ROOT, '/app', '/var/lib/docker'];

function runnerBusy(restart?: { exitCode: number; output: string }): DdevControlResult {
  const message = 'A runtime replacement or removal check is in progress. Retry in a few minutes.';
  if (restart) {
    return {
      ok: false,
      error: `ddev restart failed (exit ${restart.exitCode}). ${message}`,
      output: scrubControlOutput(restart.output, [WORKER_REPO_STORAGE_ROOT, HOST_REPO_ROOT]).slice(
        -8000,
      ),
    };
  }
  return { ok: false, output: message, error: message };
}

/** Resolve the task's repository and its path the same way ensureRuntimeForTask does. */
async function resolveTaskRepo(
  db: Database,
  taskId: string,
): Promise<{ repositoryId: string; repoPath: string } | null> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true },
  });
  if (!task?.repositoryId) return null;
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId),
    columns: { storagePath: true, localPath: true },
  });
  const repoPath = repo?.storagePath ?? repo?.localPath ?? null;
  return repoPath ? { repositoryId: task.repositoryId, repoPath } : null;
}

// Keep one BullMQ slot available for reads, even across different tasks.
// Waiting here for a restart permit would itself occupy the last slot.
const CONTROL_CONCURRENCY = 3;
const activeRestarts = new Set<string>();

/** Run one ddev-control action against the task's runner. Read actions (status/logs)
 *  use a handle to the already-running runner (no boot); restart runs `ddev restart` in
 *  place and, when that fails, recovers with ensureDdevStarted (a warm start or a cold boot,
 *  as the recovery probe says) unless the project is still serving, which is reported as a
 *  failure. Never throws — a failure is returned as { ok:false, error } so the api relays
 *  it to the agent. */
export async function runDdevControl(payload: DdevControlPayload): Promise<DdevControlResult> {
  const restart = payload.action === 'restart';
  if (restart && activeRestarts.has(payload.taskId))
    return {
      ok: false,
      output: '',
      error: 'DDEV is already restarting for this task. Check ddev_status.',
    };
  if (restart && activeRestarts.size >= CONTROL_CONCURRENCY - 1)
    return {
      ok: false,
      output: '',
      error: 'DDEV restart capacity is full. Retry in a few minutes.',
    };
  if (restart) activeRestarts.add(payload.taskId);
  try {
    const db = getDb();
    const repo = await resolveTaskRepo(db, payload.taskId);
    if (!repo) return { ok: false, output: '', error: 'no repo path for task' };
    const ws = await resolveDdevWorkspace(db, payload.taskId, repo.repoPath);
    if (!ws) return { ok: false, output: '', error: 'no DDEV workspace for task' };
    const handle = runnerHandleForTask(payload.taskId, ws.repoSubpath);

    // The API gives up before the runner's one-hour wait. Refuse a visible fence before
    // dispatch and recheck after the restart path's async reads. Recovery can still meet
    // a later fence during probes or while waiting for a boot turn or admission.
    if (runnerFenced(handle.container)) return runnerBusy();
    if (payload.action === 'status') {
      const r = await ddevExec(handle, 'describe -j', { timeoutMs: 30_000 });
      return {
        ok: r.exitCode === 0,
        output: r.output,
        ...(r.exitCode === 0 ? {} : { error: 'ddev describe failed (is the runner up?)' }),
      };
    }
    if (payload.action === 'logs') {
      // Only allow a safe service token; default to the web service.
      const svc =
        typeof payload.service === 'string' && /^[a-z0-9_-]+$/i.test(payload.service)
          ? ` -s ${payload.service}`
          : '';
      const r = await ddevExec(handle, `logs${svc}`, { timeoutMs: 120_000 });
      const tail =
        typeof payload.tail === 'number' && payload.tail > 0 ? Math.min(payload.tail, 2000) : 200;
      const output = r.output.split('\n').slice(-tail).join('\n');
      return {
        ok: r.exitCode === 0,
        output,
        ...(r.exitCode === 0 ? {} : { error: 'ddev logs failed (is the runner up?)' }),
      };
    }
    if (payload.action === 'restart') {
      // The only action that opens the checkout (the exec, and the recovery below), so it is
      // admitted like every other root-backed open. A rebuild commits `cloning` before it drains
      // and the process fence is lost with the worker, so the row is what has to be read.
      // status/logs only exec into a runner that already exists and stay ungated.
      return await withInteractiveCheckout(db, repo.repositoryId, async (check) => {
        // Fast path: restart in place (works whether the project is serving, wedged, or
        // stopped). If it fails (a down project, a gone or stopped runner, a dead nested
        // dockerd) ensureDdevStarted recovers it. Avoids the redundant cold-boot-then-restart
        // of doing ensureDdevStarted first.
        // A runner with the previous mounts is not restarted in place: ensure replaces it (saving
        // the database first) and starts DDEV. An absent or unreadable label takes the path below.
        const mounts = await readRunnerMountsVersion(handle.container);
        if (runnerFenced(handle.container)) return runnerBusy();
        if (mounts !== null && mounts !== RUNNER_MOUNTS_VERSION) {
          await ensureDdevStarted(payload.taskId, ws.repoSubpath, {
            onProgress: discardProgress,
          });
          return {
            ok: true,
            output: '[the runner had the previous mounts; it was replaced and DDEV started]',
          };
        }
        const r = await ddevExec(handle, 'restart', {
          timeoutMs: 900_000,
          onLine: discardProgress,
        });
        if (r.exitCode === 0) return { ok: true, output: r.output };
        // The failure may be the rebuild having removed the runner: do not boot a new one onto it.
        await check();
        if (runnerFenced(handle.container)) return runnerBusy(r);
        // Ask the probe ensureDdevStarted itself decides on, never ddev's wording, and act on its
        // answer. `reuse`: the project is serving, there is nothing to recover, so report the
        // failure. `warm-start` (project down, runner and dockerd alive) and `cold-boot` (runner or
        // dockerd not usable): recover with ensureDdevStarted and say which. An unknown answer
        // throws, since a rebuild is not guessed at.
        const recovery = await probeDdevRecovery(handle, ws.repoSubpath);
        if (recovery === 'reuse') {
          log.info(
            { taskId: payload.taskId, exitCode: r.exitCode },
            'ddev restart failed but the project is serving; nothing to recover',
          );
          return {
            ok: false,
            output: r.output.slice(-8000),
            error: `ddev restart failed (exit ${r.exitCode}); the project is still serving, so nothing was recovered.`,
          };
        }
        if (runnerFenced(handle.container)) return runnerBusy(r);
        log.info(
          { taskId: payload.taskId, exitCode: r.exitCode, recovery },
          'ddev restart failed; recovering',
        );
        await ensureDdevStarted(payload.taskId, ws.repoSubpath, {
          onProgress: discardProgress,
        });
        // The note names what the first probe saw and the outcome, never the action: ensureDdevStarted
        // probes again and may rebuild the runner for a changed browser choice (reconcileDdevAccess).
        const seen =
          recovery === 'warm-start'
            ? 'the project was down'
            : 'the runner or its dockerd was not usable';
        const note = `[ddev restart failed (exit ${r.exitCode}); ${seen}; the runtime recovery brought it back]`;
        return { ok: true, output: `${r.output}\n${note}`.slice(-8000) };
      });
    }
    return { ok: false, output: '', error: `unknown action: ${String(payload.action)}` };
  } catch (err) {
    // Recovery can throw daemon and worker paths even after the runner handle exists. Every
    // standalone path is hidden; one touching a letter only under a server root, since DDEV's
    // own text names project-relative paths (`.ddev/config.yaml`) that repair needs.
    const message = scrubControlOutput(err, undefined, SERVER_PATH_ROOTS);
    if (err instanceof CheckoutUnavailableError) {
      // A shim already mounted in a running sandbox shows the agent only `output`, so the
      // refusal text goes there too (the current shim dedupes it against `error`).
      return { ok: false, output: message, error: message };
    }
    log.warn(
      { taskId: payload.taskId, action: payload.action, cause: safeErrorDetails(err) },
      'ddev-control failed',
    );
    return { ok: false, output: '', error: message };
  } finally {
    if (restart) activeRestarts.delete(payload.taskId);
  }
}

export function startDdevControlWorker(): Worker<DdevControlPayload, DdevControlResult> {
  const worker = new Worker<DdevControlPayload, DdevControlResult>(
    QUEUE_NAMES.DDEV_CONTROL,
    safeProcessor(async (job: Job<DdevControlPayload>) => {
      if (job.name !== DDEV_CONTROL_JOB_NAMES.RUN) {
        throw new Error(`Unknown ddev-control job: ${job.name}`);
      }
      return runDdevControl(job.data);
    }),
    { connection: getBullRedis(), concurrency: CONTROL_CONCURRENCY },
  );
  worker.on('failed', (job, err) => {
    log.warn(
      {
        jobId: job?.id,
        taskId: job?.data?.taskId,
        action: job?.data?.action,
        cause: safeErrorDetails(err),
      },
      'ddev-control job failed',
    );
  });
  return worker;
}
