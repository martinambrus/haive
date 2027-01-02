import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';

import { Hono } from 'hono';
import type { AppEnv } from '../src/context.js';

const routeState = vi.hoisted(() => ({ db: undefined as unknown, userId: '' }));
vi.mock('../src/db.js', () => ({ getDb: () => routeState.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (k: string, v: string) => void }, next: () => unknown) => {
    c.set('userId', routeState.userId);
    await next();
  },
  requireAuthAllowingPasswordChange: async (_c: unknown, next: () => unknown) => next(),
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

const url = process.env.TASK_BUDGET_TEST_URL;
if (url && new URL(url).pathname !== '/task_budget_test')
  throw new Error('Use a dedicated task_budget_test database');

describe.skipIf(!url)('budget accounting and snapshot SQL', () => {
  let db: Database;
  const app = new Hono<AppEnv>();
  const owner = randomUUID();
  let loadUsage: typeof import('@haive/shared/stats-server').loadTaskBudgetUsage;
  let snapshot: typeof import('../src/lib/task-budget.js').taskBudgetSnapshot;
  beforeAll(async () => {
    db = createDatabase(url!);
    routeState.db = db;
    routeState.userId = owner;
    app.route(
      '/user-settings',
      (await import('../src/routes/user-settings.js')).userSettingsRoutes,
    );
    loadUsage = (await import('@haive/shared/stats-server')).loadTaskBudgetUsage;
    snapshot = (await import('../src/lib/task-budget.js')).taskBudgetSnapshot;
    await db.insert(schema.users).values({
      id: owner,
      emailEncrypted: 'fixture',
      emailBlindIndex: owner,
      passwordHash: 'fixture',
    });
  });
  afterAll(async () => {
    if (db) {
      await db.delete(schema.users).where(eq(schema.users.id, owner));
      await db.$client.end({ timeout: 5 });
    }
  });
  it.each([
    ['antigravity', 'antigravity-log', ['Claude Opus 4.6 (Thinking)'], 110, 190],
    // Rows written before rawLabels was recorded carry only the source.
    ['antigravity', 'antigravity-log', undefined, 110, 190],
    ['antigravity', 'provider-config', [], 110, 190],
    ['antigravity', null, [], 110, 190],
    ['gemini', 'gemini-stats', undefined, 140, 110],
  ] as const)(
    'normalizes %s equally after provider deletion',
    async (name, source, rawLabels, stored, expected) => {
      const [task] = await db
        .insert(schema.tasks)
        .values({ userId: owner, type: 'workflow', title: name })
        .returning();
      const [step] = await db
        .insert(schema.taskSteps)
        .values({ taskId: task!.id, stepId: 'test', stepIndex: 1, title: 'test' })
        .returning();
      const [provider] = await db
        .insert(schema.cliProviders)
        .values({ userId: owner, name, label: 'arbitrary display label', authMode: 'subscription' })
        .returning();
      await db.insert(schema.cliInvocations).values({
        taskId: task!.id,
        taskStepId: step!.id,
        cliProviderId: provider!.id,
        mode: 'cli',
        prompt: 'fixture',
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 80,
          totalTokens: stored,
        },
        modelIdentity: {
          source,
          requested: source === 'provider-config' ? 'claude-opus-4-6' : null,
          served:
            source === 'provider-config' || source === null
              ? null
              : name === 'gemini'
                ? 'gemini-3-pro'
                : 'claude-opus-4-6',
          ...(rawLabels ? { rawLabels: [...rawLabels] } : {}),
          billed: name === 'gemini' ? ['gemini-3-pro'] : [],
          match: 'unknown',
        },
      });
      const { providerBreakdownWhere } = await import('@haive/shared/stats-server');
      const { sumNormalizedTokens } = await import('@haive/shared/stats');
      const stats = async () =>
        sumNormalizedTokens(
          await providerBreakdownWhere(db, eq(schema.cliInvocations.taskId, task!.id)),
        ).totalTokens;
      expect((await loadUsage(db, task!.id)).totalTokens).toBe(expected);
      expect(await stats()).toBe(expected);
      await db.delete(schema.cliProviders).where(eq(schema.cliProviders.id, provider!.id));
      expect(await stats()).toBe(expected);
      expect((await loadUsage(db, task!.id)).totalTokens).toBe(expected);
      expect(
        await providerBreakdownWhere(db, eq(schema.cliInvocations.taskId, task!.id)),
      ).toMatchObject([{ provider: name, authMode: null, costBasis: 'unknown' }]);
      await db
        .update(schema.cliInvocations)
        .set({ modelIdentity: null })
        .where(eq(schema.cliInvocations.taskId, task!.id));
      expect(await loadUsage(db, task!.id)).toMatchObject({
        totalTokens: stored,
        unknownProviderCount: 1,
        partial: true,
      });
    },
  );
  it('reconciles one deleted Gemini run across summary, timeline and steps', async () => {
    const [task] = await db
      .insert(schema.tasks)
      .values({ userId: owner, type: 'workflow', title: 'endpoint control' })
      .returning();
    const [step] = await db
      .insert(schema.taskSteps)
      .values({ taskId: task!.id, stepId: 'test', stepIndex: 1, title: 'test' })
      .returning();
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({
        userId: owner,
        name: 'gemini',
        label: 'endpoint control',
        authMode: 'subscription',
      })
      .returning();
    await db.insert(schema.cliInvocations).values({
      taskId: task!.id,
      taskStepId: step!.id,
      cliProviderId: provider!.id,
      mode: 'cli',
      prompt: 'fixture',
      startedAt: new Date('2026-11-05T10:00:00Z'),
      endedAt: new Date('2026-11-05T10:00:01Z'),
      tokenUsage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, totalTokens: 140 },
      modelIdentity: {
        source: 'gemini-stats',
        requested: null,
        served: 'gemini-3-pro',
        billed: ['gemini-3-pro'],
        match: 'unknown',
      },
    });
    await db.delete(schema.cliProviders).where(eq(schema.cliProviders.id, provider!.id));
    const { configService } = await import('@haive/shared');
    vi.spyOn(configService, 'get').mockResolvedValue(null);
    const { default: createStatsRoutes } = await import('@haive/module-statistics/routes');
    const statsApp = new Hono<AppEnv>();
    statsApp.use('*', async (c, next) => {
      c.set('userId', owner);
      c.set('userRole', 'user');
      await next();
    });
    statsApp.route('/stats', createStatsRoutes({ db }));
    const get = async <T>(endpoint: string): Promise<T> => {
      const res = await statsApp.request(
        `/stats/${endpoint}?from=2026-11-01T00:00:00Z&to=2026-11-10T00:00:00Z&timeZone=UTC`,
      );
      expect(res.status).toBe(200);
      return res.json() as Promise<T>;
    };
    const summary = await get<{ tokens: { totalTokens: number } }>('summary');
    const timeline = await get<{ days: { totalTokens: number }[] }>('timeline');
    const steps = await get<{ rows: { tokens: { totalTokens: number } }[] }>('steps');
    expect(summary.tokens.totalTokens).toBe(110);
    expect
      .soft(timeline.days.reduce((n: number, d: { totalTokens: number }) => n + d.totalTokens, 0))
      .toBe(110);
    expect
      .soft(
        steps.rows.reduce(
          (n: number, s: { tokens: { totalTokens: number } }) => n + s.tokens.totalTokens,
          0,
        ),
      )
      .toBe(110);
  });
  it('snapshots defaults, omission, per-task overrides and explicit off in the inserting statement', async () => {
    const create = async (budget?: { tokenLimit: number | null; costLimitUsd: string | null }) =>
      (
        await db
          .insert(schema.tasks)
          .values({
            userId: owner,
            type: 'workflow',
            title: 'snapshot',
            ...snapshot(owner, budget),
          })
          .returning()
      )[0]!;
    const off = await create();
    expect([off.budgetTokenLimit, off.budgetCostLimitUsd]).toEqual([null, null]);
    await db
      .insert(schema.userTaskBudgetSettings)
      .values({ userId: owner, tokenLimit: 80, costLimitUsd: '1.2345' });
    const inherited = await create();
    expect([inherited.budgetTokenLimit, inherited.budgetCostLimitUsd]).toEqual([80, '1.2345']);
    const override = await create({ tokenLimit: 10, costLimitUsd: null });
    expect([override.budgetTokenLimit, override.budgetCostLimitUsd]).toEqual([10, null]);
    const explicitOff = await create({ tokenLimit: null, costLimitUsd: null });
    expect([explicitOff.budgetTokenLimit, explicitOff.budgetCostLimitUsd]).toEqual([null, null]);
    await db
      .update(schema.userTaskBudgetSettings)
      .set({ tokenLimit: 90 })
      .where(eq(schema.userTaskBudgetSettings.userId, owner));
    expect(
      (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, inherited.id) }))!
        .budgetTokenLimit,
    ).toBe(80);
  });
  it('counts superseded, summary, mining and refuter runs, with honest missing and unpriced coverage', async () => {
    const [task] = await db
      .insert(schema.tasks)
      .values({ userId: owner, type: 'workflow', title: 'accounting' })
      .returning();
    const [step] = await db
      .insert(schema.taskSteps)
      .values({ taskId: task!.id, stepId: '08c-code-review', stepIndex: 8.3, title: 'review' })
      .returning();
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({ userId: owner, name: 'codex', label: 'budget fixture', authMode: 'subscription' })
      .returning();
    const usage = { inputTokens: 100, cacheReadTokens: 80, outputTokens: 10, totalTokens: 110 };
    const base = {
      taskId: task!.id,
      cliProviderId: provider!.id,
      prompt: 'fixture',
      startedAt: new Date(),
      endedAt: new Date(),
      tokenUsage: usage,
      mode: 'cli' as const,
    };
    const price = (costUsd: number, billable: boolean) => ({
      costUsd,
      billable,
      source: 'computed' as const,
    });
    // Every recorded attempt counts, even without attribution. A separate task never does.
    await db.insert(schema.cliInvocations).values([
      { ...base, supersededAt: new Date(), cost: price(0.1, true) },
      { ...base, taskStepId: null, summaryForStepId: step!.id, cost: price(0.2, false) },
      { ...base, mode: 'agent_mining', agentTitle: 'refuter', cost: price(0, false) },
      {
        ...base,
        mode: 'subagent_emulated',
        agentTitle: 'sub-agent',
        cost: price(0.00000001, true),
      },
      { ...base, tokenUsage: null, cost: null },
      { ...base, cost: null },
      { ...base, cost: { source: 'none', billable: false, costUsd: 0 } },
      {
        ...base,
        endedAt: null,
        tokenUsage: { inputTokens: 5, outputTokens: null, totalTokens: 5 },
        cost: null,
      },
      { ...base, startedAt: null, endedAt: null, tokenUsage: null, cost: null },
      { ...base, startedAt: null, tokenUsage: null, cost: null },
    ] as (typeof schema.cliInvocations.$inferInsert)[]);
    const other = (
      await db
        .insert(schema.tasks)
        .values({ userId: owner, type: 'workflow', title: 'other' })
        .returning()
    )[0]!;
    await db.insert(schema.cliInvocations).values({
      ...base,
      taskId: other.id,
      cost: price(999, true),
    } as typeof schema.cliInvocations.$inferInsert);
    const result = await loadUsage(db, task!.id);
    expect(result).toMatchObject({
      totalTokens: 665,
      realCostUsd: '0.10000001',
      notionalCostUsd: '0.2',
      costUsd: '0.30000001',
      usageMissing: 1,
      unpriced: 2,
      inFlightCount: 1,
      outputUnknownCount: 0,
      partial: true,
    });
    // Snapshot money survives provider deletion. Token convention loss is disclosed.
    await db.delete(schema.cliProviders).where(eq(schema.cliProviders.id, provider!.id));
    expect(await loadUsage(db, task!.id)).toMatchObject({
      totalTokens: 665,
      costUsd: '0.30000001',
      unknownProviderCount: 7,
      partial: true,
    });
    expect(await loadUsage(db, other.id)).toMatchObject({ usageMissing: 0, unpriced: 0 });
  });

  it('counts a running invocation only as in-flight without marking coverage partial', async () => {
    const [task] = await db
      .insert(schema.tasks)
      .values({ userId: owner, type: 'workflow', title: 'running' })
      .returning();
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({ userId: owner, name: 'codex', label: 'running fixture', authMode: 'subscription' })
      .returning();
    const [invocation] = await db
      .insert(schema.cliInvocations)
      .values({
        taskId: task!.id,
        cliProviderId: provider!.id,
        mode: 'cli',
        prompt: 'fixture',
        startedAt: new Date(),
        endedAt: null,
        cost: null,
        tokenUsage: { inputTokens: 5, outputTokens: null, totalTokens: 5 },
      })
      .returning();
    const expected = {
      inFlightCount: 1,
      usageMissing: 0,
      unpriced: 0,
      outputUnknownCount: 0,
      partial: false,
    };
    expect(await loadUsage(db, task!.id)).toMatchObject({ ...expected, totalTokens: 5 });
    await db
      .update(schema.cliInvocations)
      .set({ tokenUsage: null })
      .where(eq(schema.cliInvocations.id, invocation!.id));
    expect(await loadUsage(db, task!.id)).toMatchObject({ ...expected, totalTokens: 0 });
  });

  it('PUT returns stored numeric text matching GET on insert and update', async () => {
    await db
      .delete(schema.userTaskBudgetSettings)
      .where(eq(schema.userTaskBudgetSettings.userId, owner));
    for (const costLimitUsd of ['5', '0.5']) {
      const put = await app.request('/user-settings/task-budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokenLimit: 100, costLimitUsd }),
      });
      expect(put.status).toBe(200);
      const get = await app.request('/user-settings/task-budget');
      expect(get.status).toBe(200);
      const stored = await get.json();
      expect(stored).toEqual({
        tokenLimit: 100,
        costLimitUsd: costLimitUsd === '5' ? '5.0000' : '0.5000',
      });
      expect(await put.json()).toEqual(stored);
    }
  });

  it('distinguishes usable legacy prices and recorded zero from missing pricing', async () => {
    const [task] = await db
      .insert(schema.tasks)
      .values({ userId: owner, type: 'workflow', title: 'legacy prices' })
      .returning();
    const [provider] = await db
      .insert(schema.cliProviders)
      .values({ userId: owner, name: 'claude-code', label: 'legacy fixture', authMode: 'api_key' })
      .returning();
    const base = {
      taskId: task!.id,
      cliProviderId: provider!.id,
      mode: 'cli' as const,
      prompt: 'fixture',
      startedAt: new Date(),
      endedAt: new Date(),
    };
    await db.insert(schema.cliInvocations).values([
      {
        ...base,
        tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, costUsd: 0.125 },
      },
      { ...base, tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, costUsd: 0 } },
      { ...base, tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      // Missing usage adds nothing even if a stray cost snapshot exists.
      { ...base, tokenUsage: null, cost: { source: 'computed', billable: true, costUsd: 99 } },
    ] as (typeof schema.cliInvocations.$inferInsert)[]);
    expect(await loadUsage(db, task!.id)).toMatchObject({
      totalTokens: 36,
      costUsd: '0.125',
      unpriced: 1,
      usageMissing: 1,
      partial: true,
    });
  });
});
