import { posix } from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import type { DockerVolumeMount } from '../../sandbox/docker-runner.js';
import { splitRepoSubpath, workspaceAnchor } from '../../repo/worktree-paths.js';
import {
  resolveInvocationWorkerRoot,
  WORKER_REPO_STORAGE_ROOT,
} from '../../repo/worktree-git-boundary.js';

export type ProjectSettingsPolicy = 'benchmark-managed';

export type ProjectSettingsRefusal =
  'link' | 'outside mount' | 'lookup failure' | 'non-regular settings entry';

/** Resolve the same worker-visible invocation tree as the repository mount. Strict no-follow
 * probes never turn an invisible root, a link or an unexpected failure into absence. */
export async function probeProjectSettings(
  database: () => Database,
  taskId: string | null,
  repoMount: DockerVolumeMount,
  cwd: string,
  paths: readonly string[],
  refuse: (kind?: ProjectSettingsRefusal, cause?: unknown) => Error,
  policy?: ProjectSettingsPolicy,
) {
  let task: { userId: string; repositoryId: string | null } | null | undefined = null;
  let rtkEnabled = false;
  let storagePath: string | null = null;
  if (policy === 'benchmark-managed') {
    if (taskId !== null || repoMount.subpath || !posix.isAbsolute(repoMount.source)) throw refuse();
  } else {
    if (!taskId) throw refuse();
    const db = database();
    task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { userId: true, repositoryId: true },
    });
    if (!task) throw refuse();
    if (task.repositoryId) {
      const repo = await db.query.repositories.findFirst({
        where: eq(schema.repositories.id, task.repositoryId),
        columns: { rtkEnabled: true, storagePath: true, localPath: true },
      });
      if (!repo || typeof repo.rtkEnabled !== 'boolean') throw refuse();
      rtkEnabled = repo.rtkEnabled;
      storagePath = repo.storagePath ?? repo.localPath;
    }
  }
  const target = posix.normalize(repoMount.target);
  const cwdRel = posix.relative(target, cwd);
  if (!posix.isAbsolute(cwd) || cwdRel === '..' || cwdRel.startsWith('../'))
    throw refuse('outside mount');
  const workerRoot = task?.repositoryId
    ? resolveInvocationWorkerRoot({
        repoMountSubpath: repoMount.subpath,
        storagePath,
        userId: task.userId,
        repositoryId: task.repositoryId,
      })
    : repoMount.source;
  const root = repoMount.subpath
    ? splitRepoSubpath(WORKER_REPO_STORAGE_ROOT, repoMount.subpath)
    : (() => {
        const { anchor, prefix } = workspaceAnchor(workerRoot);
        // Consent capture and event locators require canonical relative paths.
        return { anchor, rel: prefix.replace(/\/$/, '') };
      })();
  // A missing root is not evidence that the mounted repository has no settings.
  const rootEntry = await lstatNoFollow(root.anchor, root.rel, { strict: true });
  if (rootEntry?.kind !== 'directory')
    throw refuse(
      'lookup failure',
      Object.assign(new Error('Repository root unavailable'), {
        code: rootEntry ? 'ENOTDIR' : 'ENOENT',
      }),
    );
  const entries = [];
  for (const path of paths) {
    const entry = await lstatNoFollow(root.anchor, posix.join(root.rel, cwdRel, path), {
      strict: true,
    });
    if (entry && entry.kind !== 'file')
      throw refuse(entry.kind === 'symlink' ? 'link' : 'non-regular settings entry');
    if (entry) entries.push({ containerPath: posix.join(cwd, path), content: '' });
  }
  return { rtkEnabled, files: entries, root, cwdRel: cwdRel || '.', task };
}
