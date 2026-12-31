import { withToolOutput } from '../../../tool-output-error.js';
import { createCredentialLineRedactor, redactCredentialText } from '@haive/shared/credential-scan';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPathContainmentError, readTextNoFollow } from '@haive/shared/fs-safe';
import { splitRepoSubpath, workspaceAnchor } from '../../../repo/worktree-paths.js';
import { eq } from 'drizzle-orm';
import {
  logger,
  stripAnsi,
  ideRunnerName,
  CONFIG_KEYS,
  configService,
  type TaskAccessEndpoint,
} from '@haive/shared';
import { schema, type Database } from '@haive/database';
import { resolveDdevWorkspace, loadAppBootOutput } from './_task-meta.js';
import { getTaskEnvTemplate } from '../env-replicate/_shared.js';
import { ddevUrlFromConfigText, parseDdevConfig } from '../_ddev-config.js';
import {
  DdevRestoreRefused,
  ensureDdevStarted,
  ensureDdevXdebug,
  ensureDdevDbForward,
  ddevDbAccess,
  ddevPrimaryUrl,
  type DdevLineSink,
  type DdevRunnerHandle,
} from '../../../sandbox/ddev-runner.js';
import {
  ensureAppRunnerStarted,
  launchAppInRunner,
  installInRunner,
  isInstalledInRunner,
  waitForPortInRunner,
  withAppRunnerTurn,
  type AppRunnerHandle,
} from '../../../sandbox/app-runner.js';
import {
  appOutputFailureReason,
  runnerFailureDetails,
  scrubBootOutput,
} from '../../../sandbox/boot-failure.js';
import { rethrowRelaunchFailure } from '../../../sandbox/app-relaunch-error.js';
import { RuntimeSlotAbortedError } from '../../../sandbox/runtime-admission.js';
import { DdevBootAbortedError } from '../../../sandbox/ddev-boot-cancellation.js';
import { checkDdevHealthcheckConfig } from '../../../sandbox/ddev-healthcheck-guard.js';
import { checkDdevBuildInputs, ddevGuardFailure } from '../../../sandbox/ddev-build-guard.js';
import { checkDdevNginxIncludes } from '../../../sandbox/ddev-nginx-include-guard.js';
import { checkDdevWebEntrypoints } from '../../../sandbox/ddev-entrypoint-guard.js';
import { checkDdevConfigYaml } from '../../../sandbox/ddev-config-yaml-guard.js';
import { RUNNER_FENCE_WAIT_MS, type RemovalGuard } from '../../../sandbox/runner-activity.js';
import { TaskCancelledError } from '../../step-definition.js';

// The single "is the app actually serving, and at what URL" primitive. Browser
// testing (08a), the live VNC view, and any later runtime consumer all need the
// app reachable — but a worker-process reload, a Docker daemon restart, a host
// reboot, or the runner reaper can leave it down by the time they run. Detecting
// the runtime mode and re-establishing it is solved here once, instead of three
// half-broken ways. Crash-recovery friendly: classification reads persisted rows
// (env-template, 01a-app-boot output, the worktree's .ddev/config.yaml), so it
// works after a total restart with no in-memory state.

/** The subset of StepContext this module needs. Narrowed so non-step callers
 *  (e.g. the VNC ensure path) can drive it without a full StepContext. The logger
 *  is structural (just the log methods) so a fresh `logger.child()` and a
 *  StepContext's logger both satisfy it — pino's custom-level generics make
 *  `ReturnType<typeof logger.child>` reject a freshly-created child otherwise. */
export interface AppRuntimeCtx {
  db: Database;
  taskId: string;
  repoPath: string;
  logger: Pick<typeof logger, 'info' | 'warn' | 'error' | 'debug'>;
  emitProgress?(message: string, kind?: 'heartbeat'): Promise<void>;
  /** Throws TaskCancelledError when the task was stopped/cancelled. A StepContext supplies
   *  it directly; a non-step caller (runtime-ensure job) omits it. Threaded so a bring-up
   *  that blocked in the admission gate does not resume and clobber a Stopped step's state
   *  once a slot frees. */
  throwIfCancelled?(): void;
  /** Throw when the DDEV config exists but cannot be read (EIO, EMFILE, a directory), rather than
   *  answer "not DDEV". A caller that would otherwise admit work on that answer sets it. */
  strictConfigRead?: boolean;
  /** Aborts when the task is stopped/cancelled, so the admission gate can drop the wait
   *  immediately instead of holding a scarce slot until its 8-minute timeout. */
  signal?: AbortSignal;
}

