import { toolingDisplayJson } from '@haive/shared/tooling-context';
import { code } from '../../markdown-literal.js';

import { KB_DIR, LEARNINGS_DIR } from '@haive/shared/knowledge-paths';
import {
  ReopenStepFormError,
  StepSupersededError,
  TaskCancelledError,
  type StepContext,
} from '../../step-definition.js';
import { warnStep } from '../../../project-state/branch-revert.js';
import { scanStagedCredentials, stagedCredentialsWarning } from './_staged-credentials.js';
import type { Database } from '@haive/database';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import {
  copyFileNoFollow,
  decodeUtf8Strict,
  ensureDirNoFollow,
  removeNoFollow,
  lstatNoFollow,
  openFileNoFollow,
  readLinkNoFollow,
} from '@haive/shared/fs-safe';
import { gitWorkspaceStatus } from '../../../repo/git-workspace.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { resolveGitEnv } from '../../../secrets/user-git-identity.js';
import { ToolOutputError } from '../../../tool-output-error.js';
import { gitGaveNoAnswer, gitRun, type GitRunResult } from '../../../repo/git-exec.js';
import { FS_RECOVERY_EXCLUDES } from '../../../repo/git-stage.js';
import {
  cleanCommitMessage,
  gitStageScopedPaths,
  scopedCommitRefusal,
} from '../../../repo/git-commit.js';

export const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Haive',
  GIT_AUTHOR_EMAIL: 'worker@haive.local',
  GIT_COMMITTER_NAME: 'Haive',
  GIT_COMMITTER_EMAIL: 'worker@haive.local',
};

// Knowledge-base + learnings trees. Both carry durable knowledge that must travel ON the
// feature branch: committed here → pushed (11a) → merged (12) → and so reaching a fresh
// clone (the file fallback when another instance has no shared RAG/DB). Repo-relative.
export const KB_PATHSPECS = [KB_DIR, LEARNINGS_DIR] as const;

export interface KbCommitResult {
  committed: boolean;
  commitSha: string | null;
  message: string;
  left?: string[];
  credentialWarning?: string;
}

export class KnowledgeCommitRefusedError extends ReopenStepFormError {
  constructor(
    message: string,
    readonly review?: { reviewTicks: [string, string][]; explicitSelection: boolean },
  ) {
    super(message, { notice: true, reuseFormValues: true });
  }
}
export class KnowledgeCredentialError extends KnowledgeCommitRefusedError {}

// Like gate 3, incomplete coverage is a best-effort warning after the commit.
export async function warnKnowledgeScan(ctx: StepContext, result: KbCommitResult) {
  if (!result.credentialWarning) return;
  try {
    await warnStep(ctx, [result.credentialWarning]);
  } catch (error) {
    if (error instanceof TaskCancelledError || error instanceof StepSupersededError) throw error;
    ctx.logger.warn({ taskId: ctx.taskId }, 'Could not save knowledge credential scan warning');
  }
}

export const displayKnowledgePath = (file: string) => code(toolingDisplayJson(file));
export const MAX_NAMED_PATHS = 8;
export function listKnowledgePaths(paths: string[], limit = MAX_NAMED_PATHS) {
  const shown = paths.slice(0, limit).map(displayKnowledgePath).join(', ');
  return paths.length > limit ? shown + ' and ' + (paths.length - limit) + ' more' : shown;
}

export { gitRun } from '../../../repo/git-exec.js';

// Resetting the trees to HEAD on a failed commit would also unstage personal
// edits. Preserve their modes and blob ids, including partially staged files.
async function knowledgeIndex(workspace: string, roots: string[]) {
  const result = await gitRun(workspace, ['ls-files', '--stage', '-z', '--', ...roots], undefined, {
    encoding: 'latin1',
  });
  if (result.code !== 0)
    throw new Error('git tracked paths read failed: cannot save the knowledge index');
  const index = new Map<string, string>();
  for (const record of result.stdout.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0 || !record.slice(0, tab).endsWith(' 0'))
      throw new Error('Resolve unmerged knowledge-base files before committing.');
    index.set(record.slice(tab + 1), record);
  }
  // The intent bit is missing from --stage, even for an empty worktree file.
  // Git reports these entries as additions on the unstaged side of the diff.
  const intents = await gitRun(
    workspace,
    [
      'diff',
      '--ita-invisible-in-index',
      '--no-renames',
      '--name-only',
      '--diff-filter=A',
      '-z',
      '--',
      ...roots,
    ],
    undefined,
    { encoding: 'latin1' },
  );
  if (intents.code !== 0) throw new Error('Cannot read intent-to-add knowledge entries.');
  for (const path of intents.stdout.split('\0')) {
    const record = index.get(path);
    if (record) index.set(path, 'intent ' + record);
  }
  return index;
}

