import type { FileHandle } from 'node:fs/promises';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  openDirNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { taskScratchSubpath, withTaskScratchWorkspace } from './scratch-workspace.js';
import { runGitTool } from './git-tool.js';
import { EXTRACT_UID, type RunToolOptions } from './tool-spawn.js';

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
    options?: Omit<RunToolOptions, 'fds'>,
  ): ReturnType<typeof runGitTool>;
}

const CONFIG = '[core]\n\trepositoryformatversion = 0\n\tbare = true\n';

/** A scan borrows objects, never source config, refs, shallow boundaries or worktree bytes.
 * Hold the existing scratch section through every child exit so cleanup cannot remove its cwd.
 * No source path is resolved by a child: its alternate names inherited descriptor 4. */
export async function withScanGitWorkspace<T>(
  options: ScanGitWorkspaceOptions,
  use: (workspace: ScanGitWorkspace) => Promise<T>,
): Promise<T> {
  const { userId, taskId, repositoryRoot } = options;
  return withTaskScratchWorkspace(userId, taskId, async () => {
    const source = await openDirNoFollow(repositoryRoot, '.git/objects').catch((cause) => {
      throw new Error('Scan git refused source .git/objects', { cause });
    });
    let scratch: FileHandle | undefined;
    let store: FileHandle | undefined;
    const pending = new Set<Promise<unknown>>();
    let active = true;
    const checkSource = async () => {
      for (const name of ['alternates', 'http-alternates']) {
        if (await lstatNoFollow(`/proc/self/fd/${source.fd}`, `info/${name}`, { strict: true }))
          throw new Error(`Scan git refused source objects/info/${name}`);
      }
    };
    try {
      await checkSource();
      const storage = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
      const rel = taskScratchSubpath(userId, taskId);
      await ensureDirNoFollow(storage, rel);
      scratch = await openDirNoFollow(storage, rel);
      const anchor = `/proc/self/fd/${scratch.fd}`;
      const uid = process.getuid?.() === 0 ? EXTRACT_UID : process.getuid!();
      const gid = process.getuid?.() === 0 ? EXTRACT_UID : process.getgid!();
      const owner = { uid, gid };
      // A sandbox owns the task directory. It must not be able to supply a Git config or
      // modify one while Git runs. Refuse an existing store with foreign ownership/mode.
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
      await writeFileNoFollow(gitAnchor, 'objects/info/alternates', '/proc/self/fd/4\n', {
        fileMode: 0o600,
        owner,
      });
      const held = store;
      return await use({
        run(args, io = {}) {
          if (!active) return Promise.reject(new Error('Scan git workspace is closed'));
          const run = (async () => {
            await checkSource();
            return runGitTool(held, args, {
              ...io,
              waitForClose: true,
              maxStdout: io.maxStdout ?? 1024 * 1024,
              signal: io.signal ?? AbortSignal.timeout(300_000),
              extraFds: [source],
            });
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
      await Promise.all([store?.close(), scratch?.close(), source.close()]);
    }
  });
}
