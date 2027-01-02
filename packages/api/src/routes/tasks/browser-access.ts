import { z } from 'zod';
import { logger, safeErrorDetails } from '@haive/shared/logger';
import {
  canKeepLive,
  isRenameBackup,
  pendingDatabaseRestore,
  discardOnly,
  restoreTarget,
} from '@haive/shared/database-restore';
import { uniqueRunnerName, RUNNER_NAME_COLLISION } from '../../lib/runner-name.js';
import { addOrRefuse, boundedAdd, QueueUnavailableError } from '../../lib/queue-bounded.js';
import { readFile } from 'node:fs/promises';
import { Hono, type Context } from 'hono';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  CONFIG_KEYS,
  configService,
  RUNTIME_ENSURE_JOB_NAMES,
  type RuntimeEnsurePayload,
  type RuntimeEnsureResult,
  type TaskAccessEndpoint,
  type TaskAccessUnavailable,
} from '@haive/shared';
import { ideTarget, ensureIde } from '../../lib/ide-target.js';
import { taskWorkspaceGone } from './_helpers.js';
import { getDb } from '../../db.js';
import { HttpError, type AppEnv } from '../../context.js';
import { getRuntimeEnsureQueue, getRuntimeEnsureQueueEvents } from '../../queues.js';

// Direct browser access: the user opens a task's running app in their OWN browser
// (localhost + *.ddev.site URLs) instead of the VNC pixel stream. The worker
// publishes the runner's port + computes the URLs. These routes can join a
// VNC ensure but leave requesting a desktop to the bridge.
// Auth + task ownership come from the parent taskRoutes
// (requireAuth + userId), mirroring files.ts / steps.ts.

export const browserAccessRoutes = new Hono<AppEnv>();

/** rootCA.pem of the shared DDEV CA, mounted read-only into the api container
 *  (docker-compose.yml). The worker generates it once on boot. */
const DDEV_CA_PATH = process.env.DDEV_CA_PATH || '/var/lib/haive/ddev-ca/rootCA.pem';
/** Bound wait for a runtime cold boot, sized like the VNC ensure so a slow DDEV
 *  start bridges in one shot rather than erroring early. */
const ACCESS_ENSURE_TIMEOUT_MS = 180_000;
/** Wait only for removal and recovery enqueue, never for the cold boot. */
const DDEV_REBUILD_WAIT_MS = 30_000;
// The row's id is the only spelling a queue job id or payload may carry.
async function requireOwnedTask(taskId: string, userId: string) {
  const db = getDb();
  const row = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)),
    columns: { id: true, directAccess: true },
  });
  if (!row) throw new HttpError(404, 'Task not found');
  return row;
}

function bootFailed(c: Context<AppEnv>, reason: string) {
  const unavailable: TaskAccessUnavailable = 'boot-failed';
  return c.json({ enabled: true, accessUrls: [] as TaskAccessEndpoint[], unavailable, reason });
}

// BullMQ keeps the first payload per ID. Links can share a job with DB access,
// but must never absorb a VNC request for a desktop.
const vncJobId = (taskId: string) => `ensure-${taskId}`;
const accessJobId = (taskId: string) => `ensure-access-${taskId}`;
const rebuildJobId = (taskId: string) => `ddev-rebuild-${taskId}`;
const mailpitJobPrefix = (taskId: string) => `mailpit-${taskId}-`;

function isRuntimeJob(taskId: string, id: string): boolean {
  return (
    id === vncJobId(taskId) ||
    id === accessJobId(taskId) ||
    id === rebuildJobId(taskId) ||
    id.startsWith(mailpitJobPrefix(taskId)) ||
    id.startsWith(`ensure-rebuild-${taskId}-`)
  );
}

async function runtimeEnsureInFlight(taskId: string): Promise<boolean> {
  // Read both lists together so a job moving from waiting to active cannot slip
  // between reads. Rebuilds queue a fresh ensure with a unique suffix.
  const ids = await boundedAdd(() =>
    getRuntimeEnsureQueue().getRanges(['waiting', 'active'], 0, -1),
  ).catch((error) => {
    logger.warn({ taskId, error: safeErrorDetails(error) }, 'DDEV runtime lookup failed');
    throw new QueueUnavailableError();
  });
  return ids.some((id) => isRuntimeJob(taskId, id));
}

