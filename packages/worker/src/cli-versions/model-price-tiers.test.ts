import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CLI_PROVIDER_LIST, configService, trimOpenRouterModels } from '@haive/shared';
import * as ollama from './ollama-model-prices.js';
import { refreshOpenRouterModels } from './openrouter-models.js';
import { refreshModelPrices } from './model-prices.js';
import { resolveInvocationCost } from '../queues/cli-exec/invocation-cost.js';

import modalities from '../../../shared/test/fixtures/pricing/litellm-modalities.json' with { type: 'json' };

const base = {
  inputRate: 1,
  outputRate: 2,
  cacheReadRate: null,
  cacheWriteRate: null,
  cacheWrite1hRate: null,
};
const raw = {
  mode: 'chat',
  litellm_provider: 'openai',
  input_cost_per_token: 1,
  output_cost_per_token: 2,
};
let feed: unknown;
let fake: ReturnType<typeof createFakeDb>;
let db: Database;
beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockImplementation(
    async (_key, fallback) => fallback ?? true,
  );
  feed = { x: raw };
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () => ({ ok: true, json: async () => feed }) as Response,
  );
  fake = createFakeDb({
    cliPricingSync: schema.cliPricingSync,
    cliModelPrices: schema.cliModelPrices,
    openrouterModelCache: schema.openrouterModelCache,
    cliProviders: schema.cliProviders,
  });
  db = fake.db as unknown as Database;
  for (const p of CLI_PROVIDER_LIST)
    fake.insert(schema.cliPricingSync, {
      name: p.name,
      autoUpdateEnabled: p.name === 'codex',
      preferredFeed: null,
    });
});
afterEach(() => vi.restoreAllMocks());
async function live() {
  return (await fake.db.select().from(schema.cliModelPrices)).filter((r) => r.effectiveTo === null);
}
async function cost(providerName = 'codex') {
  return resolveInvocationCost(db, {
    cliProviderId: null,
    providerName,
    modelIdentity: { requested: 'x', served: 'x', billed: [], source: 'configured' } as never,
    tokenUsage: { inputTokens: 1, outputTokens: 1 } as never,
  });
}

