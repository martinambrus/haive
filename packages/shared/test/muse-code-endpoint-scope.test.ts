import { expect, it } from 'vitest';
import { providerKeyDestinations } from '../src/schemas/secret-destination.js';

it('keeps META_DATABASE_URL outside Codex destinations', () => {
  expect(providerKeyDestinations('codex', { META_DATABASE_URL: 'https://other.invalid' })).toEqual(
    providerKeyDestinations('codex', {}),
  );
});
it('keeps META_DATABASE_URL inside native Muse destinations', () => {
  expect(
    providerKeyDestinations('muse-code', { META_DATABASE_URL: 'https://other.invalid' }),
  ).toEqual(['https://other.invalid']);
});
