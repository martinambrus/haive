import { fixtureBase, networkGitArgs, httpOrigin } from './support/git-http.js';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import type { PlanMirror } from '@haive/shared';
import { renderPlanMarkdownFromMirror, serializePlanMirror } from '@haive/shared/plan';
import { createFakeDb } from '@haive/database/testing';
import { failGit, type FakeGit } from './support/fake-git.js';

const h = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));

import { integrateOrigin } from '../src/queues/plan-mirror-queue.js';
import { pushBranch } from '../src/repo/git-push.js';
import * as transport from '../src/repo/git-push.js';
import { commitPlanSnapshotFiles } from '../src/plan/snapshot-git.js';
import { PLAN_MERGE_BASELINE_EVENT } from '../src/plan/merge-baseline.js';
import { planMergeStep } from '../src/step-engine/steps/plan/01-plan-merge.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

const exec = promisify(execFile);
const IDENTITY = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};

async function git(dir: string, args: string[]): Promise<void> {
  args = networkGitArgs(args);
  await exec('git', args, { cwd: dir, env: { ...process.env, ...IDENTITY } });
}

const dirs: string[] = [];
let shim: FakeGit | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await shim?.restore();
  shim = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A Haive repo and a remote made on its own, sharing no commit: both READMEs collide. */
async function unrelatedPair(): Promise<string> {
  const remote = await mkdtemp(path.join(fixtureBase, 'planmerge-save-remote-'));
  const local = await mkdtemp(path.join(fixtureBase, 'planmerge-save-local-'));
  dirs.push(remote, local);
  for (const [dir, readme] of [
    [remote, '# vareska\n\nfrom the forge\n'],
    [local, '# vareska\n\nfrom Haive\n'],
  ] as const) {
    await git(dir, ['init', '-b', 'main']);
    await git(dir, ['config', 'gc.auto', '0']);
    await writeFile(path.join(dir, 'README.md'), readme, 'utf8');
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-m', 'initial']);
  }
  await git(local, ['remote', 'add', 'origin', remote]);
  return local;
}

type Event = { taskId: string; taskStepId: string; eventType: string; payload: unknown };

function fakeDb() {
  const events: Event[] = [];
  const flags = { lookupFails: false, liveConversation: false, locked: [] as unknown[] };
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => (table === schema.tasks ? [{ repositoryId: 'r1' }] : []),
          orderBy: async () => [],
        }),
        innerJoin: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async (n: number) => {
                if (flags.lookupFails) throw new Error('lookup failed');
                return events
                  .filter((e) => e.eventType === PLAN_MERGE_BASELINE_EVENT)
                  .reverse()
                  .slice(0, n);
              },
            }),
          }),
        }),
      }),
    }),
    query: {
      tasks: { findFirst: async () => ({ userId: 'u1', repositoryId: 'r1' }) },
      repositories: { findFirst: async () => ({ credentialsSecretId: null }) },
      users: {
        findFirst: async () => ({ role: 'admin', gitName: 'T', gitEmail: 't@haive.local' }),
      },
    },
    insert: (table: unknown) => ({
      values: async (v: Event) => {
        if (table === schema.taskEvents) events.push(v);
      },
    }),
    // The conversation these tests leave open is abandoned, so no live one is found under the lock.
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      fn({
        execute: async (q: unknown) => void flags.locked.push(q),
        query: db.query,
        insert: db.insert,
        select: () => ({
          from: (table: unknown) => ({
            ...db.select().from(table),
            where: () => ({
              limit: async () => (flags.liveConversation ? [{ id: 't9' }] : []),
            }),
          }),
        }),
      }),
  };
  return { db, events, flags };
}

