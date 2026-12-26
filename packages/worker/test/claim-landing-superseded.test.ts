import { expect, it, vi } from 'vitest';
import * as locks from '../src/step-engine/merge-dir-claim.js';
import { configService } from '@haive/shared';
import { schema } from '@haive/database';
import { supersedeClaimParks } from '@haive/shared/task-claims';
import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import {
  LANDING_RECOVERY_BATCH,
  recoverClaimLanding,
  recoverSupersededLandings,
} from '../src/step-engine/claim-landing-sync.js';
import { fixture } from './support/claim-landing.js';

async function superseded(status: 'running' | 'failed' | 'cancelled') {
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

it('recovers the superseded move when Retry reaches the next park without a pin', async () => {
  const f = await superseded('running');
  // A new park has no landingMove, and the local base already contains the landing.
  expect(
    await recoverClaimLanding({ ...f.ctx, epoch: 1 }, f.repositoryId, undefined, {}),
  ).toBeNull();
  expect(f.handBack).toHaveBeenCalledTimes(2);
  expect(f.handBack).toHaveBeenLastCalledWith(f.repoPath, f.base, true);
  expect(f.sync).toHaveBeenCalledTimes(2);
  expect((await f.db.query.taskClaimParks.findFirst())?.resumeState).not.toHaveProperty(
    'landingMove',
  );
});

it.each(['failed', 'cancelled'] as const)(
  'drains a %s task without a poll, retaining the pin until resync succeeds',
  async (status) => {
    const f = await superseded(status);
    vi.mocked(configService.getBoolean).mockResolvedValue(false);
    const sweep = () => recoverSupersededLandings(f.db, { landingFetchIntervalMs: 0 });
    f.sync.mockResolvedValueOnce(false);
    expect(await sweep()).toMatch(/ownership/);
    const park = () => f.db.query.taskClaimParks.findFirst();
    expect(await park()).toMatchObject({
      state: 'superseded',
      resumeState: { landingMove: { before: f.base } },
    });
    expect(await sweep()).toBeNull();
    expect((await park())?.resumeState).not.toHaveProperty('landingMove');
    expect(await sweep()).toBeNull();
    expect(f.handBack).toHaveBeenCalledTimes(3);
    expect(f.sync).toHaveBeenCalledTimes(3);
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(await f.db.query.tasks.findFirst()).toMatchObject({ status, orchestrationEpoch: 1 });
  },
);

it('re-reads the exact pin under the directory lock before handing back', async () => {
  const f = await superseded('failed');
  const lock = locks.inMergeDirLock;
  const [park] = f.fake.rows(schema.taskClaimParks);
  vi.spyOn(locks, 'inMergeDirLock').mockImplementationOnce((db, dir, work) =>
    lock(db, dir, (tx) => {
      f.fake.patch(schema.taskClaimParks, String(park!.id), { resumeState: null });
      return work(tx);
    }),
  );
  f.handBack.mockClear();
  await recoverSupersededLandings(f.db);
  expect(f.handBack).not.toHaveBeenCalled();
});

it('keeps a replacement journal written during hand-back', async () => {
  const f = await superseded('failed');
  const [park] = f.fake.rows(schema.taskClaimParks);
  const replacement = {
    ...(park!.resumeState as object),
    landingMove: { base: 'main', before: f.landed, tip: f.tip },
  };
  f.handBack.mockImplementationOnce(async () => {
    f.fake.patch(schema.taskClaimParks, String(park!.id), { resumeState: replacement });
  });
  await recoverSupersededLandings(f.db);
  expect((await f.db.query.taskClaimParks.findFirst())?.resumeState).toEqual(replacement);
});

it('recovers a second repository in the same sweep when the first fails', async () => {
  const f = await superseded('failed');
  const other = await fixture();
  f.handBack.mockRejectedValueOnce(new Error('interrupted'));
  await other.poll();
  const [park] = f.fake.rows(schema.taskClaimParks);
  for (const table of [schema.users, schema.repositories, schema.tasks])
    for (const row of other.fake.rows(table)) f.fake.insert(table, row);
  const second = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
  f.fake.insert(schema.taskClaimParks, {
    ...park,
    id: second,
    waiterTaskId: other.ctx.taskId,
    taskStepId: other.ctx.taskStepId,
  });
  f.handBack.mockImplementation(async (dir) => {
    if (dir === f.repoPath) throw new Error('hand-back failed');
  });
  await recoverSupersededLandings(f.db);
  expect(
    f.fake.rows(schema.taskClaimParks).find((p) => p.id === second)?.resumeState,
  ).not.toHaveProperty('landingMove');
});

it('rotates a failing park behind untried pins of the same repository', async () => {
  const f = await superseded('failed');
  const [park] = f.fake.rows(schema.taskClaimParks);
  f.fake.insert(schema.taskClaimParks, {
    ...park,
    id: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    taskStepId: crypto.randomUUID(),
    resumeState: {
      ...(park!.resumeState as object),
      landingMove: { base: 'main', before: f.landed, tip: f.tip },
    },
  });
  f.handBack.mockClear().mockImplementation(async (_dir, before) => {
    if (before === f.base) throw new Error('missing commit');
  });
  let now = 100;
  const sweep = () => recoverSupersededLandings(f.db, { now: () => now });
  await sweep();
  expect(f.handBack).toHaveBeenCalledOnce();
  now += 60_000;
  await sweep();
  const remaining = f.fake
    .rows(schema.taskClaimParks)
    .filter((p) => (p.resumeState as Record<string, unknown>).landingMove);
  expect(remaining).toHaveLength(1);
  expect(remaining[0]?.resumeState).toMatchObject({ landingMove: { lastAttemptAt: 100 } });
});

it('bounds each sweep and skips journals without pins before taking the batch', async () => {
  const f = await superseded('failed');
  const [park] = f.fake.rows(schema.taskClaimParks);
  f.fake.insert(schema.taskClaimParks, {
    ...park,
    id: crypto.randomUUID(),
    taskStepId: crypto.randomUUID(),
  });
  // Deleting a repository sets tasks.repository_id to null. Such a pin
  // cannot take a cooldown or get a stamp and would fill every one-row batch.
  const orphan = crypto.randomUUID();
  f.fake.insert(schema.tasks, { id: orphan, status: 'failed', repositoryId: null });
  f.fake.insert(schema.taskClaimParks, {
    ...park,
    id: '00000000-0000-0000-0000-000000000000',
    waiterTaskId: orphan,
    taskStepId: crypto.randomUUID(),
  });
  f.handBack.mockClear();
  expect(LANDING_RECOVERY_BATCH).toBe(100);
  const options = { landingFetchIntervalMs: 0, recoveryBatchSize: 1 };
  await recoverSupersededLandings(f.db, options);
  expect(f.handBack).toHaveBeenCalledOnce();
  await recoverSupersededLandings(f.db, options);
  expect(f.handBack).toHaveBeenCalledTimes(2);
});

it.each(['failed', 'cancelled'] as const)(
  'drains a waiting pin only after the task is %s',
  async (status) => {
    const f = await fixture();
    const handBack = vi
      .spyOn(merge, 'handBackAfterMove')
      .mockRejectedValueOnce(new Error('interrupted'));
    await f.poll();
    const sweep = () => recoverSupersededLandings(f.db, { landingFetchIntervalMs: 0 });
    await sweep();
    expect(handBack).toHaveBeenCalledOnce();
    f.fake.patch(schema.tasks, f.ctx.taskId, { status });
    await sweep();
    expect(handBack).toHaveBeenCalledTimes(2);
    const park = await f.db.query.taskClaimParks.findFirst();
    expect(park?.state).toBe('waiting');
    expect(park?.resumeState).not.toHaveProperty('landingMove');
    expect(await f.db.query.tasks.findFirst()).toMatchObject({ status });
  },
);

it('leaves a waiting park to a task revived before the directory lock', async () => {
  const f = await fixture();
  const handBack = vi
    .spyOn(merge, 'handBackAfterMove')
    .mockRejectedValueOnce(new Error('interrupted'));
  await f.poll();
  f.fake.patch(schema.tasks, f.ctx.taskId, { status: 'failed' });
  const lock = locks.inMergeDirLock;
  const entered = vi.spyOn(locks, 'inMergeDirLock').mockImplementationOnce((db, dir, work) =>
    lock(db, dir, (tx) => {
      f.fake.patch(schema.tasks, f.ctx.taskId, { status: 'running' });
      return work(tx);
    }),
  );
  await recoverSupersededLandings(f.db);
  expect(entered).toHaveBeenCalledOnce();
  expect(handBack).toHaveBeenCalledOnce();
  expect((await f.db.query.taskClaimParks.findFirst())?.resumeState).toHaveProperty('landingMove');
});

it('can retry at the next minute even when the first query took longer', async () => {
  const f = await superseded('failed');
  let now = 100;
  const select = f.fake.db.select;
  vi.spyOn(f.fake.db, 'select').mockImplementationOnce((fields) => {
    now += 50;
    return select(fields);
  });
  f.handBack.mockClear().mockRejectedValueOnce(new Error('try again'));
  const sweep = () => recoverSupersededLandings(f.db, { now: () => now });
  await sweep();
  now = 60_100;
  await sweep();
  expect(f.handBack).toHaveBeenCalledTimes(2);
});

it('excludes only the polling task from both root holder checks', async () => {
  const f = await superseded('running');
  f.fake.patch(schema.tasks, f.ctx.taskId, { worktreePath: null, worktreeBranch: null });
  const options = { landingFetchIntervalMs: 0 };
  const poll = () => recoverSupersededLandings(f.db, options, f.ctx.taskId);
  expect(await recoverSupersededLandings(f.db, options)).toMatch(/ownership/);
  const peer = crypto.randomUUID();
  f.fake.insert(schema.tasks, {
    id: peer,
    repositoryId: f.repositoryId,
    status: 'running',
    deadAt: null,
  });
  expect(await poll()).toMatch(/ownership/);
  f.fake.patch(schema.tasks, peer, { status: 'completed' });
  expect(await poll()).toBeNull();
  expect(f.handBack).toHaveBeenCalledTimes(2);
});
