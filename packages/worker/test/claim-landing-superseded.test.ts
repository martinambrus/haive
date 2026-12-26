import { expect, it, vi } from 'vitest';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { configService } from '@haive/shared';
import { schema } from '@haive/database';
import { supersedeClaimParks } from '@haive/shared/task-claims';
import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import {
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
    // Only the JSONB existence operator is outside the fake database's predicate subset.
    const select = f.fake.db.select;
    f.fake.db.select = (fields) => ({
      from: (table) => {
        const query = select(fields).from(table);
        if (table === schema.taskClaimParks) {
          const where = query.where;
          query.where = (predicate) => {
            const { sql, params } = new PgDialect().sqlToQuery(predicate as SQL);
            expect(sql).toContain(`"resume_state" ? 'landingMove'`);
            expect(params).toEqual(['superseded']);
            return where(eq(schema.taskClaimParks.state, 'superseded'));
          };
        }
        return query;
      },
    });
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
