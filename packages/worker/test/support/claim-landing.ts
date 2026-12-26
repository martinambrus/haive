import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, expect, vi, type Mock, type MockInstance } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { hardenGitArgs } from '@haive/shared/git-args';
import { writeFileNoFollow } from '@haive/shared/fs-safe';
import { configService } from '@haive/shared';
import { advanceClaimContinuation } from '../../src/step-engine/task-claim-continuation.js';
import type { StepContext } from '../../src/step-engine/step-definition.js';
import type { AdvanceStepParams } from '../../src/step-engine/step-runner.js';
import { supersedeClaimParks } from '@haive/shared/task-claims';
import * as merge from '../../src/step-engine/git-merge.js';
import * as projections from '../../src/project-state/set-aside.js';
import * as gitPush from '../../src/repo/git-push.js';
import { fixtureBase, httpOrigin } from './git-http.js';
import { gitTemplate } from './git-template.js';

const exec = promisify(execFile);
export async function git(cwd: string, ...args: string[]) {
  return (
    await exec(
      'git',
      [
        '-c',
        'maintenance.auto=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@haive.local',
        ...hardenGitArgs(args, { allowFileTransport: true }),
      ],
      { cwd },
    )
  ).stdout.trim();
}
const template = gitTemplate(async (root) => {
  const local = path.join(root, 'local');
  const bare = path.join(root, 'bare');
  await git(root, 'init', '-b', 'main', local);
  await writeFile(path.join(local, '.git/info/exclude'), '/.haive/worktrees/\n');
  await writeFile(path.join(local, 'file'), 'original');
  await writeFileNoFollow(local, 'personal', 'original');
  await git(local, 'add', 'file', 'personal');
  await git(local, 'commit', '-m', 'base');
  const base = await git(local, 'rev-parse', 'HEAD');
  await git(root, 'clone', '--bare', local, bare);
  const seed = path.join(root, 'seed');
  await git(root, 'clone', bare, seed);
  await writeFile(path.join(seed, 'file'), 'landed');
  await git(seed, 'commit', '-am', 'forge merge');
  const landed = await git(seed, 'rev-parse', 'HEAD');
  await writeFileNoFollow(seed, 'new-file', 'new');
  await git(seed, 'add', 'new-file');
  await git(seed, 'commit', '-m', 'later');
  await git(seed, 'push', 'origin', 'main');
  return { base, landed, tip: await git(seed, 'rev-parse', 'HEAD') };
}, fixtureBase);

afterEach(() => vi.restoreAllMocks());

