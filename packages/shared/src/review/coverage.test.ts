import { expect, it } from 'vitest';
import { isCappedCoverage } from './coverage.js';

it.each([
  [{ listed: 2, total: 3 }, true],
  [{ listed: 3, total: 3 }, false],
  [{ total: 3 }, false],
  [{ listed: 2 }, false],
  [null, false],
])('reads %j as capped: %s', (coverage, capped) => {
  expect(isCappedCoverage(coverage)).toBe(capped);
});
