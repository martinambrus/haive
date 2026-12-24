import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { safeErrorMessage } from '@haive/shared/logger';
import {
  literalPathspecChunks,
  parseHeadBlobs,
  readResetRemovals,
  type OnboardingResetRemoval,
} from '@haive/shared/onboarding-reset-removals';
import type { StepContext } from '../../step-definition.js';
import { gitGaveNoAnswer, gitRun } from '../../../repo/git-exec.js';

export interface ResetRemovalPlan {
  remove: string[];
  /** The entries that could not be judged, which stay recorded. */
  keep: OnboardingResetRemoval[];
  /** The column as the check read it, null without a record. It is rewritten only while it still
   *  holds this. */
  stored: OnboardingResetRemoval[] | null;
  /** The commit `remove` was compared with, set when it names anything: a commit that removes them
   *  must be made on this one. */
  head?: string;
}

/** The files an onboarding reset removed that a commit should still take out of HEAD: gone from
 *  disk, and in HEAD with the blob the reset saw. One written again, restored, committed or staged
 *  with other content since is left alone. */
export async function resetRemovalsToStage(
  repoPath: string,
  db: Database,
  repositoryId: string,
  warnings: string[],
): Promise<ResetRemovalPlan> {
  const [row] = await db
    .select({ removals: schema.repositories.onboardingResetRemovals })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .limit(1);
  const stored = row?.removals ?? null;

  const gone: OnboardingResetRemoval[] = [];
  const keep: OnboardingResetRemoval[] = [];
  let cause = '';
  for (const entry of readResetRemovals(stored)) {
    try {
      if ((await lstatNoFollow(repoPath, entry.path, { strict: true })) === null) gone.push(entry);
    } catch (err) {
      keep.push(entry);
      cause ||= `${entry.path}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  if (keep.length > 0) {
    warnings.push(
      `${keep.length} files an onboarding reset removed were not staged as removed: they could not be checked (first: ${cause})`,
    );
  }

  if (gone.length === 0) return { remove: [], keep, stored };

  const gitEnv = { GIT_CEILING_DIRECTORIES: path.dirname(repoPath) };
  const commit = await gitRun(repoPath, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'], gitEnv);
  if (gitGaveNoAnswer(commit)) {
    throw new Error('could not read HEAD for the onboarding reset: git gave no answer');
  }
  // No HEAD, or no repository: nothing can be compared yet.
  if (commit.code !== 0) return { remove: [], keep: [...keep, ...gone], stored };
  const head = commit.stdout.trim();
  const tracked = new Map<string, string>();
  for (const chunk of literalPathspecChunks(gone.map((e) => e.path))) {
    const tree = await gitRun(repoPath, ['ls-tree', '-z', head, '--', ...chunk], gitEnv);
    if (gitGaveNoAnswer(tree)) {
      throw new Error('could not list the files the onboarding reset removed: git gave no answer');
    }
    if (tree.code !== 0) return { remove: [], keep: [...keep, ...gone], stored };
    for (const [rel, oid] of parseHeadBlobs(tree.stdout)) tracked.set(rel, oid);
  }
  const candidates = gone.filter((e) => tracked.get(e.path) === e.oid);

  // Other content in the index, or a conflict stage, is work a removal would drop.
  const oids = new Map(candidates.map((e) => [e.path, e.oid]));
  const staged = new Set<string>();
  for (const chunk of literalPathspecChunks([...oids.keys()])) {
    const index = await gitRun(repoPath, ['ls-files', '-s', '-z', '--', ...chunk], gitEnv);
    if (gitGaveNoAnswer(index)) {
      throw new Error('could not read the index for the onboarding reset: git gave no answer');
    }
    if (index.code !== 0) return { remove: [], keep: [...keep, ...candidates], stored };
    for (const record of index.stdout.split('\0')) {
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const [, oid, stage] = record.slice(0, tab).split(' ');
      const rel = record.slice(tab + 1);
      const seen = oids.get(rel);
      if (seen !== undefined && (stage !== '0' || oid !== seen)) staged.add(rel);
    }
  }
  if (staged.size > 0) {
    warnings.push(
      `${staged.size} files an onboarding reset removed were not staged as removed: other content is staged at their path`,
    );
  }
  const remove = [...oids.keys()].filter((rel) => !staged.has(rel));
  return remove.length > 0 ? { remove, keep, stored, head } : { remove, keep, stored };
}

/** Cut the record down to `keep`, but only while the column still holds what the check read: a
 *  cancelled task's step can still be running when a new reset stores a new record. The commit has
 *  already landed, so a failure is only a warning. */
export async function forgetResetRemovals(
  db: Database,
  repositoryId: string,
  { stored, keep }: ResetRemovalPlan,
  warnings: string[],
  logger: StepContext['logger'],
): Promise<void> {
  if (stored === null) return;
  try {
    const written = await db
      .update(schema.repositories)
      .set({ onboardingResetRemovals: keep.length > 0 ? keep : null })
      .where(
        and(
          eq(schema.repositories.id, repositoryId),
          eq(schema.repositories.onboardingResetRemovals, stored),
        ),
      )
      .returning({ id: schema.repositories.id });
    if (written.length === 0) {
      warnings.push(
        'the record of files removed by the onboarding reset changed while this step ran, so it was left for the next commit',
      );
    }
  } catch (err) {
    warnings.push(
      `the record of files removed by the onboarding reset was not cleared: ${safeErrorMessage(err)}`,
    );
    logger.warn({ err }, 'could not clear the onboarding reset removal record');
  }
}
