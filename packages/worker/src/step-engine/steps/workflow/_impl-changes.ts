import { isResourceLimitError } from '@haive/shared/fs-safe';
import type { ImplementationFileSet, ChangedLineNotes, HeadSnapshot } from '@haive/shared/step';
export type { ImplementationFileSet, ChangedLineNotes, FileCoverage } from '@haive/shared/step';
import type { DiffHunk, DiffFile } from '@haive/shared/step/review';
import { parseChangedLineRanges, parseDiffHunks } from '@haive/shared/step/review';
export {
  changedFilesBlock,
  fileCoverage,
  parseChangedLineRanges,
  assertReviewableChange,
  isListableName,
} from '@haive/shared/step/review';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepContext } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { GIT_MAX_BUFFER } from '../../../repo/git-push.js';
import { gitExec, gitRun } from '../../../repo/git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import { forkBaseOf, type ForkBase } from '../../../repo/task-worktree.js';
import { mergeBaseAnswered, resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';
import { parsePorcelainZ } from './_commit-diff.js';
import { nestedRepositoryHead } from '../../../repo/nested-repository.js';
import { loadHistoricalFixTargetStepId } from '../../fix-consumer.js';

/** How many changed files a prompt lists. The cap is for prompt size; what matters
 *  is that a list cut down to it says so — see changedFilesBlock. */
export const MAX_LISTED_FILES = 100;

/** Only 08a requests deletion-inclusive paths and proof of ordinary edits. */
export interface BrowserFileSet extends ImplementationFileSet {
  browserScan?: { version: 1; ordinaryEdits: boolean };
}

/** What a step's `detected` may actually hold.
 *
 *  `string[]` is the pre-coverage shape and is NOT dead: `step-runner.ts` replays a
 *  step's stored `detect_output` and only re-runs detect() when it is null, so a task
 *  in flight when this shipped reaches apply() and buildPrompt() carrying a bare array.
 *  Both readers below take it rather than assuming the new shape.
 */
type MaybeFileSet = ImplementationFileSet | string[] | undefined;

/** `value` as the new shape, or null for anything else — a bare array included. */
function asFileSet(value: MaybeFileSet): ImplementationFileSet | null {
  if (!value || Array.isArray(value) || !Array.isArray(value.files)) return null;
  return value;
}

/** How much of a failed scan's own error text is quoted back. */
const MAX_SCAN_ERROR_CHARS = 300;

/** What a set records when the committed half could not be read; git's own message is not quoted. */
const COMMITTED_CHANGE_UNREAD = 'the change committed since the fork point could not be read';

/** What the dirty-worktree scan produced, and whether it ran at all.
 *
 *  It used to swallow its failure and answer `[]`, which made "git status could not run"
 *  and "nothing has changed" the same value. They are different facts and a human acts
 *  on them differently — a poisoned or half-repaired worktree (the state
 *  `git worktree repair` in removeWorktreeDir exists for) versus an implementation that
 *  wrote nothing — so the empty-set guard below has to be able to tell them apart. */
interface DirtyScan {
  files: string[];
  /** Paths git reports as untracked (`??`). They appear in no diff at all — there is no
   *  old side to diff against — so the line notes have to learn "new file" from here. */
  untracked: string[];
  nestedRepositories: NonNullable<ImplementationFileSet['nestedRepositories']>;
  /** The `git status` failure, or null when the scan ran (a clean tree is a RESULT). */
  error: string | null;
}

/** Currently-dirty paths in the worktree, as FILES.
 *
 *  `-uall` is load-bearing, not a tidy-up. Plain `--porcelain` collapses a wholly-untracked
 *  DIRECTORY into one entry — on a DDEV worktree, literally `?? .ddev/` — and git never
 *  descends into it, so the nested `.ddev/.gitignore` that excludes every generated artifact
 *  is never consulted. That directory then reached six steps as a changed "file", and five
 *  different reviewers independently opened it and reported the generated compose/build
 *  output inside. MEASURED before the fix: 474 recurring (reviewer, file) groups and 1,848
 *  finding rows, one of them re-raised across 19 rounds, none of them fixable — DDEV rewrites
 *  those files on every start.
 *
 *  Deferring to git's own ignore rules is the invariant; a hardcoded `.ddev` exclusion list
 *  would rot the moment DDEV renames an artifact, and would fix only DDEV. Any untracked
 *  directory had this bug.
 *
 *  Cost: a repo with a large un-gitignored untracked tree now enumerates it and can crowd
 *  `MAX_LISTED_FILES`. That cap already reports `truncated` rather than hiding the cut. */
async function dirtyWorktreeFiles(
  worktreePath: string,
  signal?: AbortSignal,
  propagateResourceErrors = false,
  gitCwd = worktreePath,
  options: { browserScan?: 1; trackedOnly?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<DirtyScan> {
  try {
    // -z keeps a name literal; plain porcelain C-quotes one with a space or a non-ASCII byte.
    const { stdout } = await gitExec(
      [
        '--no-optional-locks',
        'status',
        '--porcelain',
        '-z',
        options.trackedOnly ? '--untracked-files=no' : '-uall',
        ...(options.trackedOnly ? ['--ignore-submodules=all'] : []),
        ...(options.browserScan ? ['--ignore-submodules=none'] : []),
      ],
      { cwd: gitCwd, maxBuffer: GIT_MAX_BUFFER, signal, env: options.env },
    );
    const files: string[] = [];
    const untracked: string[] = [];
    const nestedRepositories: NonNullable<ImplementationFileSet['nestedRepositories']> = {};
    for (const entry of parsePorcelainZ(stdout)) {
      files.push(entry.path);
      if (options.trackedOnly && entry.oldPath && (entry.x === 'R' || entry.y === 'R'))
        files.push(entry.oldPath);
      if (entry.x === '?' && entry.y === '?') {
        untracked.push(entry.path);
        // -uall expands ordinary directories, but never an embedded checkout.
        if (entry.path.endsWith('/')) {
          const head = await nestedRepositoryHead(
            worktreePath,
            entry.path,
            async (cwd, args, env, io) => {
              const result = await gitRun(cwd, ['--no-optional-locks', ...args], env, {
                ...io,
                signal,
              });
              if (propagateResourceErrors && isResourceLimitError({ code: result.noExit }))
                throw Object.assign(new Error('Git could not start due to a resource limit.'), {
                  code: result.noExit,
                });
              return result;
            },
          );
          if (head)
            nestedRepositories[entry.path] = head.commit === null ? 'unborn' : 'with commits';
        }
      }
    }
    return { files, untracked, nestedRepositories, error: null };
  } catch (err) {
    if (propagateResourceErrors && isResourceLimitError(err)) throw err;
    const detail = err as { stderr?: unknown; message?: unknown };
    const stderr = typeof detail.stderr === 'string' ? detail.stderr.trim() : '';
    const message = typeof detail.message === 'string' ? detail.message.trim() : String(err);
    const reason = stderr || message || 'git status failed';
    // The reason is quoted into a task-level error message, so it is bounded — and the
    // cut is stated, the same way the changed-file cap states its own.
    return {
      files: [],
      untracked: [],
      nestedRepositories: {},
      error:
        reason.length > MAX_SCAN_ERROR_CHARS
          ? `${reason.slice(0, MAX_SCAN_ERROR_CHARS)} (truncated)`
          : reason,
    };
  }
}

/** Read root status immediately after HEAD, before the snapshot inventory is available.
 *  This caller skips untracked enumeration and submodule interior checks. */
export async function collectSnapshotRootChanges(
  worktreePath: string,
  signal?: AbortSignal,
  gitCwd = worktreePath,
  env?: NodeJS.ProcessEnv,
): Promise<DirtyScan> {
  return dirtyWorktreeFiles(worktreePath, signal, true, gitCwd, { trackedOnly: true, env });
}

/** Filter before capping, once the issued snapshot supplies its tracked inventory. */
export function snapshotRootChanges(
  scan: DirtyScan,
  tracked: ReadonlySet<string>,
  limit = MAX_LISTED_FILES,
): HeadSnapshot['changed'] {
  const all = [...new Set(scan.files.filter((p) => tracked.has(p)))];
  return {
    files: all.slice(0, limit),
    truncated: all.length > limit,
    scanError: scan.error,
  };
}

/** Ceiling on the raw `git diff` output read for line ranges. `--unified=0` still prints
 *  every changed line, so a very large change is megabytes; execFile's 1 MB default would
 *  reject it and cost the notes entirely. Exceeding this is not fatal — no notes are
 *  recorded and the fence falls back to whole-file scope. */
const MAX_DIFF_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * The ref this task's change should be measured against.
 *
 * The merge-base, NOT `HEAD`: the two execution paths commit differently and only the fork
 * point covers both. Single-agent work is still uncommitted at review time, so `git diff
 * HEAD` is the change — and there merge-base(HEAD, base) IS HEAD, so nothing moves. DAG
 * execution commits every issue (dag-executor.ts) and merges them in, so at review time the
 * tree is CLEAN and `git diff HEAD` is empty; diffing the fork point recovers the whole
 * change. `git diff <ref>` compares the WORKING TREE to that ref, so one call covers
 * committed and uncommitted work together.
 *
 * Falls back to HEAD when the base branch is unknown or gone, and to null when even HEAD
 * does not resolve. Every failure ends in fewer notes, never wrong ones.
 */
export async function resolveDiffBase(
  worktreePath: string,
  baseBranch: string | ForkBase | null,
  timeout?: number,
  forkPointOnly = false,
  signal?: AbortSignal,
  propagateResourceErrors = false,
  gitCwd = worktreePath,
): Promise<string | null> {
  if (baseBranch) {
    let unanswered = false;
    try {
      const sha = await resolveForkPoint(gitCwd, baseBranch, {
        timeout,
        signal,
        onResult: (result) => {
          if (propagateResourceErrors && isResourceLimitError({ code: result.noExit }))
            throw Object.assign(new Error('Git could not start due to a resource limit.'), {
              code: result.noExit,
            });
          if (!mergeBaseAnswered(result) && result.noExit === undefined) unanswered = true;
        },
      });
      if (sha) return sha;
    } catch (err) {
      if (propagateResourceErrors && isResourceLimitError(err)) throw err;
    }
    // A git killed at its timeout said nothing, and HEAD would answer a narrower question.
    if (unanswered) return null;
    // base branch renamed, deleted, or unrelated history — fall through to HEAD
  }
  if (forkPointOnly) return null;
  try {
    await gitExec(['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'], {
      cwd: gitCwd,
      timeout,
      signal,
    });
    return 'HEAD';
  } catch (err) {
    if (propagateResourceErrors && isResourceLimitError(err)) throw err;
    return null;
  }
}

async function readChangeDiff(
  worktreePath: string,
  baseBranch: string | ForkBase | null,
  signal?: AbortSignal,
  denyContent?: (path: string) => boolean,
  propagateResourceErrors = false,
  gitCwd = worktreePath,
  browserScan?: 1,
): Promise<string | null> {
  const base = await resolveDiffBase(
    worktreePath,
    baseBranch,
    undefined,
    false, // Prompt notes can use HEAD. The committed path scan still requires the fork point.
    signal,
    propagateResourceErrors,
    gitCwd,
  );
  if (!base) return null;
  const paths = denyContent
    ? await readChangedPaths(worktreePath, baseBranch, {
        includeDeleted: true,
        signal,
        propagateResourceErrors,
        gitCwd,
      })
    : undefined;
  if (paths === null) return null;
  const pathspecs = paths?.filter((p) => !denyContent!(p)).map((p) => ':(literal)' + p);
  if (pathspecs?.length === 0) return '';
  try {
    const { stdout } = await gitExec(
      // quotePath=false keeps a non-ASCII path literal so it still matches the file set.
      // --no-renames keeps every path on its own diff entry, so a renamed file is annotated
      // under the name it now has on disk.
      [
        '--no-optional-locks',
        '-c',
        'core.quotePath=false',
        'diff',
        '--unified=0',
        ...(browserScan ? ['--no-textconv', '--ignore-submodules=none'] : []),
        '--no-color',
        '--no-renames',
        base,
        '--',
        ...(pathspecs ?? []),
      ],
      { cwd: gitCwd, env: STORED_OBJECTS_GIT_ENV, maxBuffer: MAX_DIFF_BUFFER_BYTES, signal },
    );
    return stdout.toString();
  } catch (err) {
    if (propagateResourceErrors && isResourceLimitError(err)) throw err;
    return null;
  }
}

/** A binary or mode-only change prints no ---/+++ line, so only this list names its path.
 *  A deleted path has no lines to scope, so it is left out unless `includeDeleted`. A git that
 *  outlives `timeoutMs` is killed and the list is null. `forkPointOnly` makes an unresolved fork
 *  point null too, where HEAD would otherwise stand in. */
export async function readChangedPaths(
  worktreePath: string,
  baseBranch: string | ForkBase | null,
  options: {
    includeDeleted?: boolean;
    /** Collect paths with unchanged regular, non-executable mode in the same name scan. */
    ordinaryEdits?: Set<string>;
    timeoutMs?: number;
    forkPointOnly?: boolean;
    signal?: AbortSignal;
    propagateResourceErrors?: boolean;
    gitCwd?: string;
    ignoreSubmodules?: 'none';
    /** A caller sharing one frozen fork point across inventories; null means unavailable. */
    resolvedBase?: string | null;
  } = {},
): Promise<string[] | null> {
  const gitCwd = options.gitCwd ?? worktreePath;
  const base =
    options.resolvedBase === undefined
      ? await resolveDiffBase(
          worktreePath,
          baseBranch,
          options.timeoutMs,
          options.forkPointOnly,
          options.signal,
          options.propagateResourceErrors,
          options.gitCwd,
        )
      : options.resolvedBase;
  if (!base) return null;
  try {
    const { stdout } = await gitExec(
      [
        '--no-optional-locks',
        'diff',
        options.ordinaryEdits ? '--raw' : '--name-status',
        '-z',
        '--no-renames',
        ...(options.ignoreSubmodules === 'none' ? ['--ignore-submodules=none'] : []),
        base,
        '--',
      ],
      {
        cwd: gitCwd,
        env: STORED_OBJECTS_GIT_ENV,
        timeout: options.timeoutMs,
        signal: options.signal,
      },
    );
    const fields = stdout.split('\0');
    const paths: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      // --raw -z has the same two fields per path with --no-renames. Its first
      // field also proves both modes, distinguishing text edits from links and gitlinks.
      const status = fields[i]!;
      const path = fields[i + 1]!;
      if (/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(status)) options.ordinaryEdits?.add(path);
      if (options.includeDeleted || !status.endsWith('D')) paths.push(path);
    }
    return paths;
  } catch (err) {
    if (options.propagateResourceErrors && isResourceLimitError(err)) throw err;
    return null;
  }
}

/** Paths deleted by commits since the fork point, named exactly: the unified diff misses some. */
async function readCommittedDeletions(
  worktreePath: string,
  baseBranch: string | ForkBase | null,
  options: {
    forkPointOnly?: boolean;
    signal?: AbortSignal;
    propagateResourceErrors?: boolean;
    gitCwd?: string;
  } = {},
): Promise<string[] | null> {
  const gitCwd = options.gitCwd ?? worktreePath;
  const base = await resolveDiffBase(
    worktreePath,
    baseBranch,
    undefined,
    options.forkPointOnly,
    options.signal,
    options.propagateResourceErrors,
    options.gitCwd,
  );
  if (!base) return null;
  try {
    const { stdout } = await gitExec(
      ['--no-optional-locks', 'diff', '--name-status', '-z', '--no-renames', base, 'HEAD', '--'],
      { cwd: gitCwd, env: STORED_OBJECTS_GIT_ENV, signal: options.signal },
    );
    const fields = stdout.split('\0');
    const paths: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i] === 'D') paths.push(fields[i + 1]!);
    }
    return paths;
  } catch (err) {
    if (options.propagateResourceErrors && isResourceLimitError(err)) throw err;
    return null;
  }
}

