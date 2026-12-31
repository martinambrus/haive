import { RestoreChanged } from '../repo/database-restore.js';
import { discardOnly, RESTORE_RESOLUTION_EVENT } from '@haive/shared/database-restore';
import { CheckoutUnavailableError, requireCheckoutAccess } from '@haive/shared/checkout-access';
import { withInteractiveCheckout } from '../repo/interactive-checkout.js';
import { randomUUID } from 'node:crypto';
import { safeProcessor } from './safe-processor.js';
import { Queue, Worker, type Job } from 'bullmq';
import { and, eq, gt, sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  ACCESS_FAILURE_REASON_MAX,
  BOOT_FAILURE_REASON_MAX,
  bootFailureReason,
  bootFailureDetails,
  isNotABootFailure,
  serializeBootError,
} from '../sandbox/boot-failure.js';
export { BOOT_FAILURE_REASON_MAX, bootFailureReason } from '../sandbox/boot-failure.js';
import {
  QUEUE_NAMES,
  RUNTIME_ENSURE_JOB_NAMES,
  logger,
  safeErrorDetails,
  type DdevRebuildRefusal,
  type RuntimeEnsurePayload,
  type RuntimeEnsureResult,
  type TaskAccessEndpoint,
} from '@haive/shared';
import { getDb } from '../db.js';
import { getBullRedis } from '../redis.js';
import {
  classifyRuntime,
  ensureAppServing,
  resolveDdevDbAccess,
  type AppRuntimeCtx,
  type ServingRuntime,
} from '../step-engine/steps/workflow/_app-runtime.js';
import {
  startBrowserDesktop as startDdevBrowserDesktop,
  ddevAccessUrls,
  rebuildDdevRunner,
  resolveDdevRestore,
  DdevRestoreRefused,
  DdevSnapshotRestoreError,
  DdevRebuildRefusedError,
  ddevMailpitUrls,
  runnerExec,
} from '../sandbox/ddev-runner.js';
import {
  startBrowserDesktop as startAppBrowserDesktop,
  appRunnerAccessUrls,
  appRunnerExec,
} from '../sandbox/app-runner.js';
import { RunnerProbeError, RunnerCollisionError } from '../sandbox/runner-probe.js';
import { shellQuote } from '../sandbox/shell-quote.js';

// Access panels and rebuilds only need the app. For VNC the api enqueues a job
// here when the live Browser panel opens; the worker brings the task's app +
// headed-browser desktop up (the api cannot — spawning task containers is
// worker-only) and returns once the desktop is reachable, so the api's VNC bridge
// connects to a live desktop instead of silently tearing down a dead one.

const log = logger.child({ module: 'runtime-ensure' });

const bootLog = logger.child(
  { module: 'runtime-ensure' },
  { serializers: { err: serializeBootError } },
);

/** Point the freshly-recovered headed-browser desktop at the app URL — the same
 *  navigate every desktop-start site runs (08a, Gate-2 detect, 99-run-app). The step's
 *  own detect did this once, but a parked step does NOT re-detect (step-runner only
 *  detects when detectOutput is null), so after a worker/host restart this ensure path
 *  is the only thing that brings the desktop back — and without the navigate the VNC
 *  panel bridges to a blank Chrome, leaving the user with no app to test. Best-effort:
 *  runnerExec/appRunnerExec never throw and a non-zero/failed navigate must not fail the
 *  ensure job; the panel still bridges. */
async function navigateDesktopTo(
  runtime: ServingRuntime,
  taskId: string,
  url: string | null,
): Promise<void> {
  if (runtime.mode !== 'ddev' && runtime.mode !== 'app-runner') return;
  if (!url) return;
  try {
    const r =
      runtime.mode === 'ddev'
        ? await runnerExec(
            runtime.handle,
            `node /opt/browser-probe-connect.js ${shellQuote(url)}`,
            {
              timeoutMs: 30_000,
            },
          )
        : await appRunnerExec(
            runtime.handle,
            `node /opt/browser/browser-probe-connect.js ${shellQuote(url)}`,
            { timeoutMs: 30_000 },
          );
    if (r.exitCode !== 0)
      log.warn({ taskId, url }, 'runtime-ensure browser navigate returned non-zero');
  } catch (err) {
    log.warn(
      { taskId, cause: safeErrorDetails(err) },
      'runtime-ensure browser navigate failed (panel unaffected)',
    );
  }
}

