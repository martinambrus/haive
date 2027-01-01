import { resolve } from 'node:path';
import {
  lstatNoFollow,
  openDirNoFollow,
  readdirNoFollow,
  readFileNoFollow,
} from '@haive/shared/fs-safe';
import { gitRun } from './git-exec.js';
import { NESTED_ENV } from './nested-repository.js';

const unreadable = 'the submodule history is unreadable';

/** Apply the same retention evidence to checked-out and administrative repositories. */
export async function unretainedRepositoryHistory(
  dir: string,
  prefix: string[],
  tagsRetain: boolean,
): Promise<string | null> {
  const remotes = await gitRun(dir, [...prefix, 'remote'], NESTED_ENV);
  if (remotes.code !== 0) return 'the submodule remotes are unreadable';
  if (!remotes.stdout.trim()) return 'the submodule has no remote to retain its commits';
  const unretained = await gitRun(
    dir,
    [
      ...prefix,
      'rev-list',
      '--max-count=1',
      '--all',
      'HEAD',
      '--not',
      '--remotes',
      ...(tagsRetain ? ['--tags'] : []),
      // Inside the admin directory HEAD also names a file.
      ...(prefix.includes('--git-dir=.') ? ['--'] : []),
    ],
    NESTED_ENV,
  );
  if (unretained.code !== 0) return unreadable;
  return unretained.stdout.trim()
    ? 'the submodule holds commits not reachable from its remote-tracking refs'
    : null;
}

const listing = { strict: true, strictNames: true, maxEntries: 16_384 } as const;

/** A name can span directories. Once inside a repository only its own modules/
 * can hold nested submodules. Never descend into its object database. */
export async function unretainedAdminHistory(
  root: string,
  admin: string,
  tagsRetain: boolean,
  examined?: ReadonlySet<string>,
): Promise<string | null> {
  const modules = `${admin}/modules`;
  const entry = await lstatNoFollow(root, modules, { strict: true });
  if (!entry) return null;
  if (entry.kind !== 'directory') return unreadable;
  const pending = [modules];
  while (pending.length) {
    const rel = pending.pop()!;
    const entries = await readdirNoFollow(root, rel, listing);
    if (!entries) return unreadable;
    if (!entries.some((entry) => entry.name === 'HEAD' && entry.isFile())) {
      for (const entry of entries) {
        if (!entry.isDirectory()) return unreadable;
        pending.push(`${rel}/${entry.name}`);
      }
      continue;
    }
    if (entries.some((child) => child.name === 'modules')) pending.push(`${rel}/modules`);
    if (examined?.has(resolve(root, rel))) continue;
    // core.worktree may point at a directory the interrupted removal already deleted.
    const held = await openDirNoFollow(root, rel);
    try {
      const risk = await unretainedRepositoryHistory(
        `/proc/self/fd/${held.fd}`,
        ['--no-optional-locks', '--git-dir=.', '--work-tree=.'],
        tagsRetain,
      );
      if (risk) return risk;
    } finally {
      await held.close();
    }
  }
  return null;
}

/** Porcelain identifies the checkout, but Git can suffix its admin name on collision.
 * Match the backlink, including when relative worktree paths are enabled. */
export async function registrationHistoryAtRisk(
  root: string,
  checkout: string,
): Promise<string | null> {
  try {
    const admins = await readdirNoFollow(root, '.git/worktrees', listing);
    for (const entry of admins ?? []) {
      if (!entry.isDirectory()) continue;
      const admin = `.git/worktrees/${entry.name}`;
      // Another checkout's broken backlink cannot identify this registration.
      const backlink = await readFileNoFollow(root, `${admin}/gitdir`, { maxBytes: 65536 });
      if (!backlink || backlink.truncated) continue;
      if (resolve(root, admin, backlink.data.toString('utf8').trimEnd()) === `${checkout}/.git`)
        return await unretainedAdminHistory(root, admin, true);
    }
  } catch {
    return unreadable;
  }
  return unreadable;
}
