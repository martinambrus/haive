import { buildDockerEnv } from './docker-env.js';
import { ToolOutputError } from '../tool-output-error.js';
import { replayName, REPLAY_LABEL, EXPIRES_LABEL } from './replay-identity.js';
export { replayName };
import {
  cleanupAbsentRunner,
  confirmedBatchRemovalIds,
  removeRuntimeRunner,
} from './runtime-runner-removal.js';
import { connectNewRunner } from './runner-network.js';
import {
  CHECKOUT_IDENTITY_LABEL,
  checkoutIdentity,
  runnerCheckoutMatches,
} from './checkout-identity.js';
import { withSubpathInteractiveCheckout } from '../repo/interactive-checkout.js';
import {
  ACCESS_FAILURE_REASON_MAX,
  bootFailureReason,
  runnerFailureDetails,
  scrubAppOutput,
} from './boot-failure.js';
import {
  findTaskRunner,
  runnerIdForAccessUrls,
  taskRunnerId,
  RunnerProbeError,
} from './runner-probe.js';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import {
  APP_RUNNER_LABEL,
  RUNNER_SUBPATH_LABEL,
  appRunnerName,
  logger,
  installLabel,
  type TaskAccessEndpoint,
} from '@haive/shared';
import { schema } from '@haive/database';
import { getDb } from '../db.js';
import {
  browserCdpUrlForRunner,
  closeExtraBrowserTabs,
  restoreBrowserWindow,
} from './runner-browser-cdp.js';
import { resolveTaskDirectAccess } from './_browser-access.js';
import { buildMountArgs } from './docker-runner.js';
import {
  RUNNER_MOUNTS_LABEL,
  RUNNER_MOUNTS_VERSION,
  buildRunnerRepoMounts,
  readRunnerMountsVersion,
} from './runner-mounts.js';
import {
  type EffectiveRuntimeCaps,
  RUNTIME_WEIGHT_LABEL,
  buildResourceLimitArgs,
  resolveRunnerCaps,
  resolveRuntimeWeightMb,
} from './runtime-caps.js';
import {
  RuntimeSlotAbortedError,
  acquireRuntimeSlot,
  markBrowserDesktopDown,
  markBrowserDesktopUp,
} from './runtime-admission.js';
import { runtimeWaitProgress } from './runtime-wait.js';
import { shellQuote } from './shell-quote.js';
import { redactRunnerPipes } from './runner-output.js';
import { smokeResult, type RunnerExecResult } from './runtime-smoke.js';
import {
  beginRunnerReplacement,
  runnerWaitFailure,
  whileRunnerBusy,
  type RemovalGuard,
} from './runner-activity.js';
import { listOwnedTaskRunnerIds } from './runtime-runner-ownership.js';

// Per-task app-runner: a plain (non-DinD) container built from the repo's
// env-replicate image. It runs a single-process non-DDEV app AND hosts the
// headed-browser desktop, so browser testing + the Gate 2 live view work the
// same way they do for DDEV. Because it is one container per task with no host
// port publishing, concurrent tasks on the same repo never collide — the
// container is the isolation boundary (mirrors the DDEV DinD runner). The
// browser, running inside the same container, reaches the app at localhost.

const exec = promisify(execFile);
const log = logger.child({ module: 'app-runner' });

export interface AppRunnerHandle {
  taskId: string;
  /** The app-runner container name. */
  container: string;
  pinnedId?: string;
  signal?: AbortSignal;
  /** Project dir inside the runner (the worktree under the mounted repo volume). */
  projectDir: string;
}

/** Handle for the (already-running) per-task app-runner. */
export function appRunnerHandleForTask(taskId: string, repoSubpath: string): AppRunnerHandle {
  return { taskId, container: appRunnerName(taskId), projectDir: `/repos/${repoSubpath}` };
}

/** Directory holding the browser-desktop assets (launcher + probe scripts). They
 *  live alongside the DDEV runner image build context and are shared by both
 *  runtimes: the DDEV image bakes them at build time, the app-runner injects
 *  them at startup via `docker cp` (the env-image build context is the repo, so
 *  they can't be COPYed into the env image). Overridable for non-standard
 *  layouts via the same env var the DDEV runner uses. */
function browserAssetsDir(): string {
  if (process.env.DDEV_RUNNER_CONTEXT) return process.env.DDEV_RUNNER_CONTEXT;
  const here = path.dirname(fileURLToPath(import.meta.url)); // src/sandbox or dist/sandbox
  return path.resolve(here, '..', '..', 'docker', 'ddev-runner');
}

/** The container ports this runner was created to publish on the host, e.g. `3000/tcp`. */
export async function publishedContainerPorts(name: string): Promise<string[]> {
  try {
    const { stdout } = await exec(
      'docker',
      ['inspect', '-f', '{{json .HostConfig.PortBindings}}', name],
      { timeout: 15_000 },
    );
    return Object.keys((JSON.parse(stdout) as Record<string, unknown> | null) ?? {});
  } catch (err) {
    throw new RunnerProbeError(name, err);
  }
}