function contextFor(repoPath: string, db: unknown): StepContext {
  return {
    repoPath,
    userId: 'u1',
    taskId: 't1',
    taskStepId: 's1',
    cliProviderId: null,
    db,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as StepContext;
}

async function failingBranchRead(): Promise<() => void> {
  const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  const shimDir = await mkdtemp(path.join(fixtureBase, 'planmerge-branch-shim-'));
  dirs.push(shimDir);
  await writeFile(
    path.join(shimDir, 'git'),
    [
      '#!/bin/sh',
      `for a in "$@"; do if [ "$a" = '--show-current' ]; then echo "fatal: simulated failure" >&2; exit 128; fi; done`,
      `exec ${realGit} "$@"`,
      '',
    ].join('\n'),
  );
  await chmod(path.join(shimDir, 'git'), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${savedPath}`;
  return () => {
    process.env.PATH = savedPath;
  };
}

const integrate = (repoPath: string) =>
  integrateOrigin({
    repositoryId: 'r1',
    repoPath,
    branch: 'main',
    userId: 'u1',
    credentialId: null,
    identity: IDENTITY,
    kept: new Map(),
  });

describe('plan snapshot save and pull: a merge a conversation left open', () => {
  it('moves aside what its fixer left before the scratch worktree is removed', async () => {
    const local = await unrelatedPair();
    const { db, events } = fakeDb();
    h.db = db;
    const detected = await planMergeStep.detect!(contextFor(local, db));
    await mkdir(path.join(detected.worktreePath, 'docs'), { recursive: true });
    await writeFile(path.join(detected.worktreePath, 'docs', 'notes.txt'), 'scratch\n', 'utf8');

    const out = await integrate(local);
    expect(out.conflict?.paths).toEqual(['README.md']);
    const moved = events.find((e) => e.eventType === 'merge.fixer_leftovers');
    expect(moved).toMatchObject({ taskId: 't1', payload: { moved: ['docs/notes.txt'] } });
    const folder = (moved?.payload as { folder: string }).folder;
    expect(await readFile(path.join(local, folder, 'files', 'docs', 'notes.txt'), 'utf8')).toBe(
      'scratch\n',
    );
  });

  it('rejects on a failed worktree list and leaves the abandoned worktree files', async () => {
    const local = await unrelatedPair();
    const { db } = fakeDb();
    h.db = db;
    const detected = await planMergeStep.detect!(contextFor(local, db));
    const notes = path.join(detected.worktreePath, 'docs', 'notes.txt');
    await mkdir(path.dirname(notes), { recursive: true });
    await writeFile(notes, 'scratch\n', 'utf8');

    shim = await failGit(['worktree', 'list']);
    await expect(integrate(local)).rejects.toThrow(/git worktree list failed in /);
    await shim.restore();
    shim = null;
    expect(await readFile(notes, 'utf8')).toBe('scratch\n');
  });

  it('refuses, under the lock, a save that finds a live conversation, and leaves its worktree', async () => {
    const local = await unrelatedPair();
    const { db, flags } = fakeDb();
    h.db = db;
    const detected = await planMergeStep.detect!(contextFor(local, db));
    const work = path.join(detected.worktreePath, 'notes.txt');
    await writeFile(work, 'in progress\n', 'utf8');
    flags.liveConversation = true;

    await expect(integrate(local)).rejects.toThrow('A merge conversation is open');
    expect(flags.locked).toHaveLength(1);
    expect(await readFile(work, 'utf8')).toBe('in progress\n');
  });

  it('fails the save and keeps the worktree when they cannot be moved aside', async () => {
    const local = await unrelatedPair();
    const { db, flags } = fakeDb();
    h.db = db;
    const detected = await planMergeStep.detect!(contextFor(local, db));
    const stray = path.join(detected.worktreePath, 'notes.txt');
    await writeFile(stray, 'scratch\n', 'utf8');
    flags.lookupFails = true;

    await expect(integrate(local)).rejects.toThrow('lookup failed');
    expect(await readFile(stray, 'utf8')).toBe('scratch\n');
  });

  it('rejects when the divergence read fails instead of reporting nothing to pull', async () => {
    const local = await unrelatedPair();
    const { db } = fakeDb();
    h.db = db;
    const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
    const shimDir = await mkdtemp(path.join(fixtureBase, 'planmerge-save-shim-'));
    dirs.push(shimDir);
    await writeFile(
      path.join(shimDir, 'git'),
      [
        '#!/bin/sh',
        `for a in "$@"; do if [ "$a" = 'rev-list' ]; then echo "fatal: simulated failure" >&2; exit 128; fi; done`,
        `exec ${realGit} "$@"`,
        '',
      ].join('\n'),
    );
    await chmod(path.join(shimDir, 'git'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${savedPath}`;
    try {
      await expect(integrate(local)).rejects.toThrow(/git rev-list failed in/);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('stops the plan-merge detect when the branch read fails instead of finding nothing to merge', async () => {
    const local = await unrelatedPair();
    const { db } = fakeDb();
    const restore = await failingBranchRead();
    try {
      await expect(planMergeStep.detect!(contextFor(local, db))).rejects.toThrow(
        /git branch failed in/,
      );
    } finally {
      restore();
    }
  });

  it('still finds nothing to merge on a detached HEAD', async () => {
    const local = await unrelatedPair();
    await git(local, ['checkout', '--detach']);
    const { db } = fakeDb();
    const detected = await planMergeStep.detect!(contextFor(local, db));
    expect(detected).toMatchObject({ branch: '', conflicts: [], mergeOpen: false });
  });
});

it('names an unknown untracked state file through the real set-aside with origin ahead', async () => {
  const repoPath = await unrelatedPair();
  const fake = createFakeDb({
    users: schema.users,
    repositories: schema.repositories,
    tasks: schema.tasks,
    projectStateOutbox: schema.projectStateOutbox,
    projectStateSync: schema.projectStateSync,
    projectStateConflicts: schema.projectStateConflicts,
    planMirrorState: schema.planMirrorState,
  });
  const repositoryId = '00000000-0000-4000-8000-000000000001';
  const userId = '00000000-0000-4000-8000-000000000002';
  fake.insert(schema.users, { id: userId, role: 'admin' });
  fake.insert(schema.repositories, {
    id: repositoryId,
    userId,
    storagePath: repoPath,
    status: 'ready',
  });
  h.db = fake.db;
  await mkdir(path.join(repoPath, '.haive-data/state'), { recursive: true });
  await writeFile(path.join(repoPath, '.haive-data/state/my-unknown.txt'), 'mine');
  const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoPath, encoding: 'utf8' });
  const result = await integrateOrigin({
    repositoryId,
    repoPath,
    branch: 'main',
    userId,
    identity: IDENTITY,
    kept: new Map(),
  });
  expect(result).toMatchObject({
    landed: false,
    refusal: { code: 'projection_not_owned', file: '.haive-data/state/my-unknown.txt' },
  });
  expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoPath, encoding: 'utf8' })).toBe(
    before,
  );
  expect(await readFile(path.join(repoPath, '.haive-data/state/my-unknown.txt'), 'utf8')).toBe(
    'mine',
  );
});

