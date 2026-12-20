import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { gitTemplate } from './support/git-template.js';
import {
  openClaimSync,
  revParse,
  isCommitAncestor,
  captureFixBaseline,
  completeMergeHostSide,
  unmergedPaths,
} from '../src/step-engine/git-merge.js';

const exec = promisify(execFile);
const identity = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@haive.local',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@haive.local',
};
const git = async (dir: string, args: string[]) =>
  (await exec('git', args, { cwd: dir, env: { ...process.env, ...identity } })).stdout.trim();
const template = gitTemplate(async (dir) => {
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'gc.auto', '0']);
  await git(dir, ['config', 'maintenance.auto', 'false']);
  await writeFile(path.join(dir, 'shared.txt'), 'base\n');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'base']);
  await git(dir, ['branch', 'waiter']);
  await writeFile(path.join(dir, 'shared.txt'), 'holder\n');
  await writeFile(path.join(dir, 'landed.txt'), 'landed\n');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'holder landing']);
  const pinned = await git(dir, ['rev-parse', 'HEAD']);
  await git(dir, ['checkout', 'waiter']);
  return { pinned };
});
describe('claim pinned sync (real Git, outside the worktree)', () => {
  it('merges a clean landing, recovers commit-before-ack, and performs no second merge', async () => {
    const {
      dir,
      data: { pinned },
    } = await template.copy();
    await writeFile(path.join(dir, 'waiter.txt'), 'own work\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-m', 'waiter']);
    expect(await openClaimSync(dir, pinned, identity)).toEqual({ kind: 'merged' });
    const head = await revParse(dir, 'HEAD');
    expect(await isCommitAncestor(dir, pinned, head!)).toBe(true);
    expect(await openClaimSync(dir, pinned, identity)).toEqual({ kind: 'merged' });
    expect(await revParse(dir, 'HEAD')).toBe(head);
  });
  it('resumes its matching open conflict without aborting or overwriting resolved bytes', async () => {
    const {
      dir,
      data: { pinned },
    } = await template.copy();
    await writeFile(path.join(dir, 'shared.txt'), 'waiter\n');
    await git(dir, ['commit', '-am', 'waiter conflict']);
    expect((await openClaimSync(dir, pinned, identity)).kind).toBe('conflict');
    const files = await unmergedPaths(dir);
    expect(files).toEqual(['shared.txt']);
    expect(await captureFixBaseline(dir, async () => null)).toHaveProperty('tree');
    await writeFile(path.join(dir, 'shared.txt'), 'resolved\n');
    expect((await openClaimSync(dir, pinned, identity)).kind).toBe('conflict');
    expect(await completeMergeHostSide(dir, identity, pinned)).toBe(true);
    const head = await revParse(dir, 'HEAD');
    expect((await openClaimSync(dir, pinned, identity)).kind).toBe('merged');
    expect(await revParse(dir, 'HEAD')).toBe(head);
  });
  it('distinguishes local-change refusal from a conflict', async () => {
    const {
      dir,
      data: { pinned },
    } = await template.copy();
    await writeFile(path.join(dir, 'shared.txt'), 'uncommitted work\n');
    expect((await openClaimSync(dir, pinned, identity)).kind).toBe('refused');
    expect(await revParse(dir, 'MERGE_HEAD')).toBeNull();
  });
  it('does not abort another open merge or replace its merge head', async () => {
    const {
      dir,
      data: { pinned },
    } = await template.copy();
    await writeFile(path.join(dir, 'shared.txt'), 'waiter\n');
    await git(dir, ['commit', '-am', 'waiter conflict']);
    expect((await openClaimSync(dir, pinned, identity)).kind).toBe('conflict');
    expect((await openClaimSync(dir, 'c'.repeat(40), identity)).kind).toBe('refused');
    expect(await revParse(dir, 'MERGE_HEAD')).toBe(pinned);
  });
});