/** The workspace a runner was created on and the image it runs, for a caller that replaces it. */
export async function readRunnerSpec(
  name: string,
): Promise<{ repoSubpath: string | null; imageTag: string }> {
  const { stdout } = await exec(
    'docker',
    ['inspect', '-f', `{{index .Config.Labels "${RUNNER_SUBPATH_LABEL}"}}|{{.Config.Image}}`, name],
    { timeout: 15_000 },
  );
  const [repoSubpath, imageTag = ''] = stdout.trim().split('|');
  return { repoSubpath: repoSubpath || null, imageTag };
}

/** Whether a running runner publishes something else than the task's browser access asks for now:
 *  any port while access is off, or not the app's port while it is on. Ports are fixed at create, so
 *  only a new runner can fix either. */
async function publishesForOtherAccess(
  taskId: string,
  name: string,
  appPort?: number,
): Promise<boolean> {
  const directAccess = await resolveTaskDirectAccess(taskId);
  if (directAccess && !appPort) return false;
  const published = await publishedContainerPorts(name);
  return directAccess ? !published.includes(`${appPort}/tcp`) : published.length > 0;
}

/** Copy the headed-browser desktop launcher + probe scripts into the running
 *  container. The env image already carries the binaries (chromium, xvfb,
 *  x11vnc, socat) + puppeteer-core under /opt/browser; this just delivers the
 *  scripts the env-image build couldn't COPY. Best-effort — a failure leaves the
 *  app running but without the browser desktop. */
async function injectBrowserAssets(
  name: string,
  container: string,
  signal?: AbortSignal,
): Promise<void> {
  const dir = browserAssetsDir();
  await whileRunnerBusy(name, () =>
    exec('docker', ['exec', container, 'mkdir', '-p', '/opt/browser'], { signal, timeout: 15_000 }),
  );
  for (const f of [
    'browser-check.js',
    'browser-probe-connect.js',
    'browser-login.js',
    'browser-close-extra-tabs.js',
    'browser-restore-window.js',
    'browser-human-tab.js',
  ]) {
    await exec('docker', ['cp', path.join(dir, f), `${container}:/opt/browser/${f}`], {
      signal,
      timeout: 30_000,
    });
  }
  await exec(
    'docker',
    [
      'cp',
      path.join(dir, 'start-browser-desktop.sh'),
      `${container}:/usr/local/bin/start-browser-desktop.sh`,
    ],
    { signal, timeout: 30_000 },
  );
  await whileRunnerBusy(name, () =>
    exec('docker', ['exec', container, 'chmod', '+x', '/usr/local/bin/start-browser-desktop.sh'], {
      signal,
      timeout: 15_000,
    }),
  );
}

interface ReplayCreate {
  taskId: string;
  attempt: string;
  expires: number;
  image: string;
  caps: EffectiveRuntimeCaps;
  weightMb: number;
}

/** Never replace a collision. Docker create is exclusive, and every later
 * operation uses its returned ID. The private project lives in that layer. */
export function replayCreateArgs(input: ReplayCreate) {
  if (!/^sha256:[a-f0-9]{64}$/.test(input.image)) throw new Error('Missing pinned app image');
  return [
    'create',
    '--pull=never',
    '--init',
    '--name',
    replayName(input.taskId, input.attempt),
    '--label',
    installLabel(),
    '--label',
    'haive.task.id=' + input.taskId,
    '--label',
    REPLAY_LABEL + '=' + input.attempt,
    '--label',
    EXPIRES_LABEL + '=' + input.expires,
    '--label',
    RUNTIME_WEIGHT_LABEL + '=' + input.weightMb,
    ...buildResourceLimitArgs(input.caps),
    input.image,
    'sleep',
    'infinity',
  ];
}

export async function createReplayApp(input: ReplayCreate) {
  // Killing the client on cancel can lose the ID of a create the daemon still completes.
  const { stdout } = await exec('docker', replayCreateArgs(input), { timeout: 30000 });
  const id = stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid replay container id');
  return id;
}

export async function startReplayApp(handle: AppRunnerHandle & { pinnedId: string }) {
  const { container, pinnedId, signal } = handle;
  await exec('docker', ['start', pinnedId], { signal, timeout: 30000 });
  await injectBrowserAssets(container, pinnedId, signal);
  await exec(
    'docker',
    [
      'cp',
      path.join(browserAssetsDir(), 'browser-replay-tree.cjs'),
      pinnedId + ':/opt/browser/browser-replay-tree.cjs',
    ],
    { signal, timeout: 30000 },
  );
}

export async function closeReplayDesktop(id: string) {
  await whileRunnerBusy(id, () =>
    exec('docker', ['exec', id, 'bash', '-lc', BROWSER_DESKTOP_STOP_CMD], { timeout: 5000 }),
  );
}