async function restoreKnowledgeIndex(
  workspace: string,
  roots: string[],
  before: Map<string, string>,
  staged: Map<string, string>,
  parent: string,
) {
  const current = await knowledgeIndex(workspace, roots);
  // A plain commit can take our staged entries without changing the index.
  // Restoring one that now matches HEAD would stage a revert of that commit.
  const head = await knowledgeHead(workspace);
  // Only a path the competing commit changed, and whose index entry it now holds, was taken.
  let taken: Set<string> | undefined;
  if (head && head !== parent) {
    const diff = await gitRun(
      workspace,
      ['diff', '--cached', '--no-renames', '--name-only', '-z', head, '--', ...roots],
      STORED_OBJECTS_GIT_ENV,
      { encoding: 'latin1' },
    );
    if (diff.code !== 0) throw new Error('Cannot check the knowledge index against the new HEAD.');
    const pending = new Set(diff.stdout.split('\0'));
    const moved = await gitRun(
      workspace,
      [
        'diff-tree',
        '--no-commit-id',
        '-r',
        '--no-renames',
        '--name-only',
        '-z',
        ...(parent ? [parent, head] : ['--root', head]),
        '--',
        ...roots,
      ],
      STORED_OBJECTS_GIT_ENV,
      { encoding: 'latin1' },
    );
    if (moved.code !== 0) throw new Error('Cannot read what the new HEAD changed.');
    taken = new Set(moved.stdout.split('\0').filter((path) => path && !pending.has(path)));
  }
  const records: string[] = [];
  const intent: string[] = [];
  for (const path of new Set([...before.keys(), ...staged.keys()])) {
    const old = before.get(path);
    const added = staged.get(path);
    // Do not roll back a later index write from the terminal.
    if (old === added || current.get(path) !== added) continue;
    if (taken?.has(path)) continue;
    if (old?.startsWith('intent ')) {
      intent.push(path);
      if (!added) continue;
    } else if (old) {
      records.push(old);
      continue;
    }
    records.push(`0 ${'0'.repeat(added!.split(' ')[1]!.length)}\t${path}`);
  }
  const failure = () =>
    new Error(
      'Knowledge commit failed and its staging could not be undone. Check the index before retrying.',
    );
  if (records.length) {
    const result = await gitRun(workspace, ['update-index', '-z', '--index-info'], undefined, {
      input: Buffer.from(records.join('\0') + '\0', 'latin1'),
    });
    if (result.code !== 0) throw failure();
  }
  // An index-info record alone would stage a real empty blob.
  if (intent.length) {
    // After dropping our staged blobs, surviving intent files are untracked.
    // Ask Git for the original path bytes so a vanished file cannot make
    // add -N fail for all the others and mask the commit's own error.
    const files = await gitRun(
      workspace,
      ['ls-files', '--others', '-z', '--', ...roots],
      undefined,
      { encoding: 'latin1' },
    );
    if (files.code !== 0) throw failure();
    const present = new Set(files.stdout.split('\0'));
    const restore = intent
      .filter((path) => present.has(path))
      .map((path) => ':(top,literal)' + path);
    if (!restore.length) return;
    const result = await gitRun(
      workspace,
      ['add', '-N', '--pathspec-from-file=-', '--pathspec-file-nul'],
      undefined,
      {
        input: Buffer.from(restore.join('\0') + '\0', 'latin1'),
      },
    );
    if (result.code !== 0) throw failure();
  }
}

// Staging changes the porcelain metadata. The last line identifies the reviewed
// worktree version independently of what the person had already staged.
function reviewedVersion(entry: KnowledgePath) {
  return entry.identity.slice(entry.identity.lastIndexOf('\n') + 1);
}

async function matchesStagedKnowledge(
  workspace: string,
  staged: ReadonlyMap<string, string>,
  expected: KnowledgePath,
  scratch: string,
) {
  const key = Buffer.from(expected.path).toString('latin1');
  const record = staged.get(key);
  const version = reviewedVersion(expected);
  if (version === 'absent') {
    // A literal pathspec also stages children if a directory replaces the deleted file.
    if (record) return false;
    for (const path of staged.keys()) if (path.startsWith(key + '/')) return false;
    return true;
  }
  if (!record) return false;
  const [mode, oid] = record.split(' ', 2);
  if (!oid || !mode || !['100644', '100755', '120000'].includes(mode)) return false;
  const link = version.startsWith('link:');
  const previous = expected.identity.split(' ', 5)[4];
  if (link !== (mode === '120000')) {
    if (mode !== '120000' || previous !== '120000') return false;
    // Git keeps the link mode when it checks out the target text as a regular file.
    const config = await gitRun(workspace, ['config', '--bool', '--get', 'core.symlinks']);
    if (config.code !== 0 || config.stdout.trim() !== 'false') return false;
  }
  const executable = (Number(version.split(':')[0]) & 0o100) !== 0;
  if (mode !== '120000' && executable !== (mode === '100755')) {
    // When Git ignores the executable bit, add keeps the prior index mode.
    const config = await gitRun(workspace, ['config', '--bool', '--get', 'core.fileMode']);
    if (config.code !== 0 || config.stdout.trim() !== 'false') return false;
    if (mode !== (previous === '100755' ? '100755' : '100644')) return false;
  }
  return (await worktreeIdentity(workspace, expected.path, { oid, scratch })) === version;
}