/** True when holders delivered all this task was asked to build and the task has no change of its
 * own (cross-task claims): the review steps refuse an empty change set, and the simplifier would
 * fill it with code this task did not write. The change is read each time, because a step after
 * the implementation (08b's tests, an applied 08e insight) can write work that needs a review; one
 * that cannot be read counts as a change. The holder's code never does: it came in from the
 * local base branch, which the change is measured against. */
export async function implementationSupplied(ctx: StepContext): Promise<boolean> {
  if (!(await holdersSuppliedAll(ctx))) return false;
  const worktree = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
  const path = (worktree?.output as { worktreePath?: string } | null)?.worktreePath;
  if (!path) return false;
  const change = await collectImplementationFiles(ctx, path);
  return change.files.length === 0 && !change.scanError;
}

async function holdersSuppliedAll(ctx: StepContext): Promise<boolean> {
  const implement = await loadPreviousStepOutput(ctx.db, ctx.taskId, '07-phase-2-implement');
  const source = (implement?.output as { source?: string } | null)?.source;
  if (source) return source === 'claim_supplied';
  // The issue rows, not 06c's counts: a replanner may add issues after its detect ran.
  const issues = await ctx.db
    .select({ resolution: schema.taskDagIssues.resolution })
    .from(schema.taskDagIssues)
    .where(eq(schema.taskDagIssues.taskId, ctx.taskId));
  return issues.length > 0 && issues.every((issue) => issue.resolution === 'supplied_by_holder');
}

