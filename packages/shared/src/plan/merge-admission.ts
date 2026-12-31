import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { canonicalUuid, schema, type DbTx } from '@haive/database';
import {
  decodeUtf8Strict,
  isResourceLimitError,
  lstatNoFollow,
  readTextNoFollow,
  writeFileNoFollow,
} from '../fs-safe.js';
import { hardenGitArgs } from '../git-args.js';
import { PLAN_MERGE_LIVE_STATUSES } from '../schemas/tasks.js';
import { lockPlanMerge } from './merge-lock.js';
import { WORKTREE_SUBDIR } from '../task-worktree.js';

const exec = promisify(execFile);

export async function gitRead(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; code: number | null }> {
  try {
    const { stdout, stderr } = await exec('git', hardenGitArgs(args), {
      encoding: 'buffer',
      cwd,
      timeout: 5_000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_CEILING_DIRECTORIES: path.dirname(cwd),
      },
    });
    // A warning can mean Git skipped an unreadable directory. Never use a partial
    // listing or substitute a different filename for undecodable bytes.
    if (args.includes('-z')) {
      const listing = decodeUtf8Strict(stdout);
      if (listing === null || stderr.length) return { ok: false, stdout: '', code: null };
      return { ok: true, stdout: listing, code: 0 };
    }
    return { ok: true, stdout: stdout.toString().trim(), code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; code?: unknown };
    return {
      ok: false,
      stdout: (e.stdout ?? '').toString().trim(),
      code: typeof e.code === 'number' ? e.code : null,
    };
  }
}

const rel = WORKTREE_SUBDIR + '/plan-merge';

// Keep the owner with this registration. A Retry can make an older task the
// owner, and cancelling a different failure overwrites its completion time.
async function scratchState(root: string) {
  const entry = await lstatNoFollow(root, rel + '/.git', { strict: true });
  if (!entry) return null;
  const dir = path.join(root, rel);
  const marker =
    entry.kind !== 'symlink' && (await gitRead(dir, ['rev-parse', '--git-path', 'MERGE_HEAD']));
  const state =
    marker && marker.ok && marker.stdout && path.relative(root, path.resolve(dir, marker.stdout));
  if (!state || !/^\.git\/worktrees\/[^/]+\/MERGE_HEAD$/.test(state))
    throw new Error('Cannot verify the plan merge worktree. Check its registration and retry.');
  const file = path.join(path.dirname(state), 'haive-plan-task');
  const owner = await readTextNoFollow(root, file, { strict: true, maxBytes: 128 });
  if (owner !== null && !/^[a-zA-Z0-9-]{1,64}$/.test(owner))
    throw new Error('Invalid plan merge owner.');
  return { dir, state, file, owner };
}

// An open merge may have an unchanged index. Unknown Git reads must hold too.
async function holdsAnswer(
  root: string,
  { dir, state }: NonNullable<Awaited<ReturnType<typeof scratchState>>>,
): Promise<boolean> {
  if (await lstatNoFollow(root, state, { strict: true })) return true;
  const staged = await gitRead(dir, ['diff', '--cached', '--quiet', 'HEAD', '--']);
  if (!staged.ok) return true;
  const saved = await gitRead(dir, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!saved.ok || !saved.stdout) return true;
  // A reset can drop the checkout tip where an idle worktree was created.
  // Only the recorded base proves that the detached commit is that tip.
  const base = await gitRead(dir, [
    'rev-parse',
    '--verify',
    '--quiet',
    'refs/worktree/haive-plan-base^{commit}',
  ]);
  if (base.ok && base.stdout === saved.stdout) return false;
  return !(await gitRead(root, ['merge-base', '--is-ancestor', saved.stdout, 'HEAD'])).ok;
}

export async function planScratchOwner(root: string) {
  return (await scratchState(root))?.owner ?? null;
}

export async function claimPlanScratch(root: string, taskId: string) {
  const scratch = await scratchState(root);
  if (!scratch) throw new Error('The plan merge worktree is missing.');
  if (scratch.owner === taskId) return;
  if (scratch.owner && (await holdsAnswer(root, scratch)))
    throw new Error(
      'The saved merge belongs to task ' + scratch.owner + '. Retry or cancel that task first.',
    );
  await writeFileNoFollow(root, scratch.file, taskId);
}

export async function checkPlanScratchOwner(root: string, taskId: string) {
  const owner = await planScratchOwner(root);
  if (owner && owner !== taskId)
    throw new Error('The merge worktree belongs to task ' + owner + '.');
}

export type PlanScratchRefusal =
  | { reason: 'plan_merge_unowned'; scratchId: string }
  | { reason: 'plan_merge_shared' }
  | { reason: 'plan_merge_unverified' }
  | { reason: 'plan_merge_cancelled'; taskId: string; finished: boolean }
  | { reason: 'plan_merge_failed' | 'plan_merge_open'; taskId: string };

