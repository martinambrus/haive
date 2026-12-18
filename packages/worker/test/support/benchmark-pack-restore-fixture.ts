import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  buildMutationManifest,
  readTreeBlobs,
  snapshotTree,
  type BlobReader,
} from '../../src/benchmark/mutation.js';
import { putObject } from '../../src/benchmark/manifest-inputs.js';
import { decodeCaptureState } from '../../src/benchmark/payloads.js';
import { fixture } from './benchmark-fixture.js';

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

interface Entry {
  text: string;
  exec?: boolean;
}
// One literal map builds the git commits AND the independent oracle trees.
const INITIAL: Record<string, Entry> = {
  'README.md': { text: 'synthetic readme\n' },
  'src/app.php': { text: '<?php // app\n' },
  'src/lib/util.php': { text: '<?php // util\n' },
  'bin/run.sh': { text: '#!/bin/sh\necho run\n', exec: true },
  'deleted.php': { text: '<?php // present at first\n' },
};
const REVIEW_ADDED: Record<string, Entry> = { 'review-added.php': { text: '<?php // added\n' } };
const REVIEW_DELETED = ['deleted.php'];
const OVERLAY_PATH = '.haive-data/knowledge_base/index.md';
const OVERLAY_TEXT = 'Index of the synthetic knowledge base.\n';

async function put(root: string, rel: string, entry: Entry) {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, entry.text);
  await chmod(target, entry.exec ? 0o755 : 0o644);
}
const refOf = (e: Entry) => ({
  sha256: sha256(e.text),
  bytes: Buffer.byteLength(e.text),
  mode: e.exec ? ('100755' as const) : ('100644' as const),
});
const fileRefs = (files: Record<string, Entry>) =>
  Object.entries(files)
    .map(([p, e]) => ({ path: p, ...refOf(e) }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));

export interface RestoreFixture {
  root: string;
  initial: { bytes: Buffer; commit: string; tree: string };
  review: { bytes: Buffer; commit: string; tree: string };
  dispose(): Promise<void>;
}

