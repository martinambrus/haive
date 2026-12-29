import { randomUUID } from 'node:crypto';
import { addOrRefuse, boundedAdd } from '../lib/queue-bounded.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  CONFIG_KEYS,
  configService,
  logger,
  DDEV_CONTROL_JOB_NAMES,
  type DdevControlPayload,
  type DdevControlResult,
} from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { safeErrorDetails, safeErrorMessage, scrubErrorPaths } from '@haive/shared/logger';
import { verifyTaskToken } from '@haive/shared/task-token';
import { HttpError, type AppEnv } from '../context.js';
import { uploadsStorageRoot } from '../lib/uploads.js';
import { readOptionalJsonObject } from '../lib/json-object.js';
import { sandboxBodyLimit } from '../middleware/sandbox-body-limit.js';
import { getDdevControlQueue, getDdevControlQueueEvents } from '../queues.js';

// Sandbox-facing control surface for the ddev-control MCP. The task's AI CLI (via the
// bind-mounted /haive/haive-ddev-mcp.mjs) calls these with a task-scoped Bearer token —
// NOT a user session (the sandbox has none), mirroring /rag. We verify the token,
// extract the taskId it is scoped to, then DELEGATE the actual `ddev` command to the
// worker (docker access is worker-only) and return its output. The token grants control
// only over its own task's runner, so there is no cross-task escalation.

export const ddevControlRoutes = new Hono<AppEnv>();

ddevControlRoutes.use('*', sandboxBodyLimit);

/** Leave room for a pending answer before the MCP fetch's headers deadline
 *  and abort signal. A restart can spend 1,815s on the exec alone, then recover. */
const AWAIT_TIMEOUTS: Record<DdevControlPayload['action'], number> = {
  status: 60_000,
  logs: 140_000,
  restart: 240_000,
};

/** Verify the Bearer token (a 'ddev' task token; a RAG token never opens this) and return the
 *  taskId it is scoped to, or throw 401. */
function taskIdFromBearer(authHeader: string | undefined): string {
  const secret = process.env.CONFIG_ENCRYPTION_KEY;
  if (!secret) throw new HttpError(500, 'server misconfigured: CONFIG_ENCRYPTION_KEY unset');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const verified = token ? verifyTaskToken(token, 'ddev', secret) : null;
  if (!verified) throw new HttpError(401, 'invalid or missing ddev token');
  return verified.taskId;
}

type ControlReply = DdevControlResult | { pending: true; output: string };

/** Enqueue the ddev-control job on the worker and await its result. Gated on the global
 *  kill-switch (defense in depth — the MCP isn't injected when it's off). */
async function runAction(
  taskId: string,
  action: DdevControlPayload['action'],
  extra: { service?: string; tail?: number } = {},
): Promise<ControlReply> {
  const enabled = await configService.getBoolean(CONFIG_KEYS.DDEV_CONTROL_MCP_ENABLED, true);
  if (!enabled) throw new HttpError(403, 'ddev-control is disabled');
  // Simple deduplication holds through completion. BullMQ returns the existing
  // job ID on a duplicate, even if the first request already timed out.
  const restartId = action === 'restart' ? randomUUID() : undefined;
  const job = await addOrRefuse(
    () =>
      getDdevControlQueue().add(
        DDEV_CONTROL_JOB_NAMES.RUN,
        { taskId, action, ...extra } satisfies DdevControlPayload,
        {
          removeOnComplete: true,
          removeOnFail: true,
          ...(restartId ? { jobId: restartId, deduplication: { id: `restart-${taskId}` } } : {}),
        },
      ),
    'DDEV control',
  );
  if (restartId && job.id !== restartId)
    return {
      ok: false,
      output: '',
      error: 'DDEV is already restarting for this task. Check ddev_status.',
    };
  try {
    const result = (await job.waitUntilFinished(
      getDdevControlQueueEvents(),
      AWAIT_TIMEOUTS[action],
    )) as DdevControlResult;
    if (result.ok !== false) return result;
    // A worker can return tool output in either field, including during a rolling upgrade.
    if (action === 'restart') logger.warn({ taskId, jobId: job.id }, 'DDEV restart failed');
    return {
      ok: false,
      output: failureText(result.output),
      ...(result.error ? { error: failureText(result.error) } : {}),
    };
  } catch (error) {
    const details = { taskId, jobId: job.id, action, cause: safeErrorDetails(error) };
    if (action !== 'restart') {
      logger.error(details, 'DDEV control job failed');
      throw new HttpError(500, 'Internal server error');
    }
    // BullMQ 6 uses a plain Error for both cases. Match its entire wait deadline
    // for this job. removeOnFail can erase the state before we see a failure.
    const timeout = `Job wait ${job.name} timed out before finishing, no finish notification arrived after ${AWAIT_TIMEOUTS[action]}ms (id=${job.id})`;
    if (!(error instanceof Error) || error.message !== timeout) {
      logger.warn(details, 'DDEV restart failed');
      throw new HttpError(500, failureText(error));
    }

    // The api's BullMQ connection waits out a Redis outage, so the lookup needs its own deadline.
    const state = await boundedAdd(() => job.getState()).catch(() => 'unknown');
    if (state === 'active' || state === 'waiting' || state === 'delayed') {
      const status = state === 'active' ? 'still running' : 'queued';
      return {
        pending: true,
        output: `DDEV restart is ${status}. Check ddev_status before retrying.`,
      };
    }
    return {
      ok: false,
      error: 'DDEV restart outcome unknown. Check ddev_status before retrying.',
      output: '',
    };
  }
}

function failureText(error: unknown): string {
  // Match the worker's repository mounts so the agent can still locate files inside DDEV.
  return scrubErrorPaths(redactCredentialText(safeErrorMessage(error)), [
    uploadsStorageRoot(),
    process.env.HOST_REPO_ROOT ?? '/host-fs',
  ]);
}

function respond(c: Context<AppEnv>, r: ControlReply) {
  if (!('ok' in r)) return c.json(r, 202);
  return c.json({ ok: r.ok, output: r.output, ...(r.error ? { error: r.error } : {}) });
}

ddevControlRoutes.post('/status', async (c) => {
  const taskId = taskIdFromBearer(c.req.header('Authorization'));
  return respond(c, await runAction(taskId, 'status'));
});

ddevControlRoutes.post('/logs', async (c) => {
  const taskId = taskIdFromBearer(c.req.header('Authorization'));
  const body = z
    .object({ service: z.string().optional(), tail: z.number().optional() })
    .parse(await readOptionalJsonObject(c.req));
  const service = body.service;
  const tail =
    typeof body.tail === 'number' && Number.isInteger(body.tail) && body.tail > 0
      ? Math.min(body.tail, 2000)
      : undefined;
  return respond(c, await runAction(taskId, 'logs', { service, tail }));
});

ddevControlRoutes.post('/restart', async (c) => {
  const taskId = taskIdFromBearer(c.req.header('Authorization'));
  return respond(c, await runAction(taskId, 'restart'));
});
