import { describe, expect, it } from 'vitest';
import { evaluateTaskBudget, addBudgetUsd } from '../src/task-budget.js';
import { taskBudgetLimitsSchema, taskBudgetPatchSchema } from '../src/schemas/task-budget.js';
import { createTaskRequestSchema } from '../src/schemas/tasks.js';

describe('task budget exact thresholds', () => {
  for (const [used, band] of [
    [49, 0],
    [50, 50],
    [74, 50],
    [75, 75],
    [89, 75],
    [90, 90],
    [99, 90],
    [100, 100],
  ] as const) {
    it(`tokens ${used}%`, () => {
      expect(
        evaluateTaskBudget(
          { tokenLimit: 100, costLimitUsd: null },
          { totalTokens: used, costUsd: '999' },
        ),
      ).toEqual({ tokenBand: band, costBand: null, exceeded: used >= 100, partial: false });
    });
    it(`USD ${used}%`, () => {
      expect(
        evaluateTaskBudget(
          { tokenLimit: null, costLimitUsd: '1' },
          { totalTokens: 999, costUsd: used === 100 ? '1' : `0.${used}` },
        ),
      ).toEqual({ tokenBand: null, costBand: band, exceeded: used >= 100, partial: false });
    });
  }
  it('rounds a fractional token total up before comparing the limit', () => {
    expect(
      evaluateTaskBudget(
        { tokenLimit: 100, costLimitUsd: null },
        { totalTokens: 99.1, costUsd: '0' },
      ),
    ).toMatchObject({ tokenBand: 100, exceeded: true, partial: false });
  });
  it.each([NaN, Infinity, -Infinity])('treats non-finite tokens %s as unknown', (totalTokens) => {
    expect(
      evaluateTaskBudget({ tokenLimit: 100, costLimitUsd: '1' }, { totalTokens, costUsd: '1' }),
    ).toMatchObject({ tokenBand: null, costBand: 100, exceeded: true, partial: true });
  });
  it('does not round a decimal just below the limit up', () => {
    expect(
      evaluateTaskBudget(
        { tokenLimit: null, costLimitUsd: '1' },
        { totalTokens: 0, costUsd: '0.9999' },
      ),
    ).toEqual({ tokenBand: null, costBand: 90, exceeded: false, partial: false });
    expect(
      evaluateTaskBudget(
        { tokenLimit: null, costLimitUsd: '0.0002' },
        { totalTokens: 0, costUsd: '0.0001' },
      ).costBand,
    ).toBe(50);
  });
  it('either dimension can exceed independently', () => {
    for (const usage of [
      { totalTokens: 100, costUsd: '0' },
      { totalTokens: 0, costUsd: '1' },
    ])
      expect(evaluateTaskBudget({ tokenLimit: 100, costLimitUsd: '1' }, usage).exceeded).toBe(true);
    expect(
      evaluateTaskBudget(
        { tokenLimit: null, costLimitUsd: null },
        { totalTokens: 999, costUsd: '999' },
      ).exceeded,
    ).toBe(false);
  });
  it('uses integer arithmetic near the safe token bound', () => {
    expect(
      evaluateTaskBudget(
        { tokenLimit: Number.MAX_SAFE_INTEGER, costLimitUsd: null },
        { totalTokens: Number.MAX_SAFE_INTEGER - 1, costUsd: '0' },
      ).tokenBand,
    ).toBe(90);
  });
  it('adds money without floating point loss or display rounding', () => {
    expect(addBudgetUsd('0.1', '0.2', '0.00000001')).toBe('0.30000001');
  });
});

describe('budget requests', () => {
  for (const tokenLimit of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    it(`refuses token limit ${tokenLimit}`, () => {
      expect(taskBudgetLimitsSchema.safeParse({ tokenLimit, costLimitUsd: null }).success).toBe(
        false,
      );
    });
  }
  for (const costLimitUsd of ['0', '-1', '1.00001', '100000000', 'NaN']) {
    it(`refuses USD limit ${costLimitUsd}`, () => {
      expect(taskBudgetLimitsSchema.safeParse({ tokenLimit: null, costLimitUsd }).success).toBe(
        false,
      );
    });
  }
  it('accepts explicit off and precise decimal limits', () => {
    expect(taskBudgetLimitsSchema.parse({ tokenLimit: null, costLimitUsd: '0.0001' })).toEqual({
      tokenLimit: null,
      costLimitUsd: '0.0001',
    });
    expect(taskBudgetPatchSchema.parse({ tokenLimit: null })).toEqual({ tokenLimit: null });
    expect(taskBudgetPatchSchema.safeParse({}).success).toBe(false);
  });
  it('preserves a create override including explicit off', () => {
    expect(
      createTaskRequestSchema.parse({
        type: 'workflow',
        title: 'budget',
        description: 'fixture task',
        budget: { tokenLimit: 10, costLimitUsd: null },
      }).budget,
    ).toEqual({ tokenLimit: 10, costLimitUsd: null });
  });
});
