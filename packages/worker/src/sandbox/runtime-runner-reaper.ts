import { sweepReplays } from './replay-sweep.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  APP_RUNNER_LABEL,
  CONFIG_KEYS,
  ConfigUnavailableError,
  INSTALL_LABEL,
  configService,
  logger,
} from '@haive/shared';
import { hasLiveCliInvocation } from '../orchestrator/pause.js';
import { runnerExecLive, taskRunnerBusy, withRunnersFenced } from './runner-activity.js';
import { markPreempted } from '../queues/cli-exec/preempt-mark.js';
import { ownsRuntimeRunner, ownsTaskRunner } from './runtime-runner-ownership.js';
import { cleanupAbsentRunner } from './runtime-runner-removal.js';
import { sweepRunnerMaskFiles } from './runner-mounts.js';

const exec = promisify(execFile);
const log = logger.child({ module: 'runtime-runner-reaper' });

/** Sweep interval. A leaked runner is reclaimed at most this long after it becomes
 *  eligible (its task reaching a terminal state, or the failed-grace elapsing). */
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

/** Task statuses at which a runtime runner serves no one and is safe to reap. `failed`
 *  is handled separately (kept for retry until the grace elapses). */
const TERMINAL_STATUSES = new Set(['completed', 'cancelled']);

/** Task statuses whose runtime runner a WAITING live task may PREEMPT when the admission gate
 *  is full: the task is no longer actively using its runtime. Unlike the periodic sweep this
 *  includes `failed` WITHOUT waiting out the grace — preemption is demand-driven (a live task
 *  needs the slot now); the grace only governs the unattended background reap. Whitelist: any
 *  status not listed (running, paused, waiting_x, queued, pending, unknown) is never
 *  preempted. */
const PREEMPTIBLE_TASK_STATUSES = new Set(['failed', 'completed', 'cancelled']);

export type ReapReason =
  'exited' | 'orphan' | 'terminal' | 'failed-grace' | 'paused-grace' | 'dead-grace';

/** A task as the reap/preempt rules see it.
 *
 *  `pausedAt` (or `deadAt`) and `settled` describe a HELD task: paused by the user or dead, so its
 *  runner is serving nobody, but pause deliberately lets the CLI run in flight finish and that run may be
 *  driving this very container. `settled` (no live CLI invocation) is what separates "held and
 *  idle" from "held but still finishing" — it is supplied by the caller because it needs a query
 *  these pure functions must not make. Callers that cannot determine it pass false, which keeps
 *  the runner. A task with neither pausedAt nor deadAt ignores `settled` entirely. */
export interface ReaperTask {
  status: string;
  completedAt: Date | null;
  pausedAt?: Date | null;
  budgetParkedAt?: Date | null;
  /** When the task was marked dead: a hold like a pause, with nothing running on it. */
  deadAt?: Date | null;
  settled?: boolean;
  /** Up/down vote score, read by the score tier. Absent reads as neutral (0). */
  voteScore?: number;
}

/** Pure reap decision, split out from the DB lookup so the rules are directly testable.
 *  Returns why this runner should be reaped, or null to keep it. */
