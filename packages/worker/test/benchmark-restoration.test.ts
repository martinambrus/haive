import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as gitTool from '../src/repo/git-tool.js';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  restoreSelectedUnit,
  validateBundleHeader,
  parseGitTree,
  materializeOverlay,
  selectAuthoredUnit,
} from '../src/benchmark/restore-unit.js';
import { inspectTree } from '../src/benchmark/manifest-inputs.js';
import { decodeAuthoring, CAPTURE_UNIT_IDS } from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';

const commit = 'a'.repeat(40);
function bundleHeader(ref = 'refs/tags/initial', pin = commit) {
  return Buffer.from(`# v2 git bundle\n${pin} ${ref}\n\nPACKsynthetic`);
}
describe('selected bundle contract', () => {
  it('selects initial for all six units and review only for peer-review-c (carry 10)', () => {
    const p = authoredPacket();
    const initialBytes = bundleHeader('refs/tags/initial', p.authoring.repository.initial.commit);
    const initialRef = { sha256: sha256(initialBytes), bytes: initialBytes.length };
    p.pack.objects.set(initialRef.sha256, initialBytes);
    p.pack.manifest.repository.bundleObject = initialRef;
    const reviewBytes = bundleHeader('refs/tags/review', p.authoring.repository.review.commit);
    const facts = Buffer.from(
      JSON.stringify({
        review: {
          commit: p.authoring.repository.review.commit,
          bundle: {
            encoding: 'base64',
            bytes: reviewBytes.length,
            sha256: sha256(reviewBytes),
            data: reviewBytes.toString('base64'),
          },
        },
      }),
    );
    p.pack.objects.set(p.pack.manifest.key.facts.sha256, facts);
    const authored = decodeAuthoring(p.authoring, p);
    for (const id of CAPTURE_UNIT_IDS) {
      const selected = selectAuthoredUnit(p.pack, authored, id);
      const role = id === 'peer-review-c' ? 'review' : 'initial';
      expect(selected.bundle.ref).toBe(`refs/tags/${role}`);
      expect(selected.bundle.bytes.equals(role === 'initial' ? initialBytes : reviewBytes)).toBe(
        true,
      );
    }
    authored.repository.review.commit = 'e'.repeat(40);
    expect(() => selectAuthoredUnit(p.pack, authored, 'triage-a')).toThrow('pin/ref');
  });
  it('requires one exact advertised ref/commit and a standalone bundle', () => {
    expect(() =>
      validateBundleHeader({ bytes: bundleHeader(), commit, ref: 'refs/tags/initial' }),
    ).not.toThrow();
    for (const bytes of [
      bundleHeader('refs/tags/review'),
      bundleHeader('refs/tags/initial', 'b'.repeat(40)),
      Buffer.from(
        `# v2 git bundle\n-${'b'.repeat(40)} prerequisite\n${commit} refs/tags/initial\n\nPACK`,
      ),
      Buffer.from(
        `# v2 git bundle\n${commit} refs/tags/initial\n${commit} refs/tags/review\n\nPACK`,
      ),
    ])
      expect(() => validateBundleHeader({ bytes, commit, ref: 'refs/tags/initial' })).toThrow(
        /bundle/i,
      );
    expect(() =>
      validateBundleHeader(
        { bytes: bundleHeader(), commit, ref: 'refs/tags/initial' },
        { bundleBytes: 4 },
      ),
    ).toThrow(/limit/i);
  });
  it('refuses symlinks, gitlinks, unsafe/colliding paths, malformed records and injected bounds before materialization', () => {
    const record = (mode = '100644', kind = 'blob', name = 'src/main.php', bytes = 4) =>
      Buffer.from(`${mode} ${kind} ${commit} ${bytes}\t${name}\0`);
    expect(parseGitTree(record())).toEqual([
      { path: 'src/main.php', mode: '100644', objectId: commit, bytes: 4 },
    ]);
    for (const bad of [
      record('120000'),
      record('160000', 'commit'),
      record('100644', 'blob', '../x'),
      record('100644', 'blob', '.git/config'),
      Buffer.concat([record(), record()]),
      Buffer.from('broken\0'),
    ])
      expect(() => parseGitTree(bad)).toThrow();
    expect(() => parseGitTree(record(), { sourceBytes: 3 })).toThrow(/limit/i);
    expect(() =>
      parseGitTree(Buffer.concat([record(), record('100644', 'blob', 'second.php')]), {
        sourceFiles: 1,
      }),
    ).toThrow(/limit/i);
  });
});