/**
 * Files the implementation touched, for post-implementation steps (3.5
 * simplification, Phase 4 validation): the single-agent 07 output's
 * `filesTouched` when present, else the union of the DAG issues'
 * `filesModified`, plus currently-dirty worktree files (single-agent work is
 * still uncommitted at this point) and the files the commits since the fork
 * point deleted or changed. Deduped, capped for prompt size — and the cap is
 * reported rather than applied silently.
 */
export async function collectImplementationFiles(
  ctx: StepContext,
  worktreePath: string,
  options: {
    maxRound?: number;
    browserScan?: 1;
    signal?: AbortSignal;
    denyContent?: (path: string) => boolean;
    propagateResourceErrors?: boolean;
    gitCwd?: string;
  } = {},
): Promise<BrowserFileSet> {
  return collectChangeSet(
    worktreePath,
    await taskBaseBranch(ctx, options.maxRound),
    await reportedFiles(ctx, options.maxRound),
    options.signal,
    options.denyContent,
    options.propagateResourceErrors,
    options.gitCwd,
    options.browserScan,
  );
}

/** The change one worktree holds against `baseBranch`, beside the files an agent `files` reported. */
export async function collectChangeSet(
  worktreePath: string,
  baseBranch: string | ForkBase | null,
  files: Set<string>,
  signal?: AbortSignal,
  denyContent?: (path: string) => boolean,
  propagateResourceErrors = false,
  gitCwd = worktreePath,
  browserScan?: 1,
): Promise<BrowserFileSet> {
  const scan = await dirtyWorktreeFiles(worktreePath, signal, propagateResourceErrors, gitCwd, {
    browserScan,
  });
  for (const f of scan.files) files.add(f);

  // Which lines of each file the change wrote. Measured against the fork point, so
  // it covers committed (DAG) and uncommitted (single-agent) work alike — see
  // resolveDiffBase. An untracked file is in no diff at all, so it is named here.
  const diff = await readChangeDiff(
    worktreePath,
    baseBranch,
    signal,
    denyContent,
    propagateResourceErrors,
    gitCwd,
    browserScan,
  );
  const measured: ChangedLineNotes = diff === null ? {} : parseChangedLineRanges(diff);
  // Check before adding the synthetic notes for untracked paths and deletions.
  const textEdits =
    browserScan &&
    diff !== null &&
    !/^[+-].*(?:@generated|automatically generated|do not edit)/im.test(diff)
      ? new Set(Object.keys(measured))
      : null;
  for (const p of scan.untracked) {
    const nested = scan.nestedRepositories[p];
    measured[p] ??= nested ? `nested repository (${nested})` : 'new file';
  }
  // A committed deletion may be unreported, and the sandbox masks git: only this list names it.
  const deletions = await readCommittedDeletions(worktreePath, baseBranch, {
    forkPointOnly: true,
    signal,
    propagateResourceErrors,
    gitCwd,
  });
  for (const p of deletions ?? []) {
    files.add(p);
    measured[p] ??= 'deleted';
  }
  // Last, so a capped list keeps the reported and dirty files.
  const ordinaryEdits = browserScan ? new Set<string>() : undefined;
  const committed = await readChangedPaths(worktreePath, baseBranch, {
    ...(browserScan ? { includeDeleted: true, ignoreSubmodules: 'none', ordinaryEdits } : {}),
    forkPointOnly: true,
    signal,
    propagateResourceErrors,
    gitCwd,
  });
  for (const p of committed ?? []) files.add(p);
  const all = [...files];
  const listed = all.slice(0, MAX_LISTED_FILES);
  // Only the files the prompt will actually list, so the persisted set carries no notes for
  // files nobody was given.
  const changedLines: ChangedLineNotes = {};
  for (const f of listed) {
    const note = measured[f];
    if (note) changedLines[f] = note;
  }

  return {
    ...(browserScan && ordinaryEdits
      ? {
          browserScan: {
            version: browserScan,
            // An unchanged 100644 mode plus a measured text hunk excludes additions,
            // removals, binary and mode-only changes. Never interpret the display note.
            ordinaryEdits:
              textEdits !== null &&
              all.length === ordinaryEdits.size &&
              all.every((path) => ordinaryEdits.has(path) && textEdits.has(path)),
          },
        }
      : {}),
    files: listed,
    total: all.length,
    truncated: listed.length < all.length,
    scanError:
      deletions === null || committed === null
        ? [scan.error, COMMITTED_CHANGE_UNREAD].filter(Boolean).join('; ')
        : scan.error,
    changedLines,
    ...(Object.keys(scan.nestedRepositories).length
      ? {
          nestedRepositories: Object.fromEntries(
            Object.entries(scan.nestedRepositories).filter(([p]) => listed.includes(p)),
          ),
        }
      : {}),
  };
}

