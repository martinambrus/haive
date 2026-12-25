import { createHash } from 'node:crypto';
import {
  CHANGE_READ_GIT_TIMEOUT_MS,
  FINGERPRINT_LIMITS,
  FINGERPRINT_READ_BYTES,
  readChangedFiles,
  readNonFileEntry,
  streamFileNoFollow,
} from '../../../orchestrator/house-rules-dispatch.js';
import { gitRun } from '../../../repo/git-exec.js';
import { stagePathspec } from '../../../repo/git-stage.js';
import type { ForkBase } from '../../../repo/task-worktree.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { ReopenStepFormError } from '../../step-definition.js';
import { attentionPath } from './_gate-attention.js';
import { COMMIT_DIFF_ARTIFACT_NAME } from './_commit-diff.js';

/*
 * The tree gate 3 parked a form for, so a submit can tell an edit made while it was parked.
 * A change is what `git add -A` would stage: git's dirty/untracked list and the branch's work against
 * its fork point (the read the house-rules stamps use), limited by the add's own pathspec so recovery
 * artifacts do not count, plus the bytes and owner execute bit of each such file, a link's target and
 * a nested checkout's HEAD. Gate 3's own diff artifact is left out by
 * name: detect writes it after this read, and a repository without the `.haive/` exclude entry would
 * otherwise reopen on its own file.
 */

/** Keys of `files` are shipped to the web with the parked row, so they stay small. */
const FILES_MAX_PATHS = 100;
const FILES_MAX_KEY_BYTES = 16 * 1024;
const NOTICE_MAX_PATHS = 8;
export const GATE3_TREE_LIMITS = {
  filesMaxPaths: FILES_MAX_PATHS,
  filesMaxKeyBytes: FILES_MAX_KEY_BYTES,
  noticeMaxPaths: NOTICE_MAX_PATHS,
  maxHashBytes: FINGERPRINT_LIMITS.maxBytes,
};
export type Gate3TreeLimits = typeof GATE3_TREE_LIMITS;
/** Gate 3's own artifact: listed by status when untracked, and by the fork-point diff once staged. */
const OWN_ARTIFACT = `.haive/${COMMIT_DIFF_ARTIFACT_NAME}`;

export interface Gate3Tree {
  /** A string when no commit is recorded, and on a form parked before one was carried here. */
  base: string | ForkBase | null;
  /** Null when the change could not be read at form time: nothing to compare then. */
  fingerprint: string | null;
  /** Path to the first 8 hex of its digest; absent when the change is too large to list. */
  files?: Record<string, string>;
}

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/**
 * Paths the index removes from HEAD (`git rm --cached`) that an ignore rule covers. `git add -A` keeps
 * such a removal because it will not re-add the path, so the commit deletes a file the preview showed as
 * modified while its bytes are unchanged. Nothing else the index holds can differ from what the add
 * writes: it restages every tracked path from the working tree. A diff of the index against HEAD, limited
 * by the add's own pathspec, is one read for the whole change and stays stable when a person stages
 * without removing (staging identical bytes must not reopen the form).
 */
async function readStagedRemovals(workspace: string): Promise<Set<string> | null> {
  const res = await gitRun(
    workspace,
    [
      '--no-optional-locks',
      'diff',
      '--cached',
      '--name-only',
      '--diff-filter=D',
      '--no-renames',
      '--no-ext-diff',
      '-z',
      '--',
      ...stagePathspec(),
    ],
    undefined,
    { timeout: CHANGE_READ_GIT_TIMEOUT_MS },
  );
  if (res.code !== 0) return null;
  const removed = res.stdout.split('\0').filter(Boolean);
  if (removed.length === 0) return new Set();
  // The add re-adds a removed path no ignore rule covers, so only an ignored one keeps its removal.
  const ignored = await gitRun(workspace, ['check-ignore', '-z', '--stdin'], undefined, {
    input: Buffer.from(removed.join('\0')),
    timeout: CHANGE_READ_GIT_TIMEOUT_MS,
  });
  if (ignored.code === 1) return new Set();
  if (ignored.code !== 0) return null;
  return new Set(ignored.stdout.split('\0').filter(Boolean));
}