describe('tier refresh lifecycle', () => {
  it('locks before reading live rows and guards closure when two refreshes overlap', async () => {
    await refreshModelPrices(db);
    feed = { x: { ...raw, tiered_pricing: [] } };
    const statements: string[] = [];
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation((fn) =>
      transaction(async (tx) => {
        const execute = tx.execute.bind(tx);
        vi.spyOn(tx, 'execute').mockImplementation((query) => {
          statements.push(new PgDialect().sqlToQuery(query as never).sql);
          return execute(query);
        });
        const update = tx.update.bind(tx);
        vi.spyOn(tx, 'update').mockImplementation((table) => {
          const builder = update(table);
          const set = builder.set.bind(builder);
          vi.spyOn(builder, 'set').mockImplementation((value) => {
            const changed = set(value);
            const where = changed.where.bind(changed);
            vi.spyOn(changed, 'where').mockImplementation((condition) => {
              expect(new PgDialect().sqlToQuery(condition!).sql).toContain(
                '"effective_to" is null',
              );
              return where(condition);
            });
            return changed;
          });
          return builder;
        });
        return fn(
          new Proxy(tx, {
            get(target, key, receiver) {
              if (key === 'select')
                expect(statements.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(true);
              return Reflect.get(target, key, receiver);
            },
          }),
        );
      }),
    );
    await Promise.all([refreshModelPrices(db), refreshModelPrices(db)]);
    expect(statements.filter((q) => q.includes('pg_advisory_xact_lock'))).toHaveLength(2);
    expect(await fake.db.select().from(schema.cliModelPrices)).toHaveLength(2);
    expect(await live()).toMatchObject([{ rates: { pricingState: 'unsupported' } }]);
  });
  it.each(['55P03', '23505'])(
    'returns a safe failed result when the price transaction fails with SQLSTATE %s',
    async (code) => {
      await refreshModelPrices(db);
      const before = await fake.db.select().from(schema.cliModelPrices);
      const syncBefore = await fake.db.select().from(schema.cliPricingSync);
      const error = Object.assign(new Error('bound values must stay private'), {
        query: 'UPDATE cli_model_prices SET rates = $1',
        params: ['private-value'],
        cause: Object.assign(new Error('driver detail must stay private'), { code }),
      });
      vi.spyOn(db, 'transaction').mockRejectedValueOnce(error);
      feed = { x: { ...raw, input_cost_per_token: 3 } };
      const result = await refreshModelPrices(db);
      expect(result).toMatchObject({
        ok: false,
        refreshed: [],
        errors: [
          {
            name: 'price:database',
            error:
              code === '55P03' ? 'Model price refresh lock timed out' : 'Database operation failed',
          },
        ],
      });
      expect(JSON.stringify(result)).not.toMatch(/private|UPDATE/);
      expect(await fake.db.select().from(schema.cliModelPrices)).toEqual(before);
      expect(await fake.db.select().from(schema.cliPricingSync)).toEqual(syncBefore);
    },
  );
  it('leaves untiered rows alone, replaces tiered rows once, then stops writing', async () => {
    for (const [modelKey, tiers] of [
      ['x', undefined],
      ['empty', []],
      ['null', null],
    ] as const)
      fake.insert(schema.cliModelPrices, {
        provider: 'codex',
        modelKey,
        source: 'litellm',
        rates: { ...base, ...(tiers === undefined ? {} : { tiers }) },
        effectiveTo: null,
      });
    feed = { x: raw, empty: raw, null: raw };
    await refreshModelPrices(db);
    expect(await fake.db.select().from(schema.cliModelPrices)).toHaveLength(3);
    feed = { x: { ...raw, input_cost_per_token_above_1k_tokens: 5 }, empty: raw, null: raw };
    await refreshModelPrices(db);
    const rows = await fake.db.select().from(schema.cliModelPrices);
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.effectiveTo !== null)).toHaveLength(1);
    await refreshModelPrices(db);
    expect(await fake.db.select().from(schema.cliModelPrices)).toHaveLength(4);
  });
  it.each([{ tiered_pricing: [] }, { input_cost_per_token_above_unknown: 5 }])(
    'replaces stale prices with unsupported markers and recovers (%j)',
    async (extra) => {
      expect((await refreshModelPrices(db)).ok).toBe(true);
      expect(await cost()).toMatchObject({ source: 'computed' });
      const snapshot = await cost();
      feed = { x: { ...raw, ...extra } };
      const result = await refreshModelPrices(db);
      expect(result.errors).toEqual([{ name: 'price:codex', error: expect.stringContaining('x') }]);
      expect((await live())[0]!.rates).toMatchObject({ pricingState: 'unsupported' });
      expect(await cost()).toMatchObject({ source: 'none', billable: false });
      expect(snapshot).toMatchObject({ source: 'computed' });
      const historyLength = (await fake.db.select().from(schema.cliModelPrices)).length;
      await refreshModelPrices(db);
      expect(await fake.db.select().from(schema.cliModelPrices)).toHaveLength(historyLength);
      expect(
        await fake.db.query.cliPricingSync!.findFirst({
          where: eq(schema.cliPricingSync.name, 'codex'),
        }),
      ).toMatchObject({ fetchError: expect.stringContaining('x') });
      feed = { x: raw };
      expect((await refreshModelPrices(db)).ok).toBe(true);
      expect((await live())[0]!.rates).not.toHaveProperty('pricingState');
      expect(await cost()).toMatchObject({ source: 'computed' });
    },
  );
  it('keeps last-good on a whole-feed failure', async () => {
    await refreshModelPrices(db);
    vi.mocked(fetch).mockRejectedValue(new Error('network unavailable'));
    expect((await refreshModelPrices(db)).ok).toBe(false);
    expect(await cost()).toMatchObject({ source: 'computed' });
    expect(await fake.db.select().from(schema.cliModelPrices)).toHaveLength(1);
  });
  it('rolls back the close when replacing the price fails', async () => {
    await refreshModelPrices(db);
    feed = { x: { ...raw, tiered_pricing: [] } };
    fake.hooks.beforeInsert = (table) => {
      if (table === schema.cliModelPrices) throw new Error('insert failed');
    };
    expect(await refreshModelPrices(db)).toMatchObject({
      ok: false,
      refreshed: [],
      errors: expect.arrayContaining([{ name: 'price:database', error: 'insert failed' }]),
    });
    expect(await cost()).toMatchObject({ source: 'computed' });
    expect(await fake.db.select().from(schema.cliModelPrices)).toHaveLength(1);
  });
  it('counts known OpenRouter time windows without errors and restores supported tiers', async () => {
    await fake.db
      .update(schema.cliPricingSync)
      .set({ autoUpdateEnabled: true })
      .where(eq(schema.cliPricingSync.name, 'openrouter'));
    const cache = async (overrides: unknown[]) => {
      const models = trimOpenRouterModels({
        data: [{ id: 'x', pricing: { prompt: '1', completion: '2', overrides } }],
      });
      await fake.db
        .insert(schema.openrouterModelCache)
        .values({ name: 'openrouter', models })
        .onConflictDoUpdate({ target: schema.openrouterModelCache.name, set: { models } });
    };
    await cache([]);
    await refreshModelPrices(db);
    expect(await cost('openrouter')).toMatchObject({ source: 'computed' });
    await cache([{ utc_start: 1, utc_end: 2, prompt: '3' }]);
    const result = await refreshModelPrices(db);
    expect(result).toMatchObject({
      ok: true,
      errors: [],
      unsupported: [{ model: 'x', reason: 'time-window' }],
    });
    expect((await live()).find((r) => r.provider === 'openrouter')!.rates).toMatchObject({
      pricingState: 'unsupported',
    });
    expect(await cost('openrouter')).toMatchObject({ source: 'none', billable: false });
    await cache([{ min_prompt_tokens: 100, prompt: '3' }]);
    await refreshModelPrices(db);
    expect((await live()).find((r) => r.provider === 'openrouter')!.rates).toMatchObject({
      tiers: [{ aboveTokens: 100, inputRate: 3 }],
    });
  });
});

