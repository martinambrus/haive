import { unknownDelivery } from '@haive/shared/delivered-size';
import { schema, type Database } from '@haive/database';
import { HttpError, type AppEnv } from '@haive/shared/module-host';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import createStatsRoutes from '../src/routes.js';

const owner = '00000000-0000-4000-8000-000000000001';
const repo = '00000000-0000-4000-8000-000000000002';
function fixture(role = 'user', events: unknown[] = []) {
  const queries: { columns?: Record<string, unknown>; table?: unknown; where?: SQL }[] = [];
  const db = {
    select: (columns: Record<string, unknown>) => {
      const query: (typeof queries)[number] = { columns };
      queries.push(query);
      const chain: unknown = new Proxy(
        {},
        {
          get: (_, key) =>
            key === 'then'
              ? (resolve: (v: unknown[]) => void) => resolve(events)
              : (...args: unknown[]) => {
                  if (key === 'from') query.table = args[0];
                  if (key === 'where') query.where = args[0] as SQL;
                  return chain;
                },
        },
      );
      return chain;
    },
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', owner);
    c.set('userRole', role as 'user');
    await next();
  });
  app.onError((err, c) =>
    c.json({ error: err.message }, err instanceof HttpError ? (err.status as 400) : 500),
  );
  app.route('/m/statistics', createStatsRoutes({ db: db as unknown as Database }));
  return { app, queries };
}
it('scopes batched events by owner, repository and task class without premature time/provider filtering', async () => {
  const { app, queries } = fixture();
  const res = await app.request(
    `/m/statistics/change-size?from=2027-01-01&to=2027-02-01&repositoryId=${repo}&taskClass=work&cliProviderId=${owner}`,
  );
  expect(res.status).toBe(200);
  const q = queries.find((q) => q.table === schema.taskEvents)!;
  expect(q.columns).toMatchObject({ createdAt: schema.taskEvents.createdAt });
  const rendered = new PgDialect().sqlToQuery(q.where!);
  expect(rendered.params).toEqual(
    expect.arrayContaining([
      owner,
      repo,
      'change_size.delivered',
      'change_size.delivery_invalidated',
      'change_size.delivery_reverted',
    ]),
  );
  expect(rendered.sql).toContain('"tasks"."type"');
  expect(rendered.sql).not.toContain('"created_at"');
  expect(rendered.sql).not.toContain('"cli_invocations"');
  expect(await res.json()).toMatchObject({
    panels: [],
    label: 'Unpaired: different tasks',
    range: { from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z' },
  });
});
it('refuses non-admin install scope and allows admin', async () => {
  const user = fixture();
  expect((await user.app.request('/m/statistics/change-size?allUsers=true')).status).toBe(403);
  expect(user.queries).toHaveLength(0);
  expect(
    (await fixture('admin').app.request('/m/statistics/change-size?allUsers=true')).status,
  ).toBe(200);
});

it('applies the accepted instant window and provider facet to complete snapshots', async () => {
  const size = { added: 2, deleted: 0, net: 2, churn: 2, structuralChurn: 0, approximate: false };
  const writer = {
    invocationId: 'i',
    taskStepId: 's',
    stepId: '07',
    generation: 0,
    round: 0,
    issueId: null,
    role: 'implementation',
    providerId: owner,
    cliName: 'codex',
    served: 'model',
    identitySource: 'reported',
    identityMatch: 'exact',
  };
  const event = (id: string, acceptedAt: string, providerId = owner) => ({
    id,
    taskId: id,
    eventType: 'change_size.delivered',
    payload: {
      ...unknownDelivery(
        { taskId: id, taskStepId: 's', generation: 0, round: 0 },
        'accepted_clean_tree',
        'a'.repeat(40),
      ),
      terminal: true,
      accepted: true,
      acceptedAt,
      counterVersion: 1,
      runtimeVersion: '0.27.3',
      grammarPackageVersion: '0.3.1',
      partial: false,
      measurement: {
        state: 'measured',
        result: {
          version: 1,
          files: [{ path: 'a.ts', size }],
          touched: ['a.ts'],
          excluded: [],
          total: { ...size, nullFiles: 0 },
        },
      },
      writers: [{ ...writer, providerId }],
    },
  });
  const mixed = event('mixed', '2027-01-15T00:00:00Z');
  mixed.payload.writers.push({ ...writer, providerId: repo, served: 'other' });
  const { app } = fixture('user', [
    event('start', '2027-01-01T00:00:00Z'),
    event('end', '2027-02-01T00:00:00Z'),
    event('before', '2026-12-31T23:59:59Z'),
    event('other-provider', '2027-01-15T00:00:00Z', repo),
    mixed,
  ]);
  const res = await app.request(
    `/m/statistics/change-size?from=2027-01-01&to=2027-02-01&cliProviderId=${owner}`,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { panels: { rows: { attribution: string; n: number }[] }[] };
  expect(body.panels[0]!.rows.map((r) => [r.attribution, r.n]).sort()).toEqual([
    ['mixed', 1],
    ['pure', 1],
  ]);
});
it('returns query validation errors before reading events', async () => {
  const { app, queries } = fixture();
  expect((await app.request('/m/statistics/change-size?repositoryId=bad')).status).toBe(400);
  expect(queries).toHaveLength(0);
});
