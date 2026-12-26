import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { readTextNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import { landPlanMerge } from '../src/plan/merge.js';
import { handleResyncGit } from '../src/repo/bundle-ingest.js';
import { gitRun } from '../src/repo/git-exec.js';
import { fastForward } from '../src/repo/refresh.js';
import { fastForwardBase } from '../src/step-engine/base-sync.js';
import { abortMerge, openMerge } from '../src/step-engine/git-merge.js';
import { gitTemplate } from './support/git-template.js';
import { gateContext, identity } from './support/nested-repo.js';

// Keep the site's pull and 00a's deepen on the template's local origin.
vi.mock('../src/repo/git-push.js', async (original) => ({
  ...(await original<typeof import('../src/repo/git-push.js')>()),
  originGitRun: (cwd: string, args: string[], _owner: unknown, env?: Record<string, string>) =>
    gitRun(cwd, args, { ...identity, ...env }, { allowFileTransport: true }),
}));
vi.mock('../src/repo/bundle-git.js', () => ({
  bundleGitAuth: async () => ({ argv: [], env: {}, secret: null }),
}));
vi.mock('../src/bundle-parser/index.js', () => ({
  parseBundle: async () => ({ items: [], ambiguous: [], dropped: [] }),
  persistBundleItems: async () => ({ inserted: 0, updated: 0, removed: 0 }),
}));
vi.mock('../src/project-state/set-aside.js', () => ({
  setAsideHaiveProjections: async () => ({ outcome: 'clean' }),
  restoreProjectionsInTx: async () => ({ outcome: 'clean' }),
  resyncWithKeptMetadata: async () => true,
}));

async function git(cwd: string, ...args: string[]) {
  const result = await gitRun(cwd, args, identity, { allowFileTransport: true });
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

const userId = '00000000-0000-4000-8000-0000000000a1';
const bundleId = '00000000-0000-4000-8000-0000000000b2';
const checkout = path.join(userId, bundleId, 'extracted');
const template = gitTemplate(async (root) => {
  const origin = path.join(root, 'origin');
  const local = path.join(root, checkout);
  await git(root, 'init', '-b', 'main', origin);
  await writeFileNoFollow(origin, 'file', 'base\n');
  await writeFileNoFollow(origin, 'other', 'base\n');
  await writeFileNoFollow(origin, 'earlier', 'base\n');
  await git(origin, 'add', 'file', 'other', 'earlier');
  await git(origin, 'commit', '-m', 'base');
  const before = await git(origin, 'rev-parse', 'HEAD');
  await git(root, 'clone', '--no-hardlinks', origin, local);
  await writeFileNoFollow(origin, 'file', 'incoming\n');
  await writeFileNoFollow(origin, 'new-file', 'incoming\n');
  await git(origin, 'add', 'new-file');
  await git(origin, 'commit', '-am', 'incoming');
  await git(local, 'fetch', 'origin');
  await git(local, 'config', 'merge.autoStash', 'true');
  return { origin, before, tip: await git(origin, 'rev-parse', 'HEAD') };
});

async function cleanCheckout() {
  const { dir, data } = await template.copy();
  return { dir, local: path.join(dir, checkout), ...data };
}

async function dirtyCheckout() {
  const data = await cleanCheckout();
  const { local } = data;
  await writeFileNoFollow(local, 'file', 'user edit\n');
  async function unchanged() {
    expect.soft(await git(local, 'rev-parse', 'HEAD')).toBe(data.before);
    expect.soft(await readTextNoFollow(local, 'file')).toBe('user edit\n');
    expect.soft(await git(local, 'ls-files', '-u')).toBe('');
    expect.soft(await git(local, 'stash', 'list')).toBe('');
  }
  return { ...data, unchanged };
}

it('00a refuses a fast-forward over a local edit', async () => {
  const { local, unchanged } = await dirtyCheckout();
  const ctx = gateContext(local);
  const result = await fastForwardBase(ctx, 'main', { kind: 'checkout', repositoryId: null });
  expect.soft(result.kind).toBe('git');
  await unchanged();
});

it('refresh reports a refused fast-forward and preserves the edit', async () => {
  const { local, origin, unchanged } = await dirtyCheckout();
  const db = {
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
    execute: async () => [],
    query: { tasks: { findMany: async () => [] } },
  } as unknown as Database;
  const payload = {
    source: 'local_path' as const,
    localPath: origin,
    repositoryId: 'repo',
    userId,
  };
  const notice = await fastForward(db, payload, local);
  expect.soft(notice).toMatch(/^Not refreshed: git refused/);
  expect.soft(notice).toMatch(/\bfile\b/);
  expect.soft(notice).not.toContain('user edit');
  await unchanged();
});

it('formats Markdown-sensitive plan landing blockers as literal code', async () => {
  const { local } = await cleanCheckout();
  await git(local, 'switch', '-c', 'markup');
  await writeFileNoFollow(local, '__init__.py', 'incoming');
  await git(local, 'add', '__init__.py');
  await git(local, 'commit', '-m', 'markup');
  const tip = await git(local, 'rev-parse', 'HEAD');
  await git(local, 'switch', 'main');
  await writeFileNoFollow(local, '__init__.py', 'mine');
  await expect(landPlanMerge(local, tip)).rejects.toThrow('`__init__.py`');
});

it('plan landing names the local edit and leaves it in place', async () => {
  const { local, tip, unchanged } = await dirtyCheckout();
  await writeFileNoFollow(local, 'earlier', 'unrelated edit');
  await expect.soft(landPlanMerge(local, tip)).rejects.toThrow('uncommitted changes (`file`)');
  await unchanged();
});

it('plan landing names an untracked blocker without calling it a moved checkout', async () => {
  const { local, tip } = await cleanCheckout();
  await writeFileNoFollow(local, 'new-file', 'mine');
  await expect(landPlanMerge(local, tip)).rejects.toThrow(
    /untracked file would be overwritten \(`new-file`\)/,
  );
  expect(await readTextNoFollow(local, 'new-file')).toBe('mine');
});

it('openMerge reports a refusal without opening or committing a merge', async () => {
  const { local, tip, unchanged } = await dirtyCheckout();
  const result = await openMerge(local, tip, ['--no-edit'], identity);
  expect.soft(result.kind).toBe('refused');
  expect.soft((await gitRun(local, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code).toBe(1);
  await unchanged();
});

function bundleDb(local: string, origin: string) {
  const fake = createFakeDb({ customBundles: schema.customBundles });
  fake.insert(schema.customBundles, {
    id: bundleId,
    userId,
    repositoryId: '00000000-0000-4000-8000-0000000000c1',
    name: 'bundle',
    sourceType: 'git',
    storageRoot: local,
    gitUrl: origin,
    gitBranch: 'main',
  });
  return fake;
}

it.each([
  ['merge.autoStash', true, false],
  ['pull.rebase and rebase.autoStash', false, true],
] as const)('bundle pull refuses a local edit with %s', async (_label, merge, rebase) => {
  const { dir, local, origin, unchanged } = await dirtyCheckout();
  await git(local, 'config', 'merge.autoStash', String(merge));
  await git(local, 'config', 'pull.rebase', String(rebase));
  await git(local, 'config', 'rebase.autoStash', String(rebase));
  const fake = bundleDb(local, origin);
  await expect
    .soft(handleResyncGit({ bundleId, userId }, fake.db as unknown as Database, dir))
    .rejects.toThrow('git pull failed');
  expect.soft(fake.rows(schema.customBundles)[0]?.status).toBe('failed');
  await unchanged();
});

it('plan landing also refuses when the branch requests --autostash through mergeOptions', async () => {
  const { local, tip, unchanged } = await dirtyCheckout();
  await git(local, 'config', 'merge.autoStash', 'false');
  await git(local, 'config', 'branch.main.mergeOptions', '--autostash');
  await expect.soft(landPlanMerge(local, tip)).rejects.toThrow('uncommitted changes (`file`)');
  await unchanged();
});

it('plan landing fast-forwards despite --squash on the checked-out branch', async () => {
  const { local, tip } = await cleanCheckout();
  await git(local, 'branch', '-m', 'release/v1');
  await git(local, 'tag', 'release/v1');
  await git(local, 'config', 'branch.release/v1.mergeOptions', '--squash');
  await landPlanMerge(local, tip);
  expect.soft(await git(local, 'rev-parse', 'HEAD')).toBe(tip);
  expect.soft(await git(local, 'diff', '--cached', '--name-only')).toBe('');
});

it('openMerge keeps the incoming changes despite -s ours', async () => {
  const { local, tip } = await cleanCheckout();
  await git(local, 'config', 'branch.main.mergeOptions', '-s ours');
  expect((await openMerge(local, tip, ['--no-edit'], identity)).kind).toBe('merged');
  expect(await git(local, 'show', 'HEAD:file')).toBe('incoming');
});

it('openMerge finishes the merge despite --no-commit', async () => {
  const { local, before, tip } = await cleanCheckout();
  await git(local, 'branch', '-m', 'work=A');
  await git(local, 'config', 'branch.work=A.mergeOptions', '--no-commit');
  expect((await openMerge(local, tip, ['--no-edit'], identity)).kind).toBe('merged');
  expect.soft((await gitRun(local, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code).toBe(1);
  expect.soft(await git(local, 'log', '-1', '--format=%P')).toBe(`${before} ${tip}`);
});

// Review 2 D1: git parses the branch's merge options on --abort too, so an unparseable value the
// merge override hid would leave the merge open.
it('abortMerge closes a merge despite unparseable branch merge options', async () => {
  const { local, before, tip } = await cleanCheckout();
  await git(local, 'config', 'branch.main.mergeOptions', '--bogus');
  await writeFileNoFollow(local, 'file', 'local\n');
  await git(local, 'commit', '-am', 'local');
  expect((await openMerge(local, tip, ['--no-edit'], identity)).kind).toBe('conflict');
  expect((await abortMerge(local)).ok).toBe(true);
  expect.soft((await gitRun(local, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code).toBe(1);
  expect.soft(await git(local, 'rev-parse', 'HEAD^')).toBe(before);
});

it('bundle pull fast-forwards to the incoming tree despite pull.twohead=ours', async () => {
  const { dir, local, origin, tip } = await cleanCheckout();
  await git(local, 'config', 'pull.twohead', 'ours');
  const fake = bundleDb(local, origin);
  await handleResyncGit({ bundleId, userId }, fake.db as unknown as Database, dir);
  expect.soft(fake.rows(schema.customBundles)[0]?.lastSyncCommit).toBe(tip);
  expect.soft(await git(local, 'show', 'HEAD:file')).toBe('incoming');
});

it('bundle pull fast-forwards past an unrelated unstaged edit with pull.rebase=true', async () => {
  const { dir, local, origin, tip } = await cleanCheckout();
  await git(local, 'config', 'pull.rebase', 'true');
  await writeFileNoFollow(local, 'other', 'user edit\n');
  const fake = bundleDb(local, origin);
  await handleResyncGit({ bundleId, userId }, fake.db as unknown as Database, dir);
  expect(await git(local, 'rev-parse', 'HEAD')).toBe(tip);
  expect(await readTextNoFollow(local, 'other')).toBe('user edit\n');
  expect(await git(local, 'diff', '--name-only')).toBe('other');
});

it('plan landing names and preserves an ignored .env at an incoming path', async () => {
  const { local, before, tip } = await cleanCheckout();
  await git(local, 'switch', '--detach', tip);
  await writeFileNoFollow(local, '.env', 'incoming');
  await git(local, 'add', '-f', '.env');
  await git(local, 'commit', '-m', 'add .env');
  const incoming = await git(local, 'rev-parse', 'HEAD');
  await git(local, 'switch', 'main');
  await writeFileNoFollow(local, '.git/info/exclude', '.env\n');
  await writeFileNoFollow(local, '.env', 'mine');
  expect(await git(local, 'check-ignore', '.env')).toBe('.env');
  await expect
    .soft(landPlanMerge(local, incoming))
    .rejects.toThrow('untracked file would be overwritten (`.env`)');
  expect.soft(await readTextNoFollow(local, '.env')).toBe('mine');
  expect(await git(local, 'rev-parse', 'HEAD')).toBe(before);
});
