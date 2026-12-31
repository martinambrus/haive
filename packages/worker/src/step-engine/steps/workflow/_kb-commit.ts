import { KB_DIR, LEARNINGS_DIR } from '@haive/shared/knowledge-paths';
import type { Database } from '@haive/database';
import { createHash } from 'node:crypto';
import {
  decodeUtf8Strict,
  lstatNoFollow,
  openFileNoFollow,
  readLinkNoFollow,
} from '@haive/shared/fs-safe';
import { gitWorkspaceStatus } from '../../../repo/git-workspace.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import { gitGaveNoAnswer, gitRun } from '../../../repo/git-exec.js';
import { gitCommitStaged, gitStageScopedPaths } from '../../../repo/git-commit.js';

export const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive',
  GIT_AUTHOR_EMAIL: 'worker@haive.local',
  GIT_COMMITTER_NAME: 'Haive',
  GIT_COMMITTER_EMAIL: 'worker@haive.local',
};

// Knowledge-base + learnings trees. Both carry durable knowledge that must travel ON the
// feature branch: committed here → pushed (11a) → merged (12) → and so reaching a fresh
// clone (the file fallback when another instance has no shared RAG/DB). Repo-relative.
export const KB_PATHSPECS = [KB_DIR, LEARNINGS_DIR] as const;

export interface KbCommitResult {
  committed: boolean;
  commitSha: string | null;
  message: string;
}

export { gitRun } from '../../../repo/git-exec.js';

// Resetting the trees to HEAD on a failed commit would also unstage personal
// edits. Preserve their modes and blob ids, including partially staged files.
async function knowledgeIndex(workspace: string, roots: string[]) {
  const result = await gitRun(workspace, ['ls-files', '--stage', '-z', '--', ...roots], undefined, {
    encoding: 'latin1',
  });
  if (result.code !== 0)
    throw new Error('git tracked paths read failed: cannot save the knowledge index');
  const index = new Map<string, string>();
  for (const record of result.stdout.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0 || !record.slice(0, tab).endsWith(' 0'))
      throw new Error('Resolve unmerged knowledge-base files before committing.');
    index.set(record.slice(tab + 1), record);
  }
  return index;
}

async function restoreKnowledgeIndex(
  workspace: string,
  roots: string[],
  before: Map<string, string>,
  staged: Map<string, string>,
) {
  const current = await knowledgeIndex(workspace, roots);
  const records: string[] = [];
  for (const path of new Set([...before.keys(), ...staged.keys()])) {
    const old = before.get(path);
    const added = staged.get(path);
    // Do not roll back a later index write from the terminal.
    if (old === added || current.get(path) !== added) continue;
    records.push(old ?? `0 ${'0'.repeat(added!.split(' ')[1]!.length)}\t${path}`);
  }
  if (!records.length) return;
  const result = await gitRun(workspace, ['update-index', '-z', '--index-info'], undefined, {
    input: Buffer.from(records.join('\0') + '\0', 'latin1'),
  });
  if (result.code !== 0)
    throw new Error(
      'Knowledge commit failed and its staging could not be undone. Check the index before retrying.',
    );
}

/**
 * Stage and commit the knowledge trees in `workspace`.
 *
 * Extracted from 11b-kb-commit so the external catch-up (01e) can land its edits the same
 * way. Commit here so that step 11 takes its baseline from the approved version, and
 * can restore a clean path from that commit even if its own agent edits the same file.
 *
 * Narrowing `revertKbSync` to the learning agent's self-reported file list was the other
 * option and was rejected: that list is the agent's claim, so a revert scoped by it fails
 * open on exactly the file the agent forgot to mention.
 *
 * `git add` fatals on a pathspec that matches nothing (unlike `git status`), so only the
 * trees on disk or still in the index are staged. Already-staged whole-tree deletions
 * stay in the commit scope without being added again; never-tracked missing roots are omitted.
 * An already-clean tree is reported, never thrown: a retry that re-commits nothing is a
 * no-op, not a failure.
 */
