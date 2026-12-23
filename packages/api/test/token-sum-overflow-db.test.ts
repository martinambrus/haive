import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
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
});
