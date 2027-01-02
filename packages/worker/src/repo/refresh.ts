import { headBoundaryWants, originTrackingArgs, storedFetchSource } from './git-fetch.js';
import { suspendCheckoutSessions } from './interactive-checkout.js';
import { assertRepoJobOwner, ObsoleteRepoJobError, repoJobPredicate } from './job-owner.js';
import { withProjectionMove } from '../project-state/projection-move.js';
import { checkoutWorktreeRefusal } from '@haive/shared/repo-rebuild';
import { CheckoutRepairNeededError } from './repair-needed.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { boundQueryError, safeErrorMessage, scrubErrorPaths } from '@haive/shared/logger';
import { UnrecoverableError } from 'bullmq';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  readdirNoFollow,
  readFileNoFollow,
  removeNoFollow,
  renameNoFollow,
} from '@haive/shared/fs-safe';
import {
  lockRepositoryTasksKey,
  schema,
  withSettledTransaction,
  type Database,
  type DbTx,
} from '@haive/database';
import { lockPlanPatch } from '@haive/shared/plan';
import {
  CHECKOUT_HOLDING_TASK_STATUSES,
  HAIVE_DATA_FILES,
  REPOSITORY_ERROR_CODES,
  logger,
  type RepoJobPayload,
} from '@haive/shared';
import {
  assertCloneUrl,
  copyTree,
  gitClone,
  persistDetection,
  restoreProjectData,
  withRootClaim,
} from './clone.js';
import {
  MOVE_ATTEMPTS,
  putBackAfterFailure,
  putBackProjections,
  recoverAfterMoveFailure,
  restoreProjectionsInTx,
  resyncWithKeptMetadata,
  setAsideHaiveProjections,
  type KeptFiles,
} from '../project-state/set-aside.js';
import { mergeBlockers } from './merge-blockers.js';
import { code } from '../step-engine/markdown-literal.js';
import { fastForwardCheckout, interruptionNotice } from '../step-engine/fast-forward.js';
import { lockPlanMirror, seedPlanBaseFromCheckout } from '../plan/mirror.js';
import { lockProjectState, recoverProjectStateWrite } from '../project-state/write.js';
import { handBackAfterMove, mergeBlockerPaths } from '../step-engine/git-merge.js';
import { GitOperationUnreadableError } from './git-operation.js';
import { GIT_TIMED_OUT, gitGaveNoAnswer, type GitRunResult } from './git-exec.js';
import { provesUnbornHead } from './unborn-head.js';
import {
  buildCredentialHelper,
  detectOrigin,
  gitRun,
  originGitRun,
  scrubSecret,
} from './git-push.js';

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const firstLine = (text: string): string => text.trim().split('\n')[0] ?? '';

/** Rebuild evidence is structural; display copy is always derived from these names. */
function asideNotice(paths: string[]): string | null {
  if (paths.length === 0) return null;
  return `${paths.length === 1 ? 'The previous folder was' : 'Previous folders were'} kept next to the checkout as ${paths.join(', ')}. ${paths.length === 1 ? 'Its' : 'Their'} files and unpushed commits are retained there.`;
}

const originalFailureMessage = Symbol('originalFailureMessage');
type AsideFailure = Error & {
  checkoutAsidePaths: string[];
  [originalFailureMessage]: string;
};

/** Bound-query sanitization deliberately hides the whole exception message. Add only the
 * structural, credential-free sibling names back to the page's failure copy afterwards. */
export function checkoutFailureMessage(err: unknown): string {
  const message = scrubErrorPaths(err);
  if (!boundQueryError(err) || !(err instanceof Error) || !(originalFailureMessage in err))
    return message;
  return [message, asideNotice((err as AsideFailure).checkoutAsidePaths)]
    .filter(Boolean)
    .join('\n\n');
}

async function withAsideReport(
  db: Database,
  payload: RepoJobPayload,
  repoStorageRoot: string,
  rel: string,
  run: (
    recordAsides: (rebuilt?: boolean) => Promise<string[]>,
    notice: (message: string | null) => string | null,
  ) => Promise<void>,
): Promise<void> {
  // Diagnose stale admissions before the first inventory write can reduce the refusal to
  // ownership_changed. Display-copy presence never authorizes a retry's rebuild notice.
  const owned = await assertRepoJobOwner(db, payload.repositoryId);
  let reportNotice = !!owned.refreshJobId && owned.checkoutAsideJobId === owned.refreshJobId;
  let paths: string[] = [];
  const recordAsides = async (rebuilt = false) => {
    if (rebuilt) reportNotice = true;
    const prefix = `${payload.repositoryId}.aside-`;
    // Exact generated names only. Keep files/links; skip empty directory claims left by
    // a death between noReplace's mkdir and rename. Discovery never removes or restores one.
    const found: string[] = [];
    for (const entry of (await readdirNoFollow(repoStorageRoot, path.dirname(rel), {
      strict: true,
    })) ?? []) {
      if (
        !entry.name.startsWith(prefix) ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(entry.name.slice(prefix.length))
      )
        continue;
      if (
        entry.isDirectory() &&
        (
          await readdirNoFollow(repoStorageRoot, `${path.dirname(rel)}/${entry.name}`, {
            strict: true,
          })
        )?.length === 0
      )
        continue;
      found.push(entry.name);
    }
    paths = found.sort();
    const saved = await db
      .update(schema.repositories)
      .set({
        checkoutAsidePaths: paths,
        ...(rebuilt ? { checkoutAsideJobId: owned.refreshJobId } : {}),
      })
      .where(repoJobPredicate(payload.repositoryId))
      .returning({ id: schema.repositories.id });
    if (saved.length === 0) throw new ObsoleteRepoJobError();
    return paths;
  };
  const notice = (message: string | null) =>
    [message, reportNotice ? asideNotice(paths) : null].filter(Boolean).join('\n\n') || null;
  try {
    // Inside the try: a failed first inventory write must still name what the listing found.
    await recordAsides();
    await run(recordAsides, notice);
  } catch (err) {
    if (err instanceof ObsoleteRepoJobError) throw err;
    try {
      // Also covers a lost transaction reply after moveAside, or a failure of its next row write.
      await recordAsides();
    } catch (recordError) {
      logger.warn(
        { err: recordError, repositoryId: payload.repositoryId },
        'checkout aside report could not be persisted',
      );
    }
    if (!reportNotice) throw err;
    const error = (err instanceof Error ? err : new Error(String(err))) as AsideFailure;
    error[originalFailureMessage] ??= error.message;
    error.checkoutAsidePaths = paths;
    error.message = notice(error[originalFailureMessage])!;
    throw error;
  }
}

