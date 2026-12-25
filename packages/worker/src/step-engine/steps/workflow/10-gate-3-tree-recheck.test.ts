vi.mock('./_check-tamper-store.js', () => ({ loadTamperHistory: vi.fn(async () => undefined) }));
vi.mock('./_fix-test-store.js', () => ({ loadFixTestRecords: vi.fn(async () => []) }));
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { gate3CommitStep } from './10-gate-3-commit.js';
import * as treeModule from './_gate3-tree.js';
import {
  FINGERPRINT_READ_BYTES,
  readChangedFiles,
} from '../../../orchestrator/house-rules-dispatch.js';
import { FS_RECOVERY_EXCLUDES } from '../../../repo/git-stage.js';
import { ReopenStepFormError } from '../../step-definition.js';
import type { StepContext } from '../../step-definition.js';

const exec = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@haive.local',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@haive.local',
};
async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir, env: GIT_ENV });
  return stdout.toString();
}

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/** A db that answers each query with the next queued row set (the first is 01-worktree-setup). */
function queuedDb(results: unknown[][]) {
  const next = () => Promise.resolve(results.shift() ?? []);
  const chain: Record<string, unknown> = {};
  Object.assign(chain, {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => next(),
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      next().then(resolve, reject),
  });
  return {
    select: () => chain,
    query: {
      tasks: {
        findFirst: async () => ({
          type: 'workflow',
          runListSnapshot: null,
          repositoryId: null,
          changedPaths: [],
        }),
      },
      users: { findFirst: async () => undefined },
    },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  };
}

function mkCtx(workspacePath: string, results: unknown[][] = []): StepContext {
  return {
    repoPath: workspacePath,
    workspacePath,
    sandboxWorkdir: workspacePath,
    userId: 'u1',
    taskId: 't1',
    taskStepId: 'step1',
    throwIfCancelled() {},
    db: queuedDb(results),
    logger,
  } as unknown as StepContext;
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const rand = () => `${randomBytes(8).toString('hex')}\n`;
const put = async (repo: string, rel: string, body = rand()) => {
  await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
  await writeFile(path.join(repo, rel), body);
};

/** main holds a.txt and a .gitignore; branch `task` holds one more commit, so HEAD is past the fork point. */
async function buildTaskRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'gate3-tree-seed-'));
  await git(repo, ['init', '-q', '-b', 'main']);
  await put(repo, '.gitignore', 'cache/\n.env\n');
  await put(repo, 'a.txt');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'seed']);
  await git(repo, ['checkout', '-q', '-b', 'task']);
  await put(repo, 't.txt');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '-q', '-m', 'task work']);
  return repo;
}

let template: string;
beforeAll(async () => {
  template = await buildTaskRepo();
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});

/** A fresh copy of the seed repository: each test writes, so none shares one. */
async function seedTaskRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'gate3-tree-'));
  dirs.push(repo);
  await exec('cp', ['-a', `${template}/.`, repo]);
  return repo;
}

const detectCtx = (repo: string) =>
  mkCtx(repo, [[{ output: { worktreePath: repo, baseBranch: 'main' } }]]);

/** The parked state of the issue: a.txt tracked and dirty, b.txt untracked. */
async function parked(extra: (repo: string) => Promise<void> = async () => {}) {
  const repo = await seedTaskRepo();
  await put(repo, 'a.txt');
  await put(repo, 'b.txt');
  await extra(repo);
  const detected = await gate3CommitStep.detect!(detectCtx(repo));
  return { repo, detected };
}

type Detected = Awaited<ReturnType<NonNullable<typeof gate3CommitStep.detect>>>;
const submit = (
  repo: string,
  detected: Detected,
  extra: Record<string, unknown> = {},
  formValues: Record<string, unknown> = { commit: true, commitMessage: 'feat: x' },
) =>
  gate3CommitStep.apply(mkCtx(repo), {
    detected,
    formValues,
    llmOutput: { commitMessage: 'fix: generated' },
    iteration: 0,
    previousIterations: [],
    ...extra,
  } as never);

