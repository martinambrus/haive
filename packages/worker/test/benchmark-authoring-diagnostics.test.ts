import { expect, it } from 'vitest';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';

it.each([
  ['packId', 'another-pack', 'Wrong pack identity'],
  ['family', 'another-family', 'Wrong author family'],
])('identifies an authoring %s mismatch', (field, value, message) => {
  const packet = authoredPacket();
  expect(() => decodeAuthoring({ ...packet.authoring, [field]: value }, packet)).toThrowError(
    new Error(message),
  );
});