async function knowledgeHead(workspace: string) {
  const head = await gitRun(
    workspace,
    ['rev-parse', '-q', '--verify', 'HEAD^{commit}'],
    STORED_OBJECTS_GIT_ENV,
  );
  if (head.code !== 0 && head.code !== 1) throw new Error('Cannot read knowledge-base HEAD.');
  return head.code === 0 ? head.stdout.trim() : '';
}

async function knowledgeRef(workspace: string) {
  const ref = await gitRun(workspace, ['symbolic-ref', '-q', 'HEAD']);
  if (ref.code === 1) return 'HEAD';
  if (ref.code !== 0) throw new Error('Cannot read the knowledge-base branch.');
  return ref.stdout.trim();
}

function commitFailure(command: string, result: GitRunResult) {
  return new ToolOutputError(
    `git ${command} failed: ${result.stderr || result.stdout || `exit ${result.code}`}`,
  );
}

// Start from the captured parent so no unrelated entry in the real index can
// enter either the scan or the commit. The empty tree also pins an unborn base.
async function knowledgeTree(
  workspace: string,
  parent: string,
  scope: string[],
  staged: ReadonlyMap<string, string>,
  env: Record<string, string>,
) {
  const run = async (args: string[], input?: Buffer) => {
    const result = await gitRun(workspace, ['-c', 'core.splitIndex=false', ...args], env, {
      input,
    });
    if (result.code !== 0) throw commitFailure(args[0]!, result);
    return result.stdout.trim();
  };
  await run(['read-tree', parent || '--empty']);
  const base = parent || (await run(['write-tree']));
  const records = scope.map((spec) => {
    const key = Buffer.from(spec.slice(':(top,literal)'.length)).toString('latin1');
    return staged.get(key) ?? `0 ${'0'.repeat(base.length)}\t${key}`;
  });
  await run(
    ['update-index', '-z', '--index-info'],
    Buffer.from(records.join('\0') + '\0', 'latin1'),
  );
  const diff = await gitRun(
    workspace,
    ['diff', '--cached', '--quiet', '--ignore-submodules=none', base],
    env,
  );
  if (diff.code !== 0 && diff.code !== 1)
    throw new Error(`git staged read failed: exit ${diff.code}`);
  return { base, tree: diff.code === 1 ? await run(['write-tree']) : null };
}

/**
 * Stage and commit only selected knowledge files in `workspace`.
 *
 * Extracted from 11b-kb-commit so the external catch-up (01e) can land its edits the same
 * way. Commit here so that step 11 takes its baseline from the approved version, and
 * can restore a clean path from that commit even if its own agent edits the same file.
 *
 * Narrowing `revertKbSync` to the learning agent's self-reported file list was the other
 * option and was rejected: that list is the agent's claim, so a revert scoped by it fails
 * open on exactly the file the agent forgot to mention.
 *
 * `git add` fatals on a pathspec that matches nothing (unlike `git status`), so only the
 * files on disk or still in the index are staged. Already-staged deletions
 * stay in the commit scope without being added again; never-tracked missing files are omitted.
 * An already-clean tree is reported, never thrown: a retry that re-commits nothing is a
 * no-op, not a failure.
 */
