import { expect, it } from 'vitest';
import { buildProviderBreakdown } from './cost.js';

const deleted = {
  provider: null,
  authMode: null,
  invocations: 3,
  inputTokens: 0,
  outputTokens: null,
  outputUnknownRuns: 1,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  costUsd: 1.25,
  notionalCostUsd: 4,
  costSources: ['manual', 'computed', 'none'],
  unpricedInvocations: 1,
  unknownTierCount: 1,
  unknownTierCosts: [{ id: 'run', modelKey: 'model', lowUsd: 1, highUsd: 2 }],
};

it('keeps deleted-provider snapshots in both spend totals even without token counts', () => {
  const rows = buildProviderBreakdown(
    [
      deleted,
      {
        ...deleted,
        provider: 'claude-code',
        authMode: 'api_key',
        invocations: 1,
        inputTokens: 100,
        outputTokens: 20,
        outputUnknownRuns: 0,
        costUsd: 2.5,
        notionalCostUsd: 0,
        costSources: ['reported'],
        unpricedInvocations: 0,
        unknownTierCount: 0,
        unknownTierCosts: [],
      },
    ],
    false,
  );
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ provider: 'claude-code', costBasis: 'metered' });
  expect(rows[1]).toMatchObject({
    provider: 'No provider (deleted or never dispatched)',
    costBasis: 'unknown',
    costSource: 'mixed',
    outputTokens: null,
    outputUnknownRuns: 1,
    unpricedInvocations: 1,
  });
  expect(rows[1]).not.toHaveProperty('unknownTierCosts');
  expect(rows.reduce((sum, row) => sum + row.costUsd, 0)).toBe(3.75);
  expect(rows.reduce((sum, row) => sum + row.notionalCostUsd, 0)).toBe(4);
  expect(rows.reduce((sum, row) => sum + row.invocations, 0)).toBe(4);
});

it('keeps the task card tier inventory separate from deleted-provider spend', () => {
  expect(buildProviderBreakdown([deleted], true)).toMatchObject([
    {
      provider: 'No provider (deleted or never dispatched)',
      unknownTierCount: 1,
      unknownTierCosts: deleted.unknownTierCosts,
      costUsd: 1.25,
      notionalCostUsd: 4,
    },
  ]);
});

it('keeps a failed summary enqueue without claiming its provider was deleted', () => {
  // A summary that failed before dispatch has one invocation and no usage or snapshot.
  const marker = {
    provider: null,
    authMode: null,
    invocations: 1,
    inputTokens: 0,
    outputTokens: null,
    outputUnknownRuns: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    notionalCostUsd: 0,
    costSources: [],
    unpricedInvocations: 0,
  };
  expect(buildProviderBreakdown([marker], true)).toMatchObject([
    {
      provider: 'No provider (deleted or never dispatched)',
      costBasis: 'unknown',
      invocations: 1,
      outputTokens: null,
      outputUnknownRuns: 0,
      costUsd: 0,
      notionalCostUsd: 0,
    },
  ]);
});

it('retains the auth grouping and keeps recovered CLI cost basis unknown', () => {
  const rows = buildProviderBreakdown(
    ['api_key', 'subscription', null].map((authMode) => ({
      ...deleted,
      provider: 'gemini',
      authMode: authMode as 'api_key' | 'subscription' | null,
    })),
    false,
  );
  expect(rows.map((row) => [row.provider, row.authMode])).toEqual([
    ['gemini', 'api_key'],
    ['gemini', 'subscription'],
    ['gemini', null],
  ]);
  expect(rows[2]!.costBasis).toBe('unknown');
});