export type RuntimeMode = 'ddev' | 'app-runner' | 'host' | 'none';

/** A guaranteed-serving runtime plus the handle callers exec into (probe, browser
 *  desktop). `host` carries no handle (the legacy on-worker boot); `none` means no
 *  runtime is recorded for the task. */
export type ServingRuntime =
  | { mode: 'ddev'; url: string; handle: DdevRunnerHandle }
  | { mode: 'app-runner'; url: string; handle: AppRunnerHandle; port: number | null }
  | { mode: 'host'; url: string }
  | { mode: 'none'; url: null };

interface RuntimeSpec {
  mode: RuntimeMode;
  repoSubpath: string | null;
  envImageTag: string | null;
  bootCommand: string | null;
  installCommand: string | null;
  port: number | null;
  /** URL known WITHOUT booting: config-derived (DDEV) or persisted (app-runner/host). */
  knownUrl: string | null;
  workspace: string | null;
}

function progressText(s: string): string {
  return redactCredentialText(stripAnsi(s).trim());
}

/** The project's `.ddev/config.yaml`, split for the anchored walk. The workspace is a WORKTREE — the
 *  tree the sandbox mounts read-write — so it can never be the anchor; same split `01c-ddev-env` and
 *  `07c-ddev-reconcile` make for this very file. */
function ddevConfigRef(workspace: string): { anchor: string; rel: string } {
  const { anchor, prefix } = workspaceAnchor(workspace);
  return { anchor, rel: `${prefix}.ddev/config.yaml` };
}

/** A linked config is refused as "not DDEV" in both modes, as 01c and 07c refuse it; only an
 *  unreadable one throws, and only when strict. */
async function readDdevConfig(
  ref: { anchor: string; rel: string },
  strict: boolean | undefined,
): Promise<string | null> {
  if (!strict) return readTextNoFollow(ref.anchor, ref.rel);
  try {
    return await readTextNoFollow(ref.anchor, ref.rel, { strict: true });
  } catch (err) {
    if (isPathContainmentError(err) && err.reason !== 'invalid-path') return null;
    throw err;
  }
}

/** Classify the task's runtime from persisted state, without starting anything.
 *  DDEV wins whenever the active worktree carries a `.ddev/config.yaml` (mirrors
 *  08a/Gate-2). Otherwise the 01a-app-boot row decides containerized app-runner
 *  vs legacy host. `knownUrl` is the best-effort URL resolvable without a boot. */
export async function classifyRuntime(ctx: AppRuntimeCtx): Promise<RuntimeSpec> {
  const base: RuntimeSpec = {
    mode: 'none',
    repoSubpath: null,
    envImageTag: null,
    bootCommand: null,
    installCommand: null,
    port: null,
    knownUrl: null,
    workspace: null,
  };

  const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
  // One read decides both questions the probe-then-read pair asked: a config that is absent,
  // unreadable or refused answers `null`, and only a config that was READ puts the task in ddev mode.
  // A linked `.ddev/config.yaml` therefore no longer selects that mode, matching 01c and 07c.
  const cfgRef = ws ? ddevConfigRef(ws.workspace) : null;
  const cfgText = cfgRef ? await readDdevConfig(cfgRef, ctx.strictConfigRead) : null;
  if (ws && cfgText !== null) {
    const text = cfgText;
    return {
      ...base,
      mode: 'ddev',
      repoSubpath: ws.repoSubpath,
      workspace: ws.workspace,
      knownUrl: text ? ddevUrlFromConfigText(text) : null,
    };
  }

  const boot = await loadAppBootOutput(ctx.db, ctx.taskId);
  if (!boot || !boot.booted || boot.skipped) return base;

  if (boot.containerized && boot.runtimeContainer) {
    const envTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    return {
      ...base,
      mode: 'app-runner',
      repoSubpath: ws?.repoSubpath ?? null,
      envImageTag: envTemplate?.imageTag ?? null,
      bootCommand: boot.bootCommand ?? null,
      installCommand: boot.installCommand ?? null,
      port: boot.port ?? null,
      knownUrl: boot.appUrl ?? (boot.port ? `http://localhost:${boot.port}` : null),
      workspace: ws?.workspace ?? null,
    };
  }

  return {
    ...base,
    mode: 'host',
    bootCommand: boot.bootCommand ?? null,
    knownUrl: boot.appUrl ?? null,
  };
}

