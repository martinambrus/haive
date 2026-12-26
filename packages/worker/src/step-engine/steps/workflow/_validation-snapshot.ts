import { createHash } from 'node:crypto';
import { lstatNoFollow, readLinkNoFollow } from '@haive/shared/fs-safe';
import { TaskCancelledError } from '@haive/shared/step';
import {
  FINGERPRINT_LIMITS,
  FINGERPRINT_READ_BYTES,
  readChangedFiles,
  streamFileNoFollow,
} from '../../../orchestrator/house-rules-dispatch.js';
import { nestedRepositoryHead } from '../../../repo/nested-repository.js';
import { forkBaseOf } from '../../../repo/task-worktree.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';

/** Per-path content/type/executable-bit stamps of the final Git deliverables. Unlike HEAD alone,
 * this covers dirty single-agent work, committed DAG work, untracked tests and deletions.
 * Paths absent from one snapshot count too, including a change reverted to its original bytes.
 * Ignored runtime artifacts are not deliverables. No file bytes are persisted. */
export type ValidationSnapshot = Record<string, string>;

/** Fixed-size equality evidence. Each per-path stamp already binds content, kind and mode. */
export function validationSnapshotDigest(snapshot: ValidationSnapshot | null): {
  sha256: string | null;
  incomplete: boolean;
} {
  if (snapshot === null) return { sha256: null, incomplete: true };
  const pairs = Object.keys(snapshot)
    .sort()
    .map((path) => [path, snapshot[path]]);
  return {
    sha256: createHash('sha256').update(JSON.stringify(pairs)).digest('hex'),
    incomplete: false,
  };
}

type SnapshotContext = Pick<StepContext, 'db' | 'taskId'> &
  Partial<Pick<StepContext, 'throwIfCancelled'>>;

interface SnapshotOptions {
  /** Replay already holds this worktree and resolved its exact fork point. */
  held?: {
    cwd: string;
    workspace: string;
    anchor: string;
    prefix: string;
    base: string;
    signal: AbortSignal;
  };
  requireComplete?: boolean;
  /** Prefix read of a file that no longer fits the byte budget. */
  maxFileBytes?: number;
  /** Bytes one read hashes from whole files. */
  maxHashBytes?: number;
}

export async function readValidationSnapshot(
  ctx: SnapshotContext,
  options: SnapshotOptions = {},
): Promise<ValidationSnapshot | null> {
  // Retry the complete bounded read once: a transient Git/FS failure proves no equality.
  for (let attempt = 0; attempt < 2; attempt++) {
    ctx.throwIfCancelled?.();
    const snapshot = await readValidationSnapshotOnce(ctx, options);
    if (snapshot !== null) return snapshot;
  }
  return null;
}

async function readValidationSnapshotOnce(
  ctx: SnapshotContext,
  options: SnapshotOptions,
): Promise<ValidationSnapshot | null> {
  try {
    const setup = options.held
      ? { output: { worktreePath: options.held.workspace } }
      : await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
    const made = setup?.output as { worktreePath?: string; baseBranch?: string } | null;
    if (!made?.worktreePath) return null;
    const files = await readChangedFiles(
      options.held?.cwd ?? made.worktreePath,
      forkBaseOf(made),
      undefined,
      // A submodule's HEAD move that status is told to ignore is still staged by `git add -A`.
      { ignoreSubmodules: 'none', resolvedBase: options.held?.base, signal: options.held?.signal },
    );
    if (files === null || (options.held && files.length > FINGERPRINT_LIMITS.maxFiles)) return null;
    const { anchor, prefix } = options.held ?? workspaceAnchor(made.worktreePath);
    const snapshot: ValidationSnapshot = Object.create(null);
    // Sorted, so the same tree spends the budget on the same files.
    let budget = options.maxHashBytes ?? FINGERPRINT_LIMITS.maxBytes;
    for (const file of [...files].sort()) {
      ctx.throwIfCancelled?.();
      const rel = `${prefix}${file.replace(/\/$/, '')}`;
      const entry = await lstatNoFollow(anchor, rel, { strict: true });
      const hash = createHash('sha256');
      hash.update(JSON.stringify([entry?.kind ?? 'absent', (entry?.stats.mode ?? 0) & 0o111]));
      if (entry?.kind === 'file') {
        let fed = 0;
        const read = await streamFileNoFollow(
          anchor,
          rel,
          (size) => {
            hash.update(JSON.stringify(size));
            // A prefix past the budget, so a large change never reads as unknown.
            if (size > budget) return options.maxFileBytes ?? FINGERPRINT_READ_BYTES;
            budget -= size;
            return size;
          },
          (chunk) => {
            fed += chunk.length;
            hash.update(chunk);
          },
          { beforeChunk: () => ctx.throwIfCancelled?.() },
        );
        if (read === null || (options.requireComplete && fed < read.size)) return null;
      } else if (entry?.kind === 'symlink') {
        const target = await readLinkNoFollow(anchor, rel, { strict: true });
        if (target === null) return null;
        hash.update(target);
      } else if (entry?.kind === 'directory') {
        // A nested checkout's HEAD does not prove its files are unchanged.
        if (options.requireComplete) return null;
        const nested = await nestedRepositoryHead(made.worktreePath, file.replace(/\/$/, ''));
        if (nested === null) return null;
        hash.update(JSON.stringify(nested));
      } else if (entry !== null) {
        return null;
      }
      snapshot[file] = hash.digest('hex');
    }
    return snapshot;
  } catch (err) {
    if (err instanceof TaskCancelledError) throw err;
    // A failed read cannot establish equality; the routing boundary refuses it.
    return null;
  }
}

export function affectedValidationFiles(
  before: ValidationSnapshot | null | undefined,
  after: ValidationSnapshot,
): string[] {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])]
    .filter((file) => before?.[file] !== after[file])
    .sort();
}