/** Tasks holding this repository's checkout right now. `rootOnly` counts only tasks with no worktree of
 *  their own (including a latest skipped 01), which work in the checkout itself; `excludeTaskId` leaves out the caller's task. */
export async function checkoutHoldingTasks(
  db: Pick<Database, 'query'>,
  repositoryId: string,
  opts: { excludeTaskId?: string; rootOnly?: boolean } = {},
): Promise<number> {
  const rows = await db.query.tasks.findMany({
    where: and(
      eq(schema.tasks.repositoryId, repositoryId),
      inArray(schema.tasks.status, [...CHECKOUT_HOLDING_TASK_STATUSES]),
      isNull(schema.tasks.deadAt),
      opts.excludeTaskId ? ne(schema.tasks.id, opts.excludeTaskId) : undefined,
      // Mirror decideTaskWorktree: latest Skip overrides audit columns; otherwise columns win,
      // with the latest output as the fallback for tasks created before those columns existed.
      opts.rootOnly
        ? sql<boolean>`coalesce((
            select case
              when latest.status = 'skipped' then true
              when nullif(${schema.tasks.worktreePath}, '') is not null
                or nullif(${schema.tasks.worktreeBranch}, '') is not null then false
              when (jsonb_typeof(latest.output -> 'worktreePath') = 'string'
                    and nullif(latest.output ->> 'worktreePath', '') is not null)
                or (jsonb_typeof(latest.output -> 'branchName') = 'string'
                    and nullif(latest.output ->> 'branchName', '') is not null) then false
              else true
            end
            from task_steps as latest
            where latest.task_id = ${schema.tasks.id} and latest.step_id = '01-worktree-setup'
            order by latest.round desc limit 1
          ), nullif(${schema.tasks.worktreePath}, '') is null
             and nullif(${schema.tasks.worktreeBranch}, '') is null)`
        : undefined,
    ),
    columns: { id: true },
  });
  return rows.length;
}

const holdingRefusal = (holding: number): string =>
  `Not refreshed: ${plural(holding, 'task')} ${holding === 1 ? 'is' : 'are'} using this repository. Refresh once ${holding === 1 ? 'it finishes' : 'they finish'}.`;

const whyNoAnswer = (res: GitRunResult): string =>
  res.noExit ?? (res.code === GIT_TIMED_OUT ? 'timed out' : `git exited ${res.code}`);

/** What a gitfile starts with, byte for byte. */
const GITFILE_PREFIX = Buffer.from('gitdir: ');

/** Said when git answered with an exit status of its own and no structure proves the checkout dead:
 *  another Retry reads the same bytes and gets the same answer. */
const REPAIR_ADVICE =
  'Retry cannot help until the checkout is repaired. Removing the repository deletes this checkout, including any commit that was never pushed.';

/** A git work tree whose top level is `dest` itself and that has a commit to stand on.
 *  `unusable`: a different top level, a positively unborn branch, `dest` itself absent or not a
 *  directory when git gave no answer, or, after `--show-cdup` exited non-zero, a `.git` that strict no-follow reads
 *  prove is not what git requires: absent; a directory without HEAD, with a HEAD that is neither a
 *  `ref:` line nor an object id, or without objects/ or refs/ (unless a commondir names their
 *  home); a file that does not start with `gitdir: `; or a file naming a gitdir inside `dest` that
 *  is absent.
 *  `unknown`: git gave no answer while `dest` is a directory, or exited non-zero over a `.git` those
 *  reads cannot prove dead (a corrupt config, unreadable, linked or external metadata), or a HEAD
 *  read other than exit 0, unless an exit 1 is positively unborn. `repairNeeded` marks the ones
 *  where git answered with an exit status of its own.
 *  An ordinary refresh never rebuilds unknown metadata; explicit recovery may retain it aside. */