/** Which pooled runner (if any) a step that goes through ensureAppServing will actually spawn
 *  for this classification. `host` is the legacy on-worker boot and `none` is no runtime at all
 *  — neither occupies a runtime-pool slot, so a step resolving to null must not queue for one.
 *  Exhaustive switch on purpose: a new RuntimeMode has to declare its weight class here rather
 *  than defaulting to "ungated". */
export function admissionKindFromRuntimeMode(mode: RuntimeMode): 'ddev' | 'app' | null {
  switch (mode) {
    case 'ddev':
      return 'ddev';
    case 'app-runner':
      return 'app';
    case 'host':
    case 'none':
      return null;
  }
}

/** Ensure the task's app is up and serving, returning the authoritative URL plus
 *  the runtime handle. Idempotent; safe to call from any step's apply/prepare or a
 *  worker job. DDEV: boots the runner (ensureDdevStarted throws on failure) and
 *  resolves the live primary_url. app-runner: brings the container back AND
 *  relaunches the dev server when a cold restart killed it (the container alone
 *  does not restart the process). A silent relaunch is a boot failure, so callers
 *  cannot fall back to a recorded URL. An HTTP error still answers and must reach
 *  the runtime smoke for its own verdict. host: best-effort URL only (no relaunch). */
export async function ensureAppServing(
  ctx: AppRuntimeCtx,
  // Classification and runner acquisition only, never URL lookup, probing or relaunch.
  onAcquisitionError?: (err: unknown) => never,
): Promise<ServingRuntime> {
  try {
    const runtime = await ensureAppServingInner(ctx, onAcquisitionError);
    // Every branch still awaits after its own checks (the DDEV URL lookup takes up to 30 s), so the
    // runtime reaches the caller only while the task is not stopped.
    ctx.throwIfCancelled?.();
    return runtime;
  } catch (err) {
    // A slot wait aborted because the task was stopped — normalise to TaskCancelledError so
    // the step runner's cancel path handles it (leave the step Stopped, don't re-fail or
    // route it into the fix-loop).
    if (err instanceof RuntimeSlotAbortedError) throw new TaskCancelledError();
    throw err;
  }
}

async function ensureAppServingInner(
  ctx: AppRuntimeCtx,
  onAcquisitionError?: (err: unknown) => never,
): Promise<ServingRuntime> {
  // Bail before doing any bring-up work if the task was already stopped.
  ctx.throwIfCancelled?.();
  const spec = await classifyRuntime(ctx).catch(onAcquisitionError);

  if (spec.mode === 'ddev' && spec.repoSubpath) {
    const handle = await ensureDdevWithProgress(ctx, spec.repoSubpath).catch(onAcquisitionError);
    // A bring-up that blocked in the admission gate may return long after the user hit
    // Stop; check BEFORE the caller writes waiting_cli so it can't resurrect a Stopped
    // step (the throw unwinds through the step runner's cancel handling instead).
    ctx.throwIfCancelled?.();
    const url = (await ddevPrimaryUrl(handle)) ?? spec.knownUrl ?? 'http://localhost';
    return { mode: 'ddev', url, handle };
  }

  if (spec.mode === 'app-runner' && spec.repoSubpath && spec.envImageTag) {
    await ctx.emitProgress?.('Ensuring the app-runner is up…', 'heartbeat');
    const handle = await ensureAppRunnerStarted(
      ctx.taskId,
      spec.repoSubpath,
      spec.envImageTag,
      spec.port ?? undefined,
      { signal: ctx.signal, onProgress: (line) => void ctx.emitProgress?.(line) },
    ).catch(onAcquisitionError);
    await ensureAppRunnerServing(ctx, handle, spec);
    const url = spec.knownUrl ?? (spec.port ? `http://localhost:${spec.port}` : 'http://localhost');
    return { mode: 'app-runner', url, handle, port: spec.port };
  }

  if (spec.mode === 'host') {
    return { mode: 'host', url: spec.knownUrl ?? 'http://localhost' };
  }

  return { mode: 'none', url: null };
}

