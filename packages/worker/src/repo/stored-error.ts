import { scrubErrorPaths } from '@haive/shared/logger';
import { HOST_REPO_ROOT, WORKER_REPO_STORAGE_ROOT } from './worktree-git-boundary.js';

/** Hide worker storage while keeping the container repair paths recovery reclassifies.
 * The initial classifier and live fix-loop handoff use the original safe message. */
export function scrubWorkerErrorPaths(err: unknown): string {
  return scrubErrorPaths(err, [WORKER_REPO_STORAGE_ROOT, HOST_REPO_ROOT]);
}
