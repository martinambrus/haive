import { buildDockerEnv } from './docker-env.js';
import { ToolOutputError, withToolOutput } from '../tool-output-error.js';
import { redactRunnerPipes, redactRunnerText } from './runner-output.js';
import { smokeResult, type RunnerExecResult } from './runtime-smoke.js';
import { cleanupAbsentRunner, removeRuntimeRunner } from './runtime-runner-removal.js';
import { StepSupersededError, TaskCancelledError } from '@haive/shared/step';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import {
  canKeepLive,
  isRenameBackup,
  STOPPED_RUNNER_RESTORE_MESSAGE,
  type RestoreChoice,
  type PendingDatabaseRestore,
} from '@haive/shared/database-restore';
import { DdevRunnerStartError, runnerStartFailure } from './runner-start-error.js';
import { connectNewRunner } from './runner-network.js';
import {
  CHECKOUT_IDENTITY_LABEL,
  checkoutIdentity,
  runnerCheckoutMatches,
} from './checkout-identity.js';
import { withSubpathInteractiveCheckout } from '../repo/interactive-checkout.js';
import { bootCommandDetails, bootFailureReason, scrubBootOutput } from './boot-failure.js';
import {
  requireRunnerPresence,
  RunnerProbeDiagnosis,
  RunnerProbeError,
  findTaskRunner,
  runnerIdForAccessUrls,
  taskRunnerId,
  RunnerCollisionError,
} from './runner-probe.js';
import { execFile, spawn, type ExecException } from 'node:child_process';
import { readFile, type FileHandle } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { databaseSnapshotRel } from '@haive/shared/database-snapshot-files';
import { LOG_DETAILS_ONLY, safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import {
  CREDENTIAL_WITHHELD,
  composerAuthLines,
  type CredentialLineLimits,
  createCredentialStreamScanner,
} from '@haive/shared/credential-scan';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import {
  CONFIG_KEYS,
  ConfigUnavailableError,
  INSTALL_LABEL,
  RUNNER_SUBPATH_LABEL,
  SHARED_VOLUME,
  TERMINAL_TASK_STATUSES,
  configService,
  dashPrefix,
  ddevRunnerName,
  imageRepo,
  logger,
  installLabel,
  stripAnsi,
  taskHostPort,
  type TaskAccessEndpoint,
  type DdevRebuildRefusal,
  volumeName,
} from '@haive/shared';
import {
  relaxCappedDdevConstraintForRunner,
  relaxExactDdevVersionConstraint,
} from './ddev-version-constraint.js';
import {
  browserCdpUrlForRunner,
  closeExtraBrowserTabs,
  restoreBrowserWindow,
} from './runner-browser-cdp.js';
import { resolveTaskDirectAccess } from './_browser-access.js';
import {
  RUNTIME_WEIGHT_LABEL,
  buildResourceLimitArgs,
  resolveRunnerCaps,
  resolveRuntimeWeightMb,
} from './runtime-caps.js';
import {
  acquireRuntimeSlot,
  markBrowserDesktopDown,
  markBrowserDesktopUp,
} from './runtime-admission.js';
import { runtimeWaitProgress } from './runtime-wait.js';
import {
  BUILD_DIRS,
  isBuildDockerfile,
  isDdevAptPinFailure,
  parseUnresolvableAptPins,
  unpinAptPackages,
} from './ddev-build-guard.js';
import {
  applyTreeNoFollow,
  lstatNoFollow,
  openFileNoFollow,
  readTextNoFollow,
  readdirNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { splitRepoSubpath, splitUploadPath, workspaceAnchor } from '../repo/worktree-paths.js';
import { and, eq, inArray } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { getDb } from '../db.js';
import { loadRunningDatabase } from '../repo/ddev-baseline.js';
import {
  type RestoreCursor,
  RestoreChanged,
  readRestoreChoice,
  keepLiveDatabase,
  durabilityKey,
  discardRenameRestore,
  owedDatabaseRestore,
  oweDatabaseRestore,
  pendingDatabaseRestore,
  startDatabaseRestore,
  recordDatabaseProbeMiss,
  recordDatabaseRestoreFailure,
  recordDetachedVolume,
  settleDatabaseRestore,
} from '../repo/database-restore.js';
import { buildMountArgs, type DockerVolumeMount } from './docker-runner.js';
import { keepLiveWarning, omittedRestoreOptions, restoreRetry } from './ddev-restore-guidance.js';
import { runnerSubpathVerdict } from './app-runner.js';
import {
  RUNNER_MOUNTS_LABEL,
  RUNNER_MOUNTS_VERSION,
  buildRunnerRepoMounts,
  readRunnerMountsVersion,
} from './runner-mounts.js';
import { SANDBOX_GID, SANDBOX_UID } from './sandbox-identity.js';
import { ensureSandboxWritableTree } from '../repo/worktree-permissions.js';
import {
  accessSnapshotName,
  accessSnapshotProgram,
  parseAccessSnapshotResult,
  snapshotAccessScript,
  snapshotReadable,
} from './ddev-access-snapshot.js';
import { shellQuote } from './shell-quote.js';
import {
  beginRunnerReplacement,
  runnerExecLive,
  runnerWaitFailure,
  taskRunnerBusy,
  whileRunnerBusy,
  withRunnersFenced,
  withRunnerReplacement,
  type RemovalGuard,
} from './runner-activity.js';
import { hasLiveCliInvocation } from '../orchestrator/pause.js';
import { listOwnedTaskRunnerIds, ownsTaskRunner } from './runtime-runner-ownership.js';
import {
  DdevBootAbortedError,
  DdevBoots,
  withDdevBootCancellation,
  type DdevBootScope,
} from './ddev-boot-cancellation.js';

// Per-task DDEV environment via nested Docker (DinD). DDEV can't run against the
// shared host daemon here (repos live in the haive_repos NAMED VOLUME, which the
// host daemon can't bind-mount), so each task gets its own privileged DinD
// container: DDEV talks to THAT container's nested dockerd, where the repo is a
// real local path (mounted via the named volume). See packages/worker/docker/
// ddev-runner for the image. Validated end-to-end (ddev start + import-db).

const exec = promisify(execFile);
const log = logger.child({ module: 'ddev-runner' });

const REPO_VOLUME = volumeName(SHARED_VOLUME.repos);
/** Image repository for the DDEV runner. Namespaced so two installs building the same content
 *  do not overwrite one tag, and neither one's stale-tag prune deletes the other's cache. */
const DDEV_RUNNER_IMAGE = imageRepo('ddev-runner');

/** Where DDEV mounts the PROJECT ROOT inside its own containers, whatever the project's
 *  type or docroot — the same path `sandbox/ide-settings.ts` maps to /workspace. Exported
 *  because `ddev exec --dir` needs an ABSOLUTE container path: a relative one exits 128
 *  (measured against ddev v1.25.3), so a caller that must run a command in a subdirectory
 *  of the project has to name this. */
export const DDEV_PROJECT_MOUNT = '/var/www/html';

/** Worker-side root of the haive_repos volume (same mount the runner sees at
 *  /repos). Used to write the per-task xdebug ini straight into the worktree. */
const XDEBUG_REPO_STORAGE_ROOT = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';

/** Append a tail to a `splitRepoSubpath` rel, which is `''` when the workspace IS the repo root. */
function joinRel(rel: string, tail: string): string {
  return rel === '' ? tail : `${rel}/${tail}`;
}

/** Xdebug 3 DBGp port the IDE's php-debug listener binds and the runner forwards. */
const XDEBUG_PORT = 9003;

/** Node --inspect port forwarded runner->web for debugging Node under DDEV (Lane C1). */
const XDEBUG_NODE_PORT = 9229;

/** Build context for the runner image (Dockerfile + entrypoint). Resolves
 *  relative to this module (src/sandbox or dist/sandbox -> ../../docker/
 *  ddev-runner); overridable for non-standard layouts. */
function runnerContextDir(): string {
  if (process.env.DDEV_RUNNER_CONTEXT) return process.env.DDEV_RUNNER_CONTEXT;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'docker', 'ddev-runner');
}

let cachedTag: string | null = null;

/** Content-hashed tag so the image rebuilds when the Dockerfile/entrypoint change. */
async function resolveImageTag(): Promise<string> {
  if (cachedTag) return cachedTag;
  const dir = runnerContextDir();
  const [
    dockerfile,
    entrypoint,
    browserCheck,
    probeConnect,
    browserLogin,
    closeTabs,
    restoreWindow,
    humanTab,
    desktopSh,
  ] = await Promise.all([
    readFile(path.join(dir, 'Dockerfile'), 'utf8'),
    readFile(path.join(dir, 'entrypoint.sh'), 'utf8'),
    readFile(path.join(dir, 'browser-check.js'), 'utf8'),
    readFile(path.join(dir, 'browser-probe-connect.js'), 'utf8'),
    readFile(path.join(dir, 'browser-login.js'), 'utf8'),
    readFile(path.join(dir, 'browser-close-extra-tabs.js'), 'utf8'),
    readFile(path.join(dir, 'browser-restore-window.js'), 'utf8'),
    readFile(path.join(dir, 'browser-human-tab.js'), 'utf8'),
    readFile(path.join(dir, 'start-browser-desktop.sh'), 'utf8'),
  ]);
  const hash = createHash('sha256')
    .update(dockerfile)
    .update('\0')
    .update(entrypoint)
    .update('\0')
    .update(browserCheck)
    .update('\0')
    .update(probeConnect)
    .update('\0')
    .update(browserLogin)
    .update('\0')
    .update(closeTabs)
    .update('\0')
    .update(restoreWindow)
    .update('\0')
    .update(humanTab)
    .update('\0')
    .update(desktopSh)
    .digest('hex')
    .slice(0, 12);
  cachedTag = `${DDEV_RUNNER_IMAGE}:${hash}`;
  return cachedTag;
}

async function imageExists(tag: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await exec('docker', ['image', 'inspect', tag], { timeout: 15_000, signal });
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

/** Build the runner image if not already present. Idempotent + process-cached. */
export async function ensureDdevRunnerImage(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const tag = await resolveImageTag();
  if (await imageExists(tag, signal)) return tag;
  signal?.throwIfAborted();
  const dir = runnerContextDir();
  log.info({ tag, dir }, 'building haive-ddev-runner image');
  await exec('docker', ['build', '-t', tag, dir], {
    timeout: 900_000,
    maxBuffer: 50 * 1024 * 1024,
    signal,
  });
  signal?.throwIfAborted();
  log.info({ tag }, 'ddev runner image built');
  await pruneOldRunnerImages(tag, signal);
  return tag;
}

/** Remove superseded haive-ddev-runner:<hash> image tags, keeping the current one.
 *  The tag is a content hash of the build context, so old tags are dead weight
 *  (~2GB each) once the context changes. Best-effort — a tag still referenced by a
 *  stopped container is logged and skipped. */
async function pruneOldRunnerImages(currentTag: string, signal?: AbortSignal): Promise<void> {
  try {
    const { stdout } = await exec(
      'docker',
      ['images', DDEV_RUNNER_IMAGE, '--format', '{{.Repository}}:{{.Tag}}'],
      { timeout: 15_000, signal },
    );
    const stale = stdout
      .split(/\s+/)
      .filter((t) => t.length > 0 && t !== currentTag && t.startsWith(`${DDEV_RUNNER_IMAGE}:`));
    for (const t of stale) {
      signal?.throwIfAborted();
      await exec('docker', ['image', 'rm', '-f', t], { timeout: 30_000, signal }).catch((err) => {
        signal?.throwIfAborted();
        log.warn({ tag: t, cause: safeErrorDetails(err) }, 'prune stale runner image failed');
      });
    }
    if (stale.length > 0) log.info({ removed: stale.length }, 'pruned stale runner images');
  } catch (err) {
    signal?.throwIfAborted();
    log.warn({ cause: safeErrorDetails(err) }, 'runner image prune failed');
  }
}

function runnerName(taskId: string): string {
  // Shared with the api (it dials the runner by this DNS name for the VNC bridge).
  return ddevRunnerName(taskId);
}

export interface DdevRunnerHandle {
  taskId: string;
  /** Cleanup and locked probes use the immutable ID they already selected. */
  pinnedId?: string;
  /** The DinD container name. */
  container: string;
  /** Project dir inside the runner (a real path on the runner's fs). */
  projectDir: string;
}

/** Handle for the (already-running) per-task runner that 01c-ddev-env launched,
 *  so later steps (e.g. 06a-db-migrate) can `ddev exec` into the same env. The
 *  runner lives for the task; if it's gone, ddevExec surfaces a clear failure. */
export function runnerHandleForTask(taskId: string, repoSubpath: string): DdevRunnerHandle {
  return { taskId, container: runnerName(taskId), projectDir: `/repos/${repoSubpath}` };
}

/** True when this task's runner container is already up, WITHOUT booting one.
 *
 *  For a caller that wants to use the runner opportunistically but must not wait on it:
 *  `ensureAppServing` blocks in the runtime admission gate, which a step's detect() must
 *  never do. False here means "not available right now", never "this repo has no runner". */
export async function ddevRunnerRunning(handle: DdevRunnerHandle): Promise<boolean> {
  try {
    return (await findTaskRunner(handle.container, handle.taskId))?.running ?? false;
  } catch (err) {
    // Opportunistic reads (detect preflight and save availability) boot and delete nothing.
    log.warn(
      { cause: safeErrorDetails(err), container: handle.container },
      'DDEV runner availability could not be read',
    );
    return false;
  }
}

/** Launch a per-task DinD runner with the repo volume mounted, and wait for its
 *  nested dockerd. Labeled haive.task.id (so the existing cancel sweep + boot
 *  reaper find it) and haive.ddev (so killTaskDdevRunners can target it with
 *  -v to drop the anon /var/lib/docker volume). */
/** The read-only mount for this task's DB dump FILE, or none.
 *
 *  Read from the task's own `db_upload` row rather than threaded from 01c, because the runner is
 *  also created by the VNC/runtime-ensure path, which knows nothing about a dump, and the import
 *  runs later against a container that must already have the mount.
 *
 *  The FILE and not its directory: `_uploads/<owner>` holds that user's uploaded repository
 *  archives, every dump they have ever uploaded and the bundle stagings, and this runner runs the
 *  project's own code as root. A `volume-subpath` naming one file mounts one file — VERIFIED, and
 *  the parent then lists nothing else. Nothing in the runner reads that directory:
 *  `buildDdevImportCommand` names the dump path alone and `sniffDumpFormat` runs host-side. */
async function resolveDumpMounts(taskId: string): Promise<DockerVolumeMount[]> {
  const file = await resolveDumpSubpath(taskId);
  if (!file) return [];
  return [{ source: REPO_VOLUME, target: `/repos/${file}`, subpath: file, readOnly: true }];
}

/** `_uploads/<owner>/<file>` for the task's completed dump, or null. */
export async function resolveDumpSubpath(taskId: string): Promise<string | null> {
  // Only a successful lookup can rule out an upload and allow the saved snapshot instead.
  const task = await getDb().query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { dbUploadId: true },
  });
  if (!task?.dbUploadId) {
    const state = await getDb().query.taskDatabaseStates.findFirst({
      where: eq(schema.taskDatabaseStates.taskId, taskId),
    });
    if (!state?.sourceSnapshotId) return null;
    const snapshot = await getDb().query.databaseSnapshots.findFirst({
      where: eq(schema.databaseSnapshots.id, state.sourceSnapshotId),
    });
    if (!snapshot || snapshot.status !== 'ready')
      throw new Error('The selected database snapshot is unavailable');
    return databaseSnapshotRel(snapshot);
  }
  const dump = await getDb().query.dbUploads.findFirst({
    where: eq(schema.dbUploads.id, task.dbUploadId),
    columns: { dumpPath: true, status: true },
  });
  if (!dump?.dumpPath || dump.status !== 'complete') return null;
  const upload = splitUploadPath(XDEBUG_REPO_STORAGE_ROOT, dump.dumpPath);
  return upload ? upload.rel : null;
}

export { DdevRunnerStartError };

// The caller may retain the command error as a cause or log it directly.
function rethrowDockerFailure(cause: unknown): never {
  if (cause instanceof Error && Object.isExtensible(cause)) withToolOutput(cause);
  throw cause;
}

export function failRunnerStart(
  cause: unknown,
  bootDetails?: ReturnType<typeof ddevFailureDetails>,
): never {
  // A configuration outage already defers acquisition before Gate 2 offers a decision.
  if (cause instanceof ConfigUnavailableError) throw cause;
  // A probe controls retries and a collision must still refuse ownership.
  if (
    cause instanceof RunnerProbeError ||
    cause instanceof RunnerCollisionError ||
    cause instanceof DdevBootAbortedError
  )
    throw cause;
  // Keep the full exec diagnosis for the step while logs get only the class and code.
  const error = runnerStartFailure(safeErrorMessage(cause), cause);
  // Preserve the panel's choice of stderr over the command echoed in an exec error.
  throw Object.assign(error, { bootSummary: bootFailureReason(cause, 800), bootDetails });
}

function failRunnerCreation(cause: unknown, repoSubpath: string): never {
  // Only Haive publishes ports or selects the image for the outer container.
  // The repository can still invalidate a mount between inspection and creation.
  // Ignore the command echo since every invocation names the repository there.
  const { stderr, cmd } = (cause ?? {}) as { stderr?: string; cmd?: string };
  const message = safeErrorMessage(cause);
  const detail = stderr?.trim() || (cmd ? message.replace(cmd, '') : message);
  if (
    detail.includes(repoSubpath) ||
    /invalid mount config|error mounting|volume[- ]subpath|not a directory|too many levels of symbolic links/i.test(
      detail,
    )
  )
    throw cause;
  failRunnerStart(cause);
}

export async function startDdevRunner(params: {
  taskId: string;
  /** Repo subpath within the haive_repos volume, e.g. `<userId>/<repoId>`. */
  repoSubpath: string;
  bootScope?: DdevBootScope;
}): Promise<DdevRunnerHandle> {
  params.bootScope?.throwIfAborted();
  const identity = await checkoutIdentity(params.repoSubpath).catch(failRunnerStart);
  const tag = await ensureDdevRunnerImage(params.bootScope?.signal).catch(failRunnerStart);
  params.bootScope?.throwIfAborted();
  const name = runnerName(params.taskId);
  const dumpMounts = await resolveDumpMounts(params.taskId).catch(failRunnerStart);
  // Drop any stale runner from a prior attempt (with its anon volume). A DinD
  // runner's teardown (nested dockerd + the anon /var/lib/docker volume) can be
  // slow; if the rm overruns its timeout the `docker run` below hits a name
  // conflict. So give the rm room AND retry the run once after a forced removal,
  // instead of failing the boot — this conflict was the recurring VNC "Connection
  // closed (1006)" surfacing through the runtime-ensure job.
  // Direct browser access (per-task, global kill-switch): publish the DDEV router ports
  // to MATCHING loopback host ports (host port == container port == router port) so the
  // app's own canonical URLs/redirects carry the right port instead of bouncing to a
  // portless, unpublished :443. Deterministic per task (stable URL across restarts); on
  // a host-port collision bump to the next candidate. The chosen ports are stamped as
  // labels (read back by ddevAccessUrls) and the runner's router is pointed at them
  // below. resolveTaskDirectAccess => the 01d-browser-access opt-in (chosen BEFORE this
  // boot) AND the global flag; OFF/default => no -p and DDEV keeps its portless 80/443
  // router (VNC-only) — the robust default + the rollback.
  const directAccess = await resolveTaskDirectAccess(params.taskId).catch(failRunnerStart);
  // Direct database access (default on): like the app ports, this gates ONLY the
  // create-time RESERVATION of a loopback host port (slot 2), never the per-task opt-in.
  // 01c boots the runner before the opt-in is chosen at 06, and DDEV recovery reuses the
  // runner without recreating, so the port must be reserved up front; the per-task opt-in
  // later starts a socat hop onto it (maybeExposeDdevDbPort). The reserved port refuses
  // connections until that listener exists, so a non-opted-in task stays fully closed.
  const dbAccess = await configService
    .getBoolean(CONFIG_KEYS.DB_DIRECT_ACCESS, true)
    .catch(failRunnerStart);
  // Route the runner's nested dockerd Hub pulls through the shared pull-through cache
  // (when enabled) so DDEV base images come from the local mirror instead of a fresh
  // Hub pull per task. Read at runner START like the access flags above; the mirror is
  // ensured here (idempotent) so flipping the flag on takes effect on the next task
  // with no worker restart. OFF => no env => clean dockerd, direct pulls.
  const registryCacheEnabled = await configService
    .getBoolean(CONFIG_KEYS.DDEV_REGISTRY_CACHE_ENABLED, true)
    .catch(failRunnerStart);
  const registryReady = registryCacheEnabled && (await ensureDdevRegistryCache());
  const registryEnv = registryReady
    ? ['-e', `DDEV_REGISTRY_DAEMON_JSON=${buildRegistryDaemonJson(ddevRegistryMirrorUrl())}`]
    : [];
  const caMount = ddevCaMountArgs();
  // Per-container resource caps (machine-aware; null when the governor is disabled).
  const runnerCaps = await resolveRunnerCaps(params.taskId).catch(failRunnerStart);
  const limitArgs = runnerCaps ? buildResourceLimitArgs(runnerCaps) : [];
  // Planning weight this runner is budgeted at, stamped so the admission gate reads occupancy
  // off `docker ps` — NOT the same number as the --memory ceiling above.
  const weightArgs = runnerCaps
    ? [
        '--label',
        `${RUNTIME_WEIGHT_LABEL}=${await resolveRuntimeWeightMb(params.taskId, 'ddev').catch(failRunnerStart)}`,
      ]
    : [];
  const buildRunArgs = (
    attempt: number,
  ): {
    args: string[];
    ports: DdevPublishedPorts | null;
    mailpitPorts: DdevPublishedPorts | null;
  } => {
    const publish: string[] = [];
    let ports: DdevPublishedPorts | null = null;
    let mailpitPorts: DdevPublishedPorts | null = null;
    if (directAccess) {
      const https = taskHostPort(params.taskId, 0, attempt);
      const http = taskHostPort(params.taskId, 1, attempt);
      ports = { https, http };
      publish.push(
        '-p',
        `127.0.0.1:${https}:${https}`,
        '-p',
        `127.0.0.1:${http}:${http}`,
        '--label',
        `${DDEV_HTTPS_PORT_LABEL}=${https}`,
        '--label',
        `${DDEV_HTTP_PORT_LABEL}=${http}`,
      );
      // Mailpit reservation (slots 3/4), on the same direct-access flag: only a browser on
      // the HOST needs a published port. Host port == container port == router port, so the
      // one URL `ddev describe` reports is correct both inside the runner and outside it —
      // the routing itself would survive a mismatch (the router strips the port before
      // matching its `HostRegexp`), but the URL we print would not.
      const mailpitHttps = taskHostPort(params.taskId, 4, attempt);
      const mailpitHttp = taskHostPort(params.taskId, 3, attempt);
      mailpitPorts = { https: mailpitHttps, http: mailpitHttp };
      publish.push(
        '-p',
        `127.0.0.1:${mailpitHttps}:${mailpitHttps}`,
        '-p',
        `127.0.0.1:${mailpitHttp}:${mailpitHttp}`,
        '--label',
        `${DDEV_MAILPIT_HTTPS_PORT_LABEL}=${mailpitHttps}`,
        '--label',
        `${DDEV_MAILPIT_HTTP_PORT_LABEL}=${mailpitHttp}`,
      );
    }
    // DB port reservation (slot 2). Kept OUT of `ports`/chosenPorts: it is a socat hop,
    // not a DDEV-router port, so it must not feed the router-port config below. The
    // actual (post-collision) value is stamped as a label, read back by ddevDbAccess.
    if (dbAccess) {
      const db = taskHostPort(params.taskId, 2, attempt);
      publish.push('-p', `127.0.0.1:${db}:${db}`, '--label', `${DDEV_DB_PORT_LABEL}=${db}`);
    }
    return {
      ports,
      mailpitPorts,
      args: [
        'run',
        '-d',
        // Reap orphans. Without this the container's PID 1 is `sleep infinity` (entrypoint.sh
        // ends in `exec "$@"`), and `sleep` never wait()s, so every process that outlives its
        // parent reparents to it and stays a zombie for the life of the runner. The nested
        // dockerd makes that constant: MEASURED on a live runner, 197 zombies out of 265
        // processes, nearly all containerd-shim with PPID 1, against a pids.max of 8192.
        // Nothing had failed yet -- the defect is unbounded growth on a long-lived runner.
        // A/B on this image: orphaning 5 processes leaves 5 zombies without --init and 0 with
        // it, and the nested dockerd still comes up healthy under tini (verified, 29.7.2).
        '--init',
        '--privileged',
        '--name',
        name,
        '--label',
        installLabel(),
        '--label',
        `haive.task.id=${params.taskId}`,
        '--label',
        'haive.ddev=1',
        '--label',
        `${RUNNER_SUBPATH_LABEL}=${params.repoSubpath}`,
        '--label',
        `${CHECKOUT_IDENTITY_LABEL}=${identity}`,
        '--label',
        `${RUNNER_MOUNTS_LABEL}=${RUNNER_MOUNTS_VERSION}`,
        ...limitArgs,
        ...weightArgs,
        ...publish,
        ...caMount,
        ...registryEnv,
        // ONE subpath, at the path it already had. The whole volume gave this runner every
        // user's repository, and DDEV's nested containers bind the approot from what it sees.
        // `/repos/<subpath>` is unchanged, so the approot label, the per-runner project list and
        // every `cd <projectDir>` still name the same path. The git data below it is mounted the
        // way an agent sandbox gets it.
        ...buildMountArgs([
          ...repoMounts,
          // The database dump is the one path a runner needs OUTSIDE its repository:
          // `_uploads/<owner>/<file>`, which `ddev import-db` reads by the same
          // `/repos/...` path 01c translates it to. Read-only, and the FILE alone.
          ...dumpMounts,
        ]),
        tag,
      ],
    };
  };

  params.bootScope?.throwIfAborted();
  // Check the actual occupant again on a name conflict. Never let a late removal
  // follow the name to a different runner than the one whose database we checked.
  async function removeStaleRunner(): Promise<void> {
    const runner = await findTaskRunner(name, params.taskId);
    if (!runner) return;
    const { id } = runner;
    await assertDdevRemovalSafe(id, params.taskId);
    params.bootScope?.throwIfAborted();
    await removeRuntimeRunner(name, id, 90_000).catch(() => {});
  }
  await removeStaleRunner();
  // A file or link in the checkout can prevent the required read-only mounts.
  const repoMounts = await buildRunnerRepoMounts(name, params.repoSubpath);
  let chosenPorts: DdevPublishedPorts | null = null;
  let chosenMailpitPorts: DdevPublishedPorts | null = null;
  let createdId: string | undefined;
  const maxAttempts = directAccess || dbAccess ? 5 : 1;
  for (let attempt = 0; attempt < maxAttempts && !createdId; attempt++) {
    params.bootScope?.throwIfAborted();
    const { args, ports, mailpitPorts } = buildRunArgs(attempt);
    try {
      const { stdout } = await exec('docker', args, { timeout: 60_000 });
      createdId = stdout.trim();
      params.bootScope?.created(createdId);
      chosenPorts = ports;
      chosenMailpitPorts = mailpitPorts;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Name conflict: a stale runner survived the rm timeout — force-remove and
      // retry the SAME ports once.
      if (/already in use/i.test(msg)) {
        params.bootScope?.throwIfAborted();
        await removeStaleRunner();
        try {
          params.bootScope?.throwIfAborted();
          const { stdout } = await exec('docker', args, { timeout: 60_000 });
          createdId = stdout.trim();
          params.bootScope?.created(createdId);
          chosenPorts = ports;
          chosenMailpitPorts = mailpitPorts;
        } catch (err2) {
          const msg2 = err2 instanceof Error ? err2.message : String(err2);
          if ((directAccess || dbAccess) && isHostPortCollision(msg2)) continue; // bump ports, retry
          failRunnerCreation(err2, params.repoSubpath);
        }
        continue;
      }
      // Host-port collision: the deterministic port is taken — bump and retry.
      if ((directAccess || dbAccess) && isHostPortCollision(msg)) continue;
      failRunnerCreation(err, params.repoSubpath);
    }
  }
  if (!createdId) {
    throw new DdevRunnerStartError('ddev runner failed to start (host-port allocation exhausted)');
  }
  params.bootScope?.throwIfAborted();

  // Second NIC on the internal sandbox network (same one sandboxes + the api
  // join), so the api's VNC bridge and sandboxed CLIs reach the runner by DNS
  // name. The default bridge stays primary — the runner needs internet for
  // nested-daemon image pulls and the sandbox network is internal-only.
  await connectNewRunner('ddev', params.taskId, createdId);

  const runnerId = createdId;
  if (!(await waitForNestedDocker(name, runnerId, params.bootScope))) {
    // No project ran in this new container. An earlier restore is still owed on Retry.
    await removeRuntimeRunner(name, createdId, 30_000).catch(() => {});
    throw new DdevRunnerStartError('ddev runner nested dockerd did not start');
  }
  params.bootScope?.throwIfAborted();

  // Router config, applied BEFORE the first `ddev start` so the router is created with the
  // right binding (no recreate needed). Global config = per-runner here (one project per
  // runner). Best-effort: a failure degrades reachability, never the boot itself, so warn
  // rather than fail (VNC + in-container access still work either way).
  //
  // TWO independent settings, and only one of them is about direct access:
  //
  //  - `--router-bind-all-interfaces` is UNCONDITIONAL. By default the nested router
  //    publishes on the runner's loopback only (127.0.0.1), which is not an address anything
  //    outside the runner can dial — verified on a live runner, every ddev-router
  //    PortBinding read `HostIp: 127.0.0.1` and a curl from a container on the shared sandbox
  //    network was refused. That blocks the sandboxed CLIs, which sit on that same network
  //    and are told to verify runtime behavior. Binding all interfaces INSIDE the runner
  //    exposes 80/443 on the runner's own docker networks only; nothing new reaches the host
  //    or the LAN, because host exposure is the `-p` publish below and that stays opt-in.
  //  - The router PORTS are pinned only under direct access, where the host publish needs
  //    host port == container port so the app's canonical URLs carry the right port instead
  //    of bouncing to a portless, unpublished :443. The Mailpit pair rides the same rule for
  //    the same reason, and is what makes the single URL `ddev describe` reports usable from
  //    the host as well as from the runner's own headed browser.
  const routerPortFlags =
    directAccess && chosenPorts
      ? ` --router-https-port=${chosenPorts.https} --router-http-port=${chosenPorts.http}`
      : '';
  const mailpitPortFlags =
    directAccess && chosenMailpitPorts
      ? ` --mailpit-https-port=${chosenMailpitPorts.https} --mailpit-http-port=${chosenMailpitPorts.http}`
      : '';
  await whileRunnerBusy(name, () =>
    exec(
      'docker',
      [
        'exec',
        '-u',
        'ddev',
        runnerId,
        'bash',
        '-lc',
        `ddev config global --router-bind-all-interfaces=true${routerPortFlags}${mailpitPortFlags}`,
      ],
      { timeout: 30_000 },
    ),
  ).catch((err) => {
    log.warn(
      { name, cause: safeErrorDetails(err) },
      'ddev router config failed; the app may be unreachable from sandboxed CLIs',
    );
  });
  log.info({ taskId: params.taskId, container: name }, 'ddev runner started');
  return runnerHandleForTask(params.taskId, params.repoSubpath);
}

// --- Direct browser access (DDEV) ---------------------------------------------

/** Docker labels stamping a DDEV runner's published https/http host ports (the
 *  actual post-retry values), read back by ddevAccessUrls so the surfaced URLs are
 *  correct even when a host-port collision bumped the deterministic candidate. */
const DDEV_HTTPS_PORT_LABEL = 'haive.ddev.httpsport';
const DDEV_HTTP_PORT_LABEL = 'haive.ddev.httpport';

/** Docker label stamping a DDEV runner's reserved loopback DB host port (the actual
 *  post-collision value), read back by ddevDbAccess + the socat hop. Present only when
 *  db access was on at runner start; absent => the port was never reserved, so the DB
 *  can't be exposed without a runner recreate. */
const DDEV_DB_PORT_LABEL = 'haive.ddev.dbport';

/** Docker labels stamping a DDEV runner's published Mailpit host ports (the actual
 *  post-collision values), read back by ddevAccessUrls. Stamped only under direct browser
 *  access, since a Mailpit link the user opens in their OWN browser is the only thing they
 *  serve — the in-runner headed browser reaches Mailpit with nothing published. Kept OUT of
 *  `DdevPublishedPorts` for the same reason the db port is: that struct feeds the
 *  `--router-*-port` config, and these are the `--mailpit-*-port` pair. */
const DDEV_MAILPIT_HTTP_PORT_LABEL = 'haive.ddev.mailpithttpport';
const DDEV_MAILPIT_HTTPS_PORT_LABEL = 'haive.ddev.mailpithttpsport';

interface DdevPublishedPorts {
  https: number;
  http: number;
}

/** True when a `docker run` error means the requested host port is already taken. */
export function isHostPortCollision(msg: string): boolean {
  return /port is already allocated|address already in use|bind for .* failed|ports are not available/i.test(
    msg,
  );
}

/** True when `ddev start` failed because the project pins a DDEV version the runner image
 *  does not satisfy (`ddev_version_constraint`). This is a config problem in the repo, not
 *  a transient boot hiccup, so rebuilding the runner or retrying the start can NEVER fix
 *  it — both just burn a runtime slot. VOLATILE upstream wording isolated here; a miss
 *  only costs today's futile retry, never correctness, so it degrades gracefully. */
export function isDdevVersionConstraintFailure(output: string): boolean {
  return /doesn't meet the constraint|ddev_version_constraint/i.test(output);
}