export function reapDecision(
  c: { running: boolean; taskId: string | null; startedAtMs: number | null },
  task: ReaperTask | undefined,
  failedGraceMs: number,
  nowMs: number = Date.now(),
): ReapReason | null {
  // An exited/created (non-running) runner serves nothing — reclaim it and its anon
  // volume regardless of task status (a retry cold-boots a fresh one).
  if (!c.running) return 'exited';
  // A running runner with no task label can't belong to a live task's runtime.
  if (!c.taskId) return 'orphan';
  if (!task) return 'orphan'; // task row gone — the runner is a leftover
  if (TERMINAL_STATUSES.has(task.status)) return 'terminal';
  if (task.status === 'failed') {
    if (failedGraceMs <= 0) return null; // grace disabled — keep for manual retry
    // Anchor the grace to WHEN THE TASK FAILED, not to the container's start time. A
    // runner (re)booted for an already-failed task — a UI visit, a stray runtime-ensure —
    // would otherwise re-arm a FULL grace on every boot and let a long-dead task squat a
    // scarce runtime slot indefinitely (observed: a task failed at 14:56 held a slot to
    // 21:07 because its runner was rebooted at 18:07). Fall back to the container start
    // only when the failure time is unknown.
    const failedAtMs = task.completedAt?.getTime() ?? c.startedAtMs;
    if (failedAtMs != null && nowMs - failedAtMs >= failedGraceMs) return 'failed-grace';
    return null;
  }
  // A task the user PAUSED keeps its real status (running / waiting_user / …), so it lands here
  // rather than in any of the branches above. Its runner serves nobody for as long as the hold
  // lasts, and three paused DDEV tasks holding every slot is exactly the deadlock Pause exists
  // to avoid — so reclaim it on the same grace the `failed` path uses. Anchored to paused_at,
  // never to the container start: anchoring the failed path to the container is what once let a
  // long-dead task re-arm a full grace on every stray (re)boot and squat a slot for hours.
  // `settled` is required — a hold whose final CLI run is still going may be driving this very
  // container. A dead task is held the same way, from `dead_at`.
  const heldAt = task.pausedAt ?? task.budgetParkedAt ?? task.deadAt;
  if (heldAt && task.settled) {
    if (failedGraceMs <= 0) return null; // grace disabled — keep for an immediate resume
    if (nowMs - heldAt.getTime() >= failedGraceMs)
      return task.pausedAt || task.budgetParkedAt ? 'paused-grace' : 'dead-grace';
    return null;
  }
  // running / waiting_* / created / queued — in use, keep.
  return null;
}

/** No CLI run live and no exec in either runner: a migration, a lint slot or a Playwright run is
 *  an exec with no CLI run behind it, and reaping the runner under it fails the step. Docker is
 *  asked as well, since an exec outlives a worker reload that empties this process's count. */
export async function runnerSettled(
  db: Parameters<typeof hasLiveCliInvocation>[0],
  taskId: string,
): Promise<boolean> {
  // The live-CLI read runs again after the Docker probe, which can take seconds: a run that started
  // meanwhile may not have reached its first exec yet.
  return (
    !taskRunnerBusy(taskId) &&
    !(await hasLiveCliInvocation(db, taskId)) &&
    !(await runnerExecLive(taskId)) &&
    !(await hasLiveCliInvocation(db, taskId))
  );
}

export interface RunnerContainer {
  name?: string;
  ddev?: boolean;
  id: string;
  install?: string | null;
  taskId: string | null;
  running: boolean;
  startedAtMs: number | null;
}

/** Pure pick of ONE runtime runner a waiting live task may preempt, or null. Split from the
 *  DB/docker I/O so the rules are directly testable (mirrors `reapDecision`). Only RUNNING
 *  containers are considered: the admission gate counts running runners (`docker ps -q`), so
 *  an exited/`created` one holds no slot — and requiring `running` also avoids reaping a
 *  runner another waiter is mid-cold-boot into (it appears briefly as `created`).
 *
 *  TWO TIERS, and the order between them is the whole design:
 *
 *   1. DEAD runners — no task label / task row gone (orphan), or failed/completed/cancelled.
 *      Reclaiming one costs nothing because nobody will ever use it again. Longest-dead first
 *      (oldest `completedAt`; orphan/unknown sorts oldest).
 *   2. HELD-and-settled runners, consulted ONLY when tier 1 is empty. A held task's runner is
 *      still a real environment the user may come back to, so tearing it down is a genuine cost
 *      — but a live task needing a slot outranks a held one, and three paused DDEV tasks holding
 *      every slot is precisely the deadlock Pause exists to prevent. Longest-held first.
 *
 *  Tiering is what keeps this backward compatible: with nothing held, tier 2 is always empty
 *  and the result is identical to the pre-pause behaviour.
 *
 *  `settled` gates tier 2 — pause lets the CLI run in flight finish, and that run may be driving
 *  this very container, so a task still holding a live invocation is never a candidate. */
