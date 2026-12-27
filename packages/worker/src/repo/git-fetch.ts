/** A depth-one clone maps only its initial branch. Update the tracking ref we
 * read, and ignore extra fetch mappings that could also move local branches. */
export function originTrackingArgs(branch: string): string[] {
  return [
    '--refmap=',
    '--end-of-options',
    'origin',
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ];
}