/** Pull the runner's DDEV version out of DDEV's own rejection ("your DDEV version 'v1.25.3'
 *  doesn't meet the constraint ..."). VOLATILE: this is DDEV's message wording, not a stable
 *  contract, so a miss returns null and the caller degrades to the actionable error — the same
 *  graceful fallback isDdevVersionConstraintFailure and ddevVersionConstraintError already lean
 *  on. Isolated here so the one fragile string match lives in one named place. */
function parseRunnerVersionFromConstraintError(output: string): string | null {
  return /your DDEV version '([^']+)'/i.exec(output)?.[1] ?? null;
}

/** Relax an unsatisfiable `ddev_version_constraint` in the project's config, in place. Called
 *  only after ddev has already rejected the value, so the rewrite costs nothing on the normal
 *  path and ddev's own verdict — not our reading of the version — is what triggers it. Two
 *  fixable shapes, tried in order:
 *   - an EXACT pin (`v1.25.2`, `= v1.25.2`) — relaxed to a major-bounded range, runner-independent;
 *   - a RANGE whose ceiling sits below the runner (`>= v1.24.10 < v1.25.0` on a v1.25.x runner) —
 *     the floor is fine, only the too-low upper bound kills it, so widen the ceiling using the
 *     version DDEV reported. A range whose FLOOR the runner cannot meet is left to the actionable
 *     error: that is a genuine "the runner is too old", not an accidental pin.
 *  Returns true when the file was rewritten and a retry is worth one attempt; false leaves the
 *  caller to raise the actionable error. Best-effort: an unreadable/unwritable config is not a
 *  new failure mode, it just falls back to the error the caller was about to throw. */
async function repairVersionConstraint(
  taskId: string,
  repoSubpath: string,
  ddevOutput: string,
  onProgress?: (line: string) => void,
): Promise<boolean> {
  // The repository root is the anchor; a worktree tail in the subpath is walked, never joined —
  // the same split `ensureDdevStartedInner` already makes, since `.ddev/` is repository content
  // that the project's own runtime can rewrite between steps.
  const { anchor, rel } = splitRepoSubpath(XDEBUG_REPO_STORAGE_ROOT, repoSubpath);
  const configRel = joinRel(rel, '.ddev/config.yaml');
  const configPath = path.join(anchor, configRel);
  try {
    const before = await readTextNoFollow(anchor, configRel, { strict: true });
    if (before === null) return false;
    let relaxed = relaxExactDdevVersionConstraint(before);
    if (!relaxed) {
      const runnerVersion = parseRunnerVersionFromConstraintError(ddevOutput);
      if (runnerVersion) relaxed = relaxCappedDdevConstraintForRunner(before, runnerVersion);
    }
    if (!relaxed) return false;
    await writeFileNoFollow(anchor, configRel, relaxed.text);
    log.warn(
      { taskId, configPath, from: relaxed.from, to: relaxed.to },
      'relaxed an unsatisfiable ddev_version_constraint the runner could not meet',
    );
    onProgress?.(
      `.ddev/config.yaml set ddev_version_constraint to ${relaxed.from}, which this DDEV ` +
        `does not satisfy — relaxed it to "${relaxed.to}" and retrying`,
    );
    return true;
  } catch (err) {
    log.warn(
      { taskId, configPath, cause: safeErrorDetails(err) },
      'could not relax the ddev_version_constraint',
    );
    return false;
  }
}

/** Drop apt version pins the package repo no longer offers from the project's own DDEV build
 *  Dockerfiles, in place. Called only after apt has already rejected the pin, so it costs
 *  nothing on the normal path and apt's verdict — not our reading of any package index — is
 *  what triggers it, exactly as repairVersionConstraint leans on DDEV's own rejection.
 *
 *  A rolled-off pin fails IDENTICALLY on every retry and no later step can reach it: the only
 *  bring-up before implementation is 01c, which has no fix loop, so without this the task is
 *  dead on a line that was correct the day it was written. See {@link unpinAptPackages} for
 *  why unpinning rather than bumping is the repair.
 *
 *  Only `.ddev/{web,db}-build/Dockerfile*` is rewritten. The same pin in
 *  `*image_extra_packages` in config.yaml is left alone and reaches the implementing agent
 *  instead, via isDdevBuildInputFailure. Best-effort throughout: an unreadable or unwritable
 *  tree is not a new failure mode, it falls back to the error the caller was about to throw. */
async function repairAptVersionPins(
  runner: string,
  repoSubpath: string,
  ddevOutput: string,
  onProgress?: (line: string) => void,
): Promise<boolean> {
  const pins = parseUnresolvableAptPins(ddevOutput);
  if (pins.length === 0) return false;
  const packages = pins.map((pin) => pin.package);
  const { anchor, rel } = splitRepoSubpath(XDEBUG_REPO_STORAGE_ROOT, repoSubpath);
  let repaired = false;
  for (const dir of BUILD_DIRS) {
    const buildRel = joinRel(rel, `.ddev/${dir}`);
    const entries = await readdirNoFollow(anchor, buildRel);
    if (entries === null) continue;
    for (const name of entries
      .map((e) => e.name)
      .filter(isBuildDockerfile)
      .sort()) {
      const fileRel = `${buildRel}/${name}`;
      const file = path.join(anchor, fileRel);
      try {
        // The per-file `catch` below is what makes a containment refusal a per-item outcome: one
        // linked Dockerfile must not discard the unpin of the ones beside it.
        const before = await readTextNoFollow(anchor, fileRel, { strict: true });
        if (before === null) continue;
        const after = unpinAptPackages(before, packages);
        if (after === null) continue;
        await writeFileNoFollow(anchor, fileRel, after);
        repaired = true;
        log.warn(
          { runner, file, packages },
          'dropped apt version pins the package repo no longer offers',
        );
        onProgress?.(
          `.ddev/${dir}/${name} pins ${pins.map((pin) => `${pin.package}=${pin.version}`).join(', ')}, ` +
            `which the package repo no longer offers — removed the pin and retrying`,
        );
      } catch (err) {
        log.warn(
          { runner, file, cause: safeErrorDetails(err) },
          'could not drop the apt version pin',
        );
      }
    }
  }
  return repaired;
}

/** Actionable failure for an unsatisfiable version pin — names the fix (relax the pin to a
 *  range) instead of dumping the raw ddev output, and short-circuits the rebuild/retry. */
function ddevVersionConstraintError(output: string): Error {
  const detail =
    /(your DDEV version[^\n]*constraint[^\n]*)/i.exec(output)?.[1] ?? output.slice(-300);
  return new ToolOutputError(
    `ddev start blocked by an incompatible ddev_version_constraint in .ddev/config.yaml. ` +
      `Relax it to a range (e.g. ">= v1.25.2 < v1.26.0") rather than an exact patch pin. ${detail}`,
  );
}

/** Shared mkcert CA volume (generated once on worker boot) mounted RO into every
 *  runner so all per-task DDEV certs share ONE CA the user trusts once, instead of
 *  a per-runner throwaway. The api also mounts it (read-only) to serve rootCA.pem. */
const DDEV_CA_VOLUME = process.env.DDEV_CA_VOLUME || volumeName(SHARED_VOLUME.ddevCa);
const DDEV_CA_MOUNT_PATH = '/home/ddev/.local/share/mkcert';
let ddevCaReady = false;

/** Mount args for the shared CA, but only once worker boot has generated it; else
 *  empty so the runner's entrypoint mints a per-runner throwaway CA (https still
 *  works, just untrusted until the user clicks through). */
function ddevCaMountArgs(): string[] {
  return ddevCaReady ? ['-v', `${DDEV_CA_VOLUME}:${DDEV_CA_MOUNT_PATH}`] : [];
}

/** The shared CA volume, for a consumer that wants to VERIFY a per-task DDEV cert rather
 *  than serve one — the cli-exec sandbox, which mounts `rootCA.pem` out of it.
 *
 *  Null until boot generated it, because before that the runners are on per-runner throwaway
 *  CAs and this volume's cert signs nothing. Deliberately hands back only the volume name:
 *  DDEV_CA_MOUNT_PATH is where a RUNNER wants it, and every other consumer picks its own
 *  path. Callers MUST mount the `rootCA.pem` entry alone — the volume root also holds
 *  `rootCA-key.pem`, and mounting it whole would hand the CA signing key to an agent. */
export function ddevCaVolumeName(): string | null {
  return ddevCaReady ? DDEV_CA_VOLUME : null;
}

/** Generate the shared mkcert CA into its named volume once (idempotent). Runs on
 *  worker boot. The CA files are chowned to uid 1000 so the runner's `ddev` user
 *  can read the signing key. Best-effort: on failure ddevCaReady stays false and
 *  runners fall back to per-runner throwaway CAs. */
export async function ensureDdevCa(): Promise<void> {
  if (ddevCaReady) return;
  const tag = await ensureDdevRunnerImage();
  await exec('docker', ['volume', 'create', DDEV_CA_VOLUME], { timeout: 15_000 }).catch(() => {});
  await exec(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${DDEV_CA_VOLUME}:/caroot`,
      '--entrypoint',
      'bash',
      tag,
      '-lc',
      'CAROOT=/caroot mkcert -install >/dev/null 2>&1 || true; chown -R 1000:1000 /caroot; test -f /caroot/rootCA.pem',
    ],
    { timeout: 90_000 },
  );
  ddevCaReady = true;
  log.info({ volume: DDEV_CA_VOLUME }, 'shared DDEV CA ready');
}

// --- DDEV image pull-through cache (registry mirror) --------------------------

/** Singleton registry pull-through cache shared by ALL per-task DDEV runners. A
 *  per-task runner's nested image store is an anon /var/lib/docker volume dropped at
 *  teardown, and the runner name is per-task, so without this every new task on a
 *  repo cold-pulls the DDEV base images (ddev-webserver/router/ssh-agent + db) from
 *  Docker Hub again. This `registry:2` proxy pulls each layer from Hub ONCE and
 *  serves it locally to every later runner. Backed by a NAMED volume so the cache
 *  survives task teardown, worker restart, and host reboot. Reaper-safe: no
 *  haive.task.id label and no name-prefix sweep matches it, so nothing reaps it. */
const DDEV_REGISTRY_CONTAINER = `${dashPrefix()}ddev-registry`;
const DDEV_REGISTRY_VOLUME = volumeName(SHARED_VOLUME.ddevRegistryCache);
const DDEV_REGISTRY_PORT = 5000;
let registryCacheReady = false;
let registryCacheInFlight: Promise<boolean> | null = null;

/** In-cluster URL the runners point their nested dockerd at; resolved by container
 *  name on the internal sandbox network (both the runner and the mirror join it). */
export function ddevRegistryMirrorUrl(): string {
  return `http://${DDEV_REGISTRY_CONTAINER}:${DDEV_REGISTRY_PORT}`;
}

/** The `/etc/docker/daemon.json` a runner writes to route its Hub pulls through the
 *  mirror. `registry-mirrors` needs the full URL; the plaintext HTTP mirror must ALSO
 *  be in `insecure-registries` (host:port, no scheme) or dockerd refuses it. Pure (no
 *  I/O) so it's unit-tested — the worker renders it and passes it to the runner via
 *  env (DDEV_REGISTRY_DAEMON_JSON), the entrypoint writes it verbatim before dockerd. */
export function buildRegistryDaemonJson(mirrorUrl: string): string {
  const hostPort = mirrorUrl.replace(/^https?:\/\//, '');
  return JSON.stringify({
    'registry-mirrors': [mirrorUrl],
    'insecure-registries': [hostPort],
  });
}

/** A runner's lifecycle as Docker reports it: absent, or running or stopped since `startedAt`.
 *  null when Docker could not be asked, which says nothing about the runner. */
export type RunnerLife = { state: 'gone' } | { state: 'up' | 'stopped'; startedAt: string } | null;

export async function ddevRunnerLife(handle: DdevRunnerHandle): Promise<RunnerLife> {
  try {
    const runner = await findTaskRunner(handle.container, handle.taskId);
    if (!runner) return { state: 'gone' };
    const { stdout } = await exec(
      'docker',
      ['inspect', '-f', '{{.State.Running}} {{.State.StartedAt}}', runner.id],
      { timeout: 10_000 },
    );
    const [running, startedAt = ''] = stdout.trim().split(' ');
    return { state: running === 'true' ? 'up' : 'stopped', startedAt };
  } catch {
    return null;
  }
}

/** Absence and a stopped runner are false; an unknown read must never allow replacement. */
async function containerRunning(name: string): Promise<boolean> {
  const presence = await requireRunnerPresence(name, 10_000);
  return presence.state === 'present' && presence.running;
}

/** Ensure the singleton DDEV registry pull-through cache is up. Idempotent: a no-op
 *  once provisioned (process-flagged like ensureDdevCa) and it ADOPTS an already-
 *  running mirror across a worker restart instead of recreating it. Dual-homed:
 *  started on the worker's default (egress) bridge so it can proxy
 *  registry-1.docker.io, then connected to the INTERNAL sandbox network so each
 *  egress-less runner resolves it by name. Best-effort — logs and returns on failure;
 *  the runner then just pulls direct from Docker Hub (today's behavior). */
export function ensureDdevRegistryCache(): Promise<boolean> {
  if (registryCacheReady) return Promise.resolve(true);
  if (registryCacheInFlight) return registryCacheInFlight;
  const tracked = ensureDdevRegistryCacheUnlocked().finally(() => {
    if (registryCacheInFlight === tracked) registryCacheInFlight = null;
  });
  registryCacheInFlight = tracked;
  return tracked;
}

async function ensureDdevRegistryCacheUnlocked(): Promise<boolean> {
  try {
    // Adopt a mirror a prior worker (or --restart) already brought up — don't
    // rm+recreate a healthy one (it would briefly drop in-flight pulls; the cache
    // volume would survive but the disruption is pointless).
    if (!(await containerRunning(DDEV_REGISTRY_CONTAINER))) {
      // Drop any stale stopped container squatting the name (prior boot crash).
      await exec('docker', ['rm', '-f', DDEV_REGISTRY_CONTAINER], { timeout: 30_000 }).catch(
        () => {},
      );
      await exec('docker', ['volume', 'create', DDEV_REGISTRY_VOLUME], { timeout: 15_000 }).catch(
        () => {},
      );
      await exec(
        'docker',
        [
          'run',
          '-d',
          '--restart',
          'unless-stopped',
          '--name',
          DDEV_REGISTRY_CONTAINER,
          '--label',
          'haive.role=ddev-registry-cache',
          '--label',
          installLabel(),
          '-e',
          'REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io',
          '-v',
          `${DDEV_REGISTRY_VOLUME}:/var/lib/registry`,
          'registry:2',
        ],
        { timeout: 120_000 },
      );
    }
    // Join the internal sandbox network so runners reach it by DNS name (the mirror
    // keeps the default bridge for its own upstream Hub pulls).
    const sandboxNetwork = process.env.SANDBOX_NETWORK;
    if (sandboxNetwork) {
      const attached = async () => {
        const { stdout } = await exec(
          'docker',
          ['inspect', '-f', '{{json .NetworkSettings.Networks}}', DDEV_REGISTRY_CONTAINER],
          { timeout: 10_000 },
        );
        const networks: unknown = JSON.parse(stdout);
        return (
          networks !== null &&
          typeof networks === 'object' &&
          Object.hasOwn(networks, sandboxNetwork)
        );
      };
      if (!(await attached())) {
        // Another process may attach it first. Inspect after either connect outcome
        // rather than depend on Docker's transient "already connected" diagnostic.
        let connectError: ReturnType<typeof safeErrorDetails> | undefined;
        await exec('docker', ['network', 'connect', sandboxNetwork, DDEV_REGISTRY_CONTAINER], {
          timeout: 15_000,
        }).catch((err) => {
          connectError = safeErrorDetails(err);
        });
        const warnConnect = () =>
          log.warn(
            { sandboxNetwork, ...(connectError ? { cause: connectError } : {}) },
            'ddev registry cache network connect failed',
          );
        const confirmed = await attached().catch((err: unknown) => {
          // Keep the connect failure when the re-inspect itself fails.
          if (connectError) warnConnect();
          throw err;
        });
        if (!confirmed) {
          warnConnect();
          return false;
        }
      }
    }
    registryCacheReady = true;
    log.info(
      { container: DDEV_REGISTRY_CONTAINER, volume: DDEV_REGISTRY_VOLUME },
      'ddev registry pull-through cache ready',
    );
    return true;
  } catch (err) {
    log.warn(
      { cause: safeErrorDetails(err) },
      'ddev registry cache ensure failed (runners will pull direct from Docker Hub)',
    );
    return false;
  }
}

/** The port in a URL, or null when it carries none / can't be parsed. */
function urlPort(url: string): number | null {
  try {
    const port = Number(new URL(url).port);
    return Number.isFinite(port) && port ? port : null;
  } catch {
    return null;
  }
}

/** Which of DDEV's reported Mailpit URLs may be offered to a browser on the HOST.
 *
 *  A reported URL is usable there only if its port is the one this runner actually
 *  published, and the two can legitimately disagree: `ddev config global --mailpit-*-port`
 *  is what we pin, but a project's own `.ddev/config.yaml` OVERRIDES global (DDEV says so in
 *  its own `--help`), and agents write to that file unprompted — the failure mode
 *  ddev-version-constraint.ts exists for. Dropping the endpoint on a mismatch degrades to
 *  "no host link" instead of a link that 404s.
 *
 *  Pure so the decision is unit-testable without docker (the rule this module follows for
 *  decideDdevRecovery / isHostPortCollision / ddevDbInternalPort). */
export function decideMailpitHostUrls(
  reported: DdevMailpitUrls | null,
  published: DdevPublishedPorts | null,
): Partial<DdevMailpitUrls> {
  if (!reported || !published) return {};
  return {
    ...(urlPort(reported.http) === published.http ? { http: reported.http } : {}),
    ...(urlPort(reported.https) === published.https ? { https: reported.https } : {}),
  };
}

/** The user-facing URLs for opening this task's DDEV app in their OWN browser: the
 *  project's *.ddev.site name on its published https/http ports. Ports come from the
 *  runner's labels (the real post-retry values); the hostname from the live primary_url.
 *  Empty when nothing was published (direct access off at runner start).
 *
 *  That name is the ONLY form offered, and a `localhost` twin is not a missing convenience
 *  — it cannot work. The runner's whole traefik config carries exactly one rule,
 *  `HostRegexp(^<project>\.ddev\.site$)`, and `default_config.yaml` holds only TLS stores,
 *  so there is no catch-all: MEASURED, `Host: localhost` is answered 404 while
 *  `Host: <project>.ddev.site:9999` answers 200 — the router strips the port and matches
 *  the NAME, on every entrypoint. Nothing here registers `additional_hostnames`. A
 *  `localhost` entry shipped in this list from 83897d67 until it was removed, and had
 *  never routed. `kind: 'localhost'` itself stays correct for `appRunnerAccessUrls`, whose
 *  port is published straight off the container with no router in front.
 *
 *  The project's Mailpit UI rides the same list when its ports were published, and is
 *  bound by the same rule. Its URLs come from DDEV rather than being composed, so a
 *  project that reconfigured or omitted Mailpit contributes nothing instead of a guess. */
export async function ddevAccessUrls(
  handle: DdevRunnerHandle,
  taskId: string,
): Promise<TaskAccessEndpoint[]> {
  const runner = await runnerIdForAccessUrls(ddevRunnerName(taskId), taskId);
  if (!runner) return [];
  const ports = await readDdevPublishedPorts(runner);
  if (!ports) return [];
  // ONE `describe -j` for both answers: this runs on every access-urls/db-access poll, and
  // the call carries a 30s timeout, so parsing the same output twice beats shelling twice.
  const described = await ddevExec(handle, 'describe -j', {
    timeoutMs: 30_000,
  });
  const primary = described.exitCode === 0 ? parseDdevPrimaryUrl(described.output) : null;
  let host: string | null = null;
  try {
    if (primary) host = new URL(primary).hostname;
  } catch {
    host = null;
  }
  if (!host) return [];
  const mailpit = decideMailpitHostUrls(
    described.exitCode === 0 ? parseDdevMailpitUrls(described.output) : null,
    await readDdevMailpitPorts(runner),
  );
  return [
    {
      kind: 'ddev-https',
      label: 'DDEV (HTTPS)',
      url: `https://${host}:${ports.https}`,
      trusted: ddevCaReady,
    },
    { kind: 'ddev-http', label: 'DDEV (HTTP)', url: `http://${host}:${ports.http}` },
    ...(mailpit.https
      ? [
          {
            kind: 'mailpit-https' as const,
            label: 'Mailpit (HTTPS)',
            url: mailpit.https,
            trusted: ddevCaReady,
          },
        ]
      : []),
    ...(mailpit.http
      ? [{ kind: 'mailpit' as const, label: 'Mailpit (HTTP)', url: mailpit.http }]
      : []),
  ];
}

/** Read an https/http host-port pair off a runner's labels, or null when either is
 *  missing (the ports were never reserved, so nothing was published). */
async function readPortPairLabels(
  name: string,
  httpsLabel: string,
  httpLabel: string,
  strict = false,
): Promise<DdevPublishedPorts | null> {
  try {
    const { stdout } = await exec(
      'docker',
      [
        'inspect',
        '-f',
        `{{index .Config.Labels "${httpsLabel}"}},{{index .Config.Labels "${httpLabel}"}}`,
        name,
      ],
      { timeout: 8_000 },
    ).catch(rethrowDockerFailure);
    const [hs, ht] = stdout.trim().split(',');
    const absent = (value: string | undefined): boolean => value === '' || value === '<no value>';
    if (absent(hs) && absent(ht)) return null;
    const https = Number(hs);
    const http = Number(ht);
    if (![https, http].every((port) => Number.isInteger(port) && port > 0 && port <= 65535)) {
      if (strict) throw new Error('Published-port labels are incomplete or invalid');
      return null;
    }
    return { https, http };
  } catch (cause) {
    if (strict) throw new Error(`Cannot inspect DDEV published ports for ${name}`, { cause });
    return null;
  }
}

/** Read a DDEV runner's published host ports from its labels, or null when direct
 *  access was off at start (no labels stamped). */
export async function readDdevPublishedPorts(
  name: string,
  opts: { strict?: boolean } = {},
): Promise<DdevPublishedPorts | null> {
  return readPortPairLabels(name, DDEV_HTTPS_PORT_LABEL, DDEV_HTTP_PORT_LABEL, opts.strict);
}

/** Read a DDEV runner's published Mailpit host ports from its labels, or null when they
 *  were never reserved — direct access off at runner start, or a runner created before
 *  Mailpit was surfaced. Either way there is no host link to offer. */
async function readDdevMailpitPorts(name: string): Promise<DdevPublishedPorts | null> {
  return readPortPairLabels(name, DDEV_MAILPIT_HTTPS_PORT_LABEL, DDEV_MAILPIT_HTTP_PORT_LABEL);
}

// --- Direct database access (DDEV) --------------------------------------------

/** A DDEV runner's reserved loopback DB host port (the post-collision value), or null
 *  when db access was off at runner start (no label stamped → nothing to expose). The
 *  authoritative source for both the socat listen port and the surfaced connection. */
export async function readDdevDbPort(name: string): Promise<number | null> {
  try {
    const { stdout } = await exec(
      'docker',
      ['inspect', '-f', `{{index .Config.Labels "${DDEV_DB_PORT_LABEL}"}}`, name],
      { timeout: 8_000 },
    );
    const port = Number(stdout.trim());
    return Number.isFinite(port) && port ? port : null;
  } catch {
    return null;
  }
}

/** The TCP port the DDEV db container listens on inside the project network, by engine:
 *  3306 for mysql/mariadb, 5432 for postgres (DDEV's db service defaults). */
export function ddevDbInternalPort(engine: string): number {
  return engine === 'postgres' ? 5432 : 3306;
}

/** The connection endpoint for the task's DDEV database when exposed on the host: the
 *  reserved loopback port (from the runner label) with DDEV's well-known default
 *  credentials, as a `database`-kind TaskAccessEndpoint the web renders as copyable
 *  fields + a ready connection URI. Empty when the port wasn't reserved (db access off
 *  at runner start). The CALLER gates on the per-task opt-in + the global flag. */
export async function ddevDbAccess(taskId: string, engine: string): Promise<TaskAccessEndpoint[]> {
  const runner = await findTaskRunner(ddevRunnerName(taskId), taskId);
  if (!runner) return [];
  const port = await readDdevDbPort(runner.id);
  if (!port) return [];
  const isPostgres = engine === 'postgres';
  const host = '127.0.0.1';
  const user = 'db';
  const password = 'db';
  const database = 'db';
  const scheme = isPostgres ? 'postgresql' : 'mysql';
  const label = isPostgres ? 'PostgreSQL' : engine === 'mariadb' ? 'MariaDB' : 'MySQL';
  return [
    {
      kind: 'database',
      label,
      url: `${scheme}://${user}:${password}@${host}:${port}/${database}`,
      engine,
      host,
      port,
      user,
      password,
      database,
    },
  ];
}

function ddevOutputTail(stdout: string, stderr = ''): string {
  return redactRunnerPipes(stdout, stderr).slice(-8000);
}

type DdevPipe = 'stdout' | 'stderr';
/** A tagged line has already passed through its own pipe's redactor. */
export type DdevLineSink = (line: string, pipe?: DdevPipe) => void;

/** Streamed output kept before it is redacted and cut to the tail. */
export const DDEV_STREAM_BUFFER_LIMIT = 200_000;

/** Keep each pipe's block state through buffer cuts. Progress has a key
 *  budget, while the tail withholds unfinished keys through EOF. Merge only
 *  the safe lines, in the order they completed. */
export function createDdevStreamTail(
  limit = DDEV_STREAM_BUFFER_LIMIT,
  limits: CredentialLineLimits = {},
) {
  type Continuation = { intact: boolean; complete: boolean };
  const pipe = () => ({
    joined: createCredentialStreamScanner(limits),
    recordMap: composerAuthLines(limits.composerAuthLines),
    continuation: undefined as Continuation | undefined,
    lines: [] as string[],
  });
  const pipes = { stdout: pipe(), stderr: pipe() };
  const order: { source: DdevPipe; withheld: boolean; continuation?: Continuation }[] = [];
  let size = 0;
  let tail = '';

  function flush(ending = '\n') {
    if (!order.length) return;
    const scan = (lines: string[]) => redactRunnerText(lines.join('\n')).split('\n');
    const clean = { stdout: scan(pipes.stdout.lines), stderr: scan(pipes.stderr.lines) };
    const index = { stdout: 0, stderr: 0 };
    const merged = order.map(({ source, withheld, continuation }) => {
      const line = clean[source][index[source]++];
      if (withheld || (continuation && !continuation.complete)) return CREDENTIAL_WITHHELD;
      return line ?? CREDENTIAL_WITHHELD;
    });
    tail = (tail + merged.join('\n') + ending).slice(-8000);
    for (const stream of Object.values(pipes)) {
      stream.lines.length = 0;
      if (stream.continuation) stream.continuation.intact = false;
    }
    order.length = 0;
    size = 0;
  }

  function push(
    line: string,
    source: DdevPipe = 'stdout',
    final = false,
    hideJoin = false,
  ): string {
    const stream = pipes[source];
    // A NUL can split a key header or separate env records. Advance both
    // readings on every line so either can withhold a multiline body.
    const text = stripAnsi(line.replaceAll('\0', '')).trim();
    const joined = stream.joined(text);
    const recordMap = stream.recordMap(
      line.includes('\0') ? stripAnsi(line.replaceAll('\0', ' ')).trim() : text,
    );
    const safe = recordMap ? CREDENTIAL_WITHHELD : joined.progress;
    stream.lines.push(line);

    // All parts share a verdict. Only defer to the batch scan if it has
    // the whole command, including the same backslash boundaries.
    const more = joined.more;
    if (more) stream.continuation ??= { intact: true, complete: false };
    const command = stream.continuation;
    if (command) {
      if (line.includes('\0') || line.includes('\x1b') || (more && !/\\\r?$/.test(line))) {
        command.intact = false;
      }
      if (!more) {
        command.complete = command.intact;
        stream.continuation = undefined;
      }
    }
    order.push({
      source,
      withheld:
        hideJoin ||
        joined.block ||
        recordMap ||
        (text !== line && !joined.composer && joined.progress === CREDENTIAL_WITHHELD),
      continuation: joined.composer ? command : undefined,
    });
    size += line.length + 1;
    if (final) flush('');
    else if (size > limit) flush();
    return hideJoin || line.includes('\0') ? CREDENTIAL_WITHHELD : safe;
  }

  return {
    push,
    finish(rest: string, extra?: string) {
      if (rest) push(rest, 'stdout', true);
      flush();
      return extra === undefined ? tail : (tail + '\n' + redactRunnerText(extra)).slice(-8000);
    },
  };
}

/** Both pipes of one streamed command: whole characters, bounded lines and the
 *  redacted tail. */
export function createDdevStreamReader(onLine?: DdevLineSink, limit = DDEV_STREAM_BUFFER_LIMIT) {
  const notice = `DDEV output line over ${limit} characters; the rest of this stream is withheld by secret policy.`;
  const tail = createDdevStreamTail(limit);
  const partial = { stdout: '', stderr: '' };
  let finished = false;
  // One decoder per pipe keeps a character split between two chunks whole.
  const decoder = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  // A line past the limit is not held. Its parts cannot be judged apart, and it
  // may open a block, so nothing more from that pipe is shown.
  const closed = new Set<DdevPipe>();
  const emit = (source: DdevPipe, line: string, final = false, hideJoin = false) => {
    const safe = tail.push(line, source, final, hideJoin);
    if (line.trim() && safe) onLine?.(safe, source);
  };
  const read = (source: DdevPipe, text: string) => {
    if (closed.has(source)) return;
    partial[source] += text;
    let nl: number;
    // A line past the limit is withheld however the chunks fell, even when its
    // newline arrived in the chunk that crossed the limit.
    while ((nl = partial[source].indexOf('\n')) >= 0 && nl <= limit) {
      emit(source, partial[source].slice(0, nl));
      partial[source] = partial[source].slice(nl + 1);
    }
    if (partial[source].length > limit) {
      partial[source] = '';
      closed.add(source);
      log.warn(
        { pipe: source, limit },
        'DDEV output line over the stream limit; the rest of the pipe is withheld',
      );
      emit(source, notice);
    }
  };

  return {
    notice,
    write(source: DdevPipe, chunk: Buffer) {
      // A child error can settle the command before its pipes stop delivering data.
      if (finished) return;
      read(source, decoder[source].write(chunk));
    },
    finish(extra?: string): string {
      finished = true;
      read('stdout', decoder.stdout.end());
      read('stderr', decoder.stderr.end());
      // A value can straddle the pipes, even if its first part already
      // matches alone. Check both joins before either callback, but let
      // each pipe's batch scanner see its original continuation.
      const { stdout, stderr } = partial;
      const hideJoin =
        !!stdout &&
        !!stderr &&
        [stdout, stdout + stderr, stdout + ' ' + stderr].some((text) =>
          redactRunnerText(text).includes(CREDENTIAL_WITHHELD),
        );
      // Separate two unterminated lines without adding a trailing newline.
      if (stdout) emit('stdout', stdout, !stderr, hideJoin);
      if (stderr) emit('stderr', stderr, true, hideJoin);
      partial.stdout = '';
      partial.stderr = '';
      let output = tail.finish('', extra);
      // Later output on the other pipe can push the notice out of the tail.
      if (closed.size && !output.includes(notice)) output = (output + '\n' + notice).slice(-8000);
      return output;
    },
  };
}

// A password in dbinfo can cause redaction to withhold the entire JSON
// line. Preserve the fields the status, rename, backup and URL probes read in that case.
function describeTail(stdout: string, stderr: string): string {
  const clean = ddevOutputTail(stdout, stderr);
  if (parseDdevProjectStatus(clean)) return clean;
  const output = stdout + stderr;
  const status = parseDdevProjectStatus(output);
  const database = describedDatabase(output);
  if (!status && !database) return clean;
  const mailpit = parseDdevMailpitUrls(output);
  return ddevOutputTail(
    JSON.stringify({
      raw: {
        status,
        name: describedProjectName(output),
        ...database,
        primary_url: parseDdevPrimaryUrl(output),
        mailpit_url: mailpit?.http,
        mailpit_https_url: mailpit?.https,
      },
    }),
  );
}

type DdevCommandResult = RunnerExecResult & {
  killed?: boolean;
  signal?: NodeJS.Signals;
  timedOut?: boolean;
  errorClass?: string;
};

// Preserve host failures that an exit code alone cannot distinguish from an ordinary exit.
function execFailure(err: Error & Partial<ExecException>) {
  const { name } = safeErrorDetails(err);
  const timedOut =
    err.code === 'ETIMEDOUT' || (err.code == null && err.killed && err.signal === 'SIGTERM');
  return {
    ...(name !== 'Error' && { errorClass: name }),
    ...(err.killed && { killed: true }),
    ...(err.signal && { signal: err.signal }),
    ...(timedOut && { timedOut }),
  };
}

function commandFailureDetails(result: DdevCommandResult) {
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut ?? result.exitCode === 124,
    signal: result.signal ?? null,
    errorClass: result.errorClass ?? 'Error',
  };
}

type DdevExecOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  onAcquisitionError?: (err: unknown) => never;
} & ({ onLine?: DdevLineSink; smoke?: false } | { onLine?: never; smoke: true });

/** Run a ddev subcommand inside the runner as the non-root `ddev` user, in the
 *  project dir. Returns combined output + an exit code (0 on success). */
