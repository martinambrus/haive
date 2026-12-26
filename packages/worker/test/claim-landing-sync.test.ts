import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, expect, it, vi } from 'vitest';
import { acquireRootClaim, schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { LANDING_FETCH_TIMEOUT_MS } from '../src/step-engine/base-sync.js';
import { LANDING_FETCH_INTERVAL_MS } from '../src/step-engine/claim-landing-sync.js';
import { advanceClaimContinuation } from '../src/step-engine/task-claim-continuation.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import type { AdvanceStepParams } from '../src/step-engine/step-runner.js';
import * as gitPush from '../src/repo/git-push.js';
import * as gitExec from '../src/repo/git-exec.js';
import * as refresh from '../src/repo/refresh.js';
import { fixtureBase, httpOrigin } from './support/git-http.js';
import { gitTemplate } from './support/git-template.js';

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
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
        ...args,
      ],
      { cwd },
    )
  ).stdout.trim();
}
const template = gitTemplate(async (root) => {
  const local = path.join(root, 'local');
  const bare = path.join(root, 'bare');
  await git(root, 'init', '-b', 'main', local);
  await writeFile(path.join(local, 'file'), 'original');
  await git(local, 'add', 'file');
  await git(local, 'commit', '-m', 'base');
  const base = await git(local, 'rev-parse', 'HEAD');
  await git(root, 'clone', '--bare', local, bare);
  const seed = path.join(root, 'seed');
  await git(root, 'clone', bare, seed);
  await writeFile(path.join(seed, 'file'), 'landed');
  await git(seed, 'commit', '-am', 'forge merge');
  const landed = await git(seed, 'rev-parse', 'HEAD');
  await git(seed, 'commit', '--allow-empty', '-m', 'later');
  await git(seed, 'push', 'origin', 'main');
  return { base, landed, tip: await git(seed, 'rev-parse', 'HEAD') };
}, fixtureBase);

afterEach(() => vi.restoreAllMocks());

async function fixture() {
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
  // The fake does not evaluate the live stamp subquery or the root-only holder subquery.
  const transaction = fake.db.transaction;
  fake.db.transaction = (run) =>
    transaction(async (tx) => {
      // The real park stamp and JSON compare-and-swap are covered by the Postgres suite.
      const update = tx.update;
      tx.update = (table) =>
        table !== schema.taskClaimParks
          ? update(table)
          : {
              set: (values) => ({
                where: () => update(table).set(values).where(eq(schema.taskClaimParks.id, parkId)),
              }),
            };
      const execute = tx.execute;
      tx.execute = async (q) =>
        new PgDialect().sqlToQuery(q as SQL).sql.includes('pg_try_advisory_xact_lock')
          ? [{ ok: true }]
          : execute(q);
      tx.query.taskClaimParks.findFirst = async () => ({ id: parkId });
      return run(tx);
    });
  vi.spyOn(refresh, 'checkoutHoldingTasks').mockResolvedValue(0);
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  const db = fake.db as unknown as Database;
  const warn = vi.fn();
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
  const fetch = vi.spyOn(gitPush, 'originGitRun');
  let now = 0;
  // Stop at entry to the existing integration resolver. No agent or worktree merge here.
  const seams = {
    resolveMerge: async () => ({ status: 'conflicted' as const }),
    landingFetchIntervalMs: 10,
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

it('resumes in the same continuation and pins the fetched tip without writing files or either index', async () => {
  const f = await fixture();
  await writeFile(path.join(f.repoPath, 'file'), 'staged');
  await git(f.repoPath, 'add', 'file');
  await writeFile(path.join(f.repoPath, 'file'), 'uncommitted');
  const snapshot = () =>
    Promise.all(
      ['.git/index', '.git/worktrees/waiter/index', 'file', '.haive/worktrees/waiter/file'].map(
        (name) => readFile(path.join(f.repoPath, name)),
      ),
    );
  const before = await snapshot();
  const run = gitExec.gitRun;
  let protectedMove = false;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('update-ref')) {
      const rival = await acquireRootClaim(f.db, f.repositoryId, 'rebuild');
      protectedMove = rival === null;
      await rival?.release();
    }
    return run(...args);
  });
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(await f.main()).toBe(f.tip);
  expect(protectedMove).toBe(true);
  expect(await snapshot()).toEqual(before);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.fetch.mock.calls[0]?.[4]?.timeout).toBe(LANDING_FETCH_TIMEOUT_MS);
  expect(LANDING_FETCH_TIMEOUT_MS).toBe(30_000);
});

it('holds with the reason and preserves a diverged local base', async () => {
  const f = await fixture();
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'local');
  const local = await f.main();
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringMatching(/Holder landing does not reach.*diverg/i),
  });
  expect(await f.main()).toBe(local);
});

