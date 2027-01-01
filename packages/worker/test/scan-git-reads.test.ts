import * as fsSafe from '@haive/shared/fs-safe';
import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { Transform } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, cp, chmod, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, afterAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import { withScanGitWorkspace } from '../src/repo/scan-git-workspace.js';
import { fetchScanRefs } from '../src/repo/scan-git-fetch.js';
import { adminGitOwner } from './support/git-owner.js';
import {
  issueScanCommittedSnapshot,
  issueCommittedSnapshot,
  resolveCommittedSnapshots,
  readTaskSnapshotFile,
} from '../src/repo/committed-snapshot.js';
import {
  readScanTreeDiff,
  readScanLineDiff,
  SCAN_DIFF_LIMITS,
} from '../src/repo/scan-git-reads.js';
vi.mock('@haive/shared/fs-safe', async (original) => {
  const actual = await original<typeof import('@haive/shared/fs-safe')>();
  return { ...actual, ensureDirNoFollow: vi.fn(actual.ensureDirNoFollow) };
});
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('../src/sandbox/sandbox-kill.js', () => ({ listCliSandboxesForTask: async () => [] }));
let template: string, root: string, base: string, target: string;
const scope = { userId: randomUUID(), taskId: randomUUID(), repositoryId: randomUUID() };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
beforeAll(async () => {
  template = await mkdtemp(path.join(tmpdir(), 'scan-reads-template-'));
  git(template, 'init', '-qb', 'main');
  git(template, 'config', 'maintenance.auto', 'false');
  git(template, 'config', 'user.name', 'Fixture');
  git(template, 'config', 'user.email', 'fixture@example.test');
  await writeFile(
    path.join(template, 'text'),
    Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join(''),
  );
  await writeFile(path.join(template, 'gone'), 'gone\n');
  await mkdir(path.join(template, 'nested'));
  await writeFile(path.join(template, 'nested', 'file'), 'nested\n');
  git(template, 'add', '.');
  git(template, 'commit', '-qm', 'base');
  base = git(template, 'rev-parse', 'HEAD');
  await writeFile(
    path.join(template, 'text'),
    Array.from({ length: 100 }, (_, i) => `${i % 3 === 0 ? 'changed' : 'line'} ${i}\n`).join(''),
  );
  await writeFile(path.join(template, '.gitattributes'), '* binary filter=hostile\n');
  await writeFile(path.join(template, 'added'), 'stored\n');
  await chmod(path.join(template, 'added'), 0o755);
  await symlink('added', path.join(template, 'link'));
  await rm(path.join(template, 'gone'));
  git(template, 'add', '.');
  git(template, 'commit', '-qm', 'target');
  target = git(template, 'rev-parse', 'HEAD');
});
afterAll(async () => rm(template, { recursive: true, force: true }));
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'scan-reads-'));
  await cp(template, path.join(root, 'source'), { recursive: true });
  await mkdir(path.join(root, 'checkout'));
  git(path.join(root, 'checkout'), 'init', '-q');
  vi.stubEnv('REPO_STORAGE_ROOT', root);
  await use(async (w) => {
    await fetchScanRefs(w, {
      source: 'local_path',
      localPath: path.join(root, 'source'),
      repositoryRoot: opts().repositoryRoot,
      owner: adminGitOwner,
      refs: [{ kind: 'branch', name: 'main' }],
      until: { commit: base },
    });
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const opts = () => ({ scope, storageRoot: root, repositoryRoot: path.join(root, 'checkout') });
const use = <T>(fn: Parameters<typeof withScanGitWorkspace<T>>[1]) =>
  withScanGitWorkspace({ ...scope, repositoryRoot: opts().repositoryRoot }, fn);
it('issues fetched non-HEAD object bytes and resolves both mining mounts without checkout filters or replacements', async () => {
  git(opts().repositoryRoot, 'fetch', path.join(root, 'source'), 'main');
  git(opts().repositoryRoot, 'config', 'filter.hostile.smudge', 'false');
  git(opts().repositoryRoot, 'config', 'filter.hostile.required', 'true');
  await writeFile(path.join(opts().repositoryRoot, '.gitattributes'), '* filter=hostile\n');
  expect(() => git(opts().repositoryRoot, 'cat-file', '--filters', `${target}:added`)).toThrow();
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  git(scan, 'replace', target, base);
  const expectedTracked = git(path.join(root, 'source'), 'ls-tree', '-r', '--name-only', target)
    .split('\n')
    .filter((p) => p !== 'link')
    .sort();
  const expectedTree = git(path.join(root, 'source'), 'rev-parse', `${target}^{tree}`);
  vi.stubEnv('GIT_OBJECT_DIRECTORY', '/unavailable/ambient/objects');
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.bare');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'false');
  const issued = await issueScanCommittedSnapshot(target, opts());
  expect(issued.tracked).toEqual(expectedTracked);
  expect(issued.ref.treeOid).toBe(expectedTree);
  expect(issued.omissions).toEqual([{ path: 'link', kind: 'symlink' }]);
  const b = await issueScanCommittedSnapshot(base, opts());
  const mounted = await resolveCommittedSnapshots(
    { snapshotRef: issued.ref, baseSnapshotRef: b.ref },
    opts(),
  );
  expect(mounted!.base!.tracked.has('gone')).toBe(true);
  await rm(mounted!.target.workerRoot, { recursive: true });
  expect(
    (await resolveCommittedSnapshots({ snapshotRef: issued.ref }, opts()))!.target.tracked,
  ).toEqual(new Set(issued.tracked));
  expect((await stat(path.join(mounted!.target.workerRoot, 'added'))).mode & 0o777).toBe(0o555);
  const db = {
    query: {
      tasks: { findFirst: async () => scope },
      repositories: {
        findFirst: async () => ({ userId: scope.userId, storagePath: opts().repositoryRoot }),
      },
    },
  };
  expect(
    await readTaskSnapshotFile(db as never, scope.taskId, {
      ref: issued.ref,
      path: 'added',
      maxBytes: 100,
    }),
  ).toMatchObject({ status: 'ready', data: Buffer.from('stored\n') });
  for (const foreign of [
    { ...scope, taskId: randomUUID() },
    { ...scope, userId: randomUUID() },
  ])
    await expect(
      resolveCommittedSnapshots({ snapshotRef: issued.ref }, { ...opts(), scope: foreign }),
    ).rejects.toThrow('SNAPSHOT_INVALID');
});
it('refuses snapshot byte, entry and time bounds using the existing refusal classes', async () => {
  for (const [limits, code] of [
    [{ maxBytes: 1 }, 'byte_limit'],
    [{ maxEntries: 1 }, 'entry_limit'],
    [{ maxDepth: 0 }, 'depth_limit'],
    [{ maxInventoryBytes: 512 }, 'inventory_limit'],
    [{ maxEntries: 0 }, 'object_limit'],
    [{ timeoutMs: 0 }, 'time_limit'],
  ] as const)
    await expect(issueScanCommittedSnapshot(target, { ...opts(), limits })).rejects.toMatchObject({
      refusal: { code },
    });
});
it('lists plain added, modified, deleted paths and refuses complete-list bounds', async () => {
  expect(await use((w) => readScanTreeDiff(w, { base, target }))).toEqual(
    expect.arrayContaining([
      { path: 'added', status: 'added' },
      { path: 'text', status: 'modified' },
      { path: 'gone', status: 'deleted' },
    ]),
  );
  await expect(use((w) => readScanTreeDiff(w, { base, target, maxEntries: 1 }))).rejects.toThrow(
    'entry',
  );
  await expect(use((w) => readScanTreeDiff(w, { base, target, maxBytes: 1 }))).rejects.toThrow(
    'byte',
  );
  await expect(use((w) => readScanTreeDiff(w, { base, target, timeoutMs: 0 }))).rejects.toThrow(
    'bound',
  );
});
const emptyTree = () =>
  execFileSync('git', ['hash-object', '-t', 'tree', '--stdin'], {
    cwd: template,
    input: '',
    encoding: 'utf8',
  }).trim();

it('diffs every path and line of a root commit against the empty tree', async () => {
  const empty = emptyTree();
  const input = { base: empty, target: base };
  const paths = ['gone', 'nested/file', 'text'];
  await use(async (w) => {
    expect(await readScanTreeDiff(w, input)).toEqual(
      paths.map((path) => ({ path, status: 'added' })),
    );
    expect(await readScanLineDiff(w, { ...input, paths })).toMatchObject(
      paths.map((path) => ({
        path,
        status: 'ready',
        hunks: [{ start: 1, count: path === 'text' ? 100 : 1 }],
        removed: [],
      })),
    );
  });
});

it('refuses other tree bases and even the empty tree as a target', async () => {
  const empty = emptyTree();
  const tree = git(template, 'rev-parse', `${base}^{tree}`);
  await use(async (w) => {
    for (const input of [
      { base: tree, target },
      { base, target: empty },
    ]) {
      await expect(readScanTreeDiff(w, input)).rejects.toThrow('commit');
      await expect(readScanLineDiff(w, { ...input, paths: ['text'] })).rejects.toThrow('commit');
    }
  });
});

it('ignores binary attributes, retains >20 new/removed ranges and names per-file/total limits', async () => {
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  git(scan, 'update-ref', 'HEAD', target);

  const input = { base, target, paths: ['text', 'gone', 'added'] };
  const lines = await use((w) =>
    readScanLineDiff({ run: (args, io) => w.run(['-c', 'attr.tree=HEAD', ...args], io) }, input),
  );
  expect(lines[0]).toMatchObject({ path: 'text', status: 'ready' });
  if (lines[0]!.status === 'ready') {
    expect(lines[0]!.hunks).toHaveLength(34);
    expect(lines[0]!.removed).toHaveLength(34);
  }
  expect(lines[1]).toMatchObject({
    removed: [{ start: 1, count: 1 }],
    hunks: [{ start: 0, count: 0 }],
  });
  expect(lines[2]).toMatchObject({
    removed: [{ start: 0, count: 0 }],
    hunks: [{ start: 1, count: 1 }],
  });
  expect(await use((w) => readScanLineDiff(w, { ...input, maxFileBytes: 1 }))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'text', status: 'too-large', bound: 'file_bytes' }),
    ]),
  );
  await expect(use((w) => readScanLineDiff(w, { ...input, maxTotalBytes: 1 }))).rejects.toThrow(
    'total_bytes',
  );
  await expect(use((w) => readScanLineDiff(w, { ...input, maxPaths: 1 }))).rejects.toThrow('path');
});