// The runner can still host the agent's desktop when its app is broken.
export class AppDidNotAnswerError extends Error {
  readonly bootDetails;

  constructor(
    readonly handle: AppRunnerHandle,
    reason?: string,
  ) {
    super('The app did not answer after relaunch.' + (reason ? ' ' + reason : ''));
    this.name = 'AppDidNotAnswerError';
    this.bootDetails = { reason: 'app_unresponsive', container: handle.container };
    if (reason) withToolOutput(this);
  }
}

/** The access panels and Gate 2 need a responding app, even for an HTTP error page. */
export async function ensureAppRunnerServing(
  ctx: RelaunchCtx,
  handle: AppRunnerHandle,
  app: RecordedApp,
): Promise<void> {
  const { answered, reason } = await runRelaunch(ctx, handle, app, { anyStatus: true }).catch(
    (err: unknown) => rethrowRelaunchFailure(err, handle.projectDir, handle.container),
  );
  throwIfStopped(ctx);
  if (!answered) throw new AppDidNotAnswerError(handle, reason);
}

/** A recreated app runner (worker reload, daemon restart, host reboot, a changed browser access)
 *  comes back as `sleep infinity` without the dev server: probe the port and, when it does not
 *  answer, install the recorded dependencies the runner lacks and relaunch the recorded boot
 *  command. It holds the runner's turn, so callers never install into one tree at once and the
 *  runner is not replaced between the install and the launch. False when the app it launched never
 *  answered. */
export function relaunchAppIfDown(
  ctx: RelaunchCtx,
  handle: AppRunnerHandle,
  app: RecordedApp,
  probe?: { anyStatus?: boolean },
): Promise<boolean> {
  return runRelaunch(ctx, handle, app, probe).then((result) => result.answered);
}

function runRelaunch(
  ctx: RelaunchCtx,
  handle: AppRunnerHandle,
  app: RecordedApp,
  probe?: { anyStatus?: boolean },
) {
  return withAppRunnerTurn(handle.container, () => relaunch(ctx, handle, app, probe));
}

type RelaunchCtx = Pick<
  AppRuntimeCtx,
  'taskId' | 'logger' | 'emitProgress' | 'signal' | 'throwIfCancelled'
> & {
  /** For a caller with no Stop signal: asked right before the launch. */
  launchStillWanted?: () => Promise<boolean>;
};

interface RecordedApp {
  port?: number | null;
  bootCommand: string | null;
  installCommand?: string | null;
}

/** Throws TaskCancelledError once the caller was stopped. */
function throwIfStopped(ctx: Pick<AppRuntimeCtx, 'signal' | 'throwIfCancelled'>): void {
  ctx.throwIfCancelled?.();
  if (ctx.signal?.aborted) throw new TaskCancelledError();
}

const INSTALL_OUTPUT_CUT =
  'The dependency install was stopped before it finished (it timed out or printed too much).';

async function relaunch(
  ctx: RelaunchCtx,
  handle: AppRunnerHandle,
  { port, bootCommand, installCommand }: RecordedApp,
  probe?: { anyStatus?: boolean },
): Promise<{ answered: boolean; reason?: string }> {
  // Neither the wait for a turn nor the install takes the signal, so a Stop is read after both.
  throwIfStopped(ctx);
  if (!port) return { answered: false };
  if (await waitForPortInRunner(handle, port, 3000, probe)) return { answered: true };
  return launchRecordedApp(ctx, handle, { port, bootCommand, installCommand }, probe);
}

/** A fresh base must run the recorded install, even if the image carries a
 * marker. A failed install cannot establish a matching application failure. */
