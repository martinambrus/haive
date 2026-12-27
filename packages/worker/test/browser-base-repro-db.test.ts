import { randomBytes, randomUUID } from 'node:crypto';
import { createDatabase, schema } from '@haive/database';
import { eq } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';
import { StepSupersededError } from '@haive/shared/step';
import {
  claimReplay,
  finishReplay,
} from '../src/step-engine/steps/workflow/_browser-base-claim.js';

const url = process.env.BROWSER_BASE_REPRO_TEST_URL;
if (url && new URL(url).pathname !== '/browser_base_repro_test')
  throw new Error('Use browser_base_repro_test only');
describe.skipIf(!url)('08a replay claims', () => {
  it('serializes competing claims, fences completion and consumes an interrupted attempt until a new START', async () => {
    const db = createDatabase(url!);
    const userId = randomUUID(),
      taskId = randomUUID(),
      taskStepId = randomUUID(),
      stepId = '08a-browser-verify';
    const ctx = { db, userId, taskId, taskStepId, epoch: 1, round: 2, rerunGeneration: 0 };
    try {
      await db.insert(schema.users).values({
        id: userId,
        emailEncrypted: randomUUID(),
        emailBlindIndex: randomBytes(16).toString('hex'),
        passwordHash: randomBytes(32).toString('hex'),
        status: 'active',
        role: 'user',
      });
      await db.insert(schema.tasks).values({
        id: taskId,
        userId,
        type: 'workflow',
        title: 'Replay',
        status: 'running',
        orchestrationEpoch: 1,
        currentStepId: stepId,
        currentRound: 2,
      });
      await db.insert(schema.taskSteps).values({
        id: taskStepId,
        taskId,
        stepId,
        round: 2,
        stepIndex: 0,
        runSeq: 0,
        status: 'waiting_cli',
        title: stepId,
      });
      const start = () =>
        db.insert(schema.taskEvents).values({ taskId, eventType: 'task.running' });
      await start();
      const results = await Promise.all([claimReplay(ctx, 0), claimReplay(ctx, 0)]);
      const winners = results.filter((r) => r !== null);
      expect(winners).toHaveLength(1);
      await db
        .update(schema.tasks)
        .set({ orchestrationEpoch: 2 })
        .where(eq(schema.tasks.id, taskId));
      await expect(
        finishReplay(ctx, winners[0]!, { kind: 'inconclusive', reason: 'timeout' }),
      ).rejects.toBeInstanceOf(StepSupersededError);
      ctx.epoch++;
      expect(await claimReplay(ctx, 0)).toBeNull();
      expect(await claimReplay(ctx, 2)).toBeNull();
      await start();
      const next = await claimReplay(ctx, 0, 'same');
      expect(next?.attempt).toMatch(/^[a-f0-9]{8}$/);
      const match = {
        kind: 'reproduced' as const,
        treeDigest: 'b'.repeat(64),
        baseSha: 'a'.repeat(40),
        httpStatus: 503,
      };
      await finishReplay(ctx, next!, match);
      expect(await claimReplay(ctx, 0, 'different')).toBeNull();
      expect(await claimReplay(ctx, 2, 'same')).toBeNull();
      expect((await claimReplay(ctx, 0, 'same'))?.previous).toEqual(match);
      await db
        .update(schema.taskSteps)
        .set({ rerunGeneration: 1 })
        .where(eq(schema.taskSteps.id, taskStepId));
      expect(await claimReplay({ ...ctx, rerunGeneration: 1 }, 0, 'same')).toBeNull();
    } finally {
      await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId));
      await db.delete(schema.users).where(eq(schema.users.id, userId));
      await db.$client.end({ timeout: 5 });
    }
  });
});
