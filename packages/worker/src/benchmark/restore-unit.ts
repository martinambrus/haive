import type { FileHandle } from 'node:fs/promises';
import { z } from 'zod';
import { pathSchema, type Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  CONTESTANT_BUNDLE_MAX_BYTES,
  selectContestantBundle,
} from '@haive/module-benchmarks/contestant-bundle';
import {
  decodeUtf8Strict,
  ensureDirNoFollow,
  openDirNoFollow,
  openFileNoFollow,
  lstatNoFollow,
  writeFileNoFollow,
  removeNoFollow,
  fileIdentity,
  removeFileIfIdentityNoFollow,
} from '@haive/shared/fs-safe';
import { toolReadable, childFd } from '../repo/tool-spawn.js';
import { runGitTool, fetchGitBundle } from '../repo/git-tool.js';
import { CAPTURE_LIMITS, assertSourceFiles, type CaptureLimits } from './payloads.js';
import { inspectTree, type TreeSnapshot } from './manifest-inputs.js';
import { snapshotFromFiles } from './tree-snapshot.js';
import {
  CAPTURE_UNIT_IDS,
  documentPath,
  type CaptureUnitId,
  type LoadedAuthoring,
} from './authored-inputs.js';
import { createRestorationGitMetadata, copyRestorationGitMetadata } from './git-metadata.js';

type SelectedBundle = ReturnType<typeof selectContestantBundle>;
type RestoreLimits = CaptureLimits & {
  bundleBytes?: number;
  timeoutMs?: number;
  metadataBytes?: number;
  metadataEntries?: number;
  metadataDepth?: number;
};
const gitHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
type Overlay = { path: string; mode: '100644' | '100755'; content: string }[];

/** Controller selection: six units receive the initial transport, only peer-review-c the review.
 * Protected review metadata is decoded here; no grading bytes are passed to Git or preparation. */
export function selectAuthoredUnit(pack: Pack, authored: LoadedAuthoring, unitId: CaptureUnitId) {
  if (
    !CAPTURE_UNIT_IDS.includes(unitId) ||
    authored.packId !== pack.manifest.packId ||
    authored.family !== pack.manifest.generator.family
  )
    throw new Error('Wrong authored unit/pack identity');
  const role = unitId === 'peer-review-c' ? 'review' : 'initial';
  if (authored.units[unitId]?.role !== role) throw new Error('Wrong selected repository role');
  const bundle = selectContestantBundle(pack, unitId);
  const review = role === 'review' ? bundle : selectContestantBundle(pack, 'peer-review-c');
  if (
    bundle.ref !== `refs/tags/${role}` ||
    bundle.commit !== authored.repository[role].commit ||
    review.commit !== authored.repository.review.commit ||
    authored.repository.initial.commit !== pack.manifest.repository.commit ||
    authored.repository.initial.gitTree !== pack.manifest.repository.tree
  )
    throw new Error('Wrong selected repository pin/ref');
  return {
    bundle,
    gitTree: authored.repository[role].gitTree,
    overlay: authored.units[unitId].overlay,
    ...(role === 'initial'
      ? { forbiddenCommit: review.commit }
      : { initialCommit: pack.manifest.repository.commit }),
  };
}

export async function restoreAuthoredUnit(
  pack: Pack,
  authored: LoadedAuthoring,
  unitId: CaptureUnitId,
  scratch: { parentAnchor: string; directory: string; limits?: RestoreLimits },
) {
  const { bundle, ...selected } = selectAuthoredUnit(pack, authored, unitId);
  const restored = await restoreSelectedUnit(bundle, { ...scratch, ...selected });
  if (
    unitId !== 'peer-review-c' &&
    canonicalJson(restored.selected) !==
      canonicalJson(snapshotFromFiles(pack.manifest.inputs.files))
  ) {
    await restored.discard();
    throw new Error('Base manifest differs from selected initial tree');
  }
  return restored;
}

