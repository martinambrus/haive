import { runnerFailureDetails } from './boot-failure.js';
import { ToolOutputError, toolFailureDetails } from '../tool-output-error.js';
import { connectNewRunner } from './runner-network.js';
import {
  CHECKOUT_IDENTITY_LABEL,
  checkoutIdentity,
  runnerCheckoutMatches,
} from './checkout-identity.js';
import { withInteractiveCheckout } from '../repo/interactive-checkout.js';
import {
  discoverTaskRunner,
  findTaskRunner,
  RunnerProbeDiagnosis,
  RunnerProbeError,
} from './runner-probe.js';
import { SANDBOX_CORE_IMAGE } from './image-composer.js';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { and, eq, gte, lte } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  CODE_SERVER_IMAGE,
  IDE_IDLE_GRACE_MS,
  IDE_INTERNAL_PORT,
  IDE_RUNNER_LABEL,
  INSTALL_LABEL,
  RUNNER_SUBPATH_LABEL,
  SHARED_VOLUME,
  appRunnerName,
  ddevRunnerName,
  ideExtensionsVolumeName,
  ideRunnerName,
  ideSessionKey,
  ideUserDataVolumeName,
  legacyTaskIdeUserDataVolumeName,
  logger,
  installLabel,
  repoIdeSessionId,
  volumeName,
} from '@haive/shared';
import {
  taskMayRunWithoutRepository,
  taskScratchPath,
  taskScratchSubpath,
} from '../repo/scratch-workspace.js';
import { resolveDdevWorkspace } from '../step-engine/steps/workflow/_task-meta.js';
import {
  buildMountArgs,
  defaultDockerRunner,
  volumeRemovalReason,
  type DockerVolumeMount,
  type DockerVolumeOpResult,
} from './docker-runner.js';
import {
  IDE_MOUNTS_LABEL,
  containerRepoBoundary,
  mountMaskFiles,
  mountsIdentity,
  readMountsLabel,
} from './runner-mounts.js';
import { getRedis } from '../redis.js';
import { runnerSubpathVerdict } from './app-runner.js';
import { ideSessionHeld } from './ide-session.js';
import { ensureSandboxCoreImage } from './sandbox-core-image.js';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { isReadOnlyLocalRepo } from '@haive/shared/schemas';
import { confirmedBatchRemovalIds } from './runtime-runner-removal.js';
import { listOwnedTaskRunnerIds, ownsRuntimeRunner } from './runtime-runner-ownership.js';

// Per-task browser IDE: a code-server container serving the task's worktree as its
// ONLY workspace folder. It mirrors the app-runner's lifecycle (long-lived
// container, NIC on the sandbox network so the api proxies it by DNS name) but is
// lazily launched when the user opens the Editor tab and reaped after a grace once
// the tab closes. The repo volume is mounted by SUBPATH = the worktree, so the
// root checkout and sibling worktrees are physically absent inside the editor —
// the rooting guarantee. code-server runs `--auth none`, reachable only on the
// internal network; the api proxy is the auth boundary.

const exec = promisify(execFile);
const log = logger.child({ module: 'ide-runner' });

const REPO_VOLUME = volumeName(SHARED_VOLUME.repos);
const HOST_REPO_ROOT = process.env.HOST_REPO_ROOT ?? '/host-fs';
// code-server (codercom image) runs as uid:gid 1000:1000 — the same `node` user
// the repo volume is already chowned to for the CLI sandbox.
const IDE_UID = '1000:1000';
// Reuse the CLI sandbox image as the throwaway chown/seed helper (it has bash +
// coreutils), exactly as task-auth-volume does.
const HELPER_IMAGE = process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE;
const HELPER_TIMEOUT_MS = 60_000;
// The bound `startIdeRunner`'s `docker run` already gives a first boot, which pulls the image.
const IDE_IMAGE_PULL_TIMEOUT_MS = 120_000;
// What follows the image in `docker run`. With the image it is the launch spec stamped on the
// container: an editor started with another spec is replaced once it is idle.
const IDE_SERVER_ARGS = [
  '--auth',
  'none',
  '--bind-addr',
  `0.0.0.0:${IDE_INTERNAL_PORT}`,
  '--extensions-dir',
  '/ext',
  '--user-data-dir',
  '/udata',
  '--disable-telemetry',
  '--disable-update-check',
  // Preview apps run in their runtime runner. Never expose arbitrary IDE
  // container ports as active content on the authenticated api origin.
  '--disable-proxy',
  '/workspace',
];
const IDE_LAUNCH_SPEC_LABEL = 'haive.ide.spec';
const IDE_LAUNCH_SPEC = [CODE_SERVER_IMAGE, ...IDE_SERVER_ARGS].join(' ');

export interface IdeRunnerHandle {
  /** The IDE container name. */
  container: string;
}

