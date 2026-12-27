import { expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import {
  chownNoFollow,
  ensureDirNoFollow,
  readFileNoFollow,
  removeNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import * as gitExec from '../src/repo/git-exec.js';
import * as merge from '../src/step-engine/git-merge.js';
import * as projections from '../src/project-state/set-aside.js';
import { fixture, git } from './support/claim-landing.js';

// Exercise the real Git listing as a root worker, without changing file owners on the host.
vi.mock('@haive/shared/fs-safe', async (original) => {
  const real = await original<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    lstatNoFollow: async (...args: Parameters<typeof real.lstatNoFollow>) => {
      const entry = await real.lstatNoFollow(...args);
      return entry && ['file', 'new-file', 'personal', 'd'].includes(args[1])
        ? { ...entry, stats: { ...entry.stats, uid: 0 } }
        : entry;
    },
    chownNoFollow: vi.fn(async () => {}),
  };
});

it.each(['locked', 'dirty', 'killed', 'unreadable'] as const)(
  'recovers an interrupted checkout with unchanged HEAD (%s)',
  async (mode) => {
    const f = await fixture();
    const handBack = vi.spyOn(merge, 'handBackAfterMove');
    const sync = vi.spyOn(projections, 'resyncWithKeptMetadata');
    const run = gitExec.gitRun;
    // A reported signal can trigger hand-back in this poll, so the unrelated edit must already exist.
    await writeFileNoFollow(f.repoPath, 'personal', 'keep');
    const index = await readFileNoFollow(f.repoPath, '.git/index');
    let failStatus = false;
    const calls = vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (failStatus && args[1].includes('status')) {
        failStatus = false;
        return { code: 128, stdout: '', stderr: 'status failed' };
      }
      if (!args[1].includes('--ff-only')) return run(...args);
      await writeFileNoFollow(f.repoPath, 'file', 'landed');
      await writeFileNoFollow(f.repoPath, 'new-file', 'new');
      if (mode === 'locked') await writeFileNoFollow(f.repoPath, '.git/index.lock', 'pending');
      if (mode === 'killed')
        return { code: gitExec.GIT_NO_EXIT, noExit: 'SIGKILL', stdout: '', stderr: '' };
      throw new Error('interrupted before updating the index');
    });
    const envelope = async () => (await f.db.query.taskClaimParks.findFirst())?.resumeState;
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.mocked(chownNoFollow).mockClear();
    expect((await f.poll()).status).toBe('held');
    expect(await f.main()).toBe(f.base);
    const pin = { landingMove: { before: f.base, tip: f.tip } };
    if (mode === 'killed') expect((await envelope())?.landingMove).toBeUndefined();
    else expect(await envelope()).toMatchObject(pin);
    vi.mocked(configService.getBoolean).mockResolvedValue(false);
    if (mode === 'unreadable') {
      failStatus = true;
      expect((await f.poll()).status).toBe('held');
      expect(await envelope()).toMatchObject(pin);
      expect(handBack).not.toHaveBeenCalled();
    }
    if (mode === 'locked') {
      expect(await f.poll()).toMatchObject({
        status: 'held',
        reason: expect.stringContaining('index.lock'),
      });
      // A poll inside the recovery cooldown keeps naming what the attempt saw.
      expect(await f.poll()).toMatchObject({
        status: 'held',
        reason: expect.stringContaining('index.lock'),
      });
      expect(await envelope()).toMatchObject(pin);
      expect(handBack).not.toHaveBeenCalled();
      expect((await readFileNoFollow(f.repoPath, '.git/index.lock'))?.data.toString()).toBe(
        'pending',
      );
      await removeNoFollow(f.repoPath, '.git/index.lock');
    }
    f.tick();
    expect((await f.poll()).status).toBe('disabled');
    expect(vi.mocked(chownNoFollow).mock.calls.map(([, rel]) => rel)).toEqual(['file', 'new-file']);
    expect(handBack.mock.calls).toEqual([[f.repoPath, f.base, true, f.tip]]);
    expect(calls.mock.calls.map(([, args]) => args)).toContainEqual([
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      f.base,
      f.tip,
      '--',
    ]);
    expect(sync).toHaveBeenCalled();
    expect(await envelope()).not.toHaveProperty('landingMove', expect.anything());
    expect(await f.main()).toBe(f.base);
    expect(await readFileNoFollow(f.repoPath, '.git/index')).toEqual(index);
    expect((await readFileNoFollow(f.repoPath, 'file'))?.data.toString()).toBe('landed');
  },
);