it('refuses generic object-directory corruption and scratch permissions', async () => {
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  await chmod(scan, 0o755);
  await expect(issueScanCommittedSnapshot(target, opts())).rejects.toMatchObject({
    refusal: undefined,
  });
  await chmod(scan, 0o700);
  await writeFile(
    path.join(opts().repositoryRoot, '.git', 'objects', 'info', 'alternates'),
    '/private/path\n',
  );
  const error = await issueScanCommittedSnapshot(target, opts()).catch((e) => e);
  expect(error.message).toContain('SNAPSHOT_INVALID');
  expect(error.message).not.toContain('/private/path');
});
it('refuses a directory path and unexpected high-priority attributes', async () => {
  expect(await use((w) => readScanLineDiff(w, { base, target, paths: ['nested'] }))).toEqual([
    { path: 'nested', status: 'not-a-file' },
  ]);
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  await mkdir(path.join(scan, 'info'), { recursive: true });
  await writeFile(path.join(scan, 'info', 'attributes'), '* binary\n');
  await expect(use((w) => readScanLineDiff(w, { base, target, paths: ['text'] }))).rejects.toThrow(
    'scratch attributes',
  );
});
it('names time bounds without returning a partial result', async () => {
  const w = { run: vi.fn(async () => ({ code: 124, stdout: '', stderr: '' })) };
  await expect(readScanTreeDiff(w, { base, target })).rejects.toThrow('time bound');
  await expect(readScanLineDiff(w, { base, target, paths: ['text'] })).rejects.toThrow(
    'time bound',
  );
});