// A container from before the label existed reads as empty, and so as stale; one docker cannot
// inspect is kept rather than called stale.
async function launchIsStale(name: string): Promise<boolean> {
  try {
    const { stdout } = await exec(
      'docker',
      ['inspect', '-f', `{{index .Config.Labels "${IDE_LAUNCH_SPEC_LABEL}"}}`, name],
      { timeout: 15_000 },
    );
    return stdout.trim() !== IDE_LAUNCH_SPEC;
  } catch {
    return false;
  }
}

// The image a replacement launches: on the host already, else pulled within a bound. Throws when it
// cannot be had. A failed inspect, whatever its cause, falls through to the pull, which decides.
async function ensureCodeServerImage(): Promise<void> {
  try {
    await exec('docker', ['image', 'inspect', CODE_SERVER_IMAGE], { timeout: 15_000 });
  } catch {
    await exec('docker', ['pull', '--quiet', CODE_SERVER_IMAGE], {
      timeout: IDE_IMAGE_PULL_TIMEOUT_MS,
    });
  }
}

// A registry that cannot be read counts as held: nothing is replaced on a guess.
async function editorHeld(sessionId: string): Promise<boolean> {
  try {
    return ideSessionHeld(await getRedis().hgetall(ideSessionKey(sessionId)), IDE_IDLE_GRACE_MS);
  } catch {
    return true;
  }
}

/** Resolve the volume-relative subpath the IDE must open as its (only) workspace
 *  folder: the task's git worktree when one exists, else the repo root. Returns
 *  null when the task has no editable volume-backed repo — read-only local-path
 *  repos (bound from /host-fs) are out of scope for the writable editor in v1, and
 *  the caller surfaces that to the web. Reuses resolveDdevWorkspace, the same
 *  resolver the DDEV/app runtimes use to target the worktree. */
export async function resolveIdeWorkspaceSubpath(
  db: Database,
  taskId: string,
): Promise<string | null> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { repositoryId: true, userId: true, type: true, metadata: true },
  });
  // A repo-less task's workspace is its scratch directory, on this same volume. The Editor tab is
  // worktree-gated for `workflow`/`run_app` ONLY, so it is enabled on a running or failed
  // `kb_author` run — returning null here left that tab advertising an editor that could not boot.
  //
  // Entitlement is the RULE; existence only confirms the directory is there to open. Existence
  // alone was wrong: an anchored task whose repository was deleted can already have an empty
  // scratch directory from before that case was refused, and a FAILED task's workspace is kept on
  // purpose — so a stale directory would have read as permission.
  if (!task?.repositoryId) {
    if (!task || !taskMayRunWithoutRepository(task)) return null;
    const exists = await stat(taskScratchPath(task.userId, taskId))
      .then((st) => st.isDirectory())
      .catch(() => false);
    return exists ? taskScratchSubpath(task.userId, taskId) : null;
  }
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId),
    columns: { storagePath: true, localPath: true },
  });
  const repoPath = repo?.storagePath ?? repo?.localPath ?? null;
  if (!repoPath) return null;
  // Local-path repos resolve under the host bind root and are mounted read-only
  // end to end — no writable editor for them in v1.
  if (repoPath.startsWith(HOST_REPO_ROOT + '/')) return null;
  const ws = await resolveDdevWorkspace(db, taskId, repoPath);
  return ws?.repoSubpath ?? null;
}

// Old launches left unlabelled volumes. Check all users and task states before
// mounting or removing one, including when seeding settings.
async function hasUniqueLegacyPrefix(db: Database, taskId: string): Promise<boolean> {
  const prefix = taskId.slice(0, 13);
  const rows = await db.query.tasks.findMany({
    columns: { id: true },
    where: and(
      gte(schema.tasks.id, `${prefix}-0000-0000-000000000000`),
      lte(schema.tasks.id, `${prefix}-ffff-ffff-ffffffffffff`),
    ),
    limit: 2,
  });
  return rows.length === 1 && rows[0]!.id === taskId;
}

const editorVolumeLookup = { throwOnFailure: true, kind: 'editor' } as const;

async function ownedLegacyData(db: Database, taskId: string): Promise<string | null> {
  const legacy = legacyTaskIdeUserDataVolumeName(taskId);
  if (!(await defaultDockerRunner.volumeExists(legacy, editorVolumeLookup))) return null;
  const owner = await defaultDockerRunner.volumeLabel?.(legacy, 'haive.task.id', 'editor');
  if (owner === undefined) throw new Error('Cannot read legacy editor volume ownership');
  if (owner === taskId || (owner === null && (await hasUniqueLegacyPrefix(db, taskId))))
    return legacy;
  log.warn({ taskId, legacy }, 'keeping legacy editor volume whose ownership is unproven');
  return null;
}

async function ensureIdeVolume(name: string, task?: { db: Database; id: string }): Promise<string> {
  if (await defaultDockerRunner.volumeExists(name, editorVolumeLookup)) return name;
  if (task) {
    const legacy = await ownedLegacyData(task.db, task.id);
    if (legacy) return legacy;
  }
  const created = await defaultDockerRunner.volumeCreate(name);
  if (!created.ok) {
    throw new ToolOutputError(
      `Failed to create IDE volume ${name}: ${created.timedOut ? 'timed out' : created.stderr || 'unknown error'}`,
    );
  }
  return name;
}