async function ddevExecOnce(
  handle: DdevRunnerHandle,
  ddevArgs: string,
  opts: DdevExecOptions = {},
): Promise<DdevCommandResult> {
  opts.signal?.throwIfAborted();
  // Live progress requested: stream line-by-line rather than buffering (the
  // buffered path below returns nothing until a multi-minute op completes).
  if (opts.onLine) {
    const res = await ddevExecStreaming(
      handle,
      ddevArgs,
      opts.onLine,
      opts.timeoutMs ?? 600_000,
      opts.signal,
    );
    opts.signal?.throwIfAborted();
    return res.exitCode === 0
      ? res
      : { ...res, output: `${res.output}${await staleHandleNote(handle)}` };
  }
  const command = buildDdevCommand(handle.projectDir, ddevArgs, opts.timeoutMs ?? 600_000);
  const id = await taskRunnerId(handle);
  try {
    const { stdout, stderr } = await exec(
      'docker',
      ['exec', '-u', 'ddev', id, 'bash', '-lc', command.shell],
      { signal: opts.signal, timeout: command.hostTimeoutMs, maxBuffer: 10 * 1024 * 1024 },
    );
    opts.signal?.throwIfAborted();
    if (opts.smoke) return smokeResult(0, stdout, stderr);
    // Keep the TAIL: ddev's result/error lands at the END, after verbose
    // image-pull progress. Slicing the head drops the actual failure line (e.g.
    // a `ddev start` container-readiness timeout), leaving only pull noise.
    // The merged configuration is parsed internally. Never cut the YAML
    // or replace entire lines of it before checking database omission.
    if (ddevArgs === 'utility configyaml --full-yaml')
      return { exitCode: 0, output: stdout + stderr };
    if (ddevArgs === 'describe -j') return { exitCode: 0, output: describeTail(stdout, stderr) };
    return { exitCode: 0, output: ddevOutputTail(stdout, stderr) };
  } catch (err) {
    opts.signal?.throwIfAborted();
    const e = err as { stdout?: string; stderr?: string; code?: number };
    if (opts.smoke) {
      const stderr = (e.stderr ?? '') + (await staleHandleNote(handle));
      return smokeResult(e.code ?? 1, e.stdout, stderr);
    }
    // A host timeout kills the describe client without an exit code. Use the same
    // timeout code as the runner so both override checks can report it accurately.
    const failure = execFailure(err as ExecException);
    const describeTimeout = ddevArgs === 'describe -j' && failure.timedOut;
    const clean = redactRunnerPipes(e.stdout, e.stderr);
    const output = ddevArgs.startsWith('snapshot restore ')
      ? scrubBootOutput(clean, handle.projectDir)
      : clean;
    return {
      ...failure,
      exitCode: describeTimeout ? 124 : (e.code ?? 1),
      output: `${output.slice(-8000)}${await staleHandleNote(handle)}`,
    };
  }
}

/** Docker exec outlives its host client. Keep startup/restart exclusion inside the runner
 * so a worker hot reload cannot overlap an orphaned DDEV compose operation. The lock lives
 * outside the repository. Lock acquisition and command execution have separate budgets,
 * enforced inside the runner; the host allows both plus TERM/KILL and transport grace. */
export function buildDdevCommand(
  projectDir: string,
  ddevArgs: string,
  timeoutMs: number,
): { shell: string; hostTimeoutMs: number } {
  // Retry has already checked the live server version. Never queue another migration
  // behind one that could finish while we wait and make that check stale.
  if (/^utility\s+migrate-database(?:\s|$)/.test(ddevArgs))
    return buildDdevLockedCommand(projectDir, `ddev ${ddevArgs}`, timeoutMs, 0);
  const lifecycle = /^(?:start|stop|restart|snapshot|export-db)(?:\s|$)/.test(ddevArgs);
  if (!lifecycle) {
    return {
      shell: `cd ${projectDir} && ${withWebContainerDeadline(ddevArgs, timeoutMs)}`,
      hostTimeoutMs: timeoutMs,
    };
  }
  return buildDdevLockedCommand(projectDir, `ddev ${ddevArgs}`, timeoutMs);
}

/** Characters that make an unquoted word something only the shell can resolve: an expansion, an
 *  operator or redirection, a glob or brace pattern, or a newline (a command separator). */
const SHELL_OPAQUE = '$`;|&<>()*?[]{}\n';

/** The bash word starting at or after `from`, quotes removed, with its source end; null at the end
 *  of `text`; 'opaque' for anything only the shell can resolve (see SHELL_OPAQUE, a comment, a
 *  tilde, a line continuation, an open quote). */
function nextShellWord(
  text: string,
  from: number,
): { value: string; end: number } | null | 'opaque' {
  const blank = (ch: string | undefined) => ch === ' ' || ch === '\t';
  let i = from;
  while (blank(text[i])) i++;
  if (i >= text.length) return null;
  if (text[i] === '#' || text[i] === '~') return 'opaque';
  let value = '';
  while (i < text.length && !blank(text[i])) {
    const ch = text[i]!;
    if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) return 'opaque';
      value += text.slice(i + 1, close);
      i = close + 1;
    } else if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '$' || text[i] === '`') return 'opaque';
        if (text[i] === '\\' && text[i + 1] === '\n') return 'opaque';
        if (text[i] === '\\' && '$`"\\'.includes(text[i + 1] ?? '')) i++;
        value += text[i];
        i++;
      }
      if (i >= text.length) return 'opaque';
      i++;
    } else if (ch === '\\') {
      if (i + 1 >= text.length || text[i + 1] === '\n') return 'opaque';
      value += text[i + 1];
      i += 2;
    } else if (SHELL_OPAQUE.includes(ch)) {
      return 'opaque';
    } else {
      value += ch;
      i++;
    }
  }
  return { value, end: i };
}

/** ddev exec's value flags; the rest are boolean (`--raw` among them, set by any `--raw=` too,
 *  since ddev reads whether the flag was given). */
const DDEV_EXEC_VALUE_SHORT = 'sdup';
const DDEV_EXEC_VALUE_LONG = ['--service', '--dir', '--user', '--project'];

/** `exec`'s flags read the way pflag reads them: where they end (`end`, after a `--` separator;
 *  `flagsEnd`, before it), whether `--raw` is set and which service runs the command. Null when
 *  the args are not an exec, or its head holds something only the shell can resolve. */
function ddevExecHead(
  args: string,
): { end: number; flagsEnd: number; raw: boolean; service: string } | null {
  const first = nextShellWord(args, 0);
  if (first === null || first === 'opaque' || first.value !== 'exec') return null;
  let end = first.end;
  let raw = false;
  let service = 'web';
  for (;;) {
    const word = nextShellWord(args, end);
    if (word === 'opaque') return null;
    if (word === null || !word.value.startsWith('-') || word.value === '-') {
      return { end, flagsEnd: end, raw, service };
    }
    if (word.value === '--') return { end: word.end, flagsEnd: end, raw, service };
    let valueFlag: string | undefined;
    let inline: string | undefined;
    if (word.value.startsWith('--')) {
      const eq = word.value.indexOf('=');
      const name = eq < 0 ? word.value : word.value.slice(0, eq);
      if (name === '--raw') raw = true;
      if (DDEV_EXEC_VALUE_LONG.includes(name)) {
        valueFlag = name;
        if (eq >= 0) inline = word.value.slice(eq + 1);
      }
    } else {
      for (let k = 1; k < word.value.length; k++) {
        const c = word.value[k]!;
        if (!DDEV_EXEC_VALUE_SHORT.includes(c)) continue;
        valueFlag = `-${c}`;
        const attached = word.value.slice(k + 1);
        if (attached !== '') inline = attached.startsWith('=') ? attached.slice(1) : attached;
        break;
      }
    }
    end = word.end;
    if (valueFlag === undefined) continue;
    let value = inline;
    if (value === undefined) {
      const next = nextShellWord(args, end);
      if (next === null || next === 'opaque') return null;
      value = next.value;
      end = next.end;
    }
    if (valueFlag === '-s' || valueFlag === '--service') service = value;
  }
}

/** The line ddev's quoteArgs (cmd/ddev/cmd/exec.go) builds for a non-raw exec: one word as is;
 *  from two up, a word holding `" \t\r\n#` double-quoted with `"` escaped. */
function ddevQuoteArgs(words: string[]): string {
  if (words.length < 2) return words.join(' ');
  return words.map((w) => (/[" \t\r\n#]/.test(w) ? `"${w.replaceAll('"', '\\"')}"` : w)).join(' ');
}

/** Killing the runner's ddev client leaves the command running in the web container, so a
 *  web-container `exec` carries its own deadline, just under the host's. Anything else passes through.
 *  A non-raw exec's words are joined the way ddev joins them and run raw under one `bash -c`. */
function withWebContainerDeadline(ddevArgs: string, timeoutMs: number): string {
  const head = ddevExecHead(ddevArgs);
  const rest = head === null ? '' : ddevArgs.slice(head.end);
  // Another service's image need not carry GNU timeout.
  if (head === null || rest.trim() === '' || head.service !== 'web') return `ddev ${ddevArgs}`;
  const deadline = `timeout --kill-after=5s ${Math.max(1, Math.ceil(timeoutMs / 1000) - 10)}s`;
  if (head.raw) return `ddev ${ddevArgs.slice(0, head.end)} ${deadline}${rest}`;
  // Only a plain word list is wrapped: anything the runner's shell must resolve stays unwrapped.
  const words: string[] = [];
  for (let at = head.end; ;) {
    const word = nextShellWord(ddevArgs, at);
    if (word === null) break;
    if (word === 'opaque') return `ddev ${ddevArgs}`;
    words.push(word.value);
    at = word.end;
  }
  return `ddev ${ddevArgs.slice(0, head.flagsEnd)} --raw -- ${deadline} bash -c ${shellQuote(ddevQuoteArgs(words))}`;
}

const DDEV_LIFECYCLE_LOCK = '/tmp/haive-ddev-lifecycle.lock';
const DDEV_LIFECYCLE_WAIT_SECONDS = 900;

function buildDdevLockedCommand(
  projectDir: string,
  command: string,
  timeoutMs: number,
  waitSeconds = DDEV_LIFECYCLE_WAIT_SECONDS,
): { shell: string; hostTimeoutMs: number } {
  const wait = waitSeconds === 0 ? '--nonblock' : `--timeout ${waitSeconds}`;
  const runSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return {
    shell: `cd ${projectDir} && flock --exclusive --conflict-exit-code 75 ${wait} ${DDEV_LIFECYCLE_LOCK} timeout --kill-after=10s ${runSeconds}s ${command}`,
    hostTimeoutMs: (waitSeconds + runSeconds + 15) * 1000,
  };
}

/** `runnerHandleForTask` and `startDdevRunner` both build `projectDir` this way, so the repo
 *  subpath a repair needs is recoverable from any handle. */
const RUNNER_PROJECT_PREFIX = '/repos/';

/** What to add to a FAILED exec whose handle names a subpath the container did not boot with.
 *
 *  Eleven call sites build a handle from `runnerHandleForTask` rather than through
 *  `ensureDdevStarted`, so none of them sees the boot-subpath check. While the whole volume was
 *  mounted any subpath resolved; with one subpath mounted, a handle for another lands in the empty
 *  directory docker creates for the mount point, and `ddev` then reports "not a DDEV project"
 *  rather than a mount mismatch. Naming it costs one `docker inspect`, and only on a failure. */
async function staleHandleNote(handle: DdevRunnerHandle): Promise<string> {
  if (!handle.projectDir.startsWith(RUNNER_PROJECT_PREFIX)) return '';
  const want = handle.projectDir.slice(RUNNER_PROJECT_PREFIX.length);
  if ((await runnerSubpathVerdict(handle.container, want)) !== 'other') return '';
  return `\n[haive] this runner was created for another workspace, not ${want} — it has to be recreated (a Retry that cleared 01-worktree-setup's output is the usual cause).`;
}

/**
 * Run a ddev command, and if it died on an apt version pin the package repo has rolled off,
 * drop the pin and run it once more.
 *
 * Keyed on the FAILURE rather than on the verb, because the image build is not the start
 * command's to trigger: task 75d8cbab's retry rebuilt inside `ddev import-db`, since `ddev
 * describe` answered and ensureDdevStarted started nothing. Any command that reconciles the
 * project can rebuild its images.
 *
 * Applied wherever a ddev command can rebuild an image. `ddevExec` is not the single
 * funnel it looks like — {@link ddevImportDb} composes its own shell (a pg_restore pipeline)
 * and goes straight to runnerShellStreaming, which is exactly the call site that failed.
 *
 * Costs nothing on the normal path: a zero exit returns immediately, and a non-zero one only
 * pays a regex that matches nothing. Cannot loop — `run` is the raw spawn, and the repair is
 * idempotent anyway (the second read finds no pin and returns null).
 */
async function withAptPinRepair<T extends { exitCode: number; output: string } | null>(
  handle: DdevRunnerHandle,
  run: (repairedBuildError?: string) => Promise<T>,
  onLine?: DdevLineSink,
): Promise<T> {
  const result = await run();
  if (!result || result.exitCode === 0 || !isDdevAptPinFailure(result.output)) return result;
  if (!handle.projectDir.startsWith(RUNNER_PROJECT_PREFIX)) return result;
  const repoSubpath = handle.projectDir.slice(RUNNER_PROJECT_PREFIX.length);
  const repaired = await repairAptVersionPins(handle.container, repoSubpath, result.output, onLine);
  return repaired ? run(result.output) : result;
}

/** Run a ddev subcommand in the runner, repairing a rolled-off apt pin if one kills it. */
export function ddevExec(
  handle: DdevRunnerHandle,
  ddevArgs: string,
  opts: DdevExecOptions = {},
): Promise<DdevCommandResult> {
  return whileRunnerBusy(handle.container, () =>
    withAptPinRepair(handle, () => ddevExecOnce(handle, ddevArgs, opts), opts.onLine),
  ).catch(opts.onAcquisitionError ?? runnerWaitFailure);
}

/** How much of DDEV's own output a bring-up failure quotes. The TAIL: ddev's verdict lands
 *  at the END, after image-pull and container-creation noise. */
const DDEV_OUTPUT_TAIL = 1500;

/** Lines of each container's log to quote, and the ceiling shared by boot diagnostics and 08a.
 *  Sized so DDEV_OUTPUT_TAIL plus this, headings included, stays under 5000 characters: inside the
 *  6000 excerptDiagnosis keeps whole, so the cause reaches the fix agent uncut. */
const CONTAINER_LOG_TAIL_LINES = 80;
const CONTAINER_LOG_MAX_CHARS = 3000;
const BOOT_DIAGNOSTICS_MAX_CHARS = 1000;

/** Heading for the captured block. Ours, not DDEV's or docker's. */
const CONTAINER_LOG_HEADING = '--- DDEV web/db container logs ---';

/** Per-container separator the capture script emits and {@link budgetContainerLogs} reads
 *  back. Ours, not docker's, and a sentinel rather than a plain `=== name ===` heading so a
 *  log line that merely looks like a heading can never be mistaken for one. */
const LOG_BLOCK_SENTINEL = '@@HAIVE-DDEV-LOG@@';
const LOG_FAILURE = '@@HAIVE-DDEV-LOG-FAILED@@';
const NO_DB = '@@HAIVE-DDEV-NO-DB@@';

function processContainerLogs(raw: string, marker: string, maxChars: number, complete: boolean) {
  const blocks = ('\n' + raw)
    .split('\n' + marker)
    .slice(1)
    .map((block) => {
      const end = block.indexOf('\n');
      return {
        name: block.slice(0, end).trim(),
        body: end < 0 ? '' : redactRunnerText(block.slice(end + 1)).trim(),
      };
    });
  if (!blocks.length)
    return { tail: redactRunnerText(raw).trim().slice(-maxChars), complete: false };
  return {
    tail: renderContainerLogs(blocks, maxChars),
    complete: complete && blocks.every((block) => !!block.body),
  };
}

/**
 * The captured containers' logs, each trimmed to its own share of `maxChars`.
 *
 * Slicing the CONCATENATION instead is what made task 3b7b8140 undiagnosable: db's mysqld
 * boot trace (its `/start.sh` runs `set -x`, so every line is echoed twice) is on its own
 * larger than the whole budget, and it is captured last — so the tail-slice kept only db and
 * dropped the web block entirely. Web is precisely the container that had exited, so the one
 * log that named the cause was the one guaranteed to be thrown away.
 *
 * Budgeting per block instead: the shortest block is served first and releases whatever it
 * does not use to the rest, so a quiet container never costs a noisy one its share and a
 * noisy one can still spend the whole budget when it is alone. Blocks are rendered in
 * capture order, tails kept — the failing command is the last thing a container logs.
 */
export function budgetContainerLogs(raw: string, maxChars: number): string {
  return processContainerLogs(raw, LOG_BLOCK_SENTINEL, maxChars, true).tail;
}

function renderContainerLogs(captured: { name: string; body: string }[], maxChars: number) {
  const blocks = captured.filter((block) => block.body);
  if (!blocks.length) return '';
  const headings = blocks.map(({ name }) => '=== ' + name + ' ===\n');
  const kept = new Array<string>(blocks.length);
  const shortestFirst = blocks
    .map((_, i) => i)
    .sort((a, b) => blocks[a]!.body.length - blocks[b]!.body.length);
  let remaining = maxChars - headings.join('\n').length;
  let left = blocks.length;
  for (const i of shortestFirst) {
    const share = Math.max(0, Math.floor(remaining / left));
    // `slice(-0)` returns the WHOLE string, so a zero share has to short-circuit.
    kept[i] = share === 0 ? '' : blocks[i]!.body.slice(-share);
    remaining -= kept[i]!.length;
    left -= 1;
  }
  return blocks
    .map((_, i) => headings[i]! + kept[i])
    .join('\n')
    .trim()
    .slice(-maxChars);
}

/**
 * Tail of the project's web and db container logs, for a bring-up that failed.
 *
 * DDEV's own output says only "web container exited" / "failed to become ready" and then
 * points at `ddev logs -s web`; the cause — an nginx `[emerg]`, an apache syntax error, a
 * failed entrypoint script — exists ONLY inside the container. Without this the error we
 * store, render and hand to the fix agent names no cause at all, which is how task a0d1bbf9
 * spent nine rounds and ~5 days on an undiagnosable failure.
 *
 * Goes through `docker logs` rather than `ddev logs -s web` because by this point the
 * container is typically EXITED, and docker reads a stopped container's logs while DDEV can
 * refuse once the project is down. Containers are selected by DDEV's own labels, which are
 * structural — `com.ddev.approot` is the project dir we already hold — rather than by
 * reconstructing the `ddev-<project>-web` name.
 *
 * The script reports failures on its own stderr. Container stderr goes to the same
 * block as its stdout. Keep collecting after a failure so a sibling can still explain it.
 */
async function readContainerLogs(
  handle: DdevRunnerHandle,
  purpose: 'boot' | 'evidence',
  maxChars: number,
): Promise<{ tail: string; complete: boolean }> {
  // A log line imitating a separator must not reset an open credential block.
  const marker = LOG_BLOCK_SENTINEL + randomBytes(16).toString('hex') + ':';
  const script = `
failed=0
fail() {
  printf '\\n%s\\n' "${LOG_FAILURE} $*" >&2
  failed=1
}
for service in web db; do
  names=$(docker ps -a --filter ${shellQuote('label=com.ddev.approot=' + handle.projectDir)} --filter "label=com.docker.compose.service=$service" --format '{{.Names}}')
  listing=$?
  if [ "$listing" -ne 0 ]; then
    fail list "$service" "$listing"
  elif [ -z "$names" ]; then
    if [ "$service" = web ]; then fail missing web; else printf '\\n%s\\n' "${NO_DB}" >&2; fi
  fi
  for c in $names; do
    printf '\\n%s%s\\n' '${marker}' "$c"
    docker logs --tail ${CONTAINER_LOG_TAIL_LINES} "$c" 2>&1
    status=$?
    if [ "$status" -ne 0 ]; then fail read "$c" "$status"; fi
  done
done
exit "$failed"`;
  let result: { stdout: string; stderr: string };
  try {
    result = await whileRunnerBusy(handle.container, async () =>
      exec('docker', ['exec', await taskRunnerId(handle), 'sh', '-c', script], {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      }),
    );
  } catch (error) {
    // Either pipe may end inside a credential when execFile stops the reader.
    // A normal failure exit still has complete pipes, even without a final LF.
    const failure: Partial<ExecException> = error instanceof Error ? error : {};
    const interrupted =
      failure.killed ||
      failure.signal ||
      failure.code === 'ETIMEDOUT' ||
      failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    const captured = (pipe: unknown) => {
      if (typeof pipe !== 'string') return '';
      return interrupted ? pipe.slice(0, pipe.lastIndexOf('\n') + 1) : pipe;
    };
    const stdout = captured(failure.stdout);
    let diagnostics = '';
    if (purpose === 'boot') {
      const stderr = captured(failure.stderr)
        .split('\n')
        .filter((line) => !line.startsWith(LOG_FAILURE) && !line.startsWith(NO_DB))
        .join('\n');
      diagnostics = redactRunnerText(stderr).trim().slice(-BOOT_DIAGNOSTICS_MAX_CHARS);
    }
    if (!diagnostics) return processContainerLogs(stdout, marker, maxChars, false);
    // Reserve room before sharing the remaining budget between web and db.
    const remaining = maxChars - diagnostics.length - 1;
    const logs = remaining > 0 ? processContainerLogs(stdout, marker, remaining, false).tail : '';
    return {
      tail: logs ? logs + '\n' + diagnostics : diagnostics.slice(-maxChars),
      complete: false,
    };
  }
  const complete =
    purpose === 'evidence' &&
    !result.stderr.includes(LOG_FAILURE) &&
    (!result.stderr.includes(NO_DB) || (await explicitlyOmitsDatabase(handle).catch(() => false)));
  return processContainerLogs(result.stdout, marker, maxChars, complete);
}

export function ddevContainerLogEvidence(
  handle: DdevRunnerHandle,
  maxChars = CONTAINER_LOG_MAX_CHARS,
) {
  return readContainerLogs(handle, 'evidence', maxChars);
}

/** Boot diagnostics are best effort. */
export async function ddevContainerFailureLogs(handle: DdevRunnerHandle): Promise<string> {
  return (await readContainerLogs(handle, 'boot', CONTAINER_LOG_MAX_CHARS)).tail;
}

/** Tail of `text` capped at `max` chars, started at a line boundary. A raw cut lands
 *  mid-word ("ddev restart failed: ure-add-ddev/.ddev/…" was what task 3b7b8140 actually
 *  showed), which reads as corruption to the user and to the fix agent alike. Only ever
 *  drops the one partial line the cut created. */
function tailFromLineStart(text: string, max: number): string {
  const cut = text.slice(-max);
  if (cut.length === text.length) return cut;
  const nl = cut.indexOf('\n');
  return nl === -1 ? cut : cut.slice(nl + 1);
}

// DDEV 1.25.3 prints this prompt as four fixed lines. Match only that text, so an error
// printed between an unanswered question and a later prompt is kept.
const DDEV_CONVERSION_PROMPT = (() => {
  const question = /Is it OK to attempt conversion\b[^?\r\n]*\?[ \t]*/.source;
  const backup = /This will export your database, create a snapshot,[ \t]*/.source;
  const conversion = /then destroy your current database and import into the new database type\./
    .source;
  const scope = /It only migrates the 'db' database[ \t]*/.source;
  const choice = /\[Y\/n\][ \t]*/.source;
  const answer = /\(yes\):[ \t]*/.source;
  const end = /(?:\r?\n)?/.source;
  return [
    new RegExp(
      String.raw`${question}\r?\n${backup}\r?\n${conversion}[ \t]*\r?\n${scope}${choice}${answer}${end}`,
      'gi',
    ),
    new RegExp(question + end, 'gi'),
    new RegExp(String.raw`^${backup}\r?\n?`, 'gim'),
    new RegExp(String.raw`^${conversion}\r?\n?`, 'gim'),
    new RegExp(`(?:${scope})?${choice}(?:${answer})?${end}`, 'gi'),
  ];
})();

// DDEV can print the first error immediately after the answer prompt on the
// same line. Remove just the prompt before taking the diagnostic tail.
function cleanDdevFailureOutput(output: string): string {
  let clean = stripAnsi(output);
  for (const pattern of DDEV_CONVERSION_PROMPT) clean = clean.replace(pattern, '');
  return clean;
}

/**
 * Failure message for a `ddev start`/`restart`/`migrate`/`rename` that returned non-zero:
 * DDEV's own output tail, then the container logs that actually explain it.
 *
 * The logs are appended AFTER the slice deliberately. That truncation is applied before the
 * Error is ever constructed, so it is what decides both what `fixLoopOnError` classifies and
 * what the fix agent reads; appending inside it would let a long DDEV tail push the cause
 * straight back out again.
 */
export async function ddevFailureMessage(
  handle: DdevRunnerHandle,
  prefix: string,
  ddevOutput: string,
): Promise<string> {
  const output = cleanDdevFailureOutput(ddevOutput);
  const head = `${prefix}: ${tailFromLineStart(output, DDEV_OUTPUT_TAIL)}`;
  const logs = stripAnsi(await ddevContainerFailureLogs(handle));
  return logs ? `${head}\n\n${CONTAINER_LOG_HEADING}\n${logs}` : head;
}

/** How a DB dump has to be fed to DDEV. */
export interface DumpImportFormat {
  /** The dump is a pg_dump ARCHIVE (`-Fc` custom or `-Ft` tar) rather than plain
   *  SQL, so it has to go through pg_restore before anything can psql it. */
  pgRestore: boolean;
  /** The file itself is gzip-compressed (someone ran `gzip dump.backup`), so it
   *  has to be inflated before the archive underneath can be read. */
  gzipped: boolean;
}

/** Enough of the dump to cover the tar `ustar` magic at offset 257. */
const DUMP_HEAD_BYTES = 512;

/** Offset of the `ustar` magic in a POSIX tar header. */
const TAR_MAGIC_OFFSET = 257;

/** The head of `<anchor>/<rel>`, or null when it cannot be read. */
async function readHead(anchor: string, rel: string, n: number): Promise<Buffer | null> {
  const fh = await openFileNoFollow(anchor, rel, 'read').catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** The head of `<anchor>/<rel>` AFTER gzip inflation, without reading (or inflating)
 *  the whole file — a dump is gigabytes. Null when it does not inflate.
 *
 *  The descriptor is closed EXPLICITLY, not left to the stream: this tears the stream down at `n`
 *  bytes, which is exactly the shape that leaks a FileHandle on Node 26 — a handle reclaimed by the
 *  collector is a fatal `ERR_INVALID_STATE`, and PR 8's host CI failure was that, with every test
 *  passing. Closing twice is a no-op, so the `finally` is safe after a normal end too. */
async function readGunzippedHead(anchor: string, rel: string, n: number): Promise<Buffer | null> {
  const fh = await openFileNoFollow(anchor, rel, 'read').catch(() => null);
  if (!fh) return null;
  try {
    return await new Promise((resolve) => {
      const src = fh.createReadStream({ autoClose: false });
      const gz = createGunzip();
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const done = (value: Buffer | null): void => {
        if (settled) return;
        settled = true;
        src.destroy();
        gz.destroy();
        resolve(value);
      };
      src.on('error', () => done(null));
      // Tearing the stream down at `n` bytes makes gz emit a premature-close error;
      // `settled` swallows it, as it does any real inflate failure (-> null).
      gz.on('error', () => done(null));
      gz.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= n) done(Buffer.concat(chunks).subarray(0, n));
      });
      gz.on('end', () => done(Buffer.concat(chunks)));
      src.pipe(gz);
    });
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Whether `head` opens a pg_dump archive, i.e. something only pg_restore reads.
 *
 *  - `-Fc` (custom; pgAdmin's "Backup" and most PostgreSQL tooling) starts with the
 *    ASCII magic `PGDMP`.
 *  - `-Ft` (tar) is a POSIX tar whose FIRST member is the archive's own `toc.dat`.
 *    That first-member check is what separates it from a user tarball wrapped around
 *    a `.sql` file, which `ddev import-db` unpacks perfectly well on its own and
 *    which must therefore keep taking the plain path.
 *
 *  Plain-SQL dumps match neither. */
function isPgArchiveHead(head: Buffer): boolean {
  if (head.subarray(0, 5).toString('latin1') === 'PGDMP') return true;
  return (
    head.length >= TAR_MAGIC_OFFSET + 5 &&
    head.subarray(TAR_MAGIC_OFFSET, TAR_MAGIC_OFFSET + 5).toString('latin1') === 'ustar' &&
    head.subarray(0, 8).toString('latin1') === 'toc.dat\0'
  );
}

/** Classify a dump by its CONTENT, on the WORKER filesystem (the haive_repos
 *  volume), before it is handed to the runner. Content, not filename: PostgreSQL
 *  backups carry whatever extension the tool that wrote them felt like
 *  (`.backup`, `.dump`, `.pgsql`, none at all).
 *
 *  An unreadable file classifies as plain — the import then takes the plain path
 *  and `ddev import-db` reports the real problem. */
export async function sniffDumpFormat(anchor: string, rel: string): Promise<DumpImportFormat> {
  const raw = await readHead(anchor, rel, DUMP_HEAD_BYTES);
  if (!raw) return { pgRestore: false, gzipped: false };
  const gzipped = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  const head = gzipped ? await readGunzippedHead(anchor, rel, DUMP_HEAD_BYTES) : raw;
  if (!head) return { pgRestore: false, gzipped };
  return { pgRestore: isPgArchiveHead(head), gzipped };
}

/** Shell command (run in the runner, from `projectDir`) that loads `dumpRunnerPath`
 *  into the project's DDEV database.
 *
 *  `ddev import-db` only ever accepts plain SQL — optionally gzipped or wrapped in a
 *  tar/zip archive around a `.sql` — because it pipes the bytes straight into
 *  `mysql`/`psql`. A pg_dump archive is a binary container that psql cannot read, so
 *  ddev rejects it up front ("provided path is not a .sql file or archive") and it
 *  never reaches the db container.
 *
 *  So convert first: `pg_restore` ships in the postgres db container (version-matched
 *  to the engine, unlike anything on the runner), reads the archive on stdin — both
 *  the custom and the tar format restore sequentially, no seeking — and writes plain
 *  SQL on stdout, which is piped into `ddev import-db` on stdin. DDEV therefore still
 *  owns the drop/recreate of the database and its post-import hooks; only the format
 *  conversion is added. An externally gzipped archive gets a `gzip -dc` stage in
 *  front (ddev only inflates by extension, and only for `.sql.gz`).
 *
 *  `--no-owner --no-privileges` because the dump's original roles do not exist in
 *  DDEV (it has a single `db` role) and their `ALTER ... OWNER TO` / `GRANT`
 *  statements would otherwise error out. `pipefail` so a failing pg_restore is not
 *  masked by a `ddev import-db` that happily imports the truncated stream it received.
 *
 *  `dumpRunnerPath` is interpolated unquoted, as the plain path always was: it is
 *  built by the api from `_uploads/<uuid>/db-<uuid>.<ext>` with `ext` restricted to
 *  `[a-z0-9.]{1,16}` (see dumpDiskExtension). */
export function buildDdevImportCommand(
  projectDir: string,
  dumpRunnerPath: string,
  format: DumpImportFormat,
): string {
  if (!format.pgRestore) return `cd ${projectDir} && ddev import-db --file=${dumpRunnerPath}`;
  const restore = 'ddev exec -s db pg_restore --no-owner --no-privileges -f -';
  const toSql = format.gzipped
    ? `gzip -dc < ${dumpRunnerPath} | ${restore}`
    : `${restore} < ${dumpRunnerPath}`;
  return `cd ${projectDir} && set -o pipefail && ${toSql} | ddev import-db`;
}

/** Import a DB dump into the project's DDEV database, streaming progress lines.
 *  `format` comes from sniffDumpFormat (see buildDdevImportCommand). */
export function ddevImportDb(
  handle: DdevRunnerHandle,
  dumpRunnerPath: string,
  opts: {
    format?: DumpImportFormat;
    timeoutMs?: number;
    onLine?: DdevLineSink;
    stdin?: FileHandle;
    signal?: AbortSignal;
  } = {},
): Promise<{ exitCode: number; output: string }> {
  const format = opts.format ?? { pgRestore: false, gzipped: false };
  const cmd = opts.stdin
    ? `cd ${handle.projectDir} && set -o pipefail && ${format.gzipped ? 'gzip -dc | ' : ''}ddev import-db`
    : buildDdevImportCommand(handle.projectDir, dumpRunnerPath, format);
  return withAptPinRepair(
    handle,
    () =>
      runnerShellStreaming(
        handle,
        cmd,
        opts.onLine,
        opts.timeoutMs ?? 1_800_000,
        opts.stdin,
        opts.signal,
      ),
    opts.onLine,
  );
}

type TableCountScope = 'primary' | 'all';

/** Count the tables the project's database actually holds.
 *
 *  `ddev import-db` exits 0 for an import that created NOTHING — a dump for the wrong
 *  engine, a truncated stream, an archive whose restore wrote no statements — so exit
 *  code alone cannot say whether a database arrived. MEASURED on task ef954a3d: the
 *  step recorded `"imported": true, "DDEV started; database dump imported"` against a
 *  database with ZERO tables, the site answered every request with `relation
 *  "semaphore" does not exist`, and the workflow only found out ~20 hours later when a
 *  developer could not test it at Gate 2 — by which point no code change could fix it.
 *
 *  `ddev psql` / `ddev mysql` rather than `ddev exec -s db <client>`: DDEV owns the
 *  credentials in both, so this needs no knowledge of the db user or password.
 *  `information_schema.tables` is ANSI and exists on both engines; only the client and
 *  the schema predicate differ. Anything that is not postgres is treated as
 *  mysql/mariadb, the same reading `buildDdevImportCommand` already takes of a null
 *  dbType (an absent `database:` block is DDEV's mariadb default).
 *
 *  Returns null when the count could not be READ — an unparseable answer, a client
 *  that is not there, a non-zero exit. Null is "unknown", never "empty": refusing an
 *  import on a probe that failed to run would block projects whose database is fine. */
export function buildDdevTableCountCommand(
  projectDir: string,
  dbType: string | null,
  scope: TableCountScope = 'all',
  timeoutMs = 120_000,
): string {
  // A killed docker exec client leaves its process attached, blocking Discard and Rebuild.
  const deadline = `timeout --kill-after=5s ${Math.max(1, Math.floor(timeoutMs / 1000) - 10)}s`;
  const sql = 'select count(*) from information_schema.tables where table_schema ';
  // EVERY non-system schema on postgres, not just `public`. A project whose tables
  // live in a custom schema is a LIVE database, and counting only `public` reports
  // it as empty — which the warm-start branch would answer by restoring an older
  // snapshot OVER it. "Provably empty" is the whole basis for that restore being
  // safe, so the probe has to be right about emptiness or it becomes a data-loss
  // path. A MySQL schema is a database, but a project can populate another
  // one on this server with `ddev import-db --database=<name>`.
  if (dbType === 'postgres')
    return `cd ${projectDir} && ${deadline} ddev psql -tAc "${sql}not in ('pg_catalog', 'information_schema')"`;
  const predicate =
    scope === 'primary'
      ? '= database()'
      : "not in ('information_schema', 'mysql', 'performance_schema', 'sys')";
  return `cd ${projectDir} && ${deadline} ddev mysql -N -B -e "${sql}${predicate}"`;
}

// Never sample a server midway through an orphaned migration. Migration checks
// refuse a busy lock immediately. Snapshot probes share their snapshot's wait.
export function buildDdevVersionProbe(projectDir: string, waitSeconds = 0) {
  return buildDdevLockedCommand(
    projectDir,
    'ddev mysql -N -B -e "SELECT VERSION(), @@version_comment"',
    15_000,
    waitSeconds,
  );
}

/** The table count from a client's stdout, or null when no count can be read.
 *
 *  The last all-digit LINE, not the first number in the stream: DDEV prefixes its own
 *  log lines freely and the psql/mysql answer is the bare number on a line of its own,
 *  so anchoring on the whole line is what keeps a stray "17" inside a log sentence from
 *  being read as the count. */
export function parseDdevTableCount(output: string): number | null {
  const digits = output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^\d+$/.test(l));
  const last = digits.at(-1);
  return last === undefined ? null : Number(last);
}

export async function ddevCountTables(
  handle: DdevRunnerHandle,
  dbType: string | null,
  opts: { timeoutMs?: number; signal?: AbortSignal; scope?: TableCountScope } = {},
): Promise<number | null> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const res = await runnerShellStreaming(
    handle,
    buildDdevTableCountCommand(handle.projectDir, dbType, opts.scope, timeoutMs),
    undefined,
    timeoutMs,
    undefined,
    opts.signal,
  );
  opts.signal?.throwIfAborted();
  if (res.exitCode !== 0) return null;
  return parseDdevTableCount(res.output);
}

/** Extract `raw.primary_url` from `ddev ... -j` output. The `-j` flag emits
 *  newline-delimited JSON, one object per line, and the describe payload (the
 *  object carrying `.raw.primary_url`) can be PRECEDED by stray log lines — e.g. a
 *  PHP `{"level":"info","msg":"PHP Warning: Module 'mysql' already loaded..."}` from
 *  the project's php config. A naive indexOf('{')..lastIndexOf('}') slice then spans
 *  two objects and JSON.parse throws ("Extra data"), so the URL is silently lost and
 *  callers fall back to localhost. Scan line-by-line and return the first object that
 *  actually carries raw.primary_url. (Embedded newlines in the describe table are
 *  JSON-escaped `\n`, not real line breaks, so split('\n') only splits object
 *  boundaries.) Null when no line yields a primary_url. */
export function parseDdevPrimaryUrl(output: string): string | null {
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as { raw?: { primary_url?: string } };
      if (parsed.raw?.primary_url) return parsed.raw.primary_url;
    } catch {
      // Not a complete JSON object on this line (log noise / truncation) — skip it.
    }
  }
  return null;
}

