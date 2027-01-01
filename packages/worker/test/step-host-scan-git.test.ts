import { mkdtemp, writeFile, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi, beforeEach, beforeAll, afterAll, describe } from 'vitest';
import { logger } from '@haive/shared';
import { TaskCancelledError, type StepContext } from '@haive/shared/step';
import { createStepHostServices } from '../src/step-engine/step-host-services.js';
import { ScanGitTimeoutError } from '../src/repo/scan-git-fetch.js';
import { storedFetchSource } from '../src/repo/git-fetch.js';
import * as diffReads from '../src/repo/scan-git-reads.js';
import { issueTaskScanCommittedSnapshot } from '../src/repo/committed-snapshot.js';
import * as reads from '../src/repo/scan-git-ancestry.js';
import { withScanGitWorkspace, ScanGitRefusalError } from '../src/repo/scan-git-workspace.js';

vi.mock('../src/repo/scan-git-workspace.js', async (original) => {
  const actual = await original<typeof import('../src/repo/scan-git-workspace.js')>();
  return { ...actual, withScanGitWorkspace: vi.fn(async (_options, use) => use({ run: vi.fn() })) };
});
vi.mock('../src/repo/scan-git-ancestry.js', () => ({
  listSourceRefs: vi.fn(async () => ({ refs: [], skipped: 0 })),
  resolveSourceTip: vi.fn(async (_w, _source, name) => ({
    kind: 'branch',
    name,
    oid: 'a'.repeat(40),
  })),
  resolveMergeBase: vi.fn(),
  readFirstParent: vi.fn(),
  resolveSourceRef: vi.fn(),
  isAncestor: vi.fn(async (_w, _source, ancestor, descendant) => ({
    ancestor,
    descendant,
    isAncestor: true,
    depth: 1,
  })),
}));
vi.mock('../src/repo/scan-git-reads.js', async (original) => ({
  ...(await original<object>()),
  readScanTreeDiff: vi.fn(async () => []),
  readScanLineDiff: vi.fn(async () => []),
}));
vi.mock('../src/repo/committed-snapshot.js', async (original) => ({
  ...(await original<object>()),
  issueTaskScanCommittedSnapshot: vi.fn(async () => ({ ref: {}, tracked: [], omissions: [] })),
}));
beforeEach(() => vi.clearAllMocks());
function setup() {
  const userId = randomUUID(),
    taskId = randomUUID(),
    repositoryId = randomUUID();
  const task = { userId, repositoryId, currentRound: 0 };
  const repo = {
    userId,
    source: 'clone',
    storagePath: '/stored/repo' as string | null,
    localPath: null as string | null,
    remoteUrl: 'https://example.test/repo',
    credentialsSecretId: randomUUID(),
  };
  const controller = new AbortController();
  const ctx = {
    userId,
    taskId,
    taskStepId: randomUUID(),
    round: 0,
    repoPath: '/forged/path',
    signal: controller.signal,
    throwIfCancelled() {},
    logger,
    db: {
      query: {
        tasks: { findFirst: async () => task },
        taskSteps: { findFirst: async () => ({ taskId, round: 0 }) },
        repositories: { findFirst: async () => repo },
      },
    },
  } as unknown as StepContext;
  return { ctx, task, repo, controller, host: createStepHostServices(ctx) };
}
it('R5b captures both merge-base refs and returns a bounded refusal', async () => {
  const refs = [
    { kind: 'branch', name: 'main' },
    { kind: 'tag', name: 'release' },
  ] as const;
  const first = { ...refs[0], name: 'main' };
  vi.mocked(reads.resolveMergeBase).mockRejectedValueOnce(new ScanGitRefusalError('depth 2'));
  const pending = setup().host.resolveMergeBase([first, refs[1]]);
  first.name = 'changed';
  expect(await pending).toEqual({ ok: false, reason: 'depth 2' });
  expect(vi.mocked(reads.resolveMergeBase).mock.calls[0]![2]).toEqual(refs);
});