/** Launch a per-task app-runner from the repo's env image: a long-lived
 *  container (`sleep infinity`) with the repo volume mounted and a NIC on the
 *  internal sandbox network (so the api's VNC bridge + sandboxed CLIs reach it by
 *  DNS name). Labeled haive.task.id (for the cancel sweep) and haive.apprunner
 *  (so killTaskAppRunners targets it). Drops any stale runner first. */
export async function startAppRunner(params: {
  taskId: string;
  /** Repo subpath within the haive_repos volume, e.g. `<userId>/<repoId>/.haive/...`. */
  repoSubpath: string;
  /** The env-replicate image tag to run. */
  imageTag: string;
  /** The port the app listens on inside the runner. When set and direct browser
   *  access is enabled, it is published to an ephemeral 127.0.0.1 host port so the
   *  user can open the app in their own browser (the fast VNC alternative). */
  appPort?: number;
  /** On-demand step-debugging: when true, set NODE_OPTIONS so the app's Node process
   *  starts a debugger on 0.0.0.0:9229, reachable from the Editor tab (Lane C2). */
  debugMode?: boolean;
}): Promise<AppRunnerHandle> {
  const identity = await checkoutIdentity(params.repoSubpath);
  const name = appRunnerName(params.taskId);
  const stale = await findTaskRunner(name, params.taskId);
  if (stale) await removeRuntimeRunner(name, stale.id, 30_000).catch(() => {});

  // Direct browser access (per-task, global kill-switch): publish the app port to an
  // ephemeral loopback host port so the user can hit http://localhost:<H> directly.
  // Bound to 127.0.0.1 only (no LAN exposure); Docker assigns the host port, read back
  // later by appRunnerAccessUrls. resolveTaskDirectAccess => the 01d-browser-access
  // (workflow) / 98-choose-view (run_app) opt-in AND the global flag; default/off path
  // is byte-for-byte the old no-publish behavior (the rollback).
  const publishArgs: string[] = [];
  if (params.appPort) {
    const directAccess = await resolveTaskDirectAccess(params.taskId);
    if (directAccess) publishArgs.push('-p', `127.0.0.1::${params.appPort}`);
  }

  // Lane C2: a debug-mode task gets NODE_OPTIONS so the app's Node process opens an
  // inspector on 0.0.0.0:9229 (reachable on the sandbox network; the Editor tab's
  // localhost:9229 forward bridges to it). Container-wide, so it works for direct
  // `node` boots; npm/yarn wrappers grab 9229 first and may need a manual tweak.
  const debugEnvArgs = params.debugMode ? ['-e', 'NODE_OPTIONS=--inspect=0.0.0.0:9229'] : [];

  // Per-container resource caps (machine-aware; null when the governor is disabled).
  const runnerCaps = await resolveRunnerCaps(params.taskId);
  const limitArgs = runnerCaps ? buildResourceLimitArgs(runnerCaps) : [];
  // Planning weight this runner is budgeted at, stamped so the admission gate reads occupancy
  // off `docker ps` — NOT the same number as the --memory ceiling above.
  const weightArgs = runnerCaps
    ? ['--label', `${RUNTIME_WEIGHT_LABEL}=${await resolveRuntimeWeightMb(params.taskId, 'app')}`]
    : [];
  const repoMounts = await buildRunnerRepoMounts(name, params.repoSubpath);

  const { stdout } = await exec(
    'docker',
    [
      'run',
      '-d',
      // Same reaping fix as the DDEV runner (see its --init comment): PID 1 here is the
      // `sleep infinity` below, which never wait()s. This container is not Docker-in-Docker,
      // so it has no containerd-shim churn, but start-browser-desktop.sh orphans by design
      // (`nohup chromium ... &`, then the script exits), so Chromium's helpers reparent to
      // PID 1 and zombie on exit -- observed as defunct chromium entries under PID 1 `sleep`.
      '--init',
      '--name',
      name,
      '--label',
      installLabel(),
      '--label',
      `haive.task.id=${params.taskId}`,
      '--label',
      `${APP_RUNNER_LABEL}=1`,
      '--label',
      `${RUNNER_SUBPATH_LABEL}=${params.repoSubpath}`,
      '--label',
      `${CHECKOUT_IDENTITY_LABEL}=${identity}`,
      '--label',
      `${RUNNER_MOUNTS_LABEL}=${RUNNER_MOUNTS_VERSION}`,
      ...limitArgs,
      ...weightArgs,
      // ONE subpath, at the path it already had. Mounting the whole volume gave every task's
      // runner every user's repository, and the project's own commands run in here (installs,
      // dev servers). The destination is unchanged — `/repos/<subpath>` — so `projectDir`, the
      // IDE debug `remoteRoot` and every command built from them still name the same path.
      // The git data below it is mounted the way an agent sandbox gets it.
      ...buildMountArgs(repoMounts),
      ...publishArgs,
      ...debugEnvArgs,
      params.imageTag,
      'sleep',
      'infinity',
    ],
    { timeout: 60_000 },
  );

  const createdId = stdout.trim();
  await connectNewRunner('app', params.taskId, createdId);

  await injectBrowserAssets(name, createdId).catch((err) => {
    log.warn(
      { taskId: params.taskId, container: name, ...runnerFailureDetails(err) },
      'browser asset injection failed (app runs, but no live browser desktop)',
    );
  });

  log.info({ taskId: params.taskId, container: name }, 'app runner started');
  return appRunnerHandleForTask(params.taskId, params.repoSubpath);
}

