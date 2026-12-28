import { isBranchName } from '@haive/shared/git-args';
import { scrubErrorPaths } from '@haive/shared/logger';
import { redactGitText } from '@haive/shared/schemas';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { gitRun, type GitRunResult } from './git-exec.js';
import { gitWorkspaceStatus } from './git-workspace.js';

function readFailure(command: string, result: GitRunResult): string {
  const reason = scrubErrorPaths(redactGitText(result.stderr || result.stdout))
    .trim()
    .slice(0, 500);
  return reason || `git ${command} failed (exit ${result.code})`;
}

/** Older tasks stored Git's disambiguated heads/main. A real branch with that
 * name takes precedence, and a failed lookup must never redirect a merge. */
export function recordedBranch(repoPath: string, name: string): Promise<string>;
export function recordedBranch(repoPath: string, name: string | null): Promise<string | null>;
export async function recordedBranch(
  repoPath: string,
  name: string | null,
): Promise<string | null> {
  if (!name?.startsWith('heads/')) return name;
  const short = name.slice('heads/'.length);
  if (!isBranchName(short)) return name;
  const exists = async (branch: string) => {
    const result = await gitRun(repoPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ]);
    if (result.code !== 0 && result.code !== 1) throw new Error(readFailure('show-ref', result));
    return result.code === 0;
  };
  return !(await exists(name)) && (await exists(short)) ? short : name;
}

/** A pull request base goes to the forge, which may hold a real heads/<x> branch that this
 * checkout has only as origin's: keep a name origin has, otherwise read it as recordedBranch does. */
export async function recordedPrBase(
  repoPath: string,
  name: string | null,
): Promise<string | null> {
  if (!name?.startsWith('heads/')) return name;
  const remote = await gitRun(repoPath, [
    'show-ref',
    '--verify',
    '--quiet',
    `refs/remotes/origin/${name}`,
  ]);
  if (remote.code !== 0 && remote.code !== 1) throw new Error(readFailure('show-ref', remote));
  return remote.code === 0 ? name : recordedBranch(repoPath, name);
}

/** Short ref names can become heads/main when a tag is also named main.
 * Preserve the steps' HEAD marker for a detached checkout and null for an unborn branch. */
export async function readCheckoutBranch(
  repoPath: string,
): Promise<{ branch: string | null; error: string | null }> {
  const head = await gitRun(repoPath, ['symbolic-ref', '-q', 'HEAD']);
  if (head.code === 1) return { branch: 'HEAD', error: null };
  if (head.code !== 0) return { branch: null, error: readFailure('symbolic-ref', head) };
  const ref = head.stdout.trim();
  if (!ref.startsWith('refs/heads/'))
    return { branch: null, error: 'HEAD does not name a local branch' };
  // A symbolic ref exists even before the first commit.
  const tip = await gitRun(repoPath, ['rev-parse', '-q', '--verify', 'HEAD']);
  if (tip.code === 1) return { branch: null, error: null };
  if (tip.code !== 0) return { branch: null, error: readFailure('rev-parse', tip) };
  return { branch: ref.slice('refs/heads/'.length), error: null };
}

export interface NamedCheckout {
  ref: string;
  sha: string;
}

/** Observe the actual checkout, never repositories.branch. A detached, unborn or unreadable HEAD
 * cannot admit a background import. Check both ends so a checkout moving during the reads holds. */
export async function readNamedCheckout(repoPath: string): Promise<NamedCheckout | null> {
  if ((await gitWorkspaceStatus(repoPath)) !== 'ok') return null;
  const ref = await gitRun(repoPath, ['symbolic-ref', '-q', 'HEAD']);
  const name = ref.stdout.trim();
  if (ref.code !== 0 || !name.startsWith('refs/heads/')) return null;
  const head = await gitRun(repoPath, ['rev-parse', '--verify', 'HEAD']);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return null;
  const branch = await gitRun(repoPath, ['rev-parse', '--verify', name]);
  const after = await gitRun(repoPath, ['symbolic-ref', '-q', 'HEAD']);
  return branch.code === 0 &&
    branch.stdout.trim() === sha &&
    after.code === 0 &&
    after.stdout.trim() === name
    ? { ref: name, sha }
    : null;
}

export async function checkoutMatches(repoPath: string, expected: NamedCheckout): Promise<boolean> {
  const now = await readNamedCheckout(repoPath);
  return now?.ref === expected.ref && now.sha === expected.sha;
}

/** Whether the checkout directory is gone: absent, or not a directory. Strict on purpose: an
 * unreadable parent (EACCES) is not a gone checkout and must keep failing loudly, where a lenient
 * read would answer `null` and read as one. */
export async function checkoutMissing(repoPath: string): Promise<boolean> {
  return (await lstatNoFollow(repoPath, '', { strict: true })) === null;
}