/** Create (if missing) and chown the IDE's two writable volumes, and seed the
 *  user-data volume's global settings.json. The extensions volume is per-USER
 *  (install once, reused across every task); the user-data volume is per-TASK
 *  (settings + workbench state + hot-exit backups) and persists across the
 *  idle-grace container reap so reopening never loses unsaved work. Docker creates
 *  volume mountpoints root-owned, so a throwaway helper chowns them to the
 *  code-server uid before the editor can write. Idempotent. */
export async function ensureIdeVolumes(
  taskId: string,
  userId: string,
  settingsJson: string,
  db: Database,
): Promise<{ extVolume: string; udataVolume: string }> {
  // The seed helper below runs on HELPER_IMAGE, which is built locally and pushed to no
  // registry — a pruned host fails here and the Editor tab never opens.
  await ensureSandboxCoreImage(HELPER_IMAGE);

  const extVolume = await ensureIdeVolume(ideExtensionsVolumeName(userId));
  const udataVolume = await ensureIdeVolume(
    ideUserDataVolumeName(taskId),
    taskId.startsWith('repo-') ? undefined : { db, id: taskId },
  );

  // One helper run: chown both mounts and write the seeded settings into the
  // user-data volume. settings.json is overwritten on every launch — the DB is the
  // source of truth for a user's global IDE settings (the settings page edits it).
  const mounts: DockerVolumeMount[] = [
    { source: extVolume, target: '/ext', readOnly: false },
    { source: udataVolume, target: '/udata', readOnly: false },
  ];
  // Check the whole stdin payload before replacing the previous settings on a reused volume.
  const seedScript = [
    'set -e',
    'mkdir -p /udata/User',
    'tmp=$(mktemp /udata/User/.settings.XXXXXX)',
    `trap 'rm -f -- "$tmp"' EXIT`,
    'cat > "$tmp"',
    'size=$(wc -c < "$tmp")',
    `[ "$size" -eq ${Buffer.byteLength(settingsJson)} ]`,
    // mktemp creates the file 0600; keep the 0644 a plain redirect gave settings.json.
    'chmod 644 "$tmp"',
    `chown -R ${IDE_UID} /ext /udata`,
    'mv -fT -- "$tmp" /udata/User/settings.json',
  ].join('\n');
  const result = await defaultDockerRunner.run({
    image: HELPER_IMAGE,
    cmd: ['bash', '-c', seedScript],
    mounts,
    entrypoint: '',
    user: 'root',
    stdinPrompt: settingsJson,
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    throw new ToolOutputError(
      `IDE volume prep failed for task ${taskId} (exit ${result.exitCode ?? 'unknown'}): ${result.stderr.slice(-500)}`,
    );
  }

  return { extVolume, udataVolume };
}

/** Launch a per-task code-server container: the worktree subpath mounted WRITABLE
 *  at /workspace (its only folder), the per-user extensions volume at /ext, and the
 *  per-task user-data volume at /udata. Binds 0.0.0.0:8080 with auth disabled
 *  (the api proxy authenticates); joins the sandbox network so the api reaches it
 *  by DNS name. Drops any stale container first. */
export async function startIdeRunner(params: {
  taskId: string;
  repositoryId?: string;
  workspaceSubpath: string;
  checkoutIdentity?: string;
  /** Stamped as `IDE_MOUNTS_LABEL`. */
  mountsLabel?: string;
  /** The mounts that match the agent sandbox (`containerRepoBoundary`): `.git` and, at a
   *  repository root, `.haive/worktrees` read-only, and the empty file over a worktree's `.git`. */
  gitDataMounts: DockerVolumeMount[];
  extVolume: string;
  udataVolume: string;
}): Promise<IdeRunnerHandle & { id: string }> {
  const name = ideRunnerName(params.taskId);
  const stale = await findTaskRunner(name, params.taskId);
  if (stale)
    await exec('docker', ['rm', '-f', '-v', stale.id], { timeout: 30_000 }).catch(() => {});

  const { stdout } = await exec(
    'docker',
    [
      'run',
      '-d',
      '--name',
      name,
      '--label',
      installLabel(),
      '--label',
      params.repositoryId
        ? `haive.repo.id=${params.repositoryId}`
        : `haive.task.id=${params.taskId}`,
      '--label',
      `${IDE_RUNNER_LABEL}=1`,
      '--label',
      `${RUNNER_SUBPATH_LABEL}=${params.workspaceSubpath}`,
      '--label',
      `${IDE_LAUNCH_SPEC_LABEL}=${IDE_LAUNCH_SPEC}`,
      '--label',
      `${CHECKOUT_IDENTITY_LABEL}=${params.checkoutIdentity ?? (await checkoutIdentity(params.workspaceSubpath))}`,
      ...(params.mountsLabel ? ['--label', `${IDE_MOUNTS_LABEL}=${params.mountsLabel}`] : []),
      // Built by `buildMountArgs`, not spelled out here. This is the THIRD site to need
      // `volume-nocopy` on a subpath mount and the third to have been written without it — the
      // sandbox had it, the terminal did not, and neither did this. Docker seeds an empty subpath
      // from the image directory at the same target and copies its OWNERSHIP, so a scratch
      // workspace chowned to 1000:1000 comes back root:root and code-server, which runs as 1000,
      // can open the workspace but cannot save. One function decides how a subpath mount is
      // spelled, so a fourth site cannot get it wrong.
      ...buildMountArgs([
        ...params.gitDataMounts,
        { source: REPO_VOLUME, target: '/workspace', subpath: params.workspaceSubpath },
      ]),
      '-v',
      `${params.extVolume}:/ext`,
      '-v',
      `${params.udataVolume}:/udata`,
      CODE_SERVER_IMAGE,
      ...IDE_SERVER_ARGS,
    ],
    { timeout: 120_000 },
  );

  const id = stdout.trim();
  await connectNewRunner('ide', params.taskId, id);

  log.info({ taskId: params.taskId, container: name }, 'ide runner started');
  return { container: name, id };
}

/** Best-effort wait until code-server answers its /healthz endpoint, so the api's
 *  first proxied request lands on a live server. Swallows probe failures (the image
 *  may lack curl/wget) — readiness is advisory; the web retries the iframe anyway. */
async function waitForIdeReady(name: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const probe = `curl -fsS http://localhost:${IDE_INTERNAL_PORT}/healthz 2>/dev/null || wget -qO- http://localhost:${IDE_INTERNAL_PORT}/healthz 2>/dev/null || true`;
  do {
    const out = await exec('docker', ['exec', name, 'sh', '-c', probe], { timeout: 8_000 })
      .then((o) => o.stdout)
      .catch(() => '');
    // /healthz returns {"status":"alive"|"expired"}; either means the HTTP server
    // is up (it reads "expired" until a client connects). Match the field, not the
    // value — keying on "alive" would never fire before the first editor connects.
    if (out.includes('"status"')) return true;
    if (Date.now() >= deadline) break;
    await new Promise((res) => setTimeout(res, 1000));
  } while (Date.now() < deadline);
  return false;
}

/** Ensure the task's IDE container is up, launching it (and its volumes) if not.
 *  Idempotent and coalesced: concurrent opens of the same task share one boot.
 *  Returns null when the task has no editable repo (caller surfaces "unavailable").
 *  A stopped/stale container is removed and recreated; the per-task user-data volume
 *  survives a recreate so unsaved work is restored. */
const inFlightIdeBoots = new Map<string, Promise<IdeRunnerHandle | null>>();

/** Repository editors always open the checkout root, independent of task worktrees. */
export async function resolveRepoIdeWorkspaceSubpath(
  db: Database,
  repositoryId: string,
  userId: string,
): Promise<string | null> {
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, userId)),
    columns: { storagePath: true, localPath: true, status: true, source: true, writable: true },
  });
  const repoPath = repo?.storagePath ?? repo?.localPath;
  if (
    !repo ||
    repo.status !== 'ready' ||
    isReadOnlyLocalRepo(repo) ||
    !repoPath ||
    repoPath.startsWith(HOST_REPO_ROOT + '/')
  ) {
    return null;
  }
  return `${userId}/${repositoryId}`;
}