it('R5b captures merge-base operands and supporting refs before ownership checks', async () => {
  const ref = { kind: 'branch' as const, name: 'main' };
  const other = { kind: 'branch' as const, name: 'side' };
  const sha = 'a'.repeat(64);
  vi.mocked(reads.resolveMergeBase).mockRejectedValueOnce(new ScanGitRefusalError('depth 1'));
  const pending = setup().host.resolveMergeBase([sha, other], [ref]);
  ref.name = other.name = 'changed';
  await pending;
  expect(vi.mocked(reads.resolveMergeBase).mock.calls[0]!.slice(1)).toEqual([
    expect.objectContaining({ refs: [{ kind: 'branch', name: 'main' }] }),
    [sha, { kind: 'branch', name: 'side' }],
  ]);
});

it('R5b binds first-parent reads to the captured refs and reports timeout depth', async () => {
  const ref = { kind: 'branch' as const, name: 'main' };
  const commit = 'a'.repeat(40);
  vi.mocked(reads.readFirstParent).mockImplementationOnce(async (_w, options) => {
    options.onDepth?.(51);
    throw new ScanGitTimeoutError('Scan fetch timed out');
  });
  const pending = setup().host.readFirstParent(commit, [ref]);
  ref.name = 'changed';
  expect(await pending).toEqual({
    ok: false,
    reason: 'Scan first-parent read timed out at depth 51',
  });
  expect(vi.mocked(reads.readFirstParent).mock.calls[0]!.slice(1)).toEqual([
    expect.objectContaining({ refs: [{ kind: 'branch', name: 'main' }] }),
    commit,
  ]);
});

it('R5b identifies a command timeout during source ref resolution', async () => {
  vi.mocked(reads.resolveSourceRef).mockRejectedValueOnce(
    new ScanGitTimeoutError('Scan fetch timed out'),
  );
  expect(await setup().host.resolveSourceRef({ kind: 'branch', name: 'main' })).toEqual({
    ok: false,
    reason: 'Scan source ref read timed out at depth 0',
  });
});

it('R5b captures the source ref before awaiting ownership and keeps the peeled commit', async () => {
  const ref = { kind: 'tag' as const, name: 'release' };
  const value = { ...ref, oid: 'a'.repeat(40), commit: 'b'.repeat(40) };
  vi.mocked(reads.resolveSourceRef).mockResolvedValueOnce(value);
  const pending = setup().host.resolveSourceRef(ref);
  ref.name = 'changed';
  expect(await pending).toEqual({ ok: true, value });
  expect(vi.mocked(reads.resolveSourceRef).mock.calls[0]![2]).toEqual({
    kind: 'tag',
    name: 'release',
  });
});