it('uses one batch process per scratch issuance independent of object count', async () => {
  const spawn = vi.spyOn(childProcess, 'spawn');
  spawn.mockClear();
  try {
    await issueScanCommittedSnapshot(target, opts());
    const batches = spawn.mock.calls.filter(
      ([cmd, args]) => cmd === 'git' && args?.includes('cat-file'),
    );
    expect(batches).toHaveLength(1);
    expect(batches[0]![1]).toContain('--batch-command');
  } finally {
    spawn.mockRestore();
  }
});
it.each(['complete', 'partial'])(
  'HEAD refs retain their original reader with a %s scan store',
  async (kind) => {
    git(opts().repositoryRoot, 'fetch', path.join(root, 'source'), 'main');
    const ref = await issueCommittedSnapshot(target, opts());
    const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
    if (kind === 'partial') await rm(path.join(scan, 'objects/info/alternates'));
    const spawn = vi.spyOn(childProcess, 'spawn');
    spawn.mockClear();
    try {
      expect(
        (await resolveCommittedSnapshots({ snapshotRef: ref }, opts()))!.target.tracked.has('text'),
      ).toBe(true);
      expect(spawn.mock.calls.filter(([, args]) => args?.includes('cat-file'))).toHaveLength(1);
      expect(spawn.mock.calls.find(([, args]) => args?.includes('cat-file'))![0]).toBe('sh');
    } finally {
      spawn.mockRestore();
    }
  },
);
it('returns per-path statuses for file/directory swaps and absent paths while retaining other results', async () => {
  const source = path.join(root, 'source');
  await rm(path.join(source, 'added'));
  await mkdir(path.join(source, 'added'));
  await writeFile(path.join(source, 'added/child'), 'child\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'swap');
  const swapped = git(source, 'rev-parse', 'HEAD');
  await use((w) =>
    fetchScanRefs(w, {
      source: 'local_path',
      localPath: source,
      repositoryRoot: opts().repositoryRoot,
      owner: adminGitOwner,
      refs: [{ kind: 'branch', name: 'main' }],
      until: { commit: swapped },
    }),
  );
  expect(
    await use((w) =>
      readScanLineDiff(w, {
        base: target,
        target: swapped,
        paths: ['added', 'absent', 'added/child'],
      }),
    ),
  ).toEqual([
    { path: 'added', status: 'not-a-file' },
    { path: 'absent', status: 'absent-in-both' },
    expect.objectContaining({ path: 'added/child', status: 'ready' }),
  ]);
});
it('names invalid diff bounds and refuses missing paths', async () => {
  await expect(use((w) => readScanTreeDiff(w, { base, target, timeoutMs: 0 }))).rejects.toThrow(
    'Scan diff refused invalid bound',
  );
  await expect(use((w) => readScanLineDiff(w, { base, target } as never))).rejects.toThrow(
    'Scan line diff refused invalid paths',
  );
});

it('counts two individually bounded files toward the total byte limit', async () => {
  const paths = ['added', 'gone'];
  const results = await use((w) => readScanLineDiff(w, { base, target, paths }));
  const sizes = results.map((r) => (r.status === 'ready' ? Buffer.byteLength(r.diff) : 0));
  expect(Math.min(...sizes)).toBeGreaterThan(0);
  await expect(
    use((w) =>
      readScanLineDiff(w, {
        base,
        target,
        paths,
        maxFileBytes: Math.max(...sizes) + 1,
        maxTotalBytes: sizes.reduce((a, b) => a + b) - 1,
      }),
    ),
  ).rejects.toThrow('total_bytes');
});
it('trips the tree diff time bound during a command', async () => {
  vi.useFakeTimers();
  try {
    const w = {
      run: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { code: 0, stdout: 'commit', stderr: '' };
      }),
    };
    const assertion = expect(readScanTreeDiff(w, { base, target, timeoutMs: 1 })).rejects.toThrow(
      'Scan diff exceeded time bound 1 ms',
    );
    await vi.runAllTimersAsync();
    await assertion;
  } finally {
    vi.useRealTimers();
  }
});
it('pins the production diff bounds', () => {
  expect(SCAN_DIFF_LIMITS).toEqual({
    maxEntries: 50_000,
    maxBytes: 16 * 1024 * 1024,
    timeoutMs: 300_000,
    maxPaths: 100,
    maxFileBytes: 1024 * 1024,
    maxTotalBytes: 16 * 1024 * 1024,
  });
});
it.each(['symlink', 'gitlink'])('retains all old ranges for file to %s changes', async (kind) => {
  const source = path.join(root, 'source');
  await rm(path.join(source, 'text'));
  if (kind === 'symlink') {
    await symlink('added', path.join(source, 'text'));
    git(source, 'add', 'text');
  } else git(source, 'update-index', '--cacheinfo', `160000,${base},text`);
  git(source, 'commit', '-qm', 'type change');
  const changed = git(source, 'rev-parse', 'HEAD');
  await use((w) =>
    fetchScanRefs(w, {
      source: 'local_path',
      localPath: source,
      repositoryRoot: opts().repositoryRoot,
      owner: adminGitOwner,
      refs: [{ kind: 'branch', name: 'main' }],
      until: { commit: changed },
    }),
  );
  const [result] = await use((w) =>
    readScanLineDiff(w, { base: target, target: changed, paths: ['text'] }),
  );
  expect(result).toMatchObject({
    status: 'ready',
    removed: expect.arrayContaining([{ start: 1, count: 100 }]),
  });
});
it('reports spawn failure and signal death as generic snapshot refusals', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  for (const fail of ['spawn', 'signal']) {
    vi.mocked(childProcess.spawn).mockImplementationOnce(
      (...args: Parameters<typeof childProcess.spawn>) => {
        const proc =
          fail === 'spawn' ? actual.spawn('/nonexistent/scan-git') : actual.spawn(...args);
        if (fail === 'signal') proc.kill('SIGKILL');
        return proc;
      },
    );
    const error = await issueScanCommittedSnapshot(target, opts()).catch((e) => e);
    expect(error.message).toContain('SNAPSHOT_INVALID');
    expect(error.refusal).toBeUndefined();
  }
});
it('identifies binary output through numstat structure', async () => {
  const w = {
    run: vi.fn(async (args: string[]) => ({
      code: 0,
      stderr: '',
      stdout: args.includes('hash-object')
        ? 'a'.repeat(40) + '\n'
        : args.includes('ls-tree')
          ? `100644 blob ${'c'.repeat(40)}\ttext\0`
          : args.includes('-t')
            ? args.at(-1) === 'c'.repeat(40)
              ? 'blob\n'
              : 'commit\n'
            : args.includes('--numstat')
              ? '-\t-\ttext\0'
              : 'localized binary output\n',
    })),
  };
  expect(await readScanLineDiff(w, { base, target, paths: ['text'] })).toMatchObject([
    { status: 'ready', binary: true },
  ]);
});

