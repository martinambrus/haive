import { ToolOutputError, withToolOutput } from '../tool-output-error.js';
import path from 'node:path';
import {
  errno,
  isPathContainmentError,
  lstatNoFollow,
  readdirNoFollow,
  readFileNoFollow,
  relUnder,
} from '@haive/shared/fs-safe';
import { shellQuote } from '../sandbox/shell-quote.js';
import { code } from '../step-engine/markdown-literal.js';
import { registrationHistoryAtRisk } from './submodule-admin.js';
import { splitWorktreePath, workspaceAnchor } from './worktree-paths.js';
import { gitExec, gitRun, type GitRunResult } from './git-exec.js';

/** `absent` — no `.git` entry: a legitimate in-place / no-git workspace.
 *  `broken` — a `.git` entry exists but is not usable, either because git refuses it (a linked
 *             worktree whose gitfile points at a gitdir that does not resolve) or because the path
 *             to it is one we will not follow (a link at `.git`, or in any component above it, which
 *             git never gets asked about). Corruption either way.
 *  `ok`     — git accepts the directory as a work tree. */
export type GitWorkspaceStatus = 'absent' | 'broken' | 'ok';

async function probe(dir: string): Promise<{ status: GitWorkspaceStatus; detail: string }> {
  // Probe the entry before asking git anything. With `.git` absent, git's upward
  // discovery would report the PARENT repo for a nested directory — a worktree under
  // .haive/worktrees/ would silently operate on the parent checkout.
  //
  // `dir` is a WORKTREE for most callers (00a, 10-gate-3-commit, 11a, 11b, 11d, 11-phase-8) and a
  // repository root for the rest, so it is SPLIT rather than used as the anchor: a worktree lives
  // under `.haive/`, which the sandbox mounts read-write.
  const { anchor, prefix } = workspaceAnchor(dir);
  let info: Awaited<ReturnType<typeof lstatNoFollow>>;
  try {
    info = await lstatNoFollow(anchor, `${prefix}.git`, { strict: true });
  } catch (err) {
    if (!isPathContainmentError(err)) throw err;
    // Strict, and refusals map to `broken` rather than `absent`, which is the load-bearing half:
    // `absent` makes a caller treat the tree as holding no repository and skip the commit — the
    // exact failure `requireUsableGit` exists to prevent. A component we will not follow is
    // corruption, not an empty tree.
    return { status: 'broken', detail: `the .git path is not usable (${err.reason})` };
  }
  if (info === null) return { status: 'absent', detail: '' };
  // A leaf link is REPORTED by lstat rather than refused, so it needs its own branch — and it is
  // the same verdict for the same reason.
  if (info.kind === 'symlink') {
    return { status: 'broken', detail: '.git is a symbolic link' };
  }
  try {
    const { stdout } = await gitExec(['rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
      env: { GIT_CEILING_DIRECTORIES: path.dirname(dir) },
    });
    if (stdout.trim() === 'true') return { status: 'ok', detail: '' };
    return { status: 'broken', detail: stdout.trim() };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { status: 'broken', detail: (e.stderr ?? e.message ?? '').toString().trim() };
  }
}

/** Classify `dir`. Use this where a broken repo should degrade rather than fail —
 *  a viewer artifact, a runtime that must keep serving. Prefer {@link requireUsableGit}
 *  anywhere the step goes on to stage, commit or push. */
export async function gitWorkspaceStatus(dir: string): Promise<GitWorkspaceStatus> {
  return (await probe(dir)).status;
}

/** True when `dir` is a usable work tree, false when it holds no repo at all.
 *
 *  Throws when a `.git` entry exists but git refuses it. Steps used to collapse that
 *  case into "no git" (or into "0 dirty files"), which reads as an empty tree and
 *  silently skips the commit — that is how task 82949225 discarded its whole
 *  changeset after an agent poisoned the worktree gitfile. */
export async function requireUsableGit(dir: string): Promise<boolean> {
  const { status, detail } = await probe(dir);
  if (status === 'broken') {
    throw new ToolOutputError(
      `${dir} has a .git entry but git cannot use it${detail ? `: ${detail}` : ''}. ` +
        'The repository or worktree gitfile is corrupt; refusing to treat it as an empty tree.',
    );
  }
  return status === 'ok';
}

// Git still lists a missing checkout until pruning clears its registration.
export async function pruneWorktreesBeforeAdd(repoPath: string): Promise<void> {
  await protectPrunableWorktrees(repoPath);
  const prune = await gitRun(repoPath, ['worktree', 'prune']);
  if (prune.code === 0) return;
  const detail = (prune.stderr.trim() || prune.stdout.trim()).slice(0, 500);
  throw withToolOutput(
    Object.assign(
      new Error(
        `git worktree prune failed (exit ${prune.code})${detail ? ': ' + detail : '.'} ` +
          'Check the worktree registrations with git worktree list, fix the reported problem, then retry.',
      ),
      { code: prune.code },
    ),
  );
}