const head = (repo: string) => git(repo, ['rev-parse', 'HEAD']);
const staged = (repo: string) => git(repo, ['diff', '--cached', '--name-only']);
const committedFiles = async (repo: string) =>
  (await git(repo, ['show', '--name-only', '--format=', 'HEAD'])).split('\n').filter(Boolean);

async function rejection(promise: Promise<unknown>): Promise<ReopenStepFormError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ReopenStepFormError);
  return err as ReopenStepFormError;
}

describe('C0 detect records the tree', () => {
  it('names the base and a fingerprint when a worktree is known, nothing otherwise', async () => {
    const { detected } = await parked();
    expect(detected.tree).toEqual({
      base: 'main',
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      files: expect.any(Object),
    });
    const repo = await seedTaskRepo();
    expect((await gate3CommitStep.detect!(mkCtx(repo))).tree).toBeUndefined();
  });
});

describe('C1 an edit after the form parked reopens it', () => {
  it('rejects with the notice shape, names only the changed path, stages nothing, then commits the fresh form', async () => {
    const { repo, detected } = await parked();
    const before = await head(repo);
    const edited = rand();
    await put(repo, 'b.txt', edited);
    const err = await rejection(submit(repo, detected));
    expect(err.name).toBe('ReopenStepFormError');
    expect(err.notice).toBe(true);
    expect(err.reuseFormValues).toBe(true);
    expect(err.newAttempt).toBe(false);
    expect(err.rerunPreForm).toBe(false);
    expect(err.message).toContain('b.txt');
    expect(err.message).not.toContain('a.txt');
    expect(await head(repo)).toBe(before);
    expect(await staged(repo)).toBe('');

    const fresh = await gate3CommitStep.detect!(detectCtx(repo));
    const out = await submit(repo, fresh);
    expect(out.committed).toBe(true);
    expect(await git(repo, ['show', 'HEAD:b.txt'])).toBe(edited);
  });

  it('names at most 8 of 12 edited paths and stays short', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
    const { repo, detected } = await parked(async (r) => {
      for (const n of names) await put(r, n);
    });
    for (const n of names) await put(repo, n);
    const err = await rejection(submit(repo, detected));
    expect(err.message.match(/f\d\d\.txt/g)?.length).toBeLessThanOrEqual(8);
    expect(err.message).toMatch(/\b4\b/);
    expect(err.message.length).toBeLessThan(1500);
  });

  it('labels a path named like an Object.prototype member as added', async () => {
    const { repo, detected } = await parked();
    await put(repo, 'constructor');
    const err = await rejection(submit(repo, detected));
    expect(err.message).toMatch(/added[^\n]*constructor/);
  });

  it('never repeats a hostile file name raw', async () => {
    const hostile = 'x`[l](http://e.example)\nz.txt';
    const { repo, detected } = await parked();
    await put(repo, hostile);
    const err = await rejection(submit(repo, detected));
    expect(err.message).not.toContain(hostile);
    expect(err.message).not.toContain('\nz.txt');
  });
});

