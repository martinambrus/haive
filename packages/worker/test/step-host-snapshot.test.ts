import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { logger } from '@haive/shared/logger';
import { TaskCancelledError, type StepContext } from '@haive/shared/step';
import { gitExec, gitRun, GIT_TIMED_OUT } from '../src/repo/git-exec.js';
import {
  issueTaskCommittedSnapshot,
  resolveTaskCommittedSnapshots,
  SNAPSHOT_LIMITS,
} from '../src/repo/committed-snapshot.js';
import { runGitTool } from '../src/repo/git-tool.js';
import { createStepHostServices } from '../src/step-engine/step-host-services.js';
import { snapshotRootChanges } from '../src/step-engine/steps/workflow/_impl-changes.js';

vi.mock('../src/repo/git-exec.js', async (original) => {
  const actual = await original<typeof import('../src/repo/git-exec.js')>();
  return { ...actual, gitRun: vi.fn(actual.gitRun), gitExec: vi.fn(actual.gitExec) };
});

vi.mock('../src/repo/committed-snapshot.js', async (original) => {
  const actual = await original<typeof import('../src/repo/committed-snapshot.js')>();
  return { ...actual, issueTaskCommittedSnapshot: vi.fn(actual.issueTaskCommittedSnapshot) };
});

vi.mock('../src/repo/git-tool.js', async (original) => {
  const actual = await original<typeof import('../src/repo/git-tool.js')>();
  return { ...actual, runGitTool: vi.fn(actual.runGitTool) };
});

let root: string;
let repo: string;
let tree: string;
let previousRoot: string | undefined;
let rootHead: string;
let treeHead: string;
const userId = randomUUID();
const repositoryId = randomUUID();
const content = randomBytes(24).toString('hex');

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

