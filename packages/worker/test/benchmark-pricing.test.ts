import { describe, expect, it } from 'vitest';
import { benchmarkModelKey } from '../src/benchmark/pricing.js';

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