/** Ensure the task's app-runner is up, launching it if not. Idempotent: returns
 *  the existing handle when the container is already running; a stopped/stale
 *  container is removed and recreated. */
const inFlightAppRunnerBoots = new Map<
  string,
  {
    subpath: string;
    boot: Promise<AppRunnerHandle>;
    // Every caller waiting on this boot hears its progress; a joiner gets the latest line.
    listeners: Set<(line: string) => void>;
    last?: string;
  }
>();

/** One operation at a time on a task's app runner: checking and replacing it, installing and
 *  launching into it, or removing it. Interleaved, an install dies with the old container and the
 *  launch runs in its replacement without it. */
const runnerTurns = new Map<string, Promise<unknown>>();

export function withAppRunnerTurn<T>(container: string, run: () => Promise<T>): Promise<T> {
  const turn = (runnerTurns.get(container) ?? Promise.resolve()).catch(() => {}).then(run);
  runnerTurns.set(container, turn);
  return turn.finally(() => {
    if (runnerTurns.get(container) === turn) runnerTurns.delete(container);
  });
}

interface AppBootOptions {
  signal?: AbortSignal;
  removalGuard?: RemovalGuard;
  onProgress?: (line: string) => void;
}

export async function ensureAppRunnerStarted(
  taskId: string,
  repoSubpath: string,
  imageTag: string,
  appPort?: number,
  opts: AppBootOptions = {},
): Promise<AppRunnerHandle> {
  const { signal } = opts;
  if (signal?.aborted) throw new RuntimeSlotAbortedError(taskId);
  // Coalesce concurrent boots of the same task (08a apply + VNC runtime-ensure)
  // into one — two startAppRunner calls would collide on the container name.
  const inFlight = inFlightAppRunnerBoots.get(taskId);
  if (inFlight && inFlight.subpath !== repoSubpath) {
    // Another subpath's boot: wait it out, then boot this one (the boot-subpath check recreates).
    // Only a stop releases the wait; any other failure is this caller's too, as for a joiner.
    await rejectOnAbort(
      inFlight.boot.catch((err: unknown) => {
        if (!(err instanceof RuntimeSlotAbortedError)) throw err;
      }),
      signal,
      taskId,
    );
    return ensureAppRunnerStarted(taskId, repoSubpath, imageTag, appPort, opts);
  }
  if (inFlight) {
    const listen = opts.onProgress;
    if (listen) {
      inFlight.listeners.add(listen);
      if (inFlight.last !== undefined) listen(inFlight.last);
    }
    try {
      return await rejectOnAbort(inFlight.boot, signal, taskId);
    } catch (err) {
      // The boot's owner was stopped, not this caller: boot again rather than inherit its Stop.
      if (err instanceof RuntimeSlotAbortedError && !signal?.aborted) {
        return ensureAppRunnerStarted(taskId, repoSubpath, imageTag, appPort, opts);
      }
      throw err;
    } finally {
      if (listen) inFlight.listeners.delete(listen);
    }
  }
  const listeners = new Set<(line: string) => void>();
  if (opts.onProgress) listeners.add(opts.onProgress);
  // The map holds this same object, so a joiner reads the latest line from it.
  const entry: {
    subpath: string;
    boot: Promise<AppRunnerHandle>;
    listeners: typeof listeners;
    last?: string;
  } = { subpath: repoSubpath, boot: Promise.resolve(null as never), listeners };
  const onProgress = (line: string): void => {
    entry.last = line;
    if (listeners.size === 0) log.info({ taskId }, line);
    for (const listen of listeners) listen(line);
  };
  const container = appRunnerName(taskId);
  const boot: Promise<AppRunnerHandle> = withAppRunnerTurn(container, () => {
    // The wait for a turn takes no signal; a caller stopped meanwhile must not replace or boot.
    if (signal?.aborted) throw new RuntimeSlotAbortedError(taskId);
    return withSubpathInteractiveCheckout(repoSubpath, () =>
      ensureAppRunnerStartedInner(taskId, repoSubpath, imageTag, appPort, { ...opts, onProgress }),
    ).catch((err: unknown) => {
      // Replacement can fail before the new container starts. Keep log context
      // out of the enumerable fields shared by all callers waiting for this boot.
      if (err instanceof Error && Object.isExtensible(err) && !('bootDetails' in err))
        Object.defineProperty(err, 'bootDetails', {
          value: { reason: 'app_start_failed', container },
        });
      throw err;
    });
  }).finally(() => {
    if (inFlightAppRunnerBoots.get(taskId)?.boot === boot) inFlightAppRunnerBoots.delete(taskId);
  });
  entry.boot = boot;
  inFlightAppRunnerBoots.set(taskId, entry);
  return boot;
}

