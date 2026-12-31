import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { logger } from '@haive/shared/logger';
import { resolveForkPoint } from '../src/orchestrator/fork-point-personas.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { readReviewDiff } from '../src/step-engine/review-diff.js';
import {
  collectChangedLineMap,
  collectImplementationFiles,
} from '../src/step-engine/steps/workflow/_impl-changes.js';
import { loadDependencyPolicy } from '../src/step-engine/steps/workflow/_dependency-policy.js';
import { loadTaskReviewerPersonaCheck } from '../src/step-engine/steps/workflow/_reviewer-persona-edits.js';
import { taskChangeFingerprint } from '../src/step-engine/steps/workflow/_gate-house-rules.js';
import {
  assertGate3TreeUnchanged,
  readGate3Tree,
} from '../src/step-engine/steps/workflow/_gate3-tree.js';
import { measureImplementationSize } from '../src/step-engine/steps/workflow/_change-size.js';

// The task's base is the commit recorded when its branch was forked, so the change under review
// stays the task's own however the base branch name moves afterwards.

const m = vi.hoisted(() => ({ loadPreviousStepOutput: vi.fn() }));
vi.mock('../src/step-engine/steps/onboarding/_helpers.js', async (original) => ({
  ...(await original<typeof import('../src/step-engine/steps/onboarding/_helpers.js')>()),
  loadPreviousStepOutput: m.loadPreviousStepOutput,
}));
vi.mock('../src/step-engine/review-dimension-context.js', () => ({
  resolveTaskReviewDimensions: vi.fn(async () => ({ enabled: [] })),
}));
vi.mock('../src/queues/cli-exec/secret-mask.js', async () => {
  const { secretMaskPolicy } = await import('../src/queues/cli-exec/secret-mask-policy.js');
  return { taskSecretMaskPolicy: vi.fn(async () => secretMaskPolicy({})) };
});

const exec = promisify(execFile);
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', ['-c', 'gc.auto=0', ...args], { cwd, env })).stdout.trim();

const PEER = '.claude/agents/peer-reviewer.md';
const OTHER = '.claude/agents/logic-lunatic.md';

/** The repository, built once; each test works on its own copy. */
let seed: string;
let root: string;
let tree: string;
let shaA: string;
let shaB: string;
let tip: string;
/** 01-worktree-setup's output, which every reader takes the base from. */
let setupOutput: Record<string, unknown>;

async function put(base: string, rel: string, content: string): Promise<void> {
  const abs = path.join(base, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

async function commit(base: string, message: string): Promise<string> {
  await git(base, 'add', '-A');
  await git(base, 'commit', '-qm', message);
  return git(base, 'rev-parse', 'HEAD');
}

const moveMain = (sha: string) => git(root, 'update-ref', 'refs/heads/main', sha);

function ctx(): StepContext {
  const db = {
    query: {
      tasks: { findFirst: async () => undefined },
      repositories: { findFirst: async () => null },
    },
    // No DAG issues: nothing but git may name a changed file here.
    select: () => ({ from: () => ({ where: async () => [] }) }),
  } as unknown as Database;
  return {
    taskId: 'task',
    taskStepId: 'step',
    userId: 'user',
    round: 0,
    repoPath: root,
    workspacePath: root,
    sandboxWorkdir: '/haive/workdir',
    db,
    logger: logger.child({ test: 'fork-base' }),
    signal: new AbortController().signal,
    throwIfCancelled() {},
    async emitProgress() {},
  } as unknown as StepContext;
}

/** main holds A then B; `feature/x`, forked at B in its own worktree, commits task.txt. */
beforeAll(async () => {
  root = seed = await realpath(await mkdtemp(path.join(tmpdir(), 'haive-fork-base-seed-')));
  await git(root, 'init', '-q', '-b', 'main');
  await writeFile(path.join(root, '.git/info/exclude'), '.haive/\n');
  await put(root, 'a.txt', 'a\n');
  await put(root, PEER, 'PEER A\n');
  await put(root, OTHER, 'OTHER A\n');
  shaA = await commit(root, 'A');
  await put(root, 'b.txt', 'b\n');
  await put(root, OTHER, 'OTHER B\n');
  shaB = await commit(root, 'B');
  tree = path.join(root, '.haive/worktrees/x');
  await git(root, 'worktree', 'add', '-q', '-b', 'feature/x', tree, 'main');
  await put(tree, 'task.txt', 'task\n');
  tip = await commit(tree, 'task');
});

afterAll(async () => {
  await rm(seed, { recursive: true, force: true });
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'haive-fork-base-')));
  await cp(seed, root, { recursive: true });
  tree = path.join(root, '.haive/worktrees/x');
  await writeFile(path.join(tree, '.git'), `gitdir: ${root}/.git/worktrees/x\n`);
  await writeFile(path.join(root, '.git/worktrees/x/gitdir'), `${tree}/.git\n`);
  setupOutput = { worktreePath: tree, baseBranch: 'main', baseCommit: shaB };
  m.loadPreviousStepOutput.mockImplementation(async (_db, _task, stepId: string) =>
    stepId === '01-worktree-setup' ? { output: setupOutput } : null,
  );
});