it('uses invalid_object for a blob exceeding its inventoried size', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(childProcess.spawn).mockImplementationOnce(
    (...args: Parameters<typeof childProcess.spawn>) => {
      const proc = actual.spawn(...args);
      let changed = false;
      const stream = new Transform({
        transform(chunk, _encoding, done) {
          const raw = chunk.toString('latin1');
          if (!changed && /^[0-9a-f]+ blob [0-9]+\n$/.test(raw)) {
            changed = true;
            done(null, Buffer.from(raw.replace(/blob [0-9]+/, 'blob 0'), 'latin1'));
          } else done(null, chunk);
        },
      });
      Object.defineProperty(proc, 'stdout', { value: proc.stdout!.pipe(stream) });
      return proc;
    },
  );
  await expect(issueScanCommittedSnapshot(target, opts())).rejects.toMatchObject({
    refusal: { code: 'invalid_object' },
  });
});
it('reads every object of a snapshot through one batch process', async () => {
  const source = path.join(root, 'source');
  await mkdir(path.join(source, 'many'));
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => writeFile(path.join(source, 'many', String(i)), String(i))),
  );
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'many files');
  const many = git(source, 'rev-parse', 'HEAD');
  await use((w) =>
    fetchScanRefs(w, {
      source: 'local_path',
      localPath: source,
      repositoryRoot: opts().repositoryRoot,
      owner: adminGitOwner,
      refs: [{ kind: 'branch', name: 'main' }],
      until: { commit: many },
    }),
  );
  const spawn = vi.mocked(childProcess.spawn);
  spawn.mockClear();
  const result = await issueScanCommittedSnapshot(many, opts());
  expect(result.tracked.length).toBeGreaterThanOrEqual(8);
  expect(
    spawn.mock.calls.filter(([cmd, args]) => cmd === 'git' && args?.includes('cat-file')),
  ).toHaveLength(1);
});

