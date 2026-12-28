import { describe, expect, it } from 'vitest';
import { createStreamJsonCollector } from '../src/queues/cli-exec/stream.js';

const line = (event: unknown) => JSON.stringify(event) + '\n';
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
const result = (n: number) => ({
  type: 'result',
  subtype: 'success',
  result: 'ok',
  usage: usage(n),
  total_cost_usd: n / 10,
});
function twoTurns() {
  const c = createStreamJsonCollector();
  for (const event of [
    { type: 'system', subtype: 'init', model: 'model' },
    assistant('a', 1),
    result(1),
    assistant('b', 2),
    result(2),
  ])
    c.onChunk(line(event));
  return c;
}

describe('usage after the last result', () => {
  it('keeps completed results unchanged without a later assistant', () => {
    expect(twoTurns().getTokenUsage()).toEqual({
      inputTokens: 3,
      outputTokens: 6,
      cacheReadTokens: 9,
      cacheCreationTokens: 12,
      totalTokens: 30,
      peakPromptTokens: 16,
      costUsd: 0.2,
    });
  });

  it('includes a killed third turn with unknown output, unchanged cost and current peak', () => {
    const c = twoTurns();
    c.onChunk(JSON.stringify(assistant('c', 10))); // snapshot flushes an unterminated line
    expect(c.getTokenUsage()).toEqual({
      inputTokens: 13,
      outputTokens: null,
      cacheReadTokens: 39,
      cacheCreationTokens: 52,
      totalTokens: 104,
      peakPromptTokens: 80,
      costUsd: 0.2,
    });
    expect(c.getRequestUsage()).toMatchObject({
      coverage: 'incomplete',
      reasons: expect.arrayContaining(['request-after-result', 'result-count']),
      requests: expect.arrayContaining([
        expect.objectContaining({ requestId: 'c', inputTokens: 10, outputTokens: null }),
      ]),
    });
    expect(c.getRequestUsage().wholeRun).toBeUndefined();
  });

  it.each(['<synthetic>', '<future-placeholder>', 'model'])(
    'only a real-model zero-usage message after two results makes output unknown: %s',
    (model) => {
      const c = twoTurns();
      c.onChunk(
        line({
          type: 'assistant',
          message: { id: 'c', model, content: [], usage: usage(0) },
        }),
      );
      expect(c.getTokenUsage()).toMatchObject({
        inputTokens: 3,
        outputTokens: model === 'model' ? null : 6,
        totalTokens: model === 'model' ? 24 : 30,
        costUsd: 0.2,
      });
    },
  );

  it('deduplicates later blocks and replaces their usage until the next result', () => {
    const c = twoTurns();
    for (const n of [10, 10, 11]) c.onChunk(line(assistant('c', n)));
    expect(c.getTokenUsage()).toMatchObject({
      inputTokens: 14,
      outputTokens: null,
      totalTokens: 112,
    });
    c.onChunk(line(result(12)));
    expect(c.getTokenUsage()).toMatchObject({
      inputTokens: 15,
      outputTokens: 30,
      totalTokens: 150,
      costUsd: 1.2,
    });
    c.onChunk(line(assistant('c', 11)));
    expect(c.getTokenUsage()).toMatchObject({
      inputTokens: 15,
      outputTokens: 30,
      totalTokens: 150,
    });
    c.onChunk(line(assistant('d', 4)));
    expect(c.getTokenUsage()).toMatchObject({
      inputTokens: 19,
      outputTokens: null,
      totalTokens: 152,
    });
  });

  it('never adds a message key already seen before the last result', () => {
    const c = twoTurns();
    c.onChunk(line(assistant('a', 10)));
    c.onChunk(line(assistant('b', 20)));
    expect(c.getTokenUsage()).toMatchObject({ inputTokens: 3, outputTokens: 6, totalTokens: 30 });
  });

  it('remembers an old key even when its first event had no usage', () => {
    const c = createStreamJsonCollector();
    c.onChunk(line({ type: 'assistant', message: { id: 'a', content: [] } }));
    c.onChunk(line(result(1)));
    c.onChunk(line(assistant('a', 10)));
    expect(c.getTokenUsage()).toMatchObject({ inputTokens: 1, outputTokens: 2, totalTokens: 10 });
  });

  it('does not promote zero or output-only later placeholders', () => {
    for (const output_tokens of [0, 100]) {
      const c = twoTurns();
      c.onChunk(
        line({
          type: 'assistant',
          message: { id: 'c', usage: { input_tokens: 0, output_tokens } },
        }),
      );
      expect(c.getTokenUsage()).toMatchObject({
        inputTokens: 3,
        outputTokens: null,
        totalTokens: 24,
      });
    }
  });

  it('treats each idless assistant as its own message', () => {
    const c = twoTurns();
    for (const n of [3, 4]) c.onChunk(line({ type: 'assistant', message: { usage: usage(n) } }));
    expect(c.getTokenUsage()).toMatchObject({
      inputTokens: 10,
      outputTokens: null,
      totalTokens: 80,
    });
  });
});