describe('C1b an edit that changes no file bytes reopens it', () => {
  const relink = async (repo: string, rel: string, target: string) => {
    await rm(path.join(repo, rel), { force: true });
    await mkdir(path.dirname(path.join(repo, rel)), { recursive: true });
    await symlink(target, path.join(repo, rel));
  };
  /** Registered, since gate 3 refuses an unregistered nested repository before the re-check. */
  const addSubmodule = async (repo: string) => {
    await git(repo, ['init', '-q', 'nested']);
    await commitNested(repo);
    await put(repo, '.gitmodules', '[submodule "nested"]\n path = nested\n url = ./nested\n');
  };
  const commitNested = async (repo: string) => {
    const nested = path.join(repo, 'nested');
    await put(nested, 'n.txt');
    await git(nested, ['add', '-A']);
    await git(nested, ['commit', '-q', '-m', 'nested']);
  };

  it.each([
    [
      'the execute bit is set',
      async () => {},
      (r: string) => chmod(path.join(r, 'a.txt'), 0o755),
      'a.txt',
    ],
    [
      'a link is retargeted',
      (r: string) => relink(r, 'link', '/outside/one'),
      (r: string) => relink(r, 'link', '/outside/two'),
      'link',
    ],
    ['a nested checkout gets a commit', addSubmodule, commitNested, 'nested'],
    [
      'a submodule that status ignores gets a commit',
      async (r: string) => {
        await addSubmodule(r);
        await git(r, ['add', '-A']);
        await git(r, ['commit', '-q', '-m', 'existing submodule']);
        await git(r, ['branch', '-f', 'main', 'HEAD']);
        await git(r, ['config', 'submodule.nested.ignore', 'all']);
        await put(r, 'a.txt');
      },
      commitNested,
      'nested',
    ],
  ])('when %s', async (_name, before, after, named) => {
    const { repo, detected } = await parked(before);
    const at = await head(repo);
    await after(repo);
    const err = await rejection(submit(repo, detected));
    expect(err.message).toContain(named);
    expect(await head(repo)).toBe(at);
    expect(await staged(repo)).toBe('');
  });

  it('when a tracked, ignored submodule that status ignores leaves the index', async () => {
    const sub = 'cache/sub';
    const commit = async (r: string) => {
      await put(r, `${sub}/n.txt`);
      await git(path.join(r, sub), ['add', '-A']);
      await git(path.join(r, sub), ['commit', '-q', '-m', 'nested']);
    };
    const { repo, detected } = await parked(async (r) => {
      await git(r, ['init', '-q', sub]);
      await commit(r);
      await put(
        r,
        '.gitmodules',
        `[submodule "sub"]\n path = ${sub}\n url = ./${sub}\n ignore = all\n`,
      );
      await git(r, ['add', '-f', sub, '.gitmodules']);
      await git(r, ['commit', '-q', '-m', 'track ignored submodule']);
      await git(r, ['branch', '-f', 'main', 'HEAD']);
      // Moved before the park, so the list already holds it when the index drops it.
      await commit(r);
    });
    const at = await head(repo);
    await git(repo, ['rm', '-q', '-f', '--cached', sub]);
    const err = await rejection(submit(repo, detected));
    expect(err.message).toContain(sub);
    expect(await head(repo)).toBe(at);
  });

  it('when a tracked, ignored link leaves the index with its target unchanged', async () => {
    const { repo, detected } = await parked(async (r) => {
      await relink(r, 'cache/l', '/outside/one');
      await git(r, ['add', '-f', 'cache/l']);
      await git(r, ['commit', '-q', '-m', 'track ignored link']);
      await relink(r, 'cache/l', '/outside/two');
    });
    const at = await head(repo);
    await git(repo, ['rm', '-q', '--cached', 'cache/l']);
    const err = await rejection(submit(repo, detected));
    expect(err.message).toContain('cache/l');
    expect(await head(repo)).toBe(at);
  });
});

describe('C2 what must keep committing', () => {
  it('commits an unchanged tree with exactly the known output keys, with no .haive/ exclude entry', async () => {
    const { repo, detected } = await parked();
    const out = await submit(repo, detected);
    expect(Object.keys(out).sort()).toEqual([
      'commitSha',
      'committed',
      'credentialScan',
      'message',
    ]);
    expect(out.committed).toBe(true);
  });

  it.each([
    ['staging everything', ['add', '-A']],
    ['committing b.txt in the terminal', ['commit', '-q', '-m', 'terminal', '--', 'b.txt']],
  ])('does not reopen after %s', async (_name, args) => {
    const { repo, detected } = await parked();
    if (args[0] === 'commit') await git(repo, ['add', 'b.txt']);
    await git(repo, args);
    const out = await submit(repo, detected);
    expect(out.message).toBe('feat: x');
  });
});

