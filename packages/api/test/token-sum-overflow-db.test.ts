import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import createStatsRoutes from '@haive/module-statistics/routes';
import { configService } from '@haive/shared';
import type { AppEnv } from '@haive/shared/module-host';
import { sumProviderBreakdownWhere } from '@haive/shared/stats-server';
import { enrichStepsWithCliStats, sumTaskTokens } from '../src/routes/tasks/_helpers.js';

const url = process.env.TOKEN_SUM_TEST_URL;
if (url && new URL(url).pathname !== '/token_sum_test')
  throw new Error('Use a dedicated token_sum_test database');

// Two runs of 1.5 billion each: every sum is 3 billion, past the 2,147,483,647 of an int4.
const RUN = 1_500_000_000;
const SUM = 3_000_000_000;

describe.skipIf(!url)('token sums past 32 bits on migrated PostgreSQL', () => {
  let db: Database;
  let end: () => Promise<void>;
  const userId = randomUUID();
  const taskId = randomUUID();
  const stepId = randomUUID();
  const providerId = randomUUID();

  beforeAll(async () => {
    db = createDatabase(url!);
    end = () =>
      (db as unknown as { $client: { end(o: object): Promise<void> } }).$client.end({ timeout: 5 });
    await db.insert(schema.users).values({
      id: userId,
      emailEncrypted: 'token-sum',
      emailBlindIndex: `token-sum-${randomBytes(6).toString('hex')}`,
      passwordHash: 'not-real',
      role: 'user',
      status: 'active',
      tokenVersion: 0,
    });
    await db.insert(schema.cliProviders).values({
      id: providerId,
      userId,
      name: 'claude-code',
      label: 'token-sum',
      authMode: 'subscription',
    });
    await db
      .insert(schema.tasks)
      .values({ id: taskId, userId, type: 'workflow', title: 'token sum' });
    await db
      .insert(schema.taskSteps)
      .values({ id: stepId, taskId, stepId: '04-implement', stepIndex: 1, title: 'Implement' });
    await db.insert(schema.cliInvocations).values(
      [0, 1].map(() => ({
        taskId,
        taskStepId: stepId,
        cliProviderId: providerId,
        mode: 'cli' as const,
        prompt: 'token sum',
        startedAt: new Date('2026-11-05T10:00:00Z'),
        endedAt: new Date('2026-11-05T10:01:00Z'),
        tokenUsage: {
          inputTokens: RUN,
          outputTokens: RUN,
          totalTokens: RUN,
          cacheReadTokens: RUN,
          cacheCreationTokens: RUN,
        },
      })),
    );
  }, 60_000);

  afterAll(async () => {
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await end();
  });

  const sums = {
    inputTokens: SUM,
    outputTokens: SUM,
    totalTokens: SUM,
    cacheReadTokens: SUM,
    cacheCreationTokens: SUM,
  };

  it('sums a provider for the statistics page', async () => {
    const [row] = await sumProviderBreakdownWhere(db, eq(schema.cliInvocations.taskId, taskId));
    const { totalTokens: _derived, ...parts } = sums;
    expect(row).toMatchObject(parts);
  });

  it('sums a task', async () => {
    expect((await sumTaskTokens(db, [taskId])).get(taskId)).toMatchObject(sums);
  });

  it('sums a step', async () => {
    const [step] = await enrichStepsWithCliStats(db, taskId, [{ id: stepId }]);
    expect(step?.tokenUsage).toMatchObject(sums);
  });

  it('keeps the recorded token sum after deleting a cache-inclusive provider', async () => {
    // A separate task and day keep the overflow fixtures independent of execution order.
    const task = randomUUID();
    const step = randomUUID();
    const provider = randomUUID();
    await db.insert(schema.tasks).values({ id: task, userId, type: 'workflow', title: 'history' });
    await db.insert(schema.taskSteps).values({
      id: step,
      taskId: task,
      stepId: '04-implement',
      stepIndex: 1,
      title: 'Implement',
    });
    await db.insert(schema.cliProviders).values({
      id: provider,
      userId,
      name: 'codex',
      label: 'history',
      authMode: 'subscription',
    });
    await db.insert(schema.cliInvocations).values(
      [0, 1].map(() => ({
        taskId: task,
        taskStepId: step,
        cliProviderId: provider,
        mode: 'cli' as const,
        prompt: 'history',
        startedAt: new Date('2026-11-07T10:00:00Z'),
        endedAt: new Date('2026-11-07T10:01:00Z'),
        tokenUsage: { inputTokens: RUN, cacheReadTokens: 100, outputTokens: 0, totalTokens: RUN },
      })),
    );
    await db.delete(schema.cliProviders).where(eq(schema.cliProviders.id, provider));

    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', userId);
      c.set('userRole', 'user');
      await next();
    });
    app.route('/m/statistics', createStatsRoutes({ db }));
    const get = async (path: string) => {
      const res = await app.request(
        `/m/statistics/${path}?from=2026-11-07&to=2026-11-07T23:59:59Z&tz=UTC`,
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    const currency = vi.spyOn(configService, 'get').mockResolvedValue('USD');
    try {
      const tokens = { totalTokens: SUM, cacheHitRatio: null, cacheReadTokens: 200 };
      expect(await get('summary')).toMatchObject({ tokens, spend: { byProvider: [{ tokens }] } });
      expect(await get('steps')).toMatchObject({ rows: [{ tokens }] });
      expect(await get('timeline')).toMatchObject({ days: [{ totalTokens: SUM }] });
    } finally {
      currency.mockRestore();
    }
  });
});
