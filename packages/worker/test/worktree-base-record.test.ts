import { execFile } from 'node:child_process';
import { cp, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { configService } from '@haive/shared';
import { worktreeSetupStep } from '../src/step-engine/steps/workflow/01-worktree-setup.js';
import type { StepApplyArgs, StepContext } from '../src/step-engine/step-definition.js';

// 01 records the base branch and the commit the task's branch was forked from, in its output for
// the readers and on the tasks row for a Retry of 01.

const run = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const BRANCH = 'feature/add-ddev';

type Detected = Awaited<ReturnType<NonNullable<typeof worktreeSetupStep.detect>>>;

/** The repository, built once; each test works on its own copy. */
let seed: string;
let root: string;
let shaA: string;
let shaB: string;
let row: Record<string, unknown>;

async function git(dir: string, ...args: string[]): Promise<string> {
  return (await run('git', ['-c', 'gc.auto=0', ...args], { cwd: dir, env: GIT_ENV })).stdout.trim();
}

async function commit(dir: string, file: string): Promise<string> {
  await writeFile(path.join(dir, file), `${file}\n`, 'utf8');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
}

beforeAll(async () => {
  seed = await mkdtemp(path.join(tmpdir(), 'wt-base-seed-'));
  await git(seed, 'init', '-q', '-b', 'main');
  shaA = await commit(seed, 'a.txt');
  shaB = await commit(seed, 'b.txt');
});

afterAll(async () => {
  await rm(seed, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  // git reports a worktree by its realpath and apply compares that string.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'wt-base-')));
  await cp(seed, root, { recursive: true });
  row = {
    id: 'task1',
    title: 'Add DDEV',
    description: null,
    metadata: null,
    repositoryId: 'r1',
    worktreeBranch: null,
    worktreePath: null,
    worktreeBaseBranch: null,
    worktreeBaseCommit: null,
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

/** `apply` writes to the row, so a Retry reads what the first pass left. Reads honour `columns`;
 *  the claimant lookups (the only reads that select `id`) answer null. */
function mkCtx(): StepContext {
  const db = {
    query: {
      tasks: {
        findFirst: async (args?: { columns?: Record<string, boolean> }) => {
          const columns = args?.columns;
          if (columns?.id) return null;
          if (!columns) return { ...row };
          return Object.fromEntries(
            Object.keys(columns)
              .filter((k) => columns[k])
              .map((k) => [k, row[k]]),
          );
        },
      },
      taskEvents: { findMany: async () => [] },
      repositories: { findFirst: async () => null },
    },
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
    }),
    update: (table: unknown) => {
      if (table !== schema.tasks) throw new Error('01 wrote to a table other than tasks');
      return {
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            Object.assign(row, values);
          },
        }),
      };
    },
  } as unknown as Database;
  return {
    taskId: 'task1',
    userId: 'u1',
    repoPath: root,
    sandboxWorkdir: '/haive/workdir',
    logger,
    db,
  } as unknown as StepContext;
}

/** One pass of 01: detect, then submit the proposed branch, optionally on another base. */
async function setup(syncedBase?: string, branchName = BRANCH) {
  const ctx = mkCtx();
  const detected: Detected = await worktreeSetupStep.detect!(ctx);
  return worktreeSetupStep.apply(ctx, {
    detected: syncedBase ? { ...detected, syncedBase } : detected,
    formValues: { branchName },
    iteration: 0,
    previousIterations: [],
  } as unknown as StepApplyArgs<Detected>);
}

const record = () => ({
  branch: row.worktreeBaseBranch,
  commit: row.worktreeBaseCommit,
});

describe('R6 01 records the base of the task branch', () => {
  it('records the base branch and the fork commit on a fresh apply', async () => {
    const applied = await setup();
    expect(record()).toEqual({ branch: 'main', commit: shaB });
    expect(applied).toMatchObject({ baseBranch: 'main', baseCommit: shaB });
  }, 30_000);

  it('keeps the record on a Retry after main was reset back', async () => {
    const first = await setup();
    await commit(first.worktreePath, 'task.txt');
    await git(root, 'update-ref', 'refs/heads/main', shaA);
    expect(await setup('main')).toMatchObject({ baseCommit: shaB });
    expect(record()).toEqual({ branch: 'main', commit: shaB });
  }, 30_000);

  it('keeps the record when the branch exists but its worktree is gone', async () => {
    const first = await setup();
    await commit(first.worktreePath, 'task.txt');
    await git(root, 'worktree', 'remove', '--force', first.worktreePath);
    await git(root, 'update-ref', 'refs/heads/main', shaA);
    await setup('main');
    expect(record()).toEqual({ branch: 'main', commit: shaB });
  }, 30_000);

  it('recomputes on a Retry with another base branch', async () => {
    const first = await setup();
    await commit(first.worktreePath, 'task.txt');
    // `other` forks at A and has a commit of its own, so its merge base with the task is A.
    await git(root, 'checkout', '-q', '-b', 'other', shaA);
    await commit(root, 'other.txt');
    await git(root, 'checkout', '-q', 'main');
    await setup('other');
    expect(record()).toEqual({ branch: 'other', commit: shaA });
  }, 30_000);

  it('recomputes on a Retry that picks another existing branch on the same base', async () => {
    await setup();
    // main moves on to C, and an unclaimed branch already sits at C: its base is C, not the B the
    // first branch recorded.
    const shaC = await commit(root, 'c.txt');
    await git(root, 'branch', 'other-task', shaC);
    await setup('main', 'other-task');
    expect(record()).toEqual({ branch: 'main', commit: shaC });
  }, 30_000);

  it('forks from the branch when a tag carries the base name', async () => {
    await git(root, 'tag', 'main', shaA);
    const applied = await setup('main');
    expect(record()).toEqual({ branch: 'main', commit: shaB });
    expect(await git(applied.worktreePath, 'rev-parse', 'HEAD')).toBe(shaB);
  }, 30_000);
});