afterEach(async () => {
  m.loadPreviousStepOutput.mockReset();
  await rm(root, { recursive: true, force: true });
});

const files = async () => {
  const set = await collectImplementationFiles(ctx(), tree);
  expect(set.scanError).toBeNull();
  return [...set.files].sort();
};

const MOVES: [string, () => Promise<unknown>][] = [
  ['R1 main reset back to A', () => moveMain(shaA)],
  ['R2 main moved to the task tip (merged back)', () => moveMain(tip)],
  [
    'R2b main is a merge commit of the task',
    async () => {
      await git(root, 'merge', '-q', '--no-ff', '-m', 'merge task', 'feature/x');
    },
  ],
  ['R3 a tag named main at A', () => git(root, 'tag', 'main', shaA)],
];

describe.each(MOVES)('%s', (_name, move) => {
  beforeEach(async () => {
    await move();
  });

  it('lists exactly the file the task changed', async () => {
    expect(await files()).toEqual(['task.txt']);
  });

  it('maps lines for exactly the file the task changed', async () => {
    const map = await collectChangedLineMap(ctx(), tree);
    expect([...(map?.keys() ?? [])].sort()).toEqual(['task.txt']);
  });

  it('reads the review diff of exactly the task change against B', async () => {
    const result = await readReviewDiff(ctx(), tree, {
      worktreePath: tree,
      maxBytes: 65_536,
    });
    expect(result).toMatchObject({ status: 'ready' });
    const payload = JSON.parse((result as { content: string }).content);
    expect(payload.scope.files).toEqual(['task.txt']);
    expect(payload.forkPoint).toBe(shaB);
  });

  it('measures exactly the task change from B', async () => {
    const size = await measureImplementationSize(ctx(), tree);
    expect(size).toMatchObject({ state: 'measured', baseCommit: shaB });
    expect(size.result?.touched).toEqual(['task.txt']);
  });

  it('R7 resolves the recorded commit', async () => {
    const base = { branch: 'main', commit: shaB };
    expect(await resolveForkPoint(tree, base)).toBe(shaB);
  });
});

describe('R4 a replace ref that makes B read as the task commit', () => {
  beforeEach(async () => {
    await git(root, 'replace', shaB, tip);
  });

  it('still lists the task file', async () => {
    expect(await files()).toEqual(['task.txt']);
  });

  it('still carries the task file in the review diff', async () => {
    const result = await readReviewDiff(ctx(), tree, {
      worktreePath: tree,
      maxBytes: 65_536,
    });
    expect(result).toMatchObject({ status: 'ready' });
    const payload = JSON.parse((result as { content: string }).content);
    expect(payload.scope.files).toEqual(['task.txt']);
    expect(payload.diff).toContain('b/task.txt');
  });

  it('still measures the task file', async () => {
    const size = await measureImplementationSize(ctx(), tree);
    expect(size.result?.touched).toEqual(['task.txt']);
  });
});