describe('C2b a staged removal after the form parked', () => {
  /** Tracked under an ignored directory, then modified: the parked state of the issue. */
  const trackedIgnoredDirty = async (r: string) => {
    await put(r, 'cache/k.txt');
    await git(r, ['add', '-f', 'cache/k.txt']);
    await git(r, ['commit', '-q', '-m', 'track ignored']);
    await put(r, 'cache/k.txt');
  };

  it('reopens naming the path when the file leaves the index with its bytes unchanged', async () => {
    const { repo, detected } = await parked(trackedIgnoredDirty);
    expect(detected.tree!.files).toHaveProperty(['cache/k.txt']);
    const before = await head(repo);
    await git(repo, ['rm', '-q', '--cached', 'cache/k.txt']);
    const err = await rejection(submit(repo, detected));
    expect(err.notice).toBe(true);
    expect(err.message).toContain('cache/k.txt');
    expect(await head(repo)).toBe(before);
  });

  it('control: the same parked tree with the index untouched still commits', async () => {
    const { repo, detected } = await parked(trackedIgnoredDirty);
    const out = await submit(repo, detected);
    expect(out.committed).toBe(true);
  });

  it('a removal the add undoes (a file no ignore rule covers) commits', async () => {
    const { repo, detected } = await parked();
    await git(repo, ['rm', '-q', '--cached', 'a.txt']);
    const out = await submit(repo, detected);
    expect(out.committed).toBe(true);
  });

  it('a file already deleted on disk commits after the removal is staged', async () => {
    const { repo, detected } = await parked(async (r) => {
      await put(r, 'gone.txt');
      await git(r, ['add', 'gone.txt']);
      await git(r, ['commit', '-q', '-m', 'track gone']);
      await rm(path.join(r, 'gone.txt'));
    });
    expect(detected.tree!.files).toHaveProperty(['gone.txt']);
    await git(repo, ['add', '-A']);
    const out = await submit(repo, detected);
    expect(out.committed).toBe(true);
  });
});

describe('C3 files gate 3 never stages do not count', () => {
  const artifacts = [
    'cache/x.log',
    '.env',
    '.haive/state.json',
    '.a.txt.haive-park-1',
    'sub/.b.txt.haive-tmp-2',
    '.c.haive-alias-3',
  ];
  const withExclude = async (repo: string) =>
    appendFile(path.join(repo, '.git', 'info', 'exclude'), '.haive/\n');

  it.each(['created', 'changed', 'removed'] as const)(
    'commits without reopening when they are %s after detect',
    async (how) => {
      const { repo, detected } = await parked(async (r) => {
        await withExclude(r);
        if (how !== 'created') for (const f of artifacts) await put(r, f);
      });
      for (const f of artifacts) {
        if (how === 'removed') await rm(path.join(repo, f));
        else await put(repo, f);
      }
      const out = await submit(repo, detected);
      expect(out.committed).toBe(true);
      expect((await committedFiles(repo)).sort()).toEqual(['a.txt', 'b.txt']);
    },
  );

  it('contrast: a new .haive-data file is staged, so it reopens', async () => {
    const { repo, detected } = await parked();
    await put(repo, '.haive-data/knowledge_base/k.md');
    const err = await rejection(submit(repo, detected));
    expect(err.message).toContain('.haive-data/knowledge_base/k.md');
  });

  it('readChangedFiles omits the artifacts with the pathspec and lists them without it', async () => {
    const repo = await seedTaskRepo();
    for (const f of artifacts.slice(3)) await put(repo, f);
    await put(repo, 'b.txt');
    const plain = await readChangedFiles(repo, 'main');
    expect(plain).toEqual(expect.arrayContaining(artifacts.slice(3)));
    const scoped = await readChangedFiles(repo, 'main', undefined, {
      pathspec: ['.', ...FS_RECOVERY_EXCLUDES],
    });
    expect([...scoped!].sort()).toEqual(['b.txt', 't.txt']);
  });
});