// Status never sees an edit to a file git was told not to check (assume-unchanged, which
// core.ignoreStat sets, or skip-worktree), nor one inside a populated submodule. The token
// cannot bind either, so such a scratch is unverifiable, as in `repo/worktree-changes.ts`.
async function hasUncheckedEntries(root: string): Promise<boolean | null> {
  const listed = await gitRead(path.join(root, rel), [
    '--no-optional-locks',
    'ls-files',
    '-v',
    '-s',
    '-z',
  ]);
  if (!listed.ok) return null;
  for (const entry of listed.stdout.split('\0')) {
    if (!entry) continue;
    if (/^([a-z]|S) /.test(entry)) return true;
    const link = /^. 160000 [0-9a-f]+ \d\t([\s\S]+)$/.exec(entry);
    if (link && (await lstatNoFollow(root, `${rel}/${link[1]}/.git`, { strict: true })))
      return true;
  }
  return false;
}

async function scratchChanges(root: string): Promise<string[] | null> {
  if ((await hasUncheckedEntries(root)) !== false) return null;
  // A poll must not refresh the index whose identity it is about to check.
  // Disabling rename detection keeps each path in a single NUL-delimited record.
  const status = await gitRead(path.join(root, rel), [
    '--no-optional-locks',
    'status',
    '--porcelain=v2',
    '-z',
    '--untracked-files=all',
    // Forced removal deletes ignored files too (a `.env`), so each one is part of the token.
    // With all untracked files shown, traditional mode lists every file inside ignored directories.
    '--ignored=traditional',
    '--no-renames',
  ]);
  if (!status.ok) return null;
  const records = status.stdout.split('\0');
  if (records.pop() !== '') return null;
  const paths: string[] = [];
  for (const record of records) {
    // Header lines (`# stash N` under status.showStash) describe no path.
    if (record.startsWith('# ')) continue;
    if (record.startsWith('? ') || record.startsWith('! ')) {
      paths.push(record.slice(2));
      continue;
    }
    // Ordinary records have eight fields before the path, unmerged ones ten.
    // Only the second status letter describes the working tree.
    const fields = record.startsWith('1 ') ? 8 : record.startsWith('u ') ? 10 : 0;
    if (!fields) return null;
    let start = 0;
    for (let i = 0; i < fields; i++) {
      start = record.indexOf(' ', start) + 1;
      if (!start) return null;
    }
    if (record[3] !== '.') paths.push(record.slice(start));
  }
  return paths.sort();
}

// Discard can sit in a tab or a queue while the answer changes. Bind it to
// this registration, its Git state and changes outside the index.
async function unownedAnswer(root: string, state: string): Promise<PlanScratchRefusal> {
  const admin = path.dirname(state);
  const digest = createHash('sha256');
  try {
    for (const file of [rel + '/.git', admin + '/HEAD', admin + '/index', state]) {
      const entry = await lstatNoFollow(root, file, { strict: true, bigint: true });
      if (!entry) {
        if (file !== state && file !== admin + '/index') return { reason: 'plan_merge_unverified' };
        continue;
      }
      if (entry.kind !== 'file') return { reason: 'plan_merge_unverified' };
      const { ino, ctimeNs } = entry.stats;
      digest.update(`${file}:${ino}:${ctimeNs}\n`);
    }
    const changes = await scratchChanges(root);
    if (!changes) return { reason: 'plan_merge_unverified' };
    for (const file of changes) {
      const entry = await lstatNoFollow(root, rel + '/' + file, { strict: true, bigint: true });
      // Deleted paths have no inode. NUL separates even names containing newlines.
      digest.update(file + '\0');
      if (!entry) {
        digest.update('missing\0');
        continue;
      }
      // Git lists an untracked nested repository, or a submodule, as one directory entry, and
      // an edit below it changes nothing here. Its content cannot be bound, so no Discard.
      if (entry.kind === 'directory') return { reason: 'plan_merge_unverified' };
      const { ino, ctimeNs, size } = entry.stats;
      digest.update(`${ino}:${ctimeNs}:${size}\0`);
    }
  } catch (err) {
    if (isResourceLimitError(err)) throw err;
    return { reason: 'plan_merge_unverified' };
  }
  return { reason: 'plan_merge_unowned', scratchId: digest.digest('hex') };
}

// A writable import keeps the source in localPath but uses its private copy.
// Different users can import the same folder with different dot segments.
async function scratchRepositories(tx: Pick<DbTx, 'query'>, root: string) {
  const resolved = path.resolve(root);
  const rows = await tx.query.repositories.findMany({
    columns: { id: true, storagePath: true, localPath: true },
  });
  return rows
    .filter((row) => {
      const checkout = row.storagePath ?? row.localPath;
      return checkout && path.resolve(checkout) === resolved;
    })
    .map((row) => row.id)
    .sort();
}

// A discard must exclude starts and revivals under every alias. The order
// must be independent of which import requested cleanup.
export async function lockPlanScratch(tx: DbTx, repositoryId: string, root: string) {
  const ids = await scratchRepositories(tx, root);
  if (!ids.includes(canonicalUuid(repositoryId)))
    throw new Error('The repository folder changed. Refresh the plan and try again.');
  for (const id of ids) await lockPlanMerge(tx, id);
  return ids;
}