/** Settles with `p`, or rejects as soon as `signal` aborts, leaving `p` itself running. */
function rejectOnAbort<T>(
  p: Promise<T>,
  signal: AbortSignal | undefined,
  taskId: string,
): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new RuntimeSlotAbortedError(taskId));
    signal.addEventListener('abort', onAbort, { once: true });
    void p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function ensureAppRunnerStartedInner(
  taskId: string,
  repoSubpath: string,
  imageTag: string,
  appPort: number | undefined,
  { signal, removalGuard, onProgress }: AppBootOptions,
): Promise<AppRunnerHandle> {
  const name = appRunnerName(taskId);
  const runner = await findTaskRunner(name, taskId);
  if (runner?.running) {
    // A runner mounts one subpath, so reuse is only safe while that is the subpath asked for. A
    // label docker could not be asked for is not another one: recreating would stop a running app.
    const verdict = (await runnerCheckoutMatches(runner.id, repoSubpath))
      ? await runnerSubpathVerdict(runner.id, repoSubpath)
      : 'other';
    if (verdict === 'absent') {
      log.warn(
        { taskId, container: name, repoSubpath },
        'app runner subpath could not be read; keeping it',
      );
    }
    // Like the subpath label, a mounts label docker could not be asked for keeps the runner.
    const mounts = verdict === 'other' ? null : await readRunnerMountsVersion(runner.id);
    const outdated = mounts !== null && mounts !== RUNNER_MOUNTS_VERSION;
    const mountsFit = verdict !== 'other' && !outdated;
    const otherAccess = mountsFit && (await publishesForOtherAccess(taskId, runner.id, appPort));
    if (mountsFit && !otherAccess) {
      return appRunnerHandleForTask(taskId, repoSubpath);
    }
    log.info(
      { taskId, container: name, repoSubpath },
      otherAccess
        ? 'app runner publishes for another browser access setting; recreating'
        : outdated
          ? 'app runner has the previous mounts; recreating'
          : 'app runner mounts another subpath; recreating',
    );
  }
  if (runner && !(await removeAppRunner(name, taskId, removalGuard))) {
    return appRunnerHandleForTask(taskId, repoSubpath);
  }
  // Recovery of a missing runner has no removal guard call.
  beginRunnerReplacement(taskId);
  // Read the task's debug flag here (single point) so the container is created with
  // the Node inspector when debug mode is on, without threading the flag through
  // every ensureAppRunnerStarted caller. Best-effort: a lookup failure just means
  // no inspector (app still runs).
  const debugMode = await isTaskDebugMode(taskId);
  // Cold boot only (the reuse path above already returned): hold an admission slot so
  // at most maxConcurrentRuntimes runtime runners boot at once. Released once up/failed.
  const progress = onProgress ?? ((line: string) => log.info({ taskId }, line));
  const releaseSlot = await acquireRuntimeSlot(
    taskId,
    'app',
    runtimeWaitProgress(progress),
    signal,
  );
  try {
    progress('starting the app runner');
    return await startAppRunner({ taskId, repoSubpath, imageTag, appPort, debugMode });
  } catch (err) {
    // Preserve the error class for retry decisions, and the project location for access panels.
    if (err instanceof Error && Object.isExtensible(err)) {
      const { projectDir } = appRunnerHandleForTask(taskId, repoSubpath);
      const bootSummary = bootFailureReason(err, ACCESS_FAILURE_REASON_MAX, projectDir);
      if (bootSummary !== err.message) Object.assign(err, { bootSummary });
    }
    throw err;
  } finally {
    releaseSlot();
  }
}

/** Stops and removes an existing runner, through the guard where there is one. False when kept. */
async function removeAppRunner(
  name: string,
  taskId: string,
  removalGuard?: RemovalGuard,
): Promise<boolean> {
  const remove = async () => {
    const runner = await findTaskRunner(name, taskId);
    if (!runner) return markBrowserDesktopDown(name);
    await removeRuntimeRunner(name, runner.id, 30_000, 'stop');
    if (await findTaskRunner(name, taskId)) throw new Error('Old app runner remains');
  };
  if (removalGuard) {
    if (!(await removalGuard(remove))) return false;
  } else {
    await remove();
  }
  return true;
}

/** Removes a runner no step is about to use; the next ensure creates it. False when it was kept:
 *  something holds its turn, or the guard refused. */
export function retireAppRunner(taskId: string, removalGuard: RemovalGuard): Promise<boolean> {
  const name = appRunnerName(taskId);
  // Whoever holds the turn is preparing the runner for someone, so it is left to a later pass. The
  // removal then holds it: an install, a launch or an ensure that arrives waits, and finds it gone.
  if (runnerTurns.has(name)) return Promise.resolve(false);
  return withAppRunnerTurn(name, () => removeAppRunner(name, taskId, removalGuard));
}

