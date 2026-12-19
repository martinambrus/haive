import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ENDPOINT_ENV_NAMES, assertEndpointAllowlisted } from '../src/benchmark/egress-endpoint.js';
import {
  EGRESS_REFUSAL_CODES,
  EgressRefusal,
  toProofDetail,
} from '../src/benchmark/egress-refusal.js';

const hex = (n = 6): string => randomBytes(n).toString('hex');
const NAME = 'ANTHROPIC_BASE_URL';
const refusal = (env: Record<string, string>, domains: string[]): EgressRefusal => {
  try {
    assertEndpointAllowlisted(env, domains);
  } catch (e) {
    expect(e).toBeInstanceOf(EgressRefusal);
    return e as EgressRefusal;
  }
  throw new Error('expected a refusal');
};

describe('assertEndpointAllowlisted', () => {
  it('lists exactly the five endpoint variables', () => {
    expect([...ENDPOINT_ENV_NAMES].sort()).toEqual(
      [
        'ANTHROPIC_BASE_URL',
        'GEMINI_BASE_URL',
        'GOOGLE_GEMINI_BASE_URL',
        'OPENAI_API_BASE',
        'OPENAI_BASE_URL',
      ].sort(),
    );
  });

  it('registers the refusal code and maps it to egress_mismatch', () => {
    expect(EGRESS_REFUSAL_CODES).toContain('egress_endpoint_not_allowlisted');
    expect(toProofDetail('egress_endpoint_not_allowlisted' as never)).toBe('egress_mismatch');
  });

  it.each([
    ['allowed apex', 'https://api.anthropic.com/v1', ['api.anthropic.com']],
    [
      'allowed apex, trailing dot, upper case',
      'https://API.Anthropic.com./v1',
      ['api.anthropic.com'],
    ],
    ['subdomain of a wildcard entry', 'https://eu.ollama.com', ['ollama.com', '*.ollama.com']],
    ['apex of a bare entry (squid .x form)', 'http://ollama.com:8080', ['ollama.com']],
    ['subdomain of a bare entry (squid .x form)', 'https://a.b.ollama.com', ['ollama.com']],
    [
      'x.* form with one label',
      'https://generativelanguage.googleapis.com',
      ['generativelanguage.googleapis.*'],
    ],
  ])('passes %s', (_n, url, domains) => {
    expect(() => assertEndpointAllowlisted({ [NAME]: url }, domains)).not.toThrow();
  });

  it('passes with no endpoint variable at all', () => {
    expect(() => assertEndpointAllowlisted({ OTHER: 'x' }, ['api.anthropic.com'])).not.toThrow();
    expect(() => assertEndpointAllowlisted({}, [])).not.toThrow();
  });

  it.each(ENDPOINT_ENV_NAMES.map((n) => [n]))('checks %s', (name) => {
    const e = refusal({ [name]: 'https://evil.example' }, ['api.anthropic.com']);
    expect(e.detail).toBe(name);
  });

  const userinfoSecret = hex(8);
  const bad: Array<[string, string, string[]]> = [
    ['suffix host', 'https://api.anthropic.com.evil.example', ['api.anthropic.com']],
    ['prefix without a dot boundary', 'https://evilapi.anthropic.com', ['api.anthropic.com']],
    ['parent of the allowed host', 'https://anthropic.com', ['api.anthropic.com']],
    ['sibling of the allowed host', 'https://other.anthropic.com', ['api.anthropic.com']],
    [
      'userinfo trick',
      `https://api.anthropic.com:${userinfoSecret}@evil.example`,
      ['api.anthropic.com'],
    ],
    ['IPv4 literal', 'http://10.0.0.5:11434', ['10.0.0.5', 'api.anthropic.com']],
    ['IPv6 literal', 'http://[::1]:11434', ['api.anthropic.com']],
    [
      'in-stack host against the ollama profile',
      'http://ollama.internal:11434',
      ['ollama.com', '*.ollama.com'],
    ],
    ['non-URL', 'not a url', ['api.anthropic.com']],
    ['empty value', '', ['api.anthropic.com']],
    ['ftp scheme', 'ftp://api.anthropic.com', ['api.anthropic.com']],
    ['x.* with two labels', 'https://a.b.googleapis.com', ['b.googleapis.*']],
    ['x.* with a subdomain in front', 'https://a.googleapis.com', ['googleapis.*']],
    ['mid-label wildcard entry matches nothing', 'https://a.example.com', ['a*.example.com']],
    ['empty allowlist', 'https://api.anthropic.com', []],
  ];
  it.each(bad)('refuses %s with the variable name only', (_n, url, domains) => {
    const e = refusal({ [NAME]: url }, domains);
    expect(e.code).toBe('egress_endpoint_not_allowlisted');
    expect(e.detail).toBe(NAME);
    expect(e.message).not.toContain(userinfoSecret);
    expect(e.message).not.toContain('evil');
    expect(e.proof).toBe('egress_mismatch');
  });

  it('refuses when only one of several variables is outside the list', () => {
    const e = refusal(
      { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', OPENAI_BASE_URL: 'https://evil.example' },
      ['api.anthropic.com'],
    );
    expect(e.detail).toBe('OPENAI_BASE_URL');
  });
});
