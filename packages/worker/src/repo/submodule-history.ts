import { relative } from 'node:path';
import { lstatNoFollow, relUnder } from '@haive/shared/fs-safe';
import { gitExec, gitRun } from './git-exec.js';
import { hasWorktreeRegistration, protectPrunableWorktrees } from './git-workspace.js';
import { indexedHistory, unretainedAdminHistory } from './submodule-admin.js';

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
  const examined = new Set<string>();
  const risk = await indexedHistory(anchor, dir, opts, examined, env);
  if (risk) return risk;

  // Deinit and index removal leave the repository behind. A staged no-change
  // checkout also has a usable gitfile, even though its registered path moved.
  const admin = await gitRun(dir, ['rev-parse', '--absolute-git-dir'], env);
  if (admin.code !== 0 || !admin.stdout.trim()) return 'the submodule history is unreadable';
  return unretainedAdminHistory(
    anchor,
    relUnder(anchor, admin.stdout.trimEnd()),
    opts.tagsRetain,
    examined,
  );
}

/** Task-end removal counts tags as retention and checks the registered index
 *  when the gitfile is missing. A failed read never throws. */
export async function submoduleHistoryAtRisk(
  anchor: string,
  worktreePath: string,
): Promise<string | null> {
  try {
    const rel = relative(anchor, worktreePath);
    if (!(await lstatNoFollow(anchor, '.git', { strict: true }))) return null;
    const gitfile = await lstatNoFollow(anchor, `${rel}/.git`, { strict: true });
    if (!gitfile) {
      const risk = await protectPrunableWorktrees(anchor, worktreePath);
      if (risk || !(await lstatNoFollow(anchor, rel, { strict: true }))) return risk;
      // After a prune, the parent index can still identify submodules stored in the tree.
      // Only the index walk: admin discovery would climb to the root checkout's own modules.
      if (await hasWorktreeRegistration(anchor, worktreePath)) return null;
      return await indexedHistory(anchor, worktreePath, { tagsRetain: true }, new Set());
    }
    // A gitfile an agent repointed would read as unreadable; removal repairs it the same way.
    if (gitfile.kind === 'file')
      await gitExec(['-C', anchor, 'worktree', 'repair', worktreePath]).catch(() => undefined);
    return await unretainedSubmoduleHistory(anchor, worktreePath, { tagsRetain: true });
  } catch {
    return 'the submodule history is unreadable';
  }
}
