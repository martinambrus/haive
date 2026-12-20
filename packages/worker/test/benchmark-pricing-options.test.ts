import { expect, it } from 'vitest';
import type { ObservationPortOptions } from '../src/benchmark/observation-port.js';

it('T871-G retired price options are absent from the port contract', () => {
  const removed: Extract<keyof ObservationPortOptions, 'priceRows' | 'priceGate'> extends never
    ? true
    : false = true;
  expect(removed).toBe(true);
});