describe('C4 parks that carry no usable tree commit as before', () => {
  it.each([
    ['a legacy park', (d: Detected) => ({ ...d, tree: undefined })],
    [
      'an unknown-at-form park',
      (d: Detected) => ({ ...d, tree: { base: 'main', fingerprint: null } }),
    ],
  ])('%s', async (_name, shape) => {
    const { repo, detected } = await parked();
    await put(repo, 'b.txt');
    const out = await submit(repo, shape(detected) as Detected);
    expect(out.committed).toBe(true);
  });
});

describe('C5 unknown at submit while known at form time', () => {
  it('reopens with the notice shape and stages nothing', async () => {
    const { repo, detected } = await parked();
    const before = await head(repo);
    const broken = { ...detected, tree: { ...detected.tree, base: 'no-such-branch' } } as Detected;
    const err = await rejection(submit(repo, broken));
    expect(err.notice).toBe(true);
    expect(err.reuseFormValues).toBe(true);
    expect(await head(repo)).toBe(before);
    expect(await staged(repo)).toBe('');
  });
});

describe('C6 unattended submit paths', () => {
  it('commits an edited tree when the runner filled the form, and rejects the same call from a person', async () => {
    const { repo, detected } = await parked();
    await put(repo, 'b.txt');
    await rejection(submit(repo, detected));
    const out = await submit(repo, detected, { autoSubmitted: true });
    expect(out.committed).toBe(true);
  });

  it('skips the commit after an edit without reopening', async () => {
    const { repo, detected } = await parked();
    await put(repo, 'b.txt');
    const out = await submit(repo, detected, {}, { commit: false });
    expect(out.message).toBe('commit skipped');
  });

  // A task pre-answer is the one unattended source gate 3 can receive: none of these opt-ins exist.
  it('declares no auto-submit metadata', () => {
    const meta = gate3CommitStep.metadata as unknown as Record<string, unknown>;
    for (const key of ['autoSubmitDefaults', 'reuseLastCompletedFormValues', 'alwaysWaitForUser'])
      expect(meta[key]).toBeUndefined();
  });
});

describe('C7 a Stop interrupts the re-check', () => {
  it('polls for cancellation per changed file, before anything is staged', async () => {
    const { repo, detected } = await parked();
    const check = vi.fn(() => {
      throw new Error('stopped');
    });
    await expect(treeModule.assertGate3TreeUnchanged(repo, detected.tree!, check)).rejects.toThrow(
      'stopped',
    );
    expect(check).toHaveBeenCalledTimes(1);
    expect(await staged(repo)).toBe('');
  });

  it('detect hands the tree read its own cancellation check', async () => {
    const repo = await seedTaskRepo();
    await put(repo, 'b.txt');
    const read = vi.spyOn(treeModule, 'readGate3Tree');
    const poll = vi.fn();
    const ctx = detectCtx(repo);
    ctx.throwIfCancelled = poll;
    await gate3CommitStep.detect!(ctx);
    const handed = read.mock.calls[0]![2];
    expect(handed).toEqual(expect.any(Function));
    poll.mockClear();
    handed!();
    expect(poll).toHaveBeenCalledTimes(1);
    read.mockRestore();
  });

  it('apply hands the re-check its own cancellation check', async () => {
    const { repo, detected } = await parked();
    const recheck = vi.spyOn(treeModule, 'assertGate3TreeUnchanged');
    const poll = vi.fn();
    const ctx = mkCtx(repo);
    ctx.throwIfCancelled = poll;
    await gate3CommitStep.apply(ctx, {
      detected,
      formValues: { commit: true, commitMessage: 'feat: x' },
      iteration: 0,
      previousIterations: [],
    } as never);
    const handed = recheck.mock.calls[0]![2];
    expect(handed).toEqual(expect.any(Function));
    poll.mockClear();
    handed!();
    expect(poll).toHaveBeenCalledTimes(1);
    recheck.mockRestore();
  });
});