// The caller holds lockPlanMerge through the start, revival or discard. Legacy scratches
// predate the owner file. Cancellation time alone cannot identify their owner.
export async function planScratchRefusal(
  tx: Pick<DbTx, 'query'>,
  repositoryId: string,
  root: string,
  reviving?: string,
): Promise<PlanScratchRefusal | null> {
  let scratch: Awaited<ReturnType<typeof scratchState>>;
  try {
    scratch = await scratchState(root);
  } catch (err) {
    // Running out of descriptors is the process's condition, not a fact about the worktree:
    // it reaches the api's 500 and its error log (error-diagnostics.md).
    if (isResourceLimitError(err)) throw err;
    // A refusal, not a server error, so the person learns what to check.
    return { reason: 'plan_merge_unverified' };
  }
  if (!scratch && !reviving) return null;
  const ids = await scratchRepositories(tx, root);
  const own = canonicalUuid(repositoryId);
  if (!ids.includes(own)) return { reason: 'plan_merge_unverified' };
  const scope = and(inArray(schema.tasks.repositoryId, ids), eq(schema.tasks.type, 'plan_merge'));
  const live = await tx.query.tasks.findFirst({
    where: and(
      scope,
      reviving ? ne(schema.tasks.id, reviving) : undefined,
      inArray(schema.tasks.status, [...PLAN_MERGE_LIVE_STATUSES]),
    ),
    columns: { id: true, repositoryId: true },
  });
  if (live)
    return live.repositoryId === own
      ? { reason: 'plan_merge_open', taskId: live.id }
      : { reason: 'plan_merge_shared' };
  if (!scratch || !(await holdsAnswer(root, scratch))) return null;
  const candidates = await tx.query.tasks.findMany({
    where: and(scope, scratch.owner ? eq(schema.tasks.id, scratch.owner) : undefined),
    columns: { id: true, repositoryId: true, status: true, createdAt: true, completedAt: true },
    orderBy: [desc(schema.tasks.createdAt), desc(schema.tasks.id)],
  });
  let holder = candidates[0];
  // A sibling may belong to another user. Never expose its task id or
  // enqueue its cancellation, even when its conversation already ended.
  if (scratch.owner && holder && holder.repositoryId !== own)
    return { reason: 'plan_merge_shared' };
  if (!scratch.owner) {
    // An unmarked scratch predates the owner record, and only task history can name its
    // holder. With no conversation at all, none left it. A cancel is named only on
    // the newest task, whose own cleanup would have removed the scratch. Cancelling an
    // older task says nothing about whose answer it is, so no cleanup is re-requested
    // on that guess.
    if (!holder) return null;
    const newest = holder;
    const liveHolder = (PLAN_MERGE_LIVE_STATUSES as readonly string[]).includes(holder.status);
    if (!liveHolder) {
      const ended = candidates.filter((row) =>
        ['failed', 'cancelled', 'completed'].includes(row.status),
      );
      const latestEnd = (rows: typeof ended) =>
        rows.reduce<(typeof ended)[number] | undefined>(
          (latest, row) =>
            !latest || (row.completedAt ?? row.createdAt) > (latest.completedAt ?? latest.createdAt)
              ? row
              : latest,
          undefined,
        );
      holder = latestEnd(ended);
      // Cancel stamps a fresh completion time even on an old failure. Its cleanup
      // skips this import's failed answer, so that answer must stay retryable.
      if (holder?.status === 'cancelled' && holder.repositoryId !== own) {
        const prior = latestEnd(
          ended.filter((row) => row.status !== 'cancelled' || row.repositoryId === own),
        );
        if (prior?.status !== 'failed' || prior.repositoryId !== own)
          return { reason: 'plan_merge_shared' };
        holder = prior;
      }
    }

    // Only the failed holder can resume the answer. A sibling failure rules
    // out both Discard and requesting cleanup that Cancel would skip.
    if (
      !(holder?.status === 'failed' && holder.repositoryId === own) &&
      candidates.some((row) => row.repositoryId !== own && row.status === 'failed')
    )
      return { reason: 'plan_merge_shared' };
    if (
      !liveHolder &&
      holder?.status !== 'failed' &&
      !(holder?.status === 'cancelled' && holder.id === newest.id)
    )
      return unownedAnswer(root, scratch.state);
  }
  if (!holder || holder.status === 'completed') return unownedAnswer(root, scratch.state);
  const taskId = holder.id;
  if (holder.status === 'cancelled') {
    const finished = await tx.query.taskEvents.findFirst({
      where: and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, 'task.cancel_finished'),
      ),
      columns: { id: true },
    });
    return { reason: 'plan_merge_cancelled', taskId, finished: !!finished };
  }
  if (taskId === reviving) return null;
  return { reason: holder.status === 'failed' ? 'plan_merge_failed' : 'plan_merge_open', taskId };
}
