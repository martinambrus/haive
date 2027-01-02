import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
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
  it('uses the latest non-skipped legacy setup branch when the branch column is absent', async () => {
    const q = await capturedWhere((db) =>
      findBranchClaimant(db, { repositoryId: 'r1', branchName: 'feature/x', taskId: 't1' }),
    );
    expect(q.sql).toContain("latest.output ->> 'branchName'");
    expect(q.sql).toContain("latest.status <> 'skipped'");
    expect(q.sql).toContain('order by latest.round desc limit 1');
    expect(q.sql).toContain('latest.task_id = "tasks"."id"');
  });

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
  },
);

describe('worktree path claims', () => {
  const worktreePath = '/repo/.haive/worktrees/shared';
  const shared = { worktreePath };
  const moved = { worktreePath: '/repo/.haive/worktrees/other' };
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const params = { taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', worktreePath };

  it.each([
    ['skipped latest setup', null, 'skipped', shared, false],
    ['latest setup moved', null, 'done', moved, false],
    ['latest setup cleared', null, 'done', null, false],
    ['column overrides stale setup', moved.worktreePath, 'done', shared, false],
    ['matching column overrides setup', worktreePath, 'done', moved, true],
    ['empty column falls back to setup', '', 'done', shared, true],
  ] as const)('%s', async (_label, column, status, output, claimed) => {
    const { tasks, taskSteps } = schema;
    const fake = createFakeDb({ tasks, taskSteps });
    const task = { id, title: 'Sharer', status: 'running' };
    fake.insert(tasks, { ...task, worktreePath: column });
    const setup = { taskId: id, stepId: '01-worktree-setup' };
    fake.insert(taskSteps, { ...setup, round: 0, status: 'done', output: shared });
    fake.insert(taskSteps, { ...setup, round: 1, status, output });
    const db = fake.db as unknown as Database;
    expect(await findWorktreePathClaimant(db, params)).toEqual(claimed ? task : null);
    expect(await findDeferredCleanupSharer(db, params)).toEqual(claimed ? task : null);
  });

  it('correlates a legacy setup with the same UUID in a different case', async () => {
    const { tasks, taskSteps } = schema;
    const fake = createFakeDb({ tasks, taskSteps });
    fake.insert(tasks, { id, status: 'running', worktreePath: null });
    fake.insert(taskSteps, {
      taskId: id.toUpperCase(),
      stepId: '01-worktree-setup',
      round: 0,
      status: 'done',
      output: shared,
    });
    expect(await findWorktreePathClaimant(fake.db as unknown as Database, params)).toMatchObject({
      id,
    });
  });
});