function navigateDesktopToApp(runtime: ServingRuntime, taskId: string): Promise<void> {
  return navigateDesktopTo(runtime, taskId, runtime.url);
}

/** Start the headed desktop the VNC bridge attaches to and point it at the app. The access URLs
 *  do not depend on it, so a failed start is logged and answered as false, never thrown. */
async function bringUpDesktop(runtime: ServingRuntime, taskId: string): Promise<boolean> {
  if (runtime.mode !== 'ddev' && runtime.mode !== 'app-runner') return false;
  try {
    if (runtime.mode === 'ddev') await startDdevBrowserDesktop(runtime.handle);
    else await startAppBrowserDesktop(runtime.handle);
  } catch (err) {
    log.warn(
      {
        taskId,
        container: runtime.handle.container,
        reason: 'desktop_start_failed',
        cause: safeErrorDetails(err),
      },
      'runtime-ensure browser desktop failed to start',
    );
    return false;
  }
  await navigateDesktopToApp(runtime, taskId);
  return true;
}

/** Resolve the same repository context for classification and ordinary serving recovery.
 *  Merely reading this context never starts a runtime. */
async function runtimeContext(
  taskId: string,
  emitProgress?: AppRuntimeCtx['emitProgress'],
): Promise<AppRuntimeCtx | null> {
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true },
  });
  if (!task?.repositoryId) return null;
  await requireCheckoutAccess(db, task.repositoryId, { mode: 'read' });
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId),
    columns: { storagePath: true, localPath: true },
  });
  const repoPath = repo?.storagePath ?? repo?.localPath ?? null;
  if (!repoPath) return null;
  const ctx: AppRuntimeCtx = { db, taskId, repoPath, logger: log, emitProgress };
  return ctx;
}

async function resolveServingRuntime(
  taskId: string,
  emitProgress?: AppRuntimeCtx['emitProgress'],
): Promise<ServingRuntime | null> {
  const ctx = await runtimeContext(taskId, emitProgress);
  return ctx ? ensureAppServing(ctx) : null;
}

/** A boot that threw is answered, not failed: BullMQ would hand the api only a message string.
 *  Anything that is not a failed boot still fails the job. */
function answerFailedBoot(taskId: string, err: unknown, maxBytes: number): RuntimeEnsureResult {
  if (isNotABootFailure(err)) throw err;
  const bootFailure = { message: bootFailureReason(err, maxBytes) };
  bootLog.warn(
    { taskId, ...bootFailureDetails(err), err },
    'runtime-ensure: the app failed to boot',
  );
  return { ok: false, url: null, mode: 'none', bootFailure };
}

/** Ensure the task's app is serving and, for VNC, its desktop is up. Idempotent.
 *
 *  Every caller is USER-INITIATED (the browser-vnc bridge, direct-browser-access,
 *  db-access) — someone is actively viewing the task and waiting on the runtime — so a
 *  FAILED task is brought up on demand, which is the whole point of keeping a failed
 *  task's browser panel for debugging (tasks/[id]/page.tsx). It is intentionally NOT
 *  gated on task status: a dead task cold-booting a runner nobody watches is prevented by
 *  the runtime reaper, whose grace is anchored to the task's failure time — a long-failed
 *  task's runner is reclaimed on the next sweep, so it cannot squat a slot. */
export async function ensureRuntimeForTask(
  taskId: string,
  {
    needsDesktop = true,
    emitProgress,
  }: {
    needsDesktop?: boolean;
    emitProgress?: AppRuntimeCtx['emitProgress'];
  } = {},
): Promise<RuntimeEnsureResult> {
  const db = getDb();
  let runtime: ServingRuntime | null;
  try {
    runtime = await resolveServingRuntime(taskId, emitProgress);
  } catch (err) {
    return answerFailedBoot(
      taskId,
      err,
      needsDesktop ? BOOT_FAILURE_REASON_MAX : ACCESS_FAILURE_REASON_MAX,
    );
  }
  if (!runtime) return { ok: false, url: null, mode: 'none' };
  // Only VNC needs a desktop. A request for links must also leave a live browser on its page.
  const ok =
    needsDesktop &&
    (runtime.mode === 'ddev' || runtime.mode === 'app-runner') &&
    (await bringUpDesktop(runtime, taskId));
  let accessUrls: TaskAccessEndpoint[] = [];
  if (runtime.mode === 'ddev') {
    accessUrls = await ddevAccessUrls(runtime.handle, taskId);
    // Append the database endpoint when the task opted into db access (gated inside
    // resolveDdevDbAccess on the global DB switch + the per-task flag). Independent of the
    // browser flag, so the /db-access route surfaces it even when browser access is off.
    accessUrls = accessUrls.concat(await resolveDdevDbAccess(db, taskId, runtime.handle));
  } else if (runtime.mode === 'app-runner') {
    accessUrls = await appRunnerAccessUrls(taskId, runtime.port);
  }
  // `ok` says there is a desktop to bridge to; the URLs are answered either way.
  return { ok, url: runtime.url, mode: runtime.mode, accessUrls };
}