export async function launchRecordedApp(
  ctx: RelaunchCtx,
  handle: AppRunnerHandle,
  { port, bootCommand, installCommand }: RecordedApp,
  probe?: { anyStatus?: boolean; fresh?: boolean },
): Promise<{ answered: boolean; reason?: string }> {
  throwIfStopped(ctx);
  if (!port || !bootCommand?.trim()) return { answered: false };
  let installFailure = '';
  if (installCommand && (probe?.fresh || !(await isInstalledInRunner(handle)))) {
    await ctx.emitProgress?.('Installing dependencies in the runner…');
    const { exitCode, output, complete } = await installInRunner(handle, installCommand);
    if (exitCode !== 0) {
      if (probe?.fresh) return { answered: false };
      // Output cut by a timeout or the buffer limit can split a credential: name the cut instead.
      installFailure = complete === false ? INSTALL_OUTPUT_CUT : output;
      ctx.logger.warn(
        { taskId: ctx.taskId, installCommand: redactCredentialText(installCommand), exitCode },
        'dependency install failed',
      );
    }
  }
  await ctx.emitProgress?.('Relaunching the app inside the runner…');
  if (ctx.launchStillWanted && !(await ctx.launchStillWanted())) return { answered: true };
  throwIfStopped(ctx);
  const { healthy, logTail } = await launchAppInRunner(handle, bootCommand, port, probe);
  if (healthy) return { answered: true };
  // A replay reports only that its base did not answer; its output is never shown.
  if (probe?.fresh) return { answered: false };
  ctx.logger.warn(
    { taskId: ctx.taskId, container: handle.container, reason: 'app_unresponsive' },
    'app did not respond after relaunch',
  );
  // A failed install is advisory if the app still starts. Only surface the
  // output once silence is confirmed, scrubbing before taking a panel line.
  const install = appOutputFailureReason(installFailure, handle.projectDir);
  const launch = appOutputFailureReason(logTail, handle.projectDir);
  // Panels take the first line. The step can also show the rest of the launch tail.
  let reason = install || launch;
  if (install && launch) {
    const tail = scrubBootOutput(logTail, handle.projectDir).trim();
    reason = install + '\n' + launch + (tail === launch ? '' : '\n' + tail);
  }
  return { answered: false, reason };
}

/** Run a long-running DDEV operation while streaming live progress to the step's
 *  status line: `<label> <elapsed>s — <latest ddev output line>`. The elapsed
 *  counter ticks every 2.5s even through DDEV's silent "waiting for containers"
 *  phase, so a multi-minute boot / restart / import / migrate never looks frozen.
 *  `run` receives an `onLine` sink to feed the op's streamed output through; ops
 *  with sparse output still get the ticking elapsed counter. Returns whatever
 *  `run` returns. Shared by ensureDdevWithProgress and the reconcile/import/migrate
 *  steps so every long DDEV op surfaces the same live status. */
