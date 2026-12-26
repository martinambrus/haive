import { expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { supersedeClaimParks } from '@haive/shared/task-claims';
import * as merge from '../src/step-engine/git-merge.js';
import * as locks from '../src/step-engine/merge-dir-claim.js';
import { recoverSupersededLandings } from '../src/step-engine/claim-landing-sync.js';
import { fixture, superseded } from './support/claim-landing.js';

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

it.each(['before the pin check', 'during hand-back'])(
  'clears the pin when a second attempt loses the root claim %s',
  async (when) => {
    const f = await superseded('running');
    let losingHold: string | null = null;
    let stamped: unknown;
    async function compete() {
      losingHold = await recoverSupersededLandings(f.db, { now: () => 61_100 });
      stamped = (await f.db.query.taskClaimParks.findFirst())?.resumeState;
    }
    f.handBack.mockClear();
    if (when === 'before the pin check') {
      const lock = locks.inMergeDirLock;
      vi.spyOn(locks, 'inMergeDirLock').mockImplementationOnce(async (db, dir, work) => {
        await compete();
        return lock(db, dir, work);
      });
    } else {
      f.handBack.mockImplementationOnce(compete);
    }
    const result = await recoverSupersededLandings(f.db, { now: () => 100 }, f.ctx.taskId);
    expect(losingHold).toMatch(/ownership/);
    expect(stamped).toMatchObject({ landingMove: { lastAttemptAt: 61_100 } });
    expect(f.handBack).toHaveBeenCalledOnce();
    expect((await f.db.query.taskClaimParks.findFirst())?.resumeState).not.toHaveProperty(
      'landingMove',
    );
    expect(result).toBeNull();
  },
);

it('keeps a waiting pin superseded by Retry during hand-back', async () => {
  const f = await fixture();
  const handBack = vi.spyOn(merge, 'handBackAfterMove').mockRejectedValueOnce(new Error('failed'));
  await f.poll();
  f.fake.patch(schema.tasks, f.ctx.taskId, { status: 'failed' });
  const park = await f.db.query.taskClaimParks.findFirst();
  handBack.mockImplementationOnce(async () => {
    await f.db.transaction((tx) =>
      supersedeClaimParks(tx, f.ctx.taskId, [{ id: f.ctx.taskStepId, claimWaitId: park!.id }]),
    );
  });
  expect(await recoverSupersededLandings(f.db)).toMatch(/ownership/);
  expect(await f.db.query.taskClaimParks.findFirst()).toMatchObject({
    state: 'superseded',
    resumeState: { landingMove: { before: f.base, tip: f.tip } },
  });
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