async function ensureAccess(taskId: string, userId: string): Promise<RuntimeEnsureResult> {
  const job = await boundedAdd(async () => {
    const queue = getRuntimeEnsureQueue();
    const vnc = await queue.getJob(vncJobId(taskId));
    if (vnc) {
      const state = await vnc.getState();
      if (state === 'active' || state === 'waiting') return vnc;
    }
    return queue.add(
      RUNTIME_ENSURE_JOB_NAMES.ENSURE,
      { taskId, userId, needsDesktop: false } satisfies RuntimeEnsurePayload,
      { jobId: accessJobId(taskId), removeOnComplete: true, removeOnFail: true },
    );
  });
  return job.waitUntilFinished(getRuntimeEnsureQueueEvents(), ACCESS_ENSURE_TIMEOUT_MS);
}

/** Direct-access URLs for a task: ensures the runtime is up
 *  and returns the URLs the worker computed
 *  from the live runner. Short-circuits when the feature is off so a disabled
 *  install never cold-boots a runtime just to answer. `pending` (202) means the
 *  ensure is still running, or hit a hiccup worth asking again about — the client should
 *  retry. `unavailable` means no URL can come: the task was not set up to publish to the
 *  user's machine (no ensure job is added), it has no booted app, or the boot threw
 *  (`boot-failed`, with a `reason`). */
browserAccessRoutes.post('/:id/access-urls', async (c) => {
  const userId = c.get('userId');
  const task = await requireOwnedTask(c.req.param('id'), userId);
  const taskId = task.id;

  const enabled = await configService.getBoolean(CONFIG_KEYS.BROWSER_DIRECT_ACCESS, true);
  if (!enabled) return c.json({ enabled: false, accessUrls: [] as TaskAccessEndpoint[] });
  // The runner publishes no port for such a task, so a boot could only answer [].
  if (task.directAccess === false) {
    const unavailable: TaskAccessUnavailable = 'not-published';
    return c.json({ enabled: true, accessUrls: [] as TaskAccessEndpoint[], unavailable });
  }

  try {
    const result = await ensureAccess(taskId, userId);
    if (result?.bootFailure) return bootFailed(c, result.bootFailure.message);
    if (result?.mode === 'none' || result?.mode === 'host') {
      const unavailable: TaskAccessUnavailable = 'no-app';
      return c.json({ enabled: true, accessUrls: [] as TaskAccessEndpoint[], unavailable });
    }
    return c.json({ enabled: true, accessUrls: result?.accessUrls ?? [] });
  } catch {
    return c.json({ enabled: true, accessUrls: [] as TaskAccessEndpoint[], pending: true }, 202);
  }
});

/** The progress line of the running ensure job, for the panels' "starting" state. Read-only. */
browserAccessRoutes.get('/:id/runtime-progress', async (c) => {
  const { id: taskId } = await requireOwnedTask(c.req.param('id'), c.get('userId'));
  let message: string | null = null;
  try {
    // VNC can join a boot started by an access job. Prefer live DDEV
    // output and app-runner phases over either job's initial heartbeat.
    const jobs = await boundedAdd(async () => {
      // Only active jobs publish progress. Filter IDs before reading job data
      // because Mailpit and rebuild recovery each have a per-request suffix.
      const queue = getRuntimeEnsureQueue();
      const ids = await queue.getRanges(['active'], 0, -1);
      return Promise.all(
        ids.filter((id) => isRuntimeJob(taskId, id)).map((id) => queue.getJob(id)),
      );
    });
    for (const job of jobs) {
      const progress: unknown = job?.progress;
      if (typeof progress === 'string' && progress) {
        message = progress.slice(0, 200);
        break;
      }
      if (
        progress &&
        typeof progress === 'object' &&
        'heartbeat' in progress &&
        typeof progress.heartbeat === 'string'
      ) {
        message ??= progress.heartbeat.slice(0, 200);
      }
    }
  } catch {
    // Progress is a hint; an unreachable queue only means there is none to show.
  }
  return c.json({ message });
});

