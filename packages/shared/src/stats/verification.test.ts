import { describe, expect, it } from 'vitest';
import { summarizeVerificationStamps, VERIFICATION_CHECKS } from './verification.js';

const ZERO = { passed: 0, failed: 0, not_run: 0, accepted_risk: 0, stale: 0, none: 0 };
const all = (result: string) =>
  Object.fromEntries(VERIFICATION_CHECKS.map((check) => [check, result]));
const stamp = (extra: Record<string, unknown> = {}) => ({
  version: 1,
  round: 0,
  build: null,
  checks: all('passed'),
  ...extra,
});

describe('summarizeVerificationStamps', () => {
  it('gives nine zero rows in check order with all six results for no commits', () => {
    expect(summarizeVerificationStamps([])).toEqual({
      stamped: 0,
      unstamped: 0,
      checks: VERIFICATION_CHECKS.map((check) => ({ check, counts: ZERO })),
    });
  });

  it('counts each result per check', () => {
    const summary = summarizeVerificationStamps([
      stamp(),
      stamp({ checks: { ...all('failed'), tests: 'not_run', lint: 'accepted_risk' } }),
      stamp({ build: 'abc', checks: { ...all('stale'), tests: 'none' } }),
    ]);
    expect(summary.stamped).toBe(3);
    expect(summary.unstamped).toBe(0);
    expect(summary.checks.map((row) => row.check)).toEqual([...VERIFICATION_CHECKS]);
    expect(summary.checks[0]!.counts).toEqual({ ...ZERO, passed: 1, not_run: 1, none: 1 });
    expect(summary.checks[1]!.counts).toEqual({ ...ZERO, passed: 1, accepted_risk: 1, stale: 1 });
    expect(summary.checks[2]!.counts).toEqual({ ...ZERO, passed: 1, failed: 1, stale: 1 });
  });

  const { smoke: _smoke, ...missingCheck } = all('passed');
  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'passed'],
    ['a number', 1],
    ['version 2', stamp({ version: 2 })],
    ['a non-integer round', stamp({ round: 1.5 })],
    ['a bad build', stamp({ build: 7 })],
    ['no checks', stamp({ checks: null })],
    ['a missing check', stamp({ checks: missingCheck })],
    ['an unknown result', stamp({ checks: { ...all('passed'), qa: 'skipped' } })],
  ])('counts %s as unstamped and adds nothing', (_name, value) => {
    const summary = summarizeVerificationStamps([value]);
    expect(summary).toMatchObject({ stamped: 0, unstamped: 1 });
    expect(summary.checks.every((row) => Object.values(row.counts).every((n) => n === 0))).toBe(
      true,
    );
  });
});