/** Point the task's headed-browser desktop at the DDEV project's Mailpit UI, so the human
 *  reads the mail the app just sent without leaving the in-app browser.
 *
 *  The URL is resolved HERE rather than carried on the job, exactly like `runtime.url`: the
 *  route then cannot be used to aim the in-app browser at an arbitrary address.
 *
 *  HTTP rather than HTTPS deliberately. The traffic never leaves the runner, and while curl
 *  inside the runner trusts the mkcert cert from the system store, Chromium keeps its own —
 *  an interstitial here would land the user on a warning page instead of their mailbox.
 *
 *  DDEV only: an app-runner task has no Mailpit, and says so rather than navigating. */
async function navigateDesktopToMailpit(
  taskId: string,
  emitProgress: AppRuntimeCtx['emitProgress'],
): Promise<RuntimeEnsureResult> {
  let runtime: ServingRuntime | null;
  try {
    runtime = await resolveServingRuntime(taskId, emitProgress);
  } catch (err) {
    return answerFailedBoot(taskId, err, ACCESS_FAILURE_REASON_MAX);
  }
  if (!runtime) return { ok: false, url: null, mode: 'none' };
  if (runtime.mode !== 'ddev') return { ok: false, url: null, mode: runtime.mode };
  // The desktop may not be up yet (a cold runner, or one whose Chromium was reaped after
  // Gate 2 approval) — bring it up first, or the navigate has nothing to drive.
  await startDdevBrowserDesktop(runtime.handle);
  const mailpit = await ddevMailpitUrls(runtime.handle);
  if (!mailpit) return { ok: false, url: null, mode: runtime.mode };
  await navigateDesktopTo(runtime, taskId, mailpit.http);
  return { ok: true, url: mailpit.http, mode: runtime.mode };
}

function refuseDdevRebuild(
  taskId: string,
  mode: RuntimeEnsureResult['mode'],
  refusal: DdevRebuildRefusal,
): RuntimeEnsureResult {
  log.info({ taskId, reason: refusal.reason }, 'DDEV rebuild refused');
  return { ok: false, url: null, mode, rebuildRefusal: refusal };
}

/** The checkout is not open to a runtime job right now. Nothing has been touched when this answers,
 *  so it is retryable. */
function refuseUnavailableCheckout(
  taskId: string,
  error: CheckoutUnavailableError,
): RuntimeEnsureResult {
  return refuseDdevRebuild(taskId, 'none', {
    reason: 'checkout-unavailable',
    message: error.message,
    retryable: true,
  });
}

/** Removal is followed by the normal ensure job, which owns admission, wiring and
 * snapshot recovery. A fresh ID prevents coalescing into an older ensure that
 * already resolved its handle before this removal. */
