import { describe, expect, it } from 'vitest';
import { credentialDestinations } from '../src/forge/known-hosts.js';
import {
  appLoginDestinations,
  mailDestinations,
  providerKeyDestinations,
  sendsSecretElsewhere,
  urlDestination,
} from '../src/schemas/secret-destination.js';
import { isEndpointEnvName } from '../src/constants/secret-env.js';

const moves = (before: string[], after: string[]) => sendsSecretElsewhere(before, after);

describe('where a URL sends', () => {
  it.each([
    ['a path', 'https://app.test/a', 'https://app.test/b?x=1#y'],
    ['the case of the host', 'https://APP.test/', 'https://app.test/'],
    ['the default port spelled out', 'https://app.test:443/', 'https://app.test/'],
    ['surrounding space', '  https://app.test/ ', 'https://app.test/'],
  ])('is the same across %s', (_what, a, b) => {
    expect(urlDestination(a)).toBe(urlDestination(b));
  });

  it.each([
    ['the host', 'https://app.test/', 'https://other.test/'],
    ['a longer host', 'https://app.test/', 'https://app.test.evil.example/'],
    ['the port', 'https://app.test/', 'https://app.test:8443/'],
    ['the scheme', 'https://app.test/', 'http://app.test/'],
    ['a trailing dot', 'https://app.test/', 'https://app.test./'],
    ['the userinfo trick', 'https://app.test/', 'https://app.test@evil.example/'],
    ['text with no scheme', 'app.test/login', 'https://app.test/login'],
    ['another text with no scheme', 'app.test/login', 'app.test/other'],
    ['a data URL', 'data:text/html,a', 'data:text/html,b'],
  ])('differs across %s', (_what, a, b) => {
    expect(urlDestination(a)).not.toBe(urlDestination(b));
  });
});

describe('whether keeping a secret would send it elsewhere', () => {
  it('counts only places that were not sent to before', () => {
    expect(moves(['a', 'b'], ['b'])).toBe(false);
    expect(moves(['a'], [])).toBe(false);
    expect(moves(['a'], ['a', 'b'])).toBe(true);
    expect(moves([], ['a'])).toBe(true);
  });
});

describe('where mail settings send the password', () => {
  const mail = { secure: false, smtpHost: 'relay.internal', smtpPort: 587 };
  it.each([
    ['the host', { smtpHost: 'other.internal' }, true],
    ['the port', { smtpPort: 25 }, true],
    ['TLS on connect', { secure: true }, true],
    ['the case of the host', { smtpHost: 'RELAY.internal' }, false],
    ['no host at all', { smtpHost: '' }, false],
  ])('a change of %s: moves %s', (_what, change, expected) => {
    expect(moves(mailDestinations(mail), mailDestinations({ ...mail, ...change }))).toBe(expected);
  });
  it('a host set after a blank one has nothing to keep it', () => {
    expect(moves(mailDestinations({ ...mail, smtpHost: '' }), mailDestinations(mail))).toBe(true);
  });
});

describe('where the test browser types an app login', () => {
  it('is the login page origin, and nowhere for no page', () => {
    expect(appLoginDestinations({ loginUrl: 'https://app.test/login' })).toEqual([
      'https://app.test',
    ]);
    for (const none of [null, undefined, {}, { loginUrl: '  ' }]) {
      expect(appLoginDestinations(none)).toEqual([]);
    }
  });
});

describe('where a Git credential sends its secret', () => {
  type Credential = { host: string; provider: string; apiBaseUrl: string | null };
  const credential: Credential = { host: 'git.example.com', provider: 'gitea', apiBaseUrl: null };
  const changed = (change: Partial<Credential>, from = credential) =>
    moves(credentialDestinations(from), credentialDestinations({ ...from, ...change }));

  it.each([
    ['the host', { host: 'other.example.com' }, true],
    ['the port', { host: 'git.example.com:8443' }, true],
    ['the case of the host', { host: 'GIT.example.com' }, false],
    ['a forge that calls the same host', { provider: 'gitlab' }, false],
    ['no forge', { provider: '' }, false],
    ['a forge with its API elsewhere', { provider: 'bitbucket_cloud' }, true],
    ['an API base on the same origin', { apiBaseUrl: 'https://git.example.com:443/x' }, false],
  ])('a change of %s: moves %s', (_what, change, expected) => {
    expect(changed(change)).toBe(expected);
  });

  it('counts the API host of a public forge as that host', () => {
    const github: Credential = { host: 'github.com', provider: '', apiBaseUrl: null };
    expect(credentialDestinations(github)).toContain('https://api.github.com');
    for (const provider of ['github', 'gitlab', 'gitea']) {
      expect(changed({ provider }, github), provider).toBe(false);
    }
    expect(changed({ apiBaseUrl: 'https://api.github.com' }, github)).toBe(false);
    // A forge drifted to another adapter on a public host is put right without the secret.
    expect(changed({ provider: 'github' }, { ...github, provider: 'gitlab' })).toBe(false);
    expect(changed({ provider: 'bitbucket_cloud' }, github)).toBe(true);
    expect(changed({ host: 'gitlab.com' }, github)).toBe(true);
  });
});

