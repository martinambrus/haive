import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  defaultWindow: null as string | null,
  deletedProvider: false,
  providerOutput: { outputTokens: 200 as number | null, outputUnknownRuns: 0 },
  timelineOutput: null as Array<{
    reportedOutputTokens: number | null;
    outputUnknown: boolean;
  }> | null,
  stepTokenRows: null as Array<Record<string, unknown>> | null,
}));

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  configService: {
    get: async () => null,
    getFresh: async () => (h.defaultWindow === null ? null : JSON.stringify(h.defaultWindow)),
  },
}));

import { Hono } from 'hono';
import type { Database } from '@haive/database';
import { moduleManifestSchema, widgetResponseSchema } from '@haive/shared/modularity';
import type { AppEnv } from '@haive/shared/module-host';
import manifest from '../src/manifest.js';
import createStatsRoutes from '../src/routes.js';

const DAY_MS = 86_400_000;

function fakeDb(): Database {
  const day = (n: number) => new Date(Date.now() - n * DAY_MS);
  const rowsFor = (keys: string[]): unknown[] => {
    const has = (...k: string[]) => k.every((key) => keys.includes(key));
    if (has('stepId', 'taskCount')) {
      return h.stepTokenRows
        ? [
            {
              stepId: 's1',
              invocations: 3,
              agentMs: 1000,
              realUsd: 0,
              notionalUsd: 0,
              unpricedInvocations: 2,
              taskCount: 1,
            },
          ]
        : [];
    }
    if (has('stepId', 'provider', 'inputTokens')) return h.stepTokenRows ?? [];
    if (has('realUsd', 'unpricedInvocations')) {
      return [{ realUsd: 3.5, notionalUsd: 40.25, invocations: 7, unpricedInvocations: 1 }];
    }
    if (has('provider', 'authMode')) {
      return [
        {
          provider: h.deletedProvider ? null : 'claude-code',
          authMode: h.deletedProvider ? null : 'subscription',
          invocations: 7,
          inputTokens: 1000,
          outputTokens: h.providerOutput.outputTokens,
          outputUnknownRuns: h.providerOutput.outputUnknownRuns,
          cacheReadTokens: 5000,
          cacheCreationTokens: 300,
          costUsd: 3.5,
          notionalCostUsd: 40.25,
          costSources: ['reported'],
          unpricedInvocations: 1,
        },
      ];
    }
    if (has('estimatedTimeHours')) {
      return [1, 2, 3].map((n) => ({
        id: `t${n}`,
        completedAt: day(n),
        estimatedTimeHours: null,
        aiEstimatedTimeHours: null,
      }));
    }
    if (has('id', 'completedAt')) return [{ id: 'p1', completedAt: day(40) }];
    if (has('startedAt', 'provider', 'realUsd')) {
      const outputs = h.timelineOutput ?? [
        { reportedOutputTokens: 5, outputUnknown: false },
        { reportedOutputTokens: 5, outputUnknown: false },
      ];
      return outputs.map((o, i) => ({
        startedAt: day(h.timelineOutput ? 1 : i + 1),
        endedAt: new Date(day(h.timelineOutput ? 1 : i + 1).getTime() + 60_000),
        provider: 'claude-code',
        realUsd: 1,
        notionalUsd: 2,
        inputTokens: 10,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        apiMs: 30_000,
        ...o,
      }));
    }
    if (has('start', 'end')) return [{ start: day(1), end: new Date(day(1).getTime() + 60_000) }];
    if (has('at')) return [{ at: day(1) }, { at: day(1) }, { at: day(2) }];
    if (has('n')) return [{ n: 2 }];
    return [];
  };
  const chain = (keys: string[]): unknown =>
    new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === 'then'
            ? (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
                Promise.resolve(rowsFor(keys)).then(res, rej)
            : () => chain(keys),
      },
    );
  // The provider rollup ranks unknown-tier rows in a CTE; `with` hands back this fake.
  return {
    select: (fields?: object) => chain(Object.keys(fields ?? {})),
    $with: () => ({ as: () => ({}) }),
    with() {
      return this;
    },
  } as unknown as Database;
}

function buildApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', '00000000-0000-4000-8000-0000000000a1');
    c.set('userRole', 'user');
    await next();
  });
  app.route('/m/statistics', createStatsRoutes({ db: fakeDb() }));
  return app;
}

const get = async (app: Hono<AppEnv>, path: string) => {
  const res = await app.request(path);
  expect(res.status).toBe(200);
  return res.json() as Promise<Record<string, any>>;
};

const KPI = {
  completed: '/m/statistics/overview/kpi/tasks-completed',
  spend: '/m/statistics/overview/kpi/spend',
  tokens: '/m/statistics/overview/kpi/tokens',
};

describe('statistics overview page', () => {
  beforeEach(() => {
    h.defaultWindow = null;
    h.deletedProvider = false;
    h.providerOutput = { outputTokens: 200, outputUnknownRuns: 0 };
    h.timelineOutput = null;
    h.stepTokenRows = null;
  });

  const page = () => moduleManifestSchema.parse(manifest).pages?.overview;

  it('is declared as a page whose endpoint widgets all resolve to mounted routes', async () => {
    const overview = page();
    expect(overview?.title).toBe('Overview');
    const endpointWidgets = (overview?.widgets ?? []).flatMap((w) =>
      'endpoint' in w && w.endpoint !== undefined ? [w] : [],
    );
    expect(endpointWidgets.map((w) => w.type).sort()).toEqual(['chart', 'kpi', 'kpi', 'kpi']);
    const app = buildApp();
    for (const w of endpointWidgets) {
      const body = await get(app, w.endpoint!);
      expect(() => widgetResponseSchema(w.type as 'kpi' | 'chart').parse(body)).not.toThrow();
    }
  });

  it('serves KPI values equal to the same figures on /summary', async () => {
    const app = buildApp();
    const summary = await get(app, '/m/statistics/summary');
    expect((await get(app, KPI.completed)).value).toBe(summary.tasks.completed);
    expect((await get(app, KPI.spend)).value).toBe(summary.spend.notionalUsd);
    expect((await get(app, KPI.tokens)).value).toBe(summary.tokens.totalTokens);
    expect(summary.tasks.completed).toBe(3);
    expect(summary.tokens.totalTokens).toBeGreaterThan(0);
  });

  it('reconciles the deleted provider row with /summary spend and tokens', async () => {
    h.deletedProvider = true;
    const { spend, tokens } = await get(buildApp(), '/m/statistics/summary');
    expect(spend.byProvider).toMatchObject([
      {
        provider: 'No provider (deleted or never dispatched)',
        costUsd: spend.realUsd,
        notionalCostUsd: spend.notionalUsd,
        invocations: spend.invocations,
        tokens,
      },
    ]);
    expect(tokens.totalTokens).toBe(6500);
  });

  it('includes deleted providers in the step token totals', async () => {
    h.stepTokenRows = [
      {
        stepId: 's1',
        provider: null,
        inputTokens: 10,
        outputTokens: null,
        outputUnknownRuns: 3,
        cacheReadTokens: 5,
        cacheCreationTokens: 1,
      },
    ];
    const { rows } = await get(buildApp(), '/m/statistics/steps');
    expect(rows[0].tokens).toMatchObject({
      totalTokens: 16,
      outputTokens: null,
      outputUnknownRuns: 3,
    });
  });

  it('charts the same daily series /timeline serves', async () => {
    const app = buildApp();
    const activity = await get(app, '/m/statistics/overview/activity');
    const timeline = await get(app, '/m/statistics/timeline');
    expect(activity.data.length).toBeGreaterThan(0);
    const tl = new Map(timeline.days.map((d: any) => [d.bucket, d]));
    for (const row of activity.data) {
      const day: any = tl.get(row.day);
      expect(day).toBeDefined();
      expect(row.tasksStarted).toBe(day.tasksStarted);
      expect(row.tasksCompleted).toBe(day.tasksCompleted);
    }
  });

  it.each([
    [null, 30],
    ['7d', 7],
    ['1y', 365],
  ])('windows the chart on the defaultWindow setting (%s)', async (setting, days) => {
    h.defaultWindow = setting;
    const { data } = await get(buildApp(), '/m/statistics/overview/activity');
    expect(data.length).toBeGreaterThanOrEqual(days);
    expect(data.length).toBeLessThanOrEqual(days + 2);
  });

  describe('an output the CLI never reported', () => {
    it('keeps a day with one unknown and one known run at the known sum and counts the unknown', async () => {
      h.timelineOutput = [
        { reportedOutputTokens: null, outputUnknown: true },
        { reportedOutputTokens: 7, outputUnknown: false },
      ];
      const { days } = await get(buildApp(), '/m/statistics/timeline');
      const busy = days.find((d: any) => d.invocations === 2);
      expect(busy.outputTokens).toBe(7);
      expect(busy.outputUnknownRuns).toBe(1);
      const quiet = days.find((d: any) => d.invocations === 0);
      expect(quiet.outputTokens).toBe(0);
      expect(quiet.outputUnknownRuns).toBe(0);
    });

    it('reports a day whose only run is unknown as null output', async () => {
      h.timelineOutput = [{ reportedOutputTokens: null, outputUnknown: true }];
      const { days } = await get(buildApp(), '/m/statistics/timeline');
      const day = days.find((d: any) => d.invocations === 1);
      expect(day.outputTokens).toBeNull();
      expect(day.outputUnknownRuns).toBe(1);
      expect(day.totalTokens).toBe(10);
    });

    it('carries the provider counts through /summary', async () => {
      h.providerOutput = { outputTokens: null, outputUnknownRuns: 2 };
      const summary = await get(buildApp(), '/m/statistics/summary');
      expect(summary.tokens.outputTokens).toBeNull();
      expect(summary.tokens.outputUnknownRuns).toBe(2);
      expect(summary.spend.byProvider[0].outputTokens).toBeNull();
      expect(summary.spend.byProvider[0].outputUnknownRuns).toBe(2);
    });

    it('marks the tokens KPI as a lower bound only when runs are unknown', async () => {
      h.providerOutput = { outputTokens: null, outputUnknownRuns: 2 };
      const app = buildApp();
      const summary = await get(app, '/m/statistics/summary');
      const unknownBody = await get(app, KPI.tokens);
      expect(unknownBody.unit).toBe('at least');
      expect(unknownBody.value).toBe(summary.tokens.totalTokens);
      expect(() => widgetResponseSchema('kpi').parse(unknownBody)).not.toThrow();

      h.providerOutput = { outputTokens: 200, outputUnknownRuns: 0 };
      const knownBody = await get(app, KPI.tokens);
      expect('unit' in knownBody).toBe(false);
      expect(() => widgetResponseSchema('kpi').parse(knownBody)).not.toThrow();
    });

    it('carries the counts through /steps', async () => {
      h.stepTokenRows = [
        {
          stepId: 's1',
          provider: 'claude-code',
          inputTokens: 10,
          outputTokens: null,
          outputUnknownRuns: 2,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
        {
          stepId: 's1',
          provider: 'codex',
          inputTokens: 10,
          outputTokens: 30,
          outputUnknownRuns: 1,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      ];
      const { rows } = await get(buildApp(), '/m/statistics/steps');
      expect(rows[0].tokens.outputTokens).toBe(30);
      expect(rows[0].tokens.outputUnknownRuns).toBe(3);
      h.stepTokenRows = [{ ...h.stepTokenRows[0] }];
      const only = await get(buildApp(), '/m/statistics/steps');
      expect(only.rows[0].tokens.outputTokens).toBeNull();
      expect(only.rows[0].tokens.outputUnknownRuns).toBe(2);
    });
  });
});
