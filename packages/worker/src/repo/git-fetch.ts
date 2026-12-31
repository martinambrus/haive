import { gitRun } from './git-exec.js';

/** Stored source selection shared by refresh and scan fetch. Never consult Git config. */
export function storedFetchSource(binding: {
  source: string;
  localPath?: string | null;
  remoteUrl?: string | null;
}): { kind: 'folder' | 'remote'; address: string } | null {
  if (binding.source === 'local_path')
    return binding.localPath ? { kind: 'folder', address: binding.localPath } : null;
  return binding.remoteUrl ? { kind: 'remote', address: binding.remoteUrl } : null;
}

/** A depth-one clone maps only its initial branch. Update the tracking ref we
 * read, and ignore extra fetch mappings that could also move local branches.
 * A refspec with a destination turns on tag auto-follow, so tags are refused:
 * they would land in the person's repository and could make a branch name ambiguous. */
export function originTrackingArgs(branch: string): string[] {
  return [
    '--refmap=',
    '--no-tags',
    '--end-of-options',
    'origin',
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ];
}

/** The most commits a deepen asks for on the checkout's own side. */
const MAX_BOUNDARY_WANTS = 256;

/** The commits HEAD's history ends at: its shallow boundaries, and any root.
 *
 *  `--deepen` deepens only along the history of the commits a fetch asks for
 *  (MEASURED on git 2.56.1; git 2.43 deepened every boundary). A deepen that asks
 *  only for the other branch leaves HEAD's side as shallow as before, so the fork
 *  between them stays hidden. Asking also for these commits deepens HEAD's side.
 *  A remote that refuses one of them fails the whole fetch, so a caller retries
 *  without them. Empty when git cannot list them. */
export async function headBoundaryWants(repoPath: string): Promise<string[]> {
  const res = await gitRun(repoPath, ['rev-list', '--max-parents=0', 'HEAD']);
  if (res.code !== 0) return [];
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(line))
    .slice(0, MAX_BOUNDARY_WANTS);
}
