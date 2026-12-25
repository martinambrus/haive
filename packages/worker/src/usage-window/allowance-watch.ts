import { USAGE_SNAPSHOT_STALE_AFTER_MS } from '@haive/shared';
import type { RateLimitRefusal } from '../queues/cli-exec/failure-class.js';

/** Pure snapshot-interpretation helpers for the allowance-back watch (notify-only).
 *  Shared by the arm path (task-queue's `failed` handler captures the reset the task is
 *  blocked until) and the detect path (usage-poll's tick decides when allowance is back).
 *  DOM/db-free so it unit-tests trivially. All *Pct values are 0-100 percent CONSUMED,
 *  mirroring `usage_window_snapshots`; a null window means the vendor doesn't expose it. */

/** A window is treated as the blocker when consumed >= this. The task literally hit the
 *  limit, so the constraining window sits at/near 100; 90 is a safe floor against skew. */
export const EXHAUSTED_PCT = 90;

/** Allowance is "back" once the max consumed window falls below this. Hysteresis under
 *  EXHAUSTED_PCT so a reading hovering at the cap can't flap armed<->replenished. */
export const RECOVERED_PCT = 80;

/** The three usage windows as stored on a `usage_window_snapshots` row (Date | null). */
export interface UsageWindows {
  fiveHourPct: number | null;
  fiveHourResetAt: Date | null;
  sevenDayPct: number | null;
  sevenDayResetAt: Date | null;
  dailyPct: number | null;
  dailyResetAt: Date | null;
}

/** Max consumed % across the exposed windows; null when the vendor exposes none. */
export function maxConsumedPct(w: UsageWindows): number | null {
  const pcts = [w.fiveHourPct, w.sevenDayPct, w.dailyPct].filter((p): p is number => p != null);
  return pcts.length ? Math.max(...pcts) : null;
}

/** The LATEST reset among the windows currently at/over EXHAUSTED_PCT — the true "blocked
 *  until" moment (if both the 5-hour and 7-day windows are maxed you're unblocked only when
 *  the later one resets). Null when no window is constrained or none exposes a reset. */
export function constrainingResetAt(
  w: UsageWindows & { status: string; fetchedAt: Date },
  now = Date.now(),
): Date | null {
  // An error preserves old windows; its updated timestamp is not fresh recovery evidence.
  if (w.status !== 'ok' || now - w.fetchedAt.getTime() > USAGE_SNAPSHOT_STALE_AFTER_MS) return null;
  const resets = [
    [w.fiveHourPct, w.fiveHourResetAt],
    [w.sevenDayPct, w.sevenDayResetAt],
    [w.dailyPct, w.dailyResetAt],
  ]
    .filter(([pct, reset]) => pct != null && (pct as number) >= EXHAUSTED_PCT && reset != null)
    .map(([, reset]) => reset as Date);
  if (!resets.length) return null;
  return resets.reduce((a, b) => (a.getTime() >= b.getTime() ? a : b));
}

type UsageReading = UsageWindows & { status: string; fetchedAt: Date };

/** The window a refusal's limit name stands for; undefined when a snapshot never carries it. */
function namedWindow(
  w: UsageWindows,
  limit: string | null,
): { pct: number; resetAt: Date | null } | undefined {
  const [pct, resetAt] =
    limit === 'five_hour'
      ? [w.fiveHourPct, w.fiveHourResetAt]
      : limit === 'seven_day'
        ? [w.sevenDayPct, w.sevenDayResetAt]
        : [null, null];
  return pct == null ? undefined : { pct, resetAt };
}

function latest(a: Date | null, b: Date | null): Date | null {
  if (!a || !b) return a ?? b;
  return a.getTime() >= b.getTime() ? a : b;
}

/** When the limit that refused lifts, or null when nothing about THAT limit says so. */
export function refusalResetAt(args: {
  refusal: RateLimitRefusal;
  reading: UsageReading | null;
  since: Date | null;
  now?: number;
}): Date | null {
  const { refusal, reading, since, now = Date.now() } = args;
  // Extra usage is lifted by its own reset only: a usage window says nothing about it.
  if (refusal.limit === 'overage') return refusal.resetsAt;
  // A reset at or before the refusal is not the one that refused.
  const afterRefusal = (d: Date | null) =>
    d && (since == null || d.getTime() > since.getTime()) ? d : null;
  const exhausted = afterRefusal(reading ? constrainingResetAt(reading, now) : null);
  if (!refusal.limit) {
    // Unnamed: only a window already exhausted near the refusal can be the one that refused;
    // a window that filled later did so on other work.
    const near =
      since == null ||
      reading == null ||
      reading.fetchedAt.getTime() - since.getTime() <= USAGE_SNAPSHOT_STALE_AFTER_MS;
    return latest(refusal.resetsAt, near ? exhausted : null);
  }
  const fresh =
    reading?.status === 'ok' && now - reading.fetchedAt.getTime() <= USAGE_SNAPSHOT_STALE_AFTER_MS;
  const base =
    refusal.resetsAt ??
    afterRefusal(fresh ? (namedWindow(reading, refusal.limit)?.resetAt ?? null) : null);
  return base && latest(base, exhausted);
}

