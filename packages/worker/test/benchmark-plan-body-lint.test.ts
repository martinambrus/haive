import { expect, it } from 'vitest';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';

it('keeps controller-only plan bodies intact without contestant prose linting', () => {
  const p = authoredPacket();
  p.authoring.plan[0]!.body = 'Anthropic hidden-test controller note.';
  expect(() => decodeAuthoring(p.authoring, p)).not.toThrow();
  expect(decodeAuthoring(p.authoring, p).plan).toEqual(p.authoring.plan);
});
it('still lints the plan titles that the skeleton delivers', () => {
  const p = authoredPacket();
  p.authoring.plan[0]!.title = 'Anthropic controller note';
  expect(() => decodeAuthoring(p.authoring, p)).toThrow('Author-family prose leakage');
});
