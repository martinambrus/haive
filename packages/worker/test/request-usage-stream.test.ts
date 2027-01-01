import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createStreamJsonCollector } from '../src/queues/cli-exec/stream.js';
import {
  aggregateRequestUsage,
  museCodeRequestUsage,
  unobservedSameModelPricingBlockers,
} from '../src/cli-executor/request-usage.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/streams/request-claude.json', import.meta.url), 'utf8'),
);
const read = (events = structuredClone(fixture), suffix = '') => {
  const c = createStreamJsonCollector();
  c.onChunk(events.map((e: unknown) => JSON.stringify(e)).join('\n') + '\n' + suffix);
  return c.getRequestUsage();
};
describe('Claude request coverage', () => {
  const billingCases: {
    name: string;
    events: typeof fixture;
    coverage: 'complete' | 'incomplete';
    reasons: string[];
  }[] = JSON.parse(
    readFileSync(
      new URL('./fixtures/streams/request-claude-billing.json', import.meta.url),
      'utf8',
    ),
  );
  it.each(['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens'])(
    'records same-name billed %s excess without withholding coverage',
    (bucket) => {
      const events = structuredClone(billingCases[2]!.events);
      events[3].modelUsage['claude-sonnet-4-6'][bucket]++;
      expect(read(events)).toMatchObject({
        coverage: 'complete',
        reasons: [],
        unobservedSameModel: [{ model: 'claude-sonnet-4-6' }],
      });
    },
  );
  it.each(billingCases)('reconciles billed tokens for $name', ({ events, coverage, reasons }) => {
    expect(read(events)).toMatchObject({ coverage, reasons });
  });
  it.each(['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens'])(
    'refuses a billed %s below the observed sum even with a matching alias',
    (bucket) => {
      const events = structuredClone(billingCases[2]!.events);
      events[3].modelUsage['matching-alias'] = structuredClone(
        events[3].modelUsage['claude-sonnet-4-6'],
      );
      events[3].modelUsage['claude-sonnet-4-6'][bucket]--;
      expect(read(events)).toMatchObject({
        coverage: 'incomplete',
        reasons: ['model-usage-mismatch'],
      });
    },
  );
  const haikuMain = () => {
    const events = structuredClone(billingCases[2]!.events);
    const model = 'claude-haiku-4-5';
    events[0].model = model;
    for (const event of events) if (event.message) event.message.model = model;
    events[3].modelUsage = {
      [model]: {
        inputTokens: 311,
        outputTokens: 12,
        cacheReadInputTokens: 73,
        cacheCreationInputTokens: 32,
      },
    };
    return events;
  };
  it('accepts Haiku main-model titling excess as aggregate usage without inventing requests', () => {
    const events = haikuMain();
    const collector = createStreamJsonCollector();
    collector.onChunk(events.map((e: unknown) => JSON.stringify(e)).join('\n') + '\n');
    const capture = collector.getRequestUsage();
    expect(capture).toMatchObject({ coverage: 'complete', reasons: [], requestCount: 2 });
    expect(capture.requests?.map((r) => r.inputTokens)).toEqual([100, 200]);
    expect(capture.unobservedSameModel).toEqual([
      {
        model: 'claude-haiku-4-5',
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheCreationTokens: 2,
        cacheCreation5mTokens: null,
        cacheCreation1hTokens: null,
      },
    ]);
    expect(unobservedSameModelPricingBlockers(capture.unobservedSameModel![0]!)).toEqual([
      'unknown-cache-ttl',
      'unknown-output-request-size',
    ]);
    expect(collector.getRequestUsage()).toEqual(capture);
    expect(collector.getTokenUsage()).toMatchObject({ inputTokens: 300, outputTokens: 5 });
  });
  it('keeps same-model excess through sequential sub-step aggregation', () => {
    const usage = read(haikuMain());
    const aggregate = aggregateRequestUsage([
      { id: 'first', usage },
      { id: 'second', usage },
    ]);
    expect(aggregate).toMatchObject({ coverage: 'complete', requestCount: 4 });
    expect(aggregate.unobservedSameModel).toEqual([
      ...usage.unobservedSameModel!,
      ...usage.unobservedSameModel!,
    ]);
  });
  it('does not call a dropped main-line request same-model excess (S1)', () => {
    const events = structuredClone(billingCases[2]!.events);
    events.splice(2, 1);
    const capture = read(events);
    expect(capture).toMatchObject({ coverage: 'incomplete', reasons: ['prompt-mismatch'] });
    expect(capture.unobservedSameModel).toBeUndefined();
  });
  it('never carries excess through an incomplete sub-step aggregate', () => {
    const usage = read(haikuMain());
    const incomplete = { ...usage, coverage: 'incomplete' as const, reasons: ['prompt-mismatch'] };
    for (const parts of [[incomplete], [usage, incomplete]]) {
      const aggregate = aggregateRequestUsage(parts.map((usage, i) => ({ id: String(i), usage })));
      expect(aggregate.coverage).toBe('incomplete');
      expect(aggregate.unobservedSameModel).toBeUndefined();
    }
  });
  it.each(['absent', 'empty'] as const)('accepts an %s ledger (S5/S6)', (shape) => {
    const events = structuredClone(fixture);
    if (shape === 'absent') delete events[3].modelUsage;
    else events[3].modelUsage = {};
    const collector = createStreamJsonCollector();
    collector.onChunk(events.map((event: unknown) => JSON.stringify(event)).join('\n') + '\n');
    expect(collector.getRequestUsage().coverage).toBe('complete');
  });
  it('exposes only the contradiction diagnostic that replay cannot derive from the capture', () => {
    const events = structuredClone(fixture).slice(0, 2);
    const duplicate = structuredClone(events[1]);
    duplicate.message.usage.output_tokens++;
    events.push(duplicate);
    const collector = createStreamJsonCollector();
    // No final newline: reading diagnostics must still flush the pending event.
    collector.onChunk(events.map((event: unknown) => JSON.stringify(event)).join('\n'));
    expect(collector.getRequestUsageDiagnostics()).toEqual({ outputOnlyContradiction: true });
    expect(collector.getRequestUsage().reasons).toContain('contradictory-request');
  });
  it('accepts an exact same-name ledger without excess', () => {
    const capture = read(billingCases[2]!.events);
    expect(capture.coverage).toBe('complete');
    expect(capture.unobservedSameModel ?? []).toEqual([]);
  });
  it('keeps unobservable excess output and cache-write TTL unknown', () => {
    const events = haikuMain();
    events[3].usage.output_tokens = 100;
    events[3].modelUsage['claude-haiku-4-5'].outputTokens = 107;
    const capture = read(events);
    expect(capture.coverage).toBe('complete');
    expect(capture.unobservedSameModel).toMatchObject([
      {
        inputTokens: 11,
        outputTokens: null,
        cacheCreation5mTokens: null,
        cacheCreation1hTokens: null,
      },
    ]);
  });
  it.each(['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens'])(
    'keeps a no-same-name ledger with excess %s incomplete',
    (bucket) => {
      const events = structuredClone(billingCases[0]!.events);
      events[3].modelUsage['grok-4.6-build'][bucket]++;
      expect(read(events)).toMatchObject({
        coverage: 'incomplete',
        reasons: ['model-usage-mismatch'],
      });
    },
  );
  it('still refuses mismatched priced totals with a matching billing alias', () => {
    const events = structuredClone(billingCases[0]!.events);
    events[3].usage.input_tokens++;
    expect(read(events)).toMatchObject({
      coverage: 'incomplete',
      reasons: expect.arrayContaining(['prompt-mismatch']),
    });
  });
  it('keeps zero request output unknown when result output is absent', () => {
    const events = structuredClone(fixture);
    for (const e of events) if (e.message) e.message.usage.output_tokens = 0;
    delete events[3].usage.output_tokens;
    expect(read(events).requests?.map((r) => r.outputTokens)).toEqual([null, null]);
  });
  it('refuses contradictory TTL evidence even when cache writes are zero', () => {
    const events = structuredClone(fixture);
    events[1].message.usage.cache_creation_input_tokens = 0;
    events[3].usage.cache_creation_input_tokens = 20;
    expect(read(events).coverage).toBe('incomplete');
  });
  it('deduplicates content blocks and keeps model, identity and TTL buckets', () => {
    const events = structuredClone(fixture);
    events.splice(2, 0, structuredClone(events[1]));
    const capture = read(events);
    expect(capture.coverage).toBe('complete');
    expect(capture.inputConvention).toBe('exclusive');
    expect(capture.requestCount).toBe(2);
    expect(capture.requests).toMatchObject([
      {
        requestId: 'a',
        model: 'model-a',
        inputTokens: 100,
        outputTokens: 2,
        cacheReadTokens: 30,
        cacheCreationTokens: 10,
        cacheCreation5mTokens: 10,
        cacheCreation1hTokens: 0,
      },
      { requestId: 'b', inputTokens: 200, outputTokens: 3 },
    ]);
  });
  it('leaves message_start output unknown when the result reports more output', () => {
    const events = structuredClone(fixture);
    events[3].usage.output_tokens = 100;
    const capture = read(events);
    expect(capture.coverage).toBe('complete');
    expect(capture.requests?.map((r) => r.outputTokens)).toEqual([null, null]);
  });
  it.each(['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'])(
    'reconciles %s separately, even if the full prompt sum matches',
    (key) => {
      const events = structuredClone(fixture);
      events[3].usage[key]++;
      events[3].usage[key === 'input_tokens' ? 'cache_read_input_tokens' : 'input_tokens']--;
      expect(read(events).coverage).toBe('incomplete');
    },
  );
  it.each([
    'missing-id',
    'missing-model',
    'missing-usage',
    'missing-input',
    'contradiction',
    'unknown-ttl',
    'invalid-billed-usage',
    'truncated',
    'malformed',
  ])('refuses exact coverage for %s', (kind) => {
    const events = structuredClone(fixture);
    let suffix = '';
    if (kind === 'missing-id') delete events[1].message.id;
    if (kind === 'missing-model') delete events[1].message.model;
    if (kind === 'missing-usage') delete events[1].message.usage;
    if (kind === 'missing-input') delete events[1].message.usage.input_tokens;
    if (kind === 'unknown-ttl') delete events[1].message.usage.cache_creation;
    if (kind === 'invalid-billed-usage') events[3].modelUsage = { 'model-a': { inputTokens: -1 } };
    if (kind === 'contradiction') {
      const other = structuredClone(events[1]);
      other.message.usage.input_tokens++;
      events.splice(2, 0, other);
    }
    if (kind === 'truncated') events.pop();
    if (kind === 'malformed') suffix = '{broken';
    expect(read(events, suffix).coverage).toBe('incomplete');
  });
  it('marks mixed models and preserves their individual identities', () => {
    const events = structuredClone(fixture);
    events[2].message.model = 'model-b';
    const capture = read(events);
    expect(capture.modelCoverage).toBe('mixed');
    expect(capture.coverage).toBe('incomplete');
    expect(capture.requests?.map((r) => r.model)).toEqual(['model-a', 'model-b']);
  });
  it('rejects two results after all assistant events solely for result-count', () => {
    const events = structuredClone(fixture);
    const second = structuredClone(events[3]);
    second.usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    events.push(second);
    expect(read(events)).toMatchObject({ coverage: 'incomplete', reasons: ['result-count'] });
  });
  it('keeps steered coverage incomplete even with reconciled per-turn sums', () => {
    const events = structuredClone(fixture);
    const first = structuredClone(events[3]);
    first.usage = structuredClone(events[1].message.usage);
    events.splice(2, 0, first);
    events[4].usage = structuredClone(events[3].message.usage);
    expect(read(events).coverage).toBe('incomplete');
  });
});