export async function rebuildDdevForTask(
  payload: RuntimeEnsurePayload,
  jobId?: string,
): Promise<RuntimeEnsureResult> {
  // Set right before the removal path starts: a checkout refusal raised by the first reads is a
  // refusal, but once the rebuild has started a removal may have happened, so a failure stays one.
  let rebuildStarted = false;
  try {
    const ctx = await runtimeContext(payload.taskId);
    if (!ctx)
      return refuseDdevRebuild(payload.taskId, 'none', {
        reason: 'no-ddev',
        message: 'No DDEV workspace for this task.',
        retryable: false,
      });
    const spec = await classifyRuntime(ctx);
    if (spec.mode !== 'ddev' || !spec.repoSubpath)
      return refuseDdevRebuild(payload.taskId, 'none', {
        reason: 'no-ddev',
        message: 'This task has no DDEV runtime.',
        retryable: false,
      });
    rebuildStarted = true;
    const { removed } = await rebuildDdevRunner(
      payload.taskId,
      spec.repoSubpath,
      payload.userId,
      async () => {
        const queue = new Queue<RuntimeEnsurePayload>(QUEUE_NAMES.RUNTIME_ENSURE, {
          connection: getBullRedis(),
        });
        try {
          await queue.add(
            RUNTIME_ENSURE_JOB_NAMES.ENSURE,
            { ...payload, needsDesktop: false },
            {
              jobId: `ensure-rebuild-${payload.taskId}-${randomUUID()}`,
              removeOnComplete: true,
              removeOnFail: true,
            },
          );
        } finally {
          await queue.close();
        }
      },
    );
    return { ok: true, url: null, mode: 'ddev', removed };
  } catch (error) {
    if (error instanceof CheckoutUnavailableError && !rebuildStarted)
      return refuseUnavailableCheckout(payload.taskId, error);
    if (error instanceof DdevRebuildRefusedError)
      return refuseDdevRebuild(payload.taskId, 'ddev', error.refusal);
    if (error instanceof RunnerProbeError)
      return refuseDdevRebuild(payload.taskId, 'ddev', {
        reason: 'probe-unknown',
        message: error.message,
        retryable: true,
      });
    // Complete with a typed outcome so the API cannot mistake a finished failure
    // for BullMQ's bounded-wait rejection. The log needs only the error class and code.
    log.error({ taskId: payload.taskId, cause: safeErrorDetails(error) }, 'DDEV rebuild failed');
    // The API can stop waiting before removal ends, and BullMQ discards the result.
    const reason = bootFailureReason(error, ACCESS_FAILURE_REASON_MAX);
    await recordRuntimeFailure(payload.taskId, jobId, `DDEV rebuild failed. ${reason}`);
    return {
      ok: false,
      url: null,
      mode: 'ddev',
      rebuildFailure: {
        message: `DDEV rebuild failed. ${reason}\nTry again. Recovery may still be needed.`,
      },
    };
  }
}

// Runtime admission lets waiters boot over budget after its timeout. Keep
// at most three ensures waiting here, even when both panels ask for a boot.
const RUNTIME_ENSURE_CONCURRENCY = 3;

async function runtimeRepositoryId(taskId: string) {
  const task = await getDb().query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true },
  });
  return task?.repositoryId;
}

async function resolveForTask(payload: RuntimeEnsurePayload): Promise<RuntimeEnsureResult> {
  const choice = payload.restore;
  if (
    !choice ||
    choice.taskId !== payload.taskId ||
    choice.userId !== payload.userId ||
    !['restore', 'discard_rename', 'keep_live'].includes(choice.action)
  )
    throw new RestoreChanged();
  // Only the optional observation needs a checkout for Discard. Never
  // classify a workspace outside the barrier or bypass it for Restore.
  const discard = choice.action === 'discard_rename';
  const unverified = () => resolveDdevRestore(choice, null, async () => {});
  const resolve = async () => {
    if (discard && discardOnly(choice.taskStatus)) return unverified();
    const repositoryId = await runtimeRepositoryId(payload.taskId);
    try {
      return await withInteractiveCheckout(getDb(), repositoryId, async (check) => {
        const ctx = discardOnly(choice.taskStatus) ? null : await runtimeContext(choice.taskId);
        const workspace = ctx ? await classifyRuntime(ctx) : null;
        const subpath = workspace?.mode === 'ddev' ? workspace.repoSubpath : null;
        if (!discard && !subpath) return null;
        return resolveDdevRestore(choice, subpath, check);
      });
    } catch (error) {
      if (discard && error instanceof CheckoutUnavailableError) return unverified();
      throw error;
    }
  };
  const restoreOutcome = await resolve();
  if (!restoreOutcome)
    return {
      ok: false,
      mode: 'none',
      url: null,
      restoreRefusal: {
        reason: 'no-ddev',
        message: 'No DDEV workspace. Repair the project configuration first.',
        retryable: true,
      },
    };
  return { ok: true, mode: 'ddev', url: null, restoreOutcome };
}

// Fixed wording per code: the error's own message can carry runner output.
function snapshotRestoreText({ code }: DdevSnapshotRestoreError): string {
  if (typeof code === 'number')
    return 'The DDEV snapshot restore command failed. The backup was kept. Check the DDEV logs and retry recovery.';
  if (code === 'restore_unverified')
    return "The DDEV snapshot restore ran, but the database is still empty or its tables could not be checked. The backup was kept and the restore is still owed. Check the project's database dump and retry recovery.";
  // Only the pinned backup override's configuration check refuses without a code.
  if (code === undefined)
    return 'DDEV could not confirm the database type and version before the restore, so nothing was restored. The backup was kept. Check the DDEV configuration and retry recovery.';
  return 'Haive stopped before running the DDEV snapshot restore, so nothing was restored. The backup was kept. Retry recovery.';
}

