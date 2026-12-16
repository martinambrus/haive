import { describe, expect, it } from 'vitest';
import { isBudgetHeld, budgetResumeNotice } from './task-state';
import { taskBadgeKind, taskMenuKeys } from './task-state';
import { taskTone } from './task-tone';

describe('structural budget holds', () => {
  it('uses the park marker, never limit bands or message text', () => {
    expect(
      isBudgetHeld({ status: 'running', budgetParkedAt: 'stamp', budget: { parkedAt: 'stamp' } }),
    ).toBe(true);
    expect(
      isBudgetHeld({
        status: 'running',
        budget: { parkedAt: null },
        statusMessage: 'budget exceeded',
      } as never),
    ).toBe(false);
    expect(isBudgetHeld({ status: 'running', budget: null })).toBe(false);
  });
  it('uses the row latch even when the budget loader failed or disagrees', () => {
    for (const budget of [null, { parkedAt: null }]) {
      const task = { status: 'running', budgetParkedAt: 'stamp', budget };
      expect(isBudgetHeld(task)).toBe(true);
      expect(taskMenuKeys(task, { stepRunning: false })).toEqual(['resume', 'cancel']);
    }
    expect(
      isBudgetHeld({ status: 'running', budgetParkedAt: null, budget: { parkedAt: 'stale' } }),
    ).toBe(false);
    expect(
      isBudgetHeld({ status: 'running', deadAt: 'dead', budgetParkedAt: 'stamp', budget: null }),
    ).toBe(false);
  });
  it.each(['completed', 'cancelled', 'failed'])('ignores a stale hold on terminal %s', (status) => {
    const task = { status, budgetParkedAt: 'stamp', budget: { parkedAt: 'stamp' } };
    expect(isBudgetHeld(task)).toBe(false);
    expect(taskMenuKeys(task, { stepRunning: false })).not.toContain('resume');
  });
  it('offers Resume for a live hold and respects a locked manual pause', () => {
    const task = { status: 'running', budgetParkedAt: 'stamp', budget: { parkedAt: 'stamp' } };
    expect(taskMenuKeys(task, { stepRunning: false })).toEqual(['resume', 'cancel']);
    expect(
      taskMenuKeys({ ...task, pausedAt: 'manual', pauseLocked: true }, { stepRunning: false }),
    ).toEqual(['cancel']);
    expect(taskMenuKeys({ ...task, pausedAt: 'manual' }, { stepRunning: false })).toEqual([
      'resume',
      'cancel',
    ]);
  });
  it('badges the list raw marker as paused', () => {
    expect(taskBadgeKind({ status: 'running', budgetParkedAt: 'stamp' })).toBe('paused');
    expect(taskTone({ status: 'running', budgetParkedAt: 'stamp' })).toBe('waiting');
    expect(taskTone({ status: 'completed', budgetParkedAt: 'stamp' })).toBe('idle');
  });
  it('reads refusal figures only from the structural code', () => {
    const error = {
      status: 409,
      code: 'task_budget_exceeded',
      message: 'arbitrary',
      body: { budget: { totalTokens: 110, tokenLimit: 100, costUsd: '3.5000', costLimitUsd: '3' } },
    };
    expect(budgetResumeNotice(error)).toContain('110 / 100 tokens');
    expect(budgetResumeNotice(error)).toContain('$3.5000 / $3 USD');
    expect(budgetResumeNotice({ ...error, code: 'other' })).toBeNull();
  });
});
