import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { schema, type Database } from '@haive/database';
import { emptyProjectState, renderProjectState } from '@haive/shared/project-state';
import { gitTemplate } from '../../test/support/git-template.js';
import {
  commitBeforeProjectionPutBack,
  listBranchProjectionEdits,
  revertHaiveProjectionsOnBranch,
} from './branch-revert.js';
import { commitProjectStatePush } from './push.js';
import { reviewWatermarkIntake, reviewWatermarkOrder } from './review-watermarks.js';

const exec = promisify(execFile);
const IDENTITY = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
const SETTINGS = '.haive-data/state/settings';
const FILE = `${SETTINGS}/scope-exclude-globs.json`;
const MISSING = 'b'.repeat(40);

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: { ...process.env, ...IDENTITY } });
  return stdout.toString().trim();
}
const revOf = (dir: string, rev = 'HEAD') => git(dir, ['rev-parse', rev]);

async function commit(dir: string, file: string, body: string): Promise<string> {
  await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await writeFile(path.join(dir, file), body, 'utf8');
  await git(dir, ['add', '-A', '--', file]);
  await git(dir, ['commit', '-qm', file]);
  return revOf(dir);
}

/** A commit with the tree of `of` and no parents. */
const orphanOf = (dir: string, of: string) =>
  git(dir, ['commit-tree', `${of}^{tree}`, '-m', 'orphan']);

async function graft(repo: string, sha: string, ...parents: string[]): Promise<void> {
  await mkdir(path.join(repo, '.git/info'), { recursive: true });
  await writeFile(path.join(repo, '.git/info/grafts'), `${[sha, ...parents].join(' ')}\n`);
}

type Rewrite = 'graft' | 'replace ref';
const REWRITES: Rewrite[] = ['graft', 'replace ref'];

/** Makes `sha` answer with `parents` in place of its own, without changing its id. */
async function reparent(repo: string, how: Rewrite, sha: string, parents: string[]): Promise<void> {
  if (how === 'graft') return graft(repo, sha, ...parents);
  const flags = parents.flatMap((p) => ['-p', p]);
  const other = await git(repo, ['commit-tree', `${sha}^{tree}`, ...flags, '-m', 'x']);
  await git(repo, ['replace', sha, other]);
}

/** A replace ref for an object the repository does not hold, which `git replace` refuses to make. */
async function replaceMissing(repo: string, missing: string, by: string): Promise<void> {
  await mkdir(path.join(repo, '.git/refs/replace'), { recursive: true });
  await writeFile(path.join(repo, '.git/refs/replace', missing), `${by}\n`);
}

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5 });
});

const template = gitTemplate(async (parent) => {
  await git(parent, ['init', '-q', '-b', 'main']);
  await git(parent, ['config', 'gc.auto', '0']);
  for (const [rel, text] of renderProjectState({
    ...emptyProjectState(),
    settings: { 'scope-exclude-globs': ['old/**'] },
  })) {
    await mkdir(path.dirname(path.join(parent, '.haive-data/state', rel)), { recursive: true });
    await writeFile(path.join(parent, '.haive-data/state', rel), text);
  }
  await git(parent, ['add', '-A']);
  await git(parent, ['commit', '-qm', 'initial']);
  const wt = path.join(parent, '.haive', 'worktrees', 'feature-x');
  await mkdir(path.dirname(wt), { recursive: true });
  await git(parent, ['worktree', 'add', '-q', '-b', 'feature/x', wt, 'main']);
});

/** A repository on `main` with a project state record, and a `feature/x` worktree. */
async function fixture(): Promise<{ parent: string; wt: string }> {
  const { dir: parent } = await template.copy();
  dirs.push(parent);
  const wt = path.join(parent, '.haive', 'worktrees', 'feature-x');
  // A linked worktree records absolute paths in both directions; neither copy may use the template.
  await writeFile(path.join(wt, '.git'), `gitdir: ${parent}/.git/worktrees/feature-x\n`);
  await writeFile(path.join(parent, '.git/worktrees/feature-x/gitdir'), `${wt}/.git\n`);
  return { parent, wt };
}

/** The slice of the database a put-back reaches: its record is a task event. */
function stubDb() {
  const events: { eventType: string; payload: { synced?: boolean; commit?: string } }[] = [];
  const db = {
    query: {
      users: { findFirst: async () => undefined },
      tasks: { findFirst: async () => ({ repositoryId: 'r1' }) },
      repositories: { findFirst: async () => ({ credentialsSecretId: null }) },
    },
    insert: (table: unknown) => ({
      values: async (v: (typeof events)[number]) => {
        if (table === schema.taskEvents) events.push(v);
      },
    }),
    delete: () => ({ where: async () => void events.splice(0) }),
    update: () => ({
      set: () => ({
        where: async () => {
          for (const e of events) e.payload = { ...e.payload, synced: true };
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: async () => events.map((e) => ({ payload: e.payload })) }),
      }),
    }),
  };
  return { db, events };
}