export async function commitKnowledgeTrees(opts: {
  workspace: string;
  message: string;
  db: Database;
  userId: string;
  taskId: string;
}): Promise<KbCommitResult> {
  const { workspace, message } = opts;
  const present: string[] = [];
  const absent: string[] = [];
  const wa = workspaceAnchor(workspace);
  for (const spec of KB_PATHSPECS) {
    // Only genuine absence may fall back to Git; a refused probe must stop before staging.
    const entry = await lstatNoFollow(wa.anchor, `${wa.prefix}${spec}`, { strict: true });
    if (!entry) absent.push(spec);
    else if (entry.kind !== 'symlink') present.push(spec);
  }
  const roots = [...present, ...absent];
  const empty = { committed: false, commitSha: null, message: 'nothing to commit' };
  if (!roots.length) return empty;
  const before = await knowledgeIndex(workspace, roots);
  let staged: Map<string, string> | undefined;
  try {
    const scope = await gitStageScopedPaths(workspace, present, absent);
    if (!scope.length) return empty;
    staged = await knowledgeIndex(workspace, roots);
    const userEnv = await resolveGitEnv(opts.db, { userId: opts.userId, taskId: opts.taskId });
    const commitEnv = Object.keys(userEnv).length > 0 ? userEnv : FALLBACK_GIT_IDENTITY;
    if (!(await gitCommitStaged(workspace, message, commitEnv, scope))) return empty;
  } catch (error) {
    await restoreKnowledgeIndex(
      workspace,
      roots,
      before,
      staged ?? (await knowledgeIndex(workspace, roots)),
    );
    throw error;
  }
  const sha = await gitRun(workspace, ['rev-parse', 'HEAD']);
  return { committed: true, commitSha: sha.code === 0 ? sha.stdout.trim() : null, message };
}

interface KnowledgePath {
  path: string;
  identity: string;
  tracked: boolean;
  indexed: boolean;
}

export interface KnowledgeBaseline {
  head: string;
  dirty: KnowledgePath[];
}