export async function usableCheckout(
  dest: string,
): Promise<'usable' | 'unusable' | { unknown: string; repairNeeded?: true }> {
  const cdup = await gitRun(dest, ['rev-parse', '--show-cdup']);
  if (gitGaveNoAnswer(cdup)) {
    try {
      const there = await lstatNoFollow(path.dirname(dest), path.basename(dest), { strict: true });
      return there?.kind === 'directory' ? { unknown: whyNoAnswer(cdup) } : 'unusable';
    } catch (err) {
      logger.warn({ err, dest }, 'checkout directory unreadable after git gave no answer');
      return { unknown: whyNoAnswer(cdup) };
    }
  }
  if (cdup.code !== 0) {
    // Exit codes cannot distinguish corrupt config from a dead .git. Rebuild only when strict
    // no-follow reads prove that what git requires is missing or cannot be what it requires;
    // everything else stays unknown.
    try {
      const entry = await lstatNoFollow(dest, '.git', { strict: true });
      if (entry === null) return 'unusable';
      if (entry.kind === 'directory') {
        // git takes a HEAD that starts with `ref:` or with an object id; the first 40 bytes tell.
        const head = await readFileNoFollow(dest, '.git/HEAD', { strict: true, maxBytes: 40 });
        if (head === null) return 'unusable';
        const start = head.data.toString('latin1');
        if (!start.startsWith('ref:') && !/^[0-9a-f]{40}/i.test(start)) return 'unusable';
        // A commondir file moves objects/ and refs/ to the directory it names.
        if ((await lstatNoFollow(dest, '.git/commondir', { strict: true })) === null) {
          for (const part of ['objects', 'refs']) {
            if ((await lstatNoFollow(dest, `.git/${part}`, { strict: true })) === null) {
              return 'unusable';
            }
          }
        }
      } else if (entry.kind === 'file') {
        const read = await readFileNoFollow(dest, '.git', { strict: true, maxBytes: 4096 });
        if (read && !read.data.subarray(0, GITFILE_PREFIX.length).equals(GITFILE_PREFIX)) {
          return 'unusable';
        }
        const gitfile = read?.data.toString('utf8');
        if (
          read &&
          !read.truncated &&
          gitfile !== undefined &&
          Buffer.from(gitfile).equals(read.data)
        ) {
          // Git removes trailing CR/LF from a gitfile; spaces belong to the directory name.
          const gitdir = gitfile.slice(GITFILE_PREFIX.length).replace(/[\r\n]+$/, '');
          // Git opens ".." through the file system, behind any link on the way; path.resolve
          // collapses it by its text. A gitdir with one cannot be judged absent from its text.
          if (!gitdir.split('/').includes('..')) {
            const rel = path.relative(dest, path.resolve(dest, gitdir));
            if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
              if ((await lstatNoFollow(dest, rel, { strict: true })) === null) return 'unusable';
            }
          }
        }
      }
    } catch (err) {
      // An unreadable entry cannot prove that rebuilding is safe.
      logger.warn(
        { err, dest },
        'checkout structure unreadable after git failed; leaving it unknown',
      );
    }
    logger.warn(
      { dest, code: cdup.code, reason: whyNoAnswer(cdup) },
      'git exited non-zero over a checkout nothing proves dead; leaving it unknown',
    );
    return { unknown: whyNoAnswer(cdup), repairNeeded: true };
  }
  if (cdup.stdout.trim() !== '') return 'unusable';
  const head = await gitRun(dest, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.code === 0) return 'usable';
  if (head.code === 1) {
    if (await provesUnbornHead(dest)) return 'unusable';
    return {
      unknown: 'HEAD is unresolved and an unborn branch could not be proved',
      repairNeeded: true,
    };
  }
  if (gitGaveNoAnswer(head)) return { unknown: whyNoAnswer(head) };
  logger.warn(
    { dest, code: head.code, reason: whyNoAnswer(head) },
    'git exited other than 0 or 1 reading HEAD; leaving the checkout unknown',
  );
  return { unknown: whyNoAnswer(head), repairNeeded: true };
}

interface RefreshSource {
  label: string;
  /** Fetches `branch` into FETCH_HEAD, then any `wants`; answers git's first error line, or null. */
  fetch(branch: string, extra: string[], wants?: string[]): Promise<string | null>;
}

async function sourceFor(
  db: Database,
  payload: RepoJobPayload,
  dest: string,
): Promise<RefreshSource | null> {
  if (payload.source === 'local_path') {
    const folder = storedFetchSource(payload)?.address;
    if (!folder) return null;
    return {
      label: 'the folder it was imported from',
      fetch: async (branch, extra, wants = []) => {
        const res = await gitRun(
          dest,
          ['fetch', ...extra, '--', folder, `refs/heads/${branch}`, ...wants],
          undefined,
          { allowFileTransport: true },
        );
        return res.code === 0 ? null : firstLine(res.stderr || res.stdout);
      },
    };
  }
  if (!(await detectOrigin(dest))) return null;
  return {
    label: 'its remote',
    fetch: async (branch, extra, wants = []) => {
      const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
      const argv: string[] = [];
      let secret: string | null = null;
      if (payload.credentialsId) {
        try {
          const helper = await buildCredentialHelper(
            db,
            payload.credentialsId,
            payload.userId,
            payload.remoteUrl,
          );
          secret = helper.secret;
          Object.assign(env, helper.env);
          argv.push(...helper.argv);
        } catch (err) {
          return `the stored credential could not be read (${safeErrorMessage(err)})`;
        }
      }
      try {
        const res = await originGitRun(
          dest,
          [...argv, 'fetch', ...extra, ...originTrackingArgs(branch), ...wants],
          { db, userId: payload.userId },
          env,
        );
        return res.code === 0 ? null : scrubSecret(firstLine(res.stderr || res.stdout), secret);
      } catch (err) {
        return firstLine(safeErrorMessage(err));
      }
    },
  };
}

