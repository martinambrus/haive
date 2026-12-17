import type { FileHandle } from 'node:fs/promises';
import { hardenGitArgs } from '@haive/shared/git-args';
import { runTool, type RunToolOptions } from './tool-spawn.js';

/** Read held Git metadata without a working tree or access through its private parent path.
 * --git-dir must precede --bare: otherwise --bare sets GIT_DIR to the canonical cwd.
 * Explicit bare mode avoids implicit worktree setup (and its canonical-path reopens in Git
 * 2.56), without changing the repository's stored core.bare or the extraction uid. */
export function runGitTool(
  gitDir: FileHandle,
  args: readonly string[],
  options: Omit<RunToolOptions, 'fds'> & {
    /** Additional held inputs, numbered from slot 4; never filesystem paths. */
    extraFds?: readonly FileHandle[];
    /** Offline bundle restoration only. All other callers refuse file transport. */
    allowFileTransport?: boolean;
  },
): ReturnType<typeof runTool> {
  const { extraFds = [], allowFileTransport = false, ...io } = options;
  return runTool(
    'sh',
    [
      '-c',
      'cd /proc/self/fd/3 && GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null exec git "$@"',
      'held-git',
      ...hardenGitArgs(['--git-dir=.', '--bare', '-c', 'safe.directory=*', ...args], {
        allowFileTransport,
      }),
    ],
    { ...io, fds: [gitDir, ...extraFds] },
  );
}
