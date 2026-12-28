import { describe, expect, it } from 'vitest';
import type { LivePriceRow } from '@haive/shared';
import { createStreamJsonCollector } from '../src/queues/cli-exec/stream.js';
import { calculateInvocationCost } from '../src/queues/cli-exec/invocation-completion.js';

const rates = {
  inputRate: 1e-6,
  outputRate: 5e-6,
  cacheReadRate: 0.1e-6,
  cacheWriteRate: 1.25e-6,
  cacheWrite1hRate: 2e-6,
};
const usage = (n: number) => ({
  input_tokens: n,
  output_tokens: n * 2,
  cache_read_input_tokens: n * 3,
  cache_creation_input_tokens: n * 4,
});
const assistant = (id: string, n: number) => ({
  type: 'assistant',
  message: { id, model: 'model', content: [], usage: usage(n) },
});

// Exercise the collector and the completion pricer together, with no store or feed.
describe.each([
  ['zai', 'litellm', 'computed'],
  ['openrouter', 'openrouter', 'computed'],
  ['claude-code', 'manual', 'manual'],
] as const)('%s post-result cost (%s)', (providerName, source, pricedSource) => {
  it.each([false, true])('prices summed results only when no later message exists: %s', (later) => {
    const collector = createStreamJsonCollector();
    const events = [
      { type: 'system', subtype: 'init', model: 'model' },
      assistant('a', 1),
      { type: 'result', usage: usage(1), total_cost_usd: 0.1 },
      assistant('b', 2),
      { type: 'result', usage: usage(2), total_cost_usd: 0.2 },
      ...(later ? [assistant('c', 10)] : []),
    ];
    collector.onChunk(events.map((e) => JSON.stringify(e) + '\n').join(''));
    const tokenUsage = collector.getTokenUsage();
    expect(tokenUsage).toMatchObject({
      inputTokens: later ? 13 : 3,
      outputTokens: later ? null : 6,
      cacheReadTokens: later ? 39 : 9,
      cacheCreationTokens: later ? 52 : 12,
      costUsd: 0.2,
    });
    const chosen: LivePriceRow = {
      id: 'price',
      provider: providerName,
      modelKey: 'model',
      source,
      rates,
      effectiveFrom: new Date('2026-01-01'),
    };
    const cost = calculateInvocationCost({
      providerName,
      authMode: 'api_key',
      modelKey: 'model',
      tokenUsage,
      requestUsage: collector.getRequestUsage(),
      cacheTtl: '5m',
      chosen,
    });
    expect(cost).toMatchObject({
      source: later ? 'none' : pricedSource,
      billable: !later,
      unpricedBuckets: later ? ['output'] : [],
    });
    expect(cost!.costUsd).toBeCloseTo(later ? 0 : 3e-6 + 6 * 5e-6 + 9 * 0.1e-6 + 12 * 1.25e-6, 12);
  });
});