async function readDigests(
  workspace: string,
  base: string | ForkBase | null,
  maxHashBytes: number,
  throwIfCancelled?: () => void,
): Promise<Map<string, string> | null> {
  const changed = await readChangedFiles(workspace, base, CHANGE_READ_GIT_TIMEOUT_MS, {
    pathspec: stagePathspec(),
  });
  if (changed === null) return null;
  const removed = await readStagedRemovals(workspace);
  if (removed === null) return null;
  const { anchor, prefix } = workspaceAnchor(workspace);
  const out = new Map<string, string>();
  // Whole files while the budget lasts, in sorted order, then a prefix: size never yields "unknown".
  let budget = maxHashBytes;
  for (const file of changed.filter((f) => f !== OWN_ARTIFACT).sort()) {
    throwIfCancelled?.();
    // A removal counts only while the path is on disk: once it is gone, the add stages the same
    // deletion whether or not the index already holds it.
    const indexDrops = () => removed.has(file.replace(/\/$/, ''));
    let hash = createHash('sha256');
    let read: { size: number } | null;
    try {
      read = await streamFileNoFollow(
        anchor,
        `${prefix}${file}`,
        (size, mode) => {
          // git stages only the owner's execute bit.
          const exec = mode & 0o100 ? ['x'] : [];
          hash.update(JSON.stringify([file, size, indexDrops(), ...exec]));
          if (size > budget) return FINGERPRINT_READ_BYTES;
          budget -= size;
          return size;
        },
        (chunk) => hash.update(chunk),
        { beforeChunk: throwIfCancelled },
      );
      if (read === null) {
        const entry = await readNonFileEntry(workspace, file, {
          timeout: CHANGE_READ_GIT_TIMEOUT_MS,
        });
        const header = entry === null ? [file, null, false] : [file, null, indexDrops(), entry];
        hash.update(JSON.stringify(header));
      }
    } catch {
      // Unreadable reads as absent. A cancel thrown between chunks still propagates.
      throwIfCancelled?.();
      hash = createHash('sha256').update(JSON.stringify([file, null, false]));
    }
    out.set(file, hash.digest('hex'));
  }
  return out;
}

const fingerprintOf = (digests: Map<string, string>) =>
  sha([...digests].map(([file, d]) => `${JSON.stringify(file)}:${d}\n`).join(''));

export async function readGate3Tree(
  workspace: string,
  base: string | ForkBase | null,
  throwIfCancelled?: () => void,
  limits: Gate3TreeLimits = GATE3_TREE_LIMITS,
): Promise<Gate3Tree> {
  const digests = await readDigests(workspace, base, limits.maxHashBytes, throwIfCancelled);
  if (digests === null) return { base, fingerprint: null };
  const keyBytes = [...digests.keys()].reduce((n, k) => n + Buffer.byteLength(k), 0);
  const listed = digests.size <= limits.filesMaxPaths && keyBytes <= limits.filesMaxKeyBytes;
  return {
    base,
    fingerprint: fingerprintOf(digests),
    ...(listed
      ? { files: Object.fromEntries([...digests].map(([f, d]) => [f, d.slice(0, 8)])) }
      : {}),
  };
}

function notice(
  stored: Gate3Tree,
  now: Map<string, string> | null,
  noticeMaxPaths: number,
): string {
  const head = 'Nothing was committed: the working tree changed after this form was built.';
  if (now === null) {
    return `${head} The tree could not be read just now, so nothing was staged. The form is refreshed; submit again to retry.`;
  }
  const tail =
    ' The change list below is refreshed. Your commit message is kept; the suggested one was not regenerated.';
  if (!stored.files) return `${head}${tail} The set of changes differs; it is too large to name.`;
  const lines: string[] = [];
  for (const [file, d] of now) {
    if (!Object.hasOwn(stored.files, file)) lines.push(`- added ${attentionPath(file)}`);
    else if (stored.files[file] !== d.slice(0, 8)) lines.push(`- modified ${attentionPath(file)}`);
  }
  for (const file of Object.keys(stored.files))
    if (!now.has(file)) lines.push(`- removed ${attentionPath(file)}`);
  const shown = lines.slice(0, noticeMaxPaths);
  const more = lines.length - shown.length;
  return [`${head}${tail}`, ...shown, ...(more > 0 ? [`- and ${more} more`] : [])].join('\n');
}

/** Throws a notice reopen when the tree is no longer the one `stored` describes. */
export async function assertGate3TreeUnchanged(
  workspace: string,
  stored: Gate3Tree,
  throwIfCancelled?: () => void,
  limits: Gate3TreeLimits = GATE3_TREE_LIMITS,
): Promise<void> {
  const now = await readDigests(workspace, stored.base, limits.maxHashBytes, throwIfCancelled);
  if (now !== null && fingerprintOf(now) === stored.fingerprint) return;
  throw new ReopenStepFormError(notice(stored, now, limits.noticeMaxPaths), {
    notice: true,
    reuseFormValues: true,
  });
}