export function readDagIssueFiles(db: StepContext['db'], taskId: string) {
  return db
    .select({ filesModified: schema.taskDagIssues.filesModified })
    .from(schema.taskDagIssues)
    .where(eq(schema.taskDagIssues.taskId, taskId));
}

async function reportedFiles(ctx: StepContext, maxRound?: number): Promise<Set<string>> {
  const files = new Set<string>();
  const implement = await loadPreviousStepOutput(
    ctx.db,
    ctx.taskId,
    await loadHistoricalFixTargetStepId(ctx.db, ctx.taskId),
    maxRound,
  );
  const touched = (implement?.output as { filesTouched?: unknown } | null)?.filesTouched;
  if (Array.isArray(touched)) {
    for (const f of touched) if (typeof f === 'string') files.add(f);
  }
  if (files.size === 0) {
    const issues = await readDagIssueFiles(ctx.db, ctx.taskId);
    for (const row of issues) {
      for (const f of (row.filesModified ?? []) as string[]) files.add(f);
    }
  }
  return files;
}

async function taskBaseBranch(
  ctx: StepContext,
  maxRound?: number,
): Promise<string | ForkBase | null> {
  const worktree = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup', maxRound);
  return forkBaseOf(worktree?.output);
}

/** `whole`: no line is known, so every line counts. `ranges`: inclusive, new-side line numbers. */
export interface ChangedFileLines {
  whole: boolean;
  ranges: [number, number][];
}

