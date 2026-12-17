import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { configService, type CliTokenUsage, type LivePriceRow } from '@haive/shared';
import * as costs from '../src/queues/cli-exec/invocation-cost.js';

const rates = {
  inputRate: 1,
  outputRate: 2,
  cacheReadRate: 0.1,
  cacheWriteRate: 1.25,
  cacheWrite1hRate: 2,
};
const cases = (['subscription', 'api_key'] as const).flatMap((authMode) =>
  ['claude-code', 'codex', 'gemini', 'zai', 'ollama'].flatMap((providerName) =>
    ['feed', 'manual', 'no-rate', 'partial', 'reported'].map((scenario) => ({
      authMode,
      providerName,
      scenario,
    })),
  ),
);
const inputs = (c: (typeof cases)[number]) => ({
  providerName: c.providerName,
  authMode: c.authMode,
  modelKey: 'model',
  cacheTtl: (c.providerName === 'claude-code' && c.authMode === 'subscription' ? '1h' : '5m') as
    '1h' | '5m',
  tokenUsage: {
    inputTokens: 10,
    outputTokens: c.scenario === 'partial' ? null : 2,
    cacheReadTokens: 3,
    cacheCreationTokens: 1,
    ...(c.scenario === 'reported' ? { costUsd: 99 } : {}),
  } as CliTokenUsage,
  chosen:
    c.scenario === 'no-rate'
      ? null
      : ({
          id: 'rate',
          provider: c.providerName,
          modelKey: 'model',
          source: c.scenario === 'manual' ? 'manual' : 'litellm',
          rates: structuredClone(rates),
          effectiveFrom: new Date('2026-01-01'),
        } as LivePriceRow),
});
async function production(c: (typeof cases)[number]) {
  const i = inputs(c);
  const db = {
    query: {
      cliProviders: { findFirst: async () => ({ authMode: c.authMode, model: 'model' }) },
      cliPricingSync: { findFirst: async () => undefined },
    },
    select: () => ({ from: () => ({ where: async () => (i.chosen ? [i.chosen] : []) }) }),
  } as unknown as Database;
  return costs.resolveInvocationCost(db, {
    cliProviderId: 'provider',
    providerName: c.providerName,
    tokenUsage: i.tokenUsage,
    modelIdentity: null,
  });
}
beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());
describe('production cost parity pins', () => {
  it.each(cases)('$providerName $authMode $scenario', async (c) => {
    expect(await production(c)).toMatchSnapshot();
  });
});
describe('supplied cost inputs', () => {
  it.each(cases)(
    '$providerName $authMode $scenario equals production without live lookups',
    async (c) => {
      const expected = await production(c);
      vi.spyOn(configService, 'getBoolean').mockRejectedValue(new Error('no live config'));
      const pure = await import('../src/queues/cli-exec/invocation-completion.js');
      expect(pure.calculateInvocationCost(inputs(c))).toEqual(expected);
    },
  );
  it('uses the supplied rates by value', async () => {
    const pure = await import('../src/queues/cli-exec/invocation-completion.js');
    const input = inputs({ authMode: 'api_key', providerName: 'codex', scenario: 'manual' });
    const first = pure.calculateInvocationCost(input)!;
    input.chosen!.rates.inputRate = 4;
    expect(pure.calculateInvocationCost(input)!.costUsd).not.toBe(first.costUsd);
    expect(first.rates!.inputRate).toBe(1);
  });
});
