import { relative, resolve } from 'node:path';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { gitExec, gitRun } from './git-exec.js';
import { NESTED_ENV } from './nested-repository.js';

/** Removing a worktree also drops its submodule admin dirs, including every ref, stash
 *  and object. Answers why some submodule commit is not proven to survive outside those
 *  dirs, or null when all are. Remote-tracking refs are the local evidence, plus tags with
 *  `tagsRetain`; no network or persistent config writes.
 *  A base gitlink is no evidence: it records a commit id, not the objects, and the only
 *  copy of that commit can be the object store the removal deletes. */
export async function unretainedSubmoduleHistory(
  anchor: string,
  dir: string,
  opts: { tagsRetain: boolean },
  env?: Record<string, string>,
): Promise<string | null> {
  const prefix = ['--no-optional-locks', `--work-tree=${dir}`];
  const index = await gitRun(dir, [...prefix, 'ls-files', '--stage', '-z'], env);
  if (index.code !== 0) return 'the submodule index is unreadable';
  // A conflicted gitlink is listed once per stage (1-3), never at stage 0.
  const links = new Set<string>();
  for (const entry of index.stdout.trim().split('\0')) {
    const link = /^160000 [a-f0-9]{40,64} [0-3]\t([\s\S]+)$/.exec(entry);
    if (link) links.add(link[1]!);
  }
  for (const path of links) {
    const child = resolve(dir, path);
    const gitfile = await lstatNoFollow(anchor, relative(anchor, `${child}/.git`), {
      strict: true,
    });
    if (!gitfile) continue;
    if (gitfile.kind !== 'file' && gitfile.kind !== 'directory')
      return 'the submodule gitfile is unreadable';
    const childPrefix = ['--no-optional-locks', `--work-tree=${child}`];
    const remotes = await gitRun(child, [...childPrefix, 'remote'], NESTED_ENV);
    if (remotes.code !== 0) return 'the submodule remotes are unreadable';
    if (!remotes.stdout.trim()) return 'the submodule has no remote to retain its commits';
    const unretained = await gitRun(
      child,
      [
        ...childPrefix,
        'rev-list',
        '--max-count=1',
        '--all',
        'HEAD',
        '--not',
        '--remotes',
        ...(opts.tagsRetain ? ['--tags'] : []),
      ],
      NESTED_ENV,
    );
    if (unretained.code !== 0) return 'the submodule history is unreadable';
    if (unretained.stdout.trim())
      return 'the submodule holds commits not reachable from its remote-tracking refs';
    const nested = await unretainedSubmoduleHistory(anchor, child, opts, NESTED_ENV);
    if (nested) return nested;
  }
  return null;
}

/** {@link unretainedSubmoduleHistory} as a task-end removal asks it: tags retain, a worktree
 *  already gone or without its repository holds nothing, and a failed read never throws. */
export async function submoduleHistoryAtRisk(
  anchor: string,
  worktreePath: string,
): Promise<string | null> {
  try {
    const rel = relative(anchor, worktreePath);
    if (!(await lstatNoFollow(anchor, rel, { strict: true }))) return null;
    if (!(await lstatNoFollow(anchor, '.git', { strict: true }))) return null;
    // Without its own gitfile Git could silently read the parent checkout's index.
    const gitfile = await lstatNoFollow(anchor, `${rel}/.git`, { strict: true });
    if (gitfile?.kind !== 'file' && gitfile?.kind !== 'directory')
      return 'the worktree gitfile is unreadable';
    // A gitfile an agent repointed would read as unreadable; removal repairs it the same way.
    if (gitfile.kind === 'file')
      await gitExec(['-C', anchor, 'worktree', 'repair', worktreePath]).catch(() => undefined);
    return await unretainedSubmoduleHistory(anchor, worktreePath, { tagsRetain: true });
  } catch {
    return 'the submodule history is unreadable';
  }
}