/** No initial forge commit: the ordinary first Save & push destination. */
async function emptyOrigin() {
  const remote = await mkdtemp(path.join(fixtureBase, 'planmerge-empty-origin-'));
  const local = await mkdtemp(path.join(fixtureBase, 'planmerge-first-push-'));
  dirs.push(remote, local);
  await git(remote, ['init', '--bare', '-b', 'main']);
  await git(local, ['init', '-b', 'main']);
  await git(local, ['config', 'gc.auto', '0']);
  await writeFile(path.join(local, 'README.md'), '# Local project\n');
  await git(local, ['add', 'README.md']);
  await git(local, ['commit', '-m', 'initial local project']);
  await git(local, ['remote', 'add', 'origin', remote]);
  return { remote, local };
}

const readGit = async (cwd: string, args: string[]) =>
  (await exec('git', args, { cwd, env: { ...process.env, ...IDENTITY } })).stdout.trim();

describe('first push to an absent origin branch', () => {
  it.each([false, true])('pushes local history with a stale tracking ref: %s', async (stale) => {
    const { remote, local } = await emptyOrigin();
    if (stale) {
      await git(local, ['push', 'origin', 'main']);
      const writer = await mkdtemp(path.join(fixtureBase, 'planmerge-removed-writer-'));
      dirs.push(writer);
      await git(writer, ['clone', remote, '.']);
      await git(writer, ['config', 'gc.auto', '0']);
      await writeFile(path.join(writer, 'removed-remote.txt'), 'remote-only history\n');
      await git(writer, ['add', 'removed-remote.txt']);
      await git(writer, ['commit', '-m', 'remote-only change']);
      await git(writer, ['push', 'origin', 'main']);
      await git(local, ['fetch', 'origin', 'main']);
      await git(remote, ['update-ref', '-d', 'refs/heads/main']);
    }
    // Real plan commit, on top of the project's existing local commit.
    await mkdir(path.join(local, '.haive-data'));
    const plan: PlanMirror = {
      schemaVersion: 2,
      nodes: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          parentId: null,
          ordinal: 0,
          title: 'Local project',
          kind: 'component',
          body: null,
          status: 'todo',
          taskable: false,
        },
      ],
      edges: [],
      codeLinks: [],
    };
    await writeFile(path.join(local, '.haive-data/plan.json'), serializePlanMirror(plan));
    await writeFile(path.join(local, '.haive-data/plan.md'), renderPlanMarkdownFromMirror(plan));
    const committed = await commitPlanSnapshotFiles({
      repoPath: local,
      message: 'docs: save project plan',
      identity: IDENTITY,
    });
    expect(committed.committed).toBe(true);
    const before = await readGit(local, ['rev-parse', 'HEAD']);
    expect(committed.commitSha).toBe(before);
    const tracking = stale ? await readGit(local, ['rev-parse', 'origin/main']) : null;
    const { db } = fakeDb();
    h.db = db;
    const detected = await planMergeStep.detect!(contextFor(local, db));
    expect(detected).toMatchObject({ mergeOpen: false, conflicts: [], unrelated: true });
    expect(await integrate(local)).toMatchObject({ landed: false, previousCommit: before });
    expect(await readGit(local, ['rev-parse', 'HEAD'])).toBe(before);
    if (tracking) expect(await readGit(local, ['rev-parse', 'origin/main'])).toBe(tracking);
    await pushBranch({
      approvedOrigin: httpOrigin(remote),
      cwd: local,
      branch: 'main',
      sha: before,
      setUpstream: true,
      db: db as never,
      userId: 'u1',
    });
    expect(await readGit(remote, ['rev-parse', 'refs/heads/main'])).toBe(before);
    expect(await readGit(local, ['rev-parse', '--abbrev-ref', '@{upstream}'])).toBe('origin/main');
    expect(await readGit(local, ['rev-list', '--count', 'HEAD'])).toBe('2');
    expect(await readGit(remote, ['show', 'main:.haive-data/plan.json'])).toBe(
      serializePlanMirror(plan).trim(),
    );
    expect(await readGit(local, ['ls-tree', '--name-only', 'HEAD'])).not.toContain(
      'removed-remote.txt',
    );
  });
});