/** Only complete single-ref transports. An initial capture never imports the review bundle. */
export function validateBundleHeader(selected: SelectedBundle, limits: RestoreLimits = {}) {
  gitHash.parse(selected.commit);
  if (!['refs/tags/initial', 'refs/tags/review'].includes(selected.ref))
    throw new Error('Unsupported bundle ref');
  if (selected.bytes.length > (limits.bundleBytes ?? CONTESTANT_BUNDLE_MAX_BYTES))
    throw new Error('Bundle byte limit');
  const end = selected.bytes.indexOf('\n\n');
  if (end < 0 || end > 1024) throw new Error('Invalid standalone bundle header');
  const header = decodeUtf8Strict(selected.bytes.subarray(0, end));
  const format =
    selected.commit.length === 64
      ? ['# v3 git bundle', '@object-format=sha256']
      : ['# v2 git bundle'];
  const expected = [...format, `${selected.commit} ${selected.ref}`].join('\n');
  if (header !== expected || selected.bytes.subarray(end + 2, end + 6).toString('ascii') !== 'PACK')
    throw new Error('Wrong bundle ref/commit or unsupported bundle prerequisites');
}
export function parseGitTree(bytes: Buffer, limits: CaptureLimits = {}) {
  const text = decodeUtf8Strict(bytes);
  if (text === null || (text.length && !text.endsWith('\0')))
    throw new Error('Invalid Git tree encoding');
  const files = text
    ? text
        .slice(0, -1)
        .split('\0')
        .map((line) => {
          const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +([0-9]+)\t(.+)$/.exec(
            line,
          );
          if (!match) throw new Error('Git tree link/special entry or malformed record');
          const size = Number(match[3]);
          if (!Number.isSafeInteger(size)) throw new Error('Git tree byte limit');
          return {
            path: pathSchema.parse(match[4]),
            mode: match[1] as '100644' | '100755',
            objectId: match[2]!,
            bytes: size,
          };
        })
    : [];
  assertSourceFiles(
    files.map((f) => ({ ...f, sha256: '0'.repeat(64) })),
    limits,
  );
  return files;
}
function overlayFiles(overlay: Overlay, limits: CaptureLimits) {
  if (
    overlay.length > (limits.overlayFiles ?? CAPTURE_LIMITS.overlayFiles) ||
    overlay.reduce((n, f) => n + Buffer.byteLength(f.content), 0) >
      (limits.overlayBytes ?? CAPTURE_LIMITS.overlayBytes)
  )
    throw new Error('Overlay file/byte limit');
  const files = overlay.map((f) => {
    pathSchema.parse(f.path);
    if (!documentPath(f.path)) throw new Error('Unsupported overlay path');
    if (!['100644', '100755'].includes(f.mode)) throw new Error('Invalid overlay mode');
    return {
      path: f.path,
      mode: f.mode,
      sha256: sha256(f.content),
      bytes: Buffer.byteLength(f.content),
    };
  });
  assertSourceFiles(files, limits);
  return files;
}
export async function materializeOverlay(
  anchor: string,
  overlay: Overlay,
  limits: CaptureLimits = {},
) {
  overlayFiles(overlay, limits);
  for (const f of overlay)
    await writeFileNoFollow(anchor, f.path, f.content, {
      mode: 'replace-atomic',
      fileMode: f.mode === '100755' ? 0o755 : 0o644,
      createParents: true,
    });
}

/** Controller-only local restoration. `parentAnchor` is invocation-owned scratch, never a pack
 * directory. The returned repository anchor holds its inode until close(). Git receives only
 * held metadata/transport descriptors, never an author-supplied path, remote or shared store.
 * Files are read as blobs and written through fs-safe; no checkout filter/script can run. */