export async function ensureRepoIdeRunnerStarted(
  db: Database,
  repositoryId: string,
  userId: string,
  settingsJson: string,
): Promise<IdeRunnerHandle | null> {
  return ensureIdeRunnerStarted(
    db,
    repoIdeSessionId(repositoryId),
    userId,
    settingsJson,
    repositoryId,
  );
}

export async function ensureIdeRunnerStarted(
  db: Database,
  taskId: string,
  userId: string,
  settingsJson: string,
  repositoryId?: string,
): Promise<IdeRunnerHandle | null> {
  const repoId =
    repositoryId ??
    (
      await db.query.tasks.findFirst({
        where: eq(schema.tasks.id, taskId),
        columns: { repositoryId: true },
      })
    )?.repositoryId;
  return withInteractiveCheckout(db, repoId, async (check) => {
    const handle = await ensureIdeRunnerCoalesced(db, taskId, userId, settingsJson, repositoryId);
    await check();
    return handle;
  });
}

async function ensureIdeRunnerCoalesced(
  db: Database,
  taskId: string,
  userId: string,
  settingsJson: string,
  repositoryId?: string,
): Promise<IdeRunnerHandle | null> {
  const inFlight = inFlightIdeBoots.get(taskId);
  if (inFlight) return inFlight;
  const boot = ensureIdeRunnerStartedInner(db, taskId, userId, settingsJson, repositoryId);
  inFlightIdeBoots.set(taskId, boot);
  try {
    return await boot;
  } finally {
    inFlightIdeBoots.delete(taskId);
  }
}