/** Real local git history, built once per test file. */
export async function buildRestoreFixture(): Promise<RestoreFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-pack-restore-'));
  const source = path.join(root, 'source');
  await mkdir(source);
  git(source, 'init', '-q');
  for (const [p, e] of Object.entries(INITIAL)) await put(source, p, e);
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Initial');
  git(source, 'tag', 'initial');
  const initialCommit = git(source, 'rev-parse', 'HEAD');
  const initialTree = git(source, 'rev-parse', 'HEAD^{tree}');
  git(source, 'bundle', 'create', path.join(root, 'initial.bundle'), 'refs/tags/initial');
  for (const p of REVIEW_DELETED) await rm(path.join(source, p));
  for (const [p, e] of Object.entries(REVIEW_ADDED)) await put(source, p, e);
  git(source, 'add', '-A');
  git(source, 'commit', '-qm', 'Review');
  git(source, 'tag', 'review');
  const reviewCommit = git(source, 'rev-parse', 'HEAD');
  const reviewTree = git(source, 'rev-parse', 'HEAD^{tree}');
  git(source, 'bundle', 'create', path.join(root, 'review.bundle'), 'refs/tags/review');
  return {
    root,
    initial: {
      bytes: await readFile(path.join(root, 'initial.bundle')),
      commit: initialCommit,
      tree: initialTree,
    },
    review: {
      bytes: await readFile(path.join(root, 'review.bundle')),
      commit: reviewCommit,
      tree: reviewTree,
    },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

export interface Oracle {
  baseHash: string;
  resultHash: string;
  manifest: ReturnType<typeof buildMutationManifest>;
  blobs: Map<string, Buffer>;
  dispose(): Promise<void>;
}

/** The expected base tree (initial files plus the state overlay) and an edited result tree. */
export async function buildOracle({ withOverlay = true } = {}): Promise<Oracle> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bench-pack-oracle-'));
  const write = async (dir: string) => {
    await mkdir(dir);
    for (const [p, e] of Object.entries(INITIAL)) await put(dir, p, e);
    if (withOverlay) await put(dir, OVERLAY_PATH, { text: OVERLAY_TEXT });
  };
  const baseDir = path.join(root, 'base');
  const resultDir = path.join(root, 'result');
  await write(baseDir);
  await write(resultDir);
  await writeFile(path.join(resultDir, 'README.md'), 'edited readme\n');
  await rm(path.join(resultDir, 'deleted.php'));
  await put(resultDir, 'notes/new.txt', { text: 'added\n' });
  await chmod(path.join(resultDir, 'bin/run.sh'), 0o644);
  const base = await snapshotTree(baseDir);
  const result = await snapshotTree(resultDir);
  return {
    baseHash: base.hash,
    resultHash: result.hash,
    manifest: buildMutationManifest(base, result),
    blobs: await readTreeBlobs(resultDir, result.files),
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}
export const blobReader = (o: Oracle): BlobReader => ({
  get: async (sha) => {
    const data = o.blobs.get(sha);
    if (!data) throw new Error('blob absent');
    return data;
  },
});

export interface PackOptions {
  /** Flip a byte of the bundle after the manifest pinned it. */
  flipBundle?: boolean;
  /** Flip a byte of the pack data, then pin the manifest to the flipped bytes. */
  repinFlippedPackfile?: boolean;
  /** Change the state object's bytes after the manifest pinned it. */
  tamperState?: boolean;
  /** Re-sealed state whose initial unit names another git tree. */
  stateGitTree?: string;
  /** Re-sealed state whose initial unit names another commit. */
  stateInitialCommit?: string;
  /** State and manifest both re-sealed to pin a git tree the bundle does not hold. */
  pinnedTree?: string;
  /** State and manifest both re-sealed to pin a commit the bundle does not hold. */
  pinnedCommit?: string;
  dropUnit?: 'implement-a' | 'peer-review-c';
  /** Re-sealed manifest whose inputs.files disagree with the bundle tree. */
  filesDisagree?: boolean;
}

const unitState = (
  role: 'initial' | 'review',
  commit: string,
  gitTree: string,
  files: Record<string, Entry>,
  overlay: { path: string; mode: '100644'; content: string }[],
) => ({
  repository: { role, commit, gitTree, files: fileRefs(files) },
  overlay,
  upstream: {},
  detect: {},
  form: {},
  config: { terseness: 'off', checksInImplementation: false },
  spec: { stage: 'absent', body: null },
  summary: '',
  feedback: '',
});

/** A sealed synthetic pack: the initial bundle, the state object and five random key objects. */
export function buildPack(fx: RestoreFixture, options: PackOptions = {}): Pack {
  const base = fixture();
  const manifest = structuredClone(base.manifest);
  const objects = new Map<string, Buffer>();
  const baseRef = manifest.inputs.tasks[0]!;
  objects.set(baseRef.sha256, base.objects.get(baseRef.sha256)!);

  let bundle = fx.initial.bytes;
  const bundleRef = { sha256: sha256(bundle), bytes: bundle.length };
  if (options.repinFlippedPackfile) {
    bundle = flip(bundle, bundle.length - 1);
    bundleRef.sha256 = sha256(bundle);
    bundleRef.bytes = bundle.length;
  }
  objects.set(bundleRef.sha256, options.flipBundle ? flip(bundle, bundle.length - 1) : bundle);

  const initialCommit = options.pinnedCommit ?? fx.initial.commit;
  const initialTree = options.pinnedTree ?? fx.initial.tree;
  const units: Record<string, unknown> = {
    'implement-a': unitState(
      'initial',
      options.stateInitialCommit ?? initialCommit,
      options.stateGitTree ?? initialTree,
      INITIAL,
      [{ path: OVERLAY_PATH, mode: '100644', content: OVERLAY_TEXT }],
    ),
    'peer-review-c': unitState('review', fx.review.commit, fx.review.tree, reviewFiles(), []),
  };
  if (options.dropUnit) delete units[options.dropUnit];
  const state = {
    version: 's4b-state-v1',
    recipeVersion: 1,
    authored: { tasks: {}, documents: {}, plan: [] },
    logicalIds: {},
    clock: '2026-01-01T00:00:00.000Z',
    seed: 'synthetic-seed',
    units,
  };
  decodeCaptureState(state);
  const stateRef = putObject(objects, state);
  if (options.tamperState)
    objects.set(stateRef.sha256, Buffer.from(canonicalJson({ ...state, seed: 'tampered' })));

  const keyRefs = Object.fromEntries(
    ['facts', 'tests', 'ideals', 'rubric', 'correctionLog'].map((name) => {
      const data = randomBytes(64);
      const ref = { sha256: sha256(data), bytes: data.length };
      objects.set(ref.sha256, data);
      return [name, ref];
    }),
  );

  const fx0 = manifest.inputs.fixtures[0]!;
  const initialFiles = fileRefs(INITIAL);
  if (options.filesDisagree) initialFiles[0] = { ...initialFiles[0]!, sha256: sha256('other') };
  const sealed = sealManifest({
    ...manifest,
    repository: { commit: initialCommit, tree: initialTree, bundleObject: bundleRef },
    inputs: {
      ...manifest.inputs,
      fixtures: [
        {
          ...fx0,
          unitId: 'implement-a',
          stepId: '07-phase-2-implement',
          applyMode: 'isolated-once' as const,
        },
        { ...fx0, unitId: 'peer-review-c', stepId: '09-peer-review' },
      ],
      files: initialFiles,
      state: stateRef,
    },
    key: keyRefs,
  });
  return { manifest: sealed, objects };
}

function reviewFiles(): Record<string, Entry> {
  const files = { ...INITIAL, ...REVIEW_ADDED };
  for (const p of REVIEW_DELETED) delete files[p];
  return files;
}
function flip(bytes: Buffer, at: number): Buffer {
  const copy = Buffer.from(bytes);
  copy[at] = copy[at]! ^ 0xff;
  return copy;
}
export const keySha = (pack: Pack): string[] =>
  Object.values(pack.manifest.key).map((r) => r.sha256);