describe('a failed fetch is not proof of an absent remote branch', () => {
  it.each([
    [128, '', 'transport/authentication failure'],
    [1, '', 'unclassified failure'],
    [124, '', 'no answer at the time bound'],
    [0, '', 'empty success without the absence exit code'],
    [0, 'malformed answer', 'malformed success'],
    [2, 'malformed answer', 'absence exit code with unexpected output'],
    [2, ' \n', 'absence exit code with unexpected whitespace'],
    [0, `${'a'.repeat(40)}\trefs/heads/main\n`, 'branch appeared after failed fetch'],
  ])('rejects ls-remote result %s (%s, %s)', async (exit, stdout) => {
    const { local } = await emptyOrigin();
    const { db } = fakeDb();
    h.db = db;
    shim = await failGit(['ls-remote'], { exit, stdout, stderr: 'any diagnostic' });
    await expect(integrate(local)).rejects.toThrow('git fetch failed:');
    expect(await readGit(local, ['rev-list', '--count', 'HEAD'])).toBe('1');
  });

  it('rejects a remote read with no exit status', async () => {
    const { local } = await emptyOrigin();
    const { db } = fakeDb();
    h.db = db;
    const run = transport.originGitRun;
    vi.spyOn(transport, 'originGitRun').mockImplementation((cwd, args, ...rest) =>
      args.includes('ls-remote')
        ? Promise.resolve({ code: -1, noExit: 'SIGKILL', stdout: '', stderr: 'no answer' })
        : run(cwd, args, ...rest),
    );
    await expect(integrate(local)).rejects.toThrow('git fetch failed:');
  });

  it('does not force a push over a branch created after the absence read', async () => {
    const { remote, local } = await emptyOrigin();
    const { db } = fakeDb();
    h.db = db;
    expect(await integrate(local)).toMatchObject({ landed: false });
    const writer = await mkdtemp(path.join(fixtureBase, 'planmerge-new-writer-'));
    dirs.push(writer);
    await git(writer, ['init', '-b', 'main']);
    await git(writer, ['config', 'gc.auto', '0']);
    await writeFile(path.join(writer, 'forge.txt'), 'created concurrently\n');
    await git(writer, ['add', 'forge.txt']);
    await git(writer, ['commit', '-m', 'concurrent origin initialization']);
    await git(writer, ['remote', 'add', 'origin', remote]);
    await git(writer, ['push', 'origin', 'main']);
    const remoteHead = await readGit(remote, ['rev-parse', 'refs/heads/main']);
    const sha = await readGit(local, ['rev-parse', 'HEAD']);
    await expect(
      pushBranch({
        approvedOrigin: httpOrigin(remote),
        cwd: local,
        branch: 'main',
        sha,
        setUpstream: true,
        db: db as never,
        userId: 'u1',
      }),
    ).rejects.toThrow();
    expect(await readGit(remote, ['rev-parse', 'refs/heads/main'])).toBe(remoteHead);
    expect(await readGit(local, ['rev-parse', 'HEAD'])).toBe(sha);
  });
});
