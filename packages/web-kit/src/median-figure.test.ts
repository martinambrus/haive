import { describe, expect, it } from 'vitest';
import { medianFigure } from './median-figure.js';

describe('medianFigure', () => {
  it('greys a median of fewer than five and names its count', () => {
    expect(medianFigure(4, 'median error')).toEqual({
      hint: 'median error · n=4',
      tone: 'text-neutral-400',
    });
  });

  it('does not grey a median of five', () => {
    expect(medianFigure(5, 'median error')).toEqual({
      hint: 'median error · n=5',
      tone: 'text-neutral-100',
    });
  });
});