async function ensureIdeRunnerStartedInner(
  db: Database,
  taskId: string,
  userId: string,
  settingsJson: string,
  repositoryId?: string,
): Promise<IdeRunnerHandle | null> {
  const workspaceSubpath = repositoryId
    ? await resolveRepoIdeWorkspaceSubpath(db, repositoryId, userId)
    : await resolveIdeWorkspaceSubpath(db, taskId);
  if (!workspaceSubpath) return null;

  const identity = await checkoutIdentity(workspaceSubpath);
  const name = ideRunnerName(taskId);
  // `hasRepo` is the task's own, so a repo-less `kb_author` workspace is never lstat'ed as though
  // it were a repository root. The boundary matches the agent sandbox for what the editor mounts:
  // the empty file over a worktree's `.git`, or a repository root's `.git` and `.haive/worktrees`
  // read-only. A DDEV SUB-DIRECTORY workspace has neither, so it needs none.
  const task = repositoryId
    ? null
    : await db.query.tasks.findFirst({
        where: eq(schema.tasks.id, taskId),
        columns: { repositoryId: true },
      });
  const boundary = await containerRepoBoundary(
    { source: REPO_VOLUME, target: '/workspace', subpath: workspaceSubpath },
    { hasRepo: repositoryId != null || task?.repositoryId != null },
  );
  const mountsLabel = mountsIdentity(boundary);
  // An editor replaced for its launch is removed by startIdeRunner, right before the new one is
  // launched: a failure while the volumes and mounts are prepared then leaves it running.
  let replacingStale = false;
  const runner = await findTaskRunner(name, taskId);
  if (runner?.running) {
    // The editor mounts ONE workspace, and the resolved subpath can change under it (a Retry that
    // clears 01-worktree-setup's output re-resolves to the repository root). Reuse only while the
    // running container is the one for this workspace and was created with these mounts.
    const checkoutMatches = await runnerCheckoutMatches(runner.id, workspaceSubpath, { identity });
    const verdict = checkoutMatches
      ? await runnerSubpathVerdict(runner.id, workspaceSubpath)
      : 'other';
    if (verdict === 'absent') {
      // What docker cannot be asked is neither another workspace nor stale, as `launchIsStale`
      // treats an unreadable spec: the editor is kept, not replaced on a guess.
      log.warn(
        { taskId, container: name, workspaceSubpath },
        'ide runner workspace could not be read; keeping it',
      );
      return { container: name };
    }
    // An editor whose mounts label cannot be read is judged by the rest alone.
    const label = verdict === 'match' ? await readMountsLabel(runner.id, IDE_MOUNTS_LABEL) : null;
    const otherMounts = label !== null && label !== mountsLabel;
    if (verdict === 'match' && !otherMounts) {
      if (!(await launchIsStale(runner.id)) || (await editorHeld(taskId)))
        return { container: name };
      // Replacing removes this editor before the new one is launched, so make sure the image is
      // there first: a host that cannot pull (offline after a CODE_SERVER_IMAGE bump) keeps the
      // editor it has. Only this path may keep it: one holding another workspace is recreated
      // whatever the image, and a fresh launch is left to `docker run`, which pulls.
      try {
        await ensureCodeServerImage();
      } catch (err) {
        log.warn(
          {
            taskId,
            container: name,
            image: CODE_SERVER_IMAGE,
            ...runnerFailureDetails(err),
          },
          'ide runner was launched with another image or flags and is idle, but the image to replace it with cannot be had; keeping it',
        );
        return { container: name };
      }
      log.info(
        { taskId, container: name },
        'ide runner was launched with another image or flags and is idle; recreating',
      );
      replacingStale = true;
    } else {
      await stopIdeRunner(taskId, true);
      log.info(
        { taskId, container: name, workspaceSubpath },
        otherMounts
          ? 'ide runner was created with other mounts; recreating'
          : 'ide runner checkout identity or workspace changed; recreating',
      );
    }
  }
  if (!replacingStale) {
    const stale = await findTaskRunner(name, taskId);
    if (stale)
      await exec('docker', ['rm', '-f', '-v', stale.id], { timeout: 30_000 }).catch(() => {});
  }

  const { extVolume, udataVolume } = await ensureIdeVolumes(taskId, userId, settingsJson, db);
  const maskMounts = await mountMaskFiles(name, boundary.masks);
  const gitDataMounts = [...boundary.mounts, ...maskMounts];
  // Registered before the container exists: an entry an earlier container left idle would let the
  // idle reaper stop this one while it boots, and a boot that fails part way would leave a container
  // the reaper never hears of.
  await getRedis().hset(ideSessionKey(taskId), 'lastSeenAt', String(Date.now()));
  const { id } = await startIdeRunner({
    taskId,
    repositoryId,
    workspaceSubpath,
    checkoutIdentity: identity,
    mountsLabel,
    gitDataMounts,
    extVolume,
    udataVolume,
  });
  await waitForIdeReady(id, 15_000);
  if (!repositoryId) await setupIdeDebugging(db, taskId, id);
  return { container: name };
}

