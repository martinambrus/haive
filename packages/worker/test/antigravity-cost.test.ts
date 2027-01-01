import { afterEach, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { configService, type LivePriceRow } from '@haive/shared';
import { resolveInvocationCost } from '../src/queues/cli-exec/invocation-cost.js';
import { calculateInvocationCost } from '../src/queues/cli-exec/invocation-completion.js';
import { buildModelIdentity } from '../src/queues/cli-exec/model-identity.js';
import { benchmarkModelKey } from '../src/benchmark/pricing.js';

afterEach(() => vi.restoreAllMocks());
const id = 'gemini-4-neon-high';
const label = 'Gemini Neon (High)';
const price: LivePriceRow = {
  id: 'manual',
  provider: 'antigravity',
  modelKey: id,
  source: 'manual',
  effectiveFrom: new Date(0),
  rates: {
    inputRate: 1,
    outputRate: 2,
    cacheReadRate: null,
    cacheWriteRate: null,
    cacheWrite1hRate: null,
  },
};
it.each([
  [[label], 14],
  [[], 14],
  [['Gemini Helium (High)'], null],
  [[id], null],
  [[label, 'Gemini Helium (High)'], null],
] as const)('production pricing fails closed for %s', async (labels, amount) => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  const db = {
    query: {
      cliProviders: { findFirst: async () => ({ authMode: 'subscription', model: id }) },
      cliPricingSync: { findFirst: async () => undefined },
    },
    select: () => ({
      from: () => ({
        where: async (sql: Parameters<PgDialect['sqlToQuery']>[0]) => {
          const params = new PgDialect().sqlToQuery(sql).params;
          expect(params).toContain('antigravity');
          return params.includes(id) ? [price] : [];
        },
      }),
    }),
  };
  const result = await resolveInvocationCost(db as never, {
    cliProviderId: 'provider',
    providerName: 'antigravity',
    tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    modelIdentity: buildModelIdentity({
      specRequested: id,
      antigravityLog: labels
        .map((model) => `selected model override to backend: label="${model}"`)
        .join('\n'),
    }),
  });
  expect(result).toMatchObject(
    amount === null
      ? { source: 'none', billable: false }
      : { modelKey: id, costUsd: amount, billable: false },
  );
});
it('provider-scoped benchmark keys keep served-first precedence', () => {
  expect(benchmarkModelKey(label, id, null, 'antigravity')).toBe(id);
  expect(benchmarkModelKey(label, id, null, 'gemini')).toBe('gemini neon (high)');
  expect(benchmarkModelKey('Gemini Helium (High)', id, null, 'antigravity')).not.toBe(id);
});

it('never borrows a matching model rate from Gemini', () => {
  expect(
    calculateInvocationCost({
      providerName: 'antigravity',
      authMode: 'subscription',
      modelKey: label,
      tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      cacheTtl: '5m',
      chosen: { ...price, provider: 'gemini' },
    }),
  ).toMatchObject({ source: 'none', billable: false });
});