/** Which subpath a runner was created for, read from the label it stamped at boot.
 *
 *  `absent` is a container docker cannot inspect; `other` covers both a different subpath and an
 *  EMPTY label, which is a container from before this existed — it mounts the whole volume, so
 *  reusing it would keep that reach alive for the life of the task. */
export async function runnerSubpathVerdict(
  container: string,
  repoSubpath: string,
): Promise<'match' | 'other' | 'absent'> {
  const res = await exec(
    'docker',
    ['inspect', '-f', `{{index .Config.Labels "${RUNNER_SUBPATH_LABEL}"}}`, container],
    { timeout: 15_000 },
  ).catch(() => null);
  if (res === null) return 'absent';
  return res.stdout.trim() === repoSubpath ? 'match' : 'other';
}

/** Whether the task opted into step-debugging (tasks.debug_mode). Swallows lookup
 *  errors (returns false) so app-runner startup never fails over the debug flag. */
async function isTaskDebugMode(taskId: string): Promise<boolean> {
  try {
    const task = await getDb().query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { debugMode: true },
    });
    return task?.debugMode === true;
  } catch {
    return false;
  }
}

/** Run a command inside the app-runner (as the image's default user, in the
 *  project dir unless the caller cd's elsewhere). Returns combined output + exit
 *  code. Another task's runner (a name collision) rejects before the command can
 *  run; a failed ownership read returns exit code 1 without running it unless the
 *  caller opts into handling the original error. */
