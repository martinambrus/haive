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
