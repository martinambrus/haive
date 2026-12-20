import { describe, expect, it } from 'vitest';
import type { LivePriceRow, ModelPriceRates } from '@haive/shared';
import { benchmarkModelKey, benchmarkPrice } from '../src/benchmark/pricing.js';

describe('benchmark model identity', () => {
  it.each([
    [' Served[1m] ', 'requested', 'provider', 'served[1m]'],
    [null, ' Plan-Requested ', 'provider', 'plan-requested'],
    [undefined, null, ' Provider:cloud ', 'provider:cloud'],
    [null, null, null, null],
    ['', 'requested', 'provider', null],
  ])('selects and canonicalizes (%s, %s, %s)', (served, requested, provider, expected) => {
    expect(benchmarkModelKey(served, requested, provider)).toBe(expected);
  });
});

describe('benchmark price availability', () => {
  const zero: ModelPriceRates = {
    inputRate: 0,
    outputRate: 0,
    cacheReadRate: 0,
    cacheWriteRate: 0,
    cacheWrite1hRate: 0,
  };
  const row = (rates: ModelPriceRates): LivePriceRow => ({
    id: 'price',
    provider: 'ollama',
    modelKey: 'model',
    source: 'manual',
    effectiveFrom: new Date(0),
    rates,
  });

  it('keeps missing and all-zero base or tiered rows unpriced', () => {
    expect(benchmarkPrice(null)).toBeNull();
    expect(benchmarkPrice(row(zero))).toBeNull();
    expect(
      benchmarkPrice(
        row({ ...zero, cacheReadRate: null, cacheWriteRate: null, cacheWrite1hRate: null }),
      ),
    ).toBeNull();
    expect(
      benchmarkPrice(row({ ...zero, tiers: [{ ...zero, aboveTokens: 100, inclusive: true }] })),
    ).toBeNull();
  });

  it('preserves rows with a positive rate in any token bucket or tier', () => {
    for (const key of [
      'inputRate',
      'outputRate',
      'cacheReadRate',
      'cacheWriteRate',
      'cacheWrite1hRate',
    ] as const) {
      const base = row({ ...zero, [key]: 0.001 });
      const tiered = row({
        ...zero,
        tiers: [{ ...zero, [key]: 0.001, aboveTokens: 100, inclusive: true }],
      });
      expect(benchmarkPrice(base)).toBe(base);
      expect(benchmarkPrice(tiered)).toBe(tiered);
    }
  });
});
