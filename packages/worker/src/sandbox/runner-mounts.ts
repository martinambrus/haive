import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { SHARED_VOLUME, logger, volumeName } from '@haive/shared';
import { ensureDirNoFollow, removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { repoGitDataBoundary } from '../queues/cli-exec/gitfile-mask.js';
import { worktreesBoundary } from '../queues/cli-exec/worktrees-boundary.js';
import { WORKER_REPO_STORAGE_ROOT } from '../repo/worktree-git-boundary.js';
import { splitRepoSubpath } from '../repo/worktree-paths.js';
import type { DockerVolumeMount } from './docker-runner.js';
import { wrapperVolumeName, wrapperWorkerRoot } from './wrapper-paths.js';

// The repository mounts of a runtime runner (app and DDEV): the same git data boundary an agent
// sandbox gets, plus the label that says which set of mounts a container was created with.

const exec = promisify(execFile);
const log = logger.child({ module: 'runner-mounts' });

export const RUNNER_MOUNTS_LABEL = 'haive.runner.mounts';
/** Bump when the mounts below change: a running runner with another value is replaced. */
export const RUNNER_MOUNTS_VERSION = '2';

const maskDir = (container: string): string => `runner-masks/${container}`;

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
  const gitData = await repoGitDataBoundary(repoMount, { hasWorktree: false, hasRepo: true });
  // A worktree subpath holds no `.haive/worktrees` of its own.
  const isRoot = splitRepoSubpath(WORKER_REPO_STORAGE_ROOT, repoSubpath).rel === '';
  const worktrees = isRoot
    ? await worktreesBoundary(repoMount, { hasWorktree: false, hasRepo: true })
    : [];

  const masks: DockerVolumeMount[] = [];
  if (gitData.masks.length > 0) {
    const root = wrapperWorkerRoot();
    const dir = maskDir(container);
    await ensureDirNoFollow(root, dir);
    for (const [i, mask] of gitData.masks.entries()) {
      const file = posix.join(dir, String(i));
      await writeFileNoFollow(root, file, mask.content, { fileMode: 0o444 });
      masks.push({
        source: wrapperVolumeName(),
        subpath: file,
        target: mask.containerPath,
        readOnly: true,
      });
    }
  }
  return [repoMount, ...gitData.mounts, ...worktrees, ...masks];
}

/** The mounts version a container was created with (`''` when it carries none), or null when docker
 *  cannot be asked, which says nothing about the container. */
export async function readRunnerMountsVersion(container: string): Promise<string | null> {
  const res = await exec(
    'docker',
    ['inspect', '-f', `{{index .Config.Labels "${RUNNER_MOUNTS_LABEL}"}}`, container],
    { timeout: 15_000 },
  ).catch(() => null);
  return res === null ? null : res.stdout.trim();
}

/** Drop a removed runner's mask files. Best effort: a leftover is an empty file. */
export async function removeRunnerMaskFiles(container: string): Promise<void> {
  try {
    await removeNoFollow(wrapperWorkerRoot(), maskDir(container), { recursive: true });
  } catch (err) {
    log.warn({ err, container }, 'runner mask files could not be removed');
  }
}