export async function withDdevProgress<T>(
  ctx: Pick<AppRuntimeCtx, 'emitProgress'>,
  label: string,
  run: (onLine: DdevLineSink, onPhase: (line: string) => void) => Promise<T>,
  opts: { initialLine?: string } = {},
): Promise<T> {
  const startedAt = Date.now();
  const redactLine = createCredentialLineRedactor();
  let lastLine = redactLine(stripAnsi(opts.initialLine ?? '').trim());
  // A migration label can include the command itself.
  let headline = progressText(label);
  let hasOutput = false;
  const write = () => {
    const secs = Math.round((Date.now() - startedAt) / 1000);
    const tail = lastLine ? ` — ${lastLine}` : '';
    const message = `${headline} ${secs}s${tail}`.slice(0, 200);
    if (hasOutput) void ctx.emitProgress?.(message);
    else void ctx.emitProgress?.(message, 'heartbeat');
  };
  const heartbeat = ctx.emitProgress ? setInterval(write, 2500) : null;
  try {
    return await run(
      (line, pipe) => {
        // Runner lines were redacted before merging. Only untagged input
        // belongs to the local redactor (initial command and other producers).
        const clean = pipe ? line : redactLine(stripAnsi(line).trim());
        if (clean) {
          hasOutput = true;
          lastLine = clean.slice(0, 140);
        }
      },
      // A phase line becomes the headline, so later output cannot overwrite it.
      (line) => {
        hasOutput = true;
        headline = progressText(line);
        lastLine = '';
        write();
      },
    );
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
}

/** Boot/ensure the task's DDEV runner while streaming live progress to the step's
 *  status line: the latest `ddev start` output line plus an elapsed counter that
 *  ticks even through DDEV's silent "waiting for containers" dots phase, so a
 *  ~2-minute cold boot never looks frozen. Shared by 01c-ddev-env, 07c-ddev-
 *  reconcile, and ensureAppServing. Throws whatever ensureDdevStarted throws, except that a Stop
 *  leaves as a TaskCancelledError, whether it lands during the runtime slot wait or the boot. */
/** How many times a step retries an unreadable DDEV lifecycle lock before failing closed. */
export const DDEV_LOCK_PROBE_RETRIES = 3;
/** The pause between a step's retries of a busy or unreadable DDEV lifecycle lock. */
export const DDEV_LOCK_RETRY_DELAY_MS = 5000;

export async function ensureDdevWithProgress(
  ctx: Pick<AppRuntimeCtx, 'taskId' | 'emitProgress' | 'db' | 'signal' | 'throwIfCancelled'>,
  repoSubpath: string,
  opts: {
    removalGuard?: RemovalGuard;
    handlesPendingRestore?: boolean;
    beforeProjectStart?: (
      handle: DdevRunnerHandle,
      onLine: DdevLineSink,
      onPhase: (line: string) => void,
    ) => Promise<boolean>;
    /** Overrides for tests; production uses the named constants. */
    fenceWaitMs?: number;
    probeRetries?: number;
    retryDelayMs?: number;
  } = {},
): Promise<DdevRunnerHandle> {
  // Pre-flight, and FIRST of them: the files DDEV parses at start have to be YAML at all.
  // A syntax error there fails `ddev start` before a container exists, and every check
  // below reads the same config with a regex parser that reports nonsense for a file that
  // does not parse. Unlike its siblings this one buys no time (DDEV rejects a broken config
  // in seconds) — it buys the VERDICT: a failure carrying our own prefix is one
  // isDdevAgentFixableFailure routes back to the agent that wrote it, without keying on
  // DDEV's prose (task fcf03ead hard-failed at 11 hours with two fix rounds unspent).
  const workspace = path.join(REPO_STORAGE_ROOT, repoSubpath);
  const yamlBreakage = await checkDdevConfigYaml(workspace);
  if (yamlBreakage) throw ddevGuardFailure(yamlBreakage);
  // A webserver config that can no longer answer DDEV's own /phpstatus health
  // check makes the web container hang in `starting` until `ddev start` gives up at its
  // readiness timeout — six opaque minutes, twice (the cold-boot path retries once), with
  // nothing in the error naming the cause. Two file reads turn that into an instant,
  // actionable failure. Every DDEV bring-up routes through here, so this is the one place
  // it needs to live.
  const breakage = await checkDdevHealthcheckConfig(workspace);
  if (breakage) throw ddevGuardFailure(breakage);
  // Same trade for the image-build inputs: `.ddev/web-build/Dockerfile` is spliced verbatim
  // into the Dockerfile DDEV generates, so one line reaching for a command the image does
  // not have (`docker-php-ext-install`, from the official php images) kills the build on
  // EVERY start, minutes in and with the cause buried under a BuildKit dump. Reading the
  // two build dirs first turns it into an instant failure that names the DDEV-native
  // mechanism — which is also the text the "Retry with AI" fix agent gets to work from.
  const buildBreakage = await checkDdevBuildInputs(workspace);
  if (buildBreakage) throw ddevGuardFailure(buildBreakage);
  // Third of the same trade: DDEV splices every `.ddev/nginx/*.conf` INSIDE every server
  // block in `.ddev/nginx_full/`, so rules written into both collide with nginx's
  // `[emerg] duplicate location`. That does not merely degrade the boot — nginx goes FATAL,
  // and ddev-webserver's own healthcheck answers a FATAL nginx by shutting supervisord down,
  // so the container EXITS and DDEV reports nothing but "web container exited".
  const nginxBreakage = await checkDdevNginxIncludes(workspace);
  if (nginxBreakage) throw ddevGuardFailure(nginxBreakage);
  // Fourth: DDEV sources every `.ddev/web-entrypoint.d/*.sh` INTO the web container's
  // `/start.sh`, which runs `set -o errexit` as the unprivileged `ddev` user — so one
  // command needing root (task 3b7b8140's `chown -R www-data:www-data`) aborts the
  // entrypoint and the container exits before supervisord starts, with DDEV reporting
  // nothing but "web container exited".
  const entrypointBreakage = await checkDdevWebEntrypoints(workspace);
  if (entrypointBreakage) throw ddevGuardFailure(entrypointBreakage);

  const bootPhase = 'Ensuring the DDEV environment is up…';
  const handle = await withDdevProgress(
    ctx,
    bootPhase,
    async (onLine, onPhase) => {
      const { beforeProjectStart } = opts;
      const ensure = () =>
        ensureDdevStarted(ctx.taskId, repoSubpath, {
          onProgress: onLine,
          onPhase,
          signal: ctx.signal,
          removalGuard: opts.removalGuard,
          handlesPendingRestore: opts.handlesPendingRestore,
          beforeProjectStart: beforeProjectStart
            ? (handle) => beforeProjectStart(handle, onLine, onPhase)
            : undefined,
          onReady: async (ready) => {
            ctx.throwIfCancelled?.();
            await maybeWireDdevXdebug(ctx, ready, repoSubpath);
            ctx.throwIfCancelled?.();
            await maybeExposeDdevDbPort(ctx, ready, repoSubpath);
            ctx.throwIfCancelled?.();
          },
        });
      // Queue callers have their own retry paths. A step waits outside the boot
      // turn so each retry probes afresh and Stop can interrupt the wait.
      const deadline = Date.now() + (opts.fenceWaitMs ?? RUNNER_FENCE_WAIT_MS);
      let probeRetriesLeft = opts.probeRetries ?? DDEV_LOCK_PROBE_RETRIES;
      for (;;) {
        try {
          return await ensure();
        } catch (error) {
          if (!ctx.signal || !(error instanceof DdevRestoreRefused) || Date.now() >= deadline)
            throw error;
          if (error.reason === 'probe-unknown' && probeRetriesLeft > 0) {
            probeRetriesLeft--;
            onPhase('Waiting to check the DDEV lifecycle lock again…');
          } else if (error.reason === 'busy') {
            onPhase('Waiting for the previous DDEV operation to finish…');
          } else {
            throw error;
          }
          await delay(opts.retryDelayMs ?? DDEV_LOCK_RETRY_DELAY_MS, undefined, {
            signal: ctx.signal,
          }).catch(() => {
            throw new TaskCancelledError();
          });
          ctx.throwIfCancelled?.();
          onPhase(bootPhase);
        }
      }
    },
    { initialLine: 'starting containers…' },
  ).catch((err: unknown) => {
    // The step runner tells a Stop from a failure only by `instanceof TaskCancelledError`.
    if (err instanceof RuntimeSlotAbortedError || err instanceof DdevBootAbortedError)
      throw new TaskCancelledError();
    throw err;
  });
  // Coalesced callers still check their own cancellation before exposing the runtime.
  ctx.throwIfCancelled?.();
  return handle;
}

const rtLog = logger.child({ module: 'app-runtime' });

/** Wire Xdebug for a debug-mode task's DDEV env (no-op otherwise). Reads the task's
 *  debug_mode flag and, when set, points Xdebug at the runner gateway + forwards
 *  9003 to the task's IDE container. Best-effort: swallows errors so a debug-setup
 *  failure never breaks the DDEV bring-up the caller depends on. */
async function maybeWireDdevXdebug(
  ctx: Pick<AppRuntimeCtx, 'taskId' | 'emitProgress' | 'db'>,
  handle: DdevRunnerHandle,
  repoSubpath: string,
): Promise<void> {
  const task = await ctx.db.query.tasks
    .findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { debugMode: true },
    })
    .catch((err: unknown) => {
      // Debug wiring is optional: an unreadable flag skips it, never the bring-up.
      rtLog.warn({ taskId: ctx.taskId, err }, 'xdebug wiring skipped: debug mode unreadable');
      return null;
    });
  if (!task?.debugMode) return;
  try {
    await ensureDdevXdebug(handle, {
      repoSubpath,
      ideContainer: ideRunnerName(ctx.taskId),
      onProgress: (line) => void ctx.emitProgress?.(line),
    });
  } catch (err) {
    rtLog.warn(
      { taskId: ctx.taskId, container: handle.container, ...runnerFailureDetails(err) },
      'xdebug wiring failed (app unaffected)',
    );
  }
}

