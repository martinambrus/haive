import { ToolOutputError, withToolOutput } from '../tool-output-error.js';
import {
  FlattenedRepositoryError,
  unregisteredGitlinks,
} from './steps/workflow/_gitlink-registration.js';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { schema, type Database, type DbTx } from '@haive/database';
import { HAIVE_DATA_FILES } from '@haive/shared';
import { logger } from '@haive/shared/logger';
import {
  chmodNoFollow,
  isPathContainmentError,
  chownNoFollow,
  RESOURCE_LIMITS,
  isResourceLimitError,
  lstatNoFollow,
  readdirNoFollow,
  readLinkNoFollow,
  readTextNoFollow,
  removeNoFollow,
  renameNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { PROJECT_STATE_DIR } from '@haive/shared/project-state';
import {
  secretMaskDeniesPath,
  type SecretMaskPolicy,
} from '../queues/cli-exec/secret-mask-policy.js';
import { ensureGitExcludeEntry } from '../repo/git-init.js';
import { gitRun, type GitRunResult } from '../repo/git-push.js';
import { GIT_NO_EXIT } from '../repo/git-exec.js';
import { mergeStateHeld } from '../repo/git-operation.js';
import { HOST_REPO_ROOT } from '../repo/worktree-git-boundary.js';
import { workspaceAnchor } from '../repo/worktree-paths.js';
import { SANDBOX_GID, SANDBOX_UID } from '../sandbox/sandbox-identity.js';
import { REPO_IS_DATA_MERGE_LINES, safeRef, safeTitle } from './steps/_untrusted-repo.js';
import { code, codeLine } from './markdown-literal.js';

// Shared git-merge / conflict-resolution core. Extracted from dag-executor.ts so
// both the DAG executor (issue branches -> integration branch) and the
// worktree-cleanup merge phase (feature branch -> base branch) drive an identical
// host-side completion: the fix agent edits the conflicted files in the sandbox
// (git is unavailable there), then the host verifies the markers are gone, stages,
// and commits.

/** True once `branch` is merged into `worktreePath`'s HEAD: an aborted merge also leaves no
 *  MERGE_HEAD and nothing unmerged, so what marks a commit is that the branch is in HEAD. A missing
 *  directory is not committed; a failed git read in an existing directory throws. */
export async function mergeCommitted(worktreePath: string, branch: string): Promise<boolean> {
  const head = await revParse(worktreePath, 'MERGE_HEAD');
  if (head !== null) return false; // merge still open (not committed)
  const location = workspaceAnchor(worktreePath);
  if (
    (await lstatNoFollow(location.anchor, location.prefix.replace(/\/$/, ''), { strict: true })) ===
    null
  )
    return false; // a removed merge worktree must be reopened by the resolver

  const status = await gitRun(worktreePath, ['--no-optional-locks', 'status', '--porcelain']);
  if (status.code !== 0) {
    throw new ToolOutputError(`git status failed in ${worktreePath}: ${gitDetail(status)}`);
  }
  const unmerged = status.stdout.split('\n').some((l) => /^(DD|AU|UD|UA|DU|AA|UU) /.test(l));
  if (unmerged) return false;
  const ancestor = await gitRun(worktreePath, ['merge-base', '--is-ancestor', branch, 'HEAD']);
  if (ancestor.code === 0) return true;
  if (ancestor.code === 1) return false;
  throw new ToolOutputError(`git merge-base failed in ${worktreePath}: ${gitDetail(ancestor)}`);
}

function nulPaths(out: string): string[] {
  return [...new Set(out.split('\0').filter(Boolean))];
}

/** A fixer can only edit regular files. Read the unmerged index stages because an
 *  uninitialized submodule can have no directory at all. Stage 1 is only the old base. */
export async function mergeFixBlocker(dir: string): Promise<string | null> {
  const listed = await gitRun(dir, ['ls-files', '-u', '-z'], undefined, LISTING);
  if (listed.code !== 0)
    throw new Error(`Git could not check the conflicted paths (exit ${listed.code}).`);
  for (const record of nulPaths(listed.stdout)) {
    const tab = record.indexOf('\t');
    const [mode, , stage] = record.slice(0, tab).split(' ');
    if (tab < 0 || !mode || !stage) throw new Error('Git returned an unreadable conflict entry.');
    if (stage === '1' || mode === '100644' || mode === '100755') continue;
    const raw = record.slice(tab + 1);
    const name = utf8Name(raw) ?? `path with bytes ${Buffer.from(raw, 'latin1').toString('hex')}`;
    const kind = mode === '160000' ? 'submodule' : 'non-regular file';
    return `The agent cannot edit the ${kind} at ${code(JSON.stringify(name))}.`;
  }
  return null;
}

/** The paths still unmerged in `dir`. A failed listing throws with `required: true`, otherwise it
 *  returns null for telemetry callers. Read with `-z`: without
 *  it git quotes a name holding a quote or a non-ASCII byte, and the quoted form names no file. */
export function unmergedPaths(dir: string, required: true): Promise<string[]>;
export function unmergedPaths(dir: string, required?: false): Promise<string[] | null>;
export async function unmergedPaths(dir: string, required = false): Promise<string[] | null> {
  const res = await gitRun(
    dir,
    ['diff', '--name-only', '--diff-filter=U', '-z'],
    undefined,
    LISTING_BUFFER,
  );
  if (res.code === 0) return nulPaths(res.stdout);
  if (required)
    throw new ToolOutputError(`git diff --diff-filter=U failed in ${dir}: ${gitDetail(res)}`);
  return null;
}

// The caller-facing error keeps Git's detail. Its cause can be logged separately
// without including a repository path, ref name or tool output.
export class GitReadError extends Error {
  constructor(
    command: 'rev-parse' | 'merge-base' | 'show-ref',
    readonly code: number,
  ) {
    super(`git ${command} failed (exit ${code})`);
  }
}

export async function revParse(
  dir: string,
  spec: string,
  env?: Record<string, string>,
): Promise<string | null> {
  const res = await gitRun(dir, ['rev-parse', '-q', '--verify', spec], env);
  if (res.code === 0) {
    // A branch or tag named MERGE_HEAD answers that spec too.
    if (spec === 'MERGE_HEAD' && !(await mergeStateHeld(dir))) return null;
    return res.stdout.trim();
  }
  if (res.code === 1) return null;
  if (res.code === GIT_NO_EXIT && res.noExit === 'ENOENT') {
    const { anchor, prefix } = workspaceAnchor(dir);
    if ((await lstatNoFollow(anchor, prefix.replace(/\/$/, ''))) === null) return null;
  }
  throw withToolOutput(
    new Error(`git rev-parse ${spec} failed in ${dir}: ${(res.stderr || res.stdout).trim()}`, {
      cause: new GitReadError('rev-parse', res.code),
    }),
  );
}

export async function isCommitAncestor(
  dir: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (ancestor === descendant) {
    return true;
  }
  const result = await gitRun(dir, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.code === 0) {
    return true;
  }
  if (result.code === 1) {
    return false;
  }
  const failure = new ToolOutputError(
    `Could not check feature ancestry before squash: git merge-base failed: ${gitDetail(result)}`,
  );
  failure.cause = new GitReadError('merge-base', result.code);
  throw failure;
}

/** True while a merge of `ref` is open in `dir`. */
export async function mergeOpenFor(dir: string, ref: string): Promise<boolean> {
  const head = await revParse(dir, 'MERGE_HEAD');
  return head !== null && head === (await revParse(dir, `${ref}^{commit}`));
}

function gitDetail(res: GitRunResult): string {
  return (res.stderr || res.stdout).trim().split('\n').slice(0, 3).join(' ').slice(0, 300);
}

export type MergeOpen =
  { kind: 'merged' } | { kind: 'conflict' } | { kind: 'refused'; detail: string };

/** A journalled claim sync never repeats an incorporated merge, nor aborts its own
 * open conflict on replay. An unrelated operation belongs to its original owner. */
export async function openClaimSync(
  dir: string,
  pinned: string,
  env: Record<string, string>,
): Promise<MergeOpen> {
  const mergeHead = await revParse(dir, 'MERGE_HEAD');
  if (mergeHead && mergeHead !== pinned)
    return { kind: 'refused', detail: 'Another merge is open in the integration worktree' };
  // openMerge also recovers a hand-back interrupted after the commit or MERGE_HEAD.
  // Git leaves an incorporated ref and a matching open conflict unchanged on replay.
  return openMerge(dir, pinned, ['-m', 'Merge released claim base'], env);
}

/** Merge `ref` into the branch checked out in `dir`. A conflict leaves MERGE_HEAD naming `ref`; a
 *  merge git refused (local changes or an untracked file in the way, a ref it cannot resolve) leaves
 *  none, and exits with the same codes a conflict does. */
export async function openMerge(
  dir: string,
  ref: string,
  flags: string[],
  env: Record<string, string>,
): Promise<MergeOpen> {
  const handBack = await handBackPlan(dir);
  const before = handBack ? await revParse(dir, 'HEAD') : null;
  // A worker that died after an earlier attempt's merge commit, before its hand-back, left HEAD
  // on a merge of this ref (or of an earlier position of it): what that merge brought in goes too.
  const priorTheirs = before ? await revParse(dir, `${before}^2`) : null;
  // A ref that does not resolve is left to `git merge`, which refuses it with its own reason.
  const target = priorTheirs !== null ? await revParse(dir, `${ref}^{commit}`) : null;
  let priorMerge = false;
  if (priorTheirs !== null && target !== null) {
    const ancestor = await gitRun(dir, ['merge-base', '--is-ancestor', priorTheirs, target]);
    if (ancestor.code !== 0 && ancestor.code !== 1) {
      throw new ToolOutputError(
        `git merge-base failed in ${dir}: ${(ancestor.stderr || ancestor.stdout).trim()}`,
      );
    }
    priorMerge = ancestor.code === 0;
  }
  const res = await gitRun(dir, ['merge', '--no-ff', '--no-autostash', ...flags, ref], env);
  const opened: MergeOpen =
    res.code === 0
      ? { kind: 'merged' }
      : (await mergeOpenFor(dir, ref))
        ? { kind: 'conflict' }
        : { kind: 'refused', detail: gitDetail(res) };
  if (handBack && before && opened.kind !== 'refused') {
    await handBackWritten(
      handBack,
      dir,
      await differingFrom(dir, priorMerge ? `${before}^1` : before),
    );
  }
  return opened;
}

export type MergeAbort = { ok: true } | { ok: false; blocking: string[]; detail: string };

/** A person's own checkout, mounted from the host: Haive discards nothing there. */
export function isHostCheckout(dir: string): boolean {
  return dir === HOST_REPO_ROOT || dir.startsWith(`${HOST_REPO_ROOT}/`);
}

/** A name as git listed it, read as latin1 to keep its bytes, decoded for a report. */
function shown(name: string): string {
  return Buffer.from(name, 'latin1').toString('utf8');
}

/** A latin1 listing's name decoded, or null when its bytes are not UTF-8. Judged on the bytes:
 *  U+FFFD is also what an undecodable byte reads as, and a valid name can hold it. */
export function utf8Name(name: string): string | null {
  const bytes = Buffer.from(name, 'latin1');
  return isUtf8(bytes) ? bytes.toString('utf8') : null;
}

/** Where git, run as root, writes as root over a tree the sandbox user (`owner`) must write. */
interface HandBack {
  anchor: string;
  prefix: string;
  writer: number;
  owner: { uid: number; gid: number };
}

async function handBackPlan(dir: string): Promise<HandBack | null> {
  const writer = process.getuid?.();
  if (writer !== 0 || isHostCheckout(dir)) return null;
  const { anchor, prefix } = workspaceAnchor(dir);
  const tree = await lstatNoFollow(anchor, prefix.replace(/\/$/, ''), { strict: true });
  if (!tree) return null;
  return { anchor, prefix, writer, owner: { uid: SANDBOX_UID, gid: SANDBOX_GID } };
}

/** Paths that differ from `ref` in the worktree or a pinned target commit. */
async function differingFrom(dir: string, ref: string, tip?: string): Promise<string[]> {
  const res = await gitRun(
    dir,
    ['diff', '--name-only', '-z', '--no-renames', ref, ...(tip ? [tip, '--'] : [])],
    undefined,
    LISTING,
  );
  if (res.code === 0) return nulPaths(res.stdout);
  throw new ToolOutputError(`git diff failed in ${dir}: ${(res.stderr || res.stdout).trim()}`);
}

/** Display-only verification for a refused fast-forward. A failed listing
 * must not replace the original merge error or prevent ownership recovery. */
export async function mergeBlockerPaths(
  dir: string,
  before: string,
  tip: string,
): Promise<ReadonlySet<string>> {
  const paths = new Set<string>();
  const ambiguous = new Set<string>();
  const addCandidate = (name: string) => {
    const newline = name.indexOf('\n');
    if (newline < 0) paths.add(name);
    else ambiguous.add(name.slice(0, newline));
  };
  try {
    for (const raw of await differingFrom(dir, before, tip)) {
      const name = utf8Name(raw);
      if (name === null) continue;
      // Git names the local file or link that stands where an incoming
      // directory goes, so every parent of a changed path is a candidate too.
      for (let end = name.indexOf('/'); end > 0; end = name.indexOf('/', end + 1)) {
        addCandidate(name.slice(0, end));
      }
      addCandidate(name);
    }
  } catch {
    return new Set();
  }
  // Git prints raw newlines. Even a changed path may be the first line
  // of another changed path, so stop at that prefix too.
  for (const prefix of ambiguous) paths.delete(prefix);
  return paths;
}

/** What the set-aside moves out of the checkout, the state record's directories included: the worker writes it, and `restoreKeptMetadata` skips what it no longer owns. */
export function isHaiveProjection(rel: string): boolean {
  return (
    rel === PROJECT_STATE_DIR ||
    rel.startsWith(`${PROJECT_STATE_DIR}/`) ||
    rel === HAIVE_DATA_FILES.plan ||
    rel === HAIVE_DATA_FILES.planMarkdown
  );
}

/** A file the sandbox user must rewrite or a directory it must add to cannot stay root's: each of
 *  `names` and the directories above it that root owns go to the tree's owner. What another user
 *  owns, and every link, stays. A chown moves a file's ctime, which `merge --abort` reads as a
 *  change, so the index is refreshed after. */
async function handBackWritten(
  plan: HandBack,
  dir: string,
  names: readonly string[],
  strict = false,
): Promise<void> {
  const seen = new Set<string>();
  const skipped: string[] = [];
  const kept: string[] = [];
  let changed = false;
  let failure: unknown;
  for (const raw of names) {
    let at = '';
    for (const component of raw.split('/')) {
      const part = utf8Name(component);
      if (part === null) {
        skipped.push(shown(raw));
        break;
      }
      at = at ? `${at}/${part}` : part;
      if (plan.prefix === '' && isHaiveProjection(at)) continue;
      const rel = `${plan.prefix}${at}`;
      if (seen.has(rel)) continue;
      seen.add(rel);
      const entry = await lstatNoFollow(plan.anchor, rel, { strict: true }).catch(
        (err: unknown) => {
          // A refused path (for example beneath a symlink after a directory type change)
          // contains no file we may hand back. Other read failures remain unknown.
          if (isPathContainmentError(err)) return null;
          failure ??= err;
          kept.push(rel);
          return null;
        },
      );
      if (entry === null || entry.kind === 'symlink' || entry.stats.uid !== plan.writer) continue;
      await chownNoFollow(plan.anchor, rel, plan.owner).then(
        () => {
          changed = true;
        },
        (err: unknown) => {
          failure ??= err;
          kept.push(rel);
        },
      );
    }
  }
  if (changed) await gitRun(dir, ['update-index', '-q', '--refresh']);
  if (strict && kept.length > 0) {
    throw Object.assign(
      new Error(`could not hand back to the sandbox user: ${kept.slice(0, 5).join(', ')}`, {
        cause: failure,
      }),
      { code: 'MERGE_HAND_BACK_FAILED' },
    );
  }
  if (kept.length > 0) {
    logger.warn(
      { dir, names: kept.slice(0, 20), count: kept.length, err: failure },
      'paths could not be handed back to the sandbox user',
    );
  }
  if (skipped.length > 0) {
    logger.warn(
      { dir, names: skipped.slice(0, 20), count: skipped.length },
      'names that are not UTF-8 stay owned by the worker after a merge',
    );
  }
}

/** After a fast-forward of `dir` from `before`: what the move wrote goes to the sandbox user, as
 *  `openMerge` does for a merge. `strict` throws on a path it could not hand back. */
export async function handBackAfterMove(
  dir: string,
  before: string,
  strict = false,
  interruptedTip?: string,
): Promise<void> {
  const plan = await handBackPlan(dir);
  if (plan)
    await handBackWritten(plan, dir, await differingFrom(dir, before, interruptedTip), strict);
}

/** git with `names`, as a latin1 listing holds them, in a NUL pathspec file: argv would carry a name
 *  that is not UTF-8 as other bytes. */
async function gitWithPathspecs(
  dir: string,
  args: string[],
  names: string[],
  env: Record<string, string> = {},
): Promise<GitRunResult> {
  const listName = `haive-merge-snapshot-${randomUUID()}`;
  try {
    await writeFileNoFollow(os.tmpdir(), listName, Buffer.from(names.join('\0'), 'latin1'));
    return await gitRun(
      dir,
      [...args, `--pathspec-from-file=${path.join(os.tmpdir(), listName)}`, '--pathspec-file-nul'],
      { ...env, GIT_LITERAL_PATHSPECS: '1' },
    );
  } catch (err) {
    return { stdout: '', stderr: err instanceof Error ? err.message : String(err), code: 1 };
  } finally {
    await removeNoFollow(os.tmpdir(), listName).catch(() => false);
  }
}

/** Paths the merge staged and something edited since, which is what makes `merge --abort` refuse,
 *  as git listed them. */
async function stagedThenEdited(dir: string): Promise<string[] | null> {
  const [staged, edited, unmerged] = await Promise.all([
    gitRun(dir, ['diff', '--cached', '--name-only', '-z'], undefined, LISTING),
    gitRun(dir, ['diff', '--name-only', '-z'], undefined, LISTING),
    gitRun(dir, ['diff', '--name-only', '--diff-filter=U', '-z'], undefined, LISTING),
  ]);
  if (staged.code !== 0 || edited.code !== 0 || unmerged.code !== 0) return null;
  const changed = new Set(nulPaths(edited.stdout));
  const open = new Set(nulPaths(unmerged.stdout));
  return nulPaths(staged.stdout).filter((p) => changed.has(p) && !open.has(p));
}

const PATHSPEC_CHUNK = 100;

/** End the merge open in `dir`, leaving the tree as the merge found it. `merge --abort` refuses once
 *  a file the merge staged is edited (a fixer's edit to a cleanly merged file), so those edits are
 *  put back from the index and the abort is tried again. In a host checkout nothing is put back and
 *  the paths are reported instead. */
export async function abortMerge(dir: string): Promise<MergeAbort> {
  if ((await revParse(dir, 'MERGE_HEAD')) === null) return { ok: true };
  const handBack = await handBackPlan(dir);
  const differing = handBack ? await differingFrom(dir, 'HEAD') : [];
  const aborted = await abortOpenMerge(dir);
  if (handBack) await handBackWritten(handBack, dir, differing);
  return aborted;
}

/** True while MERGE_HEAD exists; git's reason when it could not be read. */
async function stillOpen(dir: string): Promise<boolean | string> {
  try {
    return (await revParse(dir, 'MERGE_HEAD')) !== null;
  } catch (err) {
    return `git could not read MERGE_HEAD after the abort: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function abortOpenMerge(dir: string): Promise<MergeAbort> {
  const first = await gitRun(dir, ['merge', '--abort']);
  const afterFirst = await stillOpen(dir);
  if (afterFirst === false) return { ok: true };
  if (typeof afterFirst === 'string') return { ok: false, blocking: [], detail: afterFirst };
  const blocking = (await stagedThenEdited(dir)) ?? [];
  if (blocking.length === 0 || isHostCheckout(dir)) {
    return { ok: false, blocking: blocking.map(shown), detail: gitDetail(first) };
  }
  const restore = await gitWithPathspecs(dir, ['checkout'], blocking);
  if (restore.code !== 0) {
    return { ok: false, blocking: blocking.map(shown), detail: gitDetail(restore) };
  }
  const second = await gitRun(dir, ['merge', '--abort']);
  const afterSecond = await stillOpen(dir);
  if (afterSecond === false) return { ok: true };
  if (typeof afterSecond === 'string') return { ok: false, blocking: [], detail: afterSecond };
  return {
    ok: false,
    blocking: ((await stagedThenEdited(dir)) ?? blocking).map(shown),
    detail: gitDetail(second),
  };
}

/** Clear the way to open a merge of `ref` in `dir`. A merge open for anything else is a stale
 *  attempt and is aborted, or in a host checkout the person's own, left alone and refused. */
export async function abortOtherMerge(dir: string, ref: string): Promise<MergeAbort> {
  const head = await revParse(dir, 'MERGE_HEAD');
  if (head === null || (await mergeOpenFor(dir, ref))) return { ok: true };
  if (isHostCheckout(dir)) {
    return {
      ok: false,
      blocking: [],
      detail: `a merge of ${head.slice(0, 12)} is already in progress there`,
    };
  }
  return abortMerge(dir);
}

/** One line naming what an abort could not undo, for a halt message. */
export function abortFailureNote(abort: { blocking: string[]; detail: string }): string {
  const shown = abort.blocking.slice(0, 5).map((p) => JSON.stringify(p));
  const more =
    abort.blocking.length > shown.length ? ` and ${abort.blocking.length - shown.length} more` : '';
  const paths =
    shown.length > 0 ? ` (changed after the merge staged them: ${shown.join(', ')}${more})` : '';
  return `The merge could not be aborted${paths}: ${abort.detail.replace(/\.$/, '') || 'git gave no reason'}. It is still open; abort or finish it by hand, then retry.`;
}

/** What a merge dir held when a fixer was sent in: the worktree as one git tree (tracked files and
 *  the untracked ones git does not ignore), what the merge had staged, a blob listing what git
 *  ignored, the paths the fixer was sent to resolve, and the merge it was sent into. */
export interface FixBaseline {
  tree: string;
  index: string;
  ignored: string;
  resolving: string[];
  head: string;
  mergeHead: string;
}

/** A baseline git could not record, kept so the relocation says why it checked nothing. */
export interface FixBaselineUnavailable {
  unavailable: string;
}

type TreeResult = { tree: string } | { error: string };

/** A listing names every path it covers, so on a large merge it outgrows execFile's 1 MiB default. */
const LISTING_BUFFER = { maxBuffer: 64 * 1024 * 1024 } as const;
/** Listings name every file, and latin1 keeps each byte of a name as one character, so a name that
 *  is not UTF-8 compares and is written back as it was read. */
const LISTING = { ...LISTING_BUFFER, encoding: 'latin1' } as const;

/** True when `p`, or a directory holding it, is one of `entries`. */
function covered(entries: ReadonlySet<string>, p: string): boolean {
  const rel = p.replace(/\/$/, '');
  if (entries.has(rel)) return true;
  for (let i = rel.indexOf('/'); i !== -1; i = rel.indexOf('/', i + 1)) {
    if (entries.has(rel.slice(0, i))) return true;
  }
  return false;
}

/** What git ignores in the worktree, kept as a blob so the baseline stays a few object ids.
 *  `--ignored=matching` names a directory only when a rule ignores the directory itself, and git
 *  cannot re-include anything under one, so a file created there later was ignored too. */
async function recordIgnored(dir: string): Promise<{ blob: string } | { error: string }> {
  const listed = await gitRun(
    dir,
    [
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '-z',
      '--ignored=matching',
      '--untracked-files=normal',
      '--no-renames',
      '--ignore-submodules=all',
    ],
    undefined,
    LISTING,
  );
  if (listed.code !== 0) return { error: gitDetail(listed) };
  const entries = listed.stdout
    .split('\0')
    .filter((e) => e.startsWith('!! '))
    .map((e) => e.slice(3));
  const name = `haive-merge-snapshot-${randomUUID()}`;
  try {
    await writeFileNoFollow(os.tmpdir(), name, Buffer.from(entries.join('\0'), 'latin1'));
    const blob = await gitRun(dir, [
      'hash-object',
      '-w',
      '--no-filters',
      '--',
      path.join(os.tmpdir(), name),
    ]);
    return blob.code === 0 ? { blob: blob.stdout.trim() } : { error: gitDetail(blob) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    await removeNoFollow(os.tmpdir(), name).catch(() => false);
  }
}

async function readIgnored(dir: string, blob: string): Promise<Set<string> | { error: string }> {
  const res = await gitRun(dir, ['cat-file', 'blob', blob], undefined, LISTING);
  if (res.code !== 0) return { error: gitDetail(res) };
  return new Set(
    res.stdout
      .split('\0')
      .filter((e) => e !== '')
      .map((e) => e.replace(/\/$/, '')),
  );
}

/** Where the globs the sandbox masks with come from. Read at each snapshot, so a file created since
 *  the baseline is judged too. */
export type SecretMaskSource = () => Promise<SecretMaskPolicy | null>;

async function readMaskPolicy(
  source: SecretMaskSource,
): Promise<{ policy: SecretMaskPolicy | null } | { error: string }> {
  try {
    return { policy: await source() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

type RawBytes = { args: string[]; env: Record<string, string> };

/** Attributes read from the empty tree, no autocrlf and file modes honoured, so a snapshot stores
 *  a file as it is and a restore writes it back as it was: a clean filter or a line-ending
 *  conversion would record other bytes than the fixer found, and `core.fileMode=false` would hide
 *  a chmod. GIT_ATTR_SOURCE needs git 2.40; an older git applies the attributes as before. */
async function rawBytes(dir: string): Promise<RawBytes | { error: string }> {
  const empty = await gitRun(dir, ['hash-object', '-t', 'tree', '/dev/null']);
  if (empty.code !== 0) return { error: gitDetail(empty) };
  return {
    args: ['-c', 'core.autocrlf=false', '-c', 'core.fileMode=true'],
    env: { GIT_ATTR_SOURCE: empty.stdout.trim() },
  };
}

/** The worktree as one git tree, untracked files included and ignored ones left out. Built in a
 *  scratch index, since the merge's own index holds the conflict. An untracked file the sandbox
 *  masks is left out too: at a same-branch root the fixer's sandbox holds `.git`, and could read a
 *  masked file back from the blob a snapshot wrote. Read against a baseline, every path the
 *  baseline holds is read as it stands, whatever the ignore rules say now, and a file new since
 *  counts only when git ignored it neither then nor now: a fixer's `.gitignore` edit turns no
 *  ignored file into a new one and hides no recorded one. */
async function snapshotTree(
  dir: string,
  opts: {
    raw: RawBytes;
    secrets: SecretMaskPolicy | null;
    since?: { tree: string; ignored: ReadonlySet<string> };
  },
): Promise<TreeResult> {
  const { raw, secrets, since } = opts;
  const name = `haive-merge-snapshot-${randomUUID()}`;
  const env = { GIT_INDEX_FILE: path.join(os.tmpdir(), name) };
  try {
    const read = await gitRun(dir, ['read-tree', since?.tree ?? 'HEAD'], env);
    if (read.code !== 0) return { error: gitDetail(read) };
    const update = await gitRun(dir, [...raw.args, 'add', '-u'], { ...env, ...raw.env });
    if (update.code !== 0) return { error: gitDetail(update) };
    const others = await gitRun(dir, ['ls-files', '-z', '-o', '--exclude-standard'], env, LISTING);
    if (others.code !== 0) return { error: gitDetail(others) };
    const listed = others.stdout
      .split('\0')
      .filter((p) => p !== '' && !(since && covered(since.ignored, p)));
    const denied = new Set(
      secrets ? listed.filter((p) => secretMaskDeniesPath(secrets, shown(p))) : [],
    );
    if (denied.size > 0) {
      // The sandbox masks only what the merge's own index does not track, a file it added included.
      const tracked = await gitRun(dir, ['ls-files', '-z'], undefined, LISTING);
      if (tracked.code !== 0) return { error: gitDetail(tracked) };
      for (const p of nulPaths(tracked.stdout)) denied.delete(p);
    }
    const added = listed.filter((p) => !denied.has(p));
    if (added.length > 0) {
      const res = await gitWithPathspecs(dir, [...raw.args, 'add'], added, { ...env, ...raw.env });
      if (res.code !== 0) return { error: gitDetail(res) };
    }
    const tree = await gitRun(dir, ['write-tree'], env);
    return tree.code === 0 ? { tree: tree.stdout.trim() } : { error: gitDetail(tree) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    await removeNoFollow(os.tmpdir(), name).catch(() => false);
  }
}

/** What the merge staged, as one tree: HEAD with the index's resolved changes applied and the
 *  conflicted paths left as HEAD has them. Built from the changes alone, so it costs what the merge
 *  changed rather than what the repository holds. */
async function stagedTree(dir: string): Promise<TreeResult> {
  const changes = await gitRun(
    dir,
    ['diff-index', '--cached', '-z', '--no-renames', 'HEAD'],
    undefined,
    LISTING,
  );
  if (changes.code !== 0) return { error: gitDetail(changes) };
  const name = `haive-merge-snapshot-${randomUUID()}`;
  const env = { GIT_INDEX_FILE: path.join(os.tmpdir(), name) };
  try {
    const read = await gitRun(dir, ['read-tree', 'HEAD'], env);
    if (read.code !== 0) return { error: gitDetail(read) };
    // On stdin so each name keeps its bytes; mode 0 removes. Removals first: a directory/file
    // conflict replaces HEAD's `foo` with `foo/bar`, refused while `foo` stands.
    const records = rawChanges(changes.stdout)
      .filter((c) => c.status !== 'U')
      .sort((a, b) => Number(b.status === 'D') - Number(a.status === 'D'))
      .map((c) => `${c.dstMode} ${c.dstSha}\t${c.path}\0`);
    if (records.length > 0) {
      const res = await gitRun(dir, ['update-index', '--add', '-z', '--index-info'], env, {
        input: Buffer.from(records.join(''), 'latin1'),
      });
      if (res.code !== 0) return { error: gitDetail(res) };
    }
    const tree = await gitRun(dir, ['write-tree'], env);
    return tree.code === 0 ? { tree: tree.stdout.trim() } : { error: gitDetail(tree) };
  } finally {
    await removeNoFollow(os.tmpdir(), name).catch(() => false);
  }
}

/** The paths a fixer is sent to resolve: those git left unmerged, and for a directory/file conflict
 *  the path the file was moved away from. git gives the file a name of its own, reports only that
 *  and stages the directory side, so keeping the file means deleting the directory and putting the
 *  file back at its path. The partner is found by content, never by the name git chose: the same
 *  blob stands beside the moved file on its side, where the other side holds a directory, and its
 *  side changed it since the merge base: git takes the directory cleanly where it did not. */
async function resolvingPaths(dir: string, unmerged: string[]): Promise<string[]> {
  if (unmerged.length === 0) return [];
  const listed = await gitRun(dir, ['ls-files', '-u', '-z'], undefined, LISTING_BUFFER);
  if (listed.code !== 0)
    throw new ToolOutputError(`git ls-files failed in ${dir}: ${gitDetail(listed)}`);
  const stages = new Map<string, Map<string, string>>();
  for (const record of listed.stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [, sha = '', stage = ''] = record.slice(0, tab).split(' ');
    const p = record.slice(tab + 1);
    stages.set(p, (stages.get(p) ?? new Map()).set(stage, sha));
  }
  const partners = new Set<string>();
  let base: string | null | undefined;
  for (const [p, byStage] of stages) {
    for (const [stage, side, other] of [
      ['2', 'HEAD', 'MERGE_HEAD'],
      ['3', 'MERGE_HEAD', 'HEAD'],
    ] as const) {
      const blob = byStage.get(stage);
      if (!blob || byStage.has(stage === '2' ? '3' : '2')) continue;
      const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '';
      const siblings = await gitRun(
        dir,
        ['ls-tree', '-z', side, ...(parent ? ['--', parent] : [])],
        { GIT_LITERAL_PATHSPECS: '1' },
        LISTING_BUFFER,
      );
      if (siblings.code !== 0)
        throw new ToolOutputError(`git ls-tree failed in ${dir}: ${gitDetail(siblings)}`);
      for (const entry of siblings.stdout.split('\0')) {
        const tab = entry.indexOf('\t');
        if (tab === -1) continue;
        const [, type, object] = entry.slice(0, tab).split(' ');
        const sibling = entry.slice(tab + 1);
        if (sibling === p || type !== 'blob' || object !== blob) continue;
        if (base === undefined) {
          const found = await gitRun(dir, ['merge-base', 'HEAD', 'MERGE_HEAD']);
          if (found.code !== 0 && found.code !== 1)
            throw new ToolOutputError(`git merge-base failed in ${dir}: ${gitDetail(found)}`);
          base = found.code === 0 ? found.stdout.trim() : null;
        }
        if (base !== null) {
          const was = await revParse(dir, `${base}:${sibling}`);
          if (was === object) continue;
        }
        const otherObject = await revParse(dir, `${other}:${sibling}`);
        if (otherObject === null) continue;
        const kind = await gitRun(dir, ['cat-file', '-t', otherObject]);
        if (kind.code !== 0)
          throw new ToolOutputError(`git cat-file failed in ${dir}: ${gitDetail(kind)}`);
        if (kind.stdout.trim() === 'tree') partners.add(sibling);
      }
    }
  }
  return [...new Set([...unmerged, ...partners])];
}

/** Record the tree before a fixer is sent into it, so what the fixer changes outside the conflict
 *  can be told from the merge and from what stood there already. Null for a person's own checkout,
 *  which the sandbox mounts read-only. What git could not record is kept as its reason, so the
 *  relocation reports it rather than reading the fixer's changes as none. */
export async function captureFixBaseline(
  dir: string,
  secrets: SecretMaskSource,
): Promise<FixBaseline | FixBaselineUnavailable | null> {
  if (isHostCheckout(dir)) return null;
  // `.haive/` holds other tasks' worktrees and earlier leftovers; excluded, no snapshot reads them.
  await ensureGitExcludeEntry(workspaceAnchor(dir).anchor).catch(() => undefined);
  let read;
  try {
    read = await Promise.all([
      revParse(dir, 'HEAD'),
      revParse(dir, 'MERGE_HEAD'),
      unmergedPaths(dir),
    ]);
  } catch (err) {
    return { unavailable: err instanceof Error ? err.message : String(err) };
  }
  const [head, mergeHead, unmerged] = read;
  let resolving: string[] | null;
  try {
    resolving = unmerged === null ? null : await resolvingPaths(dir, unmerged);
  } catch (err) {
    return { unavailable: err instanceof Error ? err.message : String(err) };
  }
  if (head === null || mergeHead === null || resolving === null) {
    return { unavailable: 'git could not read the merge' };
  }
  const masked = await readMaskPolicy(secrets);
  if ('error' in masked) {
    return { unavailable: `the secret mask could not be read: ${masked.error}` };
  }
  const raw = await rawBytes(dir);
  if ('error' in raw) return { unavailable: `git could not record the tree: ${raw.error}` };
  const tree = await snapshotTree(dir, { raw, secrets: masked.policy });
  if ('error' in tree) return { unavailable: `git could not record the tree: ${tree.error}` };
  const ignored = await recordIgnored(dir);
  if ('error' in ignored) {
    return { unavailable: `git could not record the ignored files: ${ignored.error}` };
  }
  const index = await stagedTree(dir);
  if ('error' in index) return { unavailable: `git could not record the index: ${index.error}` };
  return { tree: tree.tree, index: index.tree, ignored: ignored.blob, resolving, head, mergeHead };
}

export interface FixerLeftovers {
  /** The attempt's folder, relative to the repository root. */
  folder: string;
  moved: string[];
  /** Paths that could not be moved or fully restored, with why, and a link's target, which is all a link holds. */
  left: { path: string; reason: string; target?: string }[];
  /** Index entries the fixer staged outside the conflict, put back as the merge had them, with the
   *  blob each held (null for a staged deletion). */
  unstaged: { path: string; blob: string | null }[];
  /** Files deleted outside the conflict and put back, so a deletion is reported like any change. */
  restored: string[];
  /** Set when git could not say what the fixer changed, so part or all of it went unchecked. */
  unchecked?: string;
  /** Set when the index could not be read or what the fixer staged could not be taken out of it:
   *  the commit takes the whole index, so the merge must not be committed. */
  indexHeld?: string;
  /** The repository root `folder` is relative to. */
  root: string;
  /** Earlier attempts of the task whose manifest was never marked reported: a relocation a restart
   *  cut short, or one whose event was never written. */
  interrupted: string[];
}

export const MERGE_LEFTOVERS_DIR = '.haive/merge-leftovers';
const FIXER_MERGE_CLOSED = 'the merge it was sent into is no longer open';
/** Left beside an attempt's manifest once its event is written. */
const REPORTED_MARK = 'reported';
const GITLINK_MODE = '160000';
const NULL_SHA = /^0+$/;

/** Haive's own directories, which other writers keep: a relocation never touches them. */
function haiveOwned(p: string): boolean {
  return (
    p === '.haive' || p === '.haive-data' || p.startsWith('.haive/') || p.startsWith('.haive-data/')
  );
}

/** `diff-tree` / `diff-index` `-z` raw records; `--no-renames` keeps each to one path. */
function rawChanges(
  out: string,
): { srcMode: string; dstMode: string; dstSha: string; status: string; path: string }[] {
  const parts = out.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < parts.length && parts[i]!.startsWith(':'); i += 2) {
    const [srcMode = '', dstMode = '', , dstSha = '', status = ''] = parts[i]!.slice(1).split(' ');
    changes.push({ srcMode, dstMode, dstSha, status: status.charAt(0), path: parts[i + 1]! });
  }
  return changes;
}

/** The mode for a file git put back: git writes its default, so the file it replaced says how tight
 *  it was, and the executable bits follow what git wrote wherever reading is allowed. */
function putBackMode(replaced: number, written: number): number {
  const rw = replaced & written & 0o666;
  return rw | (((rw & 0o444) >> 2) & written & 0o111);
}

/** The directories a restore of `paths` will create: their parents that are missing now. */
async function missingParents(anchor: string, prefix: string, paths: string[]): Promise<string[]> {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      if (seen.has(parent)) continue;
      seen.add(parent);
      if (
        (await lstatNoFollow(anchor, `${prefix}${parent}`, { rethrow: RESOURCE_LIMITS }).catch(
          () => {
            // Unknown is not missing: never hand back a parent we did not create. This can
            // run after files moved, while their original modes still live only in memory.
            return undefined;
          },
        )) === null
      ) {
        missing.push(parent);
      }
    }
  }
  return missing;
}

/** A path left where it is, with the target of a link, since a scratch worktree removed later takes
 *  the link with it. */
async function leftEntry(
  anchor: string,
  prefix: string,
  p: string,
  reason: string,
): Promise<FixerLeftovers['left'][number]> {
  const target = await readLinkNoFollow(anchor, `${prefix}${p}`).catch(() => null);
  return target === null ? { path: p, reason } : { path: p, reason, target };
}

/** The paths not to put back, with why: a directory now stands there that still holds something
 *  (git replaces such a directory with the file and takes what is in it along), or the path could
 *  not be read. */
async function occupiedDirectories(
  anchor: string,
  prefix: string,
  paths: string[],
): Promise<Map<string, string>> {
  const occupied = new Map<string, string>();
  const standing = 'not put back: a directory stands in its place, holding what could not be moved';
  for (const p of paths) {
    const entry = await lstatNoFollow(anchor, `${prefix}${p}`, { rethrow: RESOURCE_LIMITS }).catch(
      (err: unknown) => {
        // Once files moved we must finish reapplying their modes. An unread path cannot
        // authorize restoring over whatever may still stand there.
        if (isResourceLimitError(err)) occupied.set(p, 'not put back: its path could not be read');
        return null;
      },
    );
    if (entry?.kind !== 'directory') continue;
    const inside = await readdirNoFollow(anchor, `${prefix}${p}`).catch(() => null);
    if (inside === null || inside.length > 0) occupied.set(p, standing);
  }
  return occupied;
}

/** git writes what it puts back as this process, where the sandbox user owned what stood there: the
 *  restored files, and the directories git created for them, go back to the tree's owner. A
 *  directory that already stood keeps its own. As in handBackWritten, a restored link stays
 *  as Git wrote it. The regular file it replaced may have left a saved mode for that path. */
async function giveBack(
  anchor: string,
  prefix: string,
  entries: string[],
  owner: { uid: number; gid: number },
  left: FixerLeftovers['left'],
): Promise<void> {
  for (const e of entries) {
    try {
      const rel = `${prefix}${e}`;
      if ((await lstatNoFollow(anchor, rel))?.kind === 'symlink') continue;
      await chownNoFollow(anchor, rel, owner);
    } catch {
      left.push({ path: e, reason: 'owner not restored' });
    }
  }
}

/** The folders of the task's attempts whose manifest stands without the mark its event leaves. */
async function unreportedAttempts(root: string, taskFolders: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const taskFolder of taskFolders) {
    const entries = (await readdirNoFollow(root, taskFolder).catch(() => null)) ?? [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folder = `${taskFolder}/${entry.name}`;
      const mark = await lstatNoFollow(root, `${folder}/${REPORTED_MARK}`).catch(() => undefined);
      if (mark !== null) continue;
      const text = await readTextNoFollow(root, `${folder}/manifest.json`, {
        maxBytes: LISTING_BUFFER.maxBuffer,
      }).catch(() => null);
      if (text !== null && journaled(text)) found.push(folder);
    }
  }
  return found.sort();
}

function journaled(text: string): boolean {
  try {
    return (JSON.parse(text) as { journal?: unknown }).journal === true;
  } catch {
    return false;
  }
}

/** Take the named index entries back to `source` as git listed them, byte for byte, so a name that
 *  is not UTF-8 is unstaged too. Null once they are, else git's reason. */
async function unstageExactly(
  dir: string,
  source: string,
  names: string[],
): Promise<string | null> {
  let failure: string | null = null;
  // Another git process holding the index lock for a moment fails one attempt, not the merge.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((wake) => setTimeout(wake, 250));
    const res = await gitWithPathspecs(dir, ['restore', '--staged', `--source=${source}`], names);
    if (res.code === 0) return null;
    failure = gitDetail(res);
  }
  return failure;
}

/** Why the merge was not committed when its index still held what a fixer staged. */
export function fixerIndexHeldNote(reason: string): string {
  return `A merge fixer staged changes outside the conflicted files, and they could not be taken back out of the index (${reason}), so nothing was committed; retry once the index is free.`;
}

/** What the fixer changed in the tree since `baseline`, or why git could not say. */
async function changesSince(
  dir: string,
  baseline: FixBaseline,
  secrets: SecretMaskSource,
): Promise<
  { raw: RawBytes; after: string; changes: ReturnType<typeof rawChanges> } | { error: string }
> {
  const masked = await readMaskPolicy(secrets);
  if ('error' in masked) return { error: `the secret mask could not be read: ${masked.error}` };
  const raw = await rawBytes(dir);
  if ('error' in raw) return { error: `git could not read the tree: ${raw.error}` };
  const ignored = await readIgnored(dir, baseline.ignored);
  if ('error' in ignored) {
    return { error: `git could not read what it ignored before it ran: ${ignored.error}` };
  }
  const after = await snapshotTree(dir, {
    raw,
    secrets: masked.policy,
    since: { tree: baseline.tree, ignored },
  });
  if ('error' in after) return { error: `git could not read the tree: ${after.error}` };
  if (after.tree === baseline.tree) return { raw, after: after.tree, changes: [] };
  const diff = await gitRun(
    dir,
    ['diff-tree', '-r', '-z', '--no-renames', baseline.tree, after.tree],
    undefined,
    LISTING,
  );
  if (diff.code !== 0) return { error: gitDetail(diff) };
  return { raw, after: after.tree, changes: rawChanges(diff.stdout) };
}

/** Move what a fixer changed outside the paths it was sent to resolve out of `dir`, into
 *  `<folder>/files/`, and put those paths back as the baseline had them, so neither the next fixer
 *  nor the merge commit inherits them. A path that cannot be moved (a link, a name git could not
 *  decode) stays in the tree and is reported. What the fixer staged outside those paths is put back
 *  in the index too, since the commit takes the whole index. The index is refreshed afterwards,
 *  since git rewrites the files and `merge --abort` refuses an entry whose stat data no longer
 *  matches. */
export async function relocateFixerChanges(
  dir: string,
  baseline: FixBaseline | FixBaselineUnavailable | null | undefined,
  run: { taskId: string; runId: string; ownerTaskId?: string },
  secrets: SecretMaskSource,
): Promise<FixerLeftovers | null> {
  if (isHostCheckout(dir)) return null;
  const { anchor: root, prefix } = workspaceAnchor(dir);
  const taskFolder = `${MERGE_LEFTOVERS_DIR}/${run.taskId}`;
  // A task that took over another's merge also reports what that task's relocations never did.
  const interrupted = await unreportedAttempts(root, [
    taskFolder,
    ...(run.ownerTaskId && run.ownerTaskId !== run.taskId
      ? [`${MERGE_LEFTOVERS_DIR}/${run.ownerTaskId}`]
      : []),
  ]);
  const base = `${taskFolder}/${run.runId}`;
  if (!baseline) {
    return interrupted.length === 0
      ? null
      : { folder: base, moved: [], left: [], unstaged: [], restored: [], root, interrupted };
  }
  // A retry of one run keeps the attempt before it, reported or not.
  const folder =
    (await lstatNoFollow(root, `${base}/manifest.json`, { rethrow: RESOURCE_LIMITS }).catch(
      (err: unknown) => {
        if (isResourceLimitError(err)) throw err;
        return undefined;
      },
    )) === null
      ? base
      : `${base}-${randomUUID().slice(0, 8)}`;
  const nothingChecked = (reason: string): FixerLeftovers => ({
    folder,
    moved: [],
    left: [],
    unstaged: [],
    restored: [],
    unchecked: reason,
    root,
    interrupted,
  });
  if ('unavailable' in baseline) {
    return nothingChecked(`nothing was recorded before it ran (${baseline.unavailable})`);
  }
  // Once the merge was finished or aborted by hand the baseline no longer describes the tree, and
  // putting its paths back would write merged files into a tree with no merge open.
  if (
    (await revParse(dir, 'HEAD')) !== baseline.head ||
    (await revParse(dir, 'MERGE_HEAD')) !== baseline.mergeHead
  ) {
    return nothingChecked(FIXER_MERGE_CLOSED);
  }
  // No files have moved yet: an unknown owner must stop here, before a restore can create
  // worker-owned files that the sandbox cannot edit. Reads after a move remain conservative.
  const ownerUnreadable = (cause?: unknown) =>
    Object.assign(
      new Error('the merge directory owner could not be read; no fixer changes were moved', {
        cause,
      }),
      { code: 'MERGE_OWNER_UNREADABLE' },
    );
  const tree = await lstatNoFollow(root, prefix.replace(/\/$/, ''), { strict: true }).catch(
    (err: unknown) => {
      throw ownerUnreadable(err);
    },
  );
  if (!tree) throw ownerUnreadable();
  const owner = { uid: tree.stats.uid, gid: tree.stats.gid };
  const resolving = new Set(baseline.resolving);
  const outside = (c: { srcMode: string; dstMode: string; path: string }): boolean =>
    !covered(resolving, c.path) &&
    !haiveOwned(c.path) &&
    c.srcMode !== GITLINK_MODE &&
    c.dstMode !== GITLINK_MODE;
  const left: FixerLeftovers['left'] = [];
  const toMove: { path: string; status: string }[] = [];
  const outsideChanges = (
    changes: ReturnType<typeof rawChanges>,
    seen: ReadonlySet<string>,
  ): { path: string; status: string }[] => {
    const found: { path: string; status: string }[] = [];
    for (const c of changes) {
      const name = utf8Name(c.path);
      const p = name ?? shown(c.path);
      if (!outside({ ...c, path: p }) || seen.has(p)) continue;
      if (name === null) {
        left.push({ path: p, reason: 'its name is not UTF-8' });
        continue;
      }
      found.push({ path: name, status: c.status });
    }
    return found;
  };
  // A tree that cannot be read still has its index put back: the commit takes the whole index.
  const changed = await changesSince(dir, baseline, secrets);
  let treeUnchecked = 'error' in changed ? changed.error : undefined;
  if (!('error' in changed)) toMove.push(...outsideChanges(changed.changes, new Set()));
  const toUnstage: { name: string; path: string; blob: string | null }[] = [];
  let indexUnchecked: string | undefined;
  const staged = await gitRun(
    dir,
    ['diff-index', '--cached', '-z', '--no-renames', baseline.index],
    undefined,
    LISTING,
  );
  if (staged.code !== 0) {
    indexUnchecked = `git could not read the index: ${gitDetail(staged)}`;
  } else {
    for (const c of rawChanges(staged.stdout)) {
      const decoded = shown(c.path);
      // Haive's own paths and gitlinks stay in the tree, but `commit` takes the whole index.
      if (c.status === 'U' || covered(resolving, decoded)) continue;
      toUnstage.push({
        name: c.path,
        path: decoded,
        blob: NULL_SHA.test(c.dstSha) ? null : c.dstSha,
      });
    }
  }
  const manifestAt = `${folder}/manifest.json`;
  const record = {
    dir: prefix.replace(/\/$/, '') || '.',
    baseline: baseline.tree,
    after: 'error' in changed ? null : changed.after,
  };
  const intent = {
    journal: true,
    complete: false,
    ...record,
    moving: toMove.map((c) => c.path),
    unstaging: toUnstage.map(({ path, blob }) => ({ path, blob })),
  };
  if (toMove.length > 0 || toUnstage.length > 0) {
    // Written before anything moves, so a restart part-way leaves what the next relocation reports.
    try {
      await writeFileNoFollow(root, manifestAt, `${JSON.stringify(intent, null, 2)}\n`, {
        createParents: true,
        owner,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        ...nothingChecked(`its leftovers could not be recorded: ${reason}`),
        ...(toUnstage.length > 0 ? { indexHeld: reason } : {}),
      };
    }
  }
  const moved: string[] = [];
  const restore: string[] = [];
  const deleted = new Set<string>();
  const replacedModes = new Map<string, number>();
  for (const c of toMove) {
    if (c.status !== 'D') {
      const was = await lstatNoFollow(root, `${prefix}${c.path}`, {
        rethrow: RESOURCE_LIMITS,
      }).catch((err: unknown) => {
        if (isResourceLimitError(err)) return undefined;
        return null;
      });
      if (was === undefined) {
        left.push({
          path: c.path,
          reason: 'its mode could not be read, so it was left in place',
        });
        continue;
      }
      try {
        await renameNoFollow(root, `${prefix}${c.path}`, `${folder}/files/${c.path}`, {
          noReplace: true,
          createParents: true,
          owner,
        });
        moved.push(c.path);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        left.push(await leftEntry(root, prefix, c.path, reason));
        continue;
      }
      if (was?.kind === 'file') replacedModes.set(c.path, was.stats.mode);
    }
    if (c.status === 'D') deleted.add(c.path);
    if (c.status !== 'A') restore.push(c.path);
  }
  const occupied = await occupiedDirectories(root, prefix, restore);
  for (const [p, reason] of occupied) left.push({ path: p, reason });
  const putBack = restore.filter((p) => !occupied.has(p));
  const restored: string[] = [];
  if (!('error' in changed)) {
    const { raw } = changed;
    for (let i = 0; i < putBack.length; i += PATHSPEC_CHUNK) {
      const chunk = putBack.slice(i, i + PATHSPEC_CHUNK);
      const created = await missingParents(root, prefix, chunk);
      const res = await gitRun(
        dir,
        [...raw.args, 'restore', `--source=${baseline.tree}`, '--worktree', '--', ...chunk],
        { ...raw.env, GIT_LITERAL_PATHSPECS: '1' },
      );
      if (res.code !== 0) {
        for (const p of chunk) left.push({ path: p, reason: `not put back: ${gitDetail(res)}` });
        continue;
      }
      restored.push(...chunk.filter((p) => deleted.has(p)));
      await giveBack(root, prefix, [...created, ...chunk], owner, left);
      for (const p of chunk) {
        const was = replacedModes.get(p);
        if (was === undefined) continue;
        try {
          const rel = `${prefix}${p}`;
          if ((await lstatNoFollow(root, rel))?.kind === 'symlink') continue;
          await chmodNoFollow(root, rel, (now) => putBackMode(was, now));
        } catch {
          left.push({ path: p, reason: 'mode not restored' });
        }
      }
    }
  }
  // A file the fixer's own rule hid shows once the rule file is back, and was never listed.
  if (!('error' in changed) && toMove.some((c) => path.posix.basename(c.path) === '.gitignore')) {
    const again = await changesSince(dir, baseline, secrets);
    if ('error' in again) {
      treeUnchecked = `${treeUnchecked ? `${treeUnchecked}; ` : ''}${again.error}`;
    } else {
      const seen = new Set([...toMove.map((c) => c.path), ...left.map((l) => l.path)]);
      const late = outsideChanges(again.changes, seen).filter((c) => c.status === 'A');
      const more = { ...intent, moving: [...intent.moving, ...late.map((c) => c.path)] };
      const unrecorded =
        late.length === 0
          ? null
          : await writeFileNoFollow(root, manifestAt, `${JSON.stringify(more, null, 2)}\n`, {
              createParents: true,
              owner,
            }).then(
              () => null,
              (err: unknown) => (err instanceof Error ? err.message : String(err)),
            );
      for (const c of late) {
        if (unrecorded !== null) {
          left.push({ path: c.path, reason: `its leftovers could not be recorded: ${unrecorded}` });
          continue;
        }
        try {
          await renameNoFollow(root, `${prefix}${c.path}`, `${folder}/files/${c.path}`, {
            noReplace: true,
            createParents: true,
            owner,
          });
          moved.push(c.path);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          left.push(await leftEntry(root, prefix, c.path, reason));
        }
      }
    }
  }
  const unstaged: FixerLeftovers['unstaged'] = [];
  let indexHeld = indexUnchecked;
  if (toUnstage.length > 0) {
    const failure = await unstageExactly(
      dir,
      baseline.index,
      toUnstage.map((u) => u.name),
    );
    if (failure !== null) indexHeld = failure;
    for (const { path: p, blob } of toUnstage) {
      if (failure === null) unstaged.push({ path: p, blob });
      else left.push({ path: p, reason: `still staged: ${failure}` });
    }
  }
  if (putBack.length > 0 || unstaged.length > 0) {
    await gitRun(dir, ['update-index', '-q', '--refresh']);
  }
  const unchecked = [treeUnchecked, indexUnchecked].filter(Boolean).join('; ') || undefined;
  const own =
    moved.length > 0 ||
    restored.length > 0 ||
    left.length > 0 ||
    unstaged.length > 0 ||
    unchecked !== undefined;
  if (!own && interrupted.length === 0) return null;
  if (own) {
    const manifest = { journal: true, complete: true, ...record, moved, restored, left, unstaged };
    await writeFileNoFollow(root, manifestAt, `${JSON.stringify(manifest, null, 2)}\n`, {
      createParents: true,
      owner,
    }).catch(() => undefined);
  }
  return {
    folder,
    moved,
    left,
    unstaged,
    restored,
    ...(unchecked ? { unchecked } : {}),
    ...(indexHeld ? { indexHeld } : {}),
    root,
    interrupted,
  };
}

/** One event per relocation, so every attempt's leftovers stay findable from the Activity tab. */
export async function recordFixerLeftovers(
  db: Database | DbTx,
  taskId: string,
  taskStepId: string | null,
  branch: string,
  leftovers: FixerLeftovers,
  afterCommit?: (markReported: () => Promise<void>) => void,
): Promise<void> {
  await db.insert(schema.taskEvents).values({
    taskId,
    taskStepId,
    eventType: 'merge.fixer_leftovers',
    payload: {
      branch,
      folder: leftovers.folder,
      moved: leftovers.moved.slice(0, 50),
      movedCount: leftovers.moved.length,
      left: leftovers.left.slice(0, 20),
      leftCount: leftovers.left.length,
      unstaged: leftovers.unstaged.slice(0, 50),
      unstagedCount: leftovers.unstaged.length,
      restored: leftovers.restored.slice(0, 50),
      restoredCount: leftovers.restored.length,
      interrupted: leftovers.interrupted.slice(0, 20),
      interruptedCount: leftovers.interrupted.length,
      ...(leftovers.unchecked ? { unchecked: leftovers.unchecked } : {}),
    },
  });
  const markReported = async () => {
    for (const folder of [leftovers.folder, ...leftovers.interrupted]) {
      await writeFileNoFollow(leftovers.root, `${folder}/${REPORTED_MARK}`, '', {
        mode: 'create-exclusive',
      }).catch(() => undefined);
    }
  };
  if (afterCommit) afterCommit(markReported);
  else await markReported();
}

export function uncheckedFixerWarning(reason = FIXER_MERGE_CLOSED): string {
  return `Could not check what a merge fixer changed outside the conflicted files: ${codeLine(reason)}.`;
}

/** The step's warning. It names the task's folder rather than one attempt's, since every attempt
 *  adds its own. */
export function fixerLeftoversWarning(taskId: string, leftovers: FixerLeftovers): string {
  const shown = leftovers.interrupted.slice(0, 3).map(code).join(', ');
  const more = leftovers.interrupted.length - 3;
  const interrupted =
    leftovers.interrupted.length > 0
      ? `An earlier move of a fixer's changes for this task stopped before it was reported; the manifest.json in ${shown}${more > 0 ? ` and ${more} more` : ''} names what it moved.`
      : '';
  if (leftovers.unchecked) {
    return [uncheckedFixerWarning(leftovers.unchecked), interrupted].filter(Boolean).join(' ');
  }
  const folder = code(`${MERGE_LEFTOVERS_DIR}/${taskId}/`);
  const notes: string[] = interrupted ? [interrupted] : [];
  if (leftovers.moved.length > 0 || leftovers.left.length > 0) {
    notes.push(
      `A merge fixer changed files outside the conflicted ones, and none of them was committed. Each attempt has a folder under ${folder} for the files moved aside. Its manifest.json lists any paths it could not move or fully restore, including failures to restore ownership or permissions and the targets of links.`,
    );
  }
  if (leftovers.restored.length > 0) {
    notes.push(
      `A merge fixer deleted files outside the conflicted ones, and they were put back; the manifest.json in ${folder} names each.`,
    );
  }
  if (leftovers.unstaged.length > 0) {
    notes.push(
      `A merge fixer staged changes outside the conflicted files, and they were taken back out of the index before the commit; the manifest.json in ${folder} names each blob it had staged.`,
    );
  }
  return notes.join(' ');
}

export const HAIVE_OWN_FILES_REVIEW_LINE =
  'Leave `.haive-data/plan.json`, `.haive-data/plan.md` and everything under `.haive-data/state/` alone: Haive merges those itself.';
export const HAIVE_OWN_FILES_LINE =
  HAIVE_OWN_FILES_REVIEW_LINE + ' Every other conflicted file is yours to resolve.';

export function incomingMarkerNote(branch: string, incomingSha: string): string {
  return `In the conflict markers, ${incomingSha} is ${branch} as fetched for this merge.`;
}

export function mergeClarificationDescription(
  baseBranch: string,
  featureBranch: string,
  incomingSha?: string,
): string {
  const feature = code(featureBranch);
  return (
    `The AI is unsure how to merge ${feature} into ${code(baseBranch)}.` +
    (incomingSha ? ` ${incomingMarkerNote(feature, code(incomingSha))}` : '')
  );
}

/** Build the conflict-resolution agent's prompt. `title` is an optional
 *  human-readable label for the branch; `guidance` is the user's free-text answer
 *  to a prior clarification (omitted when none). The static instructions are the
 *  contract the host relies on — the agent edits files only, the host stages and
 *  commits afterward. */
export function buildMergeFixPrompt(
  branch: string,
  title?: string,
  guidance?: string,
  haiveMergesItsFiles = false,
  incomingSha?: string,
): string {
  return [
    'A git merge conflict occurred while merging an implemented issue branch into the integration branch.',
    'Your working directory is the integration worktree, MID-MERGE — the conflict markers are live in the files.',
    `Conflicting branch: ${safeRef(branch)}${title ? ` (${safeTitle(title)})` : ''}.`,
    ...(incomingSha ? [incomingMarkerNote(safeRef(branch), safeRef(incomingSha))] : []),
    '',
    // Its OWN variant, not the coder's. This agent edits files and the host stages and commits
    // the result, so it needs the tree-is-data protection — but the acting variant tells an
    // agent to disregard instructions about how to behave, and `guidance` below is exactly
    // that AND legitimate: merge-resolver asks the USER how to resolve the conflict and passes
    // the answer through. "Take ours for the generated file" is behavioural, human and
    // authoritative, so the coder text would have pitted the guard against the operator.
    //
    // Spread rather than joined: this array is NOT `.filter(Boolean)`-ed, so blank lines live.
    ...REPO_IS_DATA_MERGE_LINES,
    ...(guidance ? ['', `User guidance for resolving this conflict: ${guidance}`] : []),
    '',
    'Resolve EVERY conflict by EDITING the conflicted files: remove the <<<<<<< / ======= / >>>>>>> markers',
    "and combine both sides as the implementation intends; don't drop either side's work.",
    'Change no other file: only the conflicted files are committed, and anything else you change is',
    'moved out of the tree.',
    ...(haiveMergesItsFiles ? [HAIVE_OWN_FILES_LINE] : []),
    'Do NOT run git — it is unavailable in this environment; the orchestrator stages and commits the merge',
    'after you finish. Do NOT run tests or any other commands.',
    'When every conflict marker is gone from the files, stop.',
  ].join('\n');
}

export class NestedRepositoryRefusal extends Error {
  constructor(
    readonly paths: string[],
    readonly reason: string,
    /** `flattened`: a `.git` inside a tracked directory; `unregistered`: a gitlink with no
     *  submodule entry. They are cleared differently, so the recovery advice differs. */
    readonly kind: 'flattened' | 'unregistered',
  ) {
    super(reason + ' ' + paths.map((p) => code(JSON.stringify(p))).join(', '));
    this.name = 'NestedRepositoryRefusal';
    withToolOutput(this);
  }
}

/** Complete a mid-merge in `worktreePath` after a fix agent edited the conflicted
 *  files. The agent cannot run git (the worktree's absolute gitdir path does not
 *  exist inside the sandbox), so the host verifies no conflict markers remain in
 *  the previously-unmerged paths, stages, and commits. Returns true when the merge
 *  commit landed. Returns false for an incomplete or containment-refused resolution or a merge
 *  no longer open. A nested repository costs DAG and plan merge one pass, with the reason
 *  returned through the optional out-parameter. Only the single-merge resolver asks to throw
 *  NestedRepositoryRefusal. Failed git reads, writes and genuine IO errors throw. */
export async function completeMergeHostSide(
  worktreePath: string,
  gitEnv: Record<string, string>,
  branch: string,
  reviewPaths: string[] = [],
  onNestedRepository?: 'throw' | { message?: string },
): Promise<boolean> {
  // Fast path: already committed (e.g. an environment where git did work).
  if (await mergeCommitted(worktreePath, branch)) return true;
  if ((await revParse(worktreePath, 'MERGE_HEAD')) === null) return false; // merge no longer open and not committed
  const listed = await gitRun(
    worktreePath,
    ['diff', '--name-only', '--diff-filter=U', '-z'],
    undefined,
    LISTING,
  );
  if (listed.code !== 0)
    throw new ToolOutputError(`git diff failed in ${worktreePath}: ${gitDetail(listed)}`);
  const files: string[] = [];
  for (const name of nulPaths(listed.stdout)) {
    const decoded = utf8Name(name);
    // A name that is not UTF-8 decodes to one naming no file, which would read as deleted.
    if (decoded === null) return false;
    files.push(decoded);
  }
  // A guided plan revision can reopen a previous resolution even though Git
  // merged the path cleanly this time. Verify and stage it like the other edits.
  const resolving = await resolvingPaths(worktreePath, files);
  const review = reviewPaths.filter((path) => !resolving.includes(path));
  files.push(...review);
  // The worktree is under `.haive/`, which the sandbox mounts read-write, so it is SPLIT rather
  // than used as the anchor: every path git reported is walked a component at a time.
  const { anchor, prefix } = workspaceAnchor(worktreePath);
  for (const f of files) {
    try {
      if (review.includes(f)) {
        // A file under review can have become a directory that Git merged cleanly, and
        // the agent may rightly keep it: git add stages its tree, and git reported no
        // conflict inside it.
        const entry = await lstatNoFollow(anchor, `${prefix}${f}`, { strict: true });
        if (entry?.kind === 'directory') {
          resolving.push(f);
          continue;
        }
      }
      const content = await readTextNoFollow(anchor, `${prefix}${f}`, { strict: true });
      if (review.includes(f)) {
        // If Git already staged the deletion and the agent kept it, there is
        // no index or worktree path for git add to match.
        if (content === null) {
          const tracked = await gitRun(worktreePath, ['ls-files', '-z', '--', f], {
            GIT_LITERAL_PATHSPECS: '1',
          });
          if (tracked.code !== 0)
            throw new Error(`git ls-files (plan review) failed (exit ${tracked.code}).`);
          if (!tracked.stdout) continue;
        }
        resolving.push(f);
      }
      if (content === null) continue; // deleted as part of the resolution
      if (/^(<{7}|>{7})( |$)/m.test(content)) return false; // markers remain
    } catch (err) {
      if (isPathContainmentError(err)) return false; // bad fixer output costs one attempt
      throw err;
    }
  }
  if (resolving.length > 0) {
    const status = await gitRun(worktreePath, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '-z',
      '-uall',
    ]);
    if (status.code !== 0)
      throw new ToolOutputError(`git status failed in ${worktreePath}: ${gitDetail(status)}`);
    const refuse = (refusal: NestedRepositoryRefusal): false => {
      if (onNestedRepository === 'throw') throw refusal;
      // DAG merge keeps the reason only in memory; this line is what records why the attempt
      // was rejected before the next fixer is sent.
      logger.warn({ worktreePath }, refusal.message);
      if (onNestedRepository) onNestedRepository.message = refusal.message;
      return false;
    };
    let orphans: string[];
    try {
      orphans = await unregisteredGitlinks(worktreePath, status.stdout, [], resolving);
    } catch (err) {
      if (!(err instanceof FlattenedRepositoryError)) throw err;
      return refuse(
        new NestedRepositoryRefusal(
          err.paths,
          'Staging these nested repositories as files could discard their history.',
          'flattened',
        ),
      );
    }
    if (orphans.length) {
      return refuse(
        new NestedRepositoryRefusal(
          orphans,
          'These nested repositories are not registered as submodules.',
          'unregistered',
        ),
      );
    }
  }
  // Only the paths the fixer was sent to resolve: the merge staged everything else itself, and what
  // else the tree holds is someone's own work or a fixer's stray change, neither of it the merge's.
  for (let i = 0; i < resolving.length; i += PATHSPEC_CHUNK) {
    const add = await gitRun(
      worktreePath,
      ['add', '-A', '--', ...resolving.slice(i, i + PATHSPEC_CHUNK)],
      { GIT_LITERAL_PATHSPECS: '1' },
    );
    if (add.code !== 0)
      throw new ToolOutputError(`git add failed in ${worktreePath}: ${gitDetail(add)}`);
  }
  const commit = await gitRun(worktreePath, ['commit', '--no-edit'], gitEnv);
  if (commit.code !== 0)
    throw new ToolOutputError(`git commit failed in ${worktreePath}: ${gitDetail(commit)}`);
  return mergeCommitted(worktreePath, branch);
}

async function commitParents(dir: string, ref: string, recoveryAction?: string): Promise<string[]> {
  const parents = await gitRun(dir, ['rev-list', '--parents', '-n', '1', ref]);
  if (parents.code !== 0) {
    const detail = `git rev-list ${ref} failed in ${dir}: ${gitDetail(parents)}`;
    throw new ToolOutputError(
      recoveryAction
        ? `Cannot resume squash: ${detail}. If the merge is missing, ${recoveryAction} in ${dir}, then Retry.`
        : detail,
    );
  }
  return parents.stdout.trim().split(/\s+/);
}

/** HEAD when it is a merge of the feature onto exactly `base`: two parents, the first `base`, the
 *  second inside the feature's tip. Parents and ancestry only, never the message. Null only for a
 *  tip that a read showed to be something else: a git error throws, since a caller that took it for
 *  "not this merge" would measure the tip afresh and lose the one it holds. */
export async function landedFeatureMerge(
  dir: string,
  base: string,
  featureRef: string,
): Promise<string | null> {
  const commits = await commitParents(dir, 'HEAD');
  if (commits.length !== 3 || commits[1] !== base) return null;
  const feature = await revParse(dir, `refs/heads/${featureRef}^{commit}`);
  if (feature === null || !(await isCommitAncestor(dir, commits[2]!, feature))) return null;
  return commits[0]!;
}

/** Collapse only the feature merge's own first-parent edge; resume a reset only when the
 *  recorded merge (ORIG_HEAD for legacy rows) and staged tree prove it. A live merge is left to its fixer.
 *  git merge --squash never writes MERGE_HEAD, which the conflict resolver needs. */
export async function squashMergeCommit(
  worktreePath: string,
  baseShaBefore: string,
  message: string,
  gitEnv: Record<string, string>,
  featureRef: string,
  onSkipped?: (reason: string) => void,
  squashMergeSha?: string,
): Promise<string | null> {
  const headCommits = await commitParents(worktreePath, 'HEAD');
  const mayResume =
    headCommits[0] === baseShaBefore ||
    (headCommits.length === 2 && headCommits[1] === baseShaBefore);
  let feature = await revParse(
    worktreePath,
    squashMergeSha ? `${squashMergeSha}^2^{commit}` : `refs/heads/${featureRef}^{commit}`,
  );
  if (feature && !squashMergeSha) {
    const featureMerge = mayResume ? 'ORIG_HEAD' : 'HEAD';
    const mergedFeature = await revParse(worktreePath, `${featureMerge}^2^{commit}`);
    if (mergedFeature && (await isCommitAncestor(worktreePath, mergedFeature, feature))) {
      feature = mergedFeature;
    }
  }
  const recoveryMerge = squashMergeSha ?? 'ORIG_HEAD';
  const restoreMerge = squashMergeSha
    ? `restore the recorded feature merge object ${squashMergeSha}`
    : 'restore ORIG_HEAD to the feature merge';
  // An up-to-date legacy checkout can lack ORIG_HEAD. Only a possible recovery needs its parents.
  const recoveryCommits =
    mayResume && (squashMergeSha || (await revParse(worktreePath, 'ORIG_HEAD')))
      ? await commitParents(worktreePath, recoveryMerge, restoreMerge)
      : [];
  // Reset and committed recovery use the first clause; a still-landed recorded merge
  // uses HEAD below. Merely reading the recorded sha proves neither recovery state.
  const recoveringSquash =
    (recoveryCommits.length === 3 && recoveryCommits[1] === baseShaBefore) ||
    (squashMergeSha !== undefined && headCommits[0] === squashMergeSha);
  // Resolver capture excludes X1 (feature in base, personal commit atop M) and X2 (feature in base, HEAD == base, staged tree == M, M^1 != base).
  if (
    feature &&
    !recoveringSquash &&
    (await isCommitAncestor(worktreePath, feature, baseShaBefore))
  )
    return null;
  if ((await revParse(worktreePath, 'MERGE_HEAD')) !== null) return null;
  const head = await gitRun(worktreePath, ['rev-parse', 'HEAD']);
  if (head.code !== 0) {
    throw new ToolOutputError(
      `Cannot resume squash: HEAD is unreadable: ${gitDetail(head)}. Restore the checkout in ${worktreePath}, then Retry.`,
    );
  }

  const resetAlready = head.stdout.trim() === baseShaBefore;
  const committedAlready =
    !resetAlready && headCommits.length === 2 && headCommits[1] === baseShaBefore;
  const skip = (reason: string, action: string): null => {
    if (resetAlready || committedAlready)
      throw new Error(`Cannot resume squash: ${reason}; ${action} in ${worktreePath}, then Retry.`);
    const note = `Squash skipped; merge history kept: ${reason}.`;
    logger.warn({ worktreePath, baseShaBefore, featureRef }, note);
    onSkipped?.(note);
    return null;
  };
  const commits =
    resetAlready || committedAlready
      ? await commitParents(worktreePath, recoveryMerge, restoreMerge)
      : await commitParents(worktreePath, 'HEAD');
  const matchesMerge = squashMergeSha
    ? commits[0] === squashMergeSha
    : commits.length === 3 &&
      feature !== null &&
      (await isCommitAncestor(worktreePath, commits[2]!, feature));
  if (commits.length !== 3 || !matchesMerge) {
    return skip('the tip is not the recorded feature merge', restoreMerge);
  }
  if (commits[1] !== baseShaBefore) {
    return skip('the merge first parent differs from the recorded base tip', restoreMerge);
  }
  const mergedTree = await revParse(worktreePath, `${commits[0]}^{tree}`);
  if (committedAlready) {
    const headTree = await revParse(worktreePath, 'HEAD^{tree}');
    if (mergedTree && headTree === mergedTree) return head.stdout.trim();
    return skip('the tip tree differs from the feature merge', 'restore HEAD to the squash commit');
  }
  const index = await gitRun(worktreePath, ['write-tree']);
  if (index.code !== 0) {
    throw new ToolOutputError(`git write-tree failed: ${index.stderr || index.stdout}`.trim());
  }
  if (!mergedTree || index.stdout.trim() !== mergedTree) {
    const baseTree = resetAlready ? await revParse(worktreePath, `${baseShaBefore}^{tree}`) : null;
    return skip(
      'the staged tree differs from the feature merge',
      baseTree && index.stdout.trim() === baseTree
        ? 'restore the staged tree from the feature merge'
        : 'unstage the other changes',
    );
  }
  if (!resetAlready) {
    const baseTree = await revParse(worktreePath, `${baseShaBefore}^{tree}`);
    if (!baseTree) throw new Error('Could not read the base tree before squash');
    if (mergedTree === baseTree)
      return skip('the feature merge has an empty net diff', 'restore the feature merge');
    const reset = await gitRun(worktreePath, ['reset', '--soft', baseShaBefore]);
    if (reset.code !== 0) {
      throw new ToolOutputError(
        `git reset --soft ${baseShaBefore} failed: ${reset.stderr || reset.stdout}`.trim(),
      );
    }
  }

  const commit = await gitRun(worktreePath, ['commit', '-m', message], gitEnv);
  if (commit.code !== 0) {
    throw new ToolOutputError(
      `git commit (squash) failed: ${commit.stderr || commit.stdout}`.trim(),
    );
  }
  const sha = await gitRun(worktreePath, ['rev-parse', 'HEAD']);
  if (sha.code !== 0) {
    throw new ToolOutputError(
      `git rev-parse HEAD failed in ${worktreePath}: ${(sha.stderr || sha.stdout).trim()}`,
    );
  }
  return sha.stdout.trim();
}