/** DDEV's `raw.status` value for a project that is serving. VOLATILE in the usual sense — it
 *  is DDEV's vocabulary, not ours — but a miss only routes us to `warm-start`, which restarts
 *  a project that was already fine. That is the cheap direction, and the reason the test is a
 *  positive match on `running` rather than a list of the ways a project can be down. */
const DDEV_STATUS_RUNNING = 'running';

/** `raw.status` from `ddev describe -j` — the project's own verdict on whether it is serving
 *  (`running`, `stopped`, `paused`, …). Same line-by-line scan and same reason as
 *  {@link parseDdevPrimaryUrl}: the payload can be preceded by stray log objects, and the
 *  describe output carries OTHER `status` keys (per-service rows), so the value has to be
 *  read off the same object that carries `primary_url` rather than matched in the text. */
export function parseDdevProjectStatus(output: string): string | null {
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as { raw?: { status?: string; primary_url?: string } };
      if (parsed.raw?.primary_url && parsed.raw.status) return parsed.raw.status;
    } catch {
      // Not a complete JSON object on this line (log noise / truncation) — skip it.
    }
  }
  return null;
}

/** Whether the runner's DDEV project reports itself running. A stopped project still describes
 *  cleanly, and `ddev exec` there starts it, so a caller that must not boot one asks this first. */
export async function ddevProjectServing(handle: DdevRunnerHandle): Promise<boolean> {
  const res = await ddevExec(handle, 'describe -j', {
    timeoutMs: 15_000,
  }).catch(() => null);
  return res?.exitCode === 0 && parseDdevProjectStatus(res.output) === DDEV_STATUS_RUNNING;
}

/** The DDEV project's primary URL, via `ddev describe -j` inside the runner.
 *  Null when the project isn't running or the output can't be parsed. */
export async function ddevPrimaryUrl(handle: DdevRunnerHandle): Promise<string | null> {
  const res = await ddevExec(handle, 'describe -j', { timeoutMs: 30_000 });
  if (res.exitCode !== 0) return null;
  return parseDdevPrimaryUrl(res.output);
}

/** The project's Mailpit (mail catcher) URLs. */
export interface DdevMailpitUrls {
  http: string;
  https: string;
}

/** `raw.mailpit_url` / `raw.mailpit_https_url` from `ddev describe -j`. Same line-by-line
 *  scan and same reason as {@link parseDdevPrimaryUrl}, and read off the SAME object that
 *  carries `primary_url` so a stray log line cannot contribute half an answer.
 *
 *  DDEV computes these itself and we never compose them, which is what keeps one string
 *  correct in both viewing modes: the headed browser runs INSIDE the runner and dials the
 *  same `*.ddev.site` name the host does. Null when either key is missing — a DDEV old
 *  enough to predate Mailpit, or a project that omitted the service, then simply surfaces
 *  nothing rather than a link to a port no one is listening on. */
export function parseDdevMailpitUrls(output: string): DdevMailpitUrls | null {
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        raw?: { primary_url?: string; mailpit_url?: string; mailpit_https_url?: string };
      };
      if (!parsed.raw?.primary_url) continue;
      const { mailpit_url: http, mailpit_https_url: https } = parsed.raw;
      return http && https ? { http, https } : null;
    } catch {
      // Not a complete JSON object on this line (log noise / truncation) — skip it.
    }
  }
  return null;
}

/** The DDEV project's Mailpit URLs, via `ddev describe -j` inside the runner. Null when
 *  the project isn't running, the output can't be parsed, or it reports no Mailpit. */
export async function ddevMailpitUrls(handle: DdevRunnerHandle): Promise<DdevMailpitUrls | null> {
  const res = await ddevExec(handle, 'describe -j', { timeoutMs: 30_000 });
  if (res.exitCode !== 0) return null;
  return parseDdevMailpitUrls(res.output);
}

/** Parse DDEV's registry file (`~/.ddev/project_list.yaml`) for the project name registered
 *  at `approot`, or null. The registry is the source DDEV checks for the "already contains a
 *  project named <name>" conflict, and crucially it retains the name the approot was STARTED
 *  under even after `.ddev/config.yaml` is renamed (`ddev list` instead reports the new
 *  config name, hiding the drift). Flat format, regex-parsed (the worker carries no YAML dep,
 *  matching _ddev-config.ts):
 *      <name>:
 *          approot: <path>
 */
export function parseDdevProjectListForApproot(yamlText: string, approot: string): string | null {
  let currentName: string | null = null;
  for (const line of yamlText.split('\n')) {
    const top = line.match(/^([A-Za-z0-9][^:\s]*):\s*$/);
    if (top) {
      currentName = top[1] ?? null;
      continue;
    }
    const ap = line.match(/^\s+approot:\s*"?([^"\n]+?)"?\s*$/);
    if (ap && currentName && (ap[1] ?? '').trim() === approot) return currentName;
  }
  return null;
}

/** The runner-side read behind `ddevRegisteredProjectName`. A missing registry prints nothing
 *  and exits 0 (no project registered yet); a registry that exists but cannot be read exits
 *  nonzero, so 07c reports the failed probe instead of reading it as "nothing registered". */
export const DDEV_REGISTRY_READ_SCRIPT =
  'f="$HOME/.ddev/project_list.yaml"; if [ -e "$f" ] || [ -L "$f" ]; then cat -- "$f"; fi';

/** The DDEV project name currently REGISTERED for this runner's approot, read from the
 *  per-runner registry (`~/.ddev/project_list.yaml`), or null when none is registered there.
 *  07c uses it to detect a project rename: when the config `name:` no longer matches this, a
 *  bare `ddev restart` would collide ("already contains a project named <old>") and a
 *  data-safe rename is needed instead. NOTE: read the registry, NOT `ddev list` — list
 *  reports each project's CURRENT config name, so after a rename it already shows the NEW
 *  name and the drift is invisible.
 *  A busy lock returns undefined. Never treat it as an empty registry. */
export async function ddevRegisteredProjectName(
  handle: DdevRunnerHandle,
  stepLogger: Pick<typeof logger, 'warn'> = log,
  signal?: AbortSignal,
): Promise<string | null | undefined> {
  // A queued stop could take the lock between a standalone wait and the registry read.
  const command = buildDdevLockedCommand(
    shellQuote(handle.projectDir),
    `bash -c ${shellQuote(DDEV_REGISTRY_READ_SCRIPT)}`,
    15_000,
  );
  const res = await runnerExec(handle, command.shell, { timeoutMs: command.hostTimeoutMs, signal });
  if (res.exitCode === 75) return undefined;
  if (res.exitCode !== 0) {
    stepLogger.warn(commandFailureDetails(res), 'Could not read the registered DDEV project name');
    throw new Error('Could not read the registered DDEV project name. Retry the step.');
  }
  return parseDdevProjectListForApproot(res.output, handle.projectDir);
}

/** `ddev restart` — re-reads `.ddev/config.yaml` and applies changes (php_version,
 *  webserver, docroot, …) to the already-running project. Idempotent; the db data
 *  volume is preserved when the db version is unchanged. Long timeout because a
 *  new php_version pulls a fresh web image. */
export async function ddevRestart(
  handle: DdevRunnerHandle,
  opts: { onLine?: DdevLineSink } = {},
): Promise<{ exitCode: number; output: string }> {
  return ddevExec(handle, 'restart', { timeoutMs: 900_000, onLine: opts.onLine });
}

// These commands run as the runner's unprivileged user. Only a plain
// directory may contain the snapshots we inspect, move or remove.
const openSnapshotDirectory = (verify: boolean, report = false) => String.raw`
${verify ? snapshotAccessScript : ''}
const fs = require('node:fs');
for (const path of ['.ddev', '.ddev/db_snapshots']) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) missing();
  ${report ? "if (stat.isSymbolicLink()) refuse(path === '.ddev' ? 'DDEV_LINK' : 'DIRECTORY_LINK');" : ''}
  if (!stat.isDirectory()) process.exit(1);
  ${verify ? `if (!readable(stat, true)) ${report ? "refuse('DIRECTORY_UNREADABLE')" : 'process.exit(1)'};` : ''}
}
process.chdir('.ddev/db_snapshots');
const dir = fs.opendirSync('.');
`;

// The task id identifies abandoned attempts even when several tasks share
// one checkout. Cleanup never addresses a published name or another task.
async function clearPendingSnapshots(handle: DdevRunnerHandle, keepKey?: string): Promise<boolean> {
  const prefixes = keepKey
    ? ['haive-access-pending-' + keepKey + '-']
    : [ddevImportSnapshotName, ddevMigratedSnapshotName].map((name) =>
        name('pending-' + handle.taskId + '-'),
      );
  const script = String.raw`
function missing() { process.exit(0); }
${openSnapshotDirectory(false)}
const prefixes = ${JSON.stringify(prefixes)};
for (let entry; (entry = dir.readSync());) {
  if (!prefixes.some(prefix => entry.name.startsWith(prefix))) continue;
  if (entry.isFile()) fs.unlinkSync(entry.name);
  // Older DDEV versions can leave a provisional Keep directory.
  else if (${!!keepKey} && entry.isDirectory()) fs.rmSync(entry.name, { recursive: true });
}
dir.closeSync();
`;
  // The worker can lose its boot turn while the runner is still writing.
  // Cleanup is optional, so leave a busy writer's files for the next pass.
  const command = buildDdevLockedCommand(
    shellQuote(handle.projectDir),
    `node -e ${shellQuote(script)}`,
    15_000,
    0,
  );
  const result = await runnerExec(handle, command.shell, {
    timeoutMs: command.hostTimeoutMs,
  }).catch((error: unknown) => {
    log.warn(
      { taskId: handle.taskId, cause: safeErrorDetails(error) },
      'Could not remove pending DDEV snapshots',
    );
    return null;
  });
  if (!result) return false;
  if (result.exitCode !== 0) {
    log.warn(
      { taskId: handle.taskId, exitCode: result.exitCode },
      'Could not remove pending DDEV snapshots',
    );
    return false;
  }
  return true;
}

/** `ddev snapshot --name=<name>` takes the boot turn only for haive-import-<task>
 *  and haive-migrated-<task>. Rename and pre-migration callers already own it.
 *  Restore with `ddev snapshot restore <name>`. */
export async function ddevSnapshot(
  handle: DdevRunnerHandle,
  name: string,
  opts: { onLine?: DdevLineSink; signal?: AbortSignal; live?: LiveDatabase } = {},
): Promise<{ exitCode: number; output: string; snapshotFile?: string; restoreOwed?: true }> {
  const snapshot = (target: string) =>
    ddevExec(handle, `snapshot --name=${target}`, { timeoutMs: 600_000, onLine: opts.onLine });
  // Import and post-migration snapshots reuse their deterministic restore
  // names. After Keep those names may still hold the owner's rejected backup.
  for (const ordinary of [ddevImportSnapshotName, ddevMigratedSnapshotName]) {
    if (name === ordinary(handle.taskId)) {
      return ddevBoots.exclusive(
        handle.taskId,
        async () => {
          // An ensure can return a serving runner with a partial restore. Its
          // only good backup must survive even a successful migration command.
          if ((await owedDatabaseRestore(getDb(), handle.taskId)) !== undefined)
            return { exitCode: 1, output: '', restoreOwed: true as const };
          const target = ordinary(await durabilityKey(getDb(), handle.taskId));
          // A previous file at the deterministic name would pass an existence check
          // even if DDEV wrote nothing. Publish only this attempt's verified file.
          await clearPendingSnapshots(handle);
          const pending = ordinary('pending-' + handle.taskId + '-' + randomUUID());
          if (!/^[A-Za-z0-9._-]+$/.test(pending)) throw new Error('Invalid DDEV snapshot name');
          try {
            const result = await snapshotInTurn(
              handle,
              () => snapshot(pending),
              undefined,
              opts.signal,
            );
            if (result.exitCode !== 0) return result;
            const check = await ddevSnapshotWritten(handle, pending, opts.live, target);
            if (!check.written) return { ...result, exitCode: check.exitCode };
            const snapshotFile = /^HAIVE_SNAPSHOT_WRITTEN=([A-Za-z0-9._-]+)$/m.exec(
              check.output,
            )?.[1];
            if (!snapshotFile?.startsWith(target + '-')) return result;
            return { ...result, snapshotFile };
          } finally {
            // Also after a publish: the cleanup before this snapshot skips an orphaned
            // writer's file while that writer holds the lock, which is free by now.
            await clearPendingSnapshots(handle);
          }
        },
        opts.signal,
      );
    }
  }
  // Rename already started the old volume against the merged configuration.
  // The pre-migration backup already holds the turn and pins its own version.
  return snapshot(name);
}

type LiveDatabase = { type: string; version: string };

// mysql -N -B prints a tab-separated row. Require one identifiable server,
// allowing DDEV's own log lines and distro suffixes on the patch version.
export function liveDatabase(output: string): LiveDatabase | null {
  const rows = output.split(/\r?\n/).filter((line) => /^\d.*\t/.test(line));
  if (rows.length !== 1) return null;
  const match = /^(\d+\.\d+\.\d+)(?:-[^\t]*)?\t[^\t]+$/.exec(rows[0]!);
  if (!match) return null;
  const maria = /MariaDB/i.test(match[0]);
  return { type: maria ? 'mariadb' : 'mysql', version: match[1]! };
}

type BackupPin = { type: 'mysql' | 'mariadb'; series: string };

function backupPin(live: LiveDatabase): BackupPin {
  // DDEV names the major.minor series. SELECT VERSION() includes the patch level.
  const series = /^(\d+\.\d+)\.\d+$/.exec(live.version)?.[1];
  if (!series || (live.type !== 'mysql' && live.type !== 'mariadb'))
    throw new Error('Invalid live DDEV database type or version');
  return { type: live.type, series };
}

// DDEV restores the first filename under a name, regardless of its series.
// Keep the new file in place throughout retirement. If the worker dies between
// renames, the same operation before restore finishes the interrupted publish.
/** A short runner script that changes snapshot files, under the runner lifecycle lock. */
function lockedRunnerScript(handle: DdevRunnerHandle, script: string) {
  return buildDdevLockedCommand(
    shellQuote(handle.projectDir),
    `bash -c ${shellQuote(script)}`,
    15_000,
  );
}

function snapshotSeriesCommand(
  projectDir: string,
  name: string,
  action:
    { publish: { pending: string; label: string } } | { check: string | null } | { restore: true },
) {
  const script = String.raw`
const {name, publish, check, limit} = ${JSON.stringify({ name, ...action, limit: DDEV_SNAPSHOT_ENTRY_LIMIT })};
function missing() {
  if (check !== undefined) fs.writeSync(1, 'HAIVE_SNAPSHOT_MISSING');
  process.exit(0);
}
${openSnapshotDirectory(!('restore' in action))}
const files = [];
const pending = [];
const backups = new Map();
let count = 0;
for (let entry; (entry = dir.readSync());) {
  if (++count > limit) process.exit(1);
  const file = entry.name;
  const fresh = publish && file.startsWith(publish.pending + '-');
  const backup = file.startsWith('superseded-' + name + '-');
  if (!fresh && !backup && !file.startsWith(name + '-')) continue;
  const prefix = fresh ? publish.pending : backup ? 'superseded-' + name : name;
  const suffix = file.slice(prefix.length + 1);
  const series = /^([a-zA-Z0-9]+_\d+(?:\.\d+)*)\.[a-zA-Z0-9]+$/.exec(suffix)?.[1];
  if (!series) continue;
  if (backup) {
    if (entry.isFile()) backups.set(file, series);
    continue;
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) process.exit(1);
  if (fresh) {
    if (!readable(stat, false)) process.exit(0);
    if (!publish.label || publish.label === series) pending.push({file, suffix, series, size: stat.size});
  } else {
    // An inaccessible receipt must remain available for a later permission repair.
    if (check !== undefined && (check === null || file === check) && !readable(stat, false)) process.exit(1);
    files.push({file, series, size: stat.size, modified: stat.mtimeMs});
  }
}
dir.closeSync();
if (check !== undefined) {
  if (!files.some(entry => entry.size && (check === null || entry.file === check))) missing();
  fs.writeSync(1, 'HAIVE_SNAPSHOT_PRESENT');
  process.exit(0);
}
files.sort((a,b) => a.modified - b.modified || (a.file < b.file ? -1 : 1));
let keep;
if (publish) {
  if (pending.length !== 1 || !pending[0].size) process.exit(0);
  keep = name + '-' + pending[0].suffix;
  fs.renameSync(pending[0].file, keep);
} else {
  keep = files.findLast(entry => entry.size)?.file;
  if (!keep) process.exit(0);
}
// Keep one copy per retired series, even if the compression changed.
// Replace a legacy .bak only after its successor is in place.
const replacements = new Map();
for (const {file, series, size} of files) {
  if (file === keep) continue;
  if (size) {
    const backup = 'superseded-' + file;
    fs.renameSync(file, backup);
    backups.set(backup, series);
    replacements.set(series, backup);
  } else fs.unlinkSync(file);
}
// Returning to a series replaces its superseded copy only after publication.
if (publish) replacements.set(pending[0].series, null);
for (const [file, series] of backups) {
  if (replacements.has(series) && replacements.get(series) !== file) fs.unlinkSync(file);
}
if (publish) {
  process.stdout.write('HAIVE_SNAPSHOT_WRITTEN=' + keep + '\n');
}
`;
  return `cd ${shellQuote(projectDir)} && node -e ${shellQuote(script)}`;
}

/** The runner-side check behind `ddevSnapshotWritten`: prints HAIVE_SNAPSHOT_WRITTEN when the
 *  project holds a readable, non-empty snapshot file `<name>-<engine>_<version>.<ext>` (DDEV 1.25.3), or the
 *  `<name>` directory older DDEV wrote. Retry requires a file labelled for the live series.
 *  With publishAs it promotes the verified file and prints its final basename. */
export function ddevSnapshotWrittenScript(
  projectDir: string,
  name: string,
  live?: LiveDatabase,
  publishAs?: string,
  limit = DDEV_SNAPSHOT_ENTRY_LIMIT,
): string {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('Invalid DDEV snapshot name');
  if (publishAs) {
    if (!/^[A-Za-z0-9._-]+$/.test(publishAs)) throw new Error('Invalid DDEV snapshot name');
    // Keep the old recovery point until the rename. The provisional name never
    // participates in cold recovery, even if the worker dies during the write.
    const label = live ? live.type + '_' + backupPin(live).series : '';
    return snapshotSeriesCommand(projectDir, publishAs, { publish: { pending: name, label } });
  }
  // The runner checks its own permissions before a rename, a migration or a retry.
  // Never let another readable match mask a backup that DDEV might select first.
  const label = live ? live.type + '_' + backupPin(live).series + '.' : null;
  const script = String.raw`
const {name, label, limit} = ${JSON.stringify({ name, label, limit })};
function missing() { process.exit(0); }
function refuse(reason) {
  fs.writeSync(1, 'HAIVE_SNAPSHOT_' + reason);
  process.exit(0);
}
${openSnapshotDirectory(true, true)}
let found = false;
let count = 0;
for (let entry; (entry = dir.readSync());) {
  if (++count > limit) refuse('LIMIT');
  const legacy = !label && entry.name === name;
  if (!legacy && !entry.name.startsWith(name + '-')) continue;
  const stat = fs.lstatSync(entry.name);
  if (legacy ? !stat.isDirectory() : !stat.isFile() || !stat.size) continue;
  // DDEV restores a file under this name whatever its series, so every match must be readable.
  if (!readable(stat, legacy)) refuse('UNREADABLE');
  if (legacy || !label || entry.name.startsWith(name + '-' + label)) found = true;
}
dir.closeSync();
if (found) fs.writeSync(1, 'HAIVE_SNAPSHOT_WRITTEN');
`;
  return `cd ${shellQuote(projectDir)} && node -e ${shellQuote(script)}`;
}

export function unreadableBackupMessage(name: string): string {
  return (
    `The ddev user cannot read the database backup. Backup ${name} was kept. ` +
    'Fix the permissions so the ddev user can read the backup and search its directories.'
  );
}

/** Whether `ddev snapshot --name=<name>` left a snapshot behind; its exit code is not enough.
 *  MEASURED on DDEV 1.25.3 with MariaDB 10.11 running and `.ddev/config.yaml` already naming
 *  MySQL 8.0: the snapshot printed "Failed to snapshot <project>: exit status 127", wrote nothing
 *  and exited 0. A version change within MariaDB (10.11 to 11.4) wrote its file. An unreadable
 *  backup or failed check returns null so Retry cannot replace the marker as if the file were missing. */
export async function ddevSnapshotWritten(
  handle: DdevRunnerHandle,
  name: string,
  live?: LiveDatabase,
  publishAs?: string,
): Promise<{
  written: boolean | null;
  unreadable?: true;
  refusal?: string;
  exitCode: number;
  output: string;
}> {
  const script = ddevSnapshotWrittenScript(handle.projectDir, name, live, publishAs);
  // Publication renames and retires snapshot files, so it holds the runner lock as the
  // snapshot did. A busy lock (exit 75) leaves the pending file unpublished.
  const command = publishAs
    ? lockedRunnerScript(handle, script)
    : { shell: script, hostTimeoutMs: 15_000 };
  const result = await runnerExec(handle, command.shell, { timeoutMs: command.hostTimeoutMs });
  if (result.exitCode !== 0) return { written: null, ...result };
  // A blocked listing tells us nothing about the marked file, even if it is obsolete.
  if (result.output.includes('HAIVE_SNAPSHOT_DIRECTORY_UNREADABLE'))
    return {
      written: null,
      unreadable: true,
      refusal:
        'Fix the directory permissions so the ddev user can read and search both .ddev and db_snapshots.',
      ...result,
    };
  if (result.output.includes('HAIVE_SNAPSHOT_DDEV_LINK'))
    return {
      written: null,
      refusal: 'The .ddev directory is a symbolic link. Use a regular directory.',
      ...result,
    };
  if (result.output.includes('HAIVE_SNAPSHOT_DIRECTORY_LINK'))
    return {
      written: null,
      refusal: 'The db_snapshots directory is a symbolic link. Use a regular directory.',
      ...result,
    };
  if (result.output.includes('HAIVE_SNAPSHOT_LIMIT'))
    return {
      written: null,
      refusal: `The db_snapshots directory contains more than ${DDEV_SNAPSHOT_ENTRY_LIMIT.toLocaleString('en-US')} entries. Move older backups aside.`,
      ...result,
    };
  if (result.output.includes('HAIVE_SNAPSHOT_UNREADABLE'))
    return { written: null, unreadable: true, ...result };
  return { written: result.output.includes('HAIVE_SNAPSHOT_WRITTEN'), ...result };
}

// A legacy receipt names only the migration, so accept any nonempty series
// of that exact name. A failed Docker probe cannot prove the file is absent.
export async function ddevMigrationSnapshotPresent(
  handle: DdevRunnerHandle,
  file: string | undefined,
  signal?: AbortSignal,
): Promise<boolean | null> {
  return ddevBoots.exclusive(
    handle.taskId,
    async () => {
      const name = ddevMigratedSnapshotName(await durabilityKey(getDb(), handle.taskId));
      if (file !== undefined && !file.startsWith(name + '-')) return false;
      const result = await runnerExec(
        handle,
        snapshotSeriesCommand(handle.projectDir, name, { check: file ?? null }),
        { timeoutMs: 15_000 },
      ).catch((error: unknown) => {
        log.warn(
          { taskId: handle.taskId, cause: safeErrorDetails(error) },
          'Could not check the migration snapshot',
        );
        return null;
      });
      if (!result) return null;
      if (result.exitCode === 0) {
        if (result.output.trim() === 'HAIVE_SNAPSHOT_PRESENT') return true;
        if (result.output.trim() === 'HAIVE_SNAPSHOT_MISSING') return false;
      }
      log.warn(
        { taskId: handle.taskId, exitCode: result.exitCode, errorClass: result.errorClass },
        'Could not check the migration snapshot',
      );
      return null;
    },
    signal,
  );
}

const DDEV_RENAME_OVERRIDE = '.ddev/config.zz-haive-rename.local.yaml';
const DDEV_BACKUP_OVERRIDE = '.ddev/config.zz-haive-backup.local.yaml';
// An earlier worker may have left the original, non-ignored filename behind.
export const DDEV_TEMPORARY_OVERRIDES = [
  DDEV_RENAME_OVERRIDE,
  DDEV_BACKUP_OVERRIDE,
  '.ddev/config.zz-haive-rename.yaml',
] as const;
const DDEV_PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function removeOverridesInTurn(anchor: string, prefix: string) {
  for (const file of DDEV_TEMPORARY_OVERRIDES) await removeNoFollow(anchor, prefix + file);
}

// A worker can die before the runner removes its temporary override. Clear it
// before hashing or parsing, including on Retry when detect may be cached.
// Only the boot turn can distinguish a leftover from another operation's pin.
export function clearDdevOverrides(
  taskId: string,
  workspace: string,
  signal?: AbortSignal,
  mode: 'wait' | 'if-idle' = 'wait',
) {
  const { anchor, prefix } = workspaceAnchor(workspace);
  const remove = () => removeOverridesInTurn(anchor, prefix);
  return mode === 'if-idle'
    ? ddevBoots.tryExclusive(taskId, remove, signal)
    : ddevBoots.exclusive(taskId, remove, signal);
}

function ddevOverride(
  handle: DdevRunnerHandle,
  path: typeof DDEV_RENAME_OVERRIDE | typeof DDEV_BACKUP_OVERRIDE,
) {
  const file = `${shellQuote(handle.projectDir)}/${path}`;
  const run = (command: string) => runnerExec(handle, command, { timeoutMs: 15_000 });
  return {
    write: (yaml: string) => run(`set -C; printf '%s\\n' ${shellQuote(yaml)} > ${file}`),
    remove: () => run(`rm -f -- ${file}`),
  };
}

// A second, conflicting describe record cannot authorize a backup. Only carry
// the two validated scalars across redaction since dbinfo contains a password.
function describedDatabase(output: string) {
  let found: { database_type: string; database_version: string } | undefined;
  for (const line of output.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    try {
      const { raw } = JSON.parse(line) as {
        raw?: { database_type?: unknown; database_version?: unknown };
      };
      if (raw?.database_type === undefined && raw?.database_version === undefined) continue;
      const { database_type, database_version } = raw;
      if (
        (database_type !== 'mysql' &&
          database_type !== 'mariadb' &&
          database_type !== 'postgres') ||
        typeof database_version !== 'string' ||
        !(database_type === 'postgres' ? /^\d+$/ : /^\d+\.\d+$/).test(database_version) ||
        (found &&
          (found.database_type !== database_type || found.database_version !== database_version))
      )
        return undefined;
      found = { database_type, database_version };
    } catch {
      // DDEV can print non-JSON diagnostics beside the project record.
    }
  }
  return found;
}

// A default or config.*.yaml override can change the database without
// changing either of the scalars 07c compares with the authored config.
export async function ddevEffectiveDatabase(
  handle: DdevRunnerHandle,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const result = await ddevExec(handle, 'describe -j', { timeoutMs: 30000, signal });
    const db = result.exitCode === 0 ? describedDatabase(result.output) : undefined;
    if (db) return db.database_type + ':' + db.database_version;
    log.warn(
      { taskId: handle.taskId, exitCode: result.exitCode, errorClass: result.errorClass },
      'Could not identify the effective DDEV database',
    );
  } catch (error) {
    if (signal?.aborted) throw new DdevBootAbortedError();
    log.warn(
      { taskId: handle.taskId, cause: safeErrorDetails(error) },
      'Could not describe the effective DDEV database',
    );
  }
  return undefined;
}

function describeFailure(exitCode: number): string {
  return exitCode === 124
    ? 'ddev describe -j timed out.'
    : `ddev describe -j failed (exit ${exitCode}).`;
}

/** DDEV labels the snapshot with the merged configuration, even when the server
 * still runs the old version. Hold the boot turn so ensure cannot clear the
 * override as a leftover between describe and the snapshot. */
export async function withDdevBackupOverride(
  handle: DdevRunnerHandle,
  live: LiveDatabase,
  name: string,
  backup: () => Promise<void>,
  signal?: AbortSignal,
): Promise<string | null> {
  const pin = backupPin(live);
  const result = await ddevBoots.exclusive(
    handle.taskId,
    () => backupWithOverrideInTurn(handle, pin, backup, name),
    signal,
  );
  return 'refusal' in result ? result.refusal : null;
}

// Keep, retirement and access reconciliation already own the non-reentrant boot turn.
async function backupWithOverrideInTurn<T>(
  handle: DdevRunnerHandle,
  { type, series }: BackupPin,
  backup: () => Promise<T>,
  migrationName?: string,
): Promise<{ value: T } | { refusal: string; code?: 'backup_override_io_failed' }> {
  const retry =
    migrationName === undefined ? 'Check DDEV and retry.' : 'Nothing was migrated. Retry the step.';
  const refuse = (exitCode: number, refusal: string) => {
    log.warn({ taskId: handle.taskId, exitCode }, refusal);
    return { refusal };
  };
  // Haive owns the pin file. A failed describe or a conflicting merged version
  // can come from the project's other configuration files.
  const override = ddevOverride(handle, DDEV_BACKUP_OVERRIDE);
  const write = await override.write(`database:\n  type: ${type}\n  version: "${series}"`);
  if (write.exitCode !== 0)
    return {
      ...refuse(write.exitCode, `Could not write the DDEV backup override. ${retry}`),
      code: 'backup_override_io_failed',
    };
  let removalCode: number;
  let value: T;
  try {
    const described = await ddevExec(handle, 'describe -j', { timeoutMs: 30_000 });
    if (described.exitCode !== 0)
      return refuse(described.exitCode, `${describeFailure(described.exitCode)} ${retry}`);
    const effective = describedDatabase(described.output);
    if (effective?.database_type !== type || effective.database_version !== series)
      return refuse(
        described.exitCode,
        'Could not confirm the live database type and version in DDEV. Check the configuration overrides and retry.',
      );
    value = await backup();
  } finally {
    removalCode = (await override.remove()).exitCode;
    if (removalCode !== 0)
      log.warn(
        { taskId: handle.taskId, exitCode: removalCode },
        'Could not remove the DDEV backup override',
      );
  }
  if (removalCode !== 0) {
    const kept = migrationName === undefined ? '' : ` Backup ${migrationName} was kept.`;
    return {
      refusal: `Could not remove the DDEV backup override.${kept} ${retry}`,
      code: 'backup_override_io_failed',
    };
  }
  return { value };
}