const noop = () => undefined;
const context = (parent: string, db: unknown) =>
  ({
    taskId: 'task-1',
    taskStepId: 'ts-1',
    userId: 'user-1',
    repoPath: parent,
    db,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
  }) as never;
const revert = (parent: string, wt: string, db: unknown) =>
  revertHaiveProjectionsOnBranch({
    ctx: context(parent, db),
    worktree: wt,
    branch: 'feature/x',
    target: 'main',
  });

/** A branch that edited a setting and had it put back once. */
async function putBack() {
  const { parent, wt } = await fixture();
  const pre = await commit(wt, FILE, '"agent"\n');
  const h = stubDb();
  const first = (await revert(parent, wt, h.db))!;
  return { parent, wt, pre, first, h };
}

describe('review watermark ancestry is read from the stored objects', () => {
  it.each(REWRITES)('a %s cannot hide that one watermark precedes the other', async (how) => {
    const { parent } = await fixture();
    const one = await revOf(parent);
    const two = await commit(parent, 'two.txt', 'two\n');
    await reparent(parent, how, two, [await orphanOf(parent, one)]);
    const mark = (sha: string) => ({ kbSyncedCommit: sha });
    await expect(reviewWatermarkIntake(parent, mark(one))).resolves.toEqual(mark(one));
    const order = await reviewWatermarkOrder(parent, mark(one), mark(two));
    expect(order(one, two)).toBe('incoming');
  });

  it('a graft cannot make a known fork look like another history', async () => {
    const { parent, wt } = await fixture();
    const ours = await commit(parent, 'ours.txt', 'ours\n');
    const theirs = await commit(wt, 'theirs.txt', 'theirs\n');
    await graft(parent, theirs, await orphanOf(parent, theirs));
    const order = await reviewWatermarkOrder(
      parent,
      { kbSyncedCommit: ours },
      { kbSyncedCommit: theirs },
    );
    expect(order(ours, theirs)).toBe('incomparable');
  });

  it('a replace ref cannot stand in for a watermark commit that is missing', async () => {
    const { parent } = await fixture();
    await replaceMissing(parent, MISSING, await revOf(parent));
    await expect(reviewWatermarkIntake(parent, { kbSyncedCommit: MISSING })).rejects.toThrow(
      'fetch its commit history',
    );
  });
});

describe('a branch put-back reads ancestry from the stored objects', () => {
  it.each(REWRITES)('a %s cannot move the fork point onto the branch tip', async (how) => {
    const { parent, wt } = await fixture();
    const fork = await revOf(parent);
    const tip = await commit(wt, FILE, '"agent"\n');
    const main = await commit(parent, 'main.txt', 'main\n');
    await reparent(parent, how, main, [fork, tip]);
    await expect(
      listBranchProjectionEdits({ repoPath: parent, branch: 'feature/x', target: 'main' }),
    ).resolves.toEqual([FILE]);
  });

  it('a graft cannot make the put-back commit leave the history of the branch', async () => {
    const { parent, wt, h } = await putBack();
    const later = await commit(wt, 'late.txt', 'late\n');
    await graft(parent, later, await revOf(parent, 'main'));
    await revert(parent, wt, h.db);
    expect(h.events).toHaveLength(1);
  });

  it('a recorded commit that is missing drops its record despite a replace ref', async () => {
    const { parent, wt, h } = await putBack();
    await commit(wt, 'late.txt', 'late\n');
    h.events[0]!.payload.commit = MISSING;
    await replaceMissing(parent, MISSING, await revOf(parent, 'main'));
    await expect(revert(parent, wt, h.db)).resolves.toBeNull();
    expect(h.events).toEqual([]);
  });

  it('a graft cannot stop a put-back that never landed from being resumed', async () => {
    const { parent, wt, pre, first, h } = await putBack();
    const recorded = h.events[0];
    await git(wt, ['reset', '-q', '--hard', pre]);
    await graft(parent, first.commit, await orphanOf(parent, pre));
    await revert(parent, wt, h.db);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toBe(recorded);
    expect(await revOf(wt)).toBe(first.commit);
  });

  it('a graft cannot hide the commit a put-back replaced', async () => {
    const { parent, pre, first, h } = await putBack();
    await graft(parent, first.commit, await orphanOf(parent, pre));
    await expect(
      commitBeforeProjectionPutBack(context(parent, h.db), 'feature/x', first.commit),
    ).resolves.toBe(pre);
  });
});

describe('a project state push reads the common history from the stored objects', () => {
  it('a graft cannot drop a setting the root added since the branch forked', async () => {
    const { parent, wt } = await fixture();
    const fork = await revOf(parent);
    const added = `${SETTINGS}/rtk-version.json`;
    const root = await commit(parent, added, '"root-version"\n');
    const tip = await commit(wt, 'work.txt', 'work\n');
    await graft(parent, tip, fork, root);
    await commitProjectStatePush({} as Parameters<Parameters<Database['transaction']>[0]>[0], {
      repositoryId: null,
      sourcePath: parent,
      targetPath: wt,
      identity: IDENTITY,
    });
    expect(await git(wt, ['ls-tree', '--name-only', 'HEAD', '--', added])).toBe(added);
  });
});