/** Database-access endpoint for a task: the SAME coalesced runtime-ensure handshake as the
 *  browser /access-urls route (shared jobId), but gated on the DB kill-switch — NOT the
 *  browser one — and returns only the `database`-kind endpoints. Decoupled so db access
 *  works even when an admin turned browser access off. `pending` (202) = ensure still
 *  running, or a hiccup worth asking again about; the client retries. `boot-failed` = the
 *  boot threw, with a `reason`. */
browserAccessRoutes.post('/:id/db-access', async (c) => {
  const userId = c.get('userId');
  const { id: taskId } = await requireOwnedTask(c.req.param('id'), userId);

  const enabled = await configService.getBoolean(CONFIG_KEYS.DB_DIRECT_ACCESS, true);
  if (!enabled) return c.json({ enabled: false, accessUrls: [] as TaskAccessEndpoint[] });

  try {
    const result = await ensureAccess(taskId, userId);
    if (result?.bootFailure) return bootFailed(c, result.bootFailure.message);
    const accessUrls = (result?.accessUrls ?? []).filter((e) => e.kind === 'database');
    return c.json({ enabled: true, accessUrls });
  } catch {
    return c.json({ enabled: true, accessUrls: [] as TaskAccessEndpoint[], pending: true }, 202);
  }
});

/** Point the task's in-app (VNC) browser at the DDEV project's Mailpit UI, so the user can
 *  read the mail the app just sent without typing a URL into a pixel stream.
 *
 *  Carries no URL: the worker derives it from the live runner, so this cannot be used to
 *  aim the in-app browser somewhere else. A DISTINCT jobId — reusing either ensure ID would
 *  hand back a running ensure job and the navigate would never happen.
 *
 *  409 means the task has no Mailpit to open (not a DDEV runtime, or the project reports
 *  none); 202 `pending` means the runtime is still coming up and the client should retry.
 *  `boot-failed`, with a `reason`, means the boot threw. */
browserAccessRoutes.post('/:id/open-mailpit', async (c) => {
  const userId = c.get('userId');
  const { id: taskId } = await requireOwnedTask(c.req.param('id'), userId);

  try {
    const job = await boundedAdd(() =>
      getRuntimeEnsureQueue().add(
        RUNTIME_ENSURE_JOB_NAMES.NAVIGATE_MAILPIT,
        { taskId, userId } satisfies RuntimeEnsurePayload,
        {
          jobId: `${mailpitJobPrefix(taskId)}${Date.now()}`,
          removeOnComplete: true,
          removeOnFail: true,
        },
      ),
    );
    const result = (await job.waitUntilFinished(
      getRuntimeEnsureQueueEvents(),
      ACCESS_ENSURE_TIMEOUT_MS,
    )) as RuntimeEnsureResult;
    if (result?.ok) return c.json({ ok: true, url: result.url });
    if (result?.bootFailure) {
      const unavailable: TaskAccessUnavailable = 'boot-failed';
      return c.json({ ok: false, unavailable, reason: result.bootFailure.message });
    }
    return c.json({ ok: false, reason: 'unavailable' }, 409);
  } catch {
    return c.json({ ok: false, pending: true }, 202);
  }
});

const restoreRequest = z
  .object({
    eventId: z.string().uuid(),
    action: z.enum(['restore', 'discard_rename', 'keep_live']),
    confirm: z.literal(true),
  })
  .strict();

