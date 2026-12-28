import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FOREIGN_TEMPLATE,
  bundleDescriptors,
  localTemplateId,
  portableBundleSource,
  type LocalBundle,
} from '../src/project-state/index.js';

describe('localTemplateId with a source two local bundles hold', () => {
  it('reads a zip source as foreign when two bundles hold the same item path', () => {
    const source = 'zip:skills';
    const sourcePath = 'agents/a.md';
    const portableId = `custom:${encodeURIComponent(source)}:${encodeURIComponent(sourcePath)}`;
    const a: LocalBundle = {
      bundleId: 'bundle-a',
      source,
      items: new Map([['item-1', sourcePath]]),
    };
    const b: LocalBundle = {
      bundleId: 'bundle-b',
      source,
      items: new Map([['item-2', sourcePath]]),
    };
    expect(localTemplateId(portableId, [a, b])).toBe(FOREIGN_TEMPLATE);
    expect(localTemplateId(portableId, [b, a])).toBe(FOREIGN_TEMPLATE);
  });

  it('reads a git source as foreign when two bundles hold the same item path', () => {
    const source = 'git:https://example.test/x.git#main';
    const sourcePath = 'agents/a.md';
    const portableId = `custom:${encodeURIComponent(source)}:${encodeURIComponent(sourcePath)}`;
    const a: LocalBundle = {
      bundleId: 'bundle-a',
      source,
      items: new Map([['item-1', sourcePath]]),
    };
    const b: LocalBundle = {
      bundleId: 'bundle-b',
      source,
      items: new Map([['item-2', sourcePath]]),
    };
    expect(localTemplateId(portableId, [a, b])).toBe(FOREIGN_TEMPLATE);
    expect(localTemplateId(portableId, [b, a])).toBe(FOREIGN_TEMPLATE);
  });

  it('reads a single bundle at that source and path back to its ids, as a guard', () => {
    const source = 'zip:skills';
    const sourcePath = 'agents/a.md';
    const portableId = `custom:${encodeURIComponent(source)}:${encodeURIComponent(sourcePath)}`;
    const bundle: LocalBundle = {
      bundleId: 'bundle-a',
      source,
      items: new Map([['item-1', sourcePath]]),
    };
    expect(localTemplateId(portableId, [bundle])).toBe('custom.bundle-a.item-1');
  });
});

describe('portableBundleSource', () => {
  const at = (gitUrl: string) =>
    portableBundleSource({ sourceType: 'git', gitUrl, gitBranch: 'main', name: 'b' });
  const source = (gitUrl: string) => `git:${encodeURIComponent(gitUrl)}#main`;

  it('carries no credential a git URL was typed with', () => {
    const bare = source('https://example.com/b.git');
    expect(at('https://user:secrettoken@example.com/b.git')).toBe(bare);
    expect(at('https://secrettoken@example.com/b.git')).toBe(bare);
    expect(at('https://user:secret@token@example.com/b.git')).toBe(bare);
    expect(at('https://example.com/b.git?access_token=secrettoken')).toBe(bare);
    expect(at('https://example.com/b.git#secrettoken')).toBe(bare);
    expect(at('ssh://git@example.com/b.git?secrettoken')).toBe(
      source('ssh://git@example.com/b.git'),
    );
    expect(at('https://example.com/p@th/b.git')).toBe(source('https://example.com/p@th/b.git'));
    expect(at('ssh://git:secrettoken@example.com/b.git')).toBe(
      source('ssh://git@example.com/b.git'),
    );
    expect(at('git@example.com:b.git')).toBe(source('git@example.com:b.git'));
  });

  it('names one remote alike whatever the case of its scheme and host', () => {
    expect(at('HTTPS://EXAMPLE.COM/b.git')).toBe(source('https://example.com/b.git'));
    expect(at('ssh://Git@Example.COM:2222/b.git')).toBe(source('ssh://Git@example.com:2222/b.git'));
    expect(at('Git@Example.COM:b.git')).toBe(source('Git@example.com:b.git'));
    expect(at('https://example.com/B.git')).toBe(source('https://example.com/B.git'));
  });

  it('names one remote alike with or without its default port', () => {
    expect(at('https://example.com:443/b.git')).toBe(source('https://example.com/b.git'));
    expect(at('HTTP://example.com:80/b.git')).toBe(source('http://example.com/b.git'));
    expect(at('ssh://git@example.com:22/b.git')).toBe(source('ssh://git@example.com/b.git'));
    expect(at('https://example.com:8443/b.git')).toBe(source('https://example.com:8443/b.git'));
    expect(at('https://example.com:4443/b.git')).toBe(source('https://example.com:4443/b.git'));
    expect(at('http://example.com:443/b.git')).toBe(source('http://example.com:443/b.git'));
  });

  it('names a host as the URL standard does, in every form a remote can take', () => {
    const idn = source('https://xn--xample-9ua.com/b.git');
    expect(at('https://éxample.com/b.git')).toBe(idn);
    expect(at('https://XN--XAMPLE-9UA.COM/b.git')).toBe(idn);
    expect(at('https://[0:0:0:0:0:0:0:1]/b.git')).toBe(source('https://[::1]/b.git'));
    expect(at('https://example.com:0443/b.git')).toBe(source('https://example.com/b.git'));
    expect(at('ssh://git@ÉXAMPLE.com:2222/b.git')).toBe(
      source('ssh://git@xn--xample-9ua.com:2222/b.git'),
    );
    expect(at('git@XN--XAMPLE-9UA.COM:b.git')).toBe(source('git@xn--xample-9ua.com:b.git'));
    expect(at('git@0x7f.1:b.git')).toBe(source('git@127.0.0.1:b.git'));
    expect(at('https://ho\\st/b.git')).toBe(source('https://ho/st/b.git'));
    expect(at('ssh://ho\\st/b.git')).toBe(source('ssh://ho\\st/b.git'));
  });

  it('resolves an http(s) path as the URL standard does, and keeps an ssh path as typed', () => {
    const bare = source('https://example.com/b.git');
    expect(at('https://example.com/a/../b.git')).toBe(bare);
    expect(at('https://example.com/./b.git')).toBe(bare);
    expect(at('https://example.com/b.git/')).toBe(source('https://example.com/b.git/'));
    expect(at('https://example.com')).toBe(source('https://example.com/'));
    expect(at('ssh://git@example.com/a/../b.git')).toBe(source('ssh://git@example.com/a/../b.git'));
  });
});

