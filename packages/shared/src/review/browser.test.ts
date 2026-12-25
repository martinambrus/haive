import { expect, it } from 'vitest';
import { isContradictoryBrowserPass } from './browser.js';

it.each([
  [{ passed: true, failures: [{}] }, true],
  [{ passed: true, visualVerdict: 'UNSTYLED' }, true],
  [{ passed: true, failures: [], visualVerdict: 'STYLED' }, false],
  [{ passed: false, failures: [{}], visualVerdict: 'UNSTYLED' }, false],
  [{ passed: true, failures: 'HTTP 500' }, false],
  [null, false],
])('reads %j as a contradictory pass: %s', (output, contradictory) => {
  expect(isContradictoryBrowserPass(output)).toBe(contradictory);
});