// A failed probe must not cost a recovery point. Only a confirmed mismatch
// requires an override, whose own confirmation and cleanup are mandatory.
async function snapshotOverride(
  handle: DdevRunnerHandle,
  waitSeconds: number,
  signal?: AbortSignal,
): Promise<BackupPin | 'busy' | null> {
  const warn = (errorClass: string, exitCode: number | null, code?: string | number) => {
    log.warn(
      { taskId: handle.taskId, errorClass, exitCode, code },
      'Could not verify the DDEV database version before snapshot',
    );
    return null;
  };
  try {
    const described = await ddevExec(handle, 'describe -j', { timeoutMs: 30_000, signal });
    const effective = described.exitCode === 0 ? describedDatabase(described.output) : undefined;
    if (!effective) return warn(described.errorClass ?? 'Error', described.exitCode);
    if (effective.database_type === 'postgres') return null;

    const probe = buildDdevVersionProbe(handle.projectDir, waitSeconds);
    const seen = await runnerExec(handle, probe.shell, { timeoutMs: probe.hostTimeoutMs, signal });
    // A second lock attempt could succeed without ever confirming the live series.
    if (seen.exitCode === 75) {
      warn(seen.errorClass ?? 'Error', seen.exitCode);
      return 'busy';
    }
    const live = seen.exitCode === 0 ? liveDatabase(seen.output) : null;
    if (!live) return warn(seen.errorClass ?? 'Error', seen.exitCode);
    const pin = backupPin(live);
    return pin.type === effective.database_type && pin.series === effective.database_version
      ? null
      : pin;
  } catch (error) {
    // A Stop is not a failed probe: it must not fall through to a snapshot.
    if (signal?.aborted) throw new DdevBootAbortedError();
    const { name, code } = safeErrorDetails(error);
    return warn(name, null, code);
  }
}

const SNAPSHOT_LOCK_BUSY =
  'The DDEV lifecycle lock is busy. Retry after the active operation finishes.';

async function snapshotInTurn(
  handle: DdevRunnerHandle,
  snapshot: () => Promise<RunnerExecResult>,
  waitSeconds = DDEV_LIFECYCLE_WAIT_SECONDS,
  signal?: AbortSignal,
): Promise<RunnerExecResult & { runnerRefused?: true }> {
  const pin = await snapshotOverride(handle, waitSeconds, signal);
  // The probe may have waited out the lifecycle lock; a Stop during it ends here.
  if (signal?.aborted) throw new DdevBootAbortedError();
  if (pin === 'busy')
    return {
      exitCode: 75,
      runnerRefused: true,
      output: SNAPSHOT_LOCK_BUSY,
    };
  if (!pin) return snapshot();
  const result = await backupWithOverrideInTurn(handle, pin, snapshot);
  if (!('refusal' in result)) return result.value;
  return { exitCode: 1, output: result.refusal, ...(result.code && { runnerRefused: true }) };
}

// Like the URL probe, tolerate log lines around the describe record. A conflicting
// answer cannot authorize a snapshot of the database we are about to unregister.
export function describedProjectName(output: string): string | null {
  let name: string | null = null;
  for (const line of output.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    try {
      const { raw } = JSON.parse(line) as { raw?: { name?: unknown } };
      if (raw?.name === undefined) continue;
      if (typeof raw.name !== 'string' || !DDEV_PROJECT_NAME.test(raw.name)) return null;
      if (name && name !== raw.name) return null;
      name = raw.name;
    } catch {
      // DDEV can print non-JSON diagnostics beside the project record.
    }
  }
  return name;
}

/** Data-safe DDEV project rename, for when the implementation changed the effective
 *  project name AFTER the project was registered+started under the old name (a bare `ddev restart`
 *  then fails: "already contains a project named <old>"). Starting under the old name before
 *  backup lets DDEV check the merged database type and version against the old volume and
 *  brings a stopped project up for the table count. A rename gives the new name a FRESH
 *  db volume (volumes are per-project), so the DB is snapshotted first and restored after:
 *  snapshot -> `ddev stop --unlist <old>` (non-destructive; drops the registration, keeps the
 *  old volume, which the per-task DinD runner discards at task end) -> `ddev start` (registers
 *  the new name from config) -> `ddev snapshot restore`. Only a project that explicitly
 *  omits the DB can proceed without a snapshot. Success requires the new project to start
 *  and its database snapshot, if any, to restore. */
export async function ddevSafeRename(
  handle: DdevRunnerHandle,
  oldName: string,
  snapshotName: string,
  opts: { taskId: string; onLine?: DdevLineSink },
): Promise<{ exitCode: number; output: string; restoreFailed?: true; databaseOmitted?: true }> {
  if (!DDEV_PROJECT_NAME.test(oldName)) throw new Error('Invalid DDEV project name');
  // DDEV resolves even an explicitly named snapshot through the edited config.
  // Keep the old name in effect through the table count as well as the backup.
  const override = ddevOverride(handle, DDEV_RENAME_OVERRIDE);
  const refuse = (
    message: string,
    { exitCode, output }: { exitCode: number; output: string },
    detail = '',
  ) => {
    log.warn({ taskId: opts.taskId, oldName, exitCode }, message);
    // Leave room for the refusal when 07c takes the tail again for ddevFailureMessage.
    if (exitCode !== 0)
      detail = tailFromLineStart(scrubBootOutput(output, handle.projectDir), 800).trim();
    return { exitCode: exitCode || 1, output: detail ? `${message}\n${detail}` : message };
  };
  let removalCode: number;
  let hadSnapshot = false;
  let renameTables: number | null = null;
  try {
    const write = await override.write(`name: ${oldName}`);
    if (write.exitCode !== 0)
      return refuse(
        'Could not write the DDEV rename override. The old project was kept. Retry the step.',
        write,
      );
    // A later config.*.yaml can still win the merge.
    const described = await ddevExec(handle, 'describe -j', { timeoutMs: 30_000 });
    if (described.exitCode !== 0)
      return refuse(
        `${describeFailure(described.exitCode)} The old project was kept. Retry the step.`,
        described,
      );
    const effectiveName = describedProjectName(described.output);
    if (effectiveName !== oldName)
      return refuse(
        'Could not confirm the old DDEV project name. The old project was kept. Check the configuration overrides and retry.',
        described,
        effectiveName ? `The effective DDEV project name is ${effectiveName}.` : '',
      );
    const oldStart = await ddevExec(handle, 'start', { timeoutMs: 900_000, onLine: opts.onLine });
    if (oldStart.exitCode !== 0) {
      if (oldStart.output.includes('does not match the current actual database'))
        return {
          exitCode: oldStart.exitCode,
          output:
            'The project name and the database type or version changed together, so DDEV refused to start the old project. ' +
            'Apply the changes separately. Revert the database change, let 07c rename the project, then change the database.',
        };
      return refuse(
        'Could not start the old DDEV project before the rename backup. The old project was kept. Retry the step.',
        oldStart,
      );
    }
    if (!(await explicitlyOmitsDatabase(handle))) {
      // A rename bypasses warm-start recovery. Do not make an empty database
      // authoritative when the task has a durability snapshot to recover from.
      renameTables = await countDdevTablesUnknownEngine(handle);
      if (
        renameTables === 0 &&
        (await latestDurabilitySnapshot(
          opts.taskId,
          handle.projectDir.slice(RUNNER_PROJECT_PREFIX.length),
        ))
      )
        return {
          exitCode: 1,
          output:
            "The old DDEV project's database is empty while a saved snapshot exists. Revert the name change and Retry, or use Rebuild DDEV.",
        };
      const snap = await ddevSnapshot(handle, snapshotName);
      const check =
        snap.exitCode === 0 ? await ddevSnapshotWritten(handle, snapshotName) : undefined;
      hadSnapshot = check?.written === true;
      if (!hadSnapshot) {
        log.warn(
          {
            taskId: opts.taskId,
            oldName,
            snapshotName,
            exitCode: snap.exitCode,
            checkExitCode: check?.exitCode,
            unreadable: check?.unreadable === true,
          },
          'DDEV snapshot failed before rename',
        );
        return {
          exitCode: snap.exitCode || 1,
          output: check?.refusal
            ? `${check.refusal} The old project was kept.`
            : check?.unreadable
              ? `${unreadableBackupMessage(snapshotName)} The old project was kept. Retry takes a fresh backup.`
              : 'Could not confirm a database snapshot. The old project was kept. Retry the step.',
        };
      }
    }
  } finally {
    removalCode = (await override.remove()).exitCode;
    if (removalCode !== 0)
      log.warn(
        { taskId: opts.taskId, oldName, exitCode: removalCode },
        'Could not remove the DDEV rename override',
      );
  }
  if (removalCode !== 0)
    return {
      exitCode: removalCode,
      output:
        'Could not remove the DDEV rename override. The old project was kept. Retry the step.',
    };
  // The new name starts an empty database, which is owed the snapshot until it restores.
  const cursor: RestoreCursor = { eventId: null };
  if (hadSnapshot)
    await oweDatabaseRestore(getDb(), opts.taskId, snapshotName, renameTables, cursor);
  const stop = await ddevExec(handle, `stop --unlist ${oldName}`, { timeoutMs: 120_000 });
  const interrupted = stop.signal || stop.killed;
  if (stop.exitCode !== 0 || stop.timedOut || interrupted) {
    const backup = `Snapshot "${snapshotName}" was kept in .ddev/db_snapshots/`;
    const retryRename = hadSnapshot ? `${backup}. Retry the rename.` : 'Retry the rename.';
    const retryStep = hadSnapshot
      ? `${backup} and is still owed to the new name. Retry the step and follow the choices it names. ` +
        'Confirm Discard rename restore only if the Retry says the old project is still registered in DDEV; ' +
        'otherwise choose Rebuild DDEV, which restores the snapshot.'
      : retryRename;
    const refuseUnlist = (reason: string, guidance = retryStep) =>
      refuse(`ddev stop --unlist ${oldName} failed: ${reason}. ${guidance}`, stop);
    // Losing the host client can leave the stop running inside the runner.
    // Even a positive registry read could precede a late unlist.
    // A runner deadline ends the stop, but it may have unlisted before it died.
    // On lock conflict another operation still owns the runner. Leave both cases to Retry.
    if (stop.timedOut || stop.exitCode === 124) return refuseUnlist('the stop timed out');
    if (interrupted || stop.exitCode === 137) return refuseUnlist('the stop was interrupted');
    if (stop.exitCode === 75) return refuseUnlist('the DDEV lifecycle lock was busy');

    // Keep the receipt across unlisting in case the worker dies after DDEV drops the name.
    // A transport failure can return an ordinary exit code while the stop still holds the lock.
    // A failed registry read cannot prove that the old project is still registered.
    let registered;
    try {
      registered = await ddevRegisteredProjectName(handle);
    } catch {
      return refuseUnlist('could not verify removal from the DDEV registry');
    }
    if (registered === undefined)
      return refuseUnlist(
        'the DDEV lifecycle lock was busy during the registry check',
        (hadSnapshot ? `${backup} and is still owed to the new name. ` : '') +
          'Retry the step after the active operation finishes.',
      );
    if (registered === oldName) {
      if (hadSnapshot) await settleDatabaseRestore(getDb(), opts.taskId, cursor);
      return refuseUnlist('the old project is still registered', retryRename);
    }
    log.warn(
      { taskId: opts.taskId, oldName, exitCode: stop.exitCode },
      'ddev stop --unlist non-zero (continuing to start under the new name)',
    );
  }
  const start = await ddevExec(handle, 'start', { timeoutMs: 900_000, onLine: opts.onLine });
  if (start.exitCode !== 0) return start;
  if (hadSnapshot) {
    const restore = await restoreWithReceipt(handle, opts.taskId, snapshotName, {
      rename: true,
      cursor,
      renameTables,
    });
    // A concurrent settlement can make dispatch unnecessary. Only the
    // caller that witnessed a restore can settle its receipt.
    if (restore && restore.exitCode !== 0) {
      const tail = tailFromLineStart(
        scrubBootOutput(restore.output, handle.projectDir),
        800,
      ).trim();
      log.warn(
        { taskId: opts.taskId, snapshotName, exitCode: restore.exitCode },
        'ddev snapshot restore after rename non-zero',
      );
      const reason =
        restore.exitCode === 75
          ? 'Another DDEV operation is running. Wait for it to finish.'
          : `Database restore failed (exit ${restore.exitCode}). Fix the restore error first.`;
      return {
        exitCode: restore.exitCode,
        restoreFailed: true,
        output: `${reason} Snapshot "${snapshotName}" was kept in .ddev/db_snapshots/. ${restoreRetry(opts.taskId, snapshotName)}${tail ? `\n${tail}` : ''}`,
      };
    }
    if (
      restore &&
      !(await settleRestoredSnapshot(handle, opts.taskId, snapshotName, renameTables, cursor))
    ) {
      return {
        exitCode: 1,
        restoreFailed: true,
        output: `Could not verify tables after the database restore. Snapshot "${snapshotName}" was kept in .ddev/db_snapshots/. ${restoreRetry(opts.taskId, snapshotName)}`,
      };
    }
  }
  // DDEV rewrites its ignore list for the new name, leaving the old key
  // and its companion files visible to git. The name was validated above.
  const dir = `${shellQuote(handle.projectDir)}/.ddev/traefik`;
  const warning = 'Could not remove the old DDEV Traefik files';
  try {
    const cleanup = await runnerExec(
      handle,
      // Removing DDEV's first-line marker opts a customized file out of generation.
      `rc=0; for f in ${dir}/certs/${oldName}.crt ${dir}/certs/${oldName}.key ${dir}/config/${oldName}.yaml; do ` +
        `if [ -L "$f" ]; then echo kept; ` +
        `elif [ -f "$f" ] && head -n 1 -- "$f" | grep -aFxq '#ddev-generated'; then ` +
        `rm -f -- "$f" || rc=$?; ` +
        `elif [ -e "$f" ]; then echo kept; fi; done; exit "$rc"`,
      { timeoutMs: 15_000 },
    );
    if (cleanup.output.includes('kept'))
      log.warn(
        { taskId: opts.taskId, oldName },
        'Kept old Traefik files without the DDEV generation marker',
      );
    if (cleanup.exitCode !== 0)
      log.warn({ taskId: opts.taskId, oldName, exitCode: cleanup.exitCode }, warning);
  } catch (error) {
    log.warn({ taskId: opts.taskId, oldName, cause: safeErrorDetails(error) }, warning);
  }
  return hadSnapshot ? start : { ...start, databaseOmitted: true };
}

// Deterministic durability-snapshot names. They live in `.ddev/db_snapshots/` under
// the project (on the haive_repos NAMED VOLUME), so they survive the worker-boot
// reaper's `docker rm` of the runner, a Docker daemon restart, and a host reboot.
// The nested Docker volume survives a restart but not removal with -v. The cold-boot
// path in ensureDdevStarted restores the most recent of these so verify/browser
// testing runs against a populated DB instead of an empty one.
export function ddevImportSnapshotName(taskId: string): string {
  return `haive-import-${taskId}`;
}
export function ddevMigratedSnapshotName(taskId: string): string {
  return `haive-migrated-${taskId}`;
}

/** `ddev utility migrate-database <type>:<version>` — converts the existing DB to a
 *  new dbtype/dbversion IN PLACE (MySQL/MariaDB only; rejects Postgres). The original
 *  dump may have been consumed at 01c1, so this — preceded by ddevSnapshot — is the only safe
 *  path for a mid-task DB version change. */
export async function ddevMigrateDatabase(
  handle: DdevRunnerHandle,
  target: string,
  opts: { onLine?: DdevLineSink } = {},
): Promise<{ exitCode: number; output: string }> {
  return ddevExec(handle, `utility migrate-database ${shellQuote(target)}`, {
    timeoutMs: 1_800_000,
    onLine: opts.onLine,
  });
}

export type DdevRecovery = 'reuse' | 'warm-start' | 'cold-boot';

/** Pure decision for how to bring a task's DDEV env up, given what we observed
 *  about the existing runner. Extracted (and exported) so the recovery logic is
 *  unit-testable without shelling out to docker (mirrors 07c's `classifyDrift`).
 *  - `reuse`: the project is already serving — return the existing handle.
 *  - `warm-start`: the project is down BUT the runner container + nested dockerd
 *    are alive, so `ddev start` in place recovers it using the cached images
 *    (no re-pull, no DB loss).
 *  - `cold-boot`: the runner or nested dockerd is definitely gone — rebuild it,
 *    which re-pulls base images into a fresh nested store.
 *  Inputs must be definite answers: a failed probe throws RunnerProbeError before
 *  reaching this decision, rather than supplying false. */
export function decideDdevRecovery(s: {
  describeOk: boolean;
  /** `ddev describe` reported the project RUNNING — not merely that it could be described.
   *  See the call site for why the weaker reading was wrong. */
  serving: boolean;
  dockerdUp: boolean;
}): DdevRecovery {
  if (s.describeOk && s.serving) return 'reuse';
  return s.dockerdUp ? 'warm-start' : 'cold-boot';
}

/** Only a working exec can report a definite negative. procps ships in the runner:
 * pgrep's 1 means no dockerd process; its operational errors (2/3), a missing binary,
 * and a failed docker info all fail the probe. Docker info alone cannot distinguish
 * a dead daemon from a transport or exec failure by exit status. */
export const DDEV_DOCKERD_PROBE = `pgrep -x dockerd >/dev/null
dockerd_probe_status=$?
case "$dockerd_probe_status" in
  0) docker info >/dev/null && printf 'up\\n' ;;
  1) printf 'down\\n' ;;
  *) exit "$dockerd_probe_status" ;;
esac`;

/** Root inside the runner, since its nested Docker socket belongs to root.
 * Unknown fails every coalesced waiter without touching the existing runner. */
async function runnerDockerdUp(name: string, id: string): Promise<boolean> {
  try {
    const { stdout } = await whileRunnerBusy(name, () =>
      exec('docker', ['exec', id, 'sh', '-c', DDEV_DOCKERD_PROBE], { timeout: 10_000 }),
    );
    if (stdout.trim() === 'up') return true;
    if (stdout.trim() === 'down') return false;
    throw new RunnerProbeDiagnosis('Invalid nested dockerd probe reply');
  } catch (cause) {
    throw new RunnerProbeError(name, cause);
  }
}

/** How to bring the task's runner up, from definite answers only: container presence, workspace
 *  label, the project's structured status and the nested dockerd, never ddev's wording. Exported
 *  for the ddev-control restart, which recovers a failed restart unless this says `reuse`. A probe
 *  with no answer throws RunnerProbeError. */
export async function probeDdevRecovery(
  existing: DdevRunnerHandle,
  repoSubpath: string,
): Promise<DdevRecovery> {
  const presence = await findTaskRunner(existing.container, existing.taskId);
  if (!presence) return 'cold-boot';

  // Inspect failure is unknown, not another workspace. A definite mismatch still
  // requires new mounts, but defer removal to startDdevRunner after admission.
  const subpath = await runnerSubpathVerdict(presence.id, repoSubpath);
  if (subpath === 'absent') {
    throw new RunnerProbeError(
      existing.container,
      new RunnerProbeDiagnosis('Cannot read runner workspace label'),
    );
  }
  if (subpath === 'other' || !presence.running) return 'cold-boot';

  // A STOPPED project still describes cleanly and still reports its primary_url, so only the
  // project's own structured status proves it is serving; that positive answer needs no
  // dockerd probe. Anything else (describe failed, unparseable, or the project is down)
  // asks dockerd: down is definite and cold-boots, up warm-starts in place (non-destructive),
  // and a probe that gave no answer throws without touching the runner.
  const describe = await ddevExec(existing, 'describe -j', {
    timeoutMs: 15_000,
  });
  const describeOk = describe.exitCode === 0;
  const serving = describeOk && parseDdevProjectStatus(describe.output) === DDEV_STATUS_RUNNING;
  const dockerdUp = serving ? true : await runnerDockerdUp(existing.container, presence.id);
  return decideDdevRecovery({ describeOk, serving, dockerdUp });
}

/** Ensure the task's DDEV env is up and `ddev start`-ed, booting it if not.
 *  Idempotent: reuses a serving runner to preserve a prior `import-db`.
 *  While the final runner still owes a restore, only a caller that handles the
 *  obligation itself (`handlesPendingRestore`) gets it; every other caller is refused.
 *  Recovery has three paths (decideDdevRecovery):
 *  `reuse` (already serving), `warm-start` (runner container + nested dockerd
 *  alive but the project is not serving — restart in place: no image re-pull, and NO
 *  snapshot restore so the live nested DB is kept), or `cold-boot` (runner absent or
 *  stopped without an owed restore, another workspace, or no dockerd process — rebuild + restore the
 *  durability snapshot into the fresh, empty nested DB). An exited runner owed a restore
 *  must resume in place or stay intact. A probe that gave no answer
 *  throws `RunnerProbeError` and changes nothing. THROWS if the cold-boot or the
 *  warm `ddev start` fails; a failed warm start keeps the runner and its DB. Callers treat a throw as a step
 *  failure — e.g. a task that just implemented `.ddev` (01c skipped early), where
 *  the browser-verify step boots the new config and a boot failure routes back
 *  to the dev. */
/** A replay failure the project's dump may have caused: the command's exit, or an empty database after it. */
type ReplayFailure = number | 'restore_unverified';
type DdevStartResult = { handle: DdevRunnerHandle; replayFailure?: ReplayFailure };
type DdevBootResult = DdevStartResult & { owed: string | null | undefined };
const ddevBoots = new DdevBoots<DdevBootResult>();

export class DdevRebuildRefusedError extends Error {
  constructor(readonly refusal: DdevRebuildRefusal) {
    super(refusal.message);
    this.name = 'DdevRebuildRefusedError';
  }
}

export class DdevRestoreRefused extends Error {
  constructor(
    readonly reason:
      | 'busy'
      | 'runner_stopped'
      | 'foreign-runner'
      | 'rebuild_required'
      | 'database_omitted'
      | 'probe-unknown'
      | 'database_empty'
      | 'snapshot_failed'
      | 'restore_failed',
    message: string,
    readonly replayFailure?: ReplayFailure,
  ) {
    super(message);
  }
}

async function observeRenameRunner(taskId: string, repoSubpath: string) {
  const handle = runnerHandleForTask(taskId, repoSubpath);
  const runner = await findTaskRunner(handle.container, taskId);
  if (!runner) return { state: 'absent' } as const;
  if (!runner.running) return { state: 'unverified' } as const;
  const pinned = { ...handle, pinnedId: runner.id };
  await verifyDdevRunner(pinned, runner.id, repoSubpath, 'running');
  return {
    state: 'running' as const,
    runnerId: runner.id,
    omitted: await explicitlyOmitsDatabase(pinned),
    tables: await countDdevTablesUnknownEngine(pinned),
  };
}

// A queued command waits for this decision's own fence.
export function restoreRunnerBusy(taskId: string) {
  return taskRunnerBusy(taskId, 'executing');
}

/** Like CLI pickup, this takes the boot turn before blocking independent commands.
 * Never remove a runner or overwrite live tables on the strength of a Restore click. */
export function resolveDdevRestore(
  choice: RestoreChoice,
  repoSubpath: string | null,
  check: () => Promise<void>,
) {
  const { taskId } = choice;
  const db = getDb();
  return ddevBoots.exclusive(taskId, () =>
    withRunnerReplacement(
      taskId,
      async () => {
        beginRunnerReplacement(taskId);
        const decision = await readRestoreChoice(db, choice);
        if (decision.duplicate)
          return decision.cleared
            ? ('cleared' as const)
            : choice.action === 'restore'
              ? ('restored' as const)
              : choice.action;
        const { pending } = decision;
        if (choice.action === 'discard_rename') {
          // An attached restore can outlive the worker that started it.
          // Docker must confirm idleness even when observation is skipped.
          const requireIdle = async () => {
            if (restoreRunnerBusy(taskId) || (await runnerExecLive(taskId)))
              throw new DdevRestoreRefused(
                'busy',
                'The runner is busy or Docker cannot verify it is idle. Retry when Docker responds and the command has finished.',
              );
          };
          await requireIdle();
          const observed = repoSubpath
            ? await observeRenameRunner(taskId, repoSubpath).catch(() => ({
                state: 'unverified' as const,
              }))
            : { state: 'unverified' as const };
          await check();
          if (repoSubpath) await requireIdle();
          await discardRenameRestore(db, choice, observed);
          return 'discard_rename' as const;
        }
        if (!repoSubpath) throw new RestoreChanged();
        const handle = runnerHandleForTask(taskId, repoSubpath);
        const requireIdle = async () => {
          await check();
          const active = await db.query.taskSteps.findFirst({
            where: and(
              eq(schema.taskSteps.taskId, taskId),
              inArray(schema.taskSteps.status, ['running', 'waiting_cli']),
            ),
            columns: { id: true },
          });
          if (
            active ||
            (await hasLiveCliInvocation(db, taskId)) ||
            (await runnerExecLive(taskId)) ||
            restoreRunnerBusy(taskId)
          )
            throw new DdevRestoreRefused(
              'busy',
              'The runner is busy. Wait for its activity to finish.',
            );
        };
        await requireIdle();
        const runner = await findTaskRunner(handle.container, taskId);
        if (!runner)
          throw new DdevRestoreRefused(
            'rebuild_required',
            'No runner is present. Use Rebuild DDEV to start recovery from the owed snapshot.',
          );
        if (!runner.running)
          throw new DdevRestoreRefused('runner_stopped', STOPPED_RUNNER_RESTORE_MESSAGE);
        const pinned = { ...handle, pinnedId: runner.id };
        const verify = async () => {
          const current = await findTaskRunner(handle.container, taskId);
          if (!current?.running || current.id !== runner.id) throw new RestoreChanged();
          await verifyDdevRunner(pinned, runner.id, repoSubpath, 'running');
          if (!(await lifecycleLockFree(pinned))) throw unknownLifecycleLock();
          await requireIdle();
        };
        await verify();
        const omitted = await databaseOmission(pinned);
        if (choice.action === 'keep_live' && omitted === null)
          throw new DdevRestoreRefused(
            'probe-unknown',
            'Cannot verify the DDEV database configuration. Check DDEV and retry.',
          );
        const tables = await countDdevTablesUnknownEngine(pinned);
        await verify();
        if (omitted)
          throw new DdevRestoreRefused(
            'database_omitted',
            'The project omits its database. ' +
              omittedRestoreOptions(taskId, pending.snapshot, pending.detachedVolume),
          );
        if (tables === null || !Number.isSafeInteger(tables))
          throw new DdevRestoreRefused(
            'probe-unknown',
            'Cannot count the database tables. Check DDEV and retry.',
          );
        if (choice.action === 'keep_live') {
          if (tables <= 0)
            throw new DdevRestoreRefused(
              'database_empty',
              'There are no live tables to keep. Choose Restore instead.',
            );
          const key = taskId + '-live-' + randomUUID();
          let phase: 'snapshot' | 'verify' | 'commit' = 'snapshot';
          let exitCode: number | undefined;
          try {
            const result = await runAccessSnapshot(pinned, key, undefined, 0);
            exitCode = result.exitCode;
            if (result.exitCode === 75) throw ddevLifecycleBusyError();
            if (result.exitCode !== 0) throw new Error('DDEV snapshot command failed');
            const { next, previous } = parseAccessSnapshotResult(key, result.output);
            // Verify the exact promoted file through the same mounted workspace
            // and bounded listing that cold recovery will read.
            const entries = await durabilitySnapshotEntries(key, repoSubpath, 'fresh');
            if (
              previous ||
              entries.length !== 1 ||
              selectLatestDurabilitySnapshot(key, entries) !== next
            )
              throw new Error('Cannot verify the live recovery snapshot');
            phase = 'verify';
            await verify();
            phase = 'commit';
            await keepLiveDatabase(db, choice, runner.id, tables, key);
          } catch (error) {
            // Exit 75 means the command never took the lock or wrote a file.
            if (phase === 'snapshot' && error instanceof DdevRestoreRefused) throw error;
            // RestoreChanged precedes the insert. A lost commit reply could mean
            // this key is already published, so leave it intact on other DB errors.
            if (phase !== 'commit' || error instanceof RestoreChanged)
              await removeUnpublishedSnapshot(pinned, key, repoSubpath);
            if (phase !== 'snapshot') throw error;
            log.warn(
              { taskId, exitCode, cause: safeErrorDetails(error) },
              'Live database snapshot failed',
            );
            throw new DdevRestoreRefused(
              'snapshot_failed',
              'Could not save and verify the live database. The restore is still owed. Check DDEV and retry.',
            );
          }
          return 'keep_live' as const;
        }
        if (tables > 0 && pending.started) {
          const proof = await probeLifecycleLock(pinned, true);
          if (proof === undefined) throw unknownLifecycleLock();
          if (matchesRestoreResult(pending, proof)) {
            await settleCompletedRestore(pinned, pending, tables, db, {
              eventId: pending.eventId,
              choice,
            });
            return 'restored' as const;
          }
        }
        if (tables > 0)
          throw new DdevRestoreRefused(
            'rebuild_required',
            (canKeepLive(taskId, pending)
              ? 'Tables exist. ' +
                keepLiveWarning(pending) +
                'Choose Keep the live database to accept them as they are. Or back up '
              : 'Tables exist. Back up ') +
              'later changes and confirm Rebuild DDEV to replace them.',
          );
        const owed = pending.probeOnly ? null : pending.snapshot;
        const cursor: RestoreCursor = { eventId: pending.eventId, choice };
        await restoreDatabaseSnapshot(pinned, taskId, undefined, {
          decision: cursor,
          empty: { owed, eventId: pending.eventId },
        });
        if (cursor.eventId !== null) throw new RestoreChanged();
        return cursor.cleared ? ('cleared' as const) : ('restored' as const);
      },
      (error) =>
        error instanceof CheckoutUnavailableError ||
        error instanceof DdevRestoreRefused ||
        error instanceof RestoreChanged ||
        error instanceof RunnerProbeError ||
        error instanceof RunnerCollisionError,
    ),
  );
}

/** Explicit user-confirmed rebuild. Share the boot entry with ensure, fence new execs,
 * prove presence and ownership, and remove by immutable ID. The callback only enqueues
 * the existing cold-boot path; it must not await that boot while this entry is held. */
export async function rebuildDdevRunner(
  taskId: string,
  repoSubpath: string,
  userId: string,
  enqueueEnsure: () => Promise<unknown>,
): Promise<{ removed: boolean }> {
  let removed = false;
  await ddevBoots.exclusive(taskId, async () => {
    const handle = runnerHandleForTask(taskId, repoSubpath);
    const db = getDb();
    await withRunnersFenced(taskId, async (idle) => {
      const requireIdle = async (): Promise<void> => {
        const step = await db.query.taskSteps.findFirst({
          where: and(
            eq(schema.taskSteps.taskId, taskId),
            inArray(schema.taskSteps.status, ['running', 'waiting_cli']),
          ),
          columns: { id: true },
        });
        if (step || taskRunnerBusy(taskId) || (await hasLiveCliInvocation(db, taskId)) || !idle()) {
          throw new DdevRebuildRefusedError({
            reason: 'busy',
            message: 'The task runner is busy. Stop its activity before rebuilding DDEV.',
            retryable: true,
          });
        }
      };
      await requireIdle();
      const presence = await requireRunnerPresence(handle.container);
      if (presence.state === 'present') {
        let info: { Id: string; Config: { Labels: Record<string, string> } };
        try {
          const { stdout } = await exec('docker', ['inspect', handle.container], {
            timeout: 15_000,
          });
          [info] = JSON.parse(stdout);
          if (!info?.Id || !info.Config?.Labels)
            throw new RunnerProbeDiagnosis('Invalid runner inspection');
        } catch (cause) {
          throw new RunnerProbeError(handle.container, cause);
        }
        if (info.Config.Labels['haive.task.id'] !== taskId) {
          throw new DdevRebuildRefusedError({
            reason: 'foreign-runner',
            message: new RunnerCollisionError(handle.container).message,
            retryable: false,
          });
        }
        if (!(await ownsTaskRunner(info.Id, info.Config.Labels[INSTALL_LABEL], taskId, db))) {
          throw new DdevRebuildRefusedError({
            reason: 'foreign-runner',
            message: 'Cannot rebuild DDEV: runner ownership is unproven.',
            retryable: false,
          });
        }
        if (info.Config.Labels[RUNNER_SUBPATH_LABEL] !== repoSubpath) {
          throw new DdevRebuildRefusedError({
            reason: 'workspace-mismatch',
            message: 'Cannot rebuild DDEV: runner workspace does not match this task.',
            retryable: false,
          });
        }
        if (await runnerExecLive(taskId))
          throw new DdevRebuildRefusedError({
            reason: 'busy',
            message: 'The task runner is busy. Retry after its operation finishes.',
            retryable: true,
          });
        await requireIdle();
        // Persist the request before removal so a crash or failed enqueue cannot
        // erase who authorized it. A failed audit write must keep the runner.
        await db.insert(schema.taskEvents).values({
          taskId,
          eventType: 'ddev.rebuild.requested',
          payload: { userId, containerId: info.Id, action: 'requested' },
        });
        // The audit write yielded; activity arriving behind the fence still wins.
        await requireIdle();
        await removeRuntimeRunner(handle.container, info.Id, 90_000);
        removed = true;
      } else {
        await markBrowserDesktopDown(handle.container);
      }
      await enqueueEnsure();
    });
    return handle;
  });
  return { removed };
}