// code-server bundles its own Node (not on PATH); used to run the in-container TCP
// forwarders since the image has no socat.
const IDE_BUNDLED_NODE = '/usr/lib/code-server/lib/node';
// 9003 (Xdebug) is forwarded runner->ide (see ddev-runner); only these two are
// forwarded ide->runner so the launch configs can use localhost.
const IDE_CDP_PORT = 9223; // browser CDP (Lane B)
const IDE_NODE_INSPECT_PORT = 9229; // node --inspect (Lane C)

/** When the task opted into debug mode, prepare the Editor tab for step-debugging:
 *  install the PHP/Xdebug debugger from Open VSX (the built-in js-debug already
 *  covers the JS/Node lanes), and stand up the IDE-side TCP forwards so the seeded
 *  launch configs can use stable `localhost` addresses. No-op when debug is off. */
async function setupIdeDebugging(db: Database, taskId: string, name: string): Promise<void> {
  let task: { debugMode: boolean } | undefined;
  try {
    task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { debugMode: true },
    });
  } catch (err) {
    // The editor is already up: a lookup failure skips the debug setup, not the ensure.
    log.warn({ taskId, err }, 'ide debug setup skipped: the task debug flag could not be read');
    return;
  }
  if (!task?.debugMode) return;
  await installXdebugExtension(taskId, name);
  await setupIdeDebugForwards(taskId, name).catch((err: unknown) => {
    log.warn(
      { taskId, container: name, ...runnerFailureDetails(err) },
      'ide debug forwards skipped: runtime presence could not be read',
    );
  });
}

/** Install xdebug.php-debug into the per-user /ext volume (Open VSX is code-server's
 *  default registry). Idempotent (--force); /ext persists per user so this is a fast
 *  no-op after the first debug task. Best-effort. */
async function installXdebugExtension(taskId: string, name: string): Promise<void> {
  try {
    await exec(
      'docker',
      [
        'exec',
        name,
        'code-server',
        '--install-extension',
        'xdebug.php-debug',
        '--extensions-dir',
        '/ext',
        '--force',
      ],
      { timeout: 120_000 },
    );
    log.info({ taskId, container: name }, 'installed xdebug.php-debug for debug-mode task');
  } catch (err) {
    log.warn(
      { taskId, container: name, ...runnerFailureDetails(err) },
      'php-debug extension install failed (PHP step-debug unavailable until installed)',
    );
  }
}

/** Forward the IDE container's localhost CDP (9223) + node-inspect (9229) ports to
 *  the task's runtime runner, so js-debug "Attach to Chrome"/"Attach to Node" can
 *  target a stable `localhost` instead of the runner's dynamic IP (and avoid Chrome's
 *  Host-header rejection of a DNS-name target). The target is whichever per-task
 *  runner exists — the DDEV DinD runner or the app-runner — both of which host the
 *  CDP browser at :9223 and (under debug) expose node at :9229. Resolved by docker
 *  DNS name PER CONNECTION, so it survives a runner recreate. When no runner exists
 *  yet (Editor opened before the runtime is up) the forwards are skipped; reopening
 *  the Editor after the runtime is up re-establishes them. Best-effort. */
async function setupIdeDebugForwards(taskId: string, name: string): Promise<void> {
  const ddevRunner = ddevRunnerName(taskId);
  const appRunner = appRunnerName(taskId);
  const target = (await discoverTaskRunner(ddevRunner, taskId))
    ? ddevRunner
    : (await discoverTaskRunner(appRunner, taskId))
      ? appRunner
      : null;
  if (!target) {
    log.info({ taskId }, 'ide debug forwards skipped — no runtime runner up yet (reopen later)');
    return;
  }
  await startIdeForward(name, IDE_CDP_PORT, target, IDE_CDP_PORT);
  await startIdeForward(name, IDE_NODE_INSPECT_PORT, target, IDE_NODE_INSPECT_PORT);
}

/** Start a detached TCP forwarder inside the IDE container: 127.0.0.1:<localPort>
 *  -> <targetHost>:<targetPort>, using code-server's bundled Node (the image has no
 *  socat). The target host is re-resolved per connection (createServer -> connect),
 *  so a runner recreate (same DNS name, new IP) keeps working. Idempotent: a second
 *  instance exits cleanly when the listen port is already bound. Best-effort. */
async function startIdeForward(
  ideName: string,
  localPort: number,
  targetHost: string,
  targetPort: number,
): Promise<void> {
  const code =
    `const net=require('net');` +
    `const s=net.createServer(c=>{const u=net.connect(${targetPort},'${targetHost}');` +
    `c.on('error',()=>u.destroy());u.on('error',()=>c.destroy());c.pipe(u);u.pipe(c);});` +
    `s.on('error',()=>process.exit(0));s.listen(${localPort},'127.0.0.1');`;
  await exec('docker', ['exec', '-d', ideName, IDE_BUNDLED_NODE, '-e', code], {
    timeout: 15_000,
  }).catch((err) => {
    log.warn(
      { container: ideName, localPort, targetHost, ...runnerFailureDetails(err) },
      'ide debug forward start failed',
    );
  });
}

