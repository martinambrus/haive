/** Env for a host git read that must answer from the objects as stored. `refs/replace` swaps what
 *  an object id returns and `.git/info/grafts` rewrites a commit's parents, so either can move a
 *  fork point onto the change under review without changing a commit id. The graft path names no
 *  file: `/dev/null` itself would open and print git's deprecation hint on every run. */
export const STORED_OBJECTS_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: '/dev/null/no-grafts',
};
