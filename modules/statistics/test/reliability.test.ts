import type { Database } from '@haive/database';
import type { AppEnv } from '@haive/shared/module-host';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import createStatsRoutes from '../src/routes.js';

/** The fields of the first select the route makes over the invocations. */
async function invocationSelect(): Promise<Record<string, SQL>> {
  const selected: Record<string, SQL>[] = [];
  const chain: unknown = new Proxy(
    {},
    {
      get: (_, key) =>
        key === 'then' ? (resolve: (rows: []) => void) => resolve([]) : () => chain,
    },
  );
  const db = {
    select: (fields: Record<string, SQL>) => {
      selected.push(fields);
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
  const res = await app.request('/m/statistics/reliability?from=2026-10-31&to=2026-11-02');
  expect(res.status).toBe(200);
  return selected.find((fields) => 'identityKnown' in fields)!;
}

it('counts as comparable only the runs whose requested and served models are both known', async () => {
  const fields = await invocationSelect();
  const render = (field: SQL) => new PgDialect().sqlToQuery(field).sql;
  expect(render(fields.identityKnown!)).toContain(`->> 'match' in ('exact', 'differs')`);
  expect(render(fields.identityDiffers!)).toContain(`->> 'match' = 'differs')::int`);
});
