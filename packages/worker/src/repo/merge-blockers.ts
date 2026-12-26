export const MERGE_BLOCKER_LIMIT = 5;

/** Display only. Git prints a tab-indented path list immediately after each
 * overwrite diagnostic. Never include the rest of stderr or infer a blocker
 * from the checkout's other changes. */
export function mergeBlockers(
  stderr: string,
  {
    paths,
    limit = MERGE_BLOCKER_LIMIT,
    formatPath = (name: string) => name,
  }: { paths: ReadonlySet<string>; limit?: number; formatPath?: (name: string) => string },
): string | null {
  const tracked: string[] = [];
  const untracked: string[] = [];
  const lost: string[] = [];
  let list: string[] | undefined;
  let omitted = 0;
  let incomplete = false;
  const headers = new Set<string>();
  for (const line of stderr.split('\n')) {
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
      const name = line.slice(1);
      // A raw newline can start another apparent entry or even a header.
      // Once a name fails verification no later boundary is trustworthy.
      if (!name || name.includes('\r') || !paths.has(name)) {
        incomplete = true;
        break;
      }
      if (tracked.length + untracked.length + lost.length < limit) list.push(formatPath(name));
      else omitted++;
      continue;
    } else {
      list = undefined;
      continue;
    }
    headers.add(line);
  }
  const parts: string[] = [];
  function describe(names: string[], reason: string) {
    if (names.length) parts.push(`${reason} (${names.join(', ')})`);
    else if (incomplete && list === names) parts.push(reason);
  }
  describe(tracked, 'the checkout has uncommitted changes');
  describe(untracked, 'an untracked file would be overwritten');
  describe(lost, 'untracked files would be lost');
  if (incomplete) parts.push('some paths could not be listed');
  else if (omitted) parts.push(`and ${omitted} more path${omitted === 1 ? '' : 's'}`);
  if (!parts.length) return null;
  return `${parts.join(', ')}. Git reported “${[...headers].join(' ')}”`;
}