it.each([
  {
    name: 'unknown cache TTL',
    cacheCreationTokens: 2,
    cacheCreation5mTokens: null,
    cacheCreation1hTokens: null,
    outputTokens: 0,
    reasons: ['unknown-cache-ttl'],
  },
  {
    name: 'known excess output without its requests',
    outputTokens: 7,
    reasons: ['unknown-output-request-size'],
  },
  { name: 'unobservable output', outputTokens: null, reasons: ['unknown-output-usage'] },
  { name: 'zero excess buckets', outputTokens: 0, reasons: [] },
])('withholds an assumed rate for same-model $name', ({ name: _name, reasons, ...values }) => {
  expect(
    unobservedSameModelPricingBlockers({
      model: 'claude-haiku-4-5',
      inputTokens: 11,
      cacheReadTokens: 3,
      cacheCreationTokens: 0,
      cacheCreation5mTokens: 0,
      cacheCreation1hTokens: 0,
      ...values,
    }),
  ).toEqual(reasons);
});

it('does not price Muse echo provider calls as model request evidence', () => {
  expect(museCodeRequestUsage()).toMatchObject({
    requests: null,
    requestCount: null,
    inputConvention: 'unknown',
    modelCoverage: 'unknown',
    coverage: 'unknown',
  });
});