it('retains unsupported catalog metadata and cache on network failure', async () => {
  feed = {
    data: [
      {
        id: 'timed',
        pricing: {
          prompt: '1',
          overrides: [
            { utc_start: 1, utc_end: 2, prompt: '2' },
            { region: 'new', completion: '3' },
          ],
        },
      },
    ],
  };
  const result = await refreshOpenRouterModels(db);
  expect(result).toMatchObject({ ok: true, errors: [] });
  const stored = await fake.db.query.openrouterModelCache!.findFirst();
  expect(stored!.models).toMatchObject([
    { pricingState: 'unsupported', unsupportedOverrideCount: 2 },
  ]);
  vi.mocked(fetch).mockRejectedValue(new Error('gateway unavailable'));
  expect((await refreshOpenRouterModels(db)).ok).toBe(false);
  expect((await fake.db.query.openrouterModelCache!.findFirst())!.models).toEqual(stored!.models);
});

it('syncs live Gemini modality shapes without a price error', async () => {
  await fake.db
    .update(schema.cliPricingSync)
    .set({ autoUpdateEnabled: true })
    .where(eq(schema.cliPricingSync.name, 'gemini'));
  feed = modalities;
  const result = await refreshModelPrices(db);
  expect(result.ok).toBe(true);
  expect(result.errors).toEqual([]);
  expect((await live()).filter((r) => r.provider === 'gemini')).toHaveLength(2);
  for (const row of await live()) expect(row.rates).not.toHaveProperty('pricingState');
});

it('counts known time windows as successful catalog refreshes', async () => {
  feed = {
    data: [
      {
        id: 'timed',
        pricing: { prompt: '1', overrides: [{ utc_start: 1, utc_end: 2, prompt: '2' }] },
      },
    ],
  };
  const result = await refreshOpenRouterModels(db);
  expect(result).toMatchObject({ ok: true, errors: [] });
  expect((await fake.db.query.openrouterModelCache!.findFirst())!.models).toMatchObject([
    { id: 'timed', pricingState: 'unsupported', pricingReason: 'time-window' },
  ]);
});

