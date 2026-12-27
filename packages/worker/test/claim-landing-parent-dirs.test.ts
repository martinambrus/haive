import { expect, it, vi } from 'vitest';
import { ensureDirNoFollow, writeFileNoFollow, lstatNoFollow } from '@haive/shared/fs-safe';
import { handBackAfterMove } from '../src/step-engine/git-merge.js';
import { fixture, git } from './support/claim-landing.js';

const owners = vi.hoisted(
  () =>
    new Map([
      ['newdir', 0],
      ['newdir/sub', 0],
      ['personal-dir', 1000],
      ['other', 0],
    ]),
);

vi.mock('@haive/shared/fs-safe', async (original) => {
  const real = await original<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
      const entry = await real.lstatNoFollow(...args);
      return entry && owners.has(args[1])
        ? { ...entry, stats: { ...entry.stats, uid: owners.get(args[1]) } }
        : entry;
    },
    chownNoFollow: async (_: string, name: string, owner: { uid: number; gid: number }) => {
      expect(['newdir', 'newdir/sub']).toContain(name);
      expect(owner).toEqual({ uid: 1000, gid: 1000 });
      owners.set(name, owner.uid);
    },
  };
});

it('returns empty newdir and newdir/sub to uid 1000 from a pinned pair, skipping user-owned and unrelated dirs', async () => {
  const f = await fixture();
  const dir = f.repoPath;
  await git(dir, 'switch', '-c', 'incoming');
  for (const name of ['newdir/sub', 'personal-dir']) {
    await ensureDirNoFollow(dir, name);
    await writeFileNoFollow(dir, name + '/leaf', 'incoming');
  }
  await git(dir, 'add', 'newdir', 'personal-dir');
  await git(dir, 'commit', '-m', 'directories');
  const tip = await git(dir, 'rev-parse', 'HEAD');
  await git(dir, 'switch', 'main');
  for (const name of ['newdir/sub', 'personal-dir', 'other']) await ensureDirNoFollow(dir, name);
  expect(await lstatNoFollow(dir, 'newdir/sub/leaf')).toBeNull();
  expect(await git(dir, 'status', '--porcelain')).toBe('');
  vi.spyOn(process, 'getuid').mockReturnValue(0);
  await handBackAfterMove(dir, f.base, true, tip);
  expect(Object.fromEntries(owners)).toEqual({
    newdir: 1000,
    'newdir/sub': 1000,
    'personal-dir': 1000,
    other: 0,
  });
});