function restoreFailure(taskId: string, error: unknown): RuntimeEnsureResult {
  const refusal = (
    reason: NonNullable<RuntimeEnsureResult['restoreRefusal']>['reason'],
    message: string,
    retryable = true,
  ): RuntimeEnsureResult => ({
    ok: false,
    mode: 'ddev',
    url: null,
    restoreRefusal: { reason, message, retryable },
  });
  if (error instanceof RestoreChanged) return refusal(error.code, error.message, false);
  if (error instanceof CheckoutUnavailableError)
    return refusal('checkout-unavailable', error.message);
  if (error instanceof DdevRestoreRefused)
    return refusal(error.reason, error.message, error.reason !== 'foreign-runner');
  if (error instanceof DdevSnapshotRestoreError)
    return refusal('restore_failed', snapshotRestoreText(error));
  if (error instanceof RunnerProbeError) return refusal('probe-unknown', error.message);
  if (error instanceof RunnerCollisionError)
    return refusal('foreign-runner', 'The runner belongs to another task.', false);
  log.warn({ taskId, cause: safeErrorDetails(error) }, 'DDEV recovery failed');
  return refusal(
    'restore_failed',
    'Could not finish database recovery. Check DDEV and refresh the task before retrying.',
  );
}

// A job queued before obligation ids travelled names only its receipt, which
// can be a retry. Read the obligation from it so the task finds the refusal.
async function obligationOf(taskId: string, restore: RuntimeEnsurePayload['restore']) {
  if (restore?.obligationId || !restore?.eventId) return restore?.obligationId ?? restore?.eventId;
  try {
    const receipt = await getDb().query.taskEvents.findFirst({
      where: and(eq(schema.taskEvents.id, restore.eventId), eq(schema.taskEvents.taskId, taskId)),
      columns: { payload: true },
    });
    const id = (receipt?.payload as { obligationId?: unknown } | null | undefined)?.obligationId;
    return typeof id === 'string' && id ? id : restore.eventId;
  } catch {
    return restore.eventId;
  }
}

async function resolveAndRecord(payload: RuntimeEnsurePayload) {
  const { taskId, restore } = payload;
  const result = await resolveForTask(payload).catch((error: unknown) =>
    restoreFailure(taskId, error),
  );
  const refusal = result.restoreRefusal;
  const ids = {
    restoreEventId: restore?.eventId,
    obligationId: await obligationOf(taskId, restore),
  };
  // The HTTP waiter can expire long before a snapshot finishes. Persist only
  // structural results, never a runner message or the contents of an exception.
  try {
    await getDb()
      .insert(schema.taskEvents)
      .values({
        taskId,
        eventType: RESTORE_RESOLUTION_EVENT,
        payload: {
          action: restore?.action,
          ...ids,
          ...(refusal
            ? { reason: refusal.reason, retryable: refusal.retryable }
            : { outcome: result.restoreOutcome }),
        },
      });
  } catch (error) {
    // History is written after settlement. Failing the job would turn a known result into pending.
    log.error(
      {
        taskId,
        ...ids,
        ...(refusal && { reason: refusal.reason }),
        cause: safeErrorDetails(error),
      },
      'Failed to record DDEV restore resolution',
    );
  }
  return result;
}

/** Records a failed job in Activity. It runs inside `safeProcessor`, because the error that
 *  wrapper hands BullMQ has lost the structure that tells a "not now" error from a failure. */
async function recordFailedJob<R>(
  job: Job<RuntimeEnsurePayload>,
  run: () => Promise<R>,
): Promise<R> {
  try {
    return await run();
  } catch (err) {
    const taskId = job.data?.taskId;
    if (taskId) {
      const reason = bootFailureReason(err, ACCESS_FAILURE_REASON_MAX);
      // Repository lookup and checkout admission can fail before the rebuild handler runs.
      if (job.name === RUNTIME_ENSURE_JOB_NAMES.REBUILD_DDEV)
        await recordRuntimeFailure(taskId, job.id, `DDEV rebuild failed. ${reason}`);
      // An error after the boot (the desktop start for Open Mailpit) is no diagnosis the
      // panels receive. A "not now" error is retried by the panel and records nothing.
      else if (!isNotABootFailure(err)) await recordRuntimeFailure(taskId, job.id, reason);
    }
    throw err;
  }
}