export function pickPreemptibleRunner(
  runners: RunnerContainer[],
  taskById: Map<string, ReaperTask>,
  /** Vote score of the task waiting for capacity; null disables the score tier entirely (the
   *  kill-switch, and the default for callers with no waiter in hand). */
  waiterScore: number | null = null,
): RunnerContainer | null {
  const running = runners.filter((c) => c.running); // an exited runner holds no gate slot
  const dead = running.filter((c) => {
    if (!c.taskId) return true; // orphan runner — nobody owns it
    const task = taskById.get(c.taskId);
    if (!task) return true; // task row gone — leftover
    return PREEMPTIBLE_TASK_STATUSES.has(task.status);
  });
  if (dead.length > 0) {
    const deadAtMs = (c: RunnerContainer): number =>
      (c.taskId ? taskById.get(c.taskId) : undefined)?.completedAt?.getTime() ?? 0;
    return dead.reduce((best, c) => (deadAtMs(c) < deadAtMs(best) ? c : best));
  }
  const held = running.filter((c) => {
    if (!c.taskId) return false; // already covered by tier 1
    const task = taskById.get(c.taskId);
    return Boolean((task?.pausedAt || task?.budgetParkedAt || task?.deadAt) && task.settled);
  });
  if (held.length > 0) {
    const heldAtMs = (c: RunnerContainer): number => {
      const task = c.taskId ? taskById.get(c.taskId) : undefined;
      return (task?.pausedAt ?? task?.budgetParkedAt ?? task?.deadAt)?.getTime() ?? 0;
    };
    return held.reduce((best, c) => (heldAtMs(c) < heldAtMs(best) ? c : best));
  }
  // TIER 3 — a LIVE task the waiter outscores. Last, because unlike tiers 1 and 2 this takes an
  // environment somebody is still working in. It exists because holding a runner was otherwise a
  // prerequisite for a vote to count at all: a task that cannot get one never reaches the cli-exec
  // queue, so its score is never consulted (observed: a score-1 task parked behind three live
  // runners while a score-0 holder kept running).
  //
  // `settled` is non-negotiable here. Tearing a DDEV down under a running agent leaves that agent
  // executing against a dead environment, failing in a way no retry classifier can attribute —
  // strictly worse than making the waiter wait. The settled window is normally opened by the
  // agent-preemption sweeper evicting that holder's agent; the runtime escape hatch forces one
  // when it does not.
  //
  // Strictly-greater, never equal: equal scores stay first-come, which is what stops a fleet of
  // equally-voted tasks trading environments in circles.
  if (waiterScore === null) return null;
  const scoreOf = (c: RunnerContainer): number =>
    c.taskId ? (taskById.get(c.taskId)?.voteScore ?? 0) : 0;
  const outscored = running.filter((c) => {
    if (!c.taskId) return false;
    const task = taskById.get(c.taskId);
    if (!task || !task.settled) return false;
    return (task.voteScore ?? 0) < waiterScore;
  });
  if (outscored.length === 0) return null;
  // Lowest score first, then the LONGEST-running — the opposite tie-break to agent preemption.
  // There the youngest victim has the least work to lose; here nothing is lost (the run is
  // settled) and the oldest environment is the likeliest to be idle.
  return outscored.reduce((best, c) => {
    if (scoreOf(c) !== scoreOf(best)) return scoreOf(c) < scoreOf(best) ? c : best;
    return (c.startedAtMs ?? Infinity) < (best.startedAtMs ?? Infinity) ? c : best;
  });
}

/** Evict the AGENT of an outscored holder so its runner becomes settled (and therefore takeable)
 *  on a later pass. Never touches the runner itself — that stays the reclaim path's job, behind
 *  the same `settled` guard — so this cannot be the thing that kills an environment mid-run.
 *  Reuses the agent-preemption kill exactly, headline and all, so the victim's step re-dispatches
 *  and spends none of its retry budgets. Best-effort and silent on failure. */
async function preemptHolderAgent(db: Database, taskId: string): Promise<boolean> {
  try {
    const rows = await db
      .select({ id: schema.cliInvocations.id })
      .from(schema.cliInvocations)
      .where(
        and(
          eq(schema.cliInvocations.taskId, taskId),
          isNotNull(schema.cliInvocations.startedAt),
          isNull(schema.cliInvocations.endedAt),
          isNull(schema.cliInvocations.supersededAt),
        ),
      );
    if (rows.length === 0) return false;
    let killed = 0;
    for (const r of rows) {
      await markPreempted(r.id);
      const { stdout } = await exec('docker', [
        'ps',
        '-q',
        '--filter',
        `label=haive.invocation.id=${r.id}`,
      ]);
      const ids = stdout
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean);
      if (ids.length === 0) continue;
      await exec('docker', ['rm', '-f', ...ids]);
      killed += 1;
    }
    return killed > 0;
  } catch (err) {
    log.warn({ err, taskId }, 'forced settled-window agent preemption failed');
    return false;
  }
}