browserAccessRoutes.post('/:id/ddev/resolve-restore', async (c) => {
  const db = getDb();
  const userId = c.get('userId');
  const task = await db.query.tasks.findFirst({
    where: and(eq(schema.tasks.id, c.req.param('id')), eq(schema.tasks.userId, userId)),
    columns: {
      id: true,
      userId: true,
      currentStepId: true,
      currentRound: true,
      deadAt: true,
      completedAt: true,
      status: true,
      orchestrationEpoch: true,
    },
  });
  if (!task) throw new HttpError(404, 'Task not found');
  const parsed = restoreRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json(
      {
        ok: false,
        reason: 'invalid_restore_choice',
        error: 'Choose and confirm the current recovery action.',
        retryable: false,
      },
      400,
    );
  const { eventId, action } = parsed.data;
  const taskId = task.id;
  const pending = await pendingDatabaseRestore(db, taskId);
  if (
    !pending ||
    pending.eventId !== eventId ||
    (action === 'keep_live' && !canKeepLive(taskId, pending)) ||
    (action === 'discard_rename' && !isRenameBackup(taskId, pending.snapshot))
  )
    return c.json(
      {
        ok: false,
        reason: 'stale_restore',
        retryable: false,
        error: 'The restore changed. Refresh the task before choosing.',
      },
      409,
    );
  const step = task.currentStepId
    ? await db.query.taskSteps.findFirst({
        where: and(
          eq(schema.taskSteps.taskId, taskId),
          eq(schema.taskSteps.stepId, task.currentStepId),
          eq(schema.taskSteps.round, task.currentRound),
        ),
        columns: {
          id: true,
          stepId: true,
          round: true,
          status: true,
          rerunGeneration: true,
          waitingStartedAt: true,
        },
      })
    : undefined;
  const target = restoreTarget(task, step);
  if (!target || (discardOnly(target.taskStatus) && action !== 'discard_rename'))
    return c.json(
      {
        ok: false,
        reason: 'busy',
        retryable: true,
        error: discardOnly(task.status)
          ? 'Only Discard rename restore is available for an ended task.'
          : 'Recovery needs a failed step or a step waiting for input.',
      },
      409,
    );
  if (action !== 'discard_rename' && (await taskWorkspaceGone(db, taskId, userId)))
    return c.json(
      {
        ok: false,
        reason: 'workspace_gone',
        retryable: false,
        error:
          'The DDEV workspace is no longer at its original path. Restore and Keep the live database cannot run without it. Choose Cancel, or Discard rename restore for a rename backup.',
      },
      409,
    );
  // Startup can replace the restore receipt while the decision waits for the boot turn.
  // An ensure can still queue after this read. The worker rechecks the selected
  // receipt under the exclusive boot turn before dispatching Restore.
  if (action === 'restore' && (await runtimeEnsureInFlight(taskId)))
    return c.json(
      {
        ok: false,
        reason: 'busy',
        retryable: true,
        error: 'The task’s runtime is starting. Wait for startup to finish, then retry Restore.',
      },
      409,
    );
  const job = await addOrRefuse(
    () =>
      getRuntimeEnsureQueue().add(
        RUNTIME_ENSURE_JOB_NAMES.RESOLVE_RESTORE,
        {
          taskId,
          userId,
          restore: { ...target, eventId, action, obligationId: pending.obligationId },
        } satisfies RuntimeEnsurePayload,
        {
          jobId: `resolve-${taskId}-${eventId}-${action}`,
          removeOnComplete: true,
          removeOnFail: true,
        },
      ),
    'DDEV restore decision',
    { taskId },
  );
  try {
    const result = (await job.waitUntilFinished(
      getRuntimeEnsureQueueEvents(),
      DDEV_REBUILD_WAIT_MS,
    )) as RuntimeEnsureResult;
    if (result?.restoreRefusal) {
      const { reason, message, retryable } = result.restoreRefusal;
      return c.json({ ok: false, error: message, reason, retryable }, 409);
    }
    if (result?.ok && result.restoreOutcome)
      return c.json({ ok: true, outcome: result.restoreOutcome });
  } catch {
    // An expired BullMQ wait is not evidence that recovery finished.
  }
  return c.json({ ok: false, pending: true }, 202);
});

/** An explicit destructive rebuild. Ownership is checked before reading activity, and the
 * worker rechecks activity under its runner fence before removing anything. */
