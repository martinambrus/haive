import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TreeNode } from '../schemas/form.js';
import {
  buildScopeTree,
  NO_RECURSE_DIRS,
  REPO_ROOT_NODE_PATH,
  ROOT_FILES_SCOPE,
} from './scope-tree.js';

function find(nodes: TreeNode[], label: string): TreeNode | undefined {
  return nodes.find((n) => n.label === label);
}

/** Unwrap the synthetic 'repo-root' container and drop the root-files leaf,
 *  yielding the directory nodes the pre-master assertions target. */
function subdirs(tree: TreeNode[]): TreeNode[] {
  const master = tree.find((n) => n.kind === 'repo-root');
  return (master?.children ?? tree).filter((n) => n.kind !== 'root-files');
}

function rootFilesLeaf(tree: TreeNode[]): TreeNode | undefined {
  const master = tree.find((n) => n.kind === 'repo-root');
  return (master?.children ?? tree).find((n) => n.kind === 'root-files');
}

describe('buildScopeTree', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scope-tree-'));
    // Custom code with a nested subdir.
    await mkdir(path.join(root, 'src', 'lib'), { recursive: true });
    await writeFile(path.join(root, 'src', 'index.ts'), 'export {};');
    await writeFile(path.join(root, 'src', 'lib', 'util.ts'), 'export {};');
    // Hidden folder — the old walkers dropped these; the new one must show it.
    await mkdir(path.join(root, '.github', 'workflows'), { recursive: true });
    await writeFile(path.join(root, '.github', 'workflows', 'ci.yml'), 'name: ci');
    // Huge dir that must be SHOWN but NOT recursed into.
    await mkdir(path.join(root, 'node_modules', 'foo', 'deep'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'bar.js'), '');
    for (const task of ['current', 'other-active']) {
      await mkdir(path.join(root, '.haive/worktrees', task, 'src'), { recursive: true });
      await writeFile(
        path.join(root, '.haive/worktrees', task, 'src', 'duplicate.ts'),
        'export {};',
      );
    }
    // A single root-level file — surfaces as the root-files leaf, not a dir node.
    await writeFile(path.join(root, 'README.md'), '# readme');
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('wraps everything under one transparent repo-root container', async () => {
    const tree = await buildScopeTree(root);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.kind).toBe('repo-root');
    expect(tree[0]?.path).toBe(REPO_ROOT_NODE_PATH);
    expect(tree[0]?.label).toBe('Repository root');
  });

  it('adds a root-files leaf (path ROOT_FILES_SCOPE) counting root direct files', async () => {
    const tree = await buildScopeTree(root); // no ext filter → counts README.md
    const leaf = rootFilesLeaf(tree);
    expect(leaf).toBeDefined();
    expect(leaf?.path).toBe(ROOT_FILES_SCOPE);
    expect(leaf?.fileCount).toBe(1); // only README.md lives directly at the root
  });

  it('omits the root-files leaf when the root has no matching code files', async () => {
    const tree = await buildScopeTree(root, { extensions: new Set(['.ts']) });
    expect(rootFilesLeaf(tree)).toBeUndefined(); // README.md is .md, not .ts
  });

  it('returns [] for a repo with no sub-dirs and no root files', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'scope-tree-empty-'));
    try {
      expect(await buildScopeTree(empty)).toEqual([]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it('shows hidden (dot) folders as first-class nodes', async () => {
    const tree = await buildScopeTree(root);
    const github = find(subdirs(tree), '.github');
    expect(github).toBeDefined();
    expect(github?.path).toBe('.github');
    // and it recurses into non-NO_RECURSE hidden folders
    expect(find(github?.children ?? [], 'workflows')).toBeDefined();
  });

  it('shows NO_RECURSE dirs but does not descend into them', async () => {
    const tree = await buildScopeTree(root);
    const nm = find(subdirs(tree), 'node_modules');
    expect(nm).toBeDefined();
    expect(NO_RECURSE_DIRS.has('node_modules')).toBe(true);
    // present, but no children materialised (foo/deep must NOT be walked)
    expect(nm?.children).toBeUndefined();
  });

  it('shows the Haive write journal as one folder', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'scope-tree-journal-'));
    try {
      await mkdir(path.join(repo, '.haive-data', '.state-writes', 'stage'), { recursive: true });
      await mkdir(path.join(repo, '.haive-data/.state-writes/untrusted-test/nested'), {
        recursive: true,
      });
      await writeFile(path.join(repo, '.haive-data/.state-writes/untrusted-file'), 'private');
      const tree = await buildScopeTree(repo);
      const data = find(subdirs(tree), '.haive-data');
      expect(data?.fileCount).toBe(0);
      expect(data?.children).toEqual([
        { path: '.haive-data/.state-writes', label: '.state-writes', fileCount: 0 },
      ]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('shows a pnpm store as one folder', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'scope-tree-pnpm-'));
    try {
      await mkdir(path.join(repo, '.pnpm-store', 'v10', 'files', '0a'), { recursive: true });
      const tree = await buildScopeTree(repo);
      expect(subdirs(tree)).toEqual([{ path: '.pnpm-store', label: '.pnpm-store', fileCount: 0 }]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('does not enumerate or count task worktrees beneath the internal .haive directory', async () => {
    const tree = await buildScopeTree(root, { extensions: new Set(['.ts']) });
    const internal = find(subdirs(tree), '.haive');
    expect(internal).toEqual({ path: '.haive', label: '.haive', fileCount: 0 });
    const count = (nodes: TreeNode[]): number =>
      nodes.reduce((sum, node) => sum + (node.fileCount ?? 0) + count(node.children ?? []), 0);
    expect(count(tree)).toBe(2); // Only src/index.ts and src/lib/util.ts.
  });

  it('recurses ordinary dirs and counts files by extension', async () => {
    const tree = await buildScopeTree(root, { extensions: new Set(['.ts']) });
    const src = find(subdirs(tree), 'src');
    expect(src?.fileCount).toBe(1); // index.ts (util.ts lives under src/lib)
    const lib = find(src?.children ?? [], 'lib');
    expect(lib?.fileCount).toBe(1); // util.ts
  });

  it('honours maxDepth', async () => {
    const tree = await buildScopeTree(root, { maxDepth: 1 });
    const src = find(subdirs(tree), 'src');
    // depth 1 = src itself; its children (lib) must not be walked
    expect(src?.children).toBeUndefined();
  });

  it('scans a relative subtree while keeping display paths relative to that subtree', async () => {
    const tree = await buildScopeTree(root, {
      rootRel: 'src/',
      extensions: new Set(['.ts']),
    });
    expect(rootFilesLeaf(tree)?.fileCount).toBe(1);
    expect(subdirs(tree)).toEqual([{ path: 'lib', label: 'lib', fileCount: 1 }]);
  });

  it('refuses linked subtree components without enumerating the target', async () => {
    const anchor = await mkdtemp(path.join(tmpdir(), 'scope-tree-anchor-'));
    try {
      await symlink(root, path.join(anchor, 'linked'));
      expect(await buildScopeTree(anchor, { rootRel: 'linked' })).toEqual([]);
      expect(await buildScopeTree(anchor, { rootRel: 'linked/src' })).toEqual([]);
      await expect(buildScopeTree(anchor, { rootRel: '../' })).rejects.toThrow();
    } finally {
      await rm(anchor, { recursive: true, force: true });
    }
  });
});