export async function ensureDdevStarted(
  taskId: string,
  repoSubpath: string,
  opts: {
    onProgress?: (line: string) => void;
    /** Haive's own phase lines, kept apart from DDEV's output; `onProgress` when absent. */
    onPhase?: (line: string) => void;
    signal?: AbortSignal;
    onReady?: (handle: DdevRunnerHandle) => Promise<void>;
    /** The caller imports a dump or checks the pending restore itself before using the database. */
    handlesPendingRestore?: boolean;
    /** A true result means 07c already started and restored the renamed project. */
    beforeProjectStart?: (handle: DdevRunnerHandle) => Promise<boolean>;
    removalGuard?: RemovalGuard;
  } = {},
): Promise<DdevRunnerHandle> {
  return withSubpathInteractiveCheckout(repoSubpath, async () => {
    // Coalesce concurrent boots of the SAME task into one. An interactive 08a apply
    // and the VNC runtime-ensure job can both call this at once; two startDdevRunner
    // calls would then collide on the fixed container name (`docker run --name`
    // conflict) and fail the loser. The first call's in-flight promise serves both.
    let configured = false;
    const { handle, owed, replayFailure } = await ddevBoots.ensure(
      taskId,
      opts.signal,
      (signal) =>
        withDdevBootCancellation(
          signal,
          async (id) => {
            // The boot owns this new ID until wiring completes. A failed restore can leave tables.
            (opts.onPhase ?? opts.onProgress)?.('Removing the incomplete DDEV startup…');
            await removeRunnerDuringBoot(ddevRunnerName(taskId), id);
          },
          async (scope) => {
            const bootOpts = { ...opts, signal };
            const initial = await ensureDdevStartedInner(taskId, repoSubpath, bootOpts, scope);
            scope.throwIfAborted();
            const result = await reconcileDdevAccess(taskId, repoSubpath, initial, bootOpts, scope);
            const { handle } = result;
            scope.throwIfAborted();
            // A replay can leave partial tables, and access reconciliation can replace
            // the runner and settle the restore. Check what the final runner still owes.
            const snapshot = await restoreStore(owedDatabaseRestore(getDb(), taskId));
            const owed =
              snapshot !== undefined && !(await explicitlyOmitsDatabase(handle, signal))
                ? snapshot
                : undefined;
            scope.throwIfAborted();
            // Keep cancellation armed through debugging/database wiring, including its restart.
            if (owed === undefined || opts.handlesPendingRestore) {
              await opts.onReady?.(handle);
              configured = true;
              scope.throwIfAborted();
            }
            return { ...result, owed };
          },
        ),
      // A caller with its own registry check cannot join a boot that would skip it.
      opts.beforeProjectStart ? Symbol(repoSubpath) : repoSubpath,
    );
    // Each caller sharing the boot must handle an owed restore or refuse the runner.
    if (owed !== undefined && !opts.handlesPendingRestore)
      throw new DdevRestoreRefused(
        'restore_failed',
        await restoreStore(restoreRefusalText(taskId, owed)),
        replayFailure,
      );
    // A successful coalesced caller still performs its own optional wiring.
    if (!configured) await opts.onReady?.(handle);
    if (opts.signal?.aborted) throw new DdevBootAbortedError();
    return handle;
  });
}

async function waitForNestedDocker(
  name: string,
  runnerId: string,
  scope?: DdevBootScope,
): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    scope?.throwIfAborted();
    try {
      await whileRunnerBusy(name, () =>
        exec('docker', ['exec', runnerId, 'docker', 'info'], { timeout: 10_000 }),
      );
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return false;
}

function ddevFailureDetails(
  reason: 'ddev_inspection_failed' | 'ddev_removal_failed' | 'ddev_resume_failed',
  cause: unknown,
  container: string,
) {
  return { reason, container, exitCode: bootCommandDetails(cause).exitCode };
}

// DDEV startup and retirement classify removal failures here so direct callers
// of removeRuntimeRunner still receive the original Docker error.
function removeRunnerDuringBoot(
  container: string,
  id: string,
  mode?: Parameters<typeof removeRuntimeRunner>[3],
) {
  return removeRuntimeRunner(container, id, 90_000, mode).catch((cause) =>
    failRunnerStart(cause, ddevFailureDetails('ddev_removal_failed', cause, container)),
  );
}

function resumeFailure(cause: unknown, { projectDir, container }: DdevRunnerHandle): Error {
  const bootDetails = ddevFailureDetails('ddev_resume_failed', cause, container);
  const reason = bootFailureReason(cause, 800, projectDir);
  const bootHint = 'Retry first. Rebuild DDEV discards later changes.';
  const message = `Could not resume the exited DDEV runner. ${reason}. The runner was kept. ${bootHint}`;
  if (cause instanceof DdevRestoreRefused)
    return Object.assign(new DdevRestoreRefused(cause.reason, message), { bootHint, bootDetails });
  // Resume only verifies and starts the outer runner and updates Haive's restore
  // record. The project's own DDEV start runs later, after resume succeeds.
  return Object.assign(runnerStartFailure(message, cause), {
    bootHint,
    bootDetails,
  });
}

async function verifyDdevRunner(
  handle: DdevRunnerHandle,
  id: string,
  repoSubpath: string,
  status: 'running' | 'exited',
) {
  const { taskId } = handle;
  const { stdout } = await exec('docker', ['inspect', id], { timeout: 15_000 });
  const [info] = JSON.parse(stdout);
  const labels = info?.Config?.Labels;
  const mounts: {
    Type: string;
    Source: string;
    Target: string;
    VolumeOptions?: { Subpath?: string };
  }[] = info?.HostConfig?.Mounts ?? [];
  if (
    info?.Id !== id ||
    info.State?.Status !== status ||
    labels?.['haive.task.id'] !== taskId ||
    !(await ownsTaskRunner(id, labels[INSTALL_LABEL], taskId)) ||
    labels[RUNNER_SUBPATH_LABEL] !== repoSubpath ||
    labels[RUNNER_MOUNTS_LABEL] !== RUNNER_MOUNTS_VERSION ||
    !mounts.some(
      (m) =>
        m.Type === 'volume' &&
        m.Source === REPO_VOLUME &&
        m.Target === handle.projectDir &&
        m.VolumeOptions?.Subpath === repoSubpath,
    ) ||
    !(await runnerCheckoutMatches(id, repoSubpath, { onUnknown: 'retry' }))
  )
    throw new DdevRestoreRefused(
      'foreign-runner',
      `Cannot verify the ${status} runner and its workspace`,
    );
}

// An exited runner can still hold later work in its anonymous Docker volume.
// Never register it as a new boot: even a cancelled or failed resume must keep it.
async function resumeDdevRunner(
  handle: DdevRunnerHandle,
  id: string,
  repoSubpath: string,
  scope: DdevBootScope,
): Promise<void> {
  const { taskId, container } = handle;
  try {
    scope.throwIfAborted();
    await verifyDdevRunner(handle, id, repoSubpath, 'exited');
    // A restore cannot outlive its runner. Even a free lock and visible tables
    // after restart would not prove the import finished.
    const db = getDb();
    const pending = await pendingDatabaseRestore(db, taskId);
    if (pending?.started && pending.snapshot !== null) {
      if (pending.probeOnly)
        await recordDatabaseProbeMiss(db, taskId, pending.snapshot, { eventId: pending.eventId });
      else
        await oweDatabaseRestore(db, taskId, pending.snapshot, pending.renameTables, {
          eventId: pending.eventId,
        });
    }
    scope.throwIfAborted();
    await exec('docker', ['start', id], { timeout: 60_000 });
    await markBrowserDesktopDown(container);
    if (!(await waitForNestedDocker(container, id, scope)))
      throw new DdevRunnerStartError('Nested Docker did not become ready');
    const current = await findTaskRunner(container, taskId);
    if (!current?.running || current.id !== id) throw new Error('Runner changed during restart');
  } catch (cause) {
    scope.throwIfAborted();
    if (cause instanceof RunnerProbeError) throw cause;
    throw resumeFailure(cause, handle);
  }
}

async function ensureDdevStartedInner(
  taskId: string,
  repoSubpath: string,
  opts: {
    onProgress?: (line: string) => void;
    signal?: AbortSignal;
    restoreSnapshot?: string | null;
    beforeProjectStart?: (handle: DdevRunnerHandle) => Promise<boolean>;
  },
  scope: DdevBootScope,
): Promise<DdevStartResult> {
  scope.throwIfAborted();
  // DDEV serves the real linked worktree directly. A legacy installer (or any
  // other app code with chmod access) can therefore make the mount root
  // unreadable between steps. Repair it before even probing `ddev describe`:
  // otherwise warm-start and cold-boot both fail their initial `cd`, and the
  // later CLI repair comes too late to bring the browser runtime back.
  // The repository root is the anchor; a worktree tail in the subpath is walked, never joined.
  const { anchor, rel } = splitRepoSubpath(XDEBUG_REPO_STORAGE_ROOT, repoSubpath);
  const accessBefore = (await lstatNoFollow(anchor, rel, { strict: true }))?.stats;
  await ensureSandboxWritableTree(anchor, rel);
  const accessAfter = (await lstatNoFollow(anchor, rel, { strict: true }))?.stats;
  if (
    accessBefore &&
    accessAfter &&
    (accessBefore.uid !== accessAfter.uid ||
      accessBefore.gid !== accessAfter.gid ||
      (accessBefore.mode & 0o777) !== (accessAfter.mode & 0o777))
  ) {
    log.warn(
      {
        taskId,
        repoSubpath,
        before: {
          uid: accessBefore.uid,
          gid: accessBefore.gid,
          mode: (accessBefore.mode & 0o777).toString(8),
        },
        after: {
          uid: accessAfter.uid,
          gid: accessAfter.gid,
          mode: (accessAfter.mode & 0o777).toString(8),
        },
      },
      'repaired DDEV workspace access before runtime probe',
    );
  }

  const existing = runnerHandleForTask(taskId, repoSubpath);
  const presence = await findTaskRunner(existing.container, existing.taskId);
  const admit = () =>
    acquireRuntimeSlot(taskId, 'ddev', runtimeWaitProgress(opts.onProgress), opts.signal);
  const resume =
    presence !== null &&
    !presence.running &&
    (await ddevHoldsUnrestoredWork(presence.id, taskId).catch((cause: unknown) => {
      // The first inspection and restore lookup decide whether to resume at all.
      // Keep their original diagnosis without claiming a restart was attempted.
      if (cause instanceof RunnerProbeError || cause instanceof DdevRestoreRefused) throw cause;
      const failure =
        cause instanceof DdevRunnerStartError
          ? cause
          : runnerStartFailure(safeErrorMessage(cause), cause);
      throw Object.assign(failure, {
        bootDetails: ddevFailureDetails(
          'ddev_inspection_failed',
          failure.cause,
          existing.container,
        ),
        bootSummary: bootFailureReason(cause, 800, existing.projectDir),
      });
    }));
  if (resume) {
    beginRunnerReplacement(taskId);
    const releaseSlot = await admit();
    try {
      await resumeDdevRunner(existing, presence.id, repoSubpath, scope);
    } finally {
      releaseSlot();
    }
  } else if (
    presence &&
    !(await runnerCheckoutMatches(presence.id, repoSubpath, { onUnknown: 'retry' }).catch(
      failRunnerStart,
    ))
  ) {
    beginRunnerReplacement(taskId);
    const { id } = presence;
    await assertDdevRemovalSafe(id, taskId);
    scope.throwIfAborted();
    await removeRunnerDuringBoot(existing.container, id, presence.running ? 'stop' : 'stopped');
    if (await findTaskRunner(existing.container, taskId))
      throw new RunnerProbeError(
        existing.container,
        new RunnerProbeDiagnosis('Old DDEV runner remains'),
      );
  }
  // The boot turn excludes a concurrent rename or backup. Clear leftovers before
  // describe or a cold start can use the old project name or database version.
  await removeOverridesInTurn(anchor, rel ? rel + '/' : '');
  const recovery = await probeDdevRecovery(existing, repoSubpath);
  if (resume && recovery === 'cold-boot')
    throw resumeFailure(new DdevRunnerStartError('The restarted runner is unavailable'), existing);
  scope.throwIfAborted();

  // Recovery can boot or restore a runner without another guarded removal.
  if (recovery !== 'reuse') beginRunnerReplacement(taskId);
  // Only a surviving runner has a registration to reconcile. The new name
  // describes as stopped even while the old project's database is live.
  if (recovery !== 'cold-boot' && opts.beforeProjectStart) {
    if (await opts.beforeProjectStart(existing)) return { handle: existing };
    scope.throwIfAborted();
  }
  switch (recovery) {
    case 'reuse': {
      // A failed restore can still be repaired by a dump import through this path.
      // A restore that may still be running must refuse every caller, including joiners.
      const result: DdevStartResult = { handle: existing };
      if ((await restoreStore(owedDatabaseRestore(getDb(), taskId))) !== undefined) {
        beginRunnerReplacement(taskId);
        try {
          await restoreEmptyDdevDatabase(existing, taskId, { requireOwed: true });
        } catch (error) {
          if (error instanceof DdevRestoreRefused) throw error;
          // Losing the host client can leave the restore running inside the runner.
          if (!(await lifecycleLockFree(existing))) throw unknownLifecycleLock();
          // A joining Gate 2 needs a project-side failure only if this runner still owes the restore.
          if (
            error instanceof DdevSnapshotRestoreError &&
            (typeof error.code === 'number' || error.code === 'restore_unverified')
          )
            result.replayFailure = error.code;
          log.warn(
            { cause: safeErrorDetails(error), taskId },
            'the DDEV database is still owed its restore',
          );
        }
        scope.throwIfAborted();
      }
      return result; // already serving — don't re-boot (preserves an imported DB)
    }
    case 'warm-start': {
      // Container + nested dockerd are alive; only the DDEV project is down (e.g.
      // a worker hot-reload SIGKILLed an in-flight `ddev` op mid-restart). Restart
      // the project IN PLACE — the base images are still cached in the surviving
      // anon /var/lib/docker, so this pulls nothing (only a genuinely-changed
      // php/db image would). Its 300s execution budget starts AFTER taking the
      // runner-local lifecycle lock, which separately allows an orphaned cold boot
      // up to 900s to finish. Waiting must not consume this command's execution time.
      let warm = await ddevExec(existing, 'start', {
        onLine: opts.onProgress,
        timeoutMs: 300_000,
      });
      scope.throwIfAborted();
      if (warm.exitCode === 75) throw ddevLifecycleBusyError();
      // A version-constraint rejection is not a wedged runner — a cold rebuild cannot
      // satisfy the pin, so fail fast with an actionable error instead of looping. An
      // exact pin or a too-low ceiling is the case we can fix ourselves: relax it and
      // retry this warm start once (a cold rebuild would pay 900s to reach the same config).
      if (warm.exitCode !== 0 && isDdevVersionConstraintFailure(warm.output)) {
        if (!(await repairVersionConstraint(taskId, repoSubpath, warm.output, opts.onProgress))) {
          throw ddevVersionConstraintError(warm.output);
        }
        warm = await ddevExec(existing, 'start', {
          onLine: opts.onProgress,
          timeoutMs: 300_000,
        });
        scope.throwIfAborted();
        if (warm.exitCode === 75) throw ddevLifecycleBusyError();
        if (warm.exitCode !== 0 && isDdevVersionConstraintFailure(warm.output)) {
          throw ddevVersionConstraintError(warm.output);
        }
      }
      if (warm.exitCode === 0) {
        // Normally NO restoreLatestSnapshot here: the container survived, so its
        // nested DB volume survived and holds the live (possibly newer) DB, and a
        // repo-volume snapshot is OLDER — restoring it would clobber that.
        //
        // That reasoning holds only while the DB really is live, and "the container
        // survived" is an INFERENCE, not a check. MEASURED on task ef954a3d: the
        // import succeeded and wrote a 55.7 MB snapshot, the project later came back
        // through this branch against an EMPTY nested volume, `ddev start` returned 0,
        // the restore was skipped on the assumption above, and the task then ran ~8
        // more hours and two gate-2 rejections against a database with zero tables —
        // every request answering `relation "semaphore" does not exist`. The snapshot
        // restored in 82s when finally asked.
        //
        // So verify the assumption instead of trusting it. Restoring over a PROVABLY
        // EMPTY database cannot clobber a live one, which is the whole reason the skip
        // exists — and an unreadable count (null) is not evidence of emptiness, so it
        // keeps today's behaviour.
        const recovery = await recoveryTableCount(existing, taskId);
        if (recovery.tables === 0) {
          log.warn(
            { taskId },
            'warm start came back to an EMPTY database — restoring the durability snapshot',
          );
          await restoreLatestSnapshot(existing, taskId, undefined, {
            ...recovery,
            verifyWarmStart: true,
          });
        }
        return { handle: existing };
      }
      // A failed start (including a lost exec or lock deadline) says nothing about the
      // nested store, so the runner and its live DB are kept. The message carries the
      // DDEV output, as the cold boot's does: the fix loop classifies on it.
      throw ddevStartError(
        await ddevFailureMessage(
          existing,
          `ddev start failed (runner ${existing.container} and its database kept; use Rebuild DDEV in the task action menu to rebuild from the last database snapshot, if one exists, losing every change made since)`,
          warm.output,
        ),
        existing,
        warm,
        'warm',
      );
    }
    case 'cold-boot':
      break;
  }

  // Cold boot: a definite read requires a new runner, so rebuild it. This
  // re-pulls base images into a fresh nested /var/lib/docker. Hold admission
  // across the whole heavy boot (runner create + nested image pulls + ddev start), so
  // cold boots cannot together exceed the runtime budget; release once up or failed.
  const releaseSlot = await admit();
  try {
    scope.throwIfAborted();
    const handle = await startDdevRunner({ taskId, repoSubpath, bootScope: scope });
    scope.throwIfAborted();
    // Recorded before `ddev start`: a boot that fails from here can leave an empty database up.
    const pin = await oweNewDatabase(handle, repoSubpath, opts.restoreSnapshot);
    scope.throwIfAborted();
    if (!pin) await startAndRestore();
    else {
      const result = await backupWithOverrideInTurn(handle, pin, startAndRestore);
      if ('refusal' in result) throw new DdevSnapshotRestoreError(result.refusal, result.code);
    }
    return { handle };

    async function startAndRestore() {
      scope.throwIfAborted();
      let start = await ddevExec(handle, 'start', { onLine: opts.onProgress, timeoutMs: 900_000 });
      scope.throwIfAborted();
      // An unsatisfiable ddev_version_constraint cannot be fixed by a second IDENTICAL start,
      // so only retry once the config itself has changed — i.e. after relaxing the pin/ceiling.
      if (start.exitCode !== 0 && isDdevVersionConstraintFailure(start.output)) {
        if (!(await repairVersionConstraint(taskId, repoSubpath, start.output, opts.onProgress))) {
          throw ddevVersionConstraintError(start.output);
        }
        start = await ddevExec(handle, 'start', { onLine: opts.onProgress, timeoutMs: 900_000 });
        scope.throwIfAborted();
        if (start.exitCode !== 0 && isDdevVersionConstraintFailure(start.output)) {
          throw ddevVersionConstraintError(start.output);
        }
      }
      if (start.exitCode !== 0) {
        // A cold first boot builds the project's custom web image, so container
        // readiness can land right at DDEV's default 120s timeout and fail
        // transiently. The images are built now, so one retry usually clears it.
        log.warn({ taskId, ...commandFailureDetails(start) }, 'ddev start failed; retrying once');
        start = await ddevExec(handle, 'start', { onLine: opts.onProgress, timeoutMs: 900_000 });
        scope.throwIfAborted();
      }
      if (start.exitCode !== 0) {
        const message = await ddevFailureMessage(handle, 'ddev start failed', start.output);
        throw ddevStartError(message, handle, start, 'cold');
      }
      // The prior runner (and its nested DB) is gone — destroyed by the worker-boot
      // reaper, a daemon/host restart, or task time elapsed — so the freshly-started
      // DB is empty. A durability snapshot may survive on the repo volume; restore it
      // so downstream verify/browser testing runs against a populated DB. No-op (and
      // not an error) when none exists.
      await restoreLatestSnapshot(handle, taskId, opts.restoreSnapshot);
    }
  } finally {
    releaseSlot();
  }
}

function runnerPortClashed(output: string): boolean {
  // Nested Docker assigns unlabelled ports from the Linux default of 32768.
  // Lower loopback ports are usually fixed by the project.
  const binds = /Bind for 127\.0\.0\.1:(\d+) failed: port is already allocated/gi;
  for (const match of output.matchAll(binds)) {
    if (Number(match[1]) >= 32768) return true;
  }
  return false;
}

/** Keep the full error for the fix loop. HTTP-only panels have 200 bytes, and the
 *  VNC close frame only 123 bytes, so put the file and cause first. */
function ddevStartError(
  message: string,
  { projectDir, container }: DdevRunnerHandle,
  { output, exitCode }: DdevCommandResult,
  phase: 'warm' | 'cold',
): Error {
  const bootHint = phase === 'warm' ? 'Runner & DB kept. Rebuild DDEV starts over.' : undefined;
  const lines = scrubBootOutput(output, projectDir)
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  let cause = lines.at(-1) ?? 'ddev start failed';
  // DDEV names the file before its generic syntax-error explanation. go-yaml can
  // put the actual diagnosis on the following line.
  const unreadable = ' exists but cannot be read';
  const failed = lines.findLastIndex((line) => line.includes(unreadable));
  if (failed >= 0) {
    const line = lines[failed]!;
    const start = line.indexOf(unreadable);
    const location = line.slice(line.lastIndexOf(' ', start - 1) + 1, start);
    const detail = line.slice(start + unreadable.length);
    const diagnosis = [detail, ...lines.slice(failed + 1)].join(' ').trim();
    const parser = diagnosis.search(/\b(?:line \d+:|go-yaml )/);
    const reason = parser >= 0 ? diagnosis.slice(parser) : diagnosis.replace(/^[.: ]+/, '');
    if (location && reason) cause = `${location}: ${reason}`;
  }
  const Failure = runnerPortClashed(output) ? DdevRunnerStartError : Error;
  return Object.assign(withToolOutput(new Failure(message)), {
    bootDetails: { reason: 'ddev_start_failed', container, exitCode },
    bootSummary: bootHint ? `${cause}. ${bootHint}` : cause,
    bootHint,
  });
}

/** `retryable`: the operation holding the lock finishes, so nothing has failed to boot. */
function ddevLifecycleBusyError(): Error {
  return Object.assign(
    new DdevRestoreRefused(
      'busy',
      'An earlier DDEV operation is still running. The existing runner and database were kept; retry after it finishes.',
    ),
    { retryable: true },
  );
}

/** Names only the choices the task offers for this obligation. A boot failure shown by VNC
 *  carries at most 123 bytes, so each text stays under that. */
export async function restoreRefusalText(taskId: string, owed: string | null): Promise<string> {
  const head = 'The DDEV database could not be restored. ';
  const rename = isRenameBackup(taskId, owed);
  if (await taskHasEnded(taskId))
    return (
      head +
      (rename
        ? 'Only Discard rename restore is available for this ended task.'
        : 'This ended task has no recovery action.')
    );
  if (rename)
    return (
      head + 'On the task, choose Restore if empty or Discard rename restore to accept it as is.'
    );
  // A probe obligation names no snapshot, so Keep is not offered for it.
  if (owed === null)
    return head + 'On the task, choose Restore if empty or Rebuild DDEV if tables exist.';
  return head + 'On the task, choose Restore if empty or Keep the live database if tables exist.';
}

/** A failed task can retry. Completion, cancellation and repository deletion discard its runtime. */
async function taskHasEnded(taskId: string, db = getDb()): Promise<boolean> {
  const row = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { status: true, repositoryId: true },
  });
  return (
    !row ||
    row.repositoryId === null ||
    (TERMINAL_TASK_STATUSES as readonly string[]).includes(row.status)
  );
}

async function ddevDataVolume(id: string): Promise<string> {
  const { stdout } = await exec(
    'docker',
    [
      'inspect',
      '-f',
      '{{range .Mounts}}{{if eq .Destination "/var/lib/docker"}}{{.Name}}{{end}}{{end}}',
      id,
    ],
    { timeout: 8000 },
  ).catch(rethrowDockerFailure);
  if (!stdout.trim()) throw new Error('Cannot identify the DDEV data volume. The runner was kept.');
  return stdout.trim();
}

/** Removes the runner by immutable ID, through the guard where there is one. False when kept. */
async function removeDdevRunner(
  taskId: string,
  handle: DdevRunnerHandle,
  scope: DdevBootScope,
  removalGuard?: RemovalGuard,
  databaseOmitted = false,
): Promise<boolean> {
  const id = await taskRunnerId(handle);
  const receipt = databaseOmitted
    ? await restoreStore(pendingDatabaseRestore(getDb(), taskId))
    : undefined;
  const rename = receipt && isRenameBackup(taskId, receipt.snapshot) ? receipt : undefined;
  if (!rename) await assertDdevRemovalSafe(id, taskId);
  scope.throwIfAborted();
  // The removal guard fences execs, so do all runner probes before entering it.
  if (rename) {
    const pinned = { ...handle, pinnedId: id };
    if (
      !(await lifecycleLockFree(pinned)) ||
      (await countDdevTablesUnknownEngine(pinned)) !== null ||
      !(await lifecycleLockFree(pinned))
    )
      throw runnerStartFailure(
        `DDEV omits the database but a database or lifecycle operation is still active. Kept ${rename.snapshot} and its runner.`,
      );
  }
  const remove = async () => {
    if (rename) {
      const current = await ddevDataVolume(id).catch(failRunnerStart);
      const volume = rename.detachedVolume ?? current;
      await restoreStore(recordDetachedVolume(getDb(), taskId, rename.eventId, volume));
      scope.throwIfAborted();
      log.warn(
        { taskId, snapshot: rename.snapshot, volume },
        'The pre-rename database remains on the retained DDEV volume because the project omits db',
      );
      if (current === volume) {
        await removeRunnerDuringBoot(handle.container, id, 'retain-volume');
        return;
      }
    }
    await removeRunnerDuringBoot(handle.container, id);
  };
  if (removalGuard) {
    if (!(await removalGuard(remove))) return false;
  } else {
    await remove();
  }
  return true;
}

/** Removes a runner no step is about to use, its database saved first. The next ensure boots it
 *  afresh for the current access setting and restores the save. */
export async function retireDdevRunner(
  taskId: string,
  repoSubpath: string,
  removalGuard: RemovalGuard,
): Promise<void> {
  await withSubpathInteractiveCheckout(repoSubpath, () =>
    // Exclusive: an ensure that arrives meanwhile waits and boots its own, never joins this.
    ddevBoots.exclusive(taskId, () =>
      withDdevBootCancellation(
        undefined,
        async () => {},
        async (scope) => {
          const existing = runnerHandleForTask(taskId, repoSubpath);
          // An unusable runner cannot take a snapshot. Removal still checks what it may hold.
          if (
            !(await runnerCheckoutMatches(await taskRunnerId(existing), repoSubpath, {
              onUnknown: 'retry',
            })) ||
            (await probeDdevRecovery(existing, repoSubpath)) === 'cold-boot'
          ) {
            await removeDdevRunner(taskId, existing, scope, removalGuard);
            return existing;
          }
          // Starts a stopped project, which is the only kind DDEV can save a database from.
          const initial = await ensureDdevStartedInner(taskId, repoSubpath, {}, scope);
          return reconcileDdevAccess(
            taskId,
            repoSubpath,
            initial,
            { removalGuard, removeOnly: true },
            scope,
          );
        },
      ),
    ),
  );
}

async function runAccessSnapshot(
  handle: DdevRunnerHandle,
  key: string,
  onProgress?: (line: string) => void,
  waitSeconds?: number,
) {
  const program = Buffer.from(accessSnapshotProgram(key)).toString('base64');
  const command = buildDdevLockedCommand(
    handle.projectDir,
    `node -e "eval(Buffer.from('${program}','base64').toString('utf8'))"`,
    600_000,
    waitSeconds,
  );
  return snapshotInTurn(
    handle,
    () => runnerShellStreaming(handle, command.shell, onProgress, command.hostTimeoutMs),
    waitSeconds,
  );
}

/** Ports and mounts are immutable. A retried viewing choice, or a runner created with the
 * previous mounts, must be replaced, but only after saving its LIVE database successfully. */
async function reconcileDdevAccess(
  taskId: string,
  repoSubpath: string,
  initial: DdevStartResult,
  opts: {
    onProgress?: (line: string) => void;
    onPhase?: (line: string) => void;
    signal?: AbortSignal;
    removalGuard?: RemovalGuard;
    /** Boot no replacement: the caller wants the runner gone. */
    removeOnly?: boolean;
  },
  scope: DdevBootScope,
): Promise<DdevStartResult> {
  const { handle } = initial;
  const onPhase = opts.onPhase ?? opts.onProgress;
  const directAccess = await resolveTaskDirectAccess(taskId).catch(failRunnerStart);
  const id = await taskRunnerId(handle);
  const ports = await readDdevPublishedPorts(id, { strict: true }).catch((cause: Error) =>
    failRunnerStart(
      cause,
      ddevFailureDetails('ddev_inspection_failed', cause.cause, handle.container),
    ),
  );
  scope.throwIfAborted();
  const mounts = await readRunnerMountsVersion(id);
  if (mounts === null) {
    throw new RunnerProbeError(
      handle.container,
      new RunnerProbeDiagnosis('runner mounts label unreadable'),
    );
  }
  scope.throwIfAborted();
  const accessChanged = directAccess !== (ports !== null);
  const outdated = mounts !== RUNNER_MOUNTS_VERSION;
  if (!accessChanged && !outdated) return initial;
  // Ask DDEV for its merged configuration, including config.*.yaml overrides. Absence
  // of a reachable DB is not proof that none is configured: only explicit omission
  // can waive the snapshot, including SQLite projects configured with omit_containers.
  const hasDatabase = !(await explicitlyOmitsDatabase(handle));
  scope.throwIfAborted();
  let accessSnapshot: { next: string; previous: string | null } | null = null;
  let owed: string | null | undefined;
  if (hasDatabase) {
    // Task cleanup prunes an ended task's snapshots, so none may be written for one. Its runner is
    // left as it is, since replacing it without a snapshot would drop the database.
    const ended = await restoreStore(taskHasEnded(taskId));
    scope.throwIfAborted();
    if (ended) return initial;
    // A database still owed a restore has nothing to save, and a snapshot of it would outrank the
    // one it is owed.
    if (await ddevHoldsUnrestoredWork(handle, taskId)) {
      if (outdated)
        throw runnerStartFailure(
          `Cannot recreate the DDEV runner with updated mounts. ${await restoreStore(keepDdevDatabase(taskId))}`,
        );
      log.warn({ taskId }, await restoreStore(keepDdevDatabase(taskId)));
      return initial;
    }
    scope.throwIfAborted();
    // Re-read after the guard before deciding whether to save the live database.
    owed = await restoreStore(owedDatabaseRestore(getDb(), taskId));
    scope.throwIfAborted();
  }
  if (hasDatabase && owed === undefined) {
    onPhase?.(
      outdated
        ? `Saving the database before recreating the runner with updated mounts${accessChanged ? ' and the selected browser access' : ''}…`
        : 'Saving the database before changing browser access…',
    );
    // The complete transaction outlives the worker/client and selects its slot only
    // after taking the runner lock, so a re-drive cannot erase an orphan's result.
    const key = await restoreStore(durabilityKey(getDb(), taskId));
    scope.throwIfAborted();
    const snapshot = await runAccessSnapshot(handle, key, opts.onProgress);
    scope.throwIfAborted();
    if (snapshot.exitCode !== 0) {
      const refusal = outdated
        ? 'Cannot recreate the DDEV runner with updated mounts: database snapshot failed. The runner and its database were kept; use Rebuild DDEV in the task action menu to rebuild from the last database snapshot, if one exists, losing every change made since.'
        : 'Cannot change DDEV browser access: database snapshot failed.';
      // The access program maps every failed child to exit 1, so only flock returns 75.
      if (snapshot.exitCode === 75) throw runnerStartFailure(`${refusal} ${SNAPSHOT_LOCK_BUSY}`);
      if (snapshot.runnerRefused) throw runnerStartFailure(`${refusal} ${snapshot.output}`);
      throw new ToolOutputError(`${refusal} ${snapshot.output.slice(-1500)}`);
    }
    // The marker is written by Haive after the project's snapshot command succeeds.
    try {
      accessSnapshot = parseAccessSnapshotResult(key, snapshot.output);
    } catch (cause) {
      failRunnerStart(cause);
    }
  }
  if (!opts.removeOnly) {
    onPhase?.(
      outdated
        ? `Recreating DDEV with updated runner mounts${accessChanged ? ' and the selected browser access' : ''}…`
        : 'Recreating DDEV with the selected browser access…',
    );
  }
  if (
    !(await removeDdevRunner(taskId, handle, scope, opts.removalGuard, !hasDatabase)) ||
    opts.removeOnly
  )
    return initial;
  scope.throwIfAborted();
  const replacement = await ensureDdevStartedInner(
    taskId,
    repoSubpath,
    // null is the explicit no-database state; undefined lets the cold boot pick.
    {
      ...opts,
      restoreSnapshot: owed === undefined ? (accessSnapshot?.next ?? null) : (owed ?? undefined),
    },
    scope,
  );
  scope.throwIfAborted();
  // Keep the previous recovery point until the replacement restored the new slot.
  // A failed restore throws above and retains both copies for recovery.
  if (accessSnapshot?.previous) {
    await cleanupAccessSnapshot(replacement.handle, accessSnapshot.previous, opts);
    scope.throwIfAborted();
  }
  return replacement;
}

export async function explicitlyOmitsDatabase(
  handle: DdevRunnerHandle,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await databaseOmission(handle, signal)) === true;
}

async function databaseOmission(handle: DdevRunnerHandle, signal?: AbortSignal) {
  const config = await ddevExec(handle, 'utility configyaml --full-yaml', {
    timeoutMs: 30_000,
    signal,
  });
  return config.exitCode === 0 ? ddevConfigOmitsDatabase(config.output) : null;
}

/** DDEV's processed configuration explicitly omits the DB; unknown output never waives
 * preservation. Read the merged configuration, not a repo file that overrides can change. */