/** Gracefully stop the task's IDE container (SIGTERM via `docker stop`, giving
 *  code-server time to flush hot-exit backups) and remove it. The per-user
 *  extensions and per-task user-data volumes are intentionally left intact, so a
 *  later reopen restores extensions, settings, and unsaved buffers. Used by the
 *  idle-grace reaper. Only confirmed absence releases the session and volumes.
 *  An unreadable existence or ownership check throws RunnerProbeError.
 *  A false result means a foreign or unremoved editor remains.
 *  Strict replacement must abort if the old editor remains. */
export async function stopIdeRunner(taskId: string, strict = false): Promise<boolean> {
  const name = ideRunnerName(taskId);
  const runner = await findTaskRunner(name, taskId);
  if (!runner) return true;
  let owned: boolean;
  try {
    const { stdout } = await exec(
      'docker',
      ['inspect', '-f', `{{index .Config.Labels "${INSTALL_LABEL}"}}`, runner.id],
      { timeout: 15_000 },
    );
    owned = await ownsNamedIdeRunner(name, stdout.trim());
  } catch (cause) {
    // Existence was established, but ownership is still unknown. Let callers keep
    // the idle-session key and repository user-data volume until a later retry.
    throw new RunnerProbeError(name, cause);
  }
  if (!owned) {
    if (strict) throw editorRemovalError(name, new RunnerProbeDiagnosis('Foreign editor'));
    return false;
  }
  let failure: unknown;
  try {
    if (runner.running) {
      // A failed graceful stop still leaves forced removal available to the idle reaper.
      await exec('docker', ['stop', '--time', '10', runner.id], { timeout: 30_000 }).catch(
        (cause) => {
          if (strict) throw cause;
        },
      );
    }
    const args = strict ? ['rm', '-v', runner.id] : ['rm', '-f', '-v', runner.id];
    await exec('docker', args, { timeout: 30_000 });
  } catch (cause) {
    failure = cause;
  }
  // Another teardown can win the race. Only a fresh listing can prove absence.
  if (await findTaskRunner(name, taskId)) {
    if (strict) throw editorRemovalError(name, failure);
    log.warn(
      { taskId, container: name, ...runnerFailureDetails(failure) },
      'ide runner teardown failed',
    );
    return false;
  }
  if (!strict) log.info({ taskId, container: name }, 'ide runner stopped (idle grace)');
  return true;
}

function editorRemovalError(
  name: string,
  cause: unknown = new RunnerProbeDiagnosis('Editor remains'),
) {
  return new RunnerProbeError(name, cause, 'editor_removal');
}

/** Only called for an exact ideRunnerName match. That install-scoped name proves legacy
 *  ownership even after the owner row is deleted; an explicit foreign label still wins. */
function ownsNamedIdeRunner(id: string, label: string | undefined): Promise<boolean> {
  return ownsRuntimeRunner(id, label, async () => true);
}

/** Session ids of running editors with this install's exact deterministic name and no
 *  foreign install label. Discovery must also recover legacy editors without owner rows. */
export async function listIdeRunnerSessions(): Promise<string[]> {
  const { stdout } = await exec(
    'docker',
    [
      'ps',
      '--filter',
      `label=${IDE_RUNNER_LABEL}`,
      '--format',
      `{{.Names}}\t{{.Label "haive.task.id"}}\t{{.Label "haive.repo.id"}}\t{{.Label "${INSTALL_LABEL}"}}`,
    ],
    { timeout: 15_000 },
  );
  const sessions: string[] = [];
  for (const line of stdout.split('\n')) {
    const [name, taskId, repositoryId, install] = line.split('\t');
    const sessionId = repositoryId ? repoIdeSessionId(repositoryId) : taskId;
    if (
      sessionId &&
      ideRunnerName(sessionId) === name &&
      (await ownsNamedIdeRunner(name!, install))
    )
      sessions.push(sessionId);
  }
  return sessions;
}

// Forced removal normally succeeds for an absent volume. A concurrent teardown
// can also report absence explicitly, which needs no operator action.
const volumeAbsent = /\bno such volume\b/i;

function volumeRemoved(result: DockerVolumeOpResult): boolean {
  return result.ok || volumeAbsent.test(result.error || result.stderr);
}

/** Repository deletion also discards its editor state. Wait out a boot already in progress
 *  so it cannot create a container after cleanup has finished. If the editor remains
 *  or its removal cannot be verified, throw before touching its volume. A false
 *  result leaves the volume for the repository cleanup sweep. */