it.each(['unchanged', 'advanced'])(
  'returns an ignored file and empty directory after interruption with the base %s',
  async (base) => {
    const f = await fixture();
    const dir = f.repoPath;
    const seed = dir + '/../seed';
    // Leave only new-file and d/leaf in the pinned diff.
    await git(seed, 'restore', '--source', f.base, 'file');
    await ensureDirNoFollow(seed, 'd');
    await writeFileNoFollow(seed, 'd/leaf', 'incoming');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-m', 'incoming directory');
    const tip = await git(seed, 'rev-parse', 'HEAD');
    await git(dir + '/../bare', 'fetch', seed, 'main:main');
    await writeFileNoFollow(dir, '.git/info/exclude', '/.haive/worktrees/\n/new-file\n');

    const run = gitExec.gitRun;
    vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
      if (!args[1].includes('--ff-only')) return run(...args);
      await writeFileNoFollow(dir, 'new-file', 'new');
      await ensureDirNoFollow(dir, 'd');
      throw new Error('interrupted before updating the index');
    });
    const pin = async () => (await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove;
    expect((await f.poll()).status).toBe('held');
    expect(await pin()).toMatchObject({ before: f.base, tip });
    expect(await f.main()).toBe(f.base);
    if (base === 'advanced') {
      await writeFileNoFollow(dir, 'personal', 'another writer');
      await git(dir, 'commit', '-am', 'unrelated change');
    }
    const head = await f.main();
    expect(await git(dir, 'status', '--porcelain')).toBe('');
    vi.mocked(configService.getBoolean).mockResolvedValue(false);
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.mocked(chownNoFollow).mockClear();
    expect((await f.poll()).status).toBe('disabled');
    expect(await pin()).toBeUndefined();
    expect(vi.mocked(chownNoFollow).mock.calls.map(([, rel]) => rel)).toEqual(['d', 'new-file']);
    expect(await f.main()).toBe(head);
  },
);

it('keeps a lock hint found by the recovery status check through the cooldown', async () => {
  const f = await fixture();
  vi.spyOn(merge, 'handBackAfterMove');
  const run = gitExec.gitRun;
  let lockOnStatus = false;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (lockOnStatus && args[1].includes('status')) {
      lockOnStatus = false;
      await writeFileNoFollow(f.repoPath, '.git/index.lock', 'pending');
      return run(...args);
    }
    if (!args[1].includes('--ff-only')) return run(...args);
    await writeFileNoFollow(f.repoPath, 'file', 'landed');
    throw new Error('interrupted before updating the index');
  });
  expect((await f.poll()).status).toBe('held');
  vi.mocked(configService.getBoolean).mockResolvedValue(false);
  lockOnStatus = true;
  const held = { status: 'held', reason: expect.stringContaining('index.lock') };
  expect(await f.poll()).toMatchObject(held);
  expect(lockOnStatus).toBe(false);
  // The next poll falls inside the recovery cooldown.
  expect(await f.poll()).toMatchObject(held);
});

it('returns a recreated tracked directory before clearing the refusal pin', async () => {
  const f = await fixture();
  const dir = f.repoPath;
  await ensureDirNoFollow(dir, 'd');
  await writeFileNoFollow(dir, 'd/leaf', 'original');
  await git(dir, 'add', 'd');
  await git(dir, 'commit', '-m', 'tracked directory');
  const before = await f.main();
  const seed = dir + '/../seed';
  await git(seed, 'fetch', dir, 'main');
  await git(seed, 'merge', '--no-edit', 'FETCH_HEAD');
  await writeFileNoFollow(seed, 'd/leaf', 'incoming');
  await git(seed, 'commit', '-am', 'modify tracked leaf');
  const tip = await git(seed, 'rev-parse', 'HEAD');
  await git(dir + '/../bare', 'fetch', seed, 'main:main');
  await removeNoFollow(dir, 'd', { recursive: true });
  expect(await git(dir, 'status', '--porcelain')).toBe('D d/leaf');

  // Interrupt after mkdir but before the leaf is written. Status still shows the deletion.
  const run = gitExec.gitRun;
  vi.spyOn(gitExec, 'gitRun').mockImplementation(async (...args) => {
    if (!args[1].includes('--ff-only')) return run(...args);
    await ensureDirNoFollow(dir, 'd');
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    return { code: 1, stdout: '', stderr: 'interrupted' };
  });
  const pin = async () => (await f.db.query.taskClaimParks.findFirst())?.resumeState?.landingMove;
  let during;
  vi.mocked(chownNoFollow).mockImplementation(async (_, rel) => {
    if (rel === 'd')
      during = { pin: await pin(), claim: await f.db.query.mergeDirClaims.findFirst() };
  });
  expect(await f.poll()).toMatchObject({
    status: 'held',
    reason: expect.stringMatching(/Git refused/),
  });
  expect(await f.main()).toBe(before);
  expect(await git(dir, 'status', '--porcelain')).toBe('D d/leaf');
  expect(during).toMatchObject({
    pin: { before, tip },
    claim: { mergeDir: dir, taskStepId: f.ctx.taskStepId },
  });
  expect(await pin()).toBeUndefined();
  expect(await f.db.query.mergeDirClaims.findFirst()).toBeUndefined();
});
