import { and, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { TASK_OUTCOMES, taskOutcomesEnabled } from '@haive/shared';
import { currentOutcomeSql } from '@haive/shared/stats-server';
import { fullCommitSha } from '@haive/shared/forge';
import { openDirNoFollow } from '@haive/shared/fs-safe';
import { isBranchName } from '@haive/shared/git-args';
import { logger, safeErrorDetails } from '@haive/shared/logger';
import { MERGE_LANDED_EVENT, readLandedMerge } from '@haive/shared/merge-left-open';
import { getRedis } from '../redis.js';
import { gitRun } from '../repo/git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from '../repo/stored-objects.js';
import { outcomeId } from './outcome-id.js';

export const REVERT_LIMITS = { days: 30, commits: 200 };
const HOUR = 3600;
const GIT_LIMITS = { maxBuffer: 8 * 1024 * 1024, timeout: 5000, sweepMs: 60_000 };
const log = logger.child({ module: 'outcome-reverts' });

interface Landing {
  taskId: string;
  sha: string;
  paths: string[] | null;
  /** Undefined for a single change, null when the required comparison is unavailable. */
  lastOwn?: string | null;
  branch?: string;
}

interface Checkout {
  repositoryId: string;
  storagePath: string | null;
  localPath: string | null;
  branch: string | null;
}

async function recentLandings(db: Database, since: Date, now: Date) {
  const { tasks, taskEvents, taskSteps, repositories } = schema;
  const checkout = {
    taskId: tasks.id,
    changedPaths: tasks.changedPaths,
    repositoryId: repositories.id,
    storagePath: repositories.storagePath,
    localPath: repositories.localPath,
    branch: repositories.branch,
    commitSha: tasks.commitSha,
    // Gate outputs cover older tasks. Delivery events also survive a reset that
    // overwrites a gate row. DAG commits can precede even the first gate commit.
    compareTip: sql<boolean>`exists (
      select 1 from ${schema.taskDagPlans} as plan
      where plan.task_id = ${tasks.id} and plan.mode = 'dag'
    ) or exists (
      select 1 from ${taskSteps} as gate
      where gate.task_id = ${tasks.id} and gate.step_id = '10-gate-3-commit'
        and gate.output->'committed' = 'true'::jsonb offset 1
    ) or exists (
      select 1 from ${taskEvents} as delivery
      where delivery.task_id = ${tasks.id} and delivery.event_type = 'change_size.delivered'
        and delivery.payload->>'outcome' = 'committed' offset 1
    )`,
  };
  const ready = and(eq(repositories.id, tasks.repositoryId), eq(repositories.status, 'ready'));
  const groups = new Map<string, Checkout & { landings: Landing[] }>();
  function add(
    row: Checkout & {
      taskId: string;
      changedPaths: string[] | null;
      commitSha: string | null;
      compareTip: boolean;
    },
    value: unknown,
    at: Date | null,
    branch?: string,
    // At gate 3's cap we cannot prove coverage. Reserve null for merges
    // without a path record, where the first-parent diff is all we have.
    paths = row.changedPaths?.length === 200 ? [] : row.changedPaths,
  ) {
    if (!at || at < since || at > now) return;
    const sha = fullCommitSha(value);
    if (!sha) {
      log.debug({ taskId: row.taskId }, 'Skipping landing without a full commit id');
      return;
    }
    const group = groups.get(row.repositoryId) ?? { ...row, landings: [] as Landing[] };
    const lastOwn = row.compareTip ? (fullCommitSha(row.commitSha) ?? null) : undefined;
    group.landings.push({ taskId: row.taskId, sha, paths, branch, lastOwn });
    groups.set(row.repositoryId, group);
  }

  // Cleanup can replace the original merge with a squash. Only the replacement
  // on the default branch can match, and a later base sync is not the task's patch.
  const events = await db
    .select({
      ...checkout,
      eventType: taskEvents.eventType,
      payload: taskEvents.payload,
      createdAt: taskEvents.createdAt,
    })
    .from(taskEvents)
    .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
    .innerJoin(repositories, ready)
    .leftJoin(taskSteps, eq(taskSteps.id, taskEvents.taskStepId))
    .where(
      and(
        gte(taskEvents.createdAt, since),
        lte(taskEvents.createdAt, now),
        or(
          eq(taskEvents.eventType, TASK_OUTCOMES.merged),
          and(
            eq(taskEvents.eventType, MERGE_LANDED_EVENT),
            eq(taskSteps.stepId, '12-worktree-cleanup'),
            sql`${taskSteps.mergeResolveState}->'pushed' = 'true'::jsonb`,
          ),
        ),
      ),
    );
  for (const row of events) {
    if (row.eventType === TASK_OUTCOMES.merged) {
      add(row, row.payload?.landedSha, row.createdAt);
    } else {
      const merge = readLandedMerge(row.payload);
      if (merge && merge.mergeStage !== 'base-sync')
        add(row, merge.baseShaAfter, new Date(merge.landedAt), merge.landedOn);
    }
  }

  const pushes = await db
    .select({
      ...checkout,
      stepId: taskSteps.stepId,
      endedAt: taskSteps.endedAt,
      output: taskSteps.output,
      previewPaths: sql<string[] | null>`${taskSteps.detectOutput}->'commitPreview'->'paths'`,
      landedCommit: sql<{
        commit?: unknown;
        paths?: unknown;
      } | null>`${taskSteps.detectOutput}->'landedCommit'`,
      detectedBranch: sql<string | null>`${taskSteps.detectOutput}->>'branch'`,
    })
    .from(taskSteps)
    .innerJoin(tasks, eq(tasks.id, taskSteps.taskId))
    .innerJoin(repositories, ready)
    .where(
      and(
        eq(taskSteps.status, 'done'),
        inArray(taskSteps.stepId, ['11a-gate-4-push', '99-run-app-ready']),
        gte(taskSteps.endedAt, since),
        lte(taskSteps.endedAt, now),
        sql`${taskSteps.output}->'pushed' = 'true'::jsonb`,
      ),
    );
  for (const row of pushes) {
    const session = row.stepId === '99-run-app-ready';
    const output = row.output as Record<string, unknown> | null;
    const branch = session ? row.detectedBranch : output?.branch;
    if (typeof branch !== 'string' || (session && output?.committed !== true)) continue;
    // A Retry after the session commit landed rebuilds the preview without its edits
    // and reuses that commit, so its own recorded paths prove coverage.
    const landed = row.landedCommit;
    const reused =
      session &&
      !!fullCommitSha(landed?.commit) &&
      fullCommitSha(landed?.commit) === fullCommitSha(output?.commitSha);
    const landedPaths = Array.isArray(landed?.paths) ? (landed.paths as string[]) : [];
    add(
      row,
      session ? output?.commitSha : row.commitSha,
      row.endedAt,
      branch,
      session ? (reused ? landedPaths : row.previewPaths) : undefined,
    );
  }
  return [...groups.values()].sort((a, b) => a.repositoryId.localeCompare(b.repositoryId));
}

function offlineGit(cwd: string, signal: AbortSignal, limits = GIT_LIMITS) {
  return async (args: string[], input?: Buffer, absent?: number) => {
    const result = await gitRun(
      cwd,
      ['--git-dir=.', '--bare', ...args],
      {
        ...STORED_OBJECTS_GIT_ENV,
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
      { input, signal, encoding: 'latin1', maxBuffer: limits.maxBuffer, timeout: limits.timeout },
    );
    if (result.code === absent) return '';
    if (result.code !== 0)
      throw Object.assign(new Error('Outcome history unavailable'), { code: result.code });
    return result.stdout;
  };
}

type Git = ReturnType<typeof offlineGit>;

async function coversTask(git: Git, { sha, paths, lastOwn }: Landing, forward: string) {
  // A fast-forward can land a merge of the base into the task branch.
  // Its first-parent diff contains the base changes. A rebased tip can
  // likewise be just the KB commit, even when the forge calls it a merge.
  const parents = (await git(['rev-list', '--parents', '-1', sha, '--']))
    .trim()
    .split(' ')
    .slice(1);
  if (parents.length > 1 && paths === null) return true;
  if (!parents.length || !Array.isArray(paths) || !paths.length) return false;
  // Two rounds can edit exactly the same files. A rebase changes the SHA but
  // can still leave only the last round's patch at the tip.
  if (parents.length === 1 && lastOwn !== undefined) {
    if (!lastOwn || lastOwn === sha) return false;
    const lastPatch = await patchId(git, lastOwn, false);
    if (!lastPatch || lastPatch === forward) return false;
  }
  const names = await git([
    'diff-tree',
    '-r',
    '--name-only',
    '--no-renames',
    '-z',
    sha + '^1',
    sha,
    '--',
  ]);
  const changed = new Set(
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(Buffer.from(names, 'latin1'))
      .split('\0'),
  );
  return paths.every((path) => path && changed.has(path));
}

async function patchId(git: Git, sha: string, reverse: boolean) {
  // Compare a merge against its first parent. An absent parent,
  // empty diff or incomplete read cannot establish an inverse.
  const pair = [sha + '^1', sha];
  const diff = await git([
    'diff-tree',
    '-r',
    '-p',
    '--binary',
    '--no-color',
    '--no-renames',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ...(reverse ? pair.reverse() : pair),
    '--',
  ]);
  if (!diff) return null;
  const id = await git(['patch-id', '--verbatim'], Buffer.from(diff, 'latin1'));
  const patch = fullCommitSha(id.split(' ')[0]);
  if (!patch) throw new Error('Unrecognized patch id');
  return patch;
}

interface HistoryCursor {
  tip: string;
  next: string;
  pending: Set<string>;
}

// A restart can safely repeat a page. Only the database decides which outcome stands.
const rotations = new WeakMap<Database, { start: number; cursors: Map<string, HistoryCursor> }>();

async function currentObservations(db: Database, targets: Landing[]) {
  const { taskEvents } = schema;
  return db
    .select({
      id: taskEvents.id,
      taskId: taskEvents.taskId,
      eventType: taskEvents.eventType,
      payload: taskEvents.payload,
    })
    .from(taskEvents)
    .where(
      and(
        inArray(
          taskEvents.taskId,
          targets.map((target) => target.taskId),
        ),
        inArray(taskEvents.eventType, [TASK_OUTCOMES.reverted, TASK_OUTCOMES.reapplied]),
        currentOutcomeSql(),
      ),
    );
}

async function scan(
  db: Database,
  repo: Checkout & { landings: Landing[] },
  budget: { left: number },
  cursors: Map<string, HistoryCursor>,
  signal: AbortSignal,
  gitLimits: typeof GIT_LIMITS,
) {
  const root = repo.storagePath ?? repo.localPath;
  if (!root) return;
  const dir = await openDirNoFollow(root, '.git');
  try {
    const git = offlineGit(`/proc/self/fd/${dir.fd}`, signal, gitLimits);
    const prefix = 'refs/remotes/origin/';
    const head = await git(['symbolic-ref', '-q', prefix + 'HEAD'], undefined, 1);
    const branch = head
      ? Buffer.from(head.trimEnd().slice(prefix.length), 'latin1').toString('utf8')
      : repo.branch;
    if ((head && !head.startsWith(prefix)) || !branch || !isBranchName(branch)) return;
    const targets = repo.landings.filter((l) => l.branch === undefined || l.branch === branch);
    if (!targets.length) return;
    const remote = prefix + branch;
    const tracking = await git(
      ['rev-parse', '--verify', '--quiet', remote + '^{commit}'],
      undefined,
      1,
    );
    const tip = fullCommitSha(
      tracking.trim() ||
        (await git(['rev-parse', '--verify', 'refs/heads/' + branch + '^{commit}'])).trim(),
    );
    if (!tip) {
      log.debug({ repositoryId: repo.repositoryId }, 'Default branch has no readable tip');
      return;
    }
    const observations = await currentObservations(db, targets);
    const cursor = cursors.get(repo.repositoryId);
    cursors.delete(repo.repositoryId);
    // A changed tip can contain a more recent match. Only resume a proven
    // unmatched suffix of the very same history and observation.
    const resume = cursor?.tip === tip ? cursor : undefined;
    const remaining = targets.flatMap((target) => {
      const previous = observations.find(
        (row) => row.taskId === target.taskId && row.payload?.landedSha === target.sha,
      );
      const boundary = previous
        ? fullCommitSha(
            previous.eventType === TASK_OUTCOMES.reverted
              ? previous.payload?.revertingSha
              : previous.payload?.reapplyingSha,
          )
        : target.sha;
      if (!boundary) {
        log.debug({ taskId: target.taskId }, 'Outcome has no readable history boundary');
        return [];
      }
      const key = JSON.stringify({ ...target, previousId: previous?.id });
      if (tip === boundary || (resume && !resume.pending.has(key))) return [];
      return [{ target, previous, boundary, key }];
    });
    if (!remaining.length) return;
    const boundaries = new Set(remaining.map((row) => row.boundary));
    // The window applies to landings. Commit clocks can predate the forge
    // observation, and --since would stop the walk at the first skewed clock.
    const history = await git([
      'rev-list',
      '--timestamp',
      '--parents',
      '--first-parent',
      '--max-count=' + budget.left,
      resume?.next ?? tip,
      ...(boundaries.size === 1 ? ['^' + remaining[0]!.boundary] : []),
      '--',
    ]);
    if (!history.trim()) return;
    const commits = history
      .trim()
      .split('\n')
      .map((line) => {
        const [stamp, sha, parent] = line.split(' ');
        return { sha: sha!, parent, at: new Date(Number(stamp) * 1000) };
      });
    budget.left -= commits.length;
    const { taskEvents } = schema;
    const pending = new Set<string>();
    const next = fullCommitSha(commits.at(-1)?.parent);
    const patches = new Map<string, string | null>();
    for (const { target, previous, boundary, key } of remaining) {
      if (signal.aborted) return;
      const { taskId, sha } = target;
      try {
        const pos = commits.findIndex((c) => c.sha === boundary);
        if (pos === 0) continue;
        // A busy branch can put the landing behind the scan cap. Prove ancestry
        // before comparing the bounded suffix, even if the branch was rewritten.
        if (
          pos < 0 &&
          (await git(['merge-base', boundary, commits.at(-1)!.sha], undefined, 1)).trim() !==
            boundary
        ) {
          log.debug({ taskId }, 'Outcome boundary is absent from fetched default branch history');
          continue;
        }
        const forward = await patchId(git, sha, false);
        // A recorded observation was written only after coverage passed. Proving it again
        // can need the task's own commit, which a squash landing leaves unreachable.
        if (!forward || (!previous && !(await coversTask(git, target, forward)))) {
          log.debug({ taskId, sha }, 'Landing does not establish coverage of the whole task');
          continue;
        }
        const inverse = await patchId(git, sha, true);
        if (!inverse || inverse === forward) {
          log.debug({ taskId }, 'Landing has no distinguishable patch direction');
          continue;
        }
        let last: { sha: string; at: Date; reverted: boolean } | undefined;
        // rev-list starts at the tip. Only a read failure before the first
        // match leaves the latest direction unknown.
        for (const commit of commits) {
          if (commit.sha === boundary) break;
          if (!patches.has(commit.sha))
            patches.set(commit.sha, await patchId(git, commit.sha, false));
          const patch = patches.get(commit.sha);
          if (patch === inverse || patch === forward) {
            last = { ...commit, reverted: patch === inverse };
            break;
          }
        }
        if (!last) {
          if (pos < 0 && next && next !== boundary) pending.add(key);
          continue;
        }
        if (!previous && !last.reverted) continue;
        if (!(await taskOutcomesEnabled())) return;
        await db
          .insert(taskEvents)
          .values({
            id: previous
              ? outcomeId(taskId, 'supersede', previous.id)
              : outcomeId(taskId, 'revert', sha),
            taskId,
            eventType: last.reverted ? TASK_OUTCOMES.reverted : TASK_OUTCOMES.reapplied,
            createdAt: last.at,
            payload: {
              version: 1,
              landedSha: sha,
              ...(last.reverted ? { revertingSha: last.sha } : { reapplyingSha: last.sha }),
              ...(previous ? { supersedes: previous.id } : {}),
            },
          })
          .onConflictDoNothing({ target: taskEvents.id });
      } catch (error) {
        log.debug({ taskId, ...safeErrorDetails(error) }, 'Could not compare the landed patch');
      }
    }
    if (pending.size && next) cursors.set(repo.repositoryId, { tip, next, pending });
  } finally {
    await dir.close();
  }
}

/** The PR worker also ticks on installations where all deliveries are direct pushes.
 * A shared expiry keeps restarts and concurrent workers from repeating the sweep. */
export async function sweepReverts(
  db: Database,
  now = new Date(),
  limits = REVERT_LIMITS,
  gitLimits = GIT_LIMITS,
): Promise<void> {
  if (!(await taskOutcomesEnabled())) return;
  try {
    if (!(await getRedis().set('outcomes:revert-sweep', '1', 'EX', HOUR, 'NX'))) return;
    const since = new Date(now.getTime() - limits.days * 86_400_000);
    const groups = await recentLandings(db, since, now);
    const rotation = rotations.get(db) ?? { start: 0, cursors: new Map<string, HistoryCursor>() };
    rotations.set(db, rotation);
    const active = new Set(groups.map((repo) => repo.repositoryId));
    for (const id of rotation.cursors.keys()) if (!active.has(id)) rotation.cursors.delete(id);
    let left = limits.commits;
    const signal = AbortSignal.timeout(gitLimits.sweepMs);
    if (!groups.length) return;
    // Rotate after a full pass so every repository can inherit unused slots.
    // A shortened pass instead resumes with the first unvisited repository.
    const start = rotation.start;
    rotation.start = (start + 1) % groups.length;
    for (let i = 0; i < groups.length; i++) {
      if (left <= 0 || signal.aborted) {
        rotation.start = (start + i) % groups.length;
        break;
      }
      const repo = groups[(start + i) % groups.length]!;
      const quota = Math.ceil(left / (groups.length - i));
      const budget = { left: quota };
      try {
        await scan(db, repo, budget, rotation.cursors, signal, gitLimits);
      } catch (error) {
        log.debug(
          { repositoryId: repo.repositoryId, ...safeErrorDetails(error) },
          'Could not read default branch history',
        );
      }
      left -= quota - budget.left;
    }
  } catch (error) {
    log.warn(safeErrorDetails(error), 'Task revert sweep unavailable');
  }
}