export interface RuntimeRunnerReaperOptions {
  db: Database;
  intervalMs?: number;
  /** Handed each sweep's listing once the reaps are done, for a check on the same cadence. */
  onSwept?: (runners: RunnerContainer[]) => Promise<unknown>;
}

/** Periodic sweep that reclaims leaked per-task DDEV/app runtime runners. A task that
 *  ends in `failed` deliberately keeps its runner alive for retry, and the worker-boot
 *  reaper preserves runners — so a runner whose task was abandoned (never retried /
 *  resumed / cancelled), or whose worker crashed, otherwise lives forever (a live
 *  dockerd + Chromium + a 1-2 GB anon volume). No runner-activity timestamp exists in
 *  the system, so this keys on task STATUS + container age, never on "is anyone watching
 *  the VNC": it reaps runners whose task is completed/cancelled/missing, whose container
 *  has exited, whose task has been `failed` longer than the grace, or whose task has been
 *  PAUSED or marked dead (and has no CLI run still finishing) longer than that same grace — and never
 *  touches an actively running/waiting task's runner. Task-end cleanup still owns the normal
 *  path; this is the backstop for the leak.
 */
export class RuntimeRunnerReaper {
  private readonly db: Database;
  private readonly intervalMs: number;
  private readonly onSwept: RuntimeRunnerReaperOptions['onSwept'];
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(opts: RuntimeRunnerReaperOptions) {
    this.db = opts.db;
    this.intervalMs = opts.intervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.onSwept = opts.onSwept;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.inFlight) return;
      this.inFlight = true;
      this.sweep()
        .catch((err) => log.warn({ err }, 'runtime runner reaper sweep failed'))
        .finally(() => {
          this.inFlight = false;
        });
    }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    log.info({ intervalMs: this.intervalMs }, 'runtime runner reaper started');
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Force a settled window for a stuck runtime waiter. Returns true if it evicted an agent. */
  private async forceSettledWindow(
    scoreTier: number | null,
    waitedMs: number,
    containers: RunnerContainer[],
    taskById: Map<string, ReaperTask>,
  ): Promise<boolean> {
    if (scoreTier === null || waitedMs <= 0) return false;
    let thresholdMs: number;
    try {
      const minutes = await configService.getNumber(
        CONFIG_KEYS.RUNTIME_PREEMPTION_MAX_WAIT_MINUTES,
        10,
      );
      if (minutes <= 0) return false; // explicitly disabled
      thresholdMs = minutes * 60_000;
    } catch {
      return false;
    }
    if (waitedMs < thresholdMs) return false;
    // Lowest-scored outscored holder that is NOT settled — i.e. exactly the ones tier 3 had to
    // skip. A settled one would already have been taken above.
    const blockers = containers.filter((c) => {
      if (!c.running || !c.taskId) return false;
      const t = taskById.get(c.taskId);
      return !!t && !t.settled && (t.voteScore ?? 0) < scoreTier;
    });
    if (blockers.length === 0) return false;
    const victim = blockers.reduce((best, c) => {
      const s = (a: RunnerContainer): number =>
        a.taskId ? (taskById.get(a.taskId)?.voteScore ?? 0) : 0;
      return s(c) < s(best) ? c : best;
    });
    const evicted = await preemptHolderAgent(this.db, victim.taskId!);
    if (evicted) {
      log.info(
        { taskId: victim.taskId, waitedMs, waiterScore: scoreTier },
        'forced a settled window: preempted the holder agent so its runner can be reclaimed',
      );
    }
    return evicted;
  }

  private async keepDatabase(c: RunnerContainer): Promise<boolean> {
    if (!c.ddev || !c.taskId) return false;
    try {
      // Probe by ID under the fence. A probe by name would wait for this
      // very removal decision and could follow the name to a replacement.
      const { ddevHoldsUnrestoredWork } = await import('./ddev-runner.js');
      if (!(await ddevHoldsUnrestoredWork(c.id, c.taskId, this.db))) return false;
      log.warn(
        { id: c.id, taskId: c.taskId },
        'kept a DDEV runner owed a restore that may hold work. Only Rebuild DDEV can discard it.',
      );
    } catch (err) {
      log.warn(
        { err, id: c.id, taskId: c.taskId },
        'could not check DDEV database before removal, keeping runner',
      );
    }
    return true;
  }

  /** Single sweep pass. Exposed for tests so they can drive it deterministically. */
  async sweep(): Promise<{ scanned: number; reaped: number }> {
    await sweepReplays().catch((err) => log.warn({ err }, 'Replay sweep failed'));
    const containers = await this.listRunnerContainers();
    const failedGraceMs = await this.failedGraceMs();
    let reaped = 0;
    for (const c of containers) {
      const reason = await this.reapReason(c, failedGraceMs).catch((err) => {
        log.warn({ err, id: c.id }, 'runtime reap decision failed');
        return null;
      });
      if (!reason) continue;
      const held = reason === 'paused-grace' || reason === 'dead-grace';
      if ((held || c.ddev) && c.taskId) {
        const taskId = c.taskId;
        const removed = await withRunnersFenced(taskId, async (idle) => {
          if (held && !(await runnerSettled(this.db, taskId).catch(() => false))) return false;
          if (!idle() || (await this.keepDatabase(c)) || !idle()) return false;
          await this.reap(c);
          return true;
        });
        if (!removed) continue;
      } else {
        await this.reap(c);
      }
      log.info({ id: c.id, taskId: c.taskId, reason }, 'reaped leaked runtime runner');
      reaped += 1;
    }
    await sweepRunnerMaskFiles().catch((err) => log.warn({ err }, 'runner mask sweep failed'));
    // Not awaited: a follow-up stuck on Redis must not hold back the next pass's reaps.
    void this.onSwept?.(containers).catch((err) =>
      log.warn({ err }, 'runtime runner sweep follow-up failed'),
    );
    return { scanned: containers.length, reaped };
  }

  /** Reclaim ONE runtime runner for a WAITING live task by preempting a task no longer using
   *  its runtime (failed/completed/cancelled/orphan), or — only when there is no such runner —
   *  one under a settled hold. Wired into the admission gate: called when the gate is full,
   *  it frees a slot so a live task isn't starved behind a dead task's grace-runner or behind
   *  tasks the user deliberately put on hold. Preempts WITHOUT either grace: a live task's
   *  demand outranks a dead task's retry-cache and a held task's warm environment. Returns true
   *  iff it reaped a runner. */
  async reclaimOnePreemptible(waiterScore: number | null = null, waitedMs = 0): Promise<boolean> {
    // The score tier is the only reason `waiterScore` exists, so read its switch once per call
    // rather than per candidate. Off (or no waiter) collapses this to the pre-feature tiers.
    let scoreTier: number | null = null;
    if (waiterScore !== null) {
      try {
        scoreTier = (await configService.getBoolean(CONFIG_KEYS.RUNTIME_PREEMPTION_ENABLED, true))
          ? waiterScore
          : null;
      } catch {
        scoreTier = null; // config unavailable — never take a live runner on a guess
      }
    }
    const containers = await this.listRunnerContainers();
    const taskById = new Map<string, ReaperTask>();
    const lookupFailed = new Set<string>();
    for (const c of containers) {
      if (!c.running || !c.taskId || taskById.has(c.taskId)) continue;
      try {
        const t = await this.db.query.tasks.findFirst({
          where: eq(schema.tasks.id, c.taskId),
          columns: {
            status: true,
            completedAt: true,
            pausedAt: true,
            budgetParkedAt: true,
            deadAt: true,
            voteScore: true,
          },
        });
        // `settled` decides BOTH tier 2 and tier 3, so it is now needed for any live task the
        // waiter outscores as well as for held ones — but still not for every runner on every
        // gate miss (a task that cannot be a candidate is not queried).
        if (t) {
          const couldBeScoreTier = scoreTier !== null && t.voteScore < scoreTier;
          taskById.set(c.taskId, {
            ...t,
            settled:
              t.pausedAt || t.budgetParkedAt || t.deadAt || couldBeScoreTier
                ? await runnerSettled(this.db, c.taskId)
                : false,
          });
        }
      } catch (err) {
        // A DB hiccup on one lookup just leaves that runner out of the candidate set
        // (fail-safe: an un-looked-up runner is never preempted).
        log.warn({ err, taskId: c.taskId }, 'preemption task lookup failed; skipping runner');
        lookupFailed.add(c.taskId);
      }
    }
    const candidates = containers.filter((c) => !c.taskId || !lookupFailed.has(c.taskId));
    const eligible: RunnerContainer[] = [];
    for (const c of candidates) {
      if (
        await ownsRuntimeRunner(c.id, c.install, async () => !!c.taskId && taskById.has(c.taskId))
      )
        eligible.push(c);
    }
    for (;;) {
      const pick = pickPreemptibleRunner(eligible, taskById, scoreTier);
      if (!pick) {
        // Nothing takeable. The usual reason under the score tier is that every outscored holder is
        // mid-CLI-run, and `settled` (rightly) refuses to pull an environment out from under a
        // running agent. That window normally opens on its own — the agent-preemption sweeper
        // evicts a lower-voted task's agent whenever a higher-voted task has queued AGENT work —
        // but a waiter that only wants an ENVIRONMENT generates no agent demand, so on a quiet
        // machine it could park forever. After the threshold, force the window: evict the holder's
        // agent (budget-free, re-dispatches cleanly) and take the runner on the next pass.
        await this.forceSettledWindow(scoreTier, waitedMs, eligible, taskById);
        return false;
      }
      const result = await this.tryPreempt(pick, scoreTier);
      if (result !== 'protected') return result;
      eligible.splice(eligible.indexOf(pick), 1);
    }
  }

  private async tryPreempt(
    pick: RunnerContainer,
    scoreTier: number | null,
  ): Promise<boolean | 'protected'> {
    // Re-verify immediately before reaping: a `failed` task may have been retried, or a paused
    // one resumed, in the gap since we listed (list->reap TOCTOU). Only reap if the task is
    // still preemptible. An orphan (task row gone) stays reapable — findFirst returns undefined,
    // we fall through.
    const taskId = pick.taskId;
    if (taskId) {
      const reaped = await withRunnersFenced(taskId, async (idle) => {
        try {
          const t = await this.db.query.tasks.findFirst({
            where: eq(schema.tasks.id, taskId),
            columns: {
              status: true,
              pausedAt: true,
              budgetParkedAt: true,
              deadAt: true,
              voteScore: true,
            },
          });
          if (!(await ownsRuntimeRunner(pick.id, pick.install, async () => !!t))) return false;
          // Still a valid target if it is dead, or still held or outscored AND settled. The
          // settled re-check is the important half: the holder may have started an agent or an
          // exec since we listed, and taking its environment then is what tiers 2 and 3 must
          // never do.
          if (t && !PREEMPTIBLE_TASK_STATUSES.has(t.status)) {
            const heldOrOutscored =
              !!t.pausedAt ||
              !!t.budgetParkedAt ||
              !!t.deadAt ||
              (scoreTier !== null && t.voteScore < scoreTier);
            if (!heldOrOutscored || !(await runnerSettled(this.db, taskId))) return false;
          }
        } catch (err) {
          log.warn({ err, taskId }, 'preemption re-check failed; not reaping');
          return false;
        }
        if (!idle()) return false;
        if (await this.keepDatabase(pick)) return 'protected';
        if (!idle()) return false;
        await this.reap(pick);
        return true;
      });
      if (reaped !== true) return reaped;
    } else {
      await this.reap(pick);
    }
    // Confirm the reap actually removed the container. `reap` swallows a failed `docker rm`,
    // so without this a persistent rm failure would report success — and the gate's pump
    // re-picks the same runner on its `continue`, spinning forever. If it's still there, park.
    if (await this.inspect(pick.id)) {
      log.warn({ id: pick.id }, 'preemption reap did not remove the runner; not retrying it');
      return false;
    }
    log.info({ id: pick.id, taskId: pick.taskId }, 'preempted runtime runner for a waiting task');
    return true;
  }

  /** Grace (ms) before a `failed` task's runner is reclaimed; 0 disables that path. An unreachable
   *  configuration store answers 0 for this pass instead of the default: the operator may have
   *  disabled or raised the grace, and a reaped runner cannot be brought back. The reaps that do
   *  not depend on the grace (exited, orphan, terminal) still run. */
  private async failedGraceMs(): Promise<number> {
    try {
      const minutes = await configService.getNumber(CONFIG_KEYS.RUNTIME_IDLE_REAP_MINUTES, 180);
      return Math.max(0, minutes) * 60_000;
    } catch (err) {
      if (err instanceof ConfigUnavailableError) {
        log.warn(
          { err },
          'runtime reaper idle grace unreadable; keeping failed and held runners this pass',
        );
        return 0;
      }
      return 180 * 60_000;
    }
  }

  /** Why this runner should be reaped, or null to keep it. Fail-safe: a DB error keeps
   *  the runner (null) rather than risk reaping a live task's runtime. */
  private async reapReason(c: RunnerContainer, failedGraceMs: number): Promise<ReapReason | null> {
    // Short-circuit before the DB round-trip for the container-only verdicts.
    if (!c.running || !c.taskId) {
      return (await ownsTaskRunner(c.id, c.install, c.taskId, this.db))
        ? reapDecision(c, undefined, failedGraceMs)
        : null;
    }
    let task: ReaperTask | undefined;
    try {
      const row = await this.db.query.tasks.findFirst({
        where: eq(schema.tasks.id, c.taskId),
        columns: {
          status: true,
          completedAt: true,
          pausedAt: true,
          budgetParkedAt: true,
          deadAt: true,
        },
      });
      // Only a held task can reach the settled test, so the extra query stays off the hot
      // path of an ordinary sweep.
      task = row
        ? {
            ...row,
            settled:
              row.pausedAt || row.budgetParkedAt || row.deadAt
                ? await runnerSettled(this.db, c.taskId)
                : false,
          }
        : undefined;
    } catch (err) {
      log.warn({ err, taskId: c.taskId }, 'runtime reaper task lookup failed; keeping runner');
      return null; // fail-safe: never reap a live task's runtime on a DB hiccup
    }
    return (await ownsRuntimeRunner(c.id, c.install, async () => !!task))
      ? reapDecision(c, task, failedGraceMs)
      : null;
  }

  /** This install's DDEV and app runners, running or not. */
  async listRunnerContainers(): Promise<RunnerContainer[]> {
    const [ddev, app] = await Promise.all([this.psIds('haive.ddev'), this.psIds(APP_RUNNER_LABEL)]);
    const ddevIds = new Set(ddev);
    const ids = Array.from(new Set([...ddev, ...app]));
    const infos = await Promise.all(ids.map((id) => this.inspect(id)));
    const owned: RunnerContainer[] = [];
    for (const info of infos) {
      if (info && (await ownsTaskRunner(info.id, info.install, info.taskId, this.db)))
        owned.push({ ...info, ddev: ddevIds.has(info.id) });
    }
    return owned;
  }

  private psIds(label: string): Promise<string[]> {
    return exec('docker', ['ps', '-aq', '--filter', `label=${label}`], { timeout: 10_000 })
      .then(({ stdout }) => stdout.split(/\s+/).filter((s) => s.length > 0))
      .catch(() => []);
  }

  private async inspect(id: string): Promise<RunnerContainer | null> {
    try {
      const { stdout } = await exec(
        'docker',
        [
          'inspect',
          '-f',
          `{{.State.Running}}|{{.State.StartedAt}}|{{index .Config.Labels "haive.task.id"}}|{{index .Config.Labels "${INSTALL_LABEL}"}}|{{.Name}}`,
          id,
        ],
        { timeout: 8_000 },
      );
      const [running, startedAt, taskId, install, name] = stdout.trim().split('|');
      const ms = Date.parse(startedAt ?? '');
      return {
        id,
        name: name?.replace(/^\//, ''),
        install: install && install !== '<no value>' ? install : null,
        running: running === 'true',
        startedAtMs: Number.isNaN(ms) ? null : ms,
        taskId: taskId && taskId !== '<no value>' ? taskId : null,
      };
    } catch {
      return null;
    }
  }

  private async reap({ id, name }: RunnerContainer): Promise<void> {
    // -v drops the runner's anon /var/lib/docker volume (1-2 GB of nested DDEV images).
    await exec('docker', ['rm', '-f', '-v', id], { timeout: 60_000 }).catch((err) => {
      log.warn(
        { id, err: err instanceof Error ? err.message : String(err) },
        'runtime reap rm failed',
      );
    });
    if (name) await cleanupAbsentRunner(name);
  }
}