export async function appRunnerExec(
  handle: AppRunnerHandle,
  command: string,
  /** `env` uses `docker exec -e NAME`; values travel only in the Docker client
   *  environment, merged over the parent. Docker-client environment names are refused. */
  opts: {
    timeoutMs?: number;
    env?: Record<string, string>;
    smoke?: boolean;
    onAcquisitionError?: (err: unknown) => never;
  } = {},
): Promise<RunnerExecResult & { complete?: boolean }> {
  const { args: envArgs, privateEnv } = buildDockerEnv(opts.env, Object.keys(opts.env ?? {}));
  return whileRunnerBusy(handle.container, async () => {
    const id = await taskRunnerId(handle);
    handle.signal?.throwIfAborted();
    try {
      const { stdout, stderr } = await exec(
        'docker',
        ['exec', ...envArgs, id, 'bash', '-lc', command],
        {
          env: { ...process.env, ...privateEnv },
          signal: handle.signal,
          timeout: opts.timeoutMs ?? 120_000,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      if (opts.smoke) return { ...smokeResult(0, stdout, stderr), complete: true };
      return { exitCode: 0, output: redactRunnerPipes(stdout, stderr), complete: true };
    } catch (err) {
      handle.signal?.throwIfAborted();
      const e = err as {
        stdout?: string;
        stderr?: string;
        code?: number | string | null;
        killed?: boolean;
        signal?: string | null;
      };
      // A timeout or the buffer limit kills the command mid-output. The cut can fall inside a
      // quoted credential, which the redactor then cannot see the end of: say so to the caller.
      const cut = !!e.killed || !!e.signal || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const exitCode = typeof e.code === 'number' ? e.code : 1;
      if (opts.smoke) return { ...smokeResult(exitCode, e.stdout, e.stderr), complete: !cut };
      return { exitCode, output: redactRunnerPipes(e.stdout, e.stderr), complete: !cut };
    }
  }).catch(opts.onAcquisitionError ?? runnerWaitFailure);
}

/** Touched in the runner's own filesystem once the dependencies are installed, so it goes with the
 *  container: a replaced runner lacks it, a reused one keeps it. */
const APP_INSTALLED_MARKER = '/var/tmp/haive-app-installed';

/** Run the project's install command in the runner. Only a successful run marks the runner, so a
 *  failed one is tried again at the next relaunch. */
export async function installInRunner(
  handle: AppRunnerHandle,
  installCommand: string,
): Promise<{ exitCode: number; output: string; complete?: boolean }> {
  const res = await appRunnerExec(handle, `cd ${handle.projectDir} && ${installCommand}`, {
    timeoutMs: 10 * 60 * 1000,
  });
  if (res.exitCode === 0) {
    await appRunnerExec(handle, `touch ${APP_INSTALLED_MARKER}`, { timeoutMs: 15_000 });
  }
  return res;
}

export async function isInstalledInRunner(handle: AppRunnerHandle): Promise<boolean> {
  const r = await appRunnerExec(
    handle,
    `test -f ${APP_INSTALLED_MARKER} && echo HAIVE_INSTALLED || true`,
    { timeoutMs: 15_000 },
  );
  return r.output.includes('HAIVE_INSTALLED');
}

/** Poll the app's port from inside the app-runner until it answers (curl 2xx/3xx, or any status
 *  with `anyStatus`), or the timeout elapses. Used both to launch-and-wait and to cheaply probe
 *  whether an already-running container still serves the app. */
export async function waitForPortInRunner(
  handle: AppRunnerHandle,
  port: number,
  timeoutMs: number,
  opts: { anyStatus?: boolean } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    const r = await appRunnerExec(
      handle,
      `curl ${opts.anyStatus ? '-sS' : '-fsS'} -o /dev/null "http://localhost:${port}" && echo HAIVE_UP || true`,
      { timeoutMs: 10_000 },
    );
    if (r.output.includes('HAIVE_UP')) return true;
    if (Date.now() >= deadline) break;
    await new Promise((res) => setTimeout(res, 2000));
  } while (Date.now() < deadline);
  return false;
}

const APP_LOG_TAIL_BYTES = 2000;
const APP_LOG_TAIL_CHARS = 1500;

/** Keep the old byte and character budgets, but only after scanning from the start
 *  of the log. A raw suffix can lose an assignment name or a private key header. */
export function appLogTail(
  output: string,
  maxBytes = APP_LOG_TAIL_BYTES,
  maxChars = APP_LOG_TAIL_CHARS,
): string {
  const clean = scrubAppOutput(output);
  // Skip a split surrogate pair or a partial UTF-8 character at either cut.
  let start = Math.max(0, clean.length - maxChars);
  if (clean.charCodeAt(start) >= 0xdc00 && clean.charCodeAt(start) <= 0xdfff) start++;
  const bytes = Buffer.from(clean.slice(start));
  let offset = Math.max(0, bytes.length - maxBytes);
  while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++;
  return bytes.toString('utf8', offset);
}

/** (Re)launch the app's dev server inside the app-runner: background it (nohup +
 *  disown) so it outlives this exec, through `bash -lc` so env-prefixed commands
 *  like `PORT=3000 npm run dev` parse correctly, then wait for the port. The one
 *  source of truth for the launch invariant — 01a-app-boot's first boot and
 *  ensureAppServing's post-restart relaunch both call this. */
export async function launchAppInRunner(
  handle: AppRunnerHandle,
  bootCommand: string,
  port: number,
  opts: { timeoutMs?: number; anyStatus?: boolean } = {},
): Promise<{ healthy: boolean; logTail: string }> {
  const launch = await appRunnerExec(
    handle,
    `cd ${handle.projectDir} && nohup bash -lc ${shellQuote(bootCommand)} > /tmp/haive-app.log 2>&1 & disown`,
    { timeoutMs: 30_000 },
  );
  const healthy = await waitForPortInRunner(handle, port, opts.timeoutMs ?? 60_000, opts);
  // If the shell itself failed, the log can be absent or from a previous launch.
  // Output cut by a timeout is not used: the cut can split a credential.
  if (!healthy && launch.exitCode !== 0 && launch.complete !== false && launch.output.trim()) {
    return { healthy, logTail: appLogTail(launch.output) };
  }
  const log = await appRunnerExec(handle, 'cat /tmp/haive-app.log 2>/dev/null', {
    timeoutMs: 15_000,
  });
  // appRunnerExec bounds the read. A timeout or maxBuffer failure can leave a
  // partial credential in stdout, so never use partial output.
  return {
    healthy,
    logTail:
      log.exitCode === 0 ? appLogTail(log.output) : '(app log not shown: too large or unreadable)',
  };
}

/** Start (idempotently) the headed-browser desktop inside the app-runner. The
 *  launcher is pgrep-guarded so re-runs are no-ops. Throws when it fails to come
 *  up. The web noVNC panel attaches via the api bridge to <container>:5900. */
export async function startBrowserDesktop(handle: AppRunnerHandle): Promise<void> {
  const res = await appRunnerExec(handle, 'start-browser-desktop.sh', { timeoutMs: 60_000 });
  if (res.exitCode !== 0) {
    throw new ToolOutputError(
      `browser desktop failed to start: ${scrubAppOutput(res.output).slice(-1000)}`,
    );
  }
  // See the ddev-runner twin: the surcharge is charged while the desktop is up, not from create.
  await markBrowserDesktopUp(handle.container);
}

/** pkill patterns reversing start-browser-desktop.sh's pgrep guards; the trailing
 *  `true` keeps the exec exit 0 when nothing matches (pkill returns 1 on no match). */
const BROWSER_DESKTOP_STOP_CMD =
  "pkill -f 'remote-debugging-port=9222'; pkill chromium; pkill -f 'socat.*9223'; pkill x11vnc; pkill Xvfb; true";

/** Stop (best-effort) the headed-browser desktop inside the app-runner — the inverse of
 *  startBrowserDesktop. Keyed on taskId (no handle, boots nothing): a no-op when the
 *  container isn't running. Called after Gate 2 approval, once the browser is no longer
 *  needed, to free the container's RAM/CPU. Idempotent + safe to re-run; a later
 *  startBrowserDesktop brings it back up. */
export async function stopBrowserDesktop(taskId: string): Promise<void> {
  const container = appRunnerName(taskId);
  // An unknown read must not clear the surcharge for a desktop that may still be up.
  const runner = await findTaskRunner(container, taskId);
  if (!runner?.running) {
    await markBrowserDesktopDown(container);
    return;
  }
  try {
    await whileRunnerBusy(container, () =>
      exec('docker', ['exec', runner.id, 'bash', '-lc', BROWSER_DESKTOP_STOP_CMD], {
        timeout: 20_000,
      }),
    );
    await markBrowserDesktopDown(container);
  } catch (err) {
    logger.debug(
      { taskId, container, ...runnerFailureDetails(err) },
      'stopBrowserDesktop (app-runner) best-effort failed',
    );
  }
}

/** If the app-runner's headed-browser desktop is up, return the http://<ip>:9223 URL
 *  chrome-devtools connects to so the agent drives the SAME visible browser the user
 *  watches; else null. IP not DNS name (see browserCdpUrlForRunner). Mirrors
 *  runnerBrowserCdpUrl (ddev-runner) for the non-DDEV app-runner. */
export async function appRunnerBrowserCdpUrl(taskId: string): Promise<string | null> {
  return browserCdpUrlForRunner(appRunnerName(taskId), taskId);
}

/** Close the tabs this task's agents left behind in the app-runner's headed browser,
 *  keeping the one recorded as the human's view. Mirrors closeRunnerExtraTabs
 *  (ddev-runner); the script path differs because injectBrowserAssets drops it beside the
 *  env image's puppeteer-core under /opt/browser. */
export async function closeAppRunnerExtraTabs(taskId: string): Promise<number | null> {
  return closeExtraBrowserTabs(
    appRunnerName(taskId),
    taskId,
    '/opt/browser/browser-close-extra-tabs.js',
  );
}

/** Put the app-runner's headed browser window back to the full desktop after an agent
 *  shrank it. Mirrors restoreRunnerBrowserWindow (ddev-runner); the script path differs
 *  for the same reason closeAppRunnerExtraTabs's does. */
export async function restoreAppRunnerBrowserWindow(taskId: string): Promise<number | null> {
  return restoreBrowserWindow(
    appRunnerName(taskId),
    taskId,
    '/opt/browser/browser-restore-window.js',
  );
}

/** The user-facing URL(s) for opening this task's app in their OWN browser: the
 *  loopback host port Docker published for the app port, as http://localhost:<H>.
 *  Reads the live mapping from Docker (the source of truth for the actual host
 *  port). Empty when nothing is published — direct access disabled at runner
 *  start, or the app port is unknown. */
export async function appRunnerAccessUrls(
  taskId: string,
  appPort: number | null,
): Promise<TaskAccessEndpoint[]> {
  if (!appPort) return [];
  const runner = await runnerIdForAccessUrls(appRunnerName(taskId), taskId);
  if (!runner) return [];
  try {
    const { stdout } = await exec('docker', ['port', runner, `${appPort}/tcp`], {
      timeout: 10_000,
    });
    const hostPort = parsePublishedPort(stdout);
    if (!hostPort) return [];
    return [{ kind: 'localhost', label: 'Localhost', url: `http://localhost:${hostPort}` }];
  } catch {
    return [];
  }
}

/** Parse `docker port` output (e.g. `127.0.0.1:49215`, possibly multi-line for
 *  v4/v6) down to the host port number, or null. */
export function parsePublishedPort(dockerPortStdout: string): number | null {
  const line = dockerPortStdout
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  const m = line.match(/:(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

/** Tear down every app-runner for a task. Safe to call for any task; returns the
 *  number removed. Rejects when Docker cannot list or remove them. */
export async function killTaskAppRunners(taskId: string): Promise<number> {
  let ids: string[];
  try {
    ids = await listOwnedTaskRunnerIds(APP_RUNNER_LABEL, taskId);
  } catch (err) {
    log.warn(
      { taskId, container: appRunnerName(taskId), ...runnerFailureDetails(err) },
      'app runner listing failed',
    );
    throw new RunnerProbeError(appRunnerName(taskId), err);
  }
  let failure: unknown;
  let removed = 0;
  if (ids.length > 0) {
    try {
      await exec('docker', ['rm', '-f', '-v', ...ids], { timeout: 60_000 });
      removed = ids.length;
    } catch (err) {
      failure = err;
      const confirmed = confirmedBatchRemovalIds(ids, (err as { stdout?: unknown } | null)?.stdout);
      removed = confirmed.size;
      const unconfirmedIds = ids.filter((id) => !confirmed.has(id));
      log.warn(
        { taskId, removed, unconfirmedIds, ...runnerFailureDetails(err) },
        'app runner removal failed',
      );
      const remaining = await listOwnedTaskRunnerIds(APP_RUNNER_LABEL, taskId, ids).catch(
        () => ids,
      );
      if (remaining.length === 0) {
        failure = undefined;
        removed = ids.length;
      }
    }
  }
  await cleanupAbsentRunner(appRunnerName(taskId), { removeMasks: true });
  if (failure) throw failure;
  return removed;
}