describe('bundleDescriptors', () => {
  const source = 'zip:skills';
  const claimAt = (src: string) => ({ templateId: `custom:${encodeURIComponent(src)}:a.md` });

  it('lists one descriptor per source, named by the smallest name', () => {
    const out = bundleDescriptors(
      [
        { source, name: 'b-name' },
        { source, name: 'Z-name' },
        { source, name: 'a-name' },
        { source: 'zip:other', name: 'other' },
      ],
      [],
      [],
    );
    expect(out).toEqual([
      { source, name: 'Z-name' },
      { source: 'zip:other', name: 'other' },
    ]);
  });

  it('keeps a base descriptor no local bundle holds while a claim names its source', () => {
    const base = [{ source, name: 'theirs' }];
    expect(bundleDescriptors([], base, [claimAt(source)])).toEqual(base);
    expect(bundleDescriptors([], base, [claimAt('zip:other')])).toEqual([]);
    expect(bundleDescriptors([], base, [{ templateId: 'agent.code-reviewer' }])).toEqual([]);
  });

  it('lets a local bundle name its source over the base descriptor', () => {
    expect(
      bundleDescriptors(
        [{ source, name: 'mine' }],
        [{ source, name: 'theirs' }],
        [claimAt(source)],
      ),
    ).toEqual([{ source, name: 'mine' }]);
  });
});

describe('portable Git bundle source compatibility', () => {
  const id = (gitUrl: string) =>
    portableBundleSource({ sourceType: 'git', gitUrl, gitBranch: null, name: 'b' });
  it.each([
    ['ssh://git@host.example/org/repo@v2', 'git:ssh%3A%2F%2Fgit%40host.example%2Forg%2Frepo%40v2#'],
    ['https://example.com/p@th/b.git', 'git:https%3A%2F%2Fexample.com%2Fp%40th%2Fb.git#'],
    ['HTTPS://EXAMPLE.COM:443/a/../b?x@y', 'git:https%3A%2F%2Fexample.com%2Fb#'],
    ['ssh://Git@EXAMPLE.com:22/b', 'git:ssh%3A%2F%2FGit%40example.com%2Fb#'],
    ['git@example.com:org/b', 'git:git%40example.com%3Aorg%2Fb#'],
    ['http://localhost:3000/a@b', 'git:http%3A%2F%2Flocalhost%3A3000%2Fa%40b#'],
  ])('keeps the exact source id for %s', (url, expected) => expect(id(url)).toBe(expected));

  it('uses the last @ before the end of the destination path', () => {
    const source = id('https://user:a@b/c@host.test/repo');
    for (const prefix of ['user:d@e#/f', 'user:12/a?b', 'token/part?tail', '/a/b', 'a/b@c']) {
      expect(id(`https://${prefix}@host.test/repo`) === source).toBe(true);
    }
  });

  it.each(['?', '#', '/', '/x?', '@x/'])(
    'omits all parts of an ambiguous source, case %#',
    (separator) => {
      const prefix = 'x' + randomBytes(8).toString('hex');
      const suffix = randomBytes(8).toString('hex');
      const url = `https://${prefix}${separator}${suffix}@example.test/repo`;
      const source = decodeURIComponent(id(url));
      for (const part of [prefix, suffix, 'example.test'])
        expect(source.includes(part)).toBe(false);
      const rotated = `https://other${separator}replacement@example.test/repo`;
      expect(id(url) === id(rotated)).toBe(true);
      expect(id(url) === id(rotated + '?token=private#hidden')).toBe(true);
      expect(id(url) === id(rotated + '?contact=a@b')).toBe(true);
      expect(id(url) === id(rotated + '#owner@team')).toBe(true);
      expect(id(url) === id(rotated.replace('example.test', 'other.test'))).toBe(false);
      expect(id(url) === id(rotated.replace('https:', 'ssh:'))).toBe(false);
      expect(id(url) === id(url + '2')).toBe(false);
    },
  );
});