function worktreeListError(repoPath: string, list: GitRunResult): Error {
  const detail = (list.stderr || list.stdout).trim().slice(0, 500);
  return withToolOutput(
    Object.assign(new Error(`git worktree list failed in ${repoPath}: ${detail}`), {
      code: list.code,
    }),
  );
}

/** A listing succeeded, but this specific registration cannot be reused. */
export class UnusableWorktreeError extends Error {
  constructor(
    message: string,
    readonly interrupted?: 'initializing' | 'missing-index',
  ) {
    super(message);
  }
}

export const historyLock = 'submodule_history';

async function worktreeRecords(root: string) {
  const list = await gitRun(root, ['worktree', 'list', '--porcelain', '-z']);
  if (list.code !== 0) throw worktreeListError(root, list);
  return list.stdout.split('\0\0').filter(Boolean);
}

function lockField(record: string) {
  return record.split('\0').find((field) => field === 'locked' || field.startsWith('locked '));
}

/** A sibling can prune this registration before its owner even starts cleanup.
 * Check each prunable Haive checkout independently, and refuse the sweep if Git
 * cannot protect one. Git omits the prunable flag on locked registrations,
 * so our locks need a fresh check even after repair restores a gitfile. */
export async function protectPrunableWorktrees(
  root: string,
  target?: string,
): Promise<string | null> {
  const records = await worktreeRecords(root);
  for (const record of records) {
    const [first, ...fields] = record.split('\0');
    if (!first?.startsWith('worktree ')) continue;
    const checkout = first.slice('worktree '.length);
    const lock = lockField(record);
    const ours = lock === `locked ${historyLock}`;
    if (lock && !ours) continue;
    if (target !== undefined) {
      if (checkout !== target) continue;
    } else if (
      splitWorktreePath(checkout)?.anchor !== root ||
      (!ours && !fields.some((field) => field === 'prunable' || field.startsWith('prunable ')))
    )
      continue;
    const risk = await registrationHistoryAtRisk(root, checkout);
    if (ours) {
      if (risk) {
        if (target) return risk;
        continue;
      }
      // Checking history can take time. Another cleanup may have released our
      // lock and a user may have taken a different one while we were reading.
      if ((await worktreeLockReason(root, checkout)) !== historyLock) continue;
      const unlock = await gitRun(root, ['worktree', 'unlock', checkout]);
      if (unlock.code !== 0 && (await worktreeLockReason(root, checkout)) === historyLock)
        throw Object.assign(new Error('Could not release the submodule history lock.'), {
          code: unlock.code,
        });
      continue;
    }
    if (!risk) continue;
    const result = await gitRun(root, ['worktree', 'lock', '--reason', historyLock, checkout]);
    if (result.code !== 0) {
      // A concurrent cleanup can prune the entry or lock it before this command runs.
      const current = await worktreeRegistration(root, checkout);
      if (!current) {
        if (target) return risk;
        continue;
      }
      if (!lockField(current))
        throw Object.assign(
          new Error('Could not protect the worktree registration from pruning.'),
          {
            code: result.code,
          },
        );
    }
    if (target) return risk;
  }
  return null;
}

async function worktreeRegistration(repoPath: string, worktreePath: string) {
  return (await worktreeRecords(repoPath)).find((row) =>
    row.startsWith(`worktree ${worktreePath}\0`),
  );
}

export async function hasWorktreeRegistration(root: string, checkout: string): Promise<boolean> {
  return (await worktreeRegistration(root, checkout)) !== undefined;
}

export async function worktreeLockReason(root: string, checkout: string) {
  const record = await worktreeRegistration(root, checkout);
  return record ? lockField(record)?.slice('locked '.length) : undefined;
}

/** A partial removal can lose the gitfile and then its registration to a sibling's prune.
 * Only the caller with independent directory identity evidence may finish that removal. */
export async function canFinishWorktreeRemoval(
  repoPath: string,
  worktreePath: string,
  branchRef: string,
) {
  const record = await worktreeRegistration(repoPath, worktreePath);
  if (!record) return true;
  const fields = record.split('\0');
  return (
    fields.includes('branch ' + branchRef) &&
    !fields.some((field) => field === 'locked' || field.startsWith('locked '))
  );
}

/** True for a reusable linked checkout. A locked or incomplete registration
 *  and a failed listing must throw, since false authorizes moving the path aside. */