export async function commitKnowledgeTrees(
  opts: {
    workspace: string;
    message: string;
    db: Database;
    userId: string;
    taskId: string;
    signal?: AbortSignal;
  } & (
    | { paths: readonly string[]; expected?: ReadonlyMap<string, KnowledgePath> }
    | { review: KnowledgeReview }
  ),
): Promise<KbCommitResult> {
  const { workspace, message } = opts;
  if ('review' in opts) {
    const { review, ...commit } = opts;
    const current = await fingerprintKnowledge(workspace, KB_PATHSPECS, 'commit');
    const { matching: paths } = measuredKnowledgePaths(review, current);
    const result = await commitKnowledgeTrees({
      ...commit,
      paths,
      expected: review.kbAfter ? byPath(review.kbAfter) : undefined,
    });
    // The viewer covers both trees, including files an incomplete agent report omitted.
    const committed = new Set(result.committed ? paths : []);
    const left = current.dirty.map((entry) => entry.path).filter((file) => !committed.has(file));
    return { ...result, left };
  }
  const { paths } = opts;
  const present: string[] = [];
  const absent: string[] = [];
  const wa = workspaceAnchor(workspace);
  for (const root of KB_PATHSPECS) {
    const files = paths.filter((file) => file.startsWith(root + '/'));
    if (!files.length) continue;
    // Only genuine absence may fall back to Git; a refused probe must stop before staging.
    const tree = await lstatNoFollow(wa.anchor, wa.prefix + root, { strict: true });
    if (tree?.kind === 'symlink') continue;
    for (const file of files) {
      // A literal directory pathspec would still stage every file below it.
      const entry = await lstatNoFollow(wa.anchor, wa.prefix + file, { strict: true });
      if (entry && entry.kind !== 'file' && entry.kind !== 'symlink')
        throw new KnowledgeCommitRefusedError(
          displayKnowledgePath(file) +
            ' changed before staging. Nothing was committed. Review the changes and submit again.',
        );
      (entry ? present : absent).push(':(top,literal)' + file);
    }
  }
  const roots = [...present, ...absent];
  const empty = { committed: false, commitSha: null, message: 'nothing to commit' };
  if (!roots.length) return empty;
  const ref = await knowledgeRef(workspace);
  const parent = await knowledgeHead(workspace);
  const before = await knowledgeIndex(workspace, roots);
  const scratch = 'kb-index-' + randomUUID();
  const env = { ...STORED_OBJECTS_GIT_ENV, GIT_INDEX_FILE: join(tmpdir(), scratch, 'index') };
  await ensureDirNoFollow(tmpdir(), scratch, { mode: 0o700 });
  let staged: Map<string, string> | undefined;
  try {
    // The commit snapshot already excluded recovery files. Combining the exclusions with
    // a single literal file can make Git silently skip an untracked addition.
    const scope = await gitStageScopedPaths(workspace, present, absent, []);
    if (!scope.length && !opts.expected) return empty;
    staged = await knowledgeIndex(workspace, roots);
    const mismatches: string[] = [];
    for (const file of paths) {
      const expected = opts.expected?.get(file);
      if (expected && !(await matchesStagedKnowledge(workspace, staged, expected, scratch)))
        mismatches.push(file);
    }
    if (mismatches.length)
      throw new KnowledgeCommitRefusedError(
        listKnowledgePaths(mismatches) +
          ' changed before staging. Nothing was committed. Review the changes and submit again.',
      );
    if (!scope.length) return empty;
    const userEnv = await resolveGitEnv(opts.db, { userId: opts.userId, taskId: opts.taskId });
    const commitEnv = Object.keys(userEnv).length > 0 ? userEnv : FALLBACK_GIT_IDENTITY;
    const { base, tree } = await knowledgeTree(workspace, parent, scope, staged, env);
    const scan = await scanStagedCredentials(workspace, {
      base,
      env,
      pathspecs: scope,
      signal: opts.signal,
    });
    const credentialWarning = stagedCredentialsWarning(scan);
    if (scan.hits.length || scan.omitted) {
      throw new KnowledgeCredentialError(
        'Commit refused. Remove the possible credentials from the named files (at the knowledge-base commit step you can also untick them) and submit again.\n\n' +
          credentialWarning,
      );
    }
    // Reopen for visible concurrent edits even though the tree already pins the scanned bytes.
    const drift = await gitRun(workspace, ['diff', '--name-only', '-z', '--', ...scope]);
    if (drift.code !== 0) throw new Error(`git diff failed (exit ${drift.code})`);
    // A staged deletion can reappear as an untracked file, even one ignored by Git.
    const recreated = await gitRun(workspace, ['ls-files', '--others', '-z', '--', ...scope]);
    if (recreated.code !== 0) throw new Error(`git ls-files failed (exit ${recreated.code})`);
    const changed = new Set(
      [...drift.stdout.split('\0'), ...recreated.stdout.split('\0')].filter(Boolean),
    );
    // A terminal add can make the worktree look clean against a different index.
    const current = await knowledgeIndex(workspace, roots);
    for (const path of new Set([...staged.keys(), ...current.keys()])) {
      // The index snapshots preserve raw path bytes for rollback.
      if (staged.get(path) !== current.get(path))
        changed.add(Buffer.from(path, 'latin1').toString('utf8'));
    }
    if (changed.size)
      throw new KnowledgeCommitRefusedError(
        listKnowledgePaths([...changed]) +
          ' changed during the scan. Nothing was committed. Review the changes and submit again.',
      );
    const refused = await scopedCommitRefusal(workspace);
    if (refused) throw new Error(refused);
    if (!tree) return empty;
    const identity = { ...STORED_OBJECTS_GIT_ENV, ...commitEnv };
    const cleaned = await cleanCommitMessage(workspace, message);
    const made = await gitRun(
      workspace,
      ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', cleaned],
      identity,
    );
    if (made.code !== 0) throw commitFailure('commit', made);
    const commitSha = made.stdout.trim();
    if ((await knowledgeRef(workspace)) !== ref)
      throw new KnowledgeCommitRefusedError(
        'HEAD switched branches. Review the knowledge changes and submit again.',
      );
    const subject = cleaned.split('\n', 1)[0]!;
    const moved = await gitRun(
      workspace,
      ['update-ref', '-m', `commit: ${subject}`, ref, commitSha, parent],
      identity,
    );
    if (moved.code !== 0) {
      // A lock failure alone does not mean another commit won the race.
      if (!gitGaveNoAnswer(moved)) {
        const actual = await gitRun(
          workspace,
          ['rev-parse', '-q', '--verify', ref],
          STORED_OBJECTS_GIT_ENV,
        );
        if ((actual.code === 0 && actual.stdout.trim() !== parent) || (actual.code === 1 && parent))
          throw new KnowledgeCommitRefusedError(
            'HEAD moved. Review the knowledge changes and submit again.',
          );
      }
      throw commitFailure('update-ref', moved);
    }
    // The real index supplied these exact entries, including deletions. Resetting
    // them now could undo a later terminal add, even on one of the selected paths.
    return {
      committed: true,
      commitSha,
      message,
      ...(credentialWarning ? { credentialWarning } : {}),
    };
  } catch (error) {
    await restoreKnowledgeIndex(
      workspace,
      roots,
      before,
      staged ?? (await knowledgeIndex(workspace, roots)),
      parent,
    );
    throw error;
  } finally {
    await removeNoFollow(tmpdir(), scratch, { recursive: true }).catch(() => false);
  }
}

