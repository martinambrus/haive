import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  openDirNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { taskScratchSubpath, withTaskScratchWorkspace } from './scratch-workspace.js';
import { gitRun, type GitRunIo, type GitRunResult } from './git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from './stored-objects.js';

export interface ScanGitWorkspaceOptions {
  userId: string;
  taskId: string;
  /** The managed checkout, or the person's clone for a read-only folder import. */
  repositoryRoot: string;
}
export interface ScanGitWorkspace {
  /** Worker-internal argv only. The handle expires when its enclosing callback returns. */
  run(
    args: readonly string[],
    options?: Pick<GitRunIo, 'signal' | 'timeout' | 'maxBuffer' | 'input' | 'encoding'>,
  ): Promise<GitRunResult>;
}

const CONFIG = '[core]\n\trepositoryformatversion = 0\n\tbare = true\n';

/** A scan borrows objects, never source config, refs, shallow boundaries or worktree bytes.
 * Hold the existing scratch section through every child exit so cleanup cannot remove its cwd.
 * Source objects are read by name under the hardened host Git threat model.
 * Sandbox-owned repo-less task scratch is refused: both task directory and store must
 * belong to the worker uid and forbid group/other writes before every run.
 * The callback holds the non-reentrant per-task section: it must not call ensure, cleanup,
 * or the snapshot issuer for this same task (including another scan callback). */
export async function withScanGitWorkspace<T>(
  options: ScanGitWorkspaceOptions,
  use: (workspace: ScanGitWorkspace) => Promise<T>,
): Promise<T> {
  const { userId, taskId, repositoryRoot } = options;
  return withTaskScratchWorkspace(userId, taskId, async () => {
    const sourceObjects = path.resolve(repositoryRoot, '.git/objects');
    let scratch: FileHandle | undefined;
    let store: FileHandle | undefined;
    const pending = new Set<Promise<unknown>>();
    let active = true;
    const checkSource = async () => {
      for (const rel of ['.git', '.git/objects', '.git/objects/pack', '.git/objects/info']) {
        const entry = await lstatNoFollow(repositoryRoot, rel, { strict: true });
        if (
          (!entry && (rel === '.git' || rel === '.git/objects')) ||
          (entry && entry.kind !== 'directory')
        )
          throw new Error(`Scan git refused source ${rel}`);
      }
      for (const name of ['alternates', 'http-alternates']) {
        if (await lstatNoFollow(repositoryRoot, `.git/objects/info/${name}`, { strict: true }))
          throw new Error(`Scan git refused source objects/info/${name}`);
      }
    };
    try {
      await checkSource();
      const storage = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
      const rel = taskScratchSubpath(userId, taskId);
      // An explicit mode, so the private check below never depends on the process umask.
      await ensureDirNoFollow(storage, rel, { mode: 0o755 });
      scratch = await openDirNoFollow(storage, rel);
      const anchor = `/proc/self/fd/${scratch.fd}`;
      const uid = process.getuid!();
      const gid = process.getgid!();
      const owner = { uid, gid };
      // Refuse sandbox-owned scratch before writing any Git metadata.
      const checkStore = async (includeStore = true) => {
        for (const name of includeStore ? [rel, `${rel}/scan.git`] : [rel]) {
          const entry = await lstatNoFollow(storage, name, { strict: true });
          if (
            entry?.kind !== 'directory' ||
            entry.stats.uid !== uid ||
            (entry.stats.mode & 0o022) !== 0
          )
            throw new Error('Scan git refused non-private scratch directory or scan.git');
        }
      };
      await checkStore(false);
      await ensureDirNoFollow(anchor, 'scan.git', { mode: 0o700, owner });
      store = await openDirNoFollow(anchor, 'scan.git');
      const info = await store.stat();
      if (info.uid !== uid || info.gid !== gid || (info.mode & 0o7777) !== 0o700)
        throw new Error('Scan git refused non-private scan.git');
      const gitAnchor = `/proc/self/fd/${store.fd}`;
      for (const dir of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags'])
        await ensureDirNoFollow(gitAnchor, dir, { mode: 0o700, owner });
      await writeFileNoFollow(gitAnchor, 'config', CONFIG, { fileMode: 0o600, owner });
      if (!(await lstatNoFollow(gitAnchor, 'HEAD', { strict: true })))
        await writeFileNoFollow(gitAnchor, 'HEAD', 'ref: refs/heads/scan\n', {
          mode: 'create-exclusive',
          fileMode: 0o600,
          owner,
        });
      await writeFileNoFollow(gitAnchor, 'objects/info/alternates', `${sourceObjects}\n`, {
        fileMode: 0o600,
        owner,
      });
      // Remove ambient Git routing and command config as well as disabling system/global config.
      const env = Object.fromEntries([
        ...Object.keys(process.env)
          .filter((key) => key.startsWith('GIT_'))
          .map((key) => [key, undefined]),
        ...Object.entries({
          ...STORED_OBJECTS_GIT_ENV,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_NO_LAZY_FETCH: '1',
        }),
      ]);
      return await use({
        run(args, io = {}) {
          if (!active) return Promise.reject(new Error('Scan git workspace is closed'));
          const run = (async () => {
            await checkSource();
            await checkStore();
            return gitRun(
              gitAnchor,
              [
                '--git-dir=.',
                '--bare',
                '-c',
                'safe.directory=*',
                '-c',
                'core.commitGraph=false',
                '-c',
                'core.multiPackIndex=false',
                ...args,
              ],
              env,
              {
                ...io,
                maxBuffer: io.maxBuffer ?? 1024 * 1024,
                signal: io.signal ?? AbortSignal.timeout(300_000),
              },
            );
          })();
          pending.add(run);
          void run.then(
            () => pending.delete(run),
            () => pending.delete(run),
          );
          return run;
        },
      });
    } finally {
      active = false;
      // Also fence a caller that started a command without awaiting it.
      await Promise.allSettled(pending);
      await Promise.all([store?.close(), scratch?.close()]);
    }
  });
}
