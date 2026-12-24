import { describe, expect, it } from 'vitest';
import {
  REVIEW_LENS_SEAT_IDS,
  STEP_MINING_SEATS,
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