async function initRepo(dir: string) {
  await mkdir(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
}

beforeAll(async () => {
  previousRoot = process.env.REPO_STORAGE_ROOT;
  root = await mkdtemp(join(tmpdir(), 'host-snapshot-'));
  process.env.REPO_STORAGE_ROOT = root;
  repo = join(root, userId, repositoryId);
  await initRepo(repo);
  await mkdir(join(repo, 'b'));
  await writeFile(join(repo, 'z.txt'), content);
  await writeFile(join(repo, 'b', 'inner'), 'nested');
  await writeFile(join(repo, 'A'), 'upper');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  rootHead = git(repo, 'rev-parse', 'HEAD');
  tree = join(repo, '.haive', 'worktrees', 'task');
  git(repo, 'worktree', 'add', '-q', '-b', 'task', tree);
  await writeFile(join(tree, 'only-in-worktree'), 'wt');
  git(tree, 'add', 'only-in-worktree');
  git(tree, 'commit', '-qm', 'in worktree');
  treeHead = git(tree, 'rev-parse', 'HEAD');
});
afterAll(async () => {
  if (previousRoot === undefined) delete process.env.REPO_STORAGE_ROOT;
  else process.env.REPO_STORAGE_ROOT = previousRoot;
  await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  vi.mocked(gitRun).mockClear();
});

interface Setup {
  taskId?: string;
  repository?: string | null;
  storagePath?: string;
  owner?: string;
  round?: number;
  worktreePath?: string | null;
}

function setup(opts: Setup = {}) {
  const taskId = opts.taskId ?? randomUUID();
  const repositoryRef = opts.repository === undefined ? repositoryId : opts.repository;
  const storagePath = opts.storagePath ?? repo;
  const db = {
    query: {
      tasks: {
        findFirst: async () => ({
          userId: opts.owner ?? userId,
          repositoryId: repositoryRef,
          currentRound: 0,
          worktreePath: opts.worktreePath ?? null,
          worktreeBranch: null,
        }),
      },
      taskSteps: {
        findFirst: async (q: { columns?: unknown }) =>
          q.columns ? undefined : { taskId, round: opts.round ?? 0 },
      },
      repositories: {
        findFirst: async () => ({ userId, storagePath, localPath: null }),
      },
    },
  } as unknown as Database;
  const ctx: StepContext = {
    taskId,
    taskStepId: randomUUID(),
    userId,
    round: 0,
    repoPath: storagePath,
    workspacePath: storagePath,
    sandboxWorkdir: '/workspace',
    cliProviderId: null,
    db,
    logger: logger.child({ test: 'host-snapshot' }),
    signal: new AbortController().signal,
    throwIfCancelled() {},
    async emitProgress() {},
  };
  return { ctx, db, taskId, host: createStepHostServices(ctx) };
}

const treeOf = (taskId: string, inventoryId: string) =>
  join(root, userId, '_scratch', taskId, 'committed-snapshots', inventoryId, 'tree');

it('refuses a context of another user or another round', async () => {
  await expect(setup({ owner: randomUUID() }).host.issueHeadSnapshot()).rejects.toThrow(
    'Task ownership does not match',
  );
  await expect(setup({ round: 1 }).host.issueHeadSnapshot()).rejects.toThrow(
    'round does not match',
  );
  expect(gitRun).not.toHaveBeenCalled();
});

it('refuses a task with no repository before any git call', async () => {
  await expect(setup({ repository: null }).host.issueHeadSnapshot()).rejects.toThrow(
    'no repository to snapshot',
  );
  expect(gitRun).not.toHaveBeenCalled();
});

it('refuses an unborn HEAD', async () => {
  const empty = join(root, userId, 'unborn');
  await initRepo(empty);
  await expect(setup({ storagePath: empty }).host.issueHeadSnapshot()).rejects.toThrow(
    'no committed HEAD',
  );
});

it('does not report a git run without an answer as a missing HEAD', async () => {
  vi.mocked(gitRun).mockResolvedValueOnce({ stdout: '', stderr: '', code: GIT_TIMED_OUT });
  const error = await setup()
    .host.issueHeadSnapshot()
    .then(
      () => null,
      (e: Error) => e,
    );
  expect(error?.message).toContain('git gave no answer');
  expect(error?.message).not.toContain('no committed HEAD');
});

it('issues the root HEAD without a worktree and the worktree HEAD with one', async () => {
  const atRoot = await setup().host.issueHeadSnapshot();
  const atTree = await setup({ worktreePath: tree }).host.issueHeadSnapshot();
  expect(atRoot.ref.commitOid).toBe(rootHead);
  expect(atTree.ref.commitOid).toBe(treeHead);
  expect(rootHead).not.toBe(treeHead);
});

it('refuses a worktree whose .git is gone instead of reading the repository around it', async () => {
  const orphan = join(repo, '.haive', 'worktrees', 'orphan');
  await mkdir(orphan, { recursive: true });
  await writeFile(join(orphan, 'stray'), 'x');
  await expect(setup({ worktreePath: orphan }).host.issueHeadSnapshot()).rejects.toThrow(
    'Reading HEAD failed',
  );
});

it('returns every tracked path sorted, with no omissions', async () => {
  const head = await setup().host.issueHeadSnapshot();
  expect(head.tracked).toEqual(['A', 'b/inner', 'z.txt']);
  expect(head.omissions).toEqual([]);
  expect(head.changed).toEqual({ files: [], truncated: false, scanError: null });
});

it('names only dirty snapshot-tracked paths, including deletions, without a fork point', async () => {
  const dirty = join(root, userId, 'dirty');
  await initRepo(dirty);
  for (const name of ['modified', 'staged', 'deleted', 'staged-deleted'])
    await writeFile(join(dirty, name), 'committed');
  git(dirty, 'add', '.');
  git(dirty, 'commit', '-qm', 'initial');
  await writeFile(join(dirty, 'modified'), 'dirty');
  await writeFile(join(dirty, 'staged'), 'staged');
  git(dirty, 'add', 'staged');
  await rm(join(dirty, 'deleted'));
  git(dirty, 'rm', '-q', 'staged-deleted');
  await writeFile(join(dirty, 'untracked'), 'new');
  await writeFile(join(dirty, 'added'), 'new staged');
  git(dirty, 'add', 'added');
  const head = await setup({ storagePath: dirty }).host.issueHeadSnapshot();
  expect(head.changed).toEqual({
    files: ['deleted', 'modified', 'staged', 'staged-deleted'],
    truncated: false,
    scanError: null,
  });
});

it('ignores an untracked embedded checkout whose HEAD cannot be read', async () => {
  const dirty = join(root, userId, 'unreadable-nested');
  await initRepo(dirty);
  await writeFile(join(dirty, 'tracked'), 'before');
  git(dirty, 'add', '.');
  git(dirty, 'commit', '-qm', 'initial');
  await writeFile(join(dirty, 'tracked'), 'after');
  await initRepo(join(dirty, 'embedded'));
  const actual = vi.mocked(gitRun).getMockImplementation()!;
  const nestedRead = vi.fn();
  vi.mocked(gitRun).mockImplementation(async (cwd, args, ...rest) => {
    if (args.includes('--git-dir=.git') && args.includes('HEAD')) {
      nestedRead();
      return { stdout: '', stderr: 'unreadable nested HEAD', code: 128 };
    }
    return actual(cwd, args, ...rest);
  });
  try {
    const head = await setup({ storagePath: dirty }).host.issueHeadSnapshot();
    expect(head.changed).toEqual({ files: ['tracked'], truncated: false, scanError: null });
    expect(nestedRead).not.toHaveBeenCalled();
    const status = vi.mocked(gitExec).mock.calls.at(-1)!;
    expect(status[0]).toContain('--untracked-files=no');
  } finally {
    vi.mocked(gitRun).mockImplementation(actual);
  }
});

it('retains tracked changes beside an unreadable checked-out submodule', async () => {
  const dirty = join(root, userId, 'unreadable-submodule');
  await initRepo(dirty);
  await writeFile(join(dirty, 'tracked'), 'before');
  git(dirty, 'add', '.');
  git(dirty, 'update-index', '--add', '--cacheinfo', `160000,${rootHead},sub`);
  git(dirty, 'commit', '-qm', 'initial');
  await writeFile(join(dirty, 'tracked'), 'after');
  await mkdir(join(dirty, 'sub'));
  await writeFile(join(dirty, 'sub', '.git'), 'gitdir: missing-git-dir\n');
  // Validate the explicit flag against the real hardened runner before using the host.
  await expect(
    gitExec(['status', '--porcelain', '-z', '--untracked-files=no', '--ignore-submodules=all'], {
      cwd: dirty,
    }),
  ).resolves.toMatchObject({ stdout: ' M tracked\0' });
  const head = await setup({ storagePath: dirty }).host.issueHeadSnapshot();
  expect(head.changed).toEqual({ files: ['tracked'], truncated: false, scanError: null });
  expect(head.tracked).not.toContain('sub');
  expect(head.omissions).toContainEqual({ path: 'sub', kind: 'submodule' });
});

it('names a snapshot-tracked file replaced by a staged gitlink', async () => {
  const changed = join(root, userId, 'file-to-gitlink');
  await initRepo(changed);
  await writeFile(join(changed, 'replaced'), 'before');
  git(changed, 'add', '.');
  git(changed, 'commit', '-qm', 'initial');
  await rm(join(changed, 'replaced'));
  await mkdir(join(changed, 'replaced'));
  await writeFile(join(changed, 'replaced', '.git'), 'gitdir: missing-git-dir\n');
  git(changed, 'update-index', '--cacheinfo', `160000,${rootHead},replaced`);
  const status = await gitExec(
    ['status', '--porcelain', '-z', '--untracked-files=no', '--ignore-submodules=all'],
    { cwd: changed },
  );
  expect(status.stdout).toBe('T  replaced\0');
  const head = await setup({ storagePath: changed }).host.issueHeadSnapshot();
  expect(head.tracked).toContain('replaced');
  expect(head.changed).toEqual({ files: ['replaced'], truncated: false, scanError: null });
});

it('caps changed tracked paths after excluding paths the snapshot does not track', () => {
  const scan = {
    files: ['new-a', 't1', 'new-b', 't2', 't3'],
    untracked: [],
    nestedRepositories: {},
    error: null,
  };
  expect(snapshotRootChanges(scan, new Set(['t1', 't2', 't3']), 2)).toEqual({
    files: ['t1', 't2'],
    truncated: true,
    scanError: null,
  });
});

it('caps the snapshot list at 100 paths by default', () => {
  const files = Array.from({ length: 101 }, (_, i) => `t${i}`);
  const changed = snapshotRootChanges(
    { files, untracked: [], nestedRepositories: {}, error: null },
    new Set(files),
  );
  expect(changed.files).toHaveLength(100);
  expect(changed.truncated).toBe(true);
});

it('names the snapshot path removed by a staged rename', async () => {
  const renamed = join(root, userId, 'renamed');
  await initRepo(renamed);
  await writeFile(join(renamed, 'old-name'), 'committed');
  git(renamed, 'add', '.');
  git(renamed, 'commit', '-qm', 'initial');
  git(renamed, 'mv', 'old-name', 'new-name');
  const head = await setup({ storagePath: renamed }).host.issueHeadSnapshot();
  expect(head.changed).toEqual({ files: ['old-name'], truncated: false, scanError: null });
});

it('discloses a failed status instead of reporting a clean tree', async () => {
  vi.mocked(gitExec).mockRejectedValueOnce(
    Object.assign(new Error('status refused at /private/repositories/hidden/.git/index'), {
      code: 128,
    }),
  );
  try {
    const head = await setup().host.issueHeadSnapshot();
    expect(head.changed).toMatchObject({ files: [], truncated: false });
    expect(head.changed.scanError).toContain('status refused at [path]');
    expect(head.changed.scanError).not.toContain('/private/repositories/hidden');
    expect(head.changed.scanError).not.toContain('fork point');
  } finally {
    vi.mocked(gitExec).mockRestore();
  }
});

it('reads status from the same held worktree as HEAD', async () => {
  await writeFile(join(tree, 'only-in-worktree'), 'dirty worktree');
  try {
    vi.mocked(gitExec).mockClear();
    vi.mocked(runGitTool).mockClear();
    const head = await setup({ worktreePath: tree }).host.issueHeadSnapshot();
    expect(head.changed).toEqual({
      files: ['only-in-worktree'],
      truncated: false,
      scanError: null,
    });
    const headCall = vi
      .mocked(gitRun)
      .mock.calls.find(([, args]) => args.includes('HEAD^{commit}'))!;
    const statusCall = vi.mocked(gitExec).mock.calls.find(([args]) => args.includes('status'))!;
    expect(headCall[0]).toMatch(/^\/proc\/self\/fd\/\d+$/);
    expect(statusCall[1]?.cwd).toBe(headCall[0]);
    expect(statusCall[1]?.env).toEqual(headCall[2]);
    expect(statusCall[1]?.env?.GIT_CEILING_DIRECTORIES).toBe(dirname(tree));
  } finally {
    git(tree, 'restore', 'only-in-worktree');
  }
});

it('reads status immediately after HEAD and before snapshot materialization', async () => {
  vi.mocked(gitExec).mockClear();
  vi.mocked(runGitTool).mockClear();
  await setup().host.issueHeadSnapshot();
  const heads = vi.mocked(gitRun).mock.calls.filter(([, args]) => args.includes('HEAD^{commit}'));
  expect(heads).toHaveLength(1);
  expect(vi.mocked(gitExec).mock.calls).toHaveLength(1);
  const headIndex = vi.mocked(gitRun).mock.calls.indexOf(heads[0]!);
  const headOrder = vi.mocked(gitRun).mock.invocationCallOrder[headIndex]!;
  const statusOrder = vi.mocked(gitExec).mock.invocationCallOrder[0]!;
  const materializeOrder = vi.mocked(runGitTool).mock.invocationCallOrder[0]!;
  expect(statusOrder).toBeGreaterThan(headOrder);
  expect(statusOrder).toBeLessThan(materializeOrder);
});

it('stops materialization when cancelled during root status', async () => {
  const controller = new AbortController();
  const { ctx } = setup();
  const host = createStepHostServices({ ...ctx, signal: controller.signal });
  vi.mocked(runGitTool).mockClear();
  vi.mocked(gitExec).mockImplementationOnce(async () => {
    controller.abort();
    throw Object.assign(new Error('status aborted'), { name: 'AbortError' });
  });
  await expect(host.issueHeadSnapshot()).rejects.toBeInstanceOf(TaskCancelledError);
  // hostCall rejects immediately; wait for the underlying issue too, so background copying
  // cannot escape the assertion merely by starting after the caller was cancelled.
  const issue = vi.mocked(issueTaskCommittedSnapshot).mock.results.at(-1)!.value;
  await expect(issue).rejects.toBeInstanceOf(TaskCancelledError);
  expect(runGitTool).not.toHaveBeenCalled();
});

it.each(['EMFILE', 'ENFILE'])('propagates %s from status', async (code) => {
  vi.mocked(gitExec).mockRejectedValueOnce(Object.assign(new Error('resource limit'), { code }));
  try {
    await expect(setup().host.issueHeadSnapshot()).rejects.toMatchObject({ code });
  } finally {
    vi.mocked(gitExec).mockRestore();
  }
});

it('issues a ref that the dispatch resolver accepts', async () => {
  const { host, db, taskId } = setup();
  const { ref } = await host.issueHeadSnapshot();
  const resolved = await resolveTaskCommittedSnapshots(db, taskId, { snapshotRef: ref });
  expect(resolved!.target.tracked.has('z.txt')).toBe(true);
});

it('lists a committed symlink and submodule as omissions and leaves both out', async () => {
  const linked = join(root, userId, 'linked');
  await initRepo(linked);
  await symlink('nowhere', join(linked, 'link'));
  git(linked, 'add', '.');
  // A gitlink names a commit of another repository, so this one need not hold it.
  git(linked, 'update-index', '--add', '--cacheinfo', `160000,${'ab'.repeat(20)},sub`);
  git(linked, 'commit', '-qm', 'link and submodule');
  const head = await setup({ storagePath: linked }).host.issueHeadSnapshot();
  expect(head.omissions).toEqual([
    { path: 'link', kind: 'symlink' },
    { path: 'sub', kind: 'submodule' },
  ]);
  expect(head.tracked).not.toContain('link');
  expect(head.tracked).not.toContain('sub');
});

it('reads a tracked file, and names a large or an untracked one', async () => {
  const { host } = setup();
  const { ref } = await host.issueHeadSnapshot();
  const read = await host.readSnapshotFile({ ref, path: 'z.txt', maxBytes: 1024 });
  expect(read.status).toBe('ready');
  expect(read.status === 'ready' && Buffer.from(read.data).toString('utf8')).toBe(content);
  expect(await host.readSnapshotFile({ ref, path: 'z.txt', maxBytes: 1 })).toEqual({
    status: 'too-large',
    bytes: content.length,
    maxBytes: 1,
  });
  for (const path of ['missing', 'b', '../z.txt', '.git/HEAD'])
    expect(await host.readSnapshotFile({ ref, path, maxBytes: 1024 })).toEqual({
      status: 'not-tracked',
    });
});

it('refuses a ref of another task, user or repository', async () => {
  const { host } = setup();
  const { ref } = await host.issueHeadSnapshot();
  const other = await setup().host.issueHeadSnapshot();
  for (const foreign of [
    other.ref,
    { ...ref, userId: randomUUID() },
    { ...ref, repositoryId: randomUUID() },
  ])
    await expect(
      host.readSnapshotFile({ ref: foreign, path: 'z.txt', maxBytes: 1024 }),
    ).rejects.toThrow('SNAPSHOT_INVALID');
});

it("refuses a ref whose commit or tree is not its inventory's", async () => {
  const { host } = setup();
  const { ref } = await host.issueHeadSnapshot();
  for (const mixed of [
    { ...ref, commitOid: '0'.repeat(ref.commitOid.length) },
    { ...ref, treeOid: '0'.repeat(ref.treeOid.length) },
  ])
    await expect(
      host.readSnapshotFile({ ref: mixed, path: 'z.txt', maxBytes: 1024 }),
    ).rejects.toThrow('SNAPSHOT_INVALID');
});

it('refuses a changed tree byte and a missing inventory', async () => {
  const { host, taskId } = setup();
  const { ref } = await host.issueHeadSnapshot();
  const file = join(treeOf(taskId, ref.inventoryId), 'z.txt');
  await chmod(file, 0o644);
  await writeFile(file, 'x'.repeat(content.length));
  await expect(host.readSnapshotFile({ ref, path: 'z.txt', maxBytes: 1024 })).rejects.toThrow(
    'SNAPSHOT_INVALID',
  );
  await rm(join(treeOf(taskId, ref.inventoryId), '..', 'inventory.json'), { force: true });
  await expect(host.readSnapshotFile({ ref, path: 'z.txt', maxBytes: 1024 })).rejects.toThrow(
    'SNAPSHOT_INVALID',
  );
});

it('refuses a byte limit that is not a positive integer under the host cap', async () => {
  const { host } = setup();
  const { ref } = await host.issueHeadSnapshot();
  const over = SNAPSHOT_LIMITS.maxReadBytes + 1;
  for (const maxBytes of [0, -1, 1.5, Number.NaN, over])
    await expect(
      (async () => host.readSnapshotFile({ ref, path: 'z.txt', maxBytes }))(),
    ).rejects.toThrow(RangeError);
});
