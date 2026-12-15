import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { resolveInvocationWorkerRoot } from '../repo/worktree-git-boundary.js';

const log = logger.child({ module: 'git-mcp-root' });

/** Probe only the repository-root entry, never a worktree or a followed gitfile/link. Lenient on
 *  purpose: an unreadable root (EACCES, EIO, a refused anchor) reads as "no git", because a probe
 *  error must not fail the dispatch or terminal open it gates, and omitting git is the safe side. */
export async function hasRootGitDirectory(anchor: string): Promise<boolean> {
  const entry = await lstatNoFollow(anchor, '.git');
  if (entry?.kind === 'directory') return true;
  log.info(
    { reason: entry === null ? 'missing' : entry.kind },
    'repository root has no real .git directory, so git MCP is not declared',
  );
  return false;
}

export async function resolveRepoGitDirectory(
  db: Database,
  repositoryId: string | null | undefined,
  userId: string,
): Promise<boolean> {
  if (!repositoryId) return false;
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { storagePath: true, localPath: true },
  });
  if (!repo) return false;
  return hasRootGitDirectory(
    resolveInvocationWorkerRoot({
      userId,
      repositoryId,
      storagePath: repo.storagePath ?? repo.localPath ?? null,
    }),
  );
}
