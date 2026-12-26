export const MERGE_BLOCKER_LIMIT = 5;

/** Display only. Git prints a tab-indented path list immediately after each
 * overwrite diagnostic. Never include the rest of stderr or infer a blocker
 * from the checkout's other changes. */
export function mergeBlockers(
  stderr: string,
  {
    limit = MERGE_BLOCKER_LIMIT,
    formatPath = (name: string) => name,
  }: { limit?: number; formatPath?: (name: string) => string } = {},
): string | null {
  const tracked: string[] = [];
  const untracked: string[] = [];
  const lost: string[] = [];
  let list: string[] | undefined;
  let omitted = 0;
  for (const line of stderr.split(/\r?\n/)) {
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
    } else if (list && line.startsWith('\t') && line.length > 1) {
      if (tracked.length + untracked.length + lost.length < limit)
        list.push(formatPath(line.slice(1)));
      else omitted++;
    } else {
      list = undefined;
    }
  }
  const parts: string[] = [];
  if (tracked.length) parts.push(`the checkout has uncommitted changes (${tracked.join(', ')})`);
  if (untracked.length)
    parts.push(`an untracked file would be overwritten (${untracked.join(', ')})`);
  if (lost.length) parts.push(`untracked files would be lost (${lost.join(', ')})`);
  if (omitted) parts.push(`and ${omitted} more path${omitted === 1 ? '' : 's'}`);
  return parts.join(', ') || null;
}