async function recordRuntimeFailure(taskId: string, jobId: string | undefined, message: string) {
  // The panels can finish concurrent jobs for one task. Serialize the check
  // and insert across workers so a burst leaves one readable Activity entry.
  const { tasks, taskEvents } = schema;
  const eventType = 'runtime.ensure.failed';
  try {
    await getDb().transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for('no key update');
      const recent = await tx.query.taskEvents.findFirst({
        where: and(
          eq(taskEvents.taskId, taskId),
          eq(taskEvents.eventType, eventType),
          sql`${taskEvents.payload}->>'message' = ${message}`,
          gt(taskEvents.createdAt, sql`now() - interval '1 minute'`),
        ),
        columns: { id: true },
      });
      if (!recent)
        await tx.insert(taskEvents).values({ taskId, eventType, payload: { jobId, message } });
    });
  } catch (error) {
    log.warn(
      { jobId, taskId, cause: safeErrorDetails(error) },
      'Could not record runtime-ensure failure',
    );
  }
}

export function startRuntimeEnsureWorker(
  concurrency = RUNTIME_ENSURE_CONCURRENCY,
): Worker<RuntimeEnsurePayload, RuntimeEnsureResult> {
  const worker = new Worker<RuntimeEnsurePayload, RuntimeEnsureResult>(
    QUEUE_NAMES.RUNTIME_ENSURE,
    safeProcessor(async (job: Job<RuntimeEnsurePayload>) =>
      recordFailedJob(job, async () => {
        if (job.name === RUNTIME_ENSURE_JOB_NAMES.RESOLVE_RESTORE)
          return resolveAndRecord(job.data);
        const repositoryId = await runtimeRepositoryId(job.data.taskId);
        const result = await withInteractiveCheckout(getDb(), repositoryId, async (check) => {
          await check();
          const emitProgress: AppRuntimeCtx['emitProgress'] = async (message, kind) => {
            // Callers discard the promise, so a refused write must not surface as a rejection.
            try {
              await job.updateProgress(kind === 'heartbeat' ? { heartbeat: message } : message);
            } catch (err) {
              log.debug(
                { taskId: job.data.taskId, cause: safeErrorDetails(err) },
                'runtime-ensure progress not written',
              );
            }
          };
          if (job.name === RUNTIME_ENSURE_JOB_NAMES.REBUILD_DDEV) {
            void emitProgress('Rebuilding the DDEV environment…');
            return rebuildDdevForTask(job.data, job.id);
          }
          if (job.name === RUNTIME_ENSURE_JOB_NAMES.NAVIGATE_MAILPIT) {
            return navigateDesktopToMailpit(job.data.taskId, emitProgress);
          }
          if (job.name !== RUNTIME_ENSURE_JOB_NAMES.ENSURE) {
            throw new Error(`Unknown runtime-ensure job: ${job.name}`);
          }
          const result = await ensureRuntimeForTask(job.data.taskId, {
            needsDesktop: job.data.needsDesktop,
            emitProgress,
          });
          await check();
          return result;
        }).catch((error: unknown) => {
          // BullMQ hands the api a failed job as a message string, never its class, so the api could
          // only mistake this refusal of an explicit rebuild for an outcome-unknown wait. It comes
          // from the opens' checks, before anything is removed, and completes as a typed result.
          if (
            job.name === RUNTIME_ENSURE_JOB_NAMES.REBUILD_DDEV &&
            error instanceof CheckoutUnavailableError
          )
            return refuseUnavailableCheckout(job.data.taskId, error);
          throw error;
        });
        // Only a finished boot returns a diagnosis. A rejected wait can mean
        // the checkout or runner is temporarily busy and the panel will retry.
        if (result.bootFailure)
          await recordRuntimeFailure(job.data.taskId, job.id, result.bootFailure.message);
        return result;
      }),
    ),
    { connection: getBullRedis(), concurrency },
  );
  worker.on('failed', async (job, err) => {
    const jobId = job?.id;
    const taskId = job?.data?.taskId;
    log.warn({ jobId, taskId, cause: safeErrorDetails(err) }, 'runtime-ensure job failed');
  });
  return worker;
}
