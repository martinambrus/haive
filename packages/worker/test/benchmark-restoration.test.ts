import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  symlink,
  rename,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitTool from '../src/repo/git-tool.js';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import type { Pack } from '@haive/module-benchmarks/contracts';
import {
  restoreSelectedUnit,
  validateBundleHeader,
  parseGitTree,
  materializeOverlay,
  selectAuthoredUnit,
  restoreAuthoredUnit,
} from '../src/benchmark/restore-unit.js';
import { inspectTree } from '../src/benchmark/manifest-inputs.js';
import {
  decodeAuthoring,
  CAPTURE_UNIT_IDS,
  type LoadedAuthoring,
} from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';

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

describe('restoration refusals, cleanup and authored selection (real Git)', () => {
  let scratch: string;
  let parent: string;
  let initial: { bytes: Buffer; commit: string; ref: 'refs/tags/initial' };
  let review: { bytes: Buffer; commit: string; ref: 'refs/tags/review' };
  let initialTree: string;
  let reviewTree: string;
  let ancestor: string;
  let unrelated: string;
  let leaky: typeof initial;
  const storeEntries = async () =>
    (await readdir(tmpdir())).filter((n) => n.startsWith('.haive-benchmark-git-'));
  const base = () => ({
    parentAnchor: parent,
    directory: 'checkout',
    gitTree: initialTree,
    forbiddenCommit: review.commit,
    overlay: [],
  });
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), 'bench-restore-refuse-'));
    const source = path.join(scratch, 'source');
    await mkdir(source);
    git(source, 'init', '-q');
    await writeFile(path.join(source, 'keep.php'), '<?php // baseline\n');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'Parent');
    ancestor = git(source, 'rev-parse', 'HEAD');
    await writeFile(path.join(source, 'deleted.php'), '<?php // initially present\n');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'Initial');
    git(source, 'tag', 'initial');
    initialTree = git(source, 'rev-parse', 'HEAD^{tree}');
    const first = git(source, 'rev-parse', 'HEAD');
    const bundlePath = path.join(scratch, 'initial.bundle');
    git(source, 'bundle', 'create', bundlePath, 'refs/tags/initial');
    initial = { bytes: await readFile(bundlePath), commit: first, ref: 'refs/tags/initial' };
    const objects = git(source, 'rev-list', '--objects', first)
      .split('\n')
      .map((l) => l.split(' ')[0]!);
    await writeFile(path.join(source, 'stray.txt'), 'unreachable stray blob\n');
    objects.push(git(source, 'hash-object', '-w', 'stray.txt'));
    const pack = execFileSync('git', ['pack-objects', '--stdout'], {
      cwd: source,
      input: `${[...new Set(objects)].join('\n')}\n`,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      maxBuffer: 1 << 24,
    });
    leaky = {
      bytes: Buffer.concat([Buffer.from(`# v2 git bundle\n${first} refs/tags/initial\n\n`), pack]),
      commit: first,
      ref: 'refs/tags/initial',
    };
    await rm(path.join(source, 'deleted.php'));
    await rm(path.join(source, 'stray.txt'));
    await writeFile(path.join(source, 'added.php'), '<?php // review addition\n');
    git(source, 'add', '-A');
    git(source, 'commit', '-qm', 'Review');
    git(source, 'tag', 'review');
    reviewTree = git(source, 'rev-parse', 'HEAD^{tree}');
    const second = git(source, 'rev-parse', 'HEAD');
    git(source, 'bundle', 'create', bundlePath + '.review', 'refs/tags/review');
    review = {
      bytes: await readFile(bundlePath + '.review'),
      commit: second,
      ref: 'refs/tags/review',
    };
    const other = path.join(scratch, 'other');
    await mkdir(other);
    git(other, 'init', '-q');
    await writeFile(path.join(other, 'x.php'), '<?php // unrelated\n');
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'Unrelated');
    unrelated = git(other, 'rev-parse', 'HEAD');
  });
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  beforeEach(async () => {
    parent = await mkdtemp(path.join(scratch, 'parent-'));
  });

  it('refuses an initial bundle whose history can resolve the forbidden commit', async () => {
    await expect(
      restoreSelectedUnit(initial, { ...base(), forbiddenCommit: ancestor }),
    ).rejects.toThrow('Initial bundle can resolve the review commit');
    expect(await readdir(parent)).toEqual([]);
  });
  it('refuses a hand-built bundle carrying an object unreachable from its ref', async () => {
    await expect(restoreSelectedUnit(leaky, base())).rejects.toThrow(
      'Unreachable or corrupt bundle objects',
    );
    expect(await readdir(parent)).toEqual([]);
  });
  it('requires the initial commit to be an ancestor of the review commit', async () => {
    const options = { ...base(), gitTree: reviewTree, overlay: [] };
    const { forbiddenCommit: _f, ...review_ } = options;
    await expect(
      restoreSelectedUnit(review, { ...review_, initialCommit: unrelated }),
    ).rejects.toThrow();
    expect(await readdir(parent)).toEqual([]);
    const ok = await restoreSelectedUnit(review, { ...review_, initialCommit: ancestor });
    await ok.close();
  });
  it('refuses forbiddenCommit equal to the selected commit before creating scratch', async () => {
    await expect(
      restoreSelectedUnit(initial, { ...base(), forbiddenCommit: initial.commit }),
    ).rejects.toThrow('Initial/review commit overlap');
    expect(await readdir(parent)).toEqual([]);
  });
  it('leaves no checkout, bundle copy, lock or /tmp metadata store behind after a late failure', async () => {
    // A private TMPDIR: another worker restoring a unit holds its own store in the shared one.
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = await mkdtemp(path.join(scratch, 'tmp-'));
    try {
      const before = new Set(await storeEntries());
      await expect(
        restoreSelectedUnit(initial, { ...base(), gitTree: reviewTree }),
      ).rejects.toThrow('Selected commit/tree mismatch');
      expect(await readdir(parent)).toEqual([]);
      expect((await storeEntries()).filter((n) => !before.has(n))).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
  it('refuses an overlay path outside the authored document allowlist before any write', async () => {
    const target = path.join(parent, 'tree');
    await mkdir(target);
    await expect(
      materializeOverlay(target, [{ path: 'src/Foo.php', mode: '100644', content: 'x' }]),
    ).rejects.toThrow('overlay path');
    expect(await readdir(target)).toEqual([]);
    await expect(
      restoreSelectedUnit(initial, {
        ...base(),
        overlay: [{ path: 'keep.php', mode: '100644', content: 'overwritten' }],
      }),
    ).rejects.toThrow('overlay path');
    expect(await readdir(parent)).toEqual(['tree']);
  });

  describe('restoreAuthoredUnit', () => {
    const files = [
      { path: 'deleted.php', content: '<?php // initially present\n' },
      { path: 'keep.php', content: '<?php // baseline\n' },
    ].map((f) => ({
      path: f.path,
      mode: '100644' as const,
      bytes: Buffer.byteLength(f.content),
      sha256: sha256(f.content),
    }));
    function miniature(manifestFiles: typeof files) {
      const facts = Buffer.from(
        JSON.stringify({
          review: {
            commit: review.commit,
            bundle: {
              encoding: 'base64',
              bytes: review.bytes.length,
              sha256: sha256(review.bytes),
              data: review.bytes.toString('base64'),
            },
          },
        }),
      );
      const ref = { sha256: sha256(initial.bytes), bytes: initial.bytes.length };
      const pack = {
        manifest: {
          packId: 'synthetic-v1',
          generator: { family: null },
          repository: { commit: initial.commit, tree: initialTree, bundleObject: ref },
          inputs: {
            files: manifestFiles,
            fixtures: [{ unitId: 'triage-a' }, { unitId: 'peer-review-c' }],
          },
          key: { facts: { sha256: sha256(facts), bytes: facts.length } },
        },
        objects: new Map([
          [ref.sha256, initial.bytes],
          [sha256(facts), facts],
        ]),
      } as unknown as Pack;
      const authored = {
        packId: 'synthetic-v1',
        family: null,
        repository: {
          initial: { commit: initial.commit, gitTree: initialTree },
          review: { commit: review.commit, gitTree: reviewTree },
        },
        units: { 'triage-a': { role: 'initial', overlay: [] } },
      } as unknown as LoadedAuthoring;
      return { pack, authored };
    }
    it('restores an initial unit whose tree matches the pack manifest', async () => {
      const { pack, authored } = miniature(files);
      const restored = await restoreAuthoredUnit(pack, authored, 'triage-a', {
        parentAnchor: parent,
        directory: 'unit',
      });
      try {
        expect(restored.reviewCommitAbsent).toBe(true);
        expect(restored.commit).toBe(initial.commit);
      } finally {
        await restored.close();
      }
    });
    it('refuses and removes a checkout whose tree differs from the pack manifest', async () => {
      const { pack, authored } = miniature(files.slice(1));
      await expect(
        restoreAuthoredUnit(pack, authored, 'triage-a', {
          parentAnchor: parent,
          directory: 'unit',
        }),
      ).rejects.toThrow('Base manifest differs from selected initial tree');
      expect(await readdir(parent)).toEqual([]);
    });
  });
});