it('closes an existing negative OpenRouter price with a variable-price marker', async () => {
  await fake.db
    .update(schema.cliPricingSync)
    .set({ autoUpdateEnabled: true })
    .where(eq(schema.cliPricingSync.name, 'openrouter'));
  fake.insert(schema.cliModelPrices, {
    provider: 'openrouter',
    modelKey: 'x',
    source: 'openrouter',
    rates: { ...base, inputRate: -1, outputRate: -1 },
    effectiveTo: null,
  });
  // An old catalog cache can still carry negative prices until its next refresh.
  const [model] = trimOpenRouterModels({ data: [{ id: 'x', pricing: { prompt: '1' } }] });
  fake.insert(schema.openrouterModelCache, {
    name: 'openrouter',
    models: [{ ...model!, promptPrice: -1, completionPrice: -1 }],
  });
  const result = await refreshModelPrices(db);
  expect(result).toMatchObject({
    ok: true,
    errors: [],
    unsupported: [{ model: 'x', reason: 'variable-price' }],
  });
  const rows = (await fake.db.select().from(schema.cliModelPrices)).filter(
    (r) => r.provider === 'openrouter',
  );
  expect(rows).toHaveLength(2);
  expect(rows.filter((r) => r.effectiveTo !== null)).toHaveLength(1);
  expect((await live()).find((r) => r.provider === 'openrouter')!.rates).toMatchObject({
    inputRate: null,
    outputRate: null,
    pricingState: 'unsupported',
    pricingReason: 'variable-price',
  });
  expect(await cost('openrouter')).toMatchObject({ source: 'none' });
});