export async function isWorktreeRegistered(
  repoPath: string,
  worktreePath: string,
): Promise<boolean> {
  const record = await worktreeRegistration(repoPath, worktreePath);
  if (!record) return false;

  // Git registers the checkout before populating it. A kill can leave the
  // initializing lock through prune, and unlocking alone creates no index.
  const relative = relUnder(repoPath, worktreePath);
  const lock = lockField(record);
  const locked = lock !== undefined;
  const target = shellQuote(relative);
  const unlock = locked
    ? `If the lock is no longer needed, run ${code('git worktree unlock ' + target)}. `
    : '';
  const refuse = (problem: string, interrupted?: UnusableWorktreeError['interrupted']) =>
    new UnusableWorktreeError(
      `The worktree at ${code(relative)} ${problem}. Check git worktree list and preserve any local work. ` +
        unlock +
        `Only for a disposable checkout, run ${code('git worktree remove --force ' + target)} from the repository root, then retry.`,
      interrupted,
    );
  const entry = await lstatNoFollow(repoPath, relative, { strict: true });
  if (!entry)
    throw refuse(locked ? 'does not exist but its registration is locked' : 'does not exist');
  if (locked)
    throw refuse('is locked', lock === 'locked initializing' ? 'initializing' : undefined);
  // Git would otherwise discover the parent checkout and its index.
  if (
    entry.kind !== 'directory' ||
    (await lstatNoFollow(repoPath, `${relative}/.git`, { strict: true }))?.kind !== 'file'
  )
    throw refuse('is incomplete');
  const admin = await gitRun(worktreePath, ['rev-parse', '--absolute-git-dir']);
  if (admin.code !== 0 || !admin.stdout.trim()) throw refuse('is unreadable');
  const index = relUnder(repoPath, path.join(admin.stdout.trim(), 'index'));
  if ((await lstatNoFollow(repoPath, index, { strict: true }))?.kind !== 'file')
    throw refuse('is incomplete (missing Git index)', 'missing-index');
  return true;
}

export function blockedWorktreePath(reason: string): Error {
  return new Error(
    `${reason} Check it for work you want to keep, then remove it or move it away. Retry the operation.`,
  );
}

export function rethrowWorktreePathError(error: unknown): never {
  if (isPathContainmentError(error, 'link') || isPathContainmentError(error, 'not-directory')) {
    const kind = error.reason === 'link' ? 'a symbolic link' : 'not a directory';
    throw blockedWorktreePath(`${code(error.at)} is ${kind}.`);
  }
  throw error;
}

/** Stop at the first entry without reading or logging any names. */
export async function worktreeDirectoryEmpty(repoPath: string, relative: string): Promise<boolean> {
  try {
    await readdirNoFollow(repoPath, relative, { strict: true, maxEntries: 0 });
    return true;
  } catch (error) {
    if (errno(error) !== 'EDIRENTRYLIMIT') rethrowWorktreePathError(error);
    return false;
  }
}

/** An unregistered directory may hold someone's work. Git accepts an empty one. */
export async function assertWorktreePathAvailable(
  repoPath: string,
  worktreePath: string,
): Promise<void> {
  const relative = relUnder(repoPath, worktreePath);
  if (!(await worktreeDirectoryEmpty(repoPath, relative))) {
    throw blockedWorktreePath(
      `The directory ${code(relative)} is not empty and Git does not list it as a worktree.`,
    );
  }
}

async function listedWorktrees(repoPath: string, branchRef?: string) {
  const list = await gitRun(repoPath, ['worktree', 'list', '--porcelain', '-z']);
  if (list.code !== 0) throw worktreeListError(repoPath, list);
  const holders: string[] = [];
  let worktree = '';
  const detached: string[] = [];
  for (const field of list.stdout.split('\0')) {
    if (field.startsWith('worktree ')) worktree = field.slice(9);
    if (branchRef && field === `branch ${branchRef}`) holders.push(worktree);
    if (field === 'detached') detached.push(worktree);
  }
  return { holders, detached };
}

export async function detachedWorktrees(repoPath: string): Promise<string[]> {
  return (await listedWorktrees(repoPath)).detached;
}

/** The worktrees git lists for `repoPath` with `branchRef` (`refs/heads/<name>`) checked out.
 *  `-z` keeps paths literal. A list git could not give throws, never reads as "nobody holds it".
 *  Cleanup also checks detached rebase/bisect holders through their administrative state. */
export async function worktreesHoldingBranch(
  repoPath: string,
  branchRef: string,
  includeDetachedOperations = false,
): Promise<string[]> {
  const { holders, detached } = await listedWorktrees(repoPath, branchRef);
  if (includeDetachedOperations) {
    for (const dir of detached) {
      const located = await gitRun(dir, ['rev-parse', '--absolute-git-dir']);
      if (located.code !== 0 || !located.stdout.trim())
        throw new Error('Worktree git dir is unreadable');
      // The repository root is trusted; a git-provided path is never an anchor.
      const rel = path.relative(repoPath, located.stdout.trim());
      if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
        throw new Error('Worktree git dir is outside the repository');
      }
      for (const marker of ['rebase-merge/head-name', 'rebase-apply/head-name', 'BISECT_START']) {
        const state = await readFileNoFollow(repoPath, `${rel}/${marker}`, {
          strict: true,
          maxBytes: 65536,
        });
        if (state?.truncated) throw new Error('Worktree operation state is too large');
        const ref = state?.data.toString('utf8').trim();
        if (
          ref === branchRef ||
          (marker === 'BISECT_START' && ref === branchRef.slice('refs/heads/'.length))
        ) {
          holders.push(dir);
          break;
        }
      }
    }
  }
  return holders;
}

/** A locked registration survives prune even when its directory is gone. */
export async function isWorktreeLocked(repoPath: string, worktreePath: string): Promise<boolean> {
  return (await worktreeLockReason(repoPath, worktreePath)) !== undefined;
}
