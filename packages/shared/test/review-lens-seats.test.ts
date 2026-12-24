import { describe, expect, it } from 'vitest';
import {
  ADVERSARY_SEAT_IDS,
  REVIEW_LENS_SEAT_IDS,
  STEP_MINING_SEATS,
  adversarySeatRuns,
  codeReviewSeatRuns,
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