interface KnowledgePath {
  path: string;
  identity: string;
  tracked: boolean;
  indexed: boolean;
}

export interface KnowledgeBaseline {
  head: string;
  dirty: KnowledgePath[];
  /** A commit preview can verify visible files individually without proving complete coverage. */
  warning?: string;
  overlaps?: string[];
  /** A reset can leave a force-added proposal ignored until clean finishes. */
  ignoredAdditions?: string[];
  /** A superseded or interrupted executor never got to close this measurement. */
  openRun?: boolean;
}

export interface KnowledgeReview {
  kbBaseline?: KnowledgeBaseline;
  /** Null means the run ended but could not be measured. Absent means no completed run. */
  kbAfter?: KnowledgeBaseline | null;
  kbSnapshotError?: string;
}

export class KnowledgeRevertError extends Error {
  readonly hint = { type: 'knowledge_overlap' } as const;
}

function byPath(snapshot: KnowledgeBaseline) {
  return new Map(snapshot.dirty.map((entry) => [entry.path, entry]));
}

function proposalPaths(before: KnowledgeBaseline, after: KnowledgeBaseline) {
  const prior = byPath(before);
  const end = byPath(after);
  const includeIgnored = new Set([...(before.overlaps ?? []), ...(before.ignoredAdditions ?? [])]);
  return [...new Set([...prior.keys(), ...end.keys()])].filter((file) => {
    const a = prior.get(file);
    const b = end.get(file);
    // An interrupted run has no trusted boundary, even for an ignored file.
    if (before.openRun || includeIgnored.has(file)) return a?.identity !== b?.identity;
    // Keep ignored files in the fingerprint so a force-add cannot hide an earlier personal file.
    if ((!a || a.identity.startsWith('!')) && (!b || b.identity.startsWith('!'))) return false;
    return a?.identity !== b?.identity;
  });
}

// The worker knows the bytes it wrote, or that it removed the file. A replacement
// link must never match a regular file, even if its target hashes to the same value.
export function matchesKnowledgeWrite(entry: KnowledgePath, expected: string | null): boolean {
  const disk = reviewedVersion(entry);
  return expected === null
    ? disk === 'absent'
    : /^\d+:/.test(disk) && disk.split(':')[1] === expected;
}

// Porcelain v2 puts the HEAD blob in field seven of an ordinary record.
// An addition has no HEAD side, even if it has since been staged.
function headBlob(entry: KnowledgePath) {
  return entry.tracked
    ? entry.identity
        .split('\n')
        .find((line) => line.startsWith('1 '))
        ?.split(' ')[6]
    : null;
}

export function sameKnowledgeHeadBlob(before: KnowledgePath, now: KnowledgePath): boolean {
  const blob = headBlob(before);
  return blob !== undefined && blob === headBlob(now);
}

// HEAD can advance between the agent and 11b (for example, when 11d commits skills).
// Each dirty identity already includes the path's base blob, index state and worktree bytes.
export function measuredKnowledgePaths(
  { kbBaseline, kbAfter, kbSnapshotError }: KnowledgeReview,
  current: KnowledgeBaseline,
) {
  const matching: string[] = [];
  const changed: string[] = [];
  if (
    current.warning ||
    !kbBaseline ||
    kbBaseline.openRun ||
    !kbAfter ||
    kbSnapshotError ||
    kbBaseline.head !== kbAfter.head
  )
    return { matching, changed };
  const end = byPath(kbAfter);
  const now = byPath(current);
  const prior = byPath(kbBaseline);
  const overlaps = new Set(kbBaseline.overlaps);
  for (const file of proposalPaths(kbBaseline, kbAfter)) {
    const entry = now.get(file);
    if (!entry || entry.identity.startsWith('!') || prior.has(file) || overlaps.has(file)) continue;
    const proposed = end.get(file);
    if (!proposed || !sameKnowledgeHeadBlob(proposed, entry)) continue;
    if (entry.identity === proposed.identity) matching.push(file);
    else changed.push(file);
  }
  return { matching, changed };
}

// An unfinished measurement still needs a review decision, but has no reliable count.
// Older reviews without a run measurement can only show the reported changes.
export function knowledgeProposalCount(
  { kbBaseline, kbAfter }: KnowledgeReview,
  reported = 0,
): number | null {
  if (kbBaseline?.openRun) return null;
  if (kbAfter === undefined) return reported;
  if (!kbBaseline || !kbAfter) return null;
  return proposalPaths(kbBaseline, kbAfter).length;
}

/** A reroll owns its earlier proposal too. Refresh every other path at pickup,
 * so edits between attempts can never become part of the next proposal. */