/** A Map because a path is repository text, and a plain object answers `constructor` for one. */
export type ChangedLineMap = Map<string, ChangedFileLines>;

/** A pure deletion (`+c,0`) has no new-side span; it touches the lines either side of it. */
const hunkLines = ({ start, count }: DiffHunk): [number, number] =>
  count === 0 ? [start, start + 1] : [start, start + count - 1];

/** The lines this change wrote per path, uncapped; null when no scope can be stated. */
export async function collectChangedLineMap(
  ctx: StepContext,
  worktreePath: string,
): Promise<ChangedLineMap | null> {
  const reported = await reportedFiles(ctx);
  const scan = await dirtyWorktreeFiles(worktreePath);
  // Without the scan an untracked file is invisible, and a file nothing names reads as untouched.
  if (scan.error !== null) return null;
  const baseBranch = await taskBaseBranch(ctx);
  const diff = await readChangeDiff(worktreePath, baseBranch);
  const named = await readChangedPaths(worktreePath, baseBranch, { forkPointOnly: true });
  // Without the list a binary or mode-only change is absent, and absent reads as untouched.
  if (named === null) return null;
  const diffed = diff === null ? new Map<string, DiffFile>() : parseDiffHunks(diff);
  // A path git quoted never matches a tool's report, so it would read as untouched.
  if ([...diffed.keys()].some((p) => p.startsWith('"'))) return null;

  const map: ChangedLineMap = new Map();
  for (const [path, file] of diffed) {
    if (!file.deleted) {
      map.set(path, { whole: file.hunks.length === 0, ranges: file.hunks.map(hunkLines) });
    }
  }
  // Named by git status, an agent or the path list, but no hunk says which lines: all count.
  for (const path of [...scan.files, ...reported, ...named]) {
    // A checkout boundary supplies no file lines. In particular it does not put
    // all files inside that independent repository into the parent's lint scope.
    if (Object.hasOwn(scan.nestedRepositories, path.endsWith('/') ? path : `${path}/`)) continue;
    if (!diffed.has(path)) map.set(path, { whole: true, ranges: [] });
  }
  // A measured set containing only nested repositories has no file lines; this is
  // a valid empty scope, not a failed read that should run lint unscoped.
  return map.size > 0 || Object.keys(scan.nestedRepositories).length > 0 ? map : null;
}

