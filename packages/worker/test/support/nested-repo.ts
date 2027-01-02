import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { schema } from '@haive/database';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { removeNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { gitExec } from '../../src/repo/git-exec.js';
import type { StepContext } from '../../src/step-engine/step-definition.js';

export const identity = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};

export async function git(repo: string, args: string[]): Promise<string> {
  return (await gitExec(args, { cwd: repo, env: identity })).stdout;
}

export async function seedRepo(repo: string) {
  // gitExec disables automatic maintenance so no detached job races the template copy.
  await git(repo, ['init', '-q', '-b', 'main']);
  await writeFileNoFollow(repo, '.git/info/exclude', '.haive/\n');
  await writeFileNoFollow(repo, 'a.txt', 'before\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'seed']);
}

export async function repoFixture() {
  const repo = await mkdtemp(path.join(tmpdir(), 'nested-repo-'));
  await seedRepo(repo);
  return {
    repo,
    cleanup: () => removeNoFollow(tmpdir(), path.basename(repo), { recursive: true }),
  };
}

/** A null base simulates a worktree created before setup recorded its base branch. */
export function gateContext(repo: string, baseBranch?: string | null): StepContext {
  const output = baseBranch === null ? { worktreePath: repo } : { worktreePath: repo, baseBranch };
  const dialect = new PgDialect();
  const events: (typeof schema.taskEvents.$inferInsert)[] = [];
  let asked: unknown[] = [];
  const chain: Record<string, unknown> = {};
  Object.assign(chain, {
    from: () => chain,
    innerJoin: () => chain,
    where: (condition?: SQL) => {
      asked = condition ? dialect.sqlToQuery(condition).params : [];
      return chain;
    },
    orderBy: () => chain,
    limit: async () =>
      baseBranch !== undefined && asked.includes('01-worktree-setup') ? [{ output }] : [],
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve(
        events.filter((e) => asked.includes(e.taskId) && asked.includes(e.eventType)),
      ).then(resolve),
  });
  return {
    repoPath: repo,
    workspacePath: repo,
    sandboxWorkdir: repo,
    userId: 'u1',
    taskId: 't1',
    taskStepId: 'step1',
    throwIfCancelled() {},
    db: {
      select: () => chain,
      insert: (table: unknown) => ({
        values: async (event: typeof schema.taskEvents.$inferInsert) => {
          if (table === schema.taskEvents) events.push(structuredClone(event));
        },
      }),
      query: {
        taskEvents: {
          findMany: async ({ where, limit }: { where: SQL; limit: number }) => {
            const { params } = dialect.sqlToQuery(where);
            return events
              .filter((e) => [e.taskId, e.taskStepId, e.eventType].every((v) => params.includes(v)))
              .reverse()
              .slice(0, limit);
          },
        },
        tasks: { findFirst: async () => ({ repositoryId: null, changedPaths: [] }) },
        users: { findFirst: async () => undefined },
      },
      update: (table: unknown) => ({
        set: (patch: { payload: SQL }) => ({
          where: async (where: SQL) => {
            if (table !== schema.taskEvents) return;
            const { params } = dialect.sqlToQuery(where);
            const delta = JSON.parse(dialect.sqlToQuery(patch.payload).params[0] as string);
            for (const e of events) {
              if (
                [e.taskId, e.taskStepId, e.eventType, e.payload?.commit].every((v) =>
                  params.includes(v),
                )
              )
                e.payload = { ...e.payload, ...delta };
            }
          },
        }),
      }),
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  } as unknown as StepContext;
}
