import { describe, expect, it } from 'vitest';
import { configArgValue, observedCompactionTokens } from '../src/cli-providers/auto-compact.js';
import { normalizeCliArgsArray } from '../src/utils/shell-tokenize.js';

describe('raw compact config detection', () => {
  it.each([
    ['-c', 'model_auto_compact_token_limit=500000'],
    ['-c model_auto_compact_token_limit=500000'],
    ['--config', 'model_auto_compact_token_limit = 500000'],
    ['--config=model_auto_compact_token_limit=500000'],
    ['-cmodel_auto_compact_token_limit=500000'],
    ['-c=model_auto_compact_token_limit=500000'],
  ])('reads %j', (...args) => {
    expect(configArgValue(normalizeCliArgsArray(args), 'model_auto_compact_token_limit')).toBe(
      '500000',
    );
  });
  it('uses the last config assignment and ignores other keys', () => {
    expect(
      configArgValue(
        [
          '-c',
          'model_auto_compact_token_limit=400000',
          '-c',
          'model_context_window=900000',
          '-c',
          'model_auto_compact_token_limit=500000',
        ],
        'model_auto_compact_token_limit',
      ),
    ).toBe('500000');
  });
});
describe('observed compaction label', () => {
  it('uses the largest known pre_tokens and leaves unmeasured events empty', () => {
    expect(
      observedCompactionTokens([
        { events: [{ preTokens: 390000 }, { preTokens: null }, { preTokens: 200000 }] },
      ]),
    ).toBe(390000);
    expect(observedCompactionTokens(null)).toBeNull();
    expect(observedCompactionTokens([{ events: [{ preTokens: null }] }])).toBeNull();
  });
});