export async function killRepoIdeRunner(repositoryId: string): Promise<boolean> {
  const sessionId = repoIdeSessionId(repositoryId);
  await inFlightIdeBoots.get(sessionId)?.catch(() => undefined);
  if (!(await stopIdeRunner(sessionId))) throw editorRemovalError(ideRunnerName(sessionId));
  const volume = ideUserDataVolumeName(sessionId);
  try {
    const removed = await defaultDockerRunner.volumeRemove(volume);
    if (volumeRemoved(removed)) return true;
    log.warn(
      {
        repositoryId,
        volume,
        exitCode: removed.exitCode ?? null,
        reason: volumeRemovalReason(removed),
      },
      'failed to remove repository editor volume',
    );
  } catch (err) {
    if (volumeAbsent.test(safeErrorMessage(err))) return true;
    log.warn(
      { repositoryId, volume, reason: 'failed', ...safeErrorDetails(err) },
      'failed to remove repository editor volume',
    );
  }
  return false;
}

/** Remove owned editor containers. PR wait keeps all user data for reopening.
 *  Definitive teardown removes owned task data but always keeps user extensions.
 *  Repository deletion requires confirmed removal before unlinking the workspace
 *  and uses onVolumeFailure to retry without losing the container count.
 *  With requireRemoval, a partial removal throws before any volume cleanup.
 *  If listing containers fails, throw RunnerProbeError after attempting any
 *  requested volume cleanup so callers retain the editor session. */
export async function killTaskIdeContainers(
  taskId: string,
  db: Database,
  {
    keepUserData = false,
    requireRemoval = false,
    onVolumeFailure,
  }: {
    keepUserData?: boolean;
    requireRemoval?: boolean;
    onVolumeFailure?: () => void;
  } = {},
): Promise<number> {
  // As for repository editors, a boot already in progress could outlive the sweep.
  await inFlightIdeBoots.get(taskId)?.catch(() => undefined);
  let ids: string[] = [];
  let probeError: RunnerProbeError | undefined;
  try {
    ids = await listOwnedTaskRunnerIds(IDE_RUNNER_LABEL, taskId);
  } catch (cause) {
    // Cancellation rethrows for the capped re-drive; completion keeps the worktree and records worktree.cleanup_deferred.
    // Docker refuses to remove volumes still held by a container.
    log.warn(
      { taskId, container: ideRunnerName(taskId), ...runnerFailureDetails(cause) },
      'ide runner listing failed',
    );
    probeError = new RunnerProbeError(ideRunnerName(taskId), cause);
  }
  let removedContainers = 0;
  if (ids.length > 0) {
    // Give code-server the same chance to flush hot-exit backups as the idle reaper.
    if (keepUserData)
      await exec('docker', ['stop', '--time', '10', ...ids], { timeout: 30_000 }).catch(() => {});
    try {
      await exec('docker', ['rm', '-f', '-v', ...ids], { timeout: 60_000 });
      removedContainers = ids.length;
    } catch (err) {
      const confirmed = confirmedBatchRemovalIds(ids, (err as { stdout?: unknown } | null)?.stdout);
      removedContainers = confirmed.size;
      const unconfirmedIds = ids.filter((id) => !confirmed.has(id));
      log.warn(
        { taskId, removed: removedContainers, unconfirmedIds, ...runnerFailureDetails(err) },
        'ide runner removal failed',
      );
      if (requireRemoval) {
        const remaining = await listOwnedTaskRunnerIds(IDE_RUNNER_LABEL, taskId, ids).catch(
          () => ids,
        );
        if (remaining.length > 0) throw editorRemovalError(ideRunnerName(taskId), err);
        removedContainers = ids.length;
      }
    }
  }
  if (keepUserData) {
    if (probeError) throw probeError;
    return removedContainers;
  }

  // Both names can exist. A full-ID volume takes precedence only when opening the editor.
  let volumeFailed = false;
  const volume = ideUserDataVolumeName(taskId);
  try {
    const removed = await defaultDockerRunner.volumeRemove(volume);
    if (!volumeRemoved(removed)) {
      volumeFailed = true;
      log.warn(
        { taskId, volume, ...toolFailureDetails(removed) },
        'failed to remove task editor volume',
      );
    }
  } catch (err) {
    if (!volumeAbsent.test(safeErrorMessage(err))) {
      volumeFailed = true;
      log.warn(
        { taskId, volume, ...runnerFailureDetails(err) },
        'failed to remove task editor volume',
      );
    }
  }
  try {
    const legacy = await ownedLegacyData(db, taskId);
    if (legacy) {
      const removed = await defaultDockerRunner.volumeRemove(legacy);
      if (!volumeRemoved(removed)) {
        volumeFailed = true;
        log.warn(
          { taskId, legacy, ...toolFailureDetails(removed) },
          'failed to remove legacy editor volume',
        );
      }
    }
  } catch (err) {
    if (!volumeAbsent.test(safeErrorMessage(err))) {
      volumeFailed = true;
      log.warn(
        { taskId, legacy: legacyTaskIdeUserDataVolumeName(taskId), ...runnerFailureDetails(err) },
        'legacy editor volume cleanup failed',
      );
    }
  }
  if (volumeFailed) onVolumeFailure?.();
  if (probeError) throw probeError;
  return removedContainers;
}