/** Only pre-move gates may answer this refusal, after their captured files are put back. */
function unreadableOperationRefusal(err: unknown): string {
  if (!(err instanceof GitOperationUnreadableError)) throw err;
  return `Not refreshed: the checkout could not be checked for an open merge or rebase (${firstLine(err.message)}). The checkout was not moved.`;
}

/** Fast-forward the checkout to its source. Answers why it was left as it was, or null once it is
 *  up to date. `--ff-only` protects local commits and `--no-autostash` keeps conflicting edits in place. */
export const fastForward: typeof fastForwardInMove = (...args) =>
  withProjectionMove(() => fastForwardInMove(...args));

async function fastForwardInMove(
  db: Database,
  payload: RepoJobPayload,
  dest: string,
): Promise<string | null> {
  const head = await gitRun(dest, ['symbolic-ref', '-q', 'HEAD']);
  if (head.code === 1) return 'Not refreshed: the checkout is not on a branch.';
  if (head.code !== 0)
    return `Not refreshed: could not read the checkout's branch (${firstLine(head.stderr || head.stdout)}).`;
  const ref = head.stdout.trim();
  if (!ref.startsWith('refs/heads/')) return 'Not refreshed: the checkout is not on a branch.';
  const branch = ref.slice('refs/heads/'.length);
  let source: RefreshSource | null;
  try {
    source = await sourceFor(db, payload, dest);
  } catch (err) {
    return `Not refreshed: could not read the remote (${firstLine(safeErrorMessage(err))}).`;
  }
  if (!source) return 'Nothing to refresh from: this repository has no remote.';

  const fetchError = await source.fetch(branch, []);
  if (fetchError)
    return `Not refreshed: could not fetch ${branch} from ${source.label} (${fetchError}).`;
  const fetchedHead = await gitRun(dest, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
  if (fetchedHead.code !== 0)
    return `Not refreshed: could not read the fetched commit (${firstLine(fetchedHead.stderr || fetchedHead.stdout)}).`;
  const target = fetchedHead.stdout.trim();
  if (!target) return `Not refreshed: could not read the fetched commit (empty answer).`;

  let base = await gitRun(dest, ['merge-base', 'HEAD', target]);
  // The one deepen can still leave the fork beyond the boundary. Only a
  // complete checkout can establish that the histories have no common ancestor.
  for (let round = 0; base.code === 1; round++) {
    const shallow = await gitRun(dest, ['rev-parse', '--is-shallow-repository']);
    if (shallow.code !== 0 || !['true', 'false'].includes(shallow.stdout.trim())) {
      return `Not refreshed: could not read whether the checkout is shallow (${firstLine(shallow.stderr || shallow.stdout)}).`;
    }
    if (shallow.stdout.trim() === 'false') {
      return `Not refreshed: this checkout and ${source.label} have no history in common.`;
    }
    if (round > 0) return 'Not refreshed: the history is too shallow to find the common ancestor.';
    // Also ask for HEAD's own boundaries, so both sides of the fork deepen. The
    // target was read from FETCH_HEAD above, so these extra entries do not move it.
    const wants = await headBoundaryWants(dest);
    let deepenError = await source.fetch(branch, ['--deepen=50'], wants);
    if (deepenError && wants.length > 0) deepenError = await source.fetch(branch, ['--deepen=50']);
    if (deepenError)
      return `Not refreshed: could not deepen ${branch} from ${source.label} (${deepenError}).`;
    base = await gitRun(dest, ['merge-base', 'HEAD', target]);
  }
  if (base.code !== 0)
    return `Not refreshed: could not read the merge base (${firstLine(base.stderr || base.stdout)}).`;

  const counts = await gitRun(dest, ['rev-list', '--left-right', '--count', `HEAD...${target}`]);
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
  if (counts.code !== 0 || !Number.isInteger(ahead) || !Number.isInteger(behind)) {
    return `Not refreshed: the checkout could not be compared with ${source.label}.`;
  }
  if (ahead! > 0) {
    const theirs =
      behind! > 0 ? `, and ${source.label} has ${plural(behind!, 'commit')} it does not` : '';
    return `Not refreshed: this checkout has ${plural(ahead!, 'commit')} that ${source.label} does not${theirs}. Nothing was changed.`;
  }
  if (behind === 0) return null;

  const fence = (conn: Parameters<typeof checkoutHoldingTasks>[0]) =>
    checkoutHoldingTasks(conn, payload.repositoryId);
  // Under both projection locks, and only while no task holds the checkout: an upgrade that is
  // still writing its record takes the project-state lock, and refuses once its task is no longer
  // holding. The check runs again here so no sweep can rewrite a file between it and the move; a
  // file it finds rewritten ends the transaction unmoved and goes back to the set-aside.
  let asided = false;
  const kept: KeptFiles = new Map();
  const headRead = await gitRun(dest, ['rev-parse', 'HEAD']);
  if (headRead.code !== 0) {
    return `Not refreshed: the checkout's HEAD could not be read (${firstLine(headRead.stderr || headRead.stdout)}).`;
  }
  const before = headRead.stdout.trim();
  for (let attempt = 1; ; attempt++) {
    let aside;
    try {
      aside = await setAsideHaiveProjections(db, payload.repositoryId, dest, fence);
    } catch (err) {
      try {
        if (asided) await putBackAfterFailure(db, payload.repositoryId, dest, kept, err);
      } catch (recovered) {
        return unreadableOperationRefusal(recovered);
      }
      return unreadableOperationRefusal(err);
    }
    if ((aside.outcome === 'refused' || aside.outcome === 'held') && asided) {
      await putBackProjections(db, payload.repositoryId, dest, kept);
    }
    if (aside.outcome === 'refused') {
      return `Not refreshed: ${aside.reason}. The checkout was not moved.`;
    }
    if (aside.outcome === 'held') return holdingRefusal(aside.holding);
    if (aside.outcome === 'set-aside') {
      asided = true;
      for (const [file, was] of aside.kept) if (!kept.has(file)) kept.set(file, was);
    }

    let moved;
    try {
      moved = await db.transaction(async (tx) => {
        // Every task's start and every revival take this lock, so none lands between the fence and the move.
        await lockRepositoryTasksKey(tx, payload.repositoryId);
        let check;
        try {
          check = await restoreProjectionsInTx(tx, payload.repositoryId, dest);
        } catch (err) {
          if (err instanceof GitOperationUnreadableError) return { gateError: err };
          throw err;
        }
        if (check.outcome !== 'clean') return { again: check, merge: null, after: null };
        if ((await checkoutHoldingTasks(tx, payload.repositoryId)) > 0) {
          return { again: check, merge: null, after: null };
        }
        const merge = await fastForwardCheckout(
          dest,
          { ref: `refs/heads/${branch}`, sha: before },
          target,
        );
        return { again: check, merge, after: merge.after };
      });
    } catch (err) {
      if (asided) await recoverAfterMoveFailure(db, payload.repositoryId, dest, kept, before, err);
      throw err;
    }
    if ('gateError' in moved) {
      try {
        if (asided)
          await putBackAfterFailure(db, payload.repositoryId, dest, kept, moved.gateError);
      } catch (recovered) {
        return unreadableOperationRefusal(recovered);
      }
      return unreadableOperationRefusal(moved.gateError);
    }
    const { again, merge: merged, after } = moved;
    if (again.outcome === 'retry' && attempt < MOVE_ATTEMPTS) continue;
    if (after !== null && after !== before) {
      let handBackFailed = false;
      try {
        await handBackAfterMove(dest, before);
      } catch (err) {
        handBackFailed = true;
        throw err;
      } finally {
        try {
          // The move landed; the durable outbox retries projections without failing Refresh.
          await resyncWithKeptMetadata(db, payload.repositoryId, dest, kept, 'refresh');
        } catch (err) {
          if (!handBackFailed) throw err;
          logger.warn(
            { err, repositoryId: payload.repositoryId },
            'projection resync failed after hand-back failure',
          );
        }
      }
    } else if (asided) await putBackProjections(db, payload.repositoryId, dest, kept);
    if (again.outcome === 'refused') {
      return `Not refreshed: ${again.reason}. The checkout was not moved.`;
    }
    if (again.outcome === 'retry') {
      return "Not refreshed: Haive's project files kept changing under the move. The checkout was not moved; refresh again.";
    }
    if (merged === null) return 'Not refreshed: a task started using this repository meanwhile.';
    if (merged.code !== 0) {
      if (after !== before)
        return `Refresh failed: the fast-forward moved the checkout but failed (${firstLine(merged.stderr || merged.stdout)}).`;
      const blockers = mergeBlockers(merged.stderr, {
        paths: await mergeBlockerPaths(dest, before, target),
        formatPath: code,
      });
      if (typeof merged.recovery === 'object') {
        logger.warn(
          {
            repositoryId: payload.repositoryId,
            code: merged.code,
            reason: whyNoAnswer(merged),
          },
          'refresh fast-forward recovery is on hold',
        );
        const detail = blockers ? ` Git refused the merge because ${blockers}.` : '';
        return `Not refreshed: ${merged.recovery.hold}${detail}`;
      }
      const interrupted = interruptionNotice(merged);
      if (interrupted) {
        logger.warn(
          { repositoryId: payload.repositoryId, code: merged.code, reason: whyNoAnswer(merged) },
          'refresh interrupted',
        );
        return `Not refreshed: ${interrupted}`;
      }
      if (blockers) return `Not refreshed: git refused the fast-forward because ${blockers}.`;
      return `Not refreshed: git refused the fast-forward (${firstLine(merged.stderr || merged.stdout)}).`;
    }
    break;
  }
  logger.info(
    { repositoryId: payload.repositoryId, branch, commits: behind },
    'repository fast-forwarded to its source',
  );
  return null;
}

/** Move what stands at `rel` out of the way, keeping it. An empty directory holds nothing to keep. */
async function moveAside(anchor: string, rel: string): Promise<string | null> {
  const info = await lstatNoFollow(anchor, rel, { strict: true });
  if (!info) return null;
  if (info.kind === 'directory' && ((await readdirNoFollow(anchor, rel)) ?? []).length === 0) {
    await removeNoFollow(anchor, rel);
    return null;
  }
  const asideRel = `${rel}.aside-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await renameNoFollow(anchor, rel, asideRel, { noReplace: true });
  return path.join(anchor, asideRel);
}

/** How a rebuild ends once the old folder has been moved aside. BullMQ runs a job that throws again,
 *  `attempts` times, and each run would find what this one left at the checkout and move that
 *  aside once more; an unrecoverable error ends the job, and a person's Retry starts a new one. */
function failedAfterMove(problem: string, cause?: unknown): UnrecoverableError {
  const err = new UnrecoverableError(`Not refreshed: ${problem}.`);
  if (cause !== undefined) err.cause = cause;
  return err;
}

interface RebuildWriteIntent {
  id: string;
  privateReplacement?: string | null;
  stage?: { rel?: unknown } | null;
}

/** The caller holds the task key first. Keep the project-state lock through the decision or rename. */
async function lockAndReadWriteIntent(tx: DbTx, repositoryId: string) {
  await lockProjectState(tx, repositoryId);
  const [row] = await tx
    .select({ intent: schema.projectStateOutbox.writeIntent })
    .from(schema.projectStateOutbox)
    .where(eq(schema.projectStateOutbox.repositoryId, repositoryId))
    .limit(1);
  return row?.intent as RebuildWriteIntent | null | undefined;
}

/** Retain every tree and journal image. Only detach the intent from the next checkout. */
async function detachWriteIntent(
  tx: DbTx,
  repositoryId: string,
  intent: RebuildWriteIntent,
  reason: string,
) {
  await tx
    .update(schema.projectStateOutbox)
    .set({ writeIntent: null })
    .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
  return {
    repositoryId,
    reason,
    privateReplacement: intent.privateReplacement,
    stage: intent.stage?.rel,
  };
}

/** A repository whose checkout is not usable: clone or copy it again, the old folder kept. */
async function rebuild(
  db: Database,
  payload: RepoJobPayload,
  repoStorageRoot: string,
  rel: string,
  dest: string,
  suspendSessions: typeof suspendCheckoutSessions,
  recordAsides: (rebuilt?: boolean) => Promise<string[]>,
): Promise<void> {
  const worktreeRefusal = await checkoutWorktreeRefusal(db, payload.repositoryId, dest);
  if (worktreeRefusal) throw new Error(worktreeRefusal);
  const fromFolder = payload.source === 'local_path' ? payload.localPath : undefined;
  const fromRemote = payload.source === 'local_path' ? undefined : payload.remoteUrl;
  if (!fromFolder && !fromRemote) {
    throw new Error('Nothing to refresh from: this repository has no remote.');
  }
  if (fromRemote) assertCloneUrl(fromRemote, 'refresh');
  // Everything the new tree comes from is proved before the old one is moved: a failure here
  // leaves the checkout where it was.
  if (fromFolder && !(await lstatNoFollow(fromFolder, '', { strict: true }))) {
    throw new Error(
      `Not refreshed: the folder this repository was imported from (${fromFolder}) is gone. Nothing was moved.`,
    );
  }
  // A folder whose own .git is dead copies to a tree that is dead too, and the next refresh
  // would move that aside once more: one full-size folder per refresh, for good.
  if (fromFolder) {
    const source = await usableCheckout(fromFolder);
    if (source === 'unusable') {
      throw new Error(
        `Not refreshed: the folder this repository was imported from (${fromFolder}) is not a usable git checkout. Nothing was moved.`,
      );
    }
    if (source !== 'usable') {
      const message =
        `Not refreshed: the folder this repository was imported from (${fromFolder}) could not be examined (${source.unknown}). Nothing was moved.` +
        (source.repairNeeded ? ' Retry cannot help until that folder is repaired.' : '');
      throw source.repairNeeded
        ? new CheckoutRepairNeededError(message, REPOSITORY_ERROR_CODES.SOURCE_REPAIR_NEEDED)
        : new Error(message);
    }
  }
  const auth =
    fromRemote && payload.credentialsId
      ? await buildCredentialHelper(db, payload.credentialsId, payload.userId, payload.remoteUrl)
      : undefined;
  // Every rebuild moves the journal with the old tree, even when no private restore follows.
  let unreadableIntentId: string | undefined;
  try {
    const pending = await db.transaction(async (tx) => {
      await lockRepositoryTasksKey(tx, payload.repositoryId);
      const intent = await lockAndReadWriteIntent(tx, payload.repositoryId);
      if (intent == null) return null;
      let reason: string | undefined;
      if (typeof intent.privateReplacement === 'string') {
        reason = 'the write belongs to an abandoned private replacement';
      } else if (!(await lstatNoFollow(repoStorageRoot, rel, { strict: true }))) {
        // The tree it journaled is gone; there are no checkout bytes or images to replay here.
        reason = 'the checkout is absent, so its journal cannot be replayed';
      } else if (
        (intent.privateReplacement === undefined ||
          (!payload.recoverCheckout && intent.privateReplacement === null)) &&
        typeof intent.stage?.rel === 'string' &&
        /^\.haive-data\/\.state-writes\/[0-9a-f-]{36}$/.test(intent.stage.rel) &&
        !(await lstatNoFollow(dest, intent.stage.rel, { strict: true }))
      ) {
        // Older workers recorded no tree marker. An earlier ordinary rebuild could also leave
        // a marked journal in an aside, where it cannot be replayed into this checkout.
        reason =
          intent.privateReplacement === undefined
            ? 'the legacy journal stage is absent from the checkout; nothing can be replayed here'
            : 'the marked journal stage is absent from the checkout';
      }
      if (!reason) return { recoverId: intent.id };
      return { detached: await detachWriteIntent(tx, payload.repositoryId, intent, reason) };
    });
    if (pending?.detached)
      logger.warn(pending.detached, 'abandoned project data write intent cleared before rebuild');
    if (pending && 'recoverId' in pending) {
      try {
        // Its journal belongs to the current tree, never to the replacement or a later retry.
        await recoverProjectStateWrite(db, payload.repositoryId, dest);
      } catch (err) {
        if (
          payload.recoverCheckout ||
          !(err instanceof GitOperationUnreadableError) ||
          typeof pending.recoverId !== 'string'
        )
          throw err;
        // A failed rebuild can leave this journal replayable after an in-place Git repair.
        // Keep it attached until the rename transaction takes both locks again.
        unreadableIntentId = pending.recoverId;
      }
    }
  } catch (err) {
    throw new Error(
      `Not refreshed: the pending project data write could not be recovered (${safeErrorMessage(err)}). Nothing was moved.`,
      { cause: err },
    );
  }
  // Ordinary refreshes stay available until they must replace the checkout. Commit this
  // status before the rename: a write inside its transaction would remain invisible to
  // archive, Terminal and Editor readers while the public checkout is being moved.
  const escalated = await db
    .update(schema.repositories)
    .set({
      status: 'cloning',
      checkoutSessionReason: 'draining',
      statusMessage: null,
      updatedAt: new Date(),
    })
    .where(repoJobPredicate(payload.repositoryId))
    .returning({ id: schema.repositories.id });
  if (escalated.length === 0) throw new ObsoleteRepoJobError();
  await db.transaction(async (tx) => {
    await lockRepositoryTasksKey(tx, payload.repositoryId);
    const worktreeRefusal = await checkoutWorktreeRefusal(tx, payload.repositoryId, dest);
    if (worktreeRefusal) throw new Error(worktreeRefusal);
    const holding = await checkoutHoldingTasks(tx, payload.repositoryId);
    if (holding > 0) throw new Error(holdingRefusal(holding));
  });
  const resumeSessions = await suspendSessions(db, payload.repositoryId);
  try {
    await db
      .update(schema.repositories)
      .set({ checkoutSessionReason: null })
      .where(repoJobPredicate(payload.repositoryId));
    // Persist notice ownership before rename: its transaction reply can be lost after
    // the old tree moved. A failed inventory/marker write must prevent that move.
    await recordAsides(true);
    const detached = await db.transaction(async (tx) => {
      // Starts and revivals take this key before writing task state. Recount after the slow
      // preparation, then hold the key only through the rename, never through the clone or copy.
      await lockRepositoryTasksKey(tx, payload.repositoryId);
      const worktreeRefusal = await checkoutWorktreeRefusal(tx, payload.repositoryId, dest);
      if (worktreeRefusal) throw new Error(worktreeRefusal);
      const holding = await checkoutHoldingTasks(tx, payload.repositoryId);
      if (holding > 0) throw new Error(holdingRefusal(holding));
      const current = await lockAndReadWriteIntent(tx, payload.repositoryId);
      const intentChanged =
        unreadableIntentId === undefined ? current != null : current?.id !== unreadableIntentId;
      if (intentChanged)
        throw new Error(
          'Not refreshed: a pending project data write appeared before the rebuild. Nothing was moved; retry after recovery finishes.',
        );
      const cleared = current
        ? await detachWriteIntent(
            tx,
            payload.repositoryId,
            current,
            'the checkout Git state is unreadable',
          )
        : undefined;
      await moveAside(repoStorageRoot, rel);
      return cleared;
    });
    if (detached)
      logger.warn(detached, 'abandoned project data write intent cleared before rebuild');
    await recordAsides();
    // Publish only after the build finishes. A failed or interrupted build must never
    // leave a partial checkout that the next refresh could mistake for ready.
    const stagingRel = `${rel}.rebuild-${randomUUID()}`;
    let restoring = false;
    let published = false;
    try {
      if (fromFolder) {
        await ensureDirNoFollow(repoStorageRoot, stagingRel);
        await copyTree(fromFolder, path.join(repoStorageRoot, stagingRel));
      } else {
        await ensureDirNoFollow(repoStorageRoot, payload.userId);
        await gitClone(fromRemote!, path.join(repoStorageRoot, stagingRel), payload.branch, auth, {
          db,
          userId: payload.userId,
        });
      }
      if (payload.recoverCheckout) {
        // This is still a private replacement, never the preserved aside. No reader may see the
        // source's stale projections before the ordinary writers recreate this install's data.
        const replacement = path.join(repoStorageRoot, stagingRel);
        for (const projection of [
          HAIVE_DATA_FILES.environment,
          HAIVE_DATA_FILES.exclusions,
          HAIVE_DATA_FILES.tooling,
        ]) {
          await removeNoFollow(replacement, projection, { recursive: true });
        }
        const built = await usableCheckout(replacement);
        if (built !== 'usable')
          throw new Error('the private recovery replacement is not a usable checkout');
        // Keep private filesystem output on failure, but commit no base for an unpublished tree.
        // The ordinary writers use savepoints on this transaction; only publication permits the
        // outer commit. A death after rename leaves complete files and the old bases for Retry.
        restoring = true;
        await withSettledTransaction(db, async (tx) => {
          // All domain keys precede repository/record rows. In particular, take the plan keys
          // before the state writer holds the repository row and later calls the plan writer.
          await lockRepositoryTasksKey(tx, payload.repositoryId);
          await lockProjectState(tx, payload.repositoryId);
          await lockPlanMirror(tx, payload.repositoryId);
          await lockPlanPatch(tx, payload.repositoryId);
          // These helpers accept the Database surface; a Drizzle transaction provides it with
          // nested transactions implemented as savepoints, retaining every write in this commit.
          const restoreDb = tx as unknown as Database;
          await restoreProjectData(restoreDb, payload.repositoryId, replacement);
          await assertRepoJobOwner(restoreDb, payload.repositoryId);
          const refusal = await checkoutWorktreeRefusal(tx, payload.repositoryId, dest);
          if (refusal) throw new Error(refusal);
          const holding = await checkoutHoldingTasks(tx, payload.repositoryId);
          if (holding > 0) throw new Error(holdingRefusal(holding));
          await renameNoFollow(repoStorageRoot, stagingRel, rel, { noReplace: true });
          published = true;
        });
      } else {
        const built = await usableCheckout(path.join(repoStorageRoot, stagingRel));
        if (built !== 'usable') {
          const message =
            built === 'unusable'
              ? 'the rebuilt checkout is not usable'
              : `the rebuilt checkout could not be examined (${built.unknown})`;
          const failure = failedAfterMove(message);
          throw typeof built === 'object' && built.repairNeeded
            ? new CheckoutRepairNeededError(failure.message)
            : failure;
        }
        await renameNoFollow(repoStorageRoot, stagingRel, rel, { noReplace: true });
      }
    } catch (err) {
      if (restoring) {
        throw failedAfterMove(
          published
            ? `the restored replacement was published, but the publication transaction failed (${err instanceof Error ? err.message : String(err)})`
            : `the replacement's project data could not be restored or published (${err instanceof Error ? err.message : String(err)}); the private replacement was kept next to the checkout as ${path.basename(stagingRel)}`,
          err,
        );
      }
      try {
        await removeNoFollow(repoStorageRoot, stagingRel, { recursive: true });
      } catch (cleanupErr) {
        logger.warn(
          { err: cleanupErr, stagingRel },
          'unfinished refresh copy could not be removed',
        );
        throw failedAfterMove(
          `the new checkout could not be built (${(err instanceof Error ? err.message : String(err)).trim()}); the unfinished copy was kept next to the checkout as ${path.basename(stagingRel)} because cleanup failed (${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)})`,
          err,
        );
      }
      if (err instanceof UnrecoverableError) throw err;
      throw failedAfterMove(
        `the new checkout could not be built (${(err instanceof Error ? err.message : String(err)).trim()})`,
        err,
      );
    }
    const built = await usableCheckout(dest);
    if (built !== 'usable') {
      const failure = failedAfterMove(
        built === 'unusable'
          ? 'the rebuilt checkout is not usable'
          : `the rebuilt checkout could not be examined (${built.unknown})`,
      );
      throw typeof built === 'object' && built.repairNeeded
        ? new CheckoutRepairNeededError(failure.message)
        : failure;
    }
    await persistDetection(
      db,
      payload.repositoryId,
      dest,
      asideNotice(await recordAsides()),
      ...(payload.recoverCheckout ? [{ preserveProjectData: true } as const] : []),
    );
  } finally {
    resumeSessions();
  }
}

