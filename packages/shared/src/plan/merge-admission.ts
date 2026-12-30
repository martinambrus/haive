import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import {
  isResourceLimitError,
  lstatNoFollow,
  readTextNoFollow,
  writeFileNoFollow,
} from '../fs-safe.js';
import { hardenGitArgs } from '../git-args.js';
import { PLAN_MERGE_LIVE_STATUSES } from '../schemas/tasks.js';
import { WORKTREE_SUBDIR } from '../task-worktree.js';

const exec = promisify(execFile);

export async function gitRead(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; code: number | null }> {
  try {
    const { stdout } = await exec('git', hardenGitArgs(args), {
      cwd,
      timeout: 5_000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_CEILING_DIRECTORIES: path.dirname(cwd),
      },
    });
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
  | { reason: 'plan_merge_unverified' }
  | { reason: 'plan_merge_cancelled'; taskId: string; finished: boolean }
  | { reason: 'plan_merge_failed' | 'plan_merge_open'; taskId: string };

// Discard can sit in a tab or a queue while the answer changes. Bind it to
// this registration and its Git state, including answers only in the index.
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
  } catch (err) {
    if (isResourceLimitError(err)) throw err;
    return { reason: 'plan_merge_unverified' };
  }
  return { reason: 'plan_merge_unowned', scratchId: digest.digest('hex') };
}

// The caller holds lockPlanMerge through the start, revival or discard. Legacy scratches
// predate the owner file. Cancellation time alone cannot identify their owner.
export async function planScratchRefusal(
  tx: Pick<DbTx, 'query'>,
  repositoryId: string,
  root: string,
  reviving?: string,
): Promise<PlanScratchRefusal | null> {
  const scope = and(
    eq(schema.tasks.repositoryId, repositoryId),
    eq(schema.tasks.type, 'plan_merge'),
  );
  if (reviving) {
    const live = await tx.query.tasks.findFirst({
      where: and(
        scope,
        ne(schema.tasks.id, reviving),
        inArray(schema.tasks.status, [...PLAN_MERGE_LIVE_STATUSES]),
      ),
      columns: { id: true },
    });
    if (live) return { reason: 'plan_merge_open', taskId: live.id };
  }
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
  if (!scratch || !(await holdsAnswer(root, scratch))) return null;
  const candidates = await tx.query.tasks.findMany({
    where: and(scope, scratch.owner ? eq(schema.tasks.id, scratch.owner) : undefined),
    columns: { id: true, status: true, createdAt: true, completedAt: true },
    orderBy: [desc(schema.tasks.createdAt), desc(schema.tasks.id)],
  });
  let holder = candidates[0];
  if (!scratch.owner) {
    // An unmarked scratch predates the owner record, and only task history can name its
    // holder. With no conversation at all, none left it. Otherwise only the latest
    // outcome can have left it. A cancel is named only on the newest task, whose own
    // cleanup would have removed the scratch: cancelling an older task says nothing
    // about whose answer it is, so no cleanup is re-requested on that guess.
    if (!holder) return null;
    if (!(PLAN_MERGE_LIVE_STATUSES as readonly string[]).includes(holder.status)) {
      const newest = holder;
      const ended = candidates.filter((row) =>
        ['failed', 'cancelled', 'completed'].includes(row.status),
      );
      holder = ended.reduce<(typeof ended)[number] | undefined>(
        (latest, row) =>
          !latest || (row.completedAt ?? row.createdAt) > (latest.completedAt ?? latest.createdAt)
            ? row
            : latest,
        undefined,
      );
      if (
        holder?.status !== 'failed' &&
        !(holder?.status === 'cancelled' && holder.id === newest.id)
      )
        return unownedAnswer(root, scratch.state);
    }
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
