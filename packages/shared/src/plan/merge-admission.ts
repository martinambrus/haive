import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import { lstatNoFollow, readTextNoFollow, writeFileNoFollow } from '../fs-safe.js';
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
  | { reason: 'plan_merge_unowned' }
  | { reason: 'plan_merge_cancelled'; taskId: string; finished: boolean }
  | { reason: 'plan_merge_failed' | 'plan_merge_open'; taskId: string };

// The caller holds lockPlanMerge through the start or revival. Legacy scratches
// predate the owner file. Cancellation time alone cannot identify their owner.
export async function planScratchRefusal(
  tx: DbTx,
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
  const scratch = await scratchState(root);
  if (!scratch || !(await holdsAnswer(root, scratch))) return null;
  const candidates = await tx.query.tasks.findMany({
    where: and(scope, scratch.owner ? eq(schema.tasks.id, scratch.owner) : undefined),
    columns: { id: true, status: true, createdAt: true, completedAt: true },
    orderBy: [desc(schema.tasks.createdAt), desc(schema.tasks.id)],
  });
  // A legacy Retry can finish after a task opened later. Prefer that outcome
  // unless the newest task itself was cancelled. Cancelling an older failure
  // changes its completion time without giving it a newer conversation's answer.
  let holder = candidates[0];
  if (holder?.status === 'failed' || holder?.status === 'completed') {
    for (const row of candidates) {
      if (
        (row.status === 'failed' || row.status === 'completed') &&
        (row.completedAt ?? row.createdAt) > (holder.completedAt ?? holder.createdAt)
      )
        holder = row;
    }
  }
  if (!holder || holder.status === 'completed') return { reason: 'plan_merge_unowned' };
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
