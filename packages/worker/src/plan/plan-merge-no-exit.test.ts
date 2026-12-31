import { randomBytes } from 'node:crypto';
import { fixtureBase, networkGitArgs } from '../../test/support/git-http.js';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_STATE_DIR,
  emptyProjectState,
  renderProjectState,
} from '@haive/shared/project-state';
import type { ProjectStateRecord } from '@haive/shared/project-state';
import { killGit, type KilledGit } from '../../test/support/kill-git.js';
import * as gitPush from '../repo/git-push.js';
import { headCommit, conflictedPaths, ensurePlanMergeWorktree, mergeOriginInto } from './merge.js';
import { resolveHaiveProjectionConflicts } from './projection-merge.js';

import { failGit } from '../../test/support/fake-git.js';
import { logger, safeErrorMessage, serializeError } from '@haive/shared/logger';

const exec = promisify(execFile);
const IDENT = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
const PLAN_JSON = '.haive-data/plan.json';
const STATE_PREFIX = `${PROJECT_STATE_DIR}/`;

const dirs: string[] = [];
let shim: KilledGit | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  await shim?.restore();
  shim = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function git(dir: string, args: string[], allowFail = false): Promise<string> {
  args = networkGitArgs(args);
  try {
    const { stdout } = await exec('git', args, { cwd: dir, env: { ...process.env, ...IDENT } });
    return stdout.toString();
  } catch (err) {
    if (allowFail) return '';
    throw err;
  }
}

type Files = Record<string, string | null>;

async function commitFiles(dir: string, files: Files): Promise<void> {
  for (const [file, body] of Object.entries(files)) {
    const full = path.join(dir, file);
    if (body === null) {
      await rm(full, { force: true });
      continue;
    }
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body);
  }
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'c']);
}

/** A scratch worktree with `origin/main` not yet merged, the two sides having changed the same files. */
async function divergedPair(base: Files, ours: Files, theirs: Files): Promise<string> {
  const remote = await mkdtemp(path.join(fixtureBase, 'nox-remote-'));
  const local = await mkdtemp(path.join(fixtureBase, 'nox-local-'));
  dirs.push(remote, local);
  await git(remote, ['init', '-q', '-b', 'main']);
  await git(remote, ['config', 'gc.auto', '0']);
  await commitFiles(remote, { 'README.md': '# r\n', ...base });
  await rm(local, { recursive: true, force: true });
  await git(path.dirname(local), ['clone', '-q', remote, local]);
  await git(local, ['config', 'gc.auto', '0']);
  await commitFiles(local, ours);
  await commitFiles(remote, theirs);
  await git(local, ['fetch', '-q', 'origin', 'main']);
  return ensurePlanMergeWorktree(local);
}

const openConflict = async (wt: string): Promise<void> => {
  await git(wt, ['merge', '--no-edit', 'origin/main'], true);
};

const planSides = (): [Files, Files, Files] => [
  { [PLAN_JSON]: '{"v":0}\n' },
  { [PLAN_JSON]: '{"v":1}\n' },
  { [PLAN_JSON]: '{"v":2}\n' },
];

const recordOf = (framework: string | null): ProjectStateRecord => ({
  ...emptyProjectState(),
  render: {
    projectInfo: {},
    framework,
    acceptedAgentIds: [],
    customAgentSpecs: [],
    lspLanguages: [],
  },
});

const stateFiles = (framework: string | null): Files =>
  Object.fromEntries(
    [...renderProjectState(recordOf(framework))].map(([rel, text]) => [
      `${STATE_PREFIX}${rel}`,
      text,
    ]),
  );

const stateSides = (): [Files, Files, Files] => [
  stateFiles(null),
  stateFiles('drupal'),
  stateFiles('laravel'),
];

// hardenGitArgs puts --no-ext-diff and --no-textconv right after the subcommand.
const DIFF_U = [
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=dirty',
  '--name-only',
  '--diff-filter=U',
];