export type AllowanceVerdict =
  { back: false; unjudgeable?: true } | { back: true; via: 'reset' | 'usage_dropped' };

/** Decide whether a depleted allowance is back. `reset` (the stated reset having passed) is
 *  authoritative and wins. The %-recovered path counts only an ok, fresh reading taken after
 *  the refusal (`since`) that shows the limit that refused. `unjudgeable` says no reset is known
 *  and either such a reading lacks the limit or none has arrived when one was overdue. */
export function allowanceVerdict(args: {
  resetAt: Date | null;
  windows: (UsageWindows & { fetchedAt: Date }) | null;
  snapshotOk: boolean;
  since: Date | null;
  limit: string | null;
  now: number;
}): AllowanceVerdict {
  const { resetAt, windows, snapshotOk, since, limit, now } = args;
  if (resetAt != null && now >= resetAt.getTime()) return { back: true, via: 'reset' };
  const cannotJudge: AllowanceVerdict =
    resetAt == null ? { back: false, unjudgeable: true } : { back: false };
  if (
    !windows ||
    !snapshotOk ||
    now - windows.fetchedAt.getTime() > USAGE_SNAPSHOT_STALE_AFTER_MS ||
    since == null ||
    windows.fetchedAt.getTime() <= since.getTime()
  ) {
    // Just after a refusal a newer reading is only due; say nothing until it is overdue.
    const overdue = since != null && now - since.getTime() > USAGE_SNAPSHOT_STALE_AFTER_MS;
    return overdue ? cannotJudge : { back: false };
  }
  if (!namedWindow(windows, limit)) return cannotJudge;
  const maxPct = maxConsumedPct(windows);
  if (maxPct != null && maxPct < RECOVERED_PCT) return { back: true, via: 'usage_dropped' };
  return { back: false };
}

/** Minimum wait before a provider that returned 5xx is considered back. A rate limit states
 *  its own reset; a server error states nothing, and the usage endpoint that backs the probe
 *  below is a DIFFERENT surface from the inference endpoint that failed — it can answer fine
 *  while inference is still down. The cool-off is what stops that mismatch from declaring an
 *  instant, wrong recovery. */
export const SERVER_ERROR_COOLOFF_MS = 5 * 60_000;

/** How long a server-error watch keeps waiting before it is abandoned. A provider that has
 *  not answered in this long is an outage the user will have noticed; firing a "back online"
 *  notification (or worse, auto-resuming) a day later is noise, not help. */
export const SERVER_ERROR_WATCH_MAX_MS = 6 * 60 * 60_000;

export type ServerErrorVerdict =
  { back: false; giveUp: boolean } | { back: true; via: 'probe' | 'cooloff'; giveUp: false };

/** Decide whether a provider that failed with a 5xx is answering again.
 *
 *  There is no quota meter to read here, so recovery is judged two ways. For a CLI with a
 *  readable usage window the poller's own per-tick fetch IS a liveness probe: a snapshot with
 *  status 'ok' whose fetchedAt is LATER than the arm moment proves the vendor answered us
 *  after the failure. `fetchedAt > since` is the load-bearing half — a snapshot left over from
 *  before the outage is stale evidence and must not count. For a CLI with no usage window
 *  (amp, ollama, antigravity) no probe exists, so the cool-off elapsing is the whole verdict.
 *
 *  Either way the cool-off is a floor, and a watch older than SERVER_ERROR_WATCH_MAX_MS is
 *  abandoned rather than left to fire arbitrarily late. */
export function serverErrorVerdict(args: {
  since: Date | null;
  now: number;
  snapshot: { status: string; fetchedAt: Date } | null;
  hasUsageWindow: boolean;
}): ServerErrorVerdict {
  const { since, now, snapshot, hasUsageWindow } = args;
  // No arm time (a row written before the column existed) — nothing can be judged against it,
  // so abandon rather than guess a recovery.
  if (since == null) return { back: false, giveUp: true };
  const age = now - since.getTime();
  if (age < SERVER_ERROR_COOLOFF_MS) return { back: false, giveUp: false };
  if (!hasUsageWindow) return { back: true, via: 'cooloff', giveUp: false };
  if (snapshot?.status === 'ok' && snapshot.fetchedAt.getTime() > since.getTime()) {
    return { back: true, via: 'probe', giveUp: false };
  }
  return { back: false, giveUp: age > SERVER_ERROR_WATCH_MAX_MS };
}
