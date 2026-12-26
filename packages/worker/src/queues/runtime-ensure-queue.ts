import { CheckoutUnavailableError, requireCheckoutAccess } from '@haive/shared/checkout-access';
import { withInteractiveCheckout } from '../repo/interactive-checkout.js';
import { randomUUID } from 'node:crypto';
import { safeProcessor } from './safe-processor.js';
import { Queue, Worker, type Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { boundQueryError, safeErrorMessage, scrubErrorPaths } from '@haive/shared/logger';
import {
  ConfigUnavailableError,
  QUEUE_NAMES,
  RUNTIME_ENSURE_JOB_NAMES,
  logger,
  stripAnsi,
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
  DdevRebuildRefusedError,
  ddevMailpitUrls,
  runnerExec,
} from '../sandbox/ddev-runner.js';
import {
  startBrowserDesktop as startAppBrowserDesktop,
  appRunnerAccessUrls,
  appRunnerExec,
} from '../sandbox/app-runner.js';
import { RunnerProbeError } from '../sandbox/runner-probe.js';
import { TaskCancelledError } from '../step-engine/step-definition.js';
import { shellQuote } from '../sandbox/shell-quote.js';

// The worker side of the VNC "ensure runtime" handshake. The api enqueues a job
// here when the live Browser panel opens; the worker brings the task's app +
// headed-browser desktop up (the api cannot — spawning task containers is
// worker-only) and returns once the desktop is reachable, so the api's VNC bridge
// connects to a live desktop instead of silently tearing down a dead one.

const log = logger.child({ module: 'runtime-ensure' });

/** Point the freshly-recovered headed-browser desktop at the app URL — the same
 *  navigate every desktop-start site runs (08a, Gate-2 detect, 99-run-app). The step's
 *  own detect did this once, but a parked step does NOT re-detect (step-runner only
 *  detects when detectOutput is null), so after a worker/host restart this ensure path
 *  is the only thing that brings the desktop back — and without the navigate the VNC
 *  panel bridges to a blank Chrome, leaving the user with no app to test. Best-effort:
 *  runnerExec/appRunnerExec never throw and a non-zero/failed navigate must not fail the
 *  ensure job (it also feeds /access-urls + /db-access); the panel still bridges. */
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
    log.warn({ taskId, err }, 'runtime-ensure browser navigate failed (panel unaffected)');
  }
}

function navigateDesktopToApp(runtime: ServingRuntime, taskId: string): Promise<void> {
  return navigateDesktopTo(runtime, taskId, runtime.url);
}

/** Start the headed desktop the VNC bridge attaches to and point it at the app. The access URLs
 *  do not depend on it, so a failed start is logged and answered as false, never thrown. */