/** Bring a repository's checkout up to its source without deleting anything. */
export async function handleRefresh(
  payload: RepoJobPayload,
  db: Database,
  repoStorageRoot: string,
  suspendSessions: typeof suspendCheckoutSessions = suspendCheckoutSessions,
): Promise<void> {
  const rel = `${payload.userId}/${payload.repositoryId}`;
  const dest = path.join(repoStorageRoot, rel);
  return withRootClaim(
    db,
    payload.repositoryId,
    () =>
      withAsideReport(db, payload, repoStorageRoot, rel, async (recordAsides, notice) => {
        const state = await usableCheckout(dest);
        // A read that never finished stays the transient failure below, not a repair verdict.
        if (payload.checkCheckoutOnly && state === 'unusable') {
          throw new CheckoutRepairNeededError(
            'Not refreshed: the checkout still needs repair. Nothing was moved. Repair it in place or use Rebuild checkout.',
          );
        }
        if (typeof state === 'object' && !payload.recoverCheckout) {
          // Do not import mirrors from a checkout Git cannot examine.
          const Failure = state.repairNeeded ? CheckoutRepairNeededError : Error;
          throw new Failure(
            `Not refreshed: the checkout could not be examined (${state.unknown}). Nothing was moved.` +
              (state.repairNeeded ? ` ${REPAIR_ADVICE}` : ''),
          );
        }
        const usable = state === 'usable';
        const holding = await checkoutHoldingTasks(db, payload.repositoryId);
        if (holding > 0) {
          const refusal = holdingRefusal(holding);
          if (!usable) throw new Error(refusal);
          await persistDetection(db, payload.repositoryId, dest, notice(refusal));
          return;
        }
        // A row stamped before 0196 takes its base from the checkout before a fast-forward moves it,
        // so a failed seed leaves the checkout where it is. A rebuild keeps the old tree aside.
        const seeded = seedPlanBaseFromCheckout(db, payload.repositoryId, dest);
        if (usable) await seeded;
        else
          await seeded.catch((err: unknown) =>
            logger.warn(
              { err, repositoryId: payload.repositoryId },
              'plan base not seeded before rebuild',
            ),
          );
        if (!usable) {
          await rebuild(db, payload, repoStorageRoot, rel, dest, suspendSessions, recordAsides);
          return;
        }
        await persistDetection(
          db,
          payload.repositoryId,
          dest,
          notice(await fastForward(db, payload, dest)),
        );
      }),
    payload.recoverCheckout ? 'rebuild' : 'refresh',
  );
}
