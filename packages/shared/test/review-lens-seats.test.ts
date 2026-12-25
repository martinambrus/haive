import { describe, expect, it } from 'vitest';
import {
  ADVERSARY_SEAT_IDS,
  REFUTER_SEAT_IDS,
  REVIEW_LENS_SEAT_IDS,
  VERIFIER_SEAT_IDS,
  STEP_MINING_SEATS,
  adversarialQaRuns,
  adversarySeatRuns,
  codeReviewSeatRuns,
  refuterSeatRuns,
  verifierSeatRuns,
} from '../src/step-engine/types.js';

describe('codeReviewSeatRuns', () => {
  it.each([
    ['standard', ['operational-reviewer']],
    ['enterprise', [...REVIEW_LENS_SEAT_IDS]],
    ['none', []],
    ['poc', []],
    [null, []],
    [undefined, []],
  ] as const)('runs the lenses of level %s', (level, lenses) => {
    expect(REVIEW_LENS_SEAT_IDS.filter((id) => codeReviewSeatRuns(id, level))).toEqual(lenses);
    expect(codeReviewSeatRuns('peer-reviewer', level)).toBe(true);
    expect(codeReviewSeatRuns('refuter:reach', level)).toBe(true);
  });

  it('names the 08c lens seats in the order the registry lists them', () => {
    const registered = STEP_MINING_SEATS['08c-code-review']!.map((seat) => seat.id).filter((id) =>
      (REVIEW_LENS_SEAT_IDS as readonly string[]).includes(id),
    );
    expect(registered).toEqual([...REVIEW_LENS_SEAT_IDS]);
  });
});

describe('adversarialQaRuns', () => {
  it.each([
    ['poc', true],
    ['standard', true],
    ['enterprise', true],
    ['none', false],
    ['', false],
    [null, false],
    [undefined, false],
  ] as const)('runs 08d at level %s: %s', (level, runs) => {
    expect(adversarialQaRuns(level)).toBe(runs);
  });
});

describe('adversarySeatRuns', () => {
  it.each([
    ['poc', ADVERSARY_SEAT_IDS.slice(0, 2)],
    ['standard', ADVERSARY_SEAT_IDS.slice(0, 4)],
    ['enterprise', [...ADVERSARY_SEAT_IDS]],
    ['none', []],
    [null, []],
    [undefined, []],
  ] as const)('runs the adversaries of level %s', (level, seats) => {
    expect(ADVERSARY_SEAT_IDS.filter((id) => adversarySeatRuns(id, level))).toEqual(seats);
    expect(adversarySeatRuns('qa-verify:execute', level)).toBe(true);
  });

  it('names the 08d adversary seats in the order the registry lists them', () => {
    const registered = STEP_MINING_SEATS['08d-adversarial-qa']!.map((seat) => seat.id).filter(
      (id) => (ADVERSARY_SEAT_IDS as readonly string[]).includes(id),
    );
    expect(registered).toEqual([...ADVERSARY_SEAT_IDS]);
  });
});

describe('refuterSeatRuns', () => {
  it.each([
    [true, 3, [...REFUTER_SEAT_IDS]],
    [true, 4, [...REFUTER_SEAT_IDS]],
    [false, 3, []],
    [true, 0, []],
    [true, 1, []],
    [true, 2, []],
  ] as const)('with enabled=%s and %s lenses', (enabled, lensCount, seats) => {
    const settings = { enabled, lensCount };
    expect(REFUTER_SEAT_IDS.filter((id) => refuterSeatRuns(id, settings))).toEqual(seats);
    expect(refuterSeatRuns('peer-reviewer', settings)).toBe(true);
    expect(refuterSeatRuns('qa-verify:execute', settings)).toBe(true);
  });

  it('names the 08c refuter seats in the order the registry lists them', () => {
    const registered = STEP_MINING_SEATS['08c-code-review']!.map((seat) => seat.id).filter((id) =>
      id.startsWith('refuter:'),
    );
    expect(registered).toEqual([...REFUTER_SEAT_IDS]);
  });
});

describe('verifierSeatRuns', () => {
  it.each([
    [true, 3, [...VERIFIER_SEAT_IDS]],
    [true, 4, [...VERIFIER_SEAT_IDS]],
    [false, 3, []],
    [true, 0, []],
    [true, 1, []],
    [true, 2, []],
  ] as const)('with enabled=%s and %s lenses', (enabled, lensCount, seats) => {
    const settings = { enabled, lensCount };
    expect(VERIFIER_SEAT_IDS.filter((id) => verifierSeatRuns(id, settings))).toEqual(seats);
    expect(verifierSeatRuns('edge-case-breaker', settings)).toBe(true);
    expect(verifierSeatRuns('refuter:reach', settings)).toBe(true);
  });

  it('names the 08d verifier seats in the order the registry lists them', () => {
    const registered = STEP_MINING_SEATS['08d-adversarial-qa']!.map((seat) => seat.id).filter(
      (id) => id.startsWith('qa-verify:'),
    );
    expect(registered).toEqual([...VERIFIER_SEAT_IDS]);
  });
});

describe('the single generic refuter and PoC verifier', () => {
  const ids = (stepId: string) => STEP_MINING_SEATS[stepId]!.map((seat) => seat.id);

  it('are registered seats', () => {
    expect(ids('08c-code-review')).toContain('refuter');
    expect(ids('08d-adversarial-qa')).toContain('qa-verify');
  });

  it.each([
    [true, 0, true],
    [true, 1, true],
    [true, 2, true],
    [true, 3, false],
    [true, 4, false],
    [false, 1, false],
    [false, 3, false],
  ] as const)('lists the refuter at enabled=%s with %s lenses: %s', (enabled, lensCount, runs) => {
    expect(refuterSeatRuns('refuter', { enabled, lensCount })).toBe(runs);
  });

  // 08d's advisory tier always asks one generic verifier, whatever the lens count.
  it.each([
    [true, 1, true],
    [true, 3, true],
    [false, 1, false],
    [false, 3, false],
  ] as const)('lists the verifier at enabled=%s with %s lenses: %s', (enabled, lensCount, runs) => {
    expect(verifierSeatRuns('qa-verify', { enabled, lensCount })).toBe(runs);
  });
});
