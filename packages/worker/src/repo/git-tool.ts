import { STORED_OBJECTS_GIT_ENV } from './stored-objects.js';
import type { FileHandle } from 'node:fs/promises';
import { hardenGitArgs } from '@haive/shared/git-args';
import { runTool, childFd, type RunToolOptions } from './tool-spawn.js';

type HeldGitOptions = Omit<RunToolOptions, 'fds'> & { extraFds?: readonly FileHandle[] };

/** Read held Git metadata without a working tree or access through its private parent path.
 * --git-dir must precede --bare: otherwise --bare sets GIT_DIR to the canonical cwd.
 * Explicit bare mode avoids implicit worktree setup (and its canonical-path reopens in Git
 * 2.56), without changing the repository's stored core.bare or the extraction uid. */
export function runGitTool(
  gitDir: FileHandle,
  args: readonly string[],
  options: HeldGitOptions,
): ReturnType<typeof runTool> {
  return runHeldGitTool(gitDir, args, options, false);
}

function runHeldGitTool(
  gitDir: FileHandle,
  args: readonly string[],
  options: HeldGitOptions,
  allowFileTransport: boolean,
): ReturnType<typeof runTool> {
  const { extraFds = [], ...io } = options;
  return runTool(
    'sh',
    [
      '-c',
      `cd /proc/self/fd/3 && GIT_NO_REPLACE_OBJECTS=${STORED_OBJECTS_GIT_ENV.GIT_NO_REPLACE_OBJECTS} GIT_GRAFT_FILE=${STORED_OBJECTS_GIT_ENV.GIT_GRAFT_FILE} GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null exec git "$@"`,
      'held-git',
      ...hardenGitArgs(['--git-dir=.', '--bare', '-c', 'safe.directory=*', ...args], {
        allowFileTransport,
      }),
    ],
    { ...io, fds: [gitDir, ...extraFds] },
  );
}

function assertBundleRef(ref: string): asserts ref is 'refs/tags/initial' | 'refs/tags/review' {
  if (ref !== 'refs/tags/initial' && ref !== 'refs/tags/review')
    throw new Error('Unsupported offline bundle ref');
}

/** The only held-Git file transport: a fixed descriptor, two fixed refs, no remote or URL.
 * A directory handle would turn it into a local-repository fetch, so only a regular file passes.
 * origin-exec-guard pins this helper's validation, exact argv and descriptor binding. */
export async function fetchGitBundle(
  gitDir: FileHandle,
  bundle: FileHandle,
  ref: 'refs/tags/initial' | 'refs/tags/review',
  options: Omit<RunToolOptions, 'fds'>,
): ReturnType<typeof runTool> {
  assertBundleRef(ref);
  if (!(await bundle.stat()).isFile()) throw new Error('Bundle descriptor is not a regular file');
  return runHeldGitTool(
    gitDir,
    [
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.file.allow=always',
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--',
      childFd(4),
      ref + ':' + ref,
    ],
    { ...options, extraFds: [bundle] },
    true,
  );
}
