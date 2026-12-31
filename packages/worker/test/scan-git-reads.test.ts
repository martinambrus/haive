import { execFileSync } from 'node:child_process';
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
  resolveCommittedSnapshots,
  readTaskSnapshotFile,
} from '../src/repo/committed-snapshot.js';
import { readScanTreeDiff, readScanLineDiff } from '../src/repo/scan-git-reads.js';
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
  git(opts().repositoryRoot, 'config', 'filter.hostile.smudge', 'false');
  await writeFile(path.join(opts().repositoryRoot, '.gitattributes'), '* filter=hostile\n');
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
it('ignores binary attributes, retains >20 new/removed ranges and names per-file/total limits', async () => {
  const input = { base, target, paths: ['text', 'gone', 'added'] };
  const lines = await use((w) => readScanLineDiff(w, input));
  expect(lines[0]).toMatchObject({ path: 'text', status: 'ready' });
  if (lines[0]!.status === 'ready') {
    expect(lines[0]!.hunks).toHaveLength(34);
    expect(lines[0]!.removed).toHaveLength(34);
  }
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
  await expect(
    use((w) => readScanLineDiff(w, { base, target, paths: ['nested'] })),
  ).rejects.toThrow('subtree');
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