// N2: tree entries exist even when their referenced object is absent.
it('reports added, bumped and removed gitlinks whose commits are not stored', async () => {
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  const commit = (oid?: string) => {
    const tree = execFileSync('git', ['mktree', '--missing'], {
      cwd: scan,
      input: oid ? `160000 commit ${oid}\tmodule\n` : '',
      encoding: 'utf8',
    }).trim();
    return execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit-tree', tree],
      {
        cwd: scan,
        input: 'fixture\n',
        encoding: 'utf8',
      },
    ).trim();
  };
  const first = commit('1'.repeat(40)),
    second = commit('2'.repeat(40)),
    absent = commit();
  for (const [from, to] of [
    [absent, first],
    [first, second],
    [second, absent],
  ]) {
    const [result] = await use((w) =>
      readScanLineDiff(w, { base: from!, target: to!, paths: ['module'] }),
    );
    expect(result).toMatchObject({ status: 'ready', binary: false });
    if (result?.status === 'ready') expect(result.diff).toContain('Subproject commit');
  }
});
it('refuses missing blob objects on both sides rather than reporting absence', async () => {
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  const commits = ['3', '4'].map((digit) => {
    const tree = execFileSync('git', ['mktree', '--missing'], {
      cwd: scan,
      input: `100644 blob ${digit.repeat(40)}\tmissing\n`,
      encoding: 'utf8',
    }).trim();
    return execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit-tree', tree],
      {
        cwd: scan,
        input: 'fixture\n',
        encoding: 'utf8',
      },
    ).trim();
  });
  await expect(
    use((w) => readScanLineDiff(w, { base: commits[0]!, target: commits[1]!, paths: ['missing'] })),
  ).rejects.toThrow('Scan diff refused missing or invalid objects');
});
it('refuses one missing blob named on both sides, where the patch alone would be empty', async () => {
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  const tree = execFileSync('git', ['mktree', '--missing'], {
    cwd: scan,
    input: `100644 blob ${'5'.repeat(40)}\tmissing\n`,
    encoding: 'utf8',
  }).trim();
  const [base, target] = ['base\n', 'target\n'].map((message) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.test', 'commit-tree', tree],
      { cwd: scan, input: message, encoding: 'utf8' },
    ).trim(),
  );
  await expect(
    use((w) => readScanLineDiff(w, { base: base!, target: target!, paths: ['missing'] })),
  ).rejects.toThrow('Scan diff refused missing or invalid objects');
});
// A path below a gitlink has no tree entry: git lists nothing for it, as for any absent path.
it('reads a file replaced by a gitlink of the same directory name, and paths below a gitlink', async () => {
  const scan = path.join(root, scope.userId, '_scratch', scope.taskId, 'scan.git');
  const git = (args: string[], input = '') =>
    execFileSync('git', args, { cwd: scan, input, encoding: 'utf8' }).trim();
  const blob = git(['hash-object', '-w', '--stdin'], 'one\ntwo\n');
  const lib = git(['mktree'], `100644 blob ${blob}\ta.c\n`);
  const commit = (entries: string, message: string) =>
    git(
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=f@example.test',
        'commit-tree',
        git(['mktree', '--missing'], entries),
      ],
      message,
    );
  const base = commit(`040000 tree ${lib}\tlib\n`, 'base\n');
  const target = commit(`160000 commit ${'6'.repeat(40)}\tlib\n`, 'target\n');
  const again = commit(`160000 commit ${'6'.repeat(40)}\tlib\n`, 'again\n');
  const [file] = await use((w) => readScanLineDiff(w, { base, target, paths: ['lib/a.c'] }));
  expect(file).toMatchObject({ path: 'lib/a.c', status: 'ready', binary: false });
  if (file?.status === 'ready') {
    expect(file.diff).toContain('deleted file mode 100644');
    expect(file.diff).not.toContain('Subproject commit');
    expect(file.removed).toEqual([{ start: 1, count: 2 }]);
  }
  const [below] = await use((w) =>
    readScanLineDiff(w, { base: target, target: again, paths: ['lib/a.c'] }),
  );
  expect(below).toEqual({ path: 'lib/a.c', status: 'absent-in-both' });
});

it('preserves an fs-safe refusal from inside the scan callback as the generic error cause', async () => {
  await symlink('/nonexistent/blocked', path.join(root, 'blocked'));
  const actual =
    await vi.importActual<typeof import('@haive/shared/fs-safe')>('@haive/shared/fs-safe');
  let original: unknown;
  vi.mocked(fsSafe.ensureDirNoFollow).mockImplementation(async (anchor, rel, options) => {
    if (rel.includes('committed-snapshots/')) {
      try {
        await actual.readFileNoFollow(root, 'blocked', { strict: true });
      } catch (error) {
        original = error;
        throw error;
      }
    }
    return actual.ensureDirNoFollow(anchor, rel, options);
  });
  try {
    const error = await issueScanCommittedSnapshot(target, opts()).catch((error: unknown) => error);
    expect(original).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: expect.stringContaining('SNAPSHOT_INVALID'),
      cause: original,
    });
    expect((error as Error).message).not.toContain('blocked');
  } finally {
    vi.mocked(fsSafe.ensureDirNoFollow).mockImplementation(actual.ensureDirNoFollow);
  }
});