async function bringUpDesktop(runtime: ServingRuntime, taskId: string): Promise<boolean> {
  try {
    if (runtime.mode === 'ddev') await startDdevBrowserDesktop(runtime.handle);
    else if (runtime.mode === 'app-runner') await startAppBrowserDesktop(runtime.handle);
  } catch (err) {
    log.warn({ taskId, err }, 'runtime-ensure browser desktop failed to start');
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

/** Errors that say "not now" instead of "the app does not boot": the job fails and the panels
 *  keep asking. */
function isNotABootFailure(err: unknown): boolean {
  return (
    err instanceof CheckoutUnavailableError ||
    err instanceof ConfigUnavailableError ||
    err instanceof TaskCancelledError ||
    (err as { retryable?: unknown } | null)?.retryable === true ||
    boundQueryError(err) !== undefined
  );
}

/** The text a failed boot is explained with: what the thrower chose, else the stderr of an exec
 *  error, whose message is its whole command line, else the message. */
function bootFailureText(err: unknown): string {
  const { bootSummary, stderr, cmd } = (err ?? {}) as Record<string, unknown>;
  if (typeof bootSummary === 'string') return bootSummary;
  if (typeof stderr === 'string' && stderr.trim()) return stderr;
  if (typeof cmd === 'string') return 'A command failed or timed out without saying why.';
  return safeErrorMessage(err);
}

/** The longest boot failure reason the access panels show, the ellipsis included. */
export const BOOT_FAILURE_REASON_MAX = 200;

/** One line for the access panels, with no credential or host path in it. */
export function bootFailureReason(err: unknown, max = BOOT_FAILURE_REASON_MAX): string {
  // Colour codes go first: one touching a path or a credential would hide it from both filters.
  const redacted = redactCredentialText(stripAnsi(bootFailureText(err)));
  // A `file://` URL and a `:` in front of a path hide it from the scrubber.
  const exposed = redacted.replace(/file:\/\//gi, '').replace(/:(?=\/(?!\/))/g, ': ');
  const clean = scrubErrorPaths(exposed);
  const line = clean
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return 'The app did not start.';
  return line.length > max ? `${line.slice(0, max - 1)}\u2026` : line;
}

/** A boot that threw is answered, not failed: BullMQ would hand the api only a message string.
 *  Anything that is not a failed boot still fails the job. */
function answerFailedBoot(taskId: string, err: unknown): RuntimeEnsureResult {
  if (isNotABootFailure(err)) throw err;
  log.warn({ taskId, err }, 'runtime-ensure: the app failed to boot');
  const bootFailure = { message: bootFailureReason(err) };
  return { ok: false, url: null, mode: 'none', bootFailure };
}

/** Ensure the task's app is serving and its headed-browser desktop is up. Idempotent.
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
  emitProgress?: AppRuntimeCtx['emitProgress'],
): Promise<RuntimeEnsureResult> {
  const db = getDb();
  let runtime: ServingRuntime | null;
  try {
    runtime = await resolveServingRuntime(taskId, emitProgress);
  } catch (err) {
    return answerFailedBoot(taskId, err);
  }
  if (!runtime) return { ok: false, url: null, mode: 'none' };
  // Bring up the headed-browser desktop the VNC bridge attaches to (mirrors 08a),
  // and collect the direct-browser-access URLs from the live runner so the user can
  // open the app in their own browser — a fast alternative to the VNC pixel stream.
  let accessUrls: TaskAccessEndpoint[] = [];
  let desktopUp = true;
  if (runtime.mode === 'ddev') {
    desktopUp = await bringUpDesktop(runtime, taskId);
    accessUrls = await ddevAccessUrls(runtime.handle, taskId);
    // Append the database endpoint when the task opted into db access (gated inside
    // resolveDdevDbAccess on the global DB switch + the per-task flag). Independent of the
    // browser flag, so the /db-access route surfaces it even when browser access is off.
    accessUrls = accessUrls.concat(await resolveDdevDbAccess(db, taskId, runtime.handle));
  } else if (runtime.mode === 'app-runner') {
    desktopUp = await bringUpDesktop(runtime, taskId);
    accessUrls = await appRunnerAccessUrls(taskId, runtime.port);
  }
  // `ok` says there is a desktop to bridge to; the URLs are answered either way.
  const ok = desktopUp && runtime.mode !== 'none';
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
async function navigateDesktopToMailpit(taskId: string): Promise<RuntimeEnsureResult> {
  let runtime: ServingRuntime | null;
  try {
    runtime = await resolveServingRuntime(taskId);
  } catch (err) {
    return answerFailedBoot(taskId, err);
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
          await queue.add(RUNTIME_ENSURE_JOB_NAMES.ENSURE, payload, {
            jobId: `ensure-rebuild-${payload.taskId}-${randomUUID()}`,
            removeOnComplete: true,
            removeOnFail: true,
          });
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
    // for BullMQ's bounded-wait rejection. Keep private diagnostics in the log.
    log.error({ taskId: payload.taskId, err: error }, 'DDEV rebuild failed');
    return {
      ok: false,
      url: null,
      mode: 'ddev',
      rebuildFailure: { message: 'DDEV rebuild failed. Try again; recovery may still be needed.' },
    };
  }
}

export function startRuntimeEnsureWorker(): Worker<RuntimeEnsurePayload, RuntimeEnsureResult> {
  const worker = new Worker<RuntimeEnsurePayload, RuntimeEnsureResult>(
    QUEUE_NAMES.RUNTIME_ENSURE,
    safeProcessor(async (job: Job<RuntimeEnsurePayload>) => {
      const task = await getDb().query.tasks.findFirst({
        where: eq(schema.tasks.id, job.data.taskId),
        columns: { repositoryId: true },
      });
      return withInteractiveCheckout(getDb(), task?.repositoryId, async (check) => {
        await check();
        if (job.name === RUNTIME_ENSURE_JOB_NAMES.REBUILD_DDEV) {
          return rebuildDdevForTask(job.data);
        }
        if (job.name === RUNTIME_ENSURE_JOB_NAMES.NAVIGATE_MAILPIT) {
          return navigateDesktopToMailpit(job.data.taskId);
        }
        if (job.name !== RUNTIME_ENSURE_JOB_NAMES.ENSURE) {
          throw new Error(`Unknown runtime-ensure job: ${job.name}`);
        }
        const result = await ensureRuntimeForTask(job.data.taskId, async (message) => {
          // Callers discard the promise, so a refused write must not surface as a rejection.
          try {
            await job.updateProgress(message);
          } catch (err) {
            log.debug({ taskId: job.data.taskId, err }, 'runtime-ensure progress not written');
          }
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
    }),
    { connection: getBullRedis(), concurrency: 3 },
  );
  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, taskId: job?.data?.taskId, err }, 'runtime-ensure job failed');
  });
  return worker;
}