export async function fixture() {
  const { dir, data } = await template.copy();
  const repoPath = path.join(dir, 'local');
  const workspacePath = path.join(repoPath, '.haive/worktrees/waiter');
  const remoteUrl = httpOrigin(path.join(dir, 'bare'));
  await git(repoPath, 'remote', 'add', 'origin', remoteUrl);
  await git(repoPath, 'worktree', 'add', '-b', 'waiter', workspacePath);
  const repositoryId = randomUUID(),
    userId = randomUUID(),
    taskId = randomUUID(),
    taskStepId = randomUUID();
  const parkId = randomUUID(),
    planningGeneration = randomUUID(),
    holderTaskId = randomUUID();
  const claimedAt = '2026-12-26 12:00:00.000001';
  const unit = {
    kind: 'single' as const,
    key: 'spec',
    description: 'waiter',
    estimatedFiles: ['file'],
  };
  const fake = createFakeDb({
    repositories: schema.repositories,
    users: schema.users,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskClaimParks: schema.taskClaimParks,
    taskClaimReleases: schema.taskClaimReleases,
    taskClaimDependencies: schema.taskClaimDependencies,
    mergeDirClaims: schema.mergeDirClaims,
    planNodes: schema.planNodes,
    planNodeEdges: schema.planNodeEdges,
    planNodeCodeLinks: schema.planNodeCodeLinks,
    planMirrorState: schema.planMirrorState,
    projectStateOutbox: schema.projectStateOutbox,
    projectStateSync: schema.projectStateSync,
    projectStateConflicts: schema.projectStateConflicts,
  });
  fake.insert(schema.users, { id: userId, role: 'admin' });
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId,
    status: 'ready',
    storagePath: repoPath,
    remoteUrl,
    credentialsSecretId: null,
  });
  const stepId = '07-phase-2-implement';
  fake.insert(schema.tasks, {
    id: taskId,
    userId,
    repositoryId,
    type: 'workflow',
    status: 'running',
    currentStepId: stepId,
    currentRound: 0,
    orchestrationEpoch: 0,
    deadAt: null,
    worktreePath: workspacePath,
    worktreeBranch: 'waiter',
  });
  fake.insert(schema.taskSteps, {
    id: randomUUID(),
    taskId,
    stepId: '01-worktree-setup',
    status: 'done',
    output: { baseBranch: 'main' },
  });
  fake.insert(schema.taskSteps, {
    id: randomUUID(),
    taskId,
    stepId: '06b-sprint-planning',
    status: 'done',
    rerunGeneration: 0,
    output: {
      claimAdmission: {
        version: 1,
        state: 'verified',
        claimWritten: true,
        planningGeneration,
        sourceGeneration: 0,
        units: [unit],
      },
    },
  });
  fake.insert(schema.taskSteps, {
    id: taskStepId,
    taskId,
    stepId,
    status: 'running',
    claimWaitId: parkId,
    rerunGeneration: 0,
    round: 0,
  });
  fake.insert(schema.taskClaimParks, {
    id: parkId,
    waiterTaskId: taskId,
    taskStepId,
    planningGeneration,
    state: 'waiting',
    resumeState: null,
  });
  fake.insert(schema.taskClaimDependencies, {
    waiterTaskId: taskId,
    planningGeneration,
    repositoryId,
    holderTaskId,
    holderClaimedAt: claimedAt,
    unitKey: unit.key,
    unitKind: unit.kind,
    state: 'unresolved',
  });
  fake.insert(schema.taskClaimReleases, {
    repositoryId,
    holderTaskId,
    claimedAt,
    outcome: 'landed',
    landedCommit: data.landed,
    landedBase: null,
  });
  // The fake cannot evaluate the correlated worktree query. Execute the real
  // holder predicate against the fixture's rows, translating only SQL dialect.
  function supportHolderQuery(tasks: typeof fake.db.query.tasks) {
    const findMany = tasks.findMany;
    tasks.findMany = async (opts) => {
      if (!opts?.where) return findMany(opts);
      const query = new PgDialect().sqlToQuery(opts.where as SQL);
      if (!query.sql.includes('"dead_at"')) return findMany(opts);
      using db = new DatabaseSync(':memory:');
      db.exec(`create table tasks (id, repository_id, status, dead_at, worktree_path, worktree_branch);
        create table task_steps (task_id, step_id, round, status, output)`);
      db.function('jsonb_typeof', (value) =>
        value === null ? null : typeof JSON.parse(String(value)),
      );
      const task = db.prepare('insert into tasks values (?, ?, ?, ?, ?, ?)');
      for (const row of fake.rows(schema.tasks))
        task.run(
          ...['id', 'repositoryId', 'status', 'deadAt', 'worktreePath', 'worktreeBranch'].map(
            (k) => (row[k] == null ? null : String(row[k])),
          ),
        );
      const step = db.prepare('insert into task_steps values (?, ?, ?, ?, ?)');
      for (const row of fake.rows(schema.taskSteps))
        step.run(
          String(row.taskId),
          String(row.stepId),
          Number(row.round ?? 0),
          String(row.status),
          JSON.stringify(row.output ?? null),
        );
      return db
        .prepare('select id from tasks where ' + query.sql.replace(/\$\d+/g, '?'))
        .all(...query.params.map(String));
    };
  }
  supportHolderQuery(fake.db.query.tasks);
  // Run the sweep's predicate and ordering on the fixture rows, translating
  // PostgreSQL's JSON existence operator and bind parameters for SQLite.

  const select = fake.db.select;
  fake.db.select = (fields) => ({
    from: (table) => {
      const query = select(fields).from(table);
      if (table !== schema.taskClaimParks) return query;
      let predicate: SQL;
      let order = sql.raw('');
      let limit = sql.raw('');
      query.where = (where) => {
        predicate = where as SQL;
        return query;
      };
      query.orderBy = (...by) => {
        order = sql`order by ${sql.join(by as SQL[], sql.raw(', '))}`;
        return query;
      };
      query.limit = (n) => {
        limit = sql`limit ${n}`;
        return query;
      };
      query.then = (ok, bad) =>
        Promise.resolve()
          .then(() => {
            using db = new DatabaseSync(':memory:');
            db.exec(
              'create table task_claim_parks (id, waiter_task_id, state, resume_state); create table tasks (id, status, repository_id)',
            );
            const parks = fake.rows(table);
            for (const p of parks)
              db.prepare('insert into task_claim_parks values (?, ?, ?, ?)').run(
                String(p.id),
                String(p.waiterTaskId),
                String(p.state),
                JSON.stringify(p.resumeState ?? null),
              );
            for (const task of fake.rows(schema.tasks))
              db.prepare('insert into tasks values (?, ?, ?)').run(
                String(task.id),
                String(task.status),
                task.repositoryId == null ? null : String(task.repositoryId),
              );
            const q = new PgDialect().sqlToQuery(
              sql`select id from task_claim_parks where ${predicate} ${order} ${limit}`,
            );
            return db
              .prepare(
                q.sql
                  .replace(" ? 'landingMove'", " -> 'landingMove' is not null")
                  // SQLite's -> yields JSON text, which sorts 100 before 99; ->> yields the number.
                  .replace(
                    " -> 'landingMove' -> 'lastAttemptAt'",
                    " -> 'landingMove' ->> 'lastAttemptAt'",
                  )
                  .replace(/\$\d+/g, '?'),
              )
              .all(...q.params.map(String))
              .map(({ id }) => parks.find((p) => p.id === id)!);
          })
          .then(ok, bad);
      return query;
    },
  });

  const transaction = fake.db.transaction;
  fake.db.transaction = (run) =>
    transaction(async (tx) => {
      supportHolderQuery(tx.query.tasks);
      // The fake recognizes the null check only in uppercase and lacks LIKE.
      const select = tx.select;
      tx.select = (fields) => ({
        from: (table) => {
          const query = select(
            fields?.hasBase
              ? { ...fields, hasBase: sql`${schema.planMirrorState.syncedSnapshot} IS NOT NULL` }
              : fields,
          ).from(table);
          if (table === schema.projectStateConflicts) query.where = () => query;
          return query;
        },
      });
      // Only publish uses the explicit ::jsonb cast. Leave recovery's exact
      // park/state/JSONB predicates intact, including in the final update.
      const update = tx.update;
      tx.update = (table) => ({
        set: (values) => ({
          where: (predicate) => {
            if (table === schema.taskClaimParks) {
              const query = new PgDialect().sqlToQuery(predicate as SQL);
              if (query.sql.includes('::jsonb')) {
                const expected = JSON.parse(String(query.params.at(-1)));
                predicate = and(
                  eq(schema.taskClaimParks.id, parkId),
                  eq(schema.taskClaimParks.resumeState, expected),
                );
              }
            }
            return update(table).set(values).where(predicate);
          },
        }),
      });
      const execute = tx.execute;
      tx.execute = async (q) =>
        new PgDialect().sqlToQuery(q as SQL).sql.includes('pg_try_advisory_xact_lock')
          ? [{ ok: true }]
          : execute(q);
      tx.query.taskClaimParks.findFirst = async () => ({ id: parkId });
      return run(tx);
    });
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  const db = fake.db as unknown as Database;
  const warn: Mock = vi.fn();
  const ctx = {
    db,
    userId,
    taskId,
    taskStepId,
    epoch: 0,
    rerunGeneration: 0,
    round: 0,
    repoPath,
    workspacePath,
    signal: new AbortController().signal,
    logger: { warn },
    throwIfCancelled() {},
  } as unknown as StepContext;
  const fetch: MockInstance<typeof gitPush.originGitRun> = vi.spyOn(gitPush, 'originGitRun');
  let now = 0;
  // Stop at entry to the existing integration resolver. No agent or worktree merge here.
  const seams = {
    resolveMerge: async () => ({ status: 'conflicted' as const }),
    landingFetchIntervalMs: 10,
    landingRecoveryCooldownMs: 10,
    now: () => now,
  };
  const poll = () =>
    advanceClaimContinuation(
      ctx,
      parkId,
      [unit],
      { deps: {}, providers: [] } as unknown as AdvanceStepParams,
      seams,
    );
  return {
    ...data,
    fake,
    ctx,
    repoPath,
    workspacePath,
    repositoryId,
    userId,
    db,
    poll,
    fetch,
    warn,
    remoteUrl,
    tick: () => {
      now += 10;
    },
    main: () => git(repoPath, 'rev-parse', 'refs/heads/main'),
  };
}

export async function superseded(status: 'running' | 'failed' | 'cancelled') {
  const f = await fixture();
  const handBack = vi
    .spyOn(merge, 'handBackAfterMove')
    .mockRejectedValueOnce(new Error('ownership failed'));
  const sync = vi.spyOn(projections, 'resyncWithKeptMetadata');
  expect((await f.poll()).status).toBe('held');
  expect(await f.main()).toBe(f.tip);
  const park = await f.db.query.taskClaimParks.findFirst();
  expect(park?.resumeState).toMatchObject({ landingMove: { before: f.base, tip: f.tip } });
  await f.db.transaction((tx) =>
    supersedeClaimParks(tx, f.ctx.taskId, [{ id: f.ctx.taskStepId, claimWaitId: park!.id }]),
  );
  f.fake.patch(schema.tasks, f.ctx.taskId, { status, orchestrationEpoch: 1 });
  expect(
    f.fake.rows(schema.taskSteps).find((row) => row.id === f.ctx.taskStepId)?.claimWaitId,
  ).toBeNull();
  expect(await f.db.query.taskClaimParks.findFirst()).toMatchObject({ state: 'superseded' });
  return { ...f, handBack, sync };
}