browserAccessRoutes.post('/:id/ddev/rebuild', async (c) => {
  const userId = c.get('userId');
  const { id: taskId } = await requireOwnedTask(c.req.param('id'), userId);
  const db = getDb();
  const step = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, taskId),
      inArray(schema.taskSteps.status, ['running', 'waiting_cli']),
    ),
    columns: { id: true },
  });
  const cli = await db.query.cliInvocations.findFirst({
    where: and(
      eq(schema.cliInvocations.taskId, taskId),
      isNotNull(schema.cliInvocations.startedAt),
      isNull(schema.cliInvocations.endedAt),
      isNull(schema.cliInvocations.supersededAt),
    ),
    columns: { id: true },
  });
  // Same shape as the worker's busy refusal, so a client reads one contract.
  if (step || cli)
    return c.json(
      {
        ok: false,
        error: 'The task is busy. Stop its activity before rebuilding DDEV.',
        reason: 'busy',
        retryable: true,
      },
      409,
    );
  const job = await addOrRefuse(
    () =>
      getRuntimeEnsureQueue().add(
        RUNTIME_ENSURE_JOB_NAMES.REBUILD_DDEV,
        { taskId, userId } satisfies RuntimeEnsurePayload,
        { jobId: rebuildJobId(taskId), removeOnComplete: true, removeOnFail: true },
      ),
    'DDEV rebuild',
    { taskId },
  );
  try {
    const result = (await job.waitUntilFinished(
      getRuntimeEnsureQueueEvents(),
      DDEV_REBUILD_WAIT_MS,
    )) as RuntimeEnsureResult;
    if (result?.rebuildRefusal) {
      const { reason, message, retryable } = result.rebuildRefusal;
      return c.json({ ok: false, error: message, reason, retryable }, 409);
    }
    if (result?.rebuildFailure)
      return c.json({ ok: false, error: result.rebuildFailure.message }, 500);
    if (result?.ok) return c.json({ ok: true, removed: result.removed }, 202);
  } catch {
    // Rebuild failures complete with rebuildFailure above. A rejected wait has
    // no known outcome: it may have expired or missed an already removed job.
  }
  return c.json({ ok: false, pending: true }, 202);
});

/** Ensure the task's browser IDE (code-server) is up before the Editor tab loads
 *  it in an iframe. Same coalesced ensure-and-await handshake as the VNC panel
 *  (shared jobId `ensure-ide-<taskId>`). 202 `pending` means the ensure (incl. a
 *  cold image pull) is still running — the client retries. 409 means the IDE can't
 *  start for this task (no editable repo). Short-circuits when the feature is off. */
browserAccessRoutes.post('/:id/ensure-ide', async (c) => {
  const userId = c.get('userId');
  const { id: taskId } = await requireOwnedTask(c.req.param('id'), userId);
  const target = ideTarget(taskId, userId);

  const enabled = await configService.getBoolean(CONFIG_KEYS.IDE_ENABLED, true);
  if (!enabled) return c.json({ enabled: false, ready: false });

  // The editor treats 409 as a read-only workspace and retries 5xx indefinitely.
  if (!(await uniqueRunnerName(taskId))) throw new HttpError(422, RUNNER_NAME_COLLISION);
  try {
    const result = await ensureIde(target);
    if (result?.ok) return c.json({ enabled: true, ready: true });
    return c.json({ enabled: true, ready: false, reason: result?.reason ?? 'unavailable' }, 409);
  } catch {
    return c.json({ enabled: true, ready: false, pending: true }, 202);
  }
});

/** Serve the shared DDEV CA so the user installs it once and trusts every task's
 *  https://<name>.ddev.site. 404 until the worker has generated it. */
browserAccessRoutes.get('/:id/ddev-ca', async (c) => {
  const userId = c.get('userId');
  const taskId = c.req.param('id');
  await requireOwnedTask(taskId, userId);
  let pem: string;
  try {
    pem = await readFile(DDEV_CA_PATH, 'utf8');
  } catch {
    throw new HttpError(404, 'DDEV CA not available yet');
  }
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Type', 'application/x-pem-file');
  c.header('Content-Disposition', 'attachment; filename="haive-ddev-rootCA.pem"');
  c.header('Cache-Control', 'no-store');
  return c.body(pem);
});
