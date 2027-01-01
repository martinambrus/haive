import { describe, expect, it } from 'vitest';
import {
  sumTokenUsage,
  museCodeUsageModels,
  museCodeTokenUsage,
} from '../src/cli-executor/usage-extract.js';

const usage = (peak?: number) => ({
  inputTokens: 10,
  outputTokens: 5,
  totalTokens: 15,
  ...(peak === undefined ? {} : { peakPromptTokens: peak }),
});

describe('sumTokenUsage peakPromptTokens', () => {
  it('takes the max of the two peaks and still sums the other fields', () => {
    expect(sumTokenUsage(usage(100), usage(250))).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      peakPromptTokens: 250,
    });
  });

  it('keeps the one peak when only one side has it', () => {
    expect(sumTokenUsage(usage(100), usage())?.peakPromptTokens).toBe(100);
    expect(sumTokenUsage(usage(), usage(250))?.peakPromptTokens).toBe(250);
  });

  it('leaves the key absent when neither side has it', () => {
    expect(sumTokenUsage(usage(), usage())).not.toHaveProperty('peakPromptTokens');
  });
});

describe('sumTokenUsage contextWindow', () => {
  const withWindow = (w?: number) => ({
    ...usage(),
    ...(w === undefined ? {} : { contextWindow: w }),
  });

  it('takes the smaller positive window of the two operands', () => {
    expect(sumTokenUsage(withWindow(1000000), withWindow(200000))).toHaveProperty(
      'contextWindow',
      200000,
    );
    expect(sumTokenUsage(withWindow(200000), withWindow(1000000))).toHaveProperty(
      'contextWindow',
      200000,
    );
  });

  it('keeps the one window when only one side has it', () => {
    expect(sumTokenUsage(withWindow(200000), withWindow())).toHaveProperty('contextWindow', 200000);
    expect(sumTokenUsage(withWindow(), withWindow(300000))).toHaveProperty('contextWindow', 300000);
  });

  it('leaves the key absent when neither side has it', () => {
    expect(sumTokenUsage(withWindow(), withWindow())).not.toHaveProperty('contextWindow');
  });
});

describe('sumTokenUsage unknown output', () => {
  it('is unknown when either side is unknown, and still sums the totals', () => {
    const unknown = { inputTokens: 10, outputTokens: null, totalTokens: 10 };
    expect(sumTokenUsage(unknown, usage())).toEqual({
      inputTokens: 20,
      outputTokens: null,
      totalTokens: 25,
    });
    expect(sumTokenUsage(usage(), unknown)).toEqual({
      inputTokens: 20,
      outputTokens: null,
      totalTokens: 25,
    });
  });
});

describe('sumTokenUsage explicit auto-compact windows', () => {
  it('preserves the compact window across sequential substeps', () => {
    expect(
      sumTokenUsage(
        { ...usage(), autoCompactWindow: 600000 },
        { ...usage(), autoCompactWindow: 400000 },
      ),
    ).toMatchObject({ totalTokens: 30, autoCompactWindow: 400000 });
    expect(sumTokenUsage(usage(), usage())).not.toHaveProperty('autoCompactWindow');
  });
});

it('preserves minimum percentage across sequential substeps without summing units', () => {
  const a = { ...usage(), autoCompactPercent: 80 };
  const b = { ...usage(), autoCompactPercent: 70 };
  expect(sumTokenUsage(a, b)).toMatchObject({ totalTokens: 30, autoCompactPercent: 70 });
  expect(sumTokenUsage(b, a)).toHaveProperty('autoCompactPercent', 70);
  expect(sumTokenUsage(a, usage())).toHaveProperty('autoCompactPercent', 80);
  expect(sumTokenUsage(usage(), b)).toHaveProperty('autoCompactPercent', 70);
  expect(sumTokenUsage(a, b)).not.toHaveProperty('autoCompactWindow');
  expect(sumTokenUsage(usage(), usage())).not.toHaveProperty('autoCompactPercent');
});

describe('Muse measured usage fields', () => {
  it('keeps actual zero and absent counters distinct', () => {
    const models = museCodeUsageModels({
      models: [
        { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, calls: 1 },
      ],
    });
    expect(museCodeTokenUsage(models)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
    });
    expect(museCodeUsageModels({ models: [{}] })?.[0]?.inputTokens).toBeNull();
    expect(museCodeTokenUsage(museCodeUsageModels({ models: [{}] }))).toBeNull();
  });
  it.each([{ cached_tokens: 10, reasoning_tokens: 0 }])(
    'does not invent inclusion semantics (%j)',
    (fields) => {
      const models = museCodeUsageModels({
        models: [{ model: 'label', input_tokens: 20, output_tokens: 4, ...fields }],
      });
      expect(models?.[0]?.inputTokens).toBe(20);
      expect(museCodeTokenUsage(models)).toBeNull();
    },
  );
});

// Synthetic counters: no captured Muse run reported reasoning, cached or missing counters.
describe('Muse partial normalized usage', () => {
  it.each([
    { output_tokens: 4, reasoning_tokens: 2 },
    { reasoning_tokens: 0 },
    { output_tokens: 4 },
  ])('keeps safe input with unknown output (%j)', (fields) => {
    expect(
      museCodeTokenUsage(
        museCodeUsageModels({ models: [{ input_tokens: 20, cached_tokens: 0, ...fields }] }),
      ),
    ).toEqual({ inputTokens: 20, outputTokens: null, totalTokens: 20, cacheReadTokens: 0 });
  });
  it('keeps a mixed model snapshot output unknown', () => {
    expect(
      museCodeTokenUsage(
        museCodeUsageModels({
          models: [
            { input_tokens: 20, output_tokens: 4, cached_tokens: 0, reasoning_tokens: 0 },
            { input_tokens: 10, output_tokens: 3, cached_tokens: 0, reasoning_tokens: 2 },
          ],
        }),
      ),
    ).toEqual({ inputTokens: 30, outputTokens: null, totalTokens: 30, cacheReadTokens: 0 });
  });
});