/** Worker-side root of the haive_repos volume (the worktree's .ddev/config.yaml lives at
 *  <root>/<repoSubpath>/.ddev/config.yaml). Mirrors ddev-runner's XDEBUG_REPO_STORAGE_ROOT. */
const REPO_STORAGE_ROOT = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';

/** The task's DDEV database engine from the worktree config: `mariadb` | `mysql` |
 *  `postgres`. DDEV runs a mariadb db container by default when the config omits the
 *  `database:` block (Haive-generated configs do), so a null/absent type means mariadb —
 *  NOT "no database". Actual reachability is self-gated downstream (getent hosts db). */
async function resolveTaskDbEngine(repoSubpath: string): Promise<string> {
  // A repoSubpath, not a workspace path: the repository root is the anchor and any worktree tail is
  // walked — the same split `ddev-runner` makes from the same constant.
  const { anchor, rel } = splitRepoSubpath(REPO_STORAGE_ROOT, repoSubpath);
  const text = await readTextNoFollow(
    anchor,
    rel === '' ? '.ddev/config.yaml' : `${rel}/.ddev/config.yaml`,
  );
  return (text ? parseDdevConfig(text).dbType : null) ?? 'mariadb';
}

/** Expose a db-opt-in task's DDEV database on the runner's reserved loopback host port
 *  (no-op otherwise). Reads the task's expose_db_port flag + the global kill-switch and,
 *  when both on, resolves the engine and (re)starts the socat hop. Best-effort: swallows
 *  errors so a db-exposure failure never breaks the DDEV bring-up the caller depends on. */