export function knowledgeRunBaseline(
  review: KnowledgeReview,
  start: KnowledgeBaseline,
): KnowledgeBaseline {
  const { kbBaseline: before, kbAfter: after } = review;
  if (!before || start.head !== before.head) return start;
  if (before.openRun) {
    // No end measurement separates the interrupted agent's writes from later edits.
    const overlaps = proposalPaths(before, start);
    return { head: before.head, dirty: before.dirty, ...(overlaps.length ? { overlaps } : {}) };
  }
  if (!after) return start;
  const prior = byPath(before);
  const end = byPath(after);
  const now = byPath(start);
  const saved = new Set(before.overlaps);
  const overlaps = new Set<string>();
  const ignoredAdditions: string[] = [];
  for (const file of proposalPaths(before, after)) {
    const original = prior.get(file);
    const actual = now.get(file);
    if (actual?.identity === original?.identity) continue;
    if (saved.has(file) || original || !matchesProposal(end.get(file), actual)) overlaps.add(file);
    else if (actual?.identity.startsWith('!')) ignoredAdditions.push(file);
    if (original) now.set(file, original);
    else now.delete(file);
  }
  return {
    head: start.head,
    dirty: [...now.values()],
    ...(overlaps.size ? { overlaps: [...overlaps] } : {}),
    ...(ignoredAdditions.length ? { ignoredAdditions } : {}),
  };
}