export function ddevConfigOmitsDatabase(output: string): boolean | null {
  const marker = '# Complete processed project configuration:\n';
  const start = output.indexOf(marker);
  if (start < 0) return null;
  try {
    const config = parseYaml(output.slice(start + marker.length), { maxAliasCount: 0 }) as unknown;
    if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
    const omitted = (config as { omit_containers?: unknown }).omit_containers;
    if (omitted === undefined) return false;
    return Array.isArray(omitted) ? omitted.includes('db') : null;
  } catch {
    return null;
  }
}

const DDEV_SNAPSHOT_ENTRY_LIMIT = 1024;

async function cleanupAccessSnapshot(
  handle: DdevRunnerHandle,
  name: string,
  opts: { onProgress?: (line: string) => void },
): Promise<void> {
  const result = await ddevExec(handle, `snapshot --cleanup --name=${name} --yes`, {
    timeoutMs: 120_000,
    onLine: opts.onProgress,
  });
  if (result.exitCode !== 0) {
    throw new ToolOutputError(
      `Cannot remove superseded DDEV access snapshot ${name}: ${result.output.slice(-1500)}`,
    );
  }
}

// A refused Keep may have lost its runner or its command output. Only this
// attempt's fresh UUID identifies its provisional and promoted files.
async function removeUnpublishedSnapshot(
  handle: DdevRunnerHandle,
  key: string,
  repoSubpath: string,
) {
  const { taskId } = handle;
  try {
    const { anchor, rel } = splitRepoSubpath(XDEBUG_REPO_STORAGE_ROOT, repoSubpath);
    const dir = joinRel(rel, '.ddev/db_snapshots');
    const entries = await readdirNoFollow(anchor, dir, {
      maxEntries: DDEV_SNAPSHOT_ENTRY_LIMIT,
      strict: true,
    });
    // A promoted slot is immutable for this UUID. A provisional file can
    // still have a writer when the Docker client lost the command result.
    const provisional = (name: string) => name.startsWith(`haive-access-pending-${key}-`);
    // Without a running runner no writer can exist, so the host removes what the
    // locked cleanup could not reach.
    const hostRemovesProvisional =
      !!entries?.some(({ name }) => provisional(name)) &&
      !(await clearPendingSnapshots(handle, key)) &&
      !(await ddevRunnerRunning(handle));
    for (const { name } of entries ?? []) {
      if (accessSnapshotName(key, name) || (hostRemovesProvisional && provisional(name)))
        await removeNoFollow(anchor, joinRel(dir, name), { recursive: true });
    }
  } catch (err) {
    log.warn(
      { taskId, key, cause: safeErrorDetails(err) },
      'Could not remove unpublished live database snapshot',
    );
  }
}

async function durabilitySnapshotEntries(
  taskId: string,
  repoSubpath: string,
  mode: 'restore' | 'fresh' | 'files' = 'restore',
): Promise<{ name: string; modified: number }[]> {
  const { anchor, rel } = splitRepoSubpath(XDEBUG_REPO_STORAGE_ROOT, repoSubpath);
  const dir = joinRel(rel, '.ddev/db_snapshots');
  // The runner's ddev account shares the sandbox identity. Root can list files
  // ddev cannot read. Restore must still discover an inaccessible backup and fail
  // with the restore owed instead of silently falling back to an older database.
  if (mode !== 'restore') {
    for (const path of [joinRel(rel, '.ddev'), dir]) {
      const entry = await lstatNoFollow(anchor, path, { strict: true });
      if (
        entry?.kind !== 'directory' ||
        !snapshotReadable(entry.stats, true, SANDBOX_UID, SANDBOX_GID)
      )
        return [];
    }
  }
  const entries = await readdirNoFollow(anchor, dir, {
    maxEntries: DDEV_SNAPSHOT_ENTRY_LIMIT,
    strict: true,
  });
  const candidates: { name: string; modified: number }[] = [];
  // Repository-controlled entries must not create unbounded concurrent descriptor walks.
  for (const entry of entries ?? []) {
    if (
      !entry.name.startsWith(`haive-access-${taskId}-`) &&
      !entry.name.startsWith(`${ddevMigratedSnapshotName(taskId)}-`) &&
      !entry.name.startsWith(`${ddevImportSnapshotName(taskId)}-`)
    )
      continue;
    // Strict: an empty list now settles an unnamed restore, so a stat that failed (EIO, EMFILE)
    // must throw and keep the restore owed rather than read as "no snapshot".
    const stat = await lstatNoFollow(anchor, joinRel(dir, entry.name), { strict: true });
    if (!stat || (stat.kind !== 'file' && stat.kind !== 'directory')) continue;
    if (mode === 'files' && stat.kind !== 'file') continue;
    if (
      mode !== 'restore' &&
      !snapshotReadable(stat.stats, stat.kind === 'directory', SANDBOX_UID, SANDBOX_GID)
    ) {
      if (mode === 'fresh') throw new Error('Unreadable DDEV snapshot');
      continue;
    }
    if (stat.kind === 'file' && stat.stats.size === 0) {
      if (mode === 'fresh') throw new Error('Empty DDEV snapshot');
      continue;
    }
    candidates.push({ name: entry.name, modified: stat.stats.mtimeMs });
  }
  return candidates;
}

// A sibling's runner may be down. Check its mounted files on the host without
// starting a runner or taking a boot turn while the upload row is locked.
export async function ddevRecoveryFilePresent(key: string, repoSubpath: string): Promise<boolean> {
  // Judge the file cold recovery would restore, not any readable one: a newer snapshot the
  // runner cannot read is still the one it selects, and that restore would fail.
  const chosen = selectDurabilityFile(key, await durabilitySnapshotEntries(key, repoSubpath));
  if (!chosen) return false;
  const verified = await durabilitySnapshotEntries(key, repoSubpath, 'files');
  // Something is there that cannot be shown readable: unknown, never "no snapshot".
  if (!verified.some(({ name }) => name === chosen.file))
    throw new Error('The DDEV recovery snapshot could not be verified as readable by the runner');
  // Match the whole series suffix so a provisional Keep cannot match the base key.
  const name = chosen.file;
  const base = name.replace(/-[a-zA-Z0-9]+_\d+(?:\.\d+)*\.[a-zA-Z0-9]+$/, '');
  return (
    base !== name &&
    (base === ddevImportSnapshotName(key) ||
      base === ddevMigratedSnapshotName(key) ||
      base === accessSnapshotName(key, name))
  );
}

async function latestDurabilitySnapshot(taskId: string, repoSubpath: string) {
  const key = await durabilityKey(getDb(), taskId);
  const snapshot = selectDurabilityFile(key, await durabilitySnapshotEntries(key, repoSubpath));
  if (!snapshot && key !== taskId && !(await taskHasEnded(taskId)))
    throw new Error(
      'The kept live database snapshot is missing. Check the task workspace before retrying.',
    );
  return snapshot;
}

/** The engine suffix is written by DDEV; restore takes the original name. Newer ordinary
 * snapshots must win, or a browser change would undo every later migration at a cold boot. */
export function selectLatestDurabilitySnapshot(
  taskId: string,
  entries: { name: string; modified: number }[],
): string | null {
  return selectDurabilityFile(taskId, entries)?.name ?? null;
}

function selectDurabilityFile(taskId: string, entries: { name: string; modified: number }[]) {
  const candidates = entries.flatMap((entry) => {
    const access = accessSnapshotName(taskId, entry.name);
    const ordinary = [ddevMigratedSnapshotName(taskId), ddevImportSnapshotName(taskId)].find(
      (name) => entry.name.startsWith(`${name}-`),
    );
    return access || ordinary
      ? [{ name: access ?? ordinary!, file: entry.name, modified: entry.modified }]
      : [];
  });
  // A later import/migration snapshot wins over an older access-change snapshot.
  return (
    candidates.sort((a, b) => b.modified - a.modified || (a.file < b.file ? 1 : -1))[0] ?? null
  );
}

// Only Haive's recovery files and receipt operations go through this boundary.
// The project's DDEV commands keep their own failures. A stale decision or step
// must still reach the owner that fenced it out.
async function restoreStore<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (cause) {
    if (
      cause instanceof StepSupersededError ||
      cause instanceof TaskCancelledError ||
      cause instanceof RestoreChanged
    )
      throw cause;
    failRunnerStart(cause);
  }
}

/** A new runner's database is owed the task's snapshot until `restoreLatestSnapshot` restores it. */
async function oweNewDatabase(
  handle: DdevRunnerHandle,
  repoSubpath: string,
  requested: string | null | undefined,
): Promise<BackupPin | null> {
  if (requested === null) return null;
  const { taskId } = handle;
  const db = getDb();
  const pending = await restoreStore(pendingDatabaseRestore(db, taskId));
  const wanted = requested ?? (pending?.probeOnly ? undefined : pending?.snapshot);
  const latest = wanted ? null : await restoreStore(latestDurabilitySnapshot(taskId, repoSubpath));
  const snapshot = wanted ?? latest?.name;
  if (!snapshot) return null;
  await restoreStore(
    oweDatabaseRestore(
      db,
      taskId,
      snapshot,
      pending?.snapshot === snapshot ? pending.renameTables : undefined,
      { eventId: pending?.eventId ?? null },
    ),
  );
  if (isRenameBackup(taskId, snapshot)) return null;

  // Access replacements and retries already chose a name. Never substitute a
  // newer recovery point when looking up the label DDEV attached to that name.
  const file =
    latest?.file ??
    (await restoreStore(durabilitySnapshotEntries(taskId, repoSubpath)))
      .filter((entry) => entry.name.startsWith(snapshot + '-'))
      .sort((a, b) => b.modified - a.modified || (a.name < b.name ? 1 : -1))[0]?.name;
  const label = file?.slice(snapshot.length + 1);
  const match = label && /^(mysql|mariadb)_(\d+\.\d+)\.[a-zA-Z0-9]+$/.exec(label);
  if (!match || (await explicitlyOmitsDatabase(handle))) return null;
  const described = await ddevExec(handle, 'describe -j', { timeoutMs: 30_000 });
  const effective = described.exitCode === 0 && describedDatabase(described.output);
  if (!effective) {
    log.warn(
      { taskId, exitCode: described.exitCode, errorClass: described.errorClass ?? 'Error' },
      'DDEV describe could not identify the configured database. The restore will proceed without a pin.',
    );
    return null;
  }
  if (effective.database_type === 'postgres') return null;
  const type = match[1] as BackupPin['type'];
  const series = match[2]!;
  if (type === effective.database_type && series === effective.database_version) return null;

  // The configuration may have changed again since a migration. Only override
  // DDEV's label check for a snapshot of the series the lost runner used.
  const fileSeries = `${type}:${series}`;
  const configuredSeries = `${effective.database_type}:${effective.database_version}`;
  const context = { taskId, fileSeries, configuredSeries };
  let runningSeries: string | null;
  try {
    runningSeries = await loadRunningDatabase(db, taskId);
  } catch (error) {
    log.info(
      { ...context, runningSeries: 'unknown', cause: safeErrorDetails(error) },
      'Could not read the running DDEV database series. Restoring without a pin.',
    );
    return null;
  }
  if (runningSeries !== fileSeries) {
    log.info(
      { ...context, runningSeries: runningSeries ?? 'unknown' },
      'The snapshot series could not be confirmed as the running DDEV series. Restoring without a pin.',
    );
    return null;
  }
  log.info(context, 'Pinning DDEV to the snapshot series for restore');
  return { type, series };
}

// Only a failed snapshot command justifies advising a rebuild after a thrown error.
// Keep the command exit code on failure and use fixed codes for other refusals.
export class DdevSnapshotRestoreError extends Error {
  constructor(
    message: string,
    readonly code?:
      | number
      | 'backup_override_io_failed'
      | 'snapshot_preparation_failed'
      | 'restore_lock_unconfirmed'
      | 'restore_changed_under_lock'
      | 'table_count_failed_after_repair'
      | 'database_not_empty_or_unknown'
      | 'restore_changed_during_count'
      | 'restore_unverified',
  ) {
    super(message);
    Object.defineProperty(this, LOG_DETAILS_ONLY, { value: true });
  }
}

/** Restore the newest known durability snapshot, including a later re-import. Refuse
 * a failed restore of a known snapshot rather than silently rolling back to an older DB.
 * If the directory is absent, preserve legacy probing by name; absent snapshots
 * (first boot or a project with no imported DB) remain a normal no-op. */
export async function restoreLatestSnapshot(
  handle: DdevRunnerHandle,
  taskId: string,
  requested?: string | null,
  empty?: EmptyRecovery,
): Promise<void> {
  // null is the explicit no-DB access-replacement state. Ordinary later cold boots
  // must check the current merged configuration too: old backups may outlive a
  // conversion to SQLite and must not recreate or target an obsolete database.
  if (requested === null) return;
  const db = getDb();
  if (await explicitlyOmitsDatabase(handle)) {
    // A cold boot can record a retained snapshot before start reveals there is no DB to restore.
    const pending = await restoreStore(pendingDatabaseRestore(db, taskId));
    if (pending && !isRenameBackup(taskId, pending.snapshot))
      await restoreStore(settleDatabaseRestore(db, taskId, { eventId: pending.eventId }));
    return;
  }
  await restoreDatabaseSnapshot(handle, taskId, requested, { empty });
}

type EmptyRecovery = {
  owed: string | null | undefined;
  eventId: string | null;
  // All replays guard against overwriting tables. Only a warm start must also
  // prove that recovery repopulated a database found empty after startup.
  verifyWarmStart?: boolean;
};

// The runner keeps one result outside the checkout. Each start gets a new
// event ID, even when it retries the same snapshot.
const RESTORE_COMPLETED = '/tmp/haive-restore-completed';

// Hold the actual runner flock across the worker's Postgres read, table count
// and dispatch. EOF or a lost client before authorization cannot start DDEV.
// After authorization the runner keeps the lock even if the worker dies.
/** `ddev snapshot restore <name>` — repopulate the DB from a snapshot. Long
 *  timeout for large dumps. */
export async function ddevSnapshotRestore(
  handle: DdevRunnerHandle,
  snapshot: string,
  authorize: (pinned: DdevRunnerHandle) => Promise<string | null>,
  { cold = false, rename = false }: { cold?: boolean; rename?: boolean } = {},
) {
  if (!/^[A-Za-z0-9._-]+$/.test(snapshot))
    throw new DdevRunnerStartError('Invalid DDEV snapshot name');
  return whileRunnerBusy(handle.container, async () => {
    const id = await taskRunnerId(handle);
    // A separate exec could outlive both its worker and the waiting flock
    // holder. Prepare the files inside the authorized command itself.
    const prepare =
      rename || isRenameBackup(handle.taskId, snapshot)
        ? ''
        : `{ timeout --kill-after=5s 15s bash -c ${shellQuote(snapshotSeriesCommand('.', snapshot, { restore: true }))} ` +
          '2>/dev/null || { printf HAIVE_PREPARE_FAILED; exit 1; }; } && ';
    // One readiness byte cannot split across chunks. Allow both 60s count
    // probes plus the receipt write before the separate 1800s restore budget.
    // Publish only after a witnessed zero exit, still under the same lock.
    // Failure to save the proof must not turn a live success into a retry.
    const script =
      'printf R && read -r -t 150 answer receipt && test "$answer" = restore && test -n "$receipt" && ' +
      prepare +
      `timeout --kill-after=10s 1800s ddev snapshot restore ${snapshot} && { ` +
      `file=$(mktemp ${RESTORE_COMPLETED}.XXXXXXXX) && ` +
      `printf '%s %s\\n' "$receipt" ${snapshot} > "$file" && mv -fT "$file" ${RESTORE_COMPLETED} || :; }`;
    const command = buildDdevLockedCommand(
      shellQuote(handle.projectDir),
      `bash -c ${shellQuote(script)}`,
      1_985_000,
      cold ? DDEV_LIFECYCLE_WAIT_SECONDS : 0,
    );
    // Aborting docker exec only kills the host client. Keep its result so a successful
    // restore inside the runner can settle the obligation before pickup honours Stop.
    const running = exec('docker', ['exec', '-i', '-u', 'ddev', id, 'bash', '-lc', command.shell], {
      timeout: command.hostTimeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    const { stdin, stdout } = running.child;
    stdin!.on('error', () => {
      /* exit status reports a closed pipe */
    });
    const ready = Promise.withResolvers<boolean>();
    stdout!.once('data', (data: Buffer) => ready.resolve(data.toString() === 'R'));
    const finished = running.then(
      ({ stdout, stderr }) => ({ exitCode: 0, output: ddevOutputTail(stdout.slice(1), stderr) }),
      (err: { code?: number; stdout?: string; stderr?: string }) => {
        // A preparation error is not a speculative miss. Never fall back
        // to an older snapshot after failing to select the right file.
        if (err.stdout === 'RHAIVE_PREPARE_FAILED')
          throw new DdevSnapshotRestoreError(
            'Could not prepare the DDEV snapshot for restore. The backup was kept. Retry the step.',
            'snapshot_preparation_failed',
          );
        return {
          exitCode: typeof err.code === 'number' ? err.code : 1,
          output: scrubBootOutput(
            redactRunnerPipes(err.stdout?.replace(/^R/, ''), err.stderr),
            handle.projectDir,
          ).slice(-8000),
        };
      },
    );
    if (!(await Promise.race([ready.promise, finished.then(() => false)]))) {
      stdin!.end();
      const result = await finished;
      // No receipt was sent. Keep the legacy probe result while distinguishing
      // this refusal from exit 1 of an authorized restore.
      return result.exitCode === 75
        ? result
        : {
            exitCode: 1,
            output: 'Could not confirm the DDEV restore lock.',
            lockUnconfirmed: true,
          };
    }
    let receipt: string | null = null;
    try {
      receipt = await authorize({ ...handle, pinnedId: id });
    } finally {
      stdin!.end(receipt ? `restore ${receipt}\n` : undefined);
      if (!receipt) await finished;
    }
    return receipt ? finished : null;
  });
}

// The task event survives loss of the docker exec client. A known failure,
// including a lock timeout, must not look like a lost success on the next pickup.
async function restoreWithReceipt(
  handle: DdevRunnerHandle,
  taskId: string,
  snapshot: string,
  {
    signal,
    probeOnly = false,
    empty,
    cursor,
    rename = false,
    renameTables,
  }: {
    signal?: AbortSignal;
    probeOnly?: boolean;
    empty?: EmptyRecovery;
    cursor: RestoreCursor;
    rename?: boolean;
    renameTables?: number | null;
  },
) {
  const db = getDb();
  let expected = empty?.owed;
  let started = false;
  async function start() {
    signal?.throwIfAborted();
    await restoreStore(startDatabaseRestore(db, taskId, snapshot, probeOnly, renameTables, cursor));
    if (!probeOnly) expected = snapshot;
    started = true;
    signal?.throwIfAborted();
    if (!cursor.eventId) throw new RestoreChanged();
    return cursor.eventId;
  }
  async function failedAttempt() {
    // A speculative miss must never become an obligation on first boot.
    if (probeOnly) await restoreStore(recordDatabaseProbeMiss(db, taskId, snapshot, cursor));
    else
      await restoreStore(recordDatabaseRestoreFailure(db, taskId, snapshot, renameTables, cursor));
    started = false;
  }
  let success = false;
  try {
    // Startup can discover a snapshot without an existing obligation.
    // Keep it owed even if the runner never grants the lock.
    // A rename already recorded its obligation before starting the new project.
    // An existing receipt must survive a busy lock unchanged, including its started flag.
    const newlyOwed = !probeOnly && !rename && !cursor.choice && cursor.eventId === null;
    if (newlyOwed)
      await restoreStore(oweDatabaseRestore(db, taskId, snapshot, renameTables, cursor));
    if (rename || newlyOwed) expected = snapshot;
    const authorize = async (pinned: DdevRunnerHandle, repairedBuildError?: string) => {
      // A new runner needs no empty-table guard. Its start receipt still
      // has to commit before the runner can begin the restore.
      if (!empty && !rename) return start();
      signal?.throwIfAborted();
      // Only the immediate rename may replace tables created by post-start hooks.
      const tables = rename ? undefined : await countDdevTablesUnknownEngine(pinned, signal);
      const owed = await restoreStore(owedDatabaseRestore(db, taskId));
      if (owed !== expected) {
        if (owed === undefined) return null;
        throw new DdevSnapshotRestoreError(
          `Restore changed to ${owed ?? 'an unnamed snapshot'} while waiting. Kept ${snapshot}. Retry the step.`,
          'restore_changed_under_lock',
        );
      }
      if (tables === null && repairedBuildError) {
        const pins = parseUnresolvableAptPins(repairedBuildError)
          .map((pin) => `${pin.package}=${pin.version}`)
          .join(', ');
        throw new DdevSnapshotRestoreError(
          `The build failed because apt could not find ${scrubBootOutput(pins, handle.projectDir).slice(0, 300)}. ` +
            `Haive repaired the version pin but could not count tables under the DDEV lifecycle lock. ` +
            `The retry did not run. The backup ${snapshot} was kept.`,
          'table_count_failed_after_repair',
        );
      }
      if (!rename && tables !== 0)
        throw new DdevSnapshotRestoreError(
          `Cannot restore ${snapshot}. Found ${tables ?? 'an unknown number of'} tables under the DDEV lifecycle lock. The backup was kept.`,
          'database_not_empty_or_unknown',
        );
      return start();
    };
    // Each attempt takes a fresh lock and rechecks authorization. Clear the
    // started receipt before repair so a retry cannot look like a lost success.
    const result = await withAptPinRepair(handle, async (repairedBuildError) => {
      const attempt = await ddevSnapshotRestore(
        handle,
        snapshot,
        (pinned) => authorize(pinned, repairedBuildError),
        { cold: !empty && !rename, rename },
      );
      if (started && attempt?.exitCode !== 0) await failedAttempt();
      return attempt;
    });
    if (!result) return null;
    success = result.exitCode === 0;
    return result;
  } finally {
    if (started && !success) await failedAttempt();
  }
}

async function restoreDatabaseSnapshot(
  handle: DdevRunnerHandle,
  taskId: string,
  requested?: string | null,
  {
    signal,
    empty,
    decision,
  }: { signal?: AbortSignal; empty?: EmptyRecovery; decision?: RestoreCursor } = {},
): Promise<void> {
  const db = getDb();
  const repoSubpath = handle.projectDir.slice(RUNNER_PROJECT_PREFIX.length);
  // An owed restore comes first: a snapshot taken since may hold the empty database it left.
  const pending = await restoreStore(pendingDatabaseRestore(db, taskId));
  const cursor = decision ?? { eventId: pending?.eventId ?? null };
  if (decision && pending?.eventId !== decision.eventId) throw new RestoreChanged();
  if (
    empty &&
    ((pending?.eventId ?? null) !== empty.eventId ||
      (pending?.probeOnly ? null : pending?.snapshot) !== empty.owed)
  ) {
    if (!pending) return; // It settled during the count. Never fall back to another snapshot.
    throw new DdevSnapshotRestoreError(
      `The restore changed to ${pending.snapshot ?? 'an unnamed snapshot'} during the table count. Retry the step.`,
      'restore_changed_during_count',
    );
  }
  const wanted = requested ?? (pending?.probeOnly ? undefined : pending?.snapshot);
  let snapshot: string | null;
  try {
    snapshot =
      wanted ?? (await restoreStore(latestDurabilitySnapshot(taskId, repoSubpath)))?.name ?? null;
  } catch (err) {
    if (!decision) await restoreStore(oweDatabaseRestore(db, taskId, null, undefined, cursor));
    throw err;
  }
  signal?.throwIfAborted();
  if (snapshot) {
    const renameTables = pending?.snapshot === snapshot ? pending.renameTables : undefined;
    const restored = await restoreWithReceipt(handle, taskId, snapshot, {
      cursor,
      signal,
      empty,
      renameTables,
    });
    if (!restored) return;
    // 75 is the lifecycle lock's conflict code: the restore never ran, so the snapshot has not
    // failed and a retry after the holder finishes can still restore it.
    if (restored.exitCode === 75) throw ddevLifecycleBusyError();
    if (restored.exitCode !== 0) {
      throw new DdevSnapshotRestoreError(
        `DDEV database snapshot ${snapshot} could not be restored: ${scrubBootOutput(restored.output, handle.projectDir).slice(-1500)}`,
        'lockUnconfirmed' in restored ? 'restore_lock_unconfirmed' : restored.exitCode,
      );
    }
    // The exact receipt also covers 07c's unique rename dump. A second listing
    // of cold-boot candidates would miss it and could include unrelated backups.
    if (
      !(await settleRestoredSnapshot(
        handle,
        taskId,
        snapshot,
        renameTables,
        cursor,
        empty?.verifyWarmStart,
      ))
    ) {
      throw new DdevSnapshotRestoreError(
        `The DDEV database is empty or its tables could not be verified after restoring ${snapshot}. The backup was kept and the restore is still owed.`,
        'restore_unverified',
      );
    }
    log.info({ taskId, snapshot }, 'restored DDEV DB snapshot after cold boot');
    return;
  }
  if (wanted === null || decision) {
    if (decision) decision.cleared = true;
    // An earlier listing failed. A successful listing now proves there is nothing to restore.
    await restoreStore(settleDatabaseRestore(db, taskId, cursor));
    log.warn({ taskId }, 'cleared an unnamed DDEV restore because the task has no snapshot');
    return;
  }
  // Legacy speculative names predate Keep. Never probe a relinquished backup.
  if ((await restoreStore(durabilityKey(db, taskId))) !== taskId) return;
  const exitCodes: number[] = [];
  for (const name of [ddevMigratedSnapshotName(taskId), ddevImportSnapshotName(taskId)]) {
    signal?.throwIfAborted();
    const res = await restoreWithReceipt(handle, taskId, name, {
      signal,
      probeOnly: true,
      empty,
      cursor,
    });
    if (!res) return;
    if (res.exitCode === 75) throw ddevLifecycleBusyError();
    if (empty) empty = { owed: undefined, eventId: null };
    if (res.exitCode === 0) {
      await restoreStore(settleDatabaseRestore(db, taskId, cursor, 'report'));
      log.info({ taskId, snapshot: name }, 'restored DDEV DB snapshot after cold boot');
      return;
    }
    exitCodes.push(res.exitCode);
  }
  // An absent legacy snapshot and a broken restore can give the same exit
  // code. Warn about both possibilities without logging command output.
  log.warn(
    { taskId, attempts: exitCodes.length, exitCodes },
    'no DDEV DB snapshot could be restored — first boot, no imported DB, or every restore failed',
  );
}

export async function keepDdevDatabase(taskId: string, db = getDb()) {
  const pending = await pendingDatabaseRestore(db, taskId);
  const rename = isRenameBackup(taskId, pending?.snapshot ?? null);
  if (pending?.detachedVolume) return restoreRetry(taskId, pending);
  return (
    'The DDEV database is still owed a restore and may hold later work, so its runner was kept. ' +
    (pending && canKeepLive(taskId, pending)
      ? keepLiveWarning(pending) +
        'If tables exist, choose Keep the live database on a failed or waiting task to accept them as they are. Or use '
      : 'Use ') +
    'Rebuild DDEV in the task action menu to restore the saved database, losing that work.' +
    (rename
      ? ' Or confirm Discard rename restore to accept the current database, even if incomplete.'
      : '')
  );
}

async function assertDdevRemovalSafe(id: string, taskId: string): Promise<void> {
  if (await ddevHoldsUnrestoredWork(id, taskId))
    throw runnerStartFailure(await restoreStore(keepDdevDatabase(taskId)));
}

/** A database still owed a restore may hold work done since, unless it provably has no tables.
 *  Only Rebuild DDEV may drop it unsaved while the task can still continue. */
export async function ddevHoldsUnrestoredWork(
  runner: DdevRunnerHandle | string,
  taskId: string,
  db = getDb(),
): Promise<boolean> {
  const pending = await restoreStore(pendingDatabaseRestore(db, taskId));
  if (!pending || (await restoreStore(taskHasEnded(taskId, db)))) return false;
  const rename = isRenameBackup(taskId, pending.snapshot);
  if (rename && pending.detachedVolume) {
    const id = typeof runner === 'string' ? runner : await taskRunnerId(runner);
    if ((await ddevDataVolume(id).catch(failRunnerStart)) === pending.detachedVolume) return true;
  }
  let handle: DdevRunnerHandle;
  if (typeof runner === 'string') {
    // Cleanup has an immutable container ID, sometimes for a different checkout.
    // Probe its own boot directory. A missing label cannot prove emptiness.
    const { stdout } = await exec(
      'docker',
      [
        'inspect',
        '-f',
        `{{.State.Status}}|{{.State.StartedAt}}|{{index .Config.Labels "${RUNNER_SUBPATH_LABEL}"}}`,
        runner,
      ],
      { timeout: 8000 },
    ).catch((cause) =>
      failRunnerStart(
        cause,
        ddevFailureDetails('ddev_inspection_failed', cause, ddevRunnerName(taskId)),
      ),
    );
    const [status, startedAt, subpath] = stdout.trim().split('|');
    // Docker can leave a created container after port allocation failed. Only
    // a never-started one proves no project could have written to its volume.
    if (status === 'created' && startedAt === '0001-01-01T00:00:00Z') return false;
    if (status !== 'running' || !subpath || subpath === '<no value>') return true;
    handle = {
      taskId,
      pinnedId: runner,
      container: runner,
      projectDir: shellQuote(`/repos/${subpath}`),
    };
  } else handle = runner;
  // Counts describe the new project only. The old project's volume still
  // lives inside the same runner, even when the new database has no tables.
  if (rename && !pending.detachedVolume) return true;
  if (pending.started && typeof runner !== 'string') {
    try {
      const result = await recoverAfterRestore(handle, db, pending);
      if (!result || result.tables === null) return true;
      return !result.settled && result.tables !== 0;
    } catch (error) {
      // A fenced restore can finish while the probe waits. Leave removal to a fresh
      // check if the event changed, or if another operation holds a rename's lock.
      // An ordinary restore keeps main's retryable busy refusal for its callers.
      if (error instanceof DdevRestoreRefused && error.reason === 'busy' && rename) return true;
      if (error instanceof RestoreChanged) return true;
      throw error;
    }
  }
  // Removal by ID alone cannot authorize settlement.
  if (!rename && pending.started) return (await recoverAfterRestore(handle, db))?.tables !== 0;
  // The runner can hold the lock before the started receipt is written.
  // An unreadable lock must also block the omitted-database exception.
  const lockFree = async () => {
    try {
      return await lifecycleLockFree(handle);
    } catch (error) {
      if (error instanceof DdevRestoreRefused && error.reason === 'busy') return false;
      throw error;
    }
  };
  if (!(await lockFree())) return true;
  const tables = await countDdevTablesUnknownEngine(handle);
  const omitted = tables === null && (await explicitlyOmitsDatabase(handle));
  if (!(await lockFree())) return true;
  if (tables !== null) return tables !== 0;
  if (!omitted) return true;
  // A cold boot interrupted before restoreLatestSnapshot can leave an obligation even
  // on a project without a DB. A detached rename remains owed on its replacement.
  if (!rename) await restoreStore(settleDatabaseRestore(db, taskId, { eventId: pending.eventId }));
  return false;
}

// Acquire the boot turn before fencing commands. Otherwise a simultaneous ensure could
// wait on our fence while we wait for its boot, or two pickups could both see zero tables.
export function withDdevRestoreFence(
  taskId: string,
  signal: AbortSignal,
  run: () => Promise<boolean>,
): Promise<boolean> {
  return ddevBoots.exclusive(
    taskId,
    () =>
      withRunnerReplacement(taskId, () => {
        beginRunnerReplacement(taskId);
        return run();
      }),
    signal,
  );
}

/** CLI admission may repair the existing database, never replace or start a runner. */
export function restoreExistingDdevDatabase(
  taskId: string,
  repoSubpath: string,
  signal: AbortSignal,
): Promise<'workspace-mismatch' | 'database-omitted' | 'database-omitted-running' | 'checked'> {
  return withSubpathInteractiveCheckout(repoSubpath, async () => {
    const runner = runnerHandleForTask(taskId, repoSubpath);
    const id = await taskRunnerId(runner);
    const handle = { ...runner, pinnedId: id };
    const workspace = await runnerSubpathVerdict(id, repoSubpath);
    if (workspace === 'absent')
      throw new RunnerProbeError(
        handle.container,
        new RunnerProbeDiagnosis('Cannot read runner workspace label'),
      );
    if (workspace === 'other') return 'workspace-mismatch';
    if (!(await runnerCheckoutMatches(id, repoSubpath, { onUnknown: 'retry' })))
      throw new Error('DDEV runner checkout is out of date');
    // A config edit does not stop a running database. Never infer settlement
    // from its tables or restore into it while the project says to omit it.
    if (await explicitlyOmitsDatabase(handle, signal)) {
      const tables = await countDdevTablesUnknownEngine(handle, signal);
      return tables === null ? 'database-omitted' : 'database-omitted-running';
    }
    const recovery = await recoveryTableCount(handle, taskId, signal);
    if (recovery.tables === null) throw new Error('Cannot count DDEV database tables');
    if (recovery.tables === 0 && recovery.owed !== undefined)
      await restoreDatabaseSnapshot(handle, taskId, undefined, { signal, empty: recovery });
    return 'checked';
  });
}

async function lifecycleLockFree(handle: DdevRunnerHandle, signal?: AbortSignal): Promise<boolean> {
  return (await probeLifecycleLock(handle, false, signal)) !== undefined;
}

// A missing result is normal for old runners and unsuccessful attempts.
// Read it under the final nonblocking lock, bounded and without following links.
async function probeLifecycleLock(
  handle: DdevRunnerHandle,
  readResult: boolean,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  try {
    const { stdout } = await whileRunnerBusy(handle.container, async () =>
      exec(
        'docker',
        [
          'exec',
          '-u',
          'ddev',
          await taskRunnerId(handle),
          'flock',
          '-n',
          '--conflict-exit-code',
          '75',
          DDEV_LIFECYCLE_LOCK,
          ...(readResult
            ? [
                'bash',
                '-c',
                `if test -f ${RESTORE_COMPLETED} && ! test -L ${RESTORE_COMPLETED}; then dd bs=1024 count=1 iflag=nofollow,nonblock status=none if=${RESTORE_COMPLETED}; fi`,
              ]
            : ['true']),
        ],
        { timeout: 10_000, signal },
      ),
    );
    return stdout;
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof RunnerCollisionError) throw err;
    // Docker itself exits 1 for an unavailable runner. Only flock can report contention.
    if (err instanceof Error && 'code' in err && err.code === 75) throw ddevLifecycleBusyError();
    return undefined;
  }
}

function unknownLifecycleLock() {
  return Object.assign(
    new DdevRestoreRefused(
      'probe-unknown',
      'Cannot verify the DDEV lifecycle lock. Retry recovery.',
    ),
    { retryable: true },
  );
}

// A worker can die after dispatch while the runner finishes under flock.
// Check before counting (a partial database can look populated or empty)
// and again even if neither engine answered. An unknown lock (undefined)
// prevents reuse, while an unreadable count (null) still allows a repair import.
async function recoverAfterRestore(
  handle: DdevRunnerHandle,
  db: Database,
  pending?: PendingDatabaseRestore,
  signal?: AbortSignal,
) {
  const pinned = { ...handle, pinnedId: await taskRunnerId(handle) };
  if (!(await lifecycleLockFree(pinned, signal))) return undefined;
  const tables = await countDdevTablesUnknownEngine(pinned, signal);
  const proof = await probeLifecycleLock(pinned, !!pending?.started, signal);
  if (proof === undefined) return undefined;
  signal?.throwIfAborted();
  // The nested database can disappear after a successful restore. Zero tables
  // allow a replay with a fresh event ID that the old result cannot match.
  if (
    !pending ||
    !matchesRestoreResult(pending, proof) ||
    tables === null ||
    !Number.isSafeInteger(tables) ||
    tables <= 0 ||
    (await explicitlyOmitsDatabase(pinned, signal))
  )
    return { tables, settled: false };
  if (!(await lifecycleLockFree(pinned, signal))) return undefined;
  signal?.throwIfAborted();
  await settleCompletedRestore(pinned, pending, tables, db);
  return { tables, settled: true };
}

function matchesRestoreResult(pending: PendingDatabaseRestore, proof: string) {
  return (
    pending.started &&
    pending.snapshot !== null &&
    proof === `${pending.eventId} ${pending.snapshot}\n`
  );
}

// Only delete the unique dump named by this completed restore. No prefix
// sweep: a concurrent or failed rename may still need a different backup.
// Verify before settlement. A worker lost during the count leaves the started
// receipt in place and cannot authorize cleanup.
async function settleRestoredSnapshot(
  handle: DdevRunnerHandle,
  taskId: string,
  snapshot: string,
  renameTables: number | null | undefined,
  cursor: RestoreCursor,
  verifyWarmStart = false,
): Promise<boolean> {
  const db = getDb();
  const rename = isRenameBackup(taskId, snapshot);
  // Ordinary snapshots can contain zero tables. Only warm recovery and
  // rename need evidence beyond the witnessed exit 0. Retry the count once
  // if neither client answered, never the restore itself.
  const count = () => countDdevTablesUnknownEngine(handle).catch(() => null);
  const tables = rename || verifyWarmStart ? ((await count()) ?? (await count())) : null;
  const requiresTables = rename ? renameTables !== 0 : verifyWarmStart;
  if (
    warmStartRecoveryVerdict({ recoveredTables: tables, snapshotExists: requiresTables }) ===
    'unrecovered'
  ) {
    await restoreStore(recordDatabaseRestoreFailure(db, taskId, snapshot, renameTables, cursor));
    log.warn(
      { taskId, snapshot, renameTables, tables },
      'Could not verify tables after DDEV snapshot restore',
    );
    return false;
  }
  await restoreStore(settleDatabaseRestore(db, taskId, cursor, 'report'));
  if (rename) await cleanupRestoredRename(handle, taskId, snapshot, renameTables, tables, db);
  return true;
}

async function cleanupRestoredRename(
  handle: DdevRunnerHandle,
  taskId: string,
  snapshot: string,
  renameTables: number | null | undefined,
  tables: number | null,
  db: Database,
) {
  const suffix = snapshot.slice(`haive-pre-rename-${taskId}-`.length);
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(suffix)) return;
  try {
    // Cleanup additionally requires the original table count when known.
    if (tables === null || tables === 0 || renameTables === null || tables < (renameTables ?? 0)) {
      log.warn(
        { taskId, snapshot, renameTables, tables },
        'Kept the DDEV rename snapshot after restore',
      );
      return;
    }
    if ((await owedDatabaseRestore(db, taskId)) !== undefined) return;
    const result = await ddevExec(
      handle,
      `snapshot --cleanup --name=${shellQuote(snapshot)} --yes`,
      {
        timeoutMs: 60_000,
      },
    );
    if (result.exitCode !== 0)
      log.warn(
        { taskId, snapshot, exitCode: result.exitCode },
        'Could not clean up the restored DDEV rename snapshot',
      );
  } catch (err) {
    log.warn(
      { taskId, snapshot, cause: safeErrorDetails(err) },
      'Could not clean up the restored DDEV rename snapshot',
    );
  }
}