it('keeps fetch errors scoped to the feed that produced each provider', async () => {
  for (const name of ['openrouter', 'ollama'] as const) {
    await fake.db
      .update(schema.cliPricingSync)
      .set({ autoUpdateEnabled: true, fetchError: 'old outage' })
      .where(eq(schema.cliPricingSync.name, name));
  }
  vi.spyOn(ollama, 'fetchOllamaModelPrices').mockResolvedValue({
    rows: [{ modelKey: 'kimi:cloud', rates: base }],
    errors: [],
  });
  fake.insert(schema.openrouterModelCache, {
    name: 'openrouter',
    models: trimOpenRouterModels({ data: [{ id: 'x', pricing: { prompt: '1' } }] }),
  });
  vi.mocked(fetch).mockRejectedValue(new Error('LiteLLM unavailable'));
  const result = await refreshModelPrices(db);
  expect(result.errors).toEqual([{ name: 'price:codex', error: 'LiteLLM unavailable' }]);
  for (const name of ['openrouter', 'ollama'] as const) {
    expect(
      await fake.db.query.cliPricingSync!.findFirst({
        where: eq(schema.cliPricingSync.name, name),
      }),
    ).toMatchObject({ fetchError: null, priceCount: 1 });
  }
});
it.each([
  { cached: true, recorded: true },
  { cached: false, recorded: true },
  { cached: true, recorded: false },
])(
  'reports a failed OpenRouter catalog fetch instead of marking its rates synced (%j)',
  async ({ cached, recorded }) => {
    const sync = () =>
      fake.db.query.cliPricingSync!.findFirst({
        where: eq(schema.cliPricingSync.name, 'openrouter'),
      });
    const lastGood = cached ? new Date('2026-12-01T00:00:00Z') : null;
    await fake.db
      .update(schema.cliPricingSync)
      .set({ autoUpdateEnabled: true, fetchedAt: lastGood, priceCount: cached ? 1 : 0 })
      .where(eq(schema.cliPricingSync.name, 'openrouter'));
    const catalog = { data: [{ id: 'x', pricing: { prompt: '1', completion: '2' } }] };
    if (cached) {
      feed = catalog;
      await refreshOpenRouterModels(db);
    }
    if (!recorded)
      fake.hooks.beforeInsert = (table) => {
        if (table === schema.openrouterModelCache) throw new Error('store unavailable');
      };
    vi.mocked(fetch).mockRejectedValueOnce(new Error('gateway unavailable'));
    const failed = await refreshOpenRouterModels(db);
    expect(failed.ok).toBe(false);
    fake.hooks.beforeInsert = null;

    feed = { x: raw };
    const result = await refreshModelPrices(db, failed);
    expect(result.errors).toEqual([{ name: 'price:openrouter', error: 'gateway unavailable' }]);
    expect(result.refreshed.map((r) => r.name)).not.toContain('price:openrouter');
    expect(await sync()).toMatchObject({
      fetchedAt: lastGood,
      priceCount: cached ? 1 : 0,
      fetchError: 'gateway unavailable',
    });
    expect((await live()).filter((r) => r.provider === 'openrouter')).toEqual([]);

    // The next successful catalog fetch clears the error and moves the sync time.
    feed = catalog;
    const fetched = await refreshOpenRouterModels(db);
    feed = { x: raw };
    expect((await refreshModelPrices(db, fetched)).ok).toBe(true);
    expect(await sync()).toMatchObject({ fetchError: null, priceCount: 1 });
    expect((await sync())!.fetchedAt).not.toEqual(lastGood);
  },
);
it("syncs this run's catalog although an overlapping run has since recorded a failure", async () => {
  await fake.db
    .update(schema.cliPricingSync)
    .set({ autoUpdateEnabled: true })
    .where(eq(schema.cliPricingSync.name, 'openrouter'));
  feed = { data: [{ id: 'x', pricing: { prompt: '1', completion: '2' } }] };
  const fetched = await refreshOpenRouterModels(db);
  vi.mocked(fetch).mockRejectedValueOnce(new Error('gateway unavailable'));
  expect((await refreshOpenRouterModels(db)).ok).toBe(false);

  feed = { x: raw };
  expect((await refreshModelPrices(db, fetched)).errors).toEqual([]);
  expect((await live()).filter((r) => r.provider === 'openrouter')).toHaveLength(1);
});
it('resets a successful empty feed without touching another feed failure', async () => {
  for (const name of ['openrouter', 'ollama'] as const) {
    await fake.db
      .update(schema.cliPricingSync)
      .set({ autoUpdateEnabled: true, fetchError: 'old outage' })
      .where(eq(schema.cliPricingSync.name, name));
  }
  vi.spyOn(ollama, 'fetchOllamaModelPrices').mockResolvedValue({ rows: [], errors: [] });
  vi.mocked(fetch).mockRejectedValue(new Error('LiteLLM unavailable'));
  await refreshModelPrices(db);
  for (const name of ['openrouter', 'ollama'] as const) {
    expect(
      await fake.db.query.cliPricingSync!.findFirst({
        where: eq(schema.cliPricingSync.name, name),
      }),
    ).toMatchObject({ fetchError: null, priceCount: 0 });
  }
});
it('excludes markers from the priced-model count', async () => {
  feed = { x: raw, marker: { ...raw, tiered_pricing: [] } };
  const result = await refreshModelPrices(db);
  expect(result.refreshed).toContainEqual({ name: 'price:codex', count: 1, latest: null });
  expect(
    await fake.db.query.cliPricingSync!.findFirst({
      where: eq(schema.cliPricingSync.name, 'codex'),
    }),
  ).toMatchObject({ priceCount: 1 });
  feed = { x: { ...raw, tiered_pricing: [] } };
  expect((await refreshModelPrices(db)).refreshed).toContainEqual({
    name: 'price:codex',
    count: 0,
    latest: null,
  });
});
it('bounds unreadable model errors and sanitizes original database failures', async () => {
  feed = { ['x'.repeat(2100)]: { ...raw, tiered_pricing: [] } };
  const result = await refreshModelPrices(db);
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0]!.error.length).toBeLessThanOrEqual(2000);
  vi.mocked(fetch).mockRejectedValue(
    Object.assign(new Error('query with private values'), {
      params: ['private value'],
    }),
  );
  expect((await refreshModelPrices(db)).errors).toEqual([
    { name: 'price:codex', error: 'Database operation failed' },
  ]);
});
it('emits unreadable OpenRouter prices once in the price sync, honoring admin ownership', async () => {
  feed = {
    data: [{ id: 'x', pricing: { prompt: '1', overrides: [{ region: 'new', prompt: '3' }] } }],
  };
  expect(await refreshOpenRouterModels(db)).toMatchObject({ ok: true, errors: [] });
  feed = { x: raw };
  expect((await refreshModelPrices(db)).errors).toEqual([]);
  await fake.db
    .update(schema.cliPricingSync)
    .set({ autoUpdateEnabled: true })
    .where(eq(schema.cliPricingSync.name, 'openrouter'));
  const result = await refreshModelPrices(db);
  expect(result.errors.filter((e) => e.name === 'price:openrouter')).toEqual([
    { name: 'price:openrouter', error: 'x: unsupported-condition (1 overrides)' },
  ]);
});
