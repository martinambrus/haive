import { scrubErrorPaths } from '@haive/shared/logger';
import { HOST_REPO_ROOT, WORKER_REPO_STORAGE_ROOT } from './worktree-git-boundary.js';

/** Hide worker storage while keeping the container repair paths recovery reclassifies.
 * The failure classifier and fix-loop fingerprints use the original safe message; the fix-loop
 * request writer and gate builders scrub. */
export function scrubWorkerErrorPaths(err: unknown): string {
  return scrubErrorPaths(err, [WORKER_REPO_STORAGE_ROOT, HOST_REPO_ROOT]);
}