it('binds all reads to the captured task and stored source, including credentials', async () => {
  const f = setup();
  f.ctx.taskId = randomUUID();
  f.ctx.repoPath = '/another/forged/path';
  expect(await f.host.listSourceRefs()).toEqual({ ok: true, value: { refs: [], skipped: 0 } });
  expect(await f.host.resolveSourceTip('main')).toMatchObject({
    ok: true,
    value: { name: 'main' },
  });
  expect(
    await f.host.isAncestor('a'.repeat(40), 'b'.repeat(40), [{ kind: 'branch', name: 'main' }]),
  ).toMatchObject({ ok: true });
  for (const [options] of vi.mocked(withScanGitWorkspace).mock.calls) {
    expect(options.repositoryRoot).toBe(f.repo.storagePath);
    expect(options.taskId).not.toBe(f.ctx.taskId);
  }
  expect(vi.mocked(reads.resolveSourceTip).mock.calls[0]![1]).toMatchObject({
    source: 'clone',
    remoteUrl: f.repo.remoteUrl,
    credentialsId: f.repo.credentialsSecretId,
    repositoryRoot: f.repo.storagePath,
    owner: { userId: f.repo.userId, db: f.ctx.db },
  });
});
it('refuses another task or repository owner before touching scratch', async () => {
  const f = setup();
  f.task.userId = randomUUID();
  await expect(f.host.listSourceRefs()).rejects.toThrow('ownership');
  const g = setup();
  g.repo.userId = randomUUID();
  await expect(g.host.resolveSourceTip('main')).rejects.toThrow('ownership');
  expect(withScanGitWorkspace).not.toHaveBeenCalled();
});
it('returns a typed safe refusal and preserves task cancellation', async () => {
  const f = setup();
  vi.mocked(reads.listSourceRefs).mockRejectedValueOnce(new ScanGitRefusalError('entry bound'));
  expect(await f.host.listSourceRefs()).toEqual({ ok: false, reason: 'entry bound' });
  vi.mocked(reads.listSourceRefs).mockRejectedValueOnce(new Error('private transport data'));
  expect(await f.host.listSourceRefs()).toEqual({
    ok: false,
    reason: 'Scan git read could not complete',
  });
  f.controller.abort();
  await expect(f.host.listSourceRefs()).rejects.toBeInstanceOf(TaskCancelledError);
});
it('starts the aggregate clock only after scratch acquisition', async () => {
  vi.useFakeTimers();
  let enter!: () => Promise<unknown>;
  vi.mocked(withScanGitWorkspace).mockImplementationOnce(
    async (_options, use) =>
      new Promise((resolve) => {
        enter = async () => resolve(await use({ run: vi.fn() }));
      }),
  );
  try {
    const pending = setup().host.listSourceRefs();
    await vi.waitFor(() => expect(withScanGitWorkspace).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(300_000);
    expect(vi.getTimerCount()).toBe(0);
    await enter();
    expect(await pending).toMatchObject({ ok: true });
  } finally {
    vi.useRealTimers();
  }
});
it.each([
  ['isAncestor', 'ancestry'],
  ['resolveMergeBase', 'merge-base'],
  ['readFirstParent', 'first-parent'],
] as const)('gives %s 21 command budgets and reports timeout depth', async (method, label) => {
  vi.useFakeTimers();
  try {
    vi.mocked(reads[method]).mockImplementationOnce(async (_w, options) => {
      options.onDepth?.(151);
      return new Promise<never>(() => {});
    });
    const { host } = setup();
    const ref = { kind: 'branch', name: 'main' } as const;
    const sha = 'a'.repeat(40);
    const pending =
      method === 'isAncestor'
        ? host.isAncestor(sha, 'b'.repeat(40), [ref])
        : method === 'resolveMergeBase'
          ? host.resolveMergeBase([ref, ref])
          : host.readFirstParent(sha, [ref]);
    const settled = vi.fn();
    void pending.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[method]).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(629_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({
      ok: false,
      reason: `Scan ${label} read timed out at depth 151`,
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each(['read-only import', 'writable import', 'storage fallback'])(
  'binds %s source for all host reads',
  async (kind) => {
    const f = setup();
    if (kind !== 'storage fallback') {
      f.repo.source = 'local_path';
      f.repo.localPath = '/imported/repo';
      f.repo.storagePath = kind === 'read-only import' ? null : '/stored/repo';
    } else {
      f.repo.storagePath = null;
      f.repo.remoteUrl = '';
    }
    await f.host.listSourceRefs();
    await f.host.resolveSourceTip('main');
    await f.host.isAncestor('a'.repeat(40), 'b'.repeat(40), [{ kind: 'branch', name: 'main' }]);
    expect(storedFetchSource(f.repo)).toEqual(
      kind === 'storage fallback' ? null : { kind: 'folder', address: f.repo.localPath },
    );
    const expected =
      f.repo.storagePath ??
      f.repo.localPath ??
      `${process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos'}/${f.ctx.userId}/${f.task.repositoryId}`;
    for (const [options] of vi.mocked(withScanGitWorkspace).mock.calls)
      expect(options.repositoryRoot).toBe(expected);
    for (const mock of [reads.listSourceRefs, reads.resolveSourceTip, reads.isAncestor]) {
      expect(vi.mocked(mock).mock.calls[0]![1]).toMatchObject({
        source: f.repo.source,
        localPath: f.repo.localPath,
        repositoryRoot: expected,
        remoteUrl: f.repo.remoteUrl,
      });
    }
  },
);

it('includes depth when an individual ancestry command times out', async () => {
  vi.mocked(reads.isAncestor).mockImplementationOnce(async (_w, options) => {
    options.onDepth?.(51);
    throw new ScanGitTimeoutError('Scan fetch timed out');
  });
  expect(
    await setup().host.isAncestor('a'.repeat(40), 'b'.repeat(40), [
      { kind: 'branch', name: 'main' },
    ]),
  ).toEqual({ ok: false, reason: 'Scan ancestry read timed out at depth 51' });
});

it('binds scratch snapshot and diff reads to the captured owner and task', async () => {
  const f = setup();
  const taskId = f.ctx.taskId;
  f.ctx.taskId = randomUUID();
  const input = { base: 'a'.repeat(40), target: 'b'.repeat(40) };
  await f.host.issueScanSnapshot(input.target);
  expect(issueTaskScanCommittedSnapshot).toHaveBeenCalledWith(f.ctx.db, taskId, input.target);
  expect(await f.host.readScanTreeDiff(input)).toEqual({ ok: true, value: [] });
  expect(await f.host.readScanLineDiff({ ...input, paths: ['text'] })).toEqual({
    ok: true,
    value: [],
  });
  expect(diffReads.readScanTreeDiff).toHaveBeenCalled();
  expect(diffReads.readScanLineDiff).toHaveBeenCalled();
  f.task.userId = randomUUID();
  await expect(f.host.issueScanSnapshot(input.target)).rejects.toThrow('ownership');
  await expect(f.host.readScanTreeDiff(input)).rejects.toThrow('ownership');
  f.task.userId = f.repo.userId;
  f.repo.userId = randomUUID();
  await expect(f.host.readScanLineDiff({ ...input, paths: [] })).rejects.toThrow('ownership');
});

it('runs real diff reads through the owner-bound signal wrapper and rejects foreign tasks', async () => {
  const actual = await vi.importActual<typeof import('../src/repo/scan-git-reads.js')>(
    '../src/repo/scan-git-reads.js',
  );
  vi.mocked(diffReads.readScanTreeDiff).mockImplementation(actual.readScanTreeDiff);
  vi.mocked(diffReads.readScanLineDiff).mockImplementation(actual.readScanLineDiff);
  const run = vi.fn(async (args: string[], io?: { signal?: AbortSignal }) => {
    expect(io?.signal).toBeInstanceOf(AbortSignal);
    if (args.includes('hash-object')) return { code: 0, stderr: '', stdout: 'c'.repeat(40) };
    return { code: 0, stderr: '', stdout: args.includes('cat-file') ? 'commit\n' : 'M\0text\0' };
  });
  vi.mocked(withScanGitWorkspace).mockImplementation(async (_o, use) => use({ run }));
  const f = setup();
  const input = { base: 'a'.repeat(40), target: 'b'.repeat(40) };
  expect(await f.host.readScanTreeDiff(input)).toEqual({
    ok: true,
    value: [{ path: 'text', status: 'modified' }],
  });
  expect(await f.host.readScanLineDiff(input as never)).toEqual({
    ok: false,
    reason: 'Scan line diff refused invalid paths',
  });
  f.task.userId = randomUUID();
  run.mockClear();
  await expect(f.host.readScanTreeDiff(input)).rejects.toThrow('ownership');
  expect(run).not.toHaveBeenCalled();
});

it('cancels a real diff read through the host signal wrapper', async () => {
  const actual = await vi.importActual<typeof import('../src/repo/scan-git-reads.js')>(
    '../src/repo/scan-git-reads.js',
  );
  vi.mocked(diffReads.readScanTreeDiff).mockImplementation(actual.readScanTreeDiff);
  const f = setup();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let observed = false;
  vi.mocked(withScanGitWorkspace).mockImplementation(async (_o, use) =>
    use({
      run: async (_args, io) => {
        started();
        return new Promise((resolve) =>
          io!.signal!.addEventListener(
            'abort',
            () => {
              observed = true;
              resolve({ code: -1, noExit: 'ABORT_ERR', stdout: '', stderr: '' });
            },
            { once: true },
          ),
        );
      },
    }),
  );
  const pending = f.host.readScanTreeDiff({ base: 'a'.repeat(40), target: 'b'.repeat(40) });
  const assertion = expect(pending).rejects.toBeInstanceOf(TaskCancelledError);
  await entered;
  f.controller.abort();
  await assertion;
  expect(observed).toBe(true);
});

it('enforces a real diff command deadline through the host wrapper', async () => {
  const actual = await vi.importActual<typeof import('../src/repo/scan-git-reads.js')>(
    '../src/repo/scan-git-reads.js',
  );
  vi.mocked(diffReads.readScanTreeDiff).mockImplementation(actual.readScanTreeDiff);
  const run = vi.fn(async (_args: string[], io?: { timeout?: number }) => {
    expect(io!.timeout).toBeLessThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { code: 124, stdout: '', stderr: '' };
  });
  vi.mocked(withScanGitWorkspace).mockImplementation(async (_o, use) => use({ run }));
  vi.useFakeTimers();
  try {
    const pending = setup().host.readScanTreeDiff({
      base: 'a'.repeat(40),
      target: 'b'.repeat(40),
      timeoutMs: 1,
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toEqual({ ok: false, reason: 'Scan diff exceeded time bound 1 ms' });
  } finally {
    vi.useRealTimers();
  }
});

it('runs a real owner line diff and propagates cancellation to its Git command', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'host-line-diff-'));
  const actualWorkspace = await vi.importActual<typeof import('../src/repo/scan-git-workspace.js')>(
    '../src/repo/scan-git-workspace.js',
  );
  const actualReads = await vi.importActual<typeof import('../src/repo/scan-git-reads.js')>(
    '../src/repo/scan-git-reads.js',
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  vi.stubEnv('REPO_STORAGE_ROOT', root);
  try {
    git('init', '-q');
    git('config', 'maintenance.auto', 'false');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    await writeFile(path.join(root, 'text'), 'before\n');
    git('add', 'text');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    await writeFile(path.join(root, 'text'), 'after\n');
    git('commit', '-qam', 'target');
    const target = git('rev-parse', 'HEAD');
    const f = setup();
    f.repo.storagePath = root;
    vi.mocked(diffReads.readScanLineDiff).mockImplementation(actualReads.readScanLineDiff);
    let cancel = false;
    let commandSignal: AbortSignal | undefined;
    vi.mocked(withScanGitWorkspace).mockImplementation((options, use) =>
      actualWorkspace.withScanGitWorkspace(options, (w) =>
        use({
          run: (args, io) => {
            if (cancel && args.includes('--unified=0')) {
              commandSignal = io?.signal;
              f.controller.abort();
            }
            return w.run(args, io);
          },
        }),
      ),
    );
    const input = { base, target, paths: ['text'] };
    expect(await f.host.readScanLineDiff(input)).toMatchObject({
      ok: true,
      value: [{ status: 'ready', hunks: [{ start: 1, count: 1 }] }],
    });
    cancel = true;
    await expect(f.host.readScanLineDiff(input)).rejects.toBeInstanceOf(TaskCancelledError);
    expect(commandSignal).toBeInstanceOf(AbortSignal);
    expect(commandSignal!.aborted).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['tree', 'line'] as const)(
  'injects the DAG metadata byte bound for %s reads',
  async (kind) => {
    const f = setup();
    const oid = 'a'.repeat(40);
    Object.assign(f.ctx.db.query, {
      taskDagPlans: { findFirst: async () => ({ id: 'plan' }) },
      taskDagIssues: {
        findMany: async () => [{ issueKey: 'ISSUE', mergeStatus: 'clean', mergeCommit: oid }],
      },
    });
    const run = vi.fn(async (_args: readonly string[], io?: { maxBuffer?: number }) =>
      io?.maxBuffer === 1
        ? { code: 1, stdout: '', stderr: '', noExit: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }
        : { code: 0, stdout: `tree ${oid}\nparent ${oid}\nparent ${oid}\n\nmerge`, stderr: '' },
    );
    vi.mocked(withScanGitWorkspace).mockImplementationOnce(async (_o, use) =>
      use({ run } as never),
    );
    const host = createStepHostServices(f.ctx, undefined, { dagMergeMetadataMaxBytes: 1 });
    const spy =
      kind === 'tree'
        ? vi.mocked(diffReads.readScanTreeDiff)
        : vi.mocked(diffReads.readScanLineDiff);
    const previous = spy.getMockImplementation();
    spy.mockImplementationOnce(async () => []);
    try {
      const input = { issueKey: 'ISSUE', paths: ['text'] };
      expect(
        await (kind === 'tree'
          ? host.readDagIssueMergeTreeDiff(input)
          : host.readDagIssueMergeLineDiff(input)),
      ).toEqual({ ok: false, reason: 'DAG merge receipt object is unavailable or exceeds bounds' });
      expect(run.mock.calls[0]?.[1]).toMatchObject({ maxBuffer: 1 });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockReset();
      if (previous) spy.mockImplementation(previous as never);
    }
  },
);

describe('DAG merge read deadline', () => {
  it.each(['tree', 'line'] as const)(
    'charges receipt time to the %s diff deadline',
    async (kind) => {
      vi.useFakeTimers();
      const f = setup();
      const oid = 'a'.repeat(40);
      Object.assign(f.ctx.db.query, {
        taskDagPlans: { findFirst: async () => ({ id: 'plan' }) },
        taskDagIssues: {
          findMany: async () => [{ issueKey: 'ISSUE', mergeStatus: 'clean', mergeCommit: oid }],
        },
      });
      const run = vi.fn(async (_args?: readonly string[], _io?: unknown) => {
        vi.setSystemTime(Date.now() + 6);
        return {
          code: 0,
          stdout: `tree ${oid}\nparent ${oid}\nparent ${oid}\n\nmerge`,
          stderr: '',
        };
      });
      vi.mocked(withScanGitWorkspace).mockImplementationOnce(async (_o, use) =>
        use({ run } as never),
      );
      const delegated = vi.fn(async (w: { run: typeof run }) => {
        await w.run();
        return [];
      });
      // The delegate must not be reached after receipt lookup consumes the deadline.
      const spy =
        kind === 'tree'
          ? vi.mocked(diffReads.readScanTreeDiff)
          : vi.mocked(diffReads.readScanLineDiff);
      const previous = spy.getMockImplementation();
      spy.mockImplementationOnce(delegated as never);
      try {
        const input = { issueKey: 'ISSUE', paths: ['text'], timeoutMs: 5 };
        const result = await (kind === 'tree'
          ? f.host.readDagIssueMergeTreeDiff(input)
          : f.host.readDagIssueMergeLineDiff(input));
        expect(result).toEqual({ ok: false, reason: 'Scan diff exceeded time bound 5 ms' });
        expect(run.mock.calls[0]?.[1]).toMatchObject({ timeout: 5 });
        expect(delegated).not.toHaveBeenCalled();
      } finally {
        spy.mockReset();
        if (previous) spy.mockImplementation(previous as never);
        vi.useRealTimers();
      }
    },
  );
  it.each(['tree', 'line'] as const)('passes remaining time to every %s git read', async (kind) => {
    vi.useFakeTimers();
    const f = setup();
    const oid = 'a'.repeat(40);
    Object.assign(f.ctx.db.query, {
      taskDagPlans: { findFirst: async () => ({ id: 'plan' }) },
      taskDagIssues: {
        findMany: async () => [{ issueKey: 'ISSUE', mergeStatus: 'clean', mergeCommit: oid }],
      },
    });
    const run = vi.fn(async (_args: readonly string[], _io?: unknown) => {
      vi.setSystemTime(Date.now() + (run.mock.calls.length === 1 ? 2 : 1));
      return { code: 0, stdout: `tree ${oid}\nparent ${oid}\nparent ${oid}\n\nmerge`, stderr: '' };
    });
    vi.mocked(withScanGitWorkspace).mockImplementationOnce(async (_o, use) =>
      use({ run } as never),
    );
    const spy =
      kind === 'tree'
        ? vi.mocked(diffReads.readScanTreeDiff)
        : vi.mocked(diffReads.readScanLineDiff);
    const previous = spy.getMockImplementation();
    spy.mockImplementationOnce((async (w: { run: typeof run }, input: { timeoutMs: number }) => {
      expect(input.timeoutMs).toBe(3);
      await w.run(['first'], { timeout: 100 });
      await w.run(['second'], { timeout: 100 });
      return [];
    }) as never);
    try {
      const input = { issueKey: 'ISSUE', paths: ['text'], timeoutMs: 5 };
      expect(
        await (kind === 'tree'
          ? f.host.readDagIssueMergeTreeDiff(input)
          : f.host.readDagIssueMergeLineDiff(input)),
      ).toEqual({ ok: true, value: [] });
      expect(run.mock.calls.map((c) => (c[1] as { timeout: number }).timeout)).toEqual([5, 3, 2]);
    } finally {
      spy.mockReset();
      if (previous) spy.mockImplementation(previous as never);
      vi.useRealTimers();
    }
  });
});

describe('R19b merge receipts', () => {
  let template: string, base: string, mergeCommit: string;
  beforeAll(async () => {
    const root = (template = await mkdtemp(path.join(tmpdir(), 'dag-receipt-template-')));
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    git('init', '-qb', 'main');
    git('config', 'maintenance.auto', 'false');
    git('config', 'gc.auto', '0');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    await writeFile(path.join(root, 'text'), 'base\n');
    git('add', 'text');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'issue');
    await writeFile(path.join(root, 'text'), 'issue\n');
    await writeFile(path.join(root, 'outside-findings'), 'extra coder edit\n');
    git('add', 'outside-findings');
    git('commit', '-qam', 'issue');
    git('checkout', '-q', 'main');
    await writeFile(path.join(root, 'text'), 'integration\n');
    git('commit', '-qam', 'integration');
    base = git('rev-parse', 'HEAD');
    expect(() => git('merge', '--no-ff', '--no-edit', 'issue')).toThrow();
    await writeFile(path.join(root, 'text'), 'fixer resolution\n');
    git('add', 'text');
    git('commit', '-qm', 'resolved');
    mergeCommit = git('rev-parse', 'HEAD');
    expect(git('rev-parse', 'HEAD^1')).toBe(base);
  });
  afterAll(async () => {
    if (template) await rm(template, { recursive: true, force: true });
  });
  it.each([
    'inventory',
    'diff',
    'paths',
    'path-bound',
    'invalid-path',
    'foreign-issue',
    'unlanded',
    'single-parent',
    'missing-object',
    'latest-plan',
  ])('R19b task-bound local resolved merge read: %s', async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), 'dag-receipt-'));
    const actualWorkspace = await vi.importActual<
      typeof import('../src/repo/scan-git-workspace.js')
    >('../src/repo/scan-git-workspace.js');
    const actualReads = await vi.importActual<typeof import('../src/repo/scan-git-reads.js')>(
      '../src/repo/scan-git-reads.js',
    );
    await cp(template, root, { recursive: true });
    vi.stubEnv('REPO_STORAGE_ROOT', root);
    try {
      const f = setup();
      f.repo.storagePath = root;
      const taskId = f.ctx.taskId;
      const planId = randomUUID();
      const receipt = {
        issueKey: 'ISSUE',
        mergeStatus: mode === 'unlanded' ? 'conflict' : 'resolved',
        mergeCommit:
          mode === 'single-parent'
            ? base
            : mode === 'missing-object'
              ? 'f'.repeat(40)
              : mergeCommit,
      };
      const query = f.ctx.db.query as unknown as Record<string, unknown>;
      query.taskDagPlans = {
        findFirst: async (o: { where: never; orderBy: never[] }) => {
          expect(new PgDialect().sqlToQuery(o.where).params).toContain(taskId);
          expect(o.orderBy.map((v) => new PgDialect().sqlToQuery(v).sql)).toEqual([
            '"task_dag_plans"."created_at" desc',
            '"task_dag_plans"."id" desc',
          ]);
          return { id: planId };
        },
      };
      query.taskDagIssues = {
        findMany: async (o: { where: never }) => {
          expect(new PgDialect().sqlToQuery(o.where).params).toEqual(
            expect.arrayContaining([taskId, planId]),
          );
          return [receipt];
        },
      };
      vi.mocked(withScanGitWorkspace).mockImplementation(actualWorkspace.withScanGitWorkspace);
      vi.mocked(diffReads.readScanLineDiff).mockImplementation(actualReads.readScanLineDiff);
      vi.mocked(diffReads.readScanTreeDiff).mockImplementation(actualReads.readScanTreeDiff);
      f.ctx.taskId = randomUUID();
      if (mode === 'inventory' || mode === 'latest-plan') {
        expect(await f.host.readDagIssueMerges()).toEqual([receipt]);
        f.task.userId = randomUUID();
        await expect(f.host.readDagIssueMerges()).rejects.toThrow('ownership');
        return;
      }
      if (mode === 'paths' || mode === 'path-bound') {
        const result = (await f.host.readDagIssueMergeTreeDiff?.({
          issueKey: 'ISSUE',
          ...(mode === 'path-bound' ? { maxEntries: 1 } : {}),
        })) ?? { ok: false, reason: 'DAG changed-path read unavailable' };
        expect(result).toEqual(
          mode === 'paths'
            ? {
                ok: true,
                value: [
                  { path: 'outside-findings', status: 'added' },
                  { path: 'text', status: 'modified' },
                ],
              }
            : { ok: false, reason: 'Scan tree diff exceeded entry bound 1' },
        );
        return;
      }
      if (['unlanded', 'single-parent', 'missing-object'].includes(mode)) {
        const reason =
          mode === 'unlanded'
            ? 'DAG issue has no landed merge receipt'
            : mode === 'single-parent'
              ? 'DAG merge receipt is not a two-parent merge'
              : 'DAG merge receipt object is unavailable or exceeds bounds';
        expect(
          await f.host.readDagIssueMergeLineDiff({ issueKey: 'ISSUE', paths: ['text'] }),
        ).toEqual({ ok: false, reason });
        expect(await f.host.readDagIssueMergeTreeDiff({ issueKey: 'ISSUE' })).toEqual({
          ok: false,
          reason,
        });
        return;
      }
      if (mode === 'invalid-path') {
        expect(
          await f.host.readDagIssueMergeLineDiff({ issueKey: 'ISSUE', paths: ['../text'] }),
        ).toEqual({ ok: false, reason: 'Scan line diff refused invalid path' });
        return;
      }
      if (mode === 'foreign-issue') {
        expect(await f.host.readDagIssueMergeTreeDiff({ issueKey: 'FOREIGN' })).toEqual({
          ok: false,
          reason: 'DAG issue has no landed merge receipt',
        });
        expect(
          await f.host.readDagIssueMergeLineDiff({ issueKey: 'FOREIGN', paths: ['text'] }),
        ).toEqual({ ok: false, reason: 'DAG issue has no landed merge receipt' });
        return;
      }
      const diff = await f.host.readDagIssueMergeLineDiff({ issueKey: 'ISSUE', paths: ['text'] });
      expect(diff).toMatchObject({
        ok: true,
        value: [{ status: 'ready', diff: expect.stringContaining('+fixer resolution') }],
      });
      expect(
        await f.host.readDagIssueMergeLineDiff({ issueKey: 'ISSUE', paths: ['../text'] }),
      ).toMatchObject({ ok: false });
      expect(
        await f.host.readDagIssueMergeLineDiff({ issueKey: 'FOREIGN', paths: ['text'] }),
      ).toMatchObject({ ok: false });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});