describe('conflictedPaths on a git that gave no answer', () => {
  it('lists a real unmerged path (guard)', async () => {
    const wt = await divergedPair(...planSides());
    await openConflict(wt);
    expect((await conflictedPaths(wt)).paths).toEqual([PLAN_JSON]);
  });

  it('rejects instead of listing no paths', async () => {
    const wt = await divergedPair(...planSides());
    await openConflict(wt);
    shim = await killGit(DIFF_U);
    await expect(conflictedPaths(wt)).rejects.toThrow(/git diff --diff-filter=U failed/);
  });

  it('mergeOriginInto rejects rather than report a conflicted merge clean', async () => {
    const wt = await divergedPair({ 'a.txt': '0\n' }, { 'a.txt': '1\n' }, { 'a.txt': '2\n' });
    shim = await killGit(DIFF_U);
    await expect(mergeOriginInto(wt, 'main', false, IDENT)).rejects.toThrow(
      /git diff --diff-filter=U failed/,
    );
  });
});

describe('resolveHaiveProjectionConflicts on a blob read that gave no answer', () => {
  it('leaves plan.json unmerged instead of keeping one side', async () => {
    const wt = await divergedPair(...planSides());
    await openConflict(wt);
    const theirsSha = (await git(wt, ['rev-parse', `origin/main:${PLAN_JSON}`])).trim();
    shim = await killGit(['cat-file', 'blob'], { contains: theirsSha });
    const out = await resolveHaiveProjectionConflicts(wt);
    await shim.restore();
    shim = null;
    expect(out.resolved).not.toContain(PLAN_JSON);
    expect(out.warnings.join('\n')).not.toContain('one side deleted it');
    expect((await git(wt, ['ls-files', '-u', '--', PLAN_JSON])).trim()).not.toBe('');
  });
});

describe('resolveHaiveProjectionConflicts on state reads that gave no answer', () => {
  it('does not take a failed merge-base for "no merge base"', async () => {
    const wt = await divergedPair(...stateSides());
    await openConflict(wt);
    shim = await killGit(['merge-base', 'HEAD', 'MERGE_HEAD']);
    const out = await resolveHaiveProjectionConflicts(wt);
    const warning = out.warnings.find((w) => w.startsWith(`${PROJECT_STATE_DIR}:`));
    expect(warning).toMatch(/merge base/);
    expect(warning).toMatch(/took the incoming side/);
  });

  it('fails when the final state conflict listing could not be read', async () => {
    const wt = await divergedPair(...stateSides());
    await openConflict(wt);
    shim = await killGit(DIFF_U, { after: 2 });
    await expect(resolveHaiveProjectionConflicts(wt)).rejects.toThrow(/git diff.*failed/);
  });
});

it('a failed initial conflict listing cannot answer no conflicts', async () => {
  const wt = await divergedPair(...planSides());
  await openConflict(wt);
  shim = await killGit(DIFF_U);
  await expect(resolveHaiveProjectionConflicts(wt)).rejects.toThrow(/git diff.*failed/);
});
it('a failed remaining-state listing cannot answer no conflicts', async () => {
  const wt = await divergedPair(...stateSides());
  await openConflict(wt);
  shim = await killGit(DIFF_U, { after: 1 });
  await expect(resolveHaiveProjectionConflicts(wt)).rejects.toThrow(/git diff.*failed/);
});

it('a failed plan stage listing throws instead of returning no stages', async () => {
  const wt = await divergedPair(...planSides());
  await openConflict(wt);
  shim = await failGit(['ls-files', '-u', '-z', '--', PLAN_JSON]);
  await expect(resolveHaiveProjectionConflicts(wt)).rejects.toThrow(
    /git ls-files.*failed.*simulated failure/,
  );
});
it('a failed blob warns and keeps the plan unmerged', async () => {
  const wt = await divergedPair(...planSides());
  await openConflict(wt);
  const warning = vi.spyOn(logger, 'warn');
  shim = await failGit(['cat-file', 'blob']);
  const out = await resolveHaiveProjectionConflicts(wt);
  expect(out.resolved).not.toContain(PLAN_JSON);
  expect(warning).toHaveBeenCalledWith(
    expect.objectContaining({
      path: PLAN_JSON,
      code: 128,
      reason: 'blob_read_failed',
    }),
    expect.stringMatching(/blob.*could not be read/),
  );
  await shim.restore();
  shim = null;
  expect((await git(wt, ['ls-files', '-u', '--', PLAN_JSON])).trim()).not.toBe('');
});