describe('C8 limits are injectable', () => {
  const read = async (n: number, limits: Parameters<typeof treeModule.readGate3Tree>[3]) => {
    const repo = await seedTaskRepo();
    for (let i = 0; i < n; i++) await put(repo, `g${i}.txt`);
    return { repo, tree: await treeModule.readGate3Tree(repo, 'main', undefined, limits) };
  };
  const limits = {
    ...treeModule.GATE3_TREE_LIMITS,
    filesMaxPaths: 4,
    filesMaxKeyBytes: 1024,
    noticeMaxPaths: 2,
  };

  it('lists the paths at the limit and not one over', async () => {
    // t.txt is the branch's own change, so the limit counts it too.
    expect(Object.keys((await read(3, limits)).tree.files ?? {})).toHaveLength(4);
    expect((await read(4, limits)).tree.files).toBeUndefined();
  });

  it('applies the key byte limit', async () => {
    const tight = { ...limits, filesMaxKeyBytes: 'g0.txt'.length + 't.txt'.length };
    expect((await read(1, tight)).tree.files).toBeDefined();
    expect(
      (await read(1, { ...tight, filesMaxKeyBytes: tight.filesMaxKeyBytes - 1 })).tree.files,
    ).toBeUndefined();
  });

  it('says too large to name past the limit and caps the notice with "and N more"', async () => {
    const big = await read(4, limits);
    expect(big.tree.files).toBeUndefined();
    await put(big.repo, 'g0.txt');
    const tooLarge = await rejection(
      treeModule.assertGate3TreeUnchanged(big.repo, big.tree, undefined, limits),
    );
    expect(tooLarge.message).toContain('too large to name');

    const small = await read(3, limits);
    for (let i = 0; i < 3; i++) await put(small.repo, `g${i}.txt`);
    const capped = await rejection(
      treeModule.assertGate3TreeUnchanged(small.repo, small.tree, undefined, limits),
    );
    expect(capped.message.match(/g\d\.txt/g)).toHaveLength(2);
    expect(capped.message).toContain('- and 1 more');
  });

  it('pins the production constants', async () => {
    const { tree } = await read(0, undefined);
    expect(tree.files).toBeDefined();
    expect(treeModule.GATE3_TREE_LIMITS).toEqual({
      filesMaxPaths: 100,
      filesMaxKeyBytes: 16 * 1024,
      noticeMaxPaths: 8,
      maxHashBytes: 512 * 1024 * 1024,
    });
  });
});

describe('C8 the re-check reads whole files within its budget', () => {
  const big = () => Buffer.alloc(FINGERPRINT_READ_BYTES + 4096, 97);
  const parkedBig = async (limits?: treeModule.Gate3TreeLimits) => {
    const repo = await seedTaskRepo();
    await writeFile(path.join(repo, 'big.bin'), big());
    return { repo, tree: await treeModule.readGate3Tree(repo, 'main', undefined, limits) };
  };

  it('reopens on a same-size edit at the end of a large file', async () => {
    const { repo, tree } = await parkedBig();
    const tail = big();
    tail[tail.length - 1] = 98;
    await writeFile(path.join(repo, 'big.bin'), tail);
    await expect(treeModule.assertGate3TreeUnchanged(repo, tree)).rejects.toBeInstanceOf(
      ReopenStepFormError,
    );
  });

  it('past the budget keeps a fingerprint and still catches an edit at the start', async () => {
    const limits = { ...treeModule.GATE3_TREE_LIMITS, maxHashBytes: 4 };
    const { repo, tree } = await parkedBig(limits);
    expect(tree.fingerprint).not.toBeNull();
    const headEdit = big();
    headEdit[0] = 98;
    await writeFile(path.join(repo, 'big.bin'), headEdit);
    await expect(
      treeModule.assertGate3TreeUnchanged(repo, tree, undefined, limits),
    ).rejects.toBeInstanceOf(ReopenStepFormError);
  });
});