export async function restoreSelectedUnit(
  selected: SelectedBundle,
  options: {
    parentAnchor: string;
    directory: string;
    gitTree: string;
    forbiddenCommit?: string;
    initialCommit?: string;
    overlay: Overlay;
    limits?: RestoreLimits;
  },
) {
  const limits = options.limits ?? {};
  validateBundleHeader(selected, limits);
  gitHash.parse(options.gitTree);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(options.directory))
    throw new Error('Invalid owned scratch directory');
  if (selected.ref === 'refs/tags/initial') {
    gitHash.parse(options.forbiddenCommit);
    if (options.forbiddenCommit === selected.commit)
      throw new Error('Initial/review commit overlap');
  } else gitHash.parse(options.initialCommit);
  const overlays = overlayFiles(options.overlay, limits);
  const lockRel = `.${options.directory}.capture-lock`;
  const lock = (await openFileNoFollow(options.parentAnchor, lockRel, 'create-exclusive', {
    fileMode: 0o600,
  }))!;
  const lockIdentity = await fileIdentity(lock);
  let root: FileHandle | undefined;
  let rootIdentity: Awaited<ReturnType<typeof fileIdentity>> | undefined;
  let metadata: FileHandle | undefined;
  let metadataStore: Awaited<ReturnType<typeof createRestorationGitMetadata>> | undefined;
  let bundle: FileHandle | null = null;
  let readable: Awaited<ReturnType<typeof toolReadable>> | undefined;
  let success = false;
  try {
    if (await lstatNoFollow(options.parentAnchor, options.directory, { strict: true }))
      throw new Error('Capture destination already exists');
    await ensureDirNoFollow(options.parentAnchor, options.directory, { mode: 0o700 });
    root = await openDirNoFollow(options.parentAnchor, options.directory);
    rootIdentity = await fileIdentity(root);
    const repositoryAnchor = `/proc/self/fd/${root.fd}`;
    await ensureDirNoFollow(repositoryAnchor, '.git', {
      mode: 0o700,
    });
    metadataStore = await createRestorationGitMetadata();
    metadata = metadataStore.handle;
    await runGitTool(
      metadata,
      [
        'init',
        '--bare',
        '--template=',
        `--object-format=${selected.commit.length === 64 ? 'sha256' : 'sha1'}`,
      ],
      { maxStdout: 4096, signal: AbortSignal.timeout(limits.timeoutMs ?? 10_000) },
    );
    await writeFileNoFollow(repositoryAnchor, '.git/haive-selected.bundle', selected.bytes, {
      mode: 'create-exclusive',
      fileMode: 0o600,
    });
    bundle = await openFileNoFollow(repositoryAnchor, '.git/haive-selected.bundle', 'read', {
      strict: true,
    });
    readable = await toolReadable(bundle!);
    const git = (args: string[], maxStdout = 4096, input?: FileHandle) =>
      runGitTool(
        metadata!,
        [
          '-c',
          'protocol.allow=never',
          '-c',
          'gc.auto=0',
          '-c',
          'fetch.writeCommitGraph=false',
          ...args,
        ],
        {
          extraFds: [readable!.fh],
          maxStdout,
          ...(input ? { stdin: input } : {}),
          signal: AbortSignal.timeout(limits.timeoutMs ?? 10_000),
        },
      );
    await git(['bundle', 'verify', childFd(4)]);
    await fetchGitBundle(metadata, readable.fh, selected.ref, {
      maxStdout: 4096,
      signal: AbortSignal.timeout(limits.timeoutMs ?? 10_000),
    });
    const resolved = (
      await git(['rev-parse', '--verify', `${selected.ref}^{commit}`])
    ).stdout.trim();
    const treeId = (
      await git(['rev-parse', '--verify', `${selected.commit}^{tree}`])
    ).stdout.trim();
    if (resolved !== selected.commit || treeId !== options.gitTree)
      throw new Error('Selected commit/tree mismatch');
    if (
      (
        await git([
          '-c',
          'core.commitGraph=false',
          '-c',
          'core.multiPackIndex=false',
          'fsck',
          '--strict',
          '--no-reflogs',
          '--unreachable',
          selected.commit,
        ])
      ).stdout.trim()
    )
      throw new Error('Unreachable or corrupt bundle objects');
    let reviewCommitAbsent = false;
    if (selected.ref === 'refs/tags/initial') {
      await writeFileNoFollow(
        repositoryAnchor,
        '.git/haive-probe',
        `${options.forbiddenCommit}\n`,
        { mode: 'create-exclusive', fileMode: 0o644 },
      );
      const probe = (await openFileNoFollow(repositoryAnchor, '.git/haive-probe', 'read', {
        strict: true,
      }))!;
      try {
        const answer = (await git(['cat-file', '--batch-check'], 4096, probe)).stdout;
        if (answer !== `${options.forbiddenCommit} missing\n`)
          throw new Error('Initial bundle can resolve the review commit');
        reviewCommitAbsent = true;
      } finally {
        await probe.close();
        await removeNoFollow(repositoryAnchor, '.git/haive-probe');
      }
    } else await git(['merge-base', '--is-ancestor', options.initialCommit!, selected.commit]);
    const listing = await git(
      ['ls-tree', '-rlz', '--full-tree', selected.commit],
      (limits.sourceFiles ?? CAPTURE_LIMITS.sourceFiles) * 1024 + 1,
    );
    const entries = parseGitTree(listing.stdoutBytes, limits);
    const files: TreeSnapshot['files'] = [];
    for (const entry of entries) {
      const bytes = (await git(['cat-file', 'blob', entry.objectId], entry.bytes)).stdoutBytes;
      if (bytes.length !== entry.bytes) throw new Error('Moving/corrupt Git blob');
      files.push({
        path: entry.path,
        mode: entry.mode,
        bytes: bytes.length,
        sha256: sha256(bytes),
      });
      await writeFileNoFollow(repositoryAnchor, entry.path, bytes, {
        mode: 'create-exclusive',
        fileMode: entry.mode === '100755' ? 0o755 : 0o644,
        createParents: true,
      });
    }
    const selectedTree = snapshotFromFiles(files);
    const merged = new Map(files.map((f) => [f.path, f]));
    for (const f of overlays) merged.set(f.path, f);
    assertSourceFiles([...merged.values()], limits);
    const expected = snapshotFromFiles([...merged.values()]);
    await materializeOverlay(repositoryAnchor, options.overlay, limits);
    // Populate index/HEAD without a checkout. Future production diff readers see an ordinary repo.
    await git(['read-tree', selected.commit]);
    await git(['update-ref', '--no-deref', 'HEAD', selected.commit]);
    await git(['config', 'core.bare', 'false']);
    await removeNoFollow(repositoryAnchor, '.git/haive-selected.bundle');
    await copyRestorationGitMetadata(metadataStore.anchor, repositoryAnchor, {
      bytes: limits.metadataBytes,
      entries: limits.metadataEntries,
      depth: limits.metadataDepth,
    });
    const tree = await inspectTree(repositoryAnchor, {
      bytes: limits.sourceBytes ?? CAPTURE_LIMITS.sourceBytes,
      entries: limits.entries ?? 256,
    });
    if (canonicalJson(tree) !== canonicalJson(expected))
      throw new Error('Restored tree differs from selected bundle plus overlay');
    success = true;
    let closed = false;
    const held = root;
    const identity = rootIdentity;
    return {
      repositoryAnchor,
      commit: selected.commit,
      gitTree: treeId,
      selected: selectedTree,
      tree,
      reviewCommitAbsent,
      close: async () => {
        if (!closed) {
          closed = true;
          await held.close();
        }
      },
      discard: async () => {
        if (!closed) {
          closed = true;
          await held.close();
        }
        await removeNoFollow(options.parentAnchor, options.directory, {
          recursive: true,
          expectedDirectory: identity,
        });
      },
    };
  } finally {
    const cleanup = await Promise.allSettled([
      readable?.close(),
      bundle?.close(),
      metadataStore?.close(),
      ...(!success ? [root?.close()] : []),
      lock.close(),
    ]);
    const failures: unknown[] = cleanup
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => r.reason);
    if (!success && rootIdentity)
      try {
        await removeNoFollow(options.parentAnchor, options.directory, {
          recursive: true,
          expectedDirectory: rootIdentity,
        });
      } catch (error) {
        failures.push(error);
      }
    try {
      await removeFileIfIdentityNoFollow(options.parentAnchor, lockRel, lockIdentity);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) {
      if (success) await root?.close().catch((error: unknown) => failures.push(error));
      throw new AggregateError(failures, 'Capture scratch cleanup failed');
    }
  }
}
