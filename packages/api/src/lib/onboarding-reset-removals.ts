import path from 'node:path';
import { logger } from '@haive/shared';
import {
  literalPathspecChunks,
  parseHeadBlobs,
  resetRemovalPath,
  type OnboardingResetRemoval,
} from '@haive/shared/onboarding-reset-removals';
import { gitRaw } from './haive-data-status.js';

/** Which of the paths an onboarding reset removed HEAD still holds as a file, with the blob id.
 *  The reset has already happened, so a read that fails records nothing rather than throwing. */
export async function collectResetRemovals(
  root: string,
  paths: readonly string[],
): Promise<OnboardingResetRemoval[]> {
  const named = new Set(paths.map(resetRemovalPath).filter((rel): rel is string => rel !== null));
  // A pathspec for a directory and one for a file under it make git list the children instead.
  const parents = new Set<string>();
  for (const rel of named) {
    for (let dir = path.posix.dirname(rel); dir !== '.'; dir = path.posix.dirname(dir)) {
      parents.add(dir);
    }
  }
  const candidates = [...named].filter((rel) => !parents.has(rel));
  const found: OnboardingResetRemoval[] = [];
  for (const chunk of literalPathspecChunks(candidates)) {
    const read = await gitRaw(root, ['ls-tree', '-z', 'HEAD', '--', ...chunk]);
    if (!read.ok) {
      logger.warn(
        { root, code: read.code },
        'onboarding reset: HEAD could not be read, so the removed files are not recorded',
      );
      return [];
    }
    for (const [rel, oid] of parseHeadBlobs(read.stdout.toString('utf8'))) {
      if (named.has(rel)) found.push({ path: rel, oid });
    }
  }
  return found;
}