describe('R8 the local base branch is gone', () => {
  beforeEach(async () => {
    await git(root, 'update-ref', '-d', 'refs/heads/main');
  });

  it('keeps the recorded commit when a tag of the same name is at a task commit', async () => {
    await git(root, 'tag', 'main', tip);
    await put(tree, 'task-2.txt', 'task 2\n');
    await commit(tree, 'task 2');
    expect(await resolveForkPoint(tree, { branch: 'main', commit: shaB })).toBe(shaB);
  });

  it('resolves the plain name when no commit was recorded', async () => {
    await git(root, 'tag', 'main', shaB);
    expect(await resolveForkPoint(tree, 'main')).toBe(shaB);
  });
});

describe('R5 the other fork-point readers with main reset back to A', () => {
  it('reads dependency ownership from B', async () => {
    await moveMain(shaA);
    expect((await loadDependencyPolicy(ctx(), tree)).baselineRef).toBe(shaB);
  });

  it('compares reviewer personas against B', async () => {
    await put(tree, PEER, 'PEER TASK\n');
    await commit(tree, 'edit the reviewer');
    await moveMain(shaA);
    // OTHER changed between A and B, not by the task: against A it would read as an edit.
    expect(await loadTaskReviewerPersonaCheck(ctx())).toEqual({
      state: 'edited',
      edits: [{ id: 'peer-reviewer', rel: PEER, change: 'edited' }],
    });
  });

  it('keeps the change fingerprint when main moves', async () => {
    const before = await taskChangeFingerprint(ctx());
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    await moveMain(shaA);
    expect(await taskChangeFingerprint(ctx())).toBe(before);
  });
});

describe('guard: the base moves in ways a merge base already answers', () => {
  async function advanceMain(): Promise<void> {
    await put(root, 'main-new.txt', 'new\n');
    await commit(root, 'main moved on');
  }

  it('G1 main advanced, unmerged', async () => {
    await advanceMain();
    expect(await files()).toEqual(['task.txt']);
  });

  it('G2 advanced main merged into the task', async () => {
    await advanceMain();
    await git(tree, 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
    expect(await files()).toEqual(['task.txt']);
  });

  it('G3 task rebased onto advanced main', async () => {
    await advanceMain();
    await git(tree, 'rebase', '-q', 'main');
    expect(await files()).toEqual(['task.txt']);
  });
});

describe.each([
  ['no recorded commit', {}],
  ['a null recorded commit', { baseCommit: null }],
] as [string, Record<string, unknown>][])("G4 no record (%s) answers as today's", (_name, none) => {
  beforeEach(() => {
    setupOutput = { worktreePath: tree, baseBranch: 'main', ...none };
  });

  it('lists the files of B once main is reset back to A', async () => {
    await moveMain(shaA);
    expect(await files()).toEqual(['.claude/agents/logic-lunatic.md', 'b.txt', 'task.txt']);
    expect((await loadDependencyPolicy(ctx(), tree)).baselineRef).toBe(shaA);
    expect(await resolveForkPoint(tree, 'main')).toBe(shaA);
  });

  it('lists nothing once main is the task tip', async () => {
    await moveMain(tip);
    expect(await files()).toEqual([]);
  });
});

describe('G5 the gate 3 tree with no edits, main reset back to A', () => {
  beforeEach(async () => {
    await put(tree, 'loose.txt', 'uncommitted\n');
    await moveMain(shaA);
  });

  it('agrees with itself on a string base', async () => {
    const stored = await readGate3Tree(tree, 'main');
    expect(stored.fingerprint).not.toBeNull();
    await expect(assertGate3TreeUnchanged(tree, stored)).resolves.toBeUndefined();
  });

  it('agrees with itself on a recorded {branch, commit} base', async () => {
    const base = { branch: 'main', commit: shaB };
    const stored = await readGate3Tree(tree, base);
    expect(stored.fingerprint).not.toBeNull();
    expect(Object.keys(stored.files ?? {}).sort()).toEqual(['loose.txt', 'task.txt']);
    await expect(assertGate3TreeUnchanged(tree, stored)).resolves.toBeUndefined();
  });
});

it('keeps both type-change blocks in the review scope caller', async () => {
  await rm(path.join(tree, 'b.txt'));
  await symlink('task.txt', path.join(tree, 'b.txt'));
  await commit(tree, 'replace file with link');
  const map = await collectChangedLineMap(ctx(), tree);
  expect(map?.get('b.txt')).toEqual({
    whole: false,
    ranges: [
      [0, 1],
      [1, 1],
    ],
  });
});