describe('which env names choose where a CLI sends its key', () => {
  it.each([
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_BEDROCK_BASE_URL',
    'ANTHROPIC_VERTEX_BASE_URL',
    'ANTHROPIC_FOUNDRY_RESOURCE',
    'CLAUDE_CODE_CUSTOM_OAUTH_URL',
    'Z_AI_API_URL',
    'OPENAI_BASE_URL',
    'CODEX_REFRESH_TOKEN_URL_OVERRIDE',
    'GOOGLE_GEMINI_BASE_URL',
    'CODE_ASSIST_ENDPOINT',
    'AWS_ENDPOINT_URL_BEDROCK_RUNTIME',
    'AMP_URL',
    'ANTHROPIC_UNIX_SOCKET',
    'OPENAI_API_BASE',
  ])('%s does', (name) => expect(isEndpointEnvName(name)).toBe(true));

  it.each([
    'ANTHROPIC_MODEL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_EFFORT_LEVEL',
    'GEMINI_CLI_HOME',
    'DATABASE_URL',
    'HTTPS_PROXY',
  ])('%s does not', (name) => expect(isEndpointEnvName(name)).toBe(false));
});

describe('whether a provider edit moves where its key goes', () => {
  type Name = Parameters<typeof providerKeyDestinations>[0];
  type Env = Record<string, string>;
  const gw = 'https://gateway.test';
  const moved = (name: Name, before: Env, after: Env) =>
    moves(providerKeyDestinations(name, before), providerKeyDestinations(name, after));

  it.each<[string, Name, Env, Env]>([
    [
      'another path on the same origin',
      'claude-code',
      { ANTHROPIC_BASE_URL: `${gw}/a` },
      { ANTHROPIC_BASE_URL: `${gw}/b` },
    ],
    ['the vendor spelled out', 'zai', {}, { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' }],
    ['a blank base URL on claude', 'claude-code', {}, { ANTHROPIC_BASE_URL: '' }],
    // The zai adapter reads a blank endpoint as absent and falls back to z.ai's own.
    ['a blank base URL on zai', 'zai', {}, { ANTHROPIC_BASE_URL: '' }],
    ['a blank Z_AI_API_URL on zai', 'zai', {}, { Z_AI_API_URL: '  ' }],
    [
      'the in-stack ollama daemon spelled out',
      'ollama',
      {},
      { ANTHROPIC_BASE_URL: 'http://ollama:11434' },
    ],
    ['ollama.com dropped', 'ollama', { ANTHROPIC_BASE_URL: 'https://ollama.com' }, {}],
    [
      'the raw openrouter gateway dropped',
      'openrouter',
      { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api' },
      {},
    ],
    ['a model variable', 'claude-code', {}, { ANTHROPIC_MODEL: 'x' }],
    [
      'a path on a grok gateway',
      'grok',
      { XAI_API_BASE_URL: `${gw}/a` },
      { XAI_API_BASE_URL: `${gw}/b` },
    ],
    [
      'zai switched to Z_AI_API_URL on the same origin',
      'zai',
      { ANTHROPIC_BASE_URL: gw },
      { Z_AI_API_URL: gw },
    ],
  ])('not across %s', (_what, name, before, after) => {
    expect(moved(name, before, after)).toBe(false);
  });

  it.each<[string, Name, Env, Env]>([
    ['a new claude gateway', 'claude-code', {}, { ANTHROPIC_BASE_URL: gw }],
    [
      'another gateway',
      'muse',
      { ANTHROPIC_BASE_URL: gw },
      { ANTHROPIC_BASE_URL: 'https://other.test' },
    ],
    ['a gateway dropped for the vendor', 'claude-code', { ANTHROPIC_BASE_URL: gw }, {}],
    [
      'the scheme',
      'claude-code',
      { ANTHROPIC_BASE_URL: gw },
      { ANTHROPIC_BASE_URL: 'http://gateway.test' },
    ],
    ['Z_AI_API_URL', 'zai', {}, { Z_AI_API_URL: gw }],
    [
      'a gateway dropped beside a blank Z_AI_API_URL',
      'zai',
      { Z_AI_API_URL: '', ANTHROPIC_BASE_URL: gw },
      { Z_AI_API_URL: '' },
    ],
    [
      'ANTHROPIC_BASE_URL beside Z_AI_API_URL',
      'zai',
      { Z_AI_API_URL: gw },
      { Z_AI_API_URL: gw, ANTHROPIC_BASE_URL: 'https://other.test' },
    ],
    ['openrouter', 'openrouter', {}, { ANTHROPIC_BASE_URL: gw }],
    [
      'an external ollama',
      'ollama',
      {},
      { ANTHROPIC_BASE_URL: 'http://host.docker.internal:11434' },
    ],
    ['codex', 'codex', {}, { OPENAI_BASE_URL: gw }],
    ['gemini', 'gemini', {}, { GOOGLE_GEMINI_BASE_URL: gw }],
    ['the gemini Code Assist endpoint', 'gemini', {}, { CODE_ASSIST_ENDPOINT: gw }],
    ['amp', 'amp', {}, { AMP_URL: gw }],
    ['grok', 'grok', {}, { XAI_BASE_URL: gw }],
    ['bedrock', 'claude-code', {}, { ANTHROPIC_BEDROCK_BASE_URL: gw }],
    ['a foundry resource', 'claude-code', {}, { ANTHROPIC_FOUNDRY_RESOURCE: 'mine' }],
    ['a grok gateway dropped for the default', 'grok', { XAI_API_BASE_URL: gw }, {}],
    [
      'Z_AI_API_URL dropped for the ANTHROPIC_BASE_URL beside it',
      'zai',
      { Z_AI_API_URL: gw, ANTHROPIC_BASE_URL: 'https://other.test' },
      { ANTHROPIC_BASE_URL: 'https://other.test' },
    ],
    [
      'ANTHROPIC_BASE_URL taking the address of an unused variable',
      'claude-code',
      { ANTHROPIC_BEDROCK_BASE_URL: gw },
      { ANTHROPIC_BEDROCK_BASE_URL: gw, ANTHROPIC_BASE_URL: gw },
    ],
  ])('across %s', (_what, name, before, after) => {
    expect(moved(name, before, after)).toBe(true);
  });
});