async function maybeExposeDdevDbPort(
  ctx: Pick<AppRuntimeCtx, 'taskId' | 'db'>,
  handle: DdevRunnerHandle,
  repoSubpath: string,
): Promise<void> {
  // Whole body is best-effort: the task lookup is inside the try too, so a transient
  // schema mismatch (column not yet migrated) or a mock db without the column never
  // breaks the DDEV bring-up the caller depends on.
  try {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { exposeDbPort: true },
    });
    if (!task?.exposeDbPort) return;
    if (!(await configService.getBoolean(CONFIG_KEYS.DB_DIRECT_ACCESS, true))) return;
    const engine = await resolveTaskDbEngine(repoSubpath);
    await ensureDdevDbForward(handle, ctx.taskId, engine);
  } catch (err) {
    rtLog.warn(
      { taskId: ctx.taskId, container: handle.container, ...runnerFailureDetails(err) },
      'db-port exposure failed (app unaffected)',
    );
  }
}

/** The db-access endpoints (kind `database`) for a task that opted into db exposure with
 *  the global switch on; empty otherwise. The runtime-ensure surface appends these to
 *  accessUrls so the /db-access route and the browser /access-urls route read the same job
 *  result. Engine from the worktree config (mariadb default); repoSubpath from the handle. */
export async function resolveDdevDbAccess(
  db: Database,
  taskId: string,
  handle: DdevRunnerHandle,
): Promise<TaskAccessEndpoint[]> {
  // Best-effort surface: any failure (schema mismatch, missing column) yields no db
  // endpoint rather than breaking the runtime-ensure that also drives the VNC panel.
  try {
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { exposeDbPort: true },
    });
    if (!task?.exposeDbPort) return [];
    if (!(await configService.getBoolean(CONFIG_KEYS.DB_DIRECT_ACCESS, true))) return [];
    const repoSubpath = handle.projectDir.replace(/^\/repos\//, '');
    const engine = await resolveTaskDbEngine(repoSubpath);
    return await ddevDbAccess(taskId, engine);
  } catch {
    return [];
  }
}
