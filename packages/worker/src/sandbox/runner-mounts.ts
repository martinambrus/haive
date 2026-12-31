import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { SHARED_VOLUME, logger, volumeName } from '@haive/shared';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  readdirNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { safeErrorMessage } from '@haive/shared/logger';
import { repoGitDataBoundary, type GitDataBoundary } from '../queues/cli-exec/gitfile-mask.js';
import { worktreesBoundary } from '../queues/cli-exec/worktrees-boundary.js';
import { WORKER_REPO_STORAGE_ROOT } from '../repo/worktree-git-boundary.js';
import { splitRepoSubpath } from '../repo/worktree-paths.js';
import type { DockerVolumeMount } from './docker-runner.js';
import { runnerStartFailure } from './runner-start-error.js';
import { wrapperVolumeName, wrapperWorkerRoot } from './wrapper-paths.js';

// The repository mounts of a runtime runner (app and DDEV), the browser IDE and the task terminal:
// the same git data boundary an agent sandbox gets, plus the labels that say which set of mounts a
// container was created with.

const exec = promisify(execFile);
const log = logger.child({ module: 'runner-mounts' });

export const RUNNER_MOUNTS_LABEL = 'haive.runner.mounts';
/** Bump when the mounts below change: a running runner with another value is replaced. */
export const RUNNER_MOUNTS_VERSION = '2';
export const IDE_MOUNTS_LABEL = 'haive.ide.mounts';
export const SHELL_MOUNTS_LABEL = 'haive.shell.mounts';

const MASK_ROOT = 'runner-masks';
const maskDir = (container: string): string => `${MASK_ROOT}/${container}`;
/** A boot writes its mask files right before `docker run`, so a younger directory may be its. */
const MASK_SWEEP_MIN_AGE_MS = 60 * 60_000;

const maskTurns = new Map<string, Promise<unknown>>();

/** One holder per runner at a time, so the sweep's age check and removal never straddle a boot's
 *  writes. Boots and the sweep both run in the worker process. */
function inMaskTurn<T>(container: string, run: () => Promise<T>): Promise<T> {
  const turn = (maskTurns.get(container) ?? Promise.resolve()).then(run);
  const done: Promise<void> = turn
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (maskTurns.get(container) === done) maskTurns.delete(container);
    });
  maskTurns.set(container, done);
  return turn;
}

/** The git data boundary of a container that mounts `repoMount`; `.haive/worktrees` is part of it
 *  only at a repository root. */
export async function containerRepoBoundary(
  repoMount: DockerVolumeMount,
  { hasRepo }: { hasRepo: boolean },
): Promise<GitDataBoundary> {
  const gitData = await repoGitDataBoundary(repoMount, { hasWorktree: false, hasRepo });
  // A worktree subpath holds no `.haive/worktrees` of its own.
  const isRoot =
    hasRepo &&
    repoMount.subpath !== undefined &&
    splitRepoSubpath(WORKER_REPO_STORAGE_ROOT, repoMount.subpath).rel === '';
  const worktrees = isRoot
    ? await worktreesBoundary(repoMount, { hasWorktree: false, hasRepo })
    : [];
  return { mounts: [...gitData.mounts, ...worktrees], masks: gitData.masks };
}

/** Write the empty files `container` mounts over `masks`, and return those mounts. */
export async function mountMaskFiles(
  container: string,
  masks: GitDataBoundary['masks'],
): Promise<DockerVolumeMount[]> {
  const mounts: DockerVolumeMount[] = [];
  if (masks.length === 0) return mounts;
  await inMaskTurn(container, async () => {
    const root = wrapperWorkerRoot();
    const dir = maskDir(container);
    await ensureDirNoFollow(root, dir);
    for (const [i, mask] of masks.entries()) {
      const file = posix.join(dir, String(i));
      await writeFileNoFollow(root, file, mask.content, { fileMode: 0o444 });
      mounts.push({
        source: wrapperVolumeName(),
        subpath: file,
        target: mask.containerPath,
        readOnly: true,
      });
    }
  }).catch((cause: unknown) => {
    // Only Haive writes the wrappers volume. Repository boundary checks run before this turn.
    throw runnerStartFailure(safeErrorMessage(cause), cause);
  });
  return mounts;
}

/** Every repository mount of the runner `container`. Call it after any previous runner of that name
 *  is removed: it writes the empty files the new one mounts. */
export async function buildRunnerRepoMounts(
  container: string,
  repoSubpath: string,
): Promise<DockerVolumeMount[]> {
  const repoMount: DockerVolumeMount = {
    source: volumeName(SHARED_VOLUME.repos),
    target: `/repos/${repoSubpath}`,
    subpath: repoSubpath,
  };
  const boundary = await containerRepoBoundary(repoMount, { hasRepo: true });
  return [repoMount, ...boundary.mounts, ...(await mountMaskFiles(container, boundary.masks))];
}

/** What a container's mounts label holds; `extra` covers what the mounts themselves do not say. */
export function mountsIdentity(boundary: GitDataBoundary, extra = ''): string {
  const value = JSON.stringify([
    boundary.mounts.map((m) => [m.target, m.subpath, m.readOnly ?? false]),
    boundary.masks.map((m) => m.containerPath),
    extra,
  ]);
  return `1:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

/** A label of `container` (`''` when it carries none), or null when docker cannot be asked, which
 *  says nothing about the container. */
export async function readMountsLabel(container: string, label: string): Promise<string | null> {
  const res = await exec(
    'docker',
    ['inspect', '-f', `{{index .Config.Labels "${label}"}}`, container],
    { timeout: 15_000 },
  ).catch(() => null);
  return res === null ? null : res.stdout.trim();
}

/** The mounts version a runtime runner was created with, as `readMountsLabel` reads it. */
export async function readRunnerMountsVersion(container: string): Promise<string | null> {
  return readMountsLabel(container, RUNNER_MOUNTS_LABEL);
}

/** Drop a removed runner's mask files. Best effort: a leftover is an empty file. */
export async function removeRunnerMaskFiles(container: string): Promise<void> {
  try {
    await removeNoFollow(wrapperWorkerRoot(), maskDir(container), { recursive: true });
  } catch (err) {
    log.warn({ err, container }, 'runner mask files could not be removed');
  }
}

/** Drop the mask files of runners docker no longer has: the reaper removes a container without
 *  them, and a task that never ends is never torn down. Rejects, removing nothing, when docker
 *  cannot list its containers. */
export async function sweepRunnerMaskFiles(): Promise<void> {
  const root = wrapperWorkerRoot();
  const entries = (await readdirNoFollow(root, MASK_ROOT)) ?? [];
  if (entries.length === 0) return;
  const { stdout } = await exec('docker', ['ps', '-a', '--format', '{{.Names}}'], {
    timeout: 15_000,
  });
  const present = new Set(stdout.split(/[\s,]+/));
  for (const { name } of entries) {
    if (present.has(name)) continue;
    await inMaskTurn(name, async () => {
      const entry = await lstatNoFollow(root, maskDir(name));
      if (entry && Date.now() - entry.stats.mtimeMs >= MASK_SWEEP_MIN_AGE_MS) {
        await removeRunnerMaskFiles(name);
      }
    });
  }
}