it('a failed fallback stage-number listing throws instead of answering no stages', async () => {
  const wt = await divergedPair(...planSides());
  await openConflict(wt);
  // Invalid JSON sides enter the fallback; only its literal-path listing fails.
  shim = await failGit(['ls-files', '-u', '-z', '--', `:(literal)${PLAN_JSON}`]);
  await expect(resolveHaiveProjectionConflicts(wt)).rejects.toThrow(
    /git ls-files.*failed.*simulated failure/,
  );
});

const validPlan = (title: string) =>
  JSON.stringify({
    schemaVersion: 2,
    nodes: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        parentId: null,
        ordinal: 0,
        title,
        kind: 'component',
        body: null,
        status: 'todo',
        taskable: false,
      },
    ],
    edges: [],
    codeLinks: [],
  });

it.each([
  { operation: 'checkout --theirs', args: ['checkout', '-q', '--theirs'], shape: 'fallback' },
  { operation: 'add', args: ['add', '--'], shape: 'fallback' },
  { operation: 'rm', args: ['rm', '-f'], shape: 'deleted' },
  ...['merged', 'kept'].flatMap((shape) => [
    { operation: 'hash-object', args: ['hash-object', '-w'], shape },
    { operation: 'update-index', args: ['update-index', '--add'], shape },
    { operation: 'checkout-index', args: ['checkout-index', '-f'], shape },
  ]),
])(
  'projection $shape failure warns with path and operation: $operation',
  async ({ operation, args, shape }) => {
    const md = '.haive-data/plan.md';
    const sides: [Files, Files, Files] =
      shape === 'fallback'
        ? planSides()
        : shape === 'deleted'
          ? [{ [md]: 'base' }, { [md]: 'ours' }, { [md]: null, other: 'theirs' }]
          : [
              { [PLAN_JSON]: validPlan('base') },
              { [PLAN_JSON]: validPlan('ours') },
              { [PLAN_JSON]: shape === 'kept' ? null : validPlan('theirs'), other: 'theirs' },
            ];
    const wt = await divergedPair(...sides);
    await openConflict(wt);
    const file = shape === 'deleted' ? md : PLAN_JSON;
    const before = (await git(wt, ['ls-files', '-u', '--', file])).trim();
    expect(before).not.toBe('');
    const warning = vi.spyOn(logger, 'warn');
    shim = await failGit(args);
    const out = await resolveHaiveProjectionConflicts(wt);
    expect(out.resolved).not.toContain(file);
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({
        path: file,
        operation,
        code: 128,
        reason: 'write_failed',
      }),
      expect.stringMatching(/projection.*failed/),
    );
    // A failed checkout-index follows the successful index resolution; it must still be reported.
    if (operation !== 'checkout-index')
      expect((await git(wt, ['ls-files', '-u', '--', file])).trim()).not.toBe('');
  },
);

it('a failed markdown render write warns without claiming plan.json gave nothing', async () => {
  const md = '.haive-data/plan.md';
  const wt = await divergedPair(
    { [PLAN_JSON]: validPlan('base'), [md]: 'base' },
    { [PLAN_JSON]: validPlan('ours'), [md]: 'ours' },
    { [PLAN_JSON]: validPlan('theirs'), [md]: 'theirs' },
  );
  await openConflict(wt);
  const warning = vi.spyOn(logger, 'warn');
  shim = await failGit(['hash-object', '-w'], { from: 2 });
  const out = await resolveHaiveProjectionConflicts(wt);
  expect(out.resolved).toContain(PLAN_JSON);
  expect(out.resolved).not.toContain(md);
  expect(out.warnings.join('\n')).not.toContain('gave nothing');
  expect(warning).toHaveBeenCalledWith(
    expect.objectContaining({
      path: md,
      operation: 'hash-object',
      code: 128,
      reason: 'write_failed',
    }),
    expect.stringMatching(/projection.*failed/),
  );
});

it('keeps the failed HEAD read for the step and out of logs', async () => {
  const marker = randomBytes(16).toString('hex');
  vi.spyOn(gitPush, 'gitRun').mockResolvedValueOnce({ code: 128, stderr: marker, stdout: '' });
  const error = await headCommit('/fixture').catch((err: unknown) => err);
  expect(safeErrorMessage(error)).toBe(`git rev-parse HEAD failed in /fixture: ${marker}`);
  expect(serializeError(error)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
});