it('warns once on fetch failure and retries at the next interval', async () => {
  const f = await fixture();
  expect(LANDING_FETCH_INTERVAL_MS).toBe(60_000);
  await git(f.repoPath, 'remote', 'set-url', 'origin', f.remoteUrl + '-missing');
  expect((await f.poll()).status).toBe('held');
  await git(f.repoPath, 'remote', 'set-url', 'origin', f.remoteUrl);
  expect((await f.poll()).status).toBe('held');
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(await f.main()).toBe(f.base);
  f.tick();
  expect((await f.poll()).status).toBe('merging');
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

it('fetches once across two polls when origin lacks the landing', async () => {
  const f = await fixture();
  await git(path.join(f.repoPath, '../bare'), 'update-ref', 'refs/heads/main', f.base);
  expect((await f.poll()).status).toBe('held');
  expect((await f.poll()).status).toBe('held');
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(await f.main()).toBe(f.base);
});

it('defers under a foreign checkout mutation and resumes once it releases', async () => {
  const f = await fixture();
  const owner = await acquireRootClaim(f.db, f.repositoryId, 'mutation');
  expect(owner).toBeTruthy();
  try {
    expect((await f.poll()).status).toBe('held');
    expect(await f.main()).toBe(f.base);
    expect(f.fetch).not.toHaveBeenCalled();
  } finally {
    await owner!.release();
  }
  expect((await f.poll()).status).toBe('merging');
});

it('uses the credential bound to the repository and keeps the original pin on replay', async () => {
  const f = await fixture();
  const credentialsSecretId = randomUUID();
  await f.db
    .update(schema.repositories)
    .set({ credentialsSecretId })
    .where(eq(schema.repositories.id, f.repositoryId));
  const helper = vi.spyOn(gitPush, 'buildCredentialHelper').mockResolvedValue({
    argv: ['-c', 'credential.helper='],
    env: { GIT_HAIVE_PASS: 'fixture-secret' },
    secret: 'fixture-secret',
  });
  expect((await f.poll()).status).toBe('merging');
  expect(helper).toHaveBeenCalledWith(f.db, credentialsSecretId, f.userId, f.remoteUrl);
  expect(f.fetch.mock.calls[0]?.[3]).toMatchObject({ GIT_HAIVE_PASS: 'fixture-secret' });
  await git(f.repoPath, 'commit', '--allow-empty', '-m', 'later local commit');
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it.each(['heads', 'remotes/origin'])(
  'refuses a concurrent change to refs/%s/main',
  async (namespace) => {
    const f = await fixture();
    const run = gitExec.gitRun;
    let changed = false;
    vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (args[1].includes('update-ref')) {
        await git(
          f.repoPath,
          'update-ref',
          `refs/${namespace}/main`,
          namespace === 'heads' ? f.landed : f.base,
        );
        changed = true;
      }
      return run(...args);
    });
    expect((await f.poll()).status).toBe('held');
    expect(changed).toBe(true);
    expect(await f.main()).toBe(namespace === 'heads' ? f.landed : f.base);
  },
);

it('does not overlap a fetch from a linked worktree, and retries once it settles', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const run = gitExec.gitRun;
  let transports = 0;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (args[1].includes('fetch')) {
      transports++;
      if (args[0] === f.workspacePath) {
        entered.resolve();
        await finish.promise;
      }
    }
    return run(...args);
  });
  const first = gitPush.originGitRun(
    f.workspacePath,
    ['fetch', '--end-of-options', 'origin', 'refs/heads/main'],
    { db: f.db, userId: f.userId },
  );
  try {
    await entered.promise;
    expect((await f.poll()).status).toBe('held');
    expect(transports).toBe(1);
    expect(f.warn).not.toHaveBeenCalled();
  } finally {
    finish.resolve();
    expect((await first).code).toBe(0);
  }
  expect((await f.poll()).status).toBe('merging');
});

it('does not fetch when the local base already contains the landing', async () => {
  const f = await fixture();
  await git(f.repoPath, 'fetch', 'origin', 'main');
  await git(f.repoPath, 'merge', '--ff-only', 'origin/main');
  expect(await f.poll()).toMatchObject({ status: 'merging', journal: { baseCommit: f.tip } });
  expect(f.fetch).not.toHaveBeenCalled();
});

it('keeps the branch still when another task holds the root during the fetch', async () => {
  const f = await fixture();
  vi.mocked(refresh.checkoutHoldingTasks).mockResolvedValue(1);
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('checkout is in use'),
  });
  expect(await f.main()).toBe(f.base);
  expect(refresh.checkoutHoldingTasks).toHaveBeenCalledWith(
    expect.anything(),
    f.repositoryId,
    expect.objectContaining({ rootOnly: true }),
  );
});
