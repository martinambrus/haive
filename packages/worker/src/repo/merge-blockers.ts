import { lstatNoFollow } from '@haive/shared/fs-safe';

export const MERGE_BLOCKER_LIMIT = 5;

/** Display only. Git prints a tab-indented path list immediately after each
 * overwrite diagnostic. Never include the rest of stderr or infer a blocker
 * from the checkout's other changes. */
export async function mergeBlockers(
  stderr: string,
  {
    repoPath,
    limit = MERGE_BLOCKER_LIMIT,
    formatPath = (name: string) => name,
  }: { repoPath: string; limit?: number; formatPath?: (name: string) => string },
): Promise<string | null> {
  const tracked: string[] = [];
  const untracked: string[] = [];
  const lost: string[] = [];
  let list: string[] | undefined;
  let omitted = 0;
  let incomplete = false;
  const lines = stderr.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      line === 'error: Your local changes to the following files would be overwritten by merge:'
    ) {
      list = tracked;
    } else if (
      line === 'error: The following untracked working tree files would be overwritten by merge:'
    ) {
      list = untracked;
    } else if (
      line === 'error: Updating the following directories would lose untracked files in them:' ||
      line === 'error: The following untracked working tree files would be removed by merge:'
    ) {
      list = lost;
    } else if (list && line.startsWith('\t')) {
      // Even with core.quotePath Git prints raw newlines here. A continuation
      // can itself look like a tab-indented entry, even one that exists.
      const name = line.slice(1);
      const present = !!name && !name.includes('\r') && (await exists(repoPath, name));
      const start = i;
      let candidate = name;
      for (let j = i + 1; j < lines.length; j++) {
        candidate += '\n' + lines[j];
        if (candidate.length >= 4096) break; // Linux pathname limit
        if (await exists(repoPath, candidate)) {
          i = j;
          break;
        }
        // A missing prefix may span several apparent entries. Only use
        // the next tab as a boundary once the current name is verified.
        if (present && lines[j]!.startsWith('\t')) break;
      }
      if (!present || i !== start) {
        incomplete = true;
      } else if (tracked.length + untracked.length + lost.length < limit) {
        list.push(formatPath(name));
      } else omitted++;
    } else if (line.startsWith('Please ') || line === 'Aborting') {
      list = undefined;
    }
  }
  const parts: string[] = [];
  if (tracked.length) parts.push(`the checkout has uncommitted changes (${tracked.join(', ')})`);
  if (untracked.length)
    parts.push(`an untracked file would be overwritten (${untracked.join(', ')})`);
  if (lost.length) parts.push(`untracked files would be lost (${lost.join(', ')})`);
  if (incomplete) parts.push('some paths could not be listed');
  else if (omitted) parts.push(`and ${omitted} more path${omitted === 1 ? '' : 's'}`);
  return parts.join(', ') || null;
}

// A missing, unreadable or out-of-checkout name is never evidence for a notice.
async function exists(repoPath: string, name: string): Promise<boolean> {
  try {
    return (await lstatNoFollow(repoPath, name)) !== null;
  } catch {
    return false;
  }
}