async function worktreeIdentity(worktree: string, file: string): Promise<string> {
  const { anchor, prefix } = workspaceAnchor(worktree);
  const rel = prefix + file;
  const entry = await lstatNoFollow(anchor, rel, { strict: true });
  if (!entry) return 'absent';
  const hash = createHash('sha256');
  if (entry.kind === 'symlink') {
    const target = await readLinkNoFollow(anchor, rel, { strict: true });
    if (target === null || target.includes('\ufffd'))
      throw new Error('Cannot verify a knowledge-base link.');
    return 'link:' + hash.update(target).digest('hex');
  }
  // Cleaning a directory pathspec can also match children that nobody reviewed.
  if (entry.kind !== 'file')
    throw new Error(
      `Cannot safely revert a knowledge-base directory or special file: ${JSON.stringify(file)}`,
    );
  const handle = await openFileNoFollow(anchor, rel, 'read', { strict: true });
  if (!handle) throw new Error('Cannot verify a knowledge-base file.');
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return entry.stats.mode + ':' + hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/** HEAD identifies every clean path. For dirty paths porcelain v2 supplies both
 * modes and blob ids, but unstaged and untracked bytes need their own digest.
 * Disable rename pairing so each side has its own identity and literal path. */
export async function fingerprintKnowledge(
  worktree: string,
  pathspecs: readonly string[],
): Promise<KnowledgeBaseline> {
  // Never let Git walk up into the parent checkout after a worktree disappears.
  if ((await gitWorkspaceStatus(worktree)) !== 'ok')
    throw new Error('Cannot verify the knowledge-base worktree.');
  // A clean status cannot stand in for HEAD when Git ignores changes to a tracked file.
  const tagged = await gitRun(worktree, ['ls-files', '-v', '-z', '--', ...pathspecs]);
  if (
    tagged.code !== 0 ||
    tagged.stdout.split('\0').some((record) => record && !record.startsWith('H '))
  )
    throw new Error(
      'Cannot verify hidden or unmerged knowledge-base files. Check the index before syncing.',
    );
  const status = await gitRun(
    worktree,
    [
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '--branch',
      '--no-ahead-behind',
      '--no-renames',
      '-z',
      '--untracked-files=all',
      '--ignored=traditional',
      '--',
      ...pathspecs,
    ],
    undefined,
    { encoding: 'latin1' },
  );
  const data = decodeUtf8Strict(Buffer.from(status.stdout, 'latin1'));
  if (status.code !== 0 || status.stderr || !data?.endsWith('\0'))
    throw new Error('Knowledge-base revert status could not be read. Retry this step.');
  const paths = new Map<string, KnowledgePath>();
  let head = '';
  for (const record of data.split('\0')) {
    if (record.startsWith('# branch.oid ')) head = record.slice(13);
    if (!record || record.startsWith('# ')) continue;
    // A staged deletion with a replacement on disk has two records for one path.
    const fields = record.split(' ', 8);
    const ordinary = fields[0] === '1';
    if (!ordinary && fields[0] !== '?' && fields[0] !== '!')
      throw new Error('Resolve knowledge-base conflicts before syncing.');
    const metadata = ordinary ? fields.join(' ') : record[0]!;
    const path = record.slice(metadata.length + 1);
    if (!pathspecs.some((root) => path.startsWith(root + '/')) || path.endsWith('/'))
      throw new Error('Cannot verify a knowledge-base path.');
    const entry = paths.get(path) ?? { path, identity: '', tracked: false, indexed: false };
    entry.identity += metadata + '\n';
    if (ordinary) {
      entry.tracked = fields[3] !== '000000';
      entry.indexed = true;
    }
    paths.set(path, entry);
  }
  if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error('Cannot determine knowledge-base HEAD.');
  for (const entry of paths.values())
    entry.identity += await worktreeIdentity(worktree, entry.path);
  return { head, dirty: [...paths.values()] };
}

/** Step 11 writes learnings separately. Only 01e reviews both trees. A changed
 * personal path blocks the whole decline before any checkout or cleanup. */
export async function revertKnowledgeBase(
  worktree: string,
  pathspecs: readonly string[],
  before: KnowledgeBaseline | undefined,
): Promise<void> {
  if (!before)
    throw new Error(
      'No pre-sync knowledge-base baseline was saved. Review and revert the proposal by hand before retrying.',
    );
  const prior = new Map(before.dirty.map((entry) => [entry.path, entry.identity]));
  const changes = async () => {
    const current = await fingerprintKnowledge(worktree, pathspecs);
    if (current.head !== before.head)
      throw new Error('Knowledge-base HEAD changed since sync. Review the edits by hand.');
    const now = new Map(current.dirty.map((entry) => [entry.path, entry.identity]));
    const overlap = [...prior.keys()].filter((file) => prior.get(file) !== now.get(file));
    if (overlap.length)
      throw new Error(
        `These files already had edits before sync and changed again. No files reverted. Resolve the proposal by hand: ${overlap.map((file) => JSON.stringify(file)).join(', ')}`,
      );
    return current.dirty.filter((entry) => !prior.has(entry.path));
  };
  const proposal = await changes();
  const run = async (args: string[], entries: KnowledgePath[]) => {
    if (!entries.length) return;
    const result = await gitRun(worktree, [
      ...args,
      '--',
      ...entries.map((entry) => `:(top,literal)${entry.path}`),
    ]);
    if (gitGaveNoAnswer(result))
      throw new Error(
        'The declined knowledge-base edits could not be reverted: git gave no answer',
      );
    if (result.code !== 0)
      throw new Error('Knowledge-base edits may remain after revert. Retry this step.');
  };
  await run(
    ['checkout', before.head],
    proposal.filter((entry) => entry.tracked),
  );
  const added = proposal.filter((entry) => !entry.tracked);
  // A checkout overlays the index and clean skips indexed files. Reset only
  // additions absent from the pinned commit before removing their worktree copies.
  await run(
    ['reset', '--quiet', before.head],
    added.filter((entry) => entry.indexed),
  );
  await run(['clean', '-fqx'], added);
  if ((await changes()).length)
    throw new Error(
      'Uncommitted knowledge-base or learning edits remain after revert. Retry this step.',
    );
}