// During commit the same read must prove both the review digest and the staged
// blob. Two separate worktree checks could each see a different rewrite.
async function worktreeIdentity(
  worktree: string,
  file: string,
  staged?: { oid: string; scratch: string },
) {
  const oid = staged?.oid;
  const { anchor, prefix } = workspaceAnchor(worktree);
  const rel = prefix + file;
  const entry = await lstatNoFollow(anchor, rel, { strict: true });
  if (!entry) return 'absent';
  const hash = createHash('sha256');
  const blob =
    oid && createHash(oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${entry.stats.size}\0`);
  if (entry.kind === 'symlink') {
    const target = await readLinkNoFollow(anchor, rel, { strict: true });
    if (target === null || target.includes('\ufffd'))
      throw new Error('Cannot verify a knowledge-base link.');
    if (blob && blob.update(target).digest('hex') !== oid) return null;
    return 'link:' + hash.update(target).digest('hex');
  }
  if (oid && entry.kind !== 'file') return null;
  // Cleaning a directory pathspec can also match children that nobody reviewed.
  if (entry.kind !== 'file')
    throw new Error(
      `Cannot safely revert a knowledge-base directory or special file: ${JSON.stringify(file)}`,
    );
  const handle = await openFileNoFollow(anchor, rel, 'read', { strict: true });
  if (!handle) throw new Error('Cannot verify a knowledge-base file.');
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      if (blob) blob.update(chunk);
    }
    const raw = blob ? blob.digest('hex') : undefined;
    if (staged && raw !== oid) {
      // Git can normalize line endings. Verify a private copy against the raw
      // blob before asking Git to convert it, without buffering a whole file.
      const copy = join(staged.scratch, 'conversion');
      await copyFileNoFollow(anchor, rel, tmpdir(), copy, { preserveMode: false, mode: 0o600 });
      try {
        const input = join(tmpdir(), copy);
        const checked = await gitRun(worktree, ['hash-object', '--no-filters', '--', input]);
        if (checked.code !== 0 || checked.stdout.trim() !== raw) return null;
        // A non-deterministic clean filter can fail this comparison on every submit.
        const converted = await gitRun(worktree, ['hash-object', `--path=${file}`, '--', input]);
        if (converted.code !== 0 || converted.stdout.trim() !== oid) return null;
      } finally {
        await removeNoFollow(tmpdir(), copy);
      }
    }
    return entry.stats.mode + ':' + hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// Clean status alone could mean the reviewer discarded the file. Require a
// new commit on the reviewed parent and the same worktree bytes for each path.
export async function knowledgeCommitLanded(
  workspace: string,
  reviewed: KnowledgeBaseline,
  current: KnowledgeBaseline,
  selected: Set<string>,
): Promise<boolean> {
  if (
    !selected.size ||
    reviewed.head === current.head ||
    current.dirty.some((entry) => selected.has(entry.path))
  )
    return false;
  const parents = await gitRun(workspace, ['show', '-s', '--format=%P', current.head]);
  if (parents.code !== 0 || parents.stdout.trim() !== reviewed.head) return false;
  const diff = await gitRun(workspace, [
    'diff-tree',
    '--root',
    '--no-commit-id',
    '--no-renames',
    '--name-only',
    '-r',
    '-z',
    current.head,
    '--',
    ...KB_PATHSPECS,
  ]);
  if (diff.code !== 0) return false;
  const landed = new Set(diff.stdout.split('\0').filter(Boolean));
  const shown = byPath(reviewed);
  for (const file of selected) {
    const entry = shown.get(file);
    if (!entry || !landed.has(file)) return false;
    const disk = reviewedVersion(entry);
    if (disk !== (await worktreeIdentity(workspace, file))) return false;
  }
  return true;
}

class KnowledgeSnapshotError extends Error {}

/** A missing fingerprint blocks destructive decisions only. Never persist
 * diagnostics supplied by a Git child or a filesystem exception. */
export async function captureKnowledge(worktree: string, roots: readonly string[]) {
  try {
    return { kbBaseline: await fingerprintKnowledge(worktree, roots) };
  } catch (error) {
    return { kbSnapshotError: snapshotFailure(error, roots) };
  }
}

export function snapshotFailure(error: unknown, roots: readonly string[]) {
  return error instanceof KnowledgeSnapshotError
    ? error.message
    : 'Cannot measure knowledge files in ' + fileList(roots);
}

/** HEAD identifies every clean path. For dirty paths porcelain v2 supplies both
 * modes and blob ids, but unstaged and untracked bytes need their own digest.
 * Disable rename pairing so each side has its own identity and literal path. */
export async function fingerprintKnowledge(
  worktree: string,
  pathspecs: readonly string[],
  purpose: 'review' | 'commit' = 'review',
): Promise<KnowledgeBaseline> {
  // Never let Git walk up into the parent checkout after a worktree disappears.
  if ((await gitWorkspaceStatus(worktree)) !== 'ok')
    throw new KnowledgeSnapshotError('Cannot verify the knowledge-base worktree.');
  // A clean status cannot stand in for HEAD when Git ignores changes to a tracked file.
  const tagged = await gitRun(worktree, ['ls-files', '-v', '-z', '--', ...pathspecs]);
  if (tagged.code !== 0) throw new KnowledgeSnapshotError('Cannot read the knowledge index.');
  const hidden = tagged.stdout
    .split('\0')
    .filter((record) => record && !record.startsWith('H '))
    .map((record) => record.slice(2));
  // Decline needs a complete inventory. A commit can still offer visible files
  // for explicit selection, rechecking their individual identities on submit.
  let warning: string | undefined;
  if (hidden.length) {
    if (purpose === 'review')
      throw new KnowledgeSnapshotError(
        'Cannot verify hidden or unmerged knowledge-base files. ' + fileList(hidden),
      );
    warning = 'Git has hidden knowledge files. Only visible changes can be reviewed.';
  }
  const status = await gitRun(
    worktree,
    [
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '--branch',
      '--no-ahead-behind',
      '--no-renames',
      '-z',
      '--untracked-files=all',
      ...(purpose === 'review' ? ['--ignored=traditional'] : []),
      '--',
      ...pathspecs,
      ...(purpose === 'commit' ? FS_RECOVERY_EXCLUDES : []),
    ],
    undefined,
    { encoding: 'latin1' },
  );
  if (status.code !== 0 || (purpose === 'review' && status.stderr) || !status.stdout.endsWith('\0'))
    throw new KnowledgeSnapshotError('Knowledge-base status could not be read.');
  if (status.stderr) warning ??= 'Git reported a warning while reading knowledge-base status.';
  const paths = new Map<string, KnowledgePath>();
  let head = '';
  for (const record of status.stdout.split('\0')) {
    if (record.startsWith('# branch.oid ')) head = record.slice(13);
    if (!record || record.startsWith('# ')) continue;
    // A staged deletion with a replacement on disk has two records for one path.
    const fields = record.split(' ', 8);
    const ordinary = fields[0] === '1';
    if (!ordinary && fields[0] !== '?' && fields[0] !== '!')
      throw new KnowledgeSnapshotError('Resolve knowledge-base conflicts before syncing.');
    const metadata = ordinary ? fields.join(' ') : record[0]!;
    const bytes = Buffer.from(record.slice(metadata.length + 1), 'latin1');
    const path = decodeUtf8Strict(bytes);
    if (path === null) {
      const escaped = bytes
        .toString('latin1')
        .replace(/[^\x20-\x7e]/g, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
      throw new KnowledgeSnapshotError(
        'Cannot verify a non-UTF-8 knowledge path. ' + JSON.stringify(escaped),
      );
    }
    if (!pathspecs.some((root) => path.startsWith(root + '/')) || path.endsWith('/'))
      throw new KnowledgeSnapshotError(
        'Cannot verify the knowledge-base path ' + JSON.stringify(path),
      );
    const entry = paths.get(path) ?? { path, identity: '', tracked: false, indexed: false };
    entry.identity += metadata + '\n';
    if (ordinary) {
      entry.tracked = fields[3] !== '000000';
      entry.indexed = true;
    }
    paths.set(path, entry);
  }
  if (purpose === 'commit' && head === '(initial)') {
    warning ??= 'The repository has no HEAD commit yet.';
    head = '';
  } else if (!/^[a-f0-9]{40,64}$/.test(head))
    throw new KnowledgeSnapshotError('Cannot determine knowledge-base HEAD.');
  for (const entry of paths.values()) {
    try {
      entry.identity += await worktreeIdentity(worktree, entry.path);
    } catch {
      throw new KnowledgeSnapshotError(
        'Cannot verify the knowledge-base file ' + JSON.stringify(entry.path),
      );
    }
  }
  return { head, dirty: [...paths.values()], ...(warning ? { warning } : {}) };
}

export function knowledgeRevertSummary(paths: string[]) {
  return paths.length ? 'Reverted ' + fileList(paths) + '.' : 'No proposal files needed reverting.';
}

const fileList = (paths: readonly string[]) => paths.map((file) => JSON.stringify(file)).join(', ');

// A delivery can lose ownership between reset and clean. Only the Git status
// may change then. The last line still identifies the file's kind, mode and contents.
function isResetAddition(end: KnowledgePath | undefined, now: KnowledgePath | undefined) {
  if (!end?.indexed || end.tracked || !now || now.indexed) return false;
  const worktree = reviewedVersion(end);
  return now.identity === '?\n' + worktree || now.identity === '!\n' + worktree;
}

function matchesProposal(end: KnowledgePath | undefined, now: KnowledgePath | undefined) {
  return now?.identity === end?.identity || isResetAddition(end, now);
}

/** Step 11 writes learnings separately. Only 01e reviews both trees. A changed
 * personal path blocks the whole decline before any checkout or cleanup. */
export async function revertKnowledgeBase(
  worktree: string,
  pathspecs: readonly string[],
  before: KnowledgeBaseline | undefined,
  after?: KnowledgeBaseline | null,
  snapshotError?: string,
  assertOwner?: () => Promise<void>,
): Promise<string[]> {
  const choice = pathspecs.includes(LEARNINGS_DIR)
    ? 'Keep and commit or Apply'
    : 'Keep the knowledge-base sync edits';
  const refuse = (message: string) =>
    new KnowledgeRevertError(
      message +
        ' Retry to reopen the review. Revert the proposal in those files by hand, then choose ' +
        choice +
        '.',
    );
  const checkedSnapshot = async () => {
    try {
      return await fingerprintKnowledge(worktree, pathspecs);
    } catch (error) {
      throw refuse(snapshotFailure(error, pathspecs));
    }
  };
  if (before?.openRun) {
    const current = await checkedSnapshot();
    const interrupted = proposalPaths(before, current);
    if (interrupted.length)
      throw refuse(
        'The interrupted knowledge run left unverified edits in ' + fileList(interrupted),
      );
    if (after === null && snapshotError) throw refuse(snapshotError);
    return [];
  }
  if (!before || !after) {
    // An old review has no authority to undo edits. A verified clean tree
    // needs no destructive action and can safely acknowledge the decline.
    const current = await checkedSnapshot();
    if (current.dirty.every((entry) => entry.identity.startsWith('!'))) return [];
    throw refuse(
      snapshotError ?? 'No complete knowledge-base baseline and end snapshot were saved.',
    );
  }
  const proposed = proposalPaths(before, after);
  if (!proposed.length) return [];
  if (snapshotError) throw refuse(snapshotError + ' ' + fileList(proposed));
  const prior = byPath(before);
  const end = byPath(after);
  const current = await checkedSnapshot();
  if (before.head !== after.head || before.head !== current.head)
    throw refuse('Knowledge-base HEAD changed since sync. ' + fileList(proposed));
  const now = byPath(current);
  // A prior delivery can finish the checkout before its receipt is saved.
  // Absence on both sides also means the path is already back at its baseline.
  const paths = proposed.filter((file) => now.get(file)?.identity !== prior.get(file)?.identity);
  const saved = new Set(before.overlaps);
  const overlap = new Set<string>();
  for (const file of paths) {
    const expected = end.get(file);
    const actual = now.get(file);
    if (saved.has(file) || prior.has(file) || !matchesProposal(expected, actual)) overlap.add(file);
  }
  if (overlap.size)
    throw refuse('Personal edits overlap the proposal in ' + fileList([...overlap]));
  const proposal = paths.map((file) => now.get(file)!);
  const run = async (args: string[], entries: KnowledgePath[]) => {
    if (!entries.length) return;
    await assertOwner?.();
    const result = await gitRun(worktree, [
      ...args,
      '--',
      ...entries.map((entry) => `:(top,literal)${entry.path}`),
    ]);
    if (gitGaveNoAnswer(result))
      throw refuse(
        'The declined knowledge-base edits could not be reverted because git gave no answer. ' +
          fileList(paths),
      );
    if (result.code !== 0)
      throw refuse('Knowledge-base edits may remain after revert. ' + fileList(paths));
  };
  await run(
    ['checkout', before.head],
    proposal.filter((entry) => entry.tracked),
  );
  const added = proposal.filter((entry) => !entry.tracked);
  // A checkout overlays the index and clean skips indexed files. Reset only
  // additions absent from the pinned commit before removing their worktree copies.
  await run(
    ['reset', '--quiet', before.head],
    added.filter((entry) => entry.indexed),
  );
  // Reset can leave force-added files ignored. Keep clean scoped to their literal paths.
  await run(['clean', '-fqx'], added);
  if (paths.length) {
    const checked = await checkedSnapshot();
    const remaining = byPath(checked);
    if (checked.head !== before.head || paths.some((file) => remaining.has(file)))
      throw refuse(
        'Uncommitted knowledge-base or learning edits remain after revert. ' + fileList(paths),
      );
  }
  return paths.sort();
}