// One real local Git fixture, built once. Input variants above stay in memory.
describe('real offline Git/descriptor restoration', () => {
  let scratch: string;
  let initial: { bytes: Buffer; commit: string; ref: 'refs/tags/initial' };
  let review: { bytes: Buffer; commit: string; ref: 'refs/tags/review' };
  let initialTree: string;
  let reviewTree: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Synthetic',
        '-c',
        'user.email=synthetic@invalid.test',
        ...args,
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        },
        encoding: 'utf8',
      },
    ).trim();
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'bench-restore-'));
    const source = path.join(scratch, 'source');
    await mkdir(source);
    git(source, 'init', '-q');
    await writeFile(path.join(source, 'keep.php'), '<?php // baseline\n');
    await writeFile(path.join(source, 'deleted.php'), '<?php // initially present\n');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'Initial');
    git(source, 'tag', 'initial');
    initialTree = git(source, 'rev-parse', 'HEAD^{tree}');
    const first = git(source, 'rev-parse', 'HEAD');
    git(source, 'bundle', 'create', path.join(scratch, 'initial.bundle'), 'refs/tags/initial');
    await rm(path.join(source, 'deleted.php'));
    await writeFile(path.join(source, 'added.php'), '<?php // review addition\n');
    git(source, 'add', '-A');
    git(source, 'commit', '-qm', 'Review');
    git(source, 'tag', 'review');
    reviewTree = git(source, 'rev-parse', 'HEAD^{tree}');
    const second = git(source, 'rev-parse', 'HEAD');
    git(source, 'bundle', 'create', path.join(scratch, 'review.bundle'), 'refs/tags/review');
    initial = {
      bytes: await readFile(path.join(scratch, 'initial.bundle')),
      commit: first,
      ref: 'refs/tags/initial',
    };
    review = {
      bytes: await readFile(path.join(scratch, 'review.bundle')),
      commit: second,
      ref: 'refs/tags/review',
    };
  });
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  it('restores the selected ref only, proves initial cannot resolve review, and handles review additions/deletions', async () => {
    const tool = vi.spyOn(gitTool, 'runGitTool');
    const fetchBundle = vi.spyOn(gitTool, 'fetchGitBundle');
    const base = await restoreSelectedUnit(initial, {
      parentAnchor: scratch,
      directory: 'initial-copy',
      gitTree: initialTree,
      forbiddenCommit: review.commit,
      overlay: [],
    });
    const peer = await restoreSelectedUnit(review, {
      parentAnchor: scratch,
      directory: 'review-copy',
      gitTree: reviewTree,
      initialCommit: initial.commit,
      overlay: [{ path: '.haive/spec.md', mode: '100644', content: 'Requested scope.' }],
    });
    try {
      expect(base.selected.files.map((f) => f.path)).toEqual(['deleted.php', 'keep.php']);
      expect(peer.selected.files.map((f) => f.path)).toEqual(['added.php', 'keep.php']);
      expect(base.reviewCommitAbsent).toBe(true);
      expect(peer.tree.files.map((f) => f.path)).toEqual([
        '.haive/spec.md',
        'added.php',
        'keep.php',
      ]);
      expect(await inspectTree(base.repositoryAnchor)).toEqual(base.tree);
      expect(await inspectTree(peer.repositoryAnchor)).toEqual(peer.tree);
      expect(git(path.join(scratch, 'initial-copy'), '--git-dir=.git', 'remote')).toBe('');
      expect(
        git(
          path.join(scratch, 'initial-copy'),
          '--git-dir=.git',
          'for-each-ref',
          '--format=%(refname)',
        ),
      ).toBe('refs/tags/initial');
      const again = await restoreSelectedUnit(initial, {
        parentAnchor: scratch,
        directory: 'another-root',
        gitTree: initialTree,
        forbiddenCommit: review.commit,
        overlay: [],
      });
      try {
        expect(again.tree).toEqual(base.tree);
      } finally {
        await again.close();
      }
      expect(fetchBundle.mock.calls.map(([, , ref]) => ref)).toEqual([
        'refs/tags/initial',
        'refs/tags/review',
        'refs/tags/initial',
      ]);
      for (const [, args, options] of tool.mock.calls) {
        if (args.includes('init')) expect(options.extraFds ?? []).toHaveLength(0);
        else {
          expect(args).toContain('protocol.allow=never');
          expect(options.extraFds).toHaveLength(1);
        }
        expect(args.some((arg) => arg.includes(scratch))).toBe(false);
      }
      await rename(path.join(scratch, 'initial-copy'), path.join(scratch, 'held-original'));
      await mkdir(path.join(scratch, 'redirect'));
      await symlink(path.join(scratch, 'redirect'), path.join(scratch, 'initial-copy'));
      expect(await inspectTree(base.repositoryAnchor)).toEqual(base.tree);
      await materializeOverlay(base.repositoryAnchor, [
        { path: '.haive/spec.md', mode: '100644', content: 'Held scope.' },
      ]);
      await expect(
        readFile(path.join(scratch, 'redirect', '.haive', 'spec.md')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await base.close();
      await peer.close();
      tool.mockRestore();
      fetchBundle.mockRestore();
    }
  });
  it('refuses wrong trees and does not replace an existing destination', async () => {
    await expect(
      restoreSelectedUnit(initial, {
        parentAnchor: scratch,
        directory: 'wrong-tree',
        gitTree: reviewTree,
        forbiddenCommit: review.commit,
        overlay: [],
      }),
    ).rejects.toThrow('tree');
    await expect(readFile(path.join(scratch, '.wrong-tree.capture-lock'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await mkdir(path.join(scratch, 'existing'));
    await writeFile(path.join(scratch, 'existing', 'canary'), 'original');
    await expect(
      restoreSelectedUnit(initial, {
        parentAnchor: scratch,
        directory: 'existing',
        gitTree: initialTree,
        forbiddenCommit: review.commit,
        overlay: [],
      }),
    ).rejects.toThrow('exists');
    expect(await readFile(path.join(scratch, 'existing', 'canary'), 'utf8')).toBe('original');
  });
  it('materializes overlays with held-descriptor IO and refuses a symlink component without writing outside', async () => {
    await mkdir(path.join(scratch, 'overlay'));
    await mkdir(path.join(scratch, 'outside'));
    await symlink(path.join(scratch, 'outside'), path.join(scratch, 'overlay', '.haive'));
    await expect(
      materializeOverlay(path.join(scratch, 'overlay'), [
        { path: '.haive/spec.md', mode: '100644', content: 'scope' },
      ]),
    ).rejects.toThrow();
    await expect(readFile(path.join(scratch, 'outside', 'spec.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      materializeOverlay(scratch, [{ path: 'bad.sh', mode: '100644', content: 'x' }], {
        overlayBytes: 0,
      }),
    ).rejects.toThrow(/limit/i);
    expect(sha256('original')).toHaveLength(64);
  });
});
