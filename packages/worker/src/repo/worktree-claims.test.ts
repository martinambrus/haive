import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { Database } from '@haive/database';
import {
  findBranchClaimant,
  findDeferredCleanupSharer,
  findWorktreePathClaimant,
} from './worktree-claims.js';

async function capturedWhere(find: (db: Database) => Promise<unknown>) {
  let where: SQL | undefined;
  const db = {
    query: {
      tasks: {
        findFirst: async (opts: { where: SQL }) => {
          where = opts.where;
          return undefined;
        },
      },
    },
  } as unknown as Database;
  await find(db);
  return new PgDialect().sqlToQuery(where!);
}

describe('findBranchClaimant', () => {
  it('matches the exact branch and any branch that maps to the same worktree directory', async () => {
    const q = await capturedWhere((db) =>
      findBranchClaimant(db, { repositoryId: 'r1', branchName: 'feature/x', taskId: 't1' }),
    );
    expect(q.sql).toContain(`replace("tasks"."worktree_branch", '/', '-') = $`);
    expect(q.params).toContain('feature/x');
    expect(q.params).toContain('feature-x');
  });
});

it.each([
  ['findWorktreePathClaimant', findWorktreePathClaimant],
  ['findDeferredCleanupSharer', findDeferredCleanupSharer],
] as const)(
  '%s checks the latest setup for the same task in the path lookup',
  async (_name, find) => {
    const worktreePath = '/repo/.haive/worktrees/feat';
    const q = await capturedWhere((db) => find(db, { worktreePath, taskId: 't1' }));
    expect(q.sql).toContain('latest.task_id = "tasks"."id"');
    expect(q.sql).toContain("latest.step_id = '01-worktree-setup'");
    expect(q.sql).toContain('order by latest.round desc limit 1');
    expect(q.params).toContain('t1');
    expect(q.params).toContain(worktreePath);
  },
);