// A successful command can outlive its worker. Recheck the exact event
// under the task lock and retain the live pass fence for this recovery.
async function settleCompletedRestore(
  handle: DdevRunnerHandle,
  pending: PendingDatabaseRestore,
  tables: number,
  db: Database,
  cursor: RestoreCursor = { eventId: pending.eventId },
) {
  const { taskId } = handle;
  await restoreStore(settleDatabaseRestore(db, taskId, cursor));
  if (pending.snapshot && isRenameBackup(taskId, pending.snapshot))
    await cleanupRestoredRename(handle, taskId, pending.snapshot, pending.renameTables, tables, db);
}

async function recoveryTableCount(handle: DdevRunnerHandle, taskId: string, signal?: AbortSignal) {
  const db = getDb();
  const pending = await restoreStore(pendingDatabaseRestore(db, taskId));
  if (!pending)
    return {
      tables: await countDdevTablesUnknownEngine(handle, signal),
      owed: undefined,
      eventId: null,
    };
  // The runner can already hold the lock before the started receipt is written.
  const result = await recoverAfterRestore(handle, db, pending, signal);
  if (!result) throw unknownLifecycleLock();
  const { tables, settled } = result;
  if (settled) return { tables, owed: undefined, eventId: null };
  return {
    tables,
    owed: pending.probeOnly ? null : pending.snapshot,
    eventId: pending.eventId,
  };
}

/** Only an empty database can be restored over. A plain obligation with tables
 * stays owed because they may be later work. */
export async function restoreEmptyDdevDatabase(
  handle: DdevRunnerHandle,
  taskId: string,
  { requireOwed = false }: { requireOwed?: boolean } = {},
): Promise<void> {
  const recovery = await recoveryTableCount(handle, taskId);
  if (requireOwed && recovery.owed === undefined) return;
  if (recovery.tables === 0) await restoreLatestSnapshot(handle, taskId, undefined, recovery);
}

/** Whether a warm start that came back EMPTY may carry on after attempting recovery.
 *
 *  The asymmetry is the point, and it is easy to get backwards. An unreadable count
 *  (`null`) is "unknown", and unknown is a safe FIRST reading — nothing has been
 *  established, so nothing should act. It is not a safe SECOND reading: by then the
 *  database has been PROVED empty, and a probe that cannot be read does not overturn
 *  that evidence. So proceeding requires a positive non-zero count, not merely the
 *  absence of a zero.
 *
 *  With no snapshot there was nothing to recover and an empty database is simply the
 *  project's state — a greenfield repo, or any task with no dump. */
export function warmStartRecoveryVerdict(args: {
  recoveredTables: number | null;
  snapshotExists: boolean;
}): 'ok' | 'unrecovered' {
  if (!args.snapshotExists) return 'ok';
  const proved = args.recoveredTables !== null && args.recoveredTables > 0;
  return proved ? 'ok' : 'unrecovered';
}

/** Table count for a caller with no parsed `.ddev/config.yaml` in hand: ask postgres,
 *  then mysql, and take the first client that answers. Null when neither does, which
 *  is "unknown" and never "empty" — see ddevCountTables. */
async function countDdevTablesUnknownEngine(
  handle: DdevRunnerHandle,
  signal?: AbortSignal,
): Promise<number | null> {
  for (const dbType of ['postgres', null]) {
    signal?.throwIfAborted();
    const n = await ddevCountTables(handle, dbType, { timeoutMs: 60_000, signal });
    if (n !== null) return n;
  }
  return null;
}

/** Run a ddev subcommand with live per-line streaming for the progress UI. The
 *  buffered ddevExec returns nothing until a multi-minute op (cold boot, restart,
 *  import-db, migrate-database) finishes; this spawns the same command and calls
 *  onLine per output line so callers can surface the current stage. Returns the
 *  identical { exitCode, output } shape (output = tail). */
function ddevExecStreaming(
  handle: DdevRunnerHandle,
  ddevArgs: string,
  onLine?: DdevLineSink,
  timeoutMs = 900_000,
  signal?: AbortSignal,
): Promise<DdevCommandResult> {
  const command = buildDdevCommand(handle.projectDir, ddevArgs, timeoutMs);
  return runnerShellStreaming(
    handle,
    command.shell,
    onLine,
    command.hostTimeoutMs,
    undefined,
    signal,
  );
}

/** Streaming counterpart of runnerExec: an arbitrary shell command in the runner
 *  (as `ddev`), per-line callback, same { exitCode, output } shape. */
function runnerShellStreaming(
  handle: DdevRunnerHandle,
  cmd: string,
  onLine?: DdevLineSink,
  timeoutMs = 900_000,
  stdin?: FileHandle,
  signal?: AbortSignal,
): Promise<DdevCommandResult> {
  return whileRunnerBusy(handle.container, () =>
    runnerShellStreamingOnce(handle, cmd, onLine, timeoutMs, stdin, signal).catch(
      runnerWaitFailure,
    ),
  );
}

async function runnerShellStreamingOnce(
  handle: DdevRunnerHandle,
  cmd: string,
  onLine: DdevLineSink | undefined,
  timeoutMs: number,
  stdin: FileHandle | undefined,
  signal: AbortSignal | undefined,
): Promise<DdevCommandResult> {
  const id = await taskRunnerId(handle);
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(
      'docker',
      ['exec', ...(stdin ? ['-i'] : []), '-u', 'ddev', id, 'bash', '-lc', cmd],
      {
        stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        ...(signal ? { signal, killSignal: 'SIGKILL' as const } : {}),
      },
    );
    // A held source descriptor, never a repository path reopened by Docker.
    // Starting at zero also makes an apt-pin repair retry read the complete dump.
    const input = stdin?.createReadStream({ autoClose: false, start: 0, signal });
    child.stdin?.on('error', () => undefined);
    let inputError: Error | undefined;
    input?.on('error', (err) => {
      inputError = err;
      child.kill('SIGKILL');
    });
    if (input && child.stdin) input.pipe(child.stdin);
    const reader = createDdevStreamReader(onLine);
    child.stdout?.on('data', (chunk: Buffer) => reader.write('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => reader.write('stderr', chunk));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    }, timeoutMs);
    const finish = (code: number | null, signal?: NodeJS.Signals | null, error?: Error) => {
      clearTimeout(timer);
      input?.destroy();
      const output = reader.finish(inputError ? safeErrorMessage(inputError) : undefined);
      resolve({
        exitCode: inputError ? 1 : (code ?? 1),
        output,
        ...(signal && { signal }),
        ...(timedOut && { timedOut }),
        ...(error && execFailure(error)),
      });
    };
    child.on('close', finish);
    child.on('error', (err) => {
      child.off('close', finish);
      finish(1, null, err);
    });
  });
}

/** Run an arbitrary command inside the runner as the non-root `ddev` user (e.g.
 *  the baked-in headless-Chrome browser check). Returns combined output + exit
 *  code. Unlike ddevExec this does NOT prefix `ddev` or cd into the project. */
export async function runnerExec(
  handle: DdevRunnerHandle,
  command: string,
  /** `env` uses `docker exec -e NAME`; values travel only in the Docker client
   *  environment, merged over the parent. Docker-client environment names are refused. */
  opts: {
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: Record<string, string>;
    onAcquisitionError?: (err: unknown) => never;
  } = {},
): Promise<DdevCommandResult> {
  const { args: envArgs, privateEnv } = buildDockerEnv(opts.env, Object.keys(opts.env ?? {}));
  return whileRunnerBusy(handle.container, () =>
    runnerExecOnce(handle, command, envArgs, privateEnv, opts),
  ).catch(opts.onAcquisitionError ?? runnerWaitFailure);
}

async function runnerExecOnce(
  handle: DdevRunnerHandle,
  command: string,
  envArgs: string[],
  privateEnv: Record<string, string>,
  opts: { timeoutMs?: number; signal?: AbortSignal },
): Promise<DdevCommandResult> {
  opts.signal?.throwIfAborted();
  const id = await taskRunnerId(handle);
  try {
    const { stdout, stderr } = await exec(
      'docker',
      ['exec', '-u', 'ddev', ...envArgs, id, 'bash', '-lc', command],
      {
        env: { ...process.env, ...privateEnv },
        signal: opts.signal,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    opts.signal?.throwIfAborted();
    return { exitCode: 0, output: redactRunnerPipes(stdout, stderr) };
  } catch (err) {
    opts.signal?.throwIfAborted();
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      ...execFailure(err as ExecException),
      exitCode: e.code ?? 1,
      output: `${redactRunnerPipes(e.stdout, e.stderr)}${await staleHandleNote(handle)}`,
    };
  }
}

/** Start (idempotently) the headed-browser desktop inside the runner: Xvfb +
 *  VNC + the CDP forward + headed Chromium (see start-browser-desktop.sh). The
 *  web noVNC panel attaches via the api bridge; agents drive the same browser
 *  over CDP at <runner>:9223. Throws when the desktop fails to come up. */
export async function startBrowserDesktop(handle: DdevRunnerHandle): Promise<void> {
  const res = await runnerExec(handle, 'start-browser-desktop.sh', { timeoutMs: 60_000 });
  if (res.exitCode !== 0) {
    throw new ToolOutputError(
      `browser desktop failed to start: ${scrubBootOutput(res.output, handle.projectDir).slice(-1000)}`,
    );
  }
  // From here the runner really is carrying a Chromium, so the admission gate starts charging
  // its surcharge — the runner's weight label cannot, being fixed at create.
  await markBrowserDesktopUp(handle.container);
}

/** pkill patterns reversing start-browser-desktop.sh's pgrep guards; the trailing
 *  `true` keeps the exec exit 0 when nothing matches (pkill returns 1 on no match). */
const BROWSER_DESKTOP_STOP_CMD =
  "pkill -f 'remote-debugging-port=9222'; pkill chromium; pkill -f 'socat.*9223'; pkill x11vnc; pkill Xvfb; true";

/** Stop (best-effort) the headed-browser desktop inside the runner — the inverse of
 *  startBrowserDesktop. Keyed on taskId (no handle, boots nothing): a no-op when the
 *  runner isn't running. Called after Gate 2 approval, once the browser is no longer
 *  needed, to free the runner's RAM/CPU. Idempotent + safe to re-run; a later
 *  startBrowserDesktop brings it back up. */
export async function stopBrowserDesktop(taskId: string): Promise<void> {
  const container = ddevRunnerName(taskId);
  // An unknown read must not clear the surcharge for a desktop that may still be up.
  const runner = await findTaskRunner(container, taskId);
  if (!runner?.running) {
    await markBrowserDesktopDown(container);
    return;
  }
  try {
    await whileRunnerBusy(container, () =>
      exec('docker', ['exec', '-u', 'ddev', runner.id, 'bash', '-lc', BROWSER_DESKTOP_STOP_CMD], {
        timeout: 20_000,
      }),
    );
    await markBrowserDesktopDown(container);
  } catch (err) {
    logger.debug(
      { cause: safeErrorDetails(err), taskId },
      'stopBrowserDesktop (ddev) best-effort failed',
    );
  }
}

/** If the runner's headed-browser desktop is up, return the http://<ip>:9223 URL
 *  sandboxed CLIs use to connect chrome-devtools to that SAME visible browser; else
 *  null (caller self-launches an isolated one). The runner's network IP, not its DNS
 *  name — Chrome's DevTools HTTP handler 500s on a non-localhost/non-IP Host header.
 *  See browserCdpUrlForRunner. Only called when chrome-devtools is enabled. */
export async function runnerBrowserCdpUrl(taskId: string): Promise<string | null> {
  return browserCdpUrlForRunner(ddevRunnerName(taskId), taskId);
}

/** Close the tabs this task's agents left behind in the runner's headed browser, keeping
 *  the one recorded as the human's view. Best-effort; null when there was nothing to
 *  close. The image bakes the script at /opt, next to the puppeteer-core install it
 *  resolves. */
export async function closeRunnerExtraTabs(taskId: string): Promise<number | null> {
  return closeExtraBrowserTabs(ddevRunnerName(taskId), taskId, '/opt/browser-close-extra-tabs.js');
}

/** Put the runner's headed browser window back to the full desktop after an agent shrank
 *  it for deterministic screenshots. Best-effort; null when there was nothing to do. See
 *  docker/ddev-runner/browser-restore-window.js for why the agents cannot undo it. */
export async function restoreRunnerBrowserWindow(taskId: string): Promise<number | null> {
  return restoreBrowserWindow(ddevRunnerName(taskId), taskId, '/opt/browser-restore-window.js');
}

// --- On-demand step-debugging (Xdebug) ---------------------------------------

/** Parse the default-route gateway from a Linux `/proc/net/route` dump. The
 *  gateway is a little-endian hex quad on the row whose Destination is 00000000.
 *  Used instead of `ip route` so it works regardless of whether iproute2 is in the
 *  DDEV web image. Returns a dotted-quad string or null. */
export function parseProcNetRouteGateway(text: string): string | null {
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/);
    // cols: Iface Destination Gateway Flags ... — default route Destination=00000000.
    if (cols.length >= 3 && cols[1] === '00000000' && /^[0-9A-Fa-f]{8}$/.test(cols[2] ?? '')) {
      const hex = cols[2]!;
      const octets = [hex.slice(6, 8), hex.slice(4, 6), hex.slice(2, 4), hex.slice(0, 2)].map((h) =>
        parseInt(h, 16),
      );
      return octets.join('.');
    }
  }
  return null;
}

/** The IP the nested PHP (L3) container uses to reach the runner (L2): its default
 *  route gateway, read from /proc/net/route INSIDE the DDEV web container via `ddev
 *  exec`. This — NOT host.docker.internal — is the correct xdebug.client_host in this
 *  DinD topology (host.docker.internal resolves to the outer Docker-Desktop host,
 *  above the runner, where nothing in the haive stack listens). Null when it can't
 *  be resolved (caller skips the xdebug wiring rather than misconfigure it). */
async function resolveRunnerGateway(handle: DdevRunnerHandle): Promise<string | null> {
  const res = await ddevExec(handle, 'exec cat /proc/net/route', { timeoutMs: 20_000 });
  if (res.exitCode !== 0) return null;
  return parseProcNetRouteGateway(res.output);
}

/** Routing-only xdebug ini written into the worktree's .ddev/php/ (loaded last —
 *  the zz- prefix sorts after DDEV's 20-xdebug.ini so these win). It sets ONLY the
 *  connect-back target + trigger mode; the xdebug MODE (on/off) stays controlled by
 *  `ddev xdebug on/off`.
 *
 *  The setting NAMES changed between Xdebug 2 (PHP <= 7.1 in DDEV) and Xdebug 3
 *  (PHP >= 7.2), and each major silently ignores the other's keys — so emitting the
 *  wrong set is a no-op and DBGp goes nowhere. We key on the ACTUAL probed major:
 *  - Xdebug 3: client_host + discover_client_host=0 (force the explicit host, else
 *    DDEV dials the request origin — the nested router) + start_with_request=trigger.
 *  - Xdebug 2: remote_host + remote_connect_back=0 (the pre-3 equivalent of
 *    discover off) + remote_autostart=0 (trigger-only; overrides DDEV's =1 so only
 *    XDEBUG_SESSION-triggered requests break, not every page load). */
export function renderXdebugIni(gateway: string, major: number): string {
  const header = [
    '; Managed by Haive on-demand step-debugging. Routes Xdebug DBGp to the',
    '; code-server "Listen for Xdebug" listener via a socat forward on the runner.',
  ];
  const body =
    major >= 3
      ? [
          `xdebug.client_host=${gateway}`,
          `xdebug.client_port=${XDEBUG_PORT}`,
          'xdebug.discover_client_host=0',
          'xdebug.start_with_request=trigger',
        ]
      : [
          'xdebug.remote_enable=1',
          `xdebug.remote_host=${gateway}`,
          `xdebug.remote_port=${XDEBUG_PORT}`,
          'xdebug.remote_connect_back=0',
          'xdebug.remote_autostart=0',
        ];
  // Deliberately NOT overriding xdebug.max_nesting_level: DDEV's default (1000) is a
  // safety net that surfaces runaway/infinite recursion as a fast, clean "Maximum
  // function nesting level reached" abort instead of a slow OOM — which is exactly
  // what you want while debugging (it's how a real infinite-recursion app bug was
  // first spotted). Haive's ini sets ONLY the DBGp routing; it doesn't second-guess
  // DDEV's other xdebug defaults. (A legit app that genuinely recurses >1000 is rare
  // and is a standard, documented xdebug situation the developer can tune themselves.)
  return [...header, ...body, ''].join('\n');
}

/** Probe the running web container's Xdebug MAJOR version so renderXdebugIni emits
 *  the matching setting names. Keys on the real extension version (the invariant),
 *  not a PHP-version guess. Requires xdebug loaded — the caller enables it first.
 *  `php -v` prints e.g. "with Xdebug v2.5.5". Defaults to 3 (current DDEV default)
 *  when the line is absent/unparseable. */
async function resolveXdebugMajor(handle: DdevRunnerHandle): Promise<number> {
  const res = await ddevExec(handle, 'exec php -v', { timeoutMs: 30_000 });
  const m = res.output.match(/Xdebug v(\d+)\./i);
  return m && m[1] ? Number(m[1]) : 3;
}

/** Start a persistent TCP forwarder on the runner: runner:<listenPort> -> <target>.
 *  Uses a DETACHED `docker exec -d` + `exec socat` — a backgrounded `socat … &`
 *  inside a normal `docker exec` does NOT survive (docker reaps the exec's child when
 *  the foreground command returns). Idempotent via a PORT probe, NOT `pgrep -f`: the
 *  guard's own command line contains the socat invocation, so `pgrep -f "socat…"`
 *  matches itself and would never start. fork+reuseaddr; a NAME target is re-resolved
 *  per connection (survives a recreate) and need not exist yet (the listener binds
 *  immediately, resolves on first connect). Best-effort — logs and continues. */
async function startRunnerForward(
  runner: string,
  listenPort: number,
  target: string,
): Promise<void> {
  const guarded =
    `(</dev/tcp/127.0.0.1/${listenPort}) 2>/dev/null && exit 0 || ` +
    `exec socat "TCP-LISTEN:${listenPort},fork,reuseaddr" "TCP:${target}"`;
  await exec('docker', ['exec', '-d', '-u', 'ddev', runner, 'bash', '-c', guarded], {
    timeout: 15_000,
  }).catch((err) => {
    log.warn(
      { runner, listenPort, target, cause: safeErrorDetails(err) },
      'runner TCP forward start failed',
    );
  });
}

const XDEBUG_INI_RELPATH = ['.ddev', 'php', 'zz-haive-xdebug.ini'];

/** Wire on-demand Xdebug step-debugging for a running DDEV project so the IDE's
 *  php-debug listener receives DBGp. Idempotent + restart-minimal:
 *   1. resolve the runner gateway the PHP container routes through;
 *   1b. enable xdebug + probe its MAJOR version (2.x vs 3.x use different setting
 *       names) so the ini is rendered with keys the installed extension honors;
 *   2. write .ddev/php/zz-haive-xdebug.ini (host=gateway, trigger-only) — only when
 *      its content changed (gateway drift across a cold-boot, or first enable);
 *   3. forward runner:9003 -> <ide>:9003 with a socat fork listener (pgrep-guarded,
 *      mirrors start-browser-desktop.sh); the IDE need not be up yet (fork resolves
 *      the target per connection);
 *   4. `ddev restart` ONLY when the ini changed (to copy it into the web container's
 *      php conf.d), then `ddev xdebug on` (loads the extension + debug mode).
 *  Best-effort: a gateway-resolution failure logs and returns without touching the
 *  project, so a debug-setup hiccup never breaks the app's DDEV bring-up. */
export async function ensureDdevXdebug(
  handle: DdevRunnerHandle,
  opts: {
    repoSubpath: string;
    ideContainer: string;
    onProgress?: (line: string) => void;
  },
): Promise<void> {
  const gateway = await resolveRunnerGateway(handle);
  if (!gateway) {
    log.warn(
      { container: handle.container },
      'xdebug: could not resolve runner gateway — skipping step-debug wiring (app unaffected)',
    );
    return;
  }

  // Enable xdebug up front so the version probe sees a loaded extension (`php -v`
  // omits the version line when xdebug is off); harmless when already on. The MAJOR
  // version decides which setting names the ini must use — Xdebug 2.x and 3.x keys
  // are mutually ignored, so the wrong set is a silent no-op.
  const preOn = await ddevExec(handle, 'xdebug on', { timeoutMs: 120_000 });
  if (preOn.exitCode !== 0) {
    log.warn(
      { container: handle.container, ...commandFailureDetails(preOn) },
      'xdebug: initial `ddev xdebug on` non-zero (continuing; version probe may default to 3)',
    );
  }
  const major = await resolveXdebugMajor(handle);

  // The repository root anchors it; the worktree tail in the subpath is walked, never joined.
  const { anchor, rel } = splitRepoSubpath(XDEBUG_REPO_STORAGE_ROOT, opts.repoSubpath);
  const iniRel = joinRel(rel, XDEBUG_INI_RELPATH.join('/'));
  const iniDirRel = joinRel(rel, XDEBUG_INI_RELPATH.slice(0, -1).join('/'));
  const desired = renderXdebugIni(gateway, major);
  const prev = await readTextNoFollow(anchor, iniRel);
  const changed = prev !== desired;
  if (changed) {
    await writeFileNoFollow(anchor, iniRel, desired, { createParents: true });
    // New file is worker(root)-owned inside the 1000-owned worktree; hand the php dir to the ddev
    // user (uid 1000) so it reads the ini when DDEV copies .ddev/php/*.ini into conf.d.
    //
    // This replaces a `chown -R` SHELL-OUT, which no fs scan could see and which does not behave
    // the same in the two places it ran: BusyBox recurses by path, GNU coreutils follows a linked
    // argument. The anchored walk skips links and counts them instead. Best-effort, as before.
    await applyTreeNoFollow(anchor, iniDirRel, {
      owner: { uid: SANDBOX_UID, gid: SANDBOX_GID },
    }).catch(() => {});
  }

  // socat forward on the runner: runner:9003 -> <ide>:9003. The runner resolves the
  // IDE by name on the sandbox network (re-resolved per connection, so it survives an
  // IDE recreate); the IDE need not be up yet — fork binds 9003 now and resolves the
  // target when PHP first connects.
  await findTaskRunner(opts.ideContainer, handle.taskId);
  await startRunnerForward(
    await taskRunnerId(handle),
    XDEBUG_PORT,
    `${opts.ideContainer}:${XDEBUG_PORT}`,
  );

  // A freshly-written .ddev/php ini is only copied into the web container's php
  // conf.d at a (re)start, so restart when it changed. Unchanged (warm-recover)
  // skips the restart — just (re)assert xdebug on, which is cheap and idempotent.
  if (changed) {
    opts.onProgress?.('Applying Xdebug configuration (ddev restart)…');
    const restart = await ddevExec(handle, 'restart', {
      timeoutMs: 900_000,
      onLine: opts.onProgress,
    });
    if (restart.exitCode !== 0) {
      log.warn(
        { container: handle.container, ...commandFailureDetails(restart) },
        'xdebug: ddev restart after ini write non-zero (continuing to xdebug on)',
      );
    }
  }
  // Re-assert on: a `ddev restart` above resets xdebug to the project default
  // (typically off), so enable it again. Idempotent + cheap when already on.
  const on = await ddevExec(handle, 'xdebug on', { timeoutMs: 120_000 });
  if (on.exitCode !== 0) {
    log.warn(
      { container: handle.container, ...commandFailureDetails(on) },
      'xdebug: `ddev xdebug on` non-zero',
    );
    return;
  }
  log.info(
    { container: handle.container, gateway, major, ide: opts.ideContainer },
    'xdebug wired for task',
  );

  // Lane C1: also forward runner:9229 -> <DDEV web container>:9229 so the Editor tab
  // can attach to a Node --inspect running INSIDE the DDEV web container (e.g. a
  // project that runs Node under DDEV with NODE_OPTIONS=--inspect; harmless when
  // nothing listens). The web container is nested in the runner's dockerd, so the
  // runner reaches it by its own IP (post-restart value). Re-forwards only when the
  // IP changed (idempotent across warm-recover); best-effort.
  await ensureDdevNodeForward(handle);
}

/** Forward runner:9229 -> the DDEV web container's :9229 (Lane C1). The web IP can
 *  change across a restart, so always refresh: drop any existing 9229 forwarder, then
 *  start a fresh detached one to the CURRENT IP. The runner is on the same nested
 *  bridge as the web container, so it reaches the IP directly. Best-effort. */
async function ensureDdevNodeForward(handle: DdevRunnerHandle): Promise<void> {
  const res = await ddevExec(handle, 'exec hostname -i', { timeoutMs: 15_000 });
  const webIp = res.output.match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/)?.[1];
  if (!webIp) return;
  // pkill runs as its own exec (process is `pkill`, which excludes its own pid) so it
  // never matches itself. After it, port 9229 is free, so startRunnerForward's port
  // guard proceeds to start the fresh forwarder to the current IP.
  await whileRunnerBusy(handle.container, async () =>
    exec(
      'docker',
      [
        'exec',
        '-u',
        'ddev',
        await taskRunnerId(handle),
        'pkill',
        '-f',
        `socat.*TCP-LISTEN:${XDEBUG_NODE_PORT}`,
      ],
      { timeout: 10_000 },
    ),
  ).catch(() => {});
  await startRunnerForward(
    await taskRunnerId(handle),
    XDEBUG_NODE_PORT,
    `${webIp}:${XDEBUG_NODE_PORT}`,
  );
}

/** Expose the task's DDEV database on the runner's reserved loopback host port: a socat
 *  hop `runner:<dbPort> -> <nested db container IP>:<internalPort>`, so a host client
 *  hitting `127.0.0.1:<dbPort>` (the create-time `-p`) reaches the project DB. The db
 *  container IP drifts across a `ddev restart`/cold-boot (like the web IP), so always
 *  refresh: drop any existing forwarder on the port, then start a fresh one to the CURRENT
 *  IP. No-op when db access was off at runner start (no reserved port) or the project has
 *  no reachable `db` service (sqlite / `omit_containers: [db]`). Best-effort: logs, never
 *  throws. */
export async function ensureDdevDbForward(
  handle: DdevRunnerHandle,
  taskId: string,
  engine: string,
): Promise<void> {
  const dbPort = await readDdevDbPort(await taskRunnerId(handle));
  if (!dbPort) return; // db access was off at runner start — nothing reserved to serve
  // The DDEV web container resolves `db` to the db container on the project network; the
  // runner (the db container's docker host) reaches that IP directly, same as the
  // node-forward web IP. Empty/no-resolve => no db service to expose.
  const res = await ddevExec(handle, 'exec getent hosts db', { timeoutMs: 15_000 });
  const dbIp = res.output.match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/)?.[1];
  if (!dbIp) {
    log.info(
      { taskId, container: handle.container },
      'ddev db service not resolvable; db port not exposed',
    );
    return;
  }
  const internalPort = ddevDbInternalPort(engine);
  // pkill runs as its own exec (process `pkill`, excludes its own pid) so it never matches
  // itself; after it port `dbPort` is free, so startRunnerForward's port guard starts the
  // fresh forwarder to the current IP.
  await whileRunnerBusy(handle.container, async () =>
    exec(
      'docker',
      [
        'exec',
        '-u',
        'ddev',
        await taskRunnerId(handle),
        'pkill',
        '-f',
        `socat.*TCP-LISTEN:${dbPort}`,
      ],
      { timeout: 10_000 },
    ),
  ).catch(() => {});
  await startRunnerForward(await taskRunnerId(handle), dbPort, `${dbIp}:${internalPort}`);
  log.info(
    { taskId, container: handle.container, dbPort, engine },
    'ddev db port exposed on host loopback',
  );
}

/** Tear down every DinD runner for a task (container + its anon docker volume).
 *  Safe to call for any task; returns the number removed. Rejects when docker cannot list or
 *  remove them, so a resolved call means they are gone. */
export async function killTaskDdevRunners(taskId: string): Promise<number> {
  const ids = await listOwnedTaskRunnerIds('haive.ddev', taskId).catch((err: unknown) => {
    throw new RunnerProbeError(ddevRunnerName(taskId), err);
  });
  let failure: unknown;
  if (ids.length > 0) {
    // A refusal must reject so task cleanup retains the access snapshots too.
    for (const id of ids) await assertDdevRemovalSafe(id, taskId);
    // Another teardown may remove the containers between listing and removal.
    await exec('docker', ['rm', '-f', '-v', ...ids], { timeout: 60_000 }).catch(
      async (err: unknown) => {
        failure = err;
        const remaining = await listOwnedTaskRunnerIds('haive.ddev', taskId, ids).catch(() => ids);
        if (remaining.length === 0) failure = undefined;
      },
    );
  }
  const name = ddevRunnerName(taskId);
  await cleanupAbsentRunner(name, { removeMasks: true });
  if (failure) rethrowDockerFailure(failure);
  return ids.length;
}
