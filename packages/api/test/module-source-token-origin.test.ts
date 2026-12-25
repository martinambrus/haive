import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keptTokenMovesOrigin } from '../src/modules/sources.js';

const stored = { hasToken: true, url: 'https://example.com/alpha.git' };
const elsewhere = 'https://other.example.com/alpha.git';
const token = randomBytes(24).toString('hex');

describe('keptTokenMovesOrigin', () => {
  it.each([
    ['another host', stored, { url: elsewhere }],
    ['another port', stored, { url: 'https://example.com:8443/alpha.git' }],
    ['another scheme', { ...stored, url: 'http://example.com/alpha.git' }, { url: stored.url }],
    ['a token field sent empty', stored, { url: elsewhere, token: '' }],
    ['a stored registry row, which has no URL', { ...stored, url: null }, { url: stored.url }],
    ['a stored URL that does not parse', { ...stored, url: 'not a url' }, { url: stored.url }],
  ])('refuses %s', (_case, previous, edit) => {
    expect(keptTokenMovesOrigin(previous, edit)).toBe(true);
  });

  it.each([
    ['another path on the same origin', stored, { url: 'https://example.com/other.git' }],
    ['the default port and host case', stored, { url: 'https://EXAMPLE.com:443/alpha.git' }],
    ['a new token with the new host', stored, { url: elsewhere, token }],
    ['an explicit clear', stored, { url: elsewhere, clearToken: true }],
    ['a source that holds no token', { ...stored, hasToken: false }, { url: elsewhere }],
  ])('allows %s', (_case, previous, edit) => {
    expect(keptTokenMovesOrigin(previous, edit)).toBe(false);
  });
});
