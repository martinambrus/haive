import { configService } from '@haive/shared';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import type { AppEnv } from '@haive/shared/module-host';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import createStatsRoutes, { DEEP_SCAN_REVIEWER_PREFIX } from '../src/routes.js';

it('keeps the deep-analysis reviewer prefix literal in LIKE patterns', () => {
  expect(DEEP_SCAN_REVIEWER_PREFIX).toBe('deep-scan:');
  expect(DEEP_SCAN_REVIEWER_PREFIX).not.toMatch(/[_%\\]/);
});

it('excludes deep-scan findings from totals and all four quality groupings', async () => {
  const queries: Array<{ fields: Record<string, unknown>; table?: unknown; where?: SQL }> = [];
  const db = {
    select: (fields: Record<string, unknown>) => {
      const query: (typeof queries)[number] = { fields };
      queries.push(query);
      const chain: unknown = new Proxy(
        {},
        {
          get: (_, key) => {
            if (key === 'then') return (resolve: (rows: []) => void) => resolve([]);
            return (...args: unknown[]) => {
              if (key === 'from') query.table = args[0];
              if (key === 'where') query.where = args[0] as SQL;
              return chain;
            };
          },
        },
      );
      return chain;
    },
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', '00000000-0000-4000-8000-0000000000a1');
    c.set('userRole', 'user');
    await next();
  });
  app.route('/m/statistics', createStatsRoutes({ db: db as unknown as Database }));
  const res = await app.request('/m/statistics/quality?from=2026-10-31&to=2026-11-02');
  expect(res.status).toBe(200);
  const findings = queries.filter((query) => query.table === schema.reviewFindings);
  expect(findings.map(({ fields }) => Object.keys(fields))).toEqual([
    ['findings', 'blocking', 'recurring', 'tasks'],
    ['key', 'n'],
    ['key', 'n'],
    ['reviewerId', 'n', 'refuted', 'blocking'],
    ['key', 'n'],
  ]);
  for (const [index, query] of findings.entries()) {
    const rendered = new PgDialect().sqlToQuery(query.where!);
    expect
      .soft(rendered.sql, `aggregate ${index}`)
      .toMatch(/"review_findings"\."reviewer_id" not like \$\d+/);
    expect.soft(rendered.params, `aggregate ${index}`).toContain('deep-scan:%');
  }
});

it('counts outcome events in the scoped window only while collection is on', async () => {
  const user = '00000000-0000-4000-8000-0000000000a1';
  const repo = '00000000-0000-4000-8000-0000000000a2';
  const queries: string[] = [];
  const db = drizzle(async (sql, params) => {
    if (!params.includes('outcome.merged')) return { rows: [] };
    expect(params).toEqual(
      expect.arrayContaining([user, repo, 'outcome.closed_unmerged', 'outcome.reverted']),
    );
    queries.push(sql);
    return { rows: [[7, 3, 1]] };
  });
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', user);
    c.set('userRole', 'user');
    await next();
  });
  app.route('/m/statistics', createStatsRoutes({ db: db as unknown as Database }));
  const read = async () => (await app.request('/m/statistics/quality?repositoryId=' + repo)).json();
  const flag = vi.spyOn(configService, 'getFresh').mockResolvedValue(null);
  try {
    expect(await read()).not.toHaveProperty('outcomes');
    expect(queries).toHaveLength(0);
    flag.mockResolvedValue('true');
    expect(await read()).toMatchObject({ outcomes: { merged: 7, closedUnmerged: 3, reverted: 1 } });
    expect(queries[0]).toContain('not exists');
    expect(queries[0]).toContain(`successor.payload->>'supersedes' = "task_events"."id"::text`);
    expect(queries[0]).toContain('"task_events"."created_at" >=');
    expect(queries[0]).toContain('"task_events"."created_at" <');
  } finally {
    flag.mockRestore();
  }
});
