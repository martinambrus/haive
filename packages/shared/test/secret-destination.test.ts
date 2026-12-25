import { describe, expect, it } from 'vitest';
import { credentialDestinations } from '../src/forge/known-hosts.js';
import {
  appLoginDestinations,
  mailDestinations,
  sendsSecretElsewhere,
  urlDestination,
} from '../src/schemas/secret-destination.js';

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
