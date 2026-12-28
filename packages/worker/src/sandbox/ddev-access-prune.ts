import path from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { lstatNoFollow, readdirNoFollow, removeNoFollow } from '@haive/shared/fs-safe';
import { durabilityKey } from '../repo/database-restore.js';
import { decidedWorktreePath, loadTaskWorktreeDecision } from '../repo/task-worktree.js';
import { HOST_REPO_ROOT } from '../repo/worktree-git-boundary.js';
import { splitWorktreePath } from '../repo/worktree-paths.js';
import { accessSnapshotName, isTaskAccessSnapshot } from './ddev-access-snapshot.js';

const log = logger.child({ module: 'ddev-access-prune' });
const SNAPSHOT_DIR = '.ddev/db_snapshots';

/** Remove the browser-access database snapshots an ended task left in its repository and worktree.
 *  The latest Keep slot, import and migration snapshots stay. Returns the number of entries removed. */
export async function pruneTaskAccessSnapshots(db: Database, taskId: string): Promise<number> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { userId: true, repositoryId: true, worktreeBranch: true, worktreePath: true },
  });
  if (!task?.repositoryId) return 0;
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId),
    columns: { storagePath: true },
  });
  // A host-path repository is mounted read-only and never has a workspace in the repo volume.
  if (!repo?.storagePath || repo.storagePath.startsWith(`${HOST_REPO_ROOT}/`)) return 0;
  const root = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
  const anchor = path.join(root, task.userId, task.repositoryId);
  if (!(await lstatNoFollow(anchor, ''))) {
    log.warn({ taskId, anchor }, 'repository directory missing, access snapshots not pruned');
    return 0;
  }
  // The worktree the runner mounted (the columns, else 01-worktree-setup's output), and the column's
  // own path, which outlives a later skip of 01.
  const decision = await loadTaskWorktreeDecision(db, {
    taskId,
    columnBranch: task.worktreeBranch,
    columnPath: task.worktreePath,
  });
  const workspaces = new Set(['']);
  for (const candidate of [decidedWorktreePath(decision, repo.storagePath), task.worktreePath]) {
    const worktree = candidate ? splitWorktreePath(candidate) : null;
    if (worktree && worktree.anchor === anchor) workspaces.add(worktree.rel);
  }

  const key = await durabilityKey(db, taskId);
  let removed = 0;
  for (const workspace of workspaces) {
    try {
      const dir = path.posix.join(workspace, SNAPSHOT_DIR);
      const entries = await readdirNoFollow(anchor, dir, { maxEntries: 1024, strict: true });
      // Select before deleting so a failed stat cannot cost the newest slot.
      let newest: { rel: string; modified: number } | undefined;
      const candidates: string[] = [];
      for (const entry of entries ?? []) {
        if (!isTaskAccessSnapshot(taskId, entry.name)) continue;
        const rel = path.posix.join(dir, entry.name);
        const info = await lstatNoFollow(anchor, rel, { strict: true });
        if (info?.kind !== 'file' && info?.kind !== 'directory') continue;
        candidates.push(rel);
        if (info.kind === 'file' && info.stats.size === 0) continue;
        if (key !== taskId && accessSnapshotName(key, entry.name)) {
          const modified = info.stats.mtimeMs;
          if (!newest || modified > newest.modified) newest = { rel, modified };
        }
      }
      for (const rel of candidates) {
        if (rel !== newest?.rel && (await removeNoFollow(anchor, rel, { recursive: true })))
          removed++;
      }
    } catch (err) {
      log.warn({ taskId, workspace, err }, 'access snapshots not pruned');
    }
  }
  return removed;
}
