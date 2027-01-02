import { adminGitOwner } from '../../test/support/git-owner.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from '@haive/database';
import { gitRun } from './git-exec.js';
import {
  detectOrigin,
  getOriginUrl,
  originGitRun,
  pushBranch,
  OriginUrlError,
} from './git-push.js';
import { fetchOrigin } from '../plan/merge.js';

const dirs: string[] = [];
const db = {} as Database;
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function repo(bare = false): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 't388-origin-'));
  dirs.push(dir);
  expect((await gitRun(dir, ['init', ...(bare ? ['--bare'] : []), '-b', 'main'])).code).toBe(0);
  if (!bare) {
    expect(
      (
        await gitRun(dir, [
          '-c',
          'user.name=T',
          '-c',
          'user.email=t@example.test',
          'commit',
          '--allow-empty',
          '-m',
          'seed',
        ])
      ).code,
    ).toBe(0);
  }
  return dir;
}
describe('origin URL boundary', () => {
  it('refuses an absent origin even when git would rewrite the bare remote name', async () => {
    const work = await repo();
    await gitRun(work, ['config', 'url.http://127.0.0.1:1/repo.insteadOf', 'origin']);
    expect(await getOriginUrl(work)).toBeNull();
    expect((await gitRun(work, ['ls-remote', '--get-url', 'origin'])).stdout.trim()).toBe(
      'http://127.0.0.1:1/repo',
    );
    await expect(originGitRun(work, ['fetch', 'origin'], adminGitOwner)).rejects.toThrow(
      'origin remote is not configured',
    );
  });
  it.each(['url', 'pushurl'])(
    'refuses a local %s before a helper reaches the second repository',
    async (key) => {
      const work = await repo();
      const target = await repo(true);
      await gitRun(work, [
        'remote',
        'add',
        'origin',
        key === 'url' ? target : 'https://example.test/r',
      ]);
      if (key === 'pushurl') await gitRun(work, ['config', 'remote.origin.pushurl', target]);
      if (key === 'url') await gitRun(work, ['push', target, 'main']);
      const operation =
        key === 'pushurl'
          ? pushBranch({
              approvedOrigin: 'https://example.test/r',
              cwd: work,
              branch: 'main',
              setUpstream: false,
              db,
              userId: 'u',
            })
          : fetchOrigin({ repoPath: work, branch: 'main', db, userId: 'u' });
      await expect(operation).rejects.toMatchObject({ name: 'OriginUrlError' });
      if (key === 'pushurl')
        expect(
          (await gitRun(target, ['rev-parse', '--verify', '--quiet', 'refs/heads/main'])).code,
        ).toBe(1);
    },
  );
  it.each(['url', 'pushurl'])('checks every %s including a second unsafe value', async (key) => {
    const work = await repo();
    await gitRun(work, ['remote', 'add', 'origin', 'https://example.test/r']);
    if (key === 'pushurl')
      await gitRun(work, ['config', '--add', 'remote.origin.pushurl', 'ssh://git@example.test/r']);
    await gitRun(work, [
      'config',
      '--add',
      `remote.origin.${key}`,
      path.join(tmpdir(), 'other-user'),
    ]);
    await expect(getOriginUrl(work)).rejects.toMatchObject({ name: 'OriginUrlError' });
    await expect(detectOrigin(work)).rejects.toThrow(path.join(tmpdir(), 'other-user'));
  });
  it('validates a pushInsteadOf rewrite even when the fetch URL is allowed', async () => {
    const work = await repo();
    await gitRun(work, ['remote', 'add', 'origin', 'https://example.test/r']);
    await gitRun(work, [
      'config',
      `url.${path.join(tmpdir(), 'other-user')}.pushInsteadOf`,
      'https://example.test/',
    ]);
    expect((await gitRun(work, ['remote', 'get-url', '--all', 'origin'])).stdout.trim()).toBe(
      'https://example.test/r',
    );
    await expect(getOriginUrl(work)).rejects.toMatchObject({ name: 'OriginUrlError' });
  });
  it('validates the rewritten URL git actually uses', async () => {
    const work = await repo();
    await gitRun(work, ['remote', 'add', 'origin', 'https://example.test/r']);
    await gitRun(work, [
      'config',
      `url.${path.join(tmpdir(), 'other-user')}.insteadOf`,
      'https://example.test/',
    ]);
    await expect(getOriginUrl(work)).rejects.toMatchObject({ name: 'OriginUrlError' });
  });
  it.each([
    ['file://user:secret@host/repo', 'file:'],
    ['ext://user:secret@host/repo', 'ext://host/repo'],
    ['ext:://user:secret@host/repo', 'ext:://host/repo'],
    ['https://user:pa/ss@host/x', 'https: [withheld]'],
    ['user:secret@host:repo', 'host:repo'],
    ['user:pa@ss@host:path', 'host:path'],
    // A question mark before @ could start a query. Showing the apparent host
    // would expose the query tail even in a schemeless address.
    ['user:pa?ss@host:path', '(unparseable URL)'],
    ['user:pa?ss@host/path', '(unparseable URL)'],
    ['git://u:12?x@host/x', 'git: [withheld]'],
    ['git://host/x#secret', 'git://host/x'],
    ['user:secret@host:path#secret', 'host:path'],
    ['git://host/x?token=secret', 'git://host/x'],
    ['file:///home/me@corp/x.git', 'file:///home/me@corp/x.git'],
    ['ext://user:secret@host/x?token=secret', 'ext://host/x'],
  ])('removes userinfo from refused URL %s', async (url, safe) => {
    const work = await repo();
    await gitRun(work, ['remote', 'add', 'origin', url]);
    await expect(getOriginUrl(work)).rejects.toThrow(/origin.*URL.*not allowed/i);
    await getOriginUrl(work).catch((e: Error) => {
      expect(e.message).not.toContain('user');
      expect(e.message).not.toContain('secret');
      expect(e.message).not.toContain('pa/ss');
      expect(e.message).not.toContain('ss@');
      expect(e.message).not.toContain('?');
      expect(e.message).toContain(`: \`${safe}\`.`);
      expect(e.message).toContain(safe);
    });
  });
  it.each([
    ['git://host/[x](https://e.example)', '`git://host/[x](https://e.example)`'],
    ['/tmp/a`[x](relative)', '`` /tmp/a`[x](relative) ``'],
  ])('keeps refused address %s inside one Markdown code span', (url, span) => {
    expect(new OriginUrlError(url).message).toContain(`: ${span}.`);
  });
  it.each(['fetch', 'push'] as const)(
    'names the refused %s URL and how to retry',
    async (direction) => {
      const work = await repo();
      await gitRun(work, ['remote', 'add', 'origin', 'https://example.test/r']);
      await gitRun(work, [
        'config',
        `remote.origin.${direction === 'push' ? 'pushurl' : 'url'}`,
        '/refused',
      ]);
      await expect(getOriginUrl(work)).rejects.toMatchObject({
        name: 'OriginUrlError',
        message: expect.stringContaining(`${direction} URL`),
      });
      await expect(getOriginUrl(work)).rejects.toThrow(
        'Fix the git configuration and Retry this step.',
      );
    },
  );
  it('accepts all allowed fetch/push addresses and returns the first fetch URL', async () => {
    const work = await repo();
    await gitRun(work, ['remote', 'add', 'origin', 'https://example.test/r']);
    await gitRun(work, ['config', '--add', 'remote.origin.url', 'http://example.test/r']);
    await gitRun(work, ['config', '--add', 'remote.origin.pushurl', 'git@example.test:r']);
    await gitRun(work, ['config', '--add', 'remote.origin.pushurl', 'ssh://git@example.test/r']);
    expect(await getOriginUrl(work)).toBe('https://example.test/r');
  });
});