/** The sentence a pass after a fix opens with when the fixer's re-read of the change failed. */
export const CHANGE_UNREAD_AFTER_FIX_LEAD = [
  'The change could not be re-read after the last fix, so files that fix created or changed may be',
  'missing from any list above.',
].join('\n');

/** What a prompt says if an empty change set ever reaches it anyway.
 *
 *  `assertReviewableChange` fails the step before any of the four review steps render
 *  this, so it is a backstop and not a path. It exists because the text it replaced —
 *  "Determine the recently-changed files from the workspace and read each in full" —
 *  asked for something the agent cannot do and answered by guessing. */
export const NO_CHANGE_SET_FALLBACK = [
  'No changed-file list was recorded for this change.',
  'Do NOT try to work out what changed. git is unavailable here and the tree you can read is',
  'the whole project, so anything you infer is a guess. Say that you were given no change set,',
  'review nothing, and do NOT report a clean result.',
].join('\n');

/** Documentation file extensions. A change confined to these touches no executable
 *  code, which is what lets a reviewer swap its code dimensions for documentation
 *  ones (07b-phase-4-validate). */
const DOC_EXTENSIONS = ['.md', '.mdx', '.rst', '.adoc'];

/** A `.txt` is prose only by name or location: CMakeLists.txt and requirements.txt are code. */
const PROSE_TXT_NAME = /^(readme|changelog|license|notice|authors|contributing)\.txt$/;

function isDocumentationPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (DOC_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;
  if (!lower.endsWith('.txt')) return false;
  const parts = lower.split('/');
  return (
    PROSE_TXT_NAME.test(parts[parts.length - 1]!) ||
    parts.slice(0, -1).some((d) => d === 'docs' || d === 'doc')
  );
}

/**
 * Whether this change set is documentation only.
 *
 * Fails CLOSED — false is "not established", never "no docs". Four ways to get it:
 * a bare pre-coverage array or a missing set (no coverage was recorded, so nothing
 * can be concluded), a `truncated` set (the unlisted files are unknown, and calling a
 * partial list docs-only is exactly the silent-cap failure `changedFilesBlock`'s
 * coverage notice exists to prevent), a set whose scan of the change failed (the files
 * it would have named are unknown too), and an empty list (a claim about no files).
 *
 * The cost of a wrong true is a code change reviewed by a documentation protocol, so
 * the bar is "every listed path is a doc AND the list is known to be complete".
 */
export function isDocsOnlyChange(
  value: MaybeFileSet,
  options: { allowExtensionlessProse?: boolean } = {},
): boolean {
  const set = asFileSet(value);
  if (!set || set.truncated || set.scanError) return false;
  if (set.files.length === 0) return false;
  return set.files.every(
    (path) =>
      isDocumentationPath(path) ||
      (options.allowExtensionlessProse === true &&
        /^(readme|changelog)(?:[-_][a-z0-9_-]+)?$/i.test(path)),
  );
}
