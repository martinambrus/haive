import { describe, expect, it } from 'vitest';
import {
  maxConsumedPct,
  constrainingResetAt,
  allowanceVerdict,
  refusalResetAt,
  serverErrorVerdict,
  RECOVERED_PCT,
  SERVER_ERROR_COOLOFF_MS,
  SERVER_ERROR_WATCH_MAX_MS,
  type UsageWindows,
} from './allowance-watch.js';

const win = (
  o: Partial<UsageWindows & { status: string; fetchedAt: Date }> = {},
): UsageWindows & { status: string; fetchedAt: Date } => ({
  status: 'ok',
  fetchedAt: new Date(),
  fiveHourPct: null,
  fiveHourResetAt: null,
  sevenDayPct: null,
  sevenDayResetAt: null,
  dailyPct: null,
  dailyResetAt: null,
  ...o,
});

describe('maxConsumedPct', () => {
  it('returns the max across exposed windows', () => {
    expect(maxConsumedPct(win({ fiveHourPct: 30, sevenDayPct: 95, dailyPct: 10 }))).toBe(95);
  });
  it('ignores null windows', () => {
    expect(maxConsumedPct(win({ fiveHourPct: 42 }))).toBe(42);
  });
  it('returns null when no window is exposed', () => {
    expect(maxConsumedPct(win())).toBeNull();
  });
});

describe('constrainingResetAt', () => {
  it.each(['error', 'needs_reconnect'])(
    'ignores preserved exhausted windows on %s snapshots',
    (status) => {
      expect(
        constrainingResetAt(win({ status, fiveHourPct: 100, fiveHourResetAt: new Date(0) })),
      ).toBeNull();
    },
  );
  const t5 = new Date('2026-07-03T05:00:00Z');
  const t7 = new Date('2026-07-10T00:00:00Z');
  it('picks the LATEST reset among windows at/over EXHAUSTED_PCT (blocked until the later one)', () => {
    const r = constrainingResetAt(
      win({ fiveHourPct: 100, fiveHourResetAt: t5, sevenDayPct: 96, sevenDayResetAt: t7 }),
    );
    expect(r).toEqual(t7);
  });
  it('ignores windows below EXHAUSTED_PCT', () => {
    const r = constrainingResetAt(
      win({ fiveHourPct: 100, fiveHourResetAt: t5, sevenDayPct: 40, sevenDayResetAt: t7 }),
    );
    expect(r).toEqual(t5);
  });
  it('returns null when no window is exhausted', () => {
    expect(constrainingResetAt(win({ fiveHourPct: 50, fiveHourResetAt: t5 }))).toBeNull();
  });
  it('returns null when the exhausted window exposes no reset (e.g. zai)', () => {
    expect(constrainingResetAt(win({ fiveHourPct: 100, fiveHourResetAt: null }))).toBeNull();
  });
});

describe('allowanceVerdict', () => {
  const now = Date.parse('2026-07-03T12:00:00Z');
  it('reports back via reset once the captured reset has passed (authoritative)', () => {
    const v = allowanceVerdict({
      resetAt: new Date(now - 1000),
      since: new Date(now - 60_000),
      limit: 'five_hour',
      windows: win({ fiveHourPct: 100 }),
      snapshotOk: true,
      now,
    });
    expect(v).toEqual({ back: true, via: 'reset' });
  });
  it('reports back via usage_dropped when max consumed falls below RECOVERED_PCT', () => {
    const v = allowanceVerdict({
      resetAt: null,
      since: new Date(now - 60_000),
      limit: 'five_hour',
      windows: win({ fiveHourPct: RECOVERED_PCT - 1 }),
      snapshotOk: true,
      now,
    });
    expect(v).toEqual({ back: true, via: 'usage_dropped' });
  });
  it('is not back while the reset is in the future and usage stays high', () => {
    const v = allowanceVerdict({
      resetAt: new Date(now + 3_600_000),
      since: new Date(now - 60_000),
      limit: 'five_hour',
      windows: win({ fiveHourPct: 99 }),
      snapshotOk: true,
      now,
    });
    expect(v).toEqual({ back: false });
  });
  it('ignores the %-path on a non-ok snapshot but still honours a passed reset', () => {
    const stale = allowanceVerdict({
      resetAt: null,
      since: new Date(now - 60_000),
      limit: 'five_hour',
      windows: win({ fiveHourPct: 10 }),
      snapshotOk: false,
      now,
    });
    expect(stale).toEqual({ back: false });
    const reset = allowanceVerdict({
      resetAt: new Date(now - 1),
      since: new Date(now - 60_000),
      limit: 'five_hour',
      windows: win({ fiveHourPct: 99 }),
      snapshotOk: false,
      now,
    });
    expect(reset).toEqual({ back: true, via: 'reset' });
  });
  it('is not back when nothing is known (no reset, no windows)', () => {
    expect(
      allowanceVerdict({
        resetAt: null,
        windows: null,
        snapshotOk: true,
        since: new Date(now - 60_000),
        limit: null,
        now,
      }),
    ).toEqual({ back: false });
  });
});

describe('refusalResetAt', () => {
  const now = Date.parse('2026-07-03T12:00:00Z');
  const since = new Date(now - 60_000);
  const at = (ms: number) => new Date(now + ms);
  const reading = (o: Partial<UsageWindows & { status: string }> = {}) =>
    win({ fetchedAt: new Date(now), ...o });
  const reset = (
    limit: string | null,
    resetsAt: Date | null,
    r: ReturnType<typeof reading> | null,
  ) => refusalResetAt({ refusal: { limit, resetsAt }, reading: r, since, now });

  it('takes the later of the stated reset and an exhausted window, named limit or not', () => {
    const r = reading({ sevenDayPct: 100, sevenDayResetAt: at(9_000) });
    expect(reset('five_hour', at(1_000), r)).toEqual(at(9_000));
    expect(reset(null, at(1_000), r)).toEqual(at(9_000));
    expect(reset(null, at(10_000), r)).toEqual(at(10_000));
  });

  it('falls back to the named window own reset', () => {
    const r = reading({ fiveHourPct: 40, fiveHourResetAt: at(1_000) });
    expect(reset('five_hour', null, r)).toEqual(at(1_000));
  });

  it('gives nothing for a named limit the reading does not show', () => {
    const r = reading({ fiveHourPct: 100, fiveHourResetAt: at(1_000) });
    expect(reset('seven_day_opus', null, r)).toBeNull();
    expect(reset('seven_day', null, r)).toBeNull();
  });

  it('ignores a window reset at or before the refusal', () => {
    const r = reading({ fiveHourPct: 100, fiveHourResetAt: since });
    expect(reset('five_hour', null, r)).toBeNull();
    expect(reset(null, null, r)).toBeNull();
  });

  it('takes an unnamed refusal window only from a reading close to the refusal', () => {
    const r = reading({ fiveHourPct: 100, fiveHourResetAt: at(3_600_000) });
    const unnamed = { limit: null, resetsAt: null };
    const before = (ms: number) =>
      refusalResetAt({ refusal: unnamed, reading: r, since: at(-ms), now });
    expect(before(13 * 60_000)).toEqual(at(3_600_000));
    expect(before(13 * 60_000 + 1)).toBeNull();
  });

  it('takes only its own stated reset for an overage refusal', () => {
    const r = reading({ fiveHourPct: 100, fiveHourResetAt: at(9_000) });
    expect(reset('overage', null, r)).toBeNull();
    expect(reset('overage', at(1_000), r)).toEqual(at(1_000));
  });

  it('takes the stated reset with no reading', () => {
    expect(reset('overage', at(1_000), null)).toEqual(at(1_000));
  });
});

describe('serverErrorVerdict', () => {
  const now = Date.parse('2026-07-03T12:00:00Z');
  const armedAgo = (ms: number) => new Date(now - ms);
  const snap = (status: string, fetchedAt: Date) => ({ status, fetchedAt });

  it('holds the cool-off even with a fresh ok snapshot', () => {
    // The usage endpoint answering is not proof the inference endpoint recovered — the
    // cool-off is what stops a same-minute, wrong "back online".
    const v = serverErrorVerdict({
      since: armedAgo(SERVER_ERROR_COOLOFF_MS - 1000),
      now,
      snapshot: snap('ok', new Date(now - 500)),
      hasUsageWindow: true,
    });
    expect(v).toEqual({ back: false, giveUp: false });
  });

  it('reports back via probe once the cool-off passed and a fresh ok snapshot exists', () => {
    const since = armedAgo(SERVER_ERROR_COOLOFF_MS + 60_000);
    const v = serverErrorVerdict({
      since,
      now,
      snapshot: snap('ok', new Date(since.getTime() + 1000)),
      hasUsageWindow: true,
    });
    expect(v).toEqual({ back: true, via: 'probe', giveUp: false });
  });

  it('rejects an ok snapshot fetched BEFORE the failure (stale evidence)', () => {
    const since = armedAgo(SERVER_ERROR_COOLOFF_MS + 60_000);
    const v = serverErrorVerdict({
      since,
      now,
      snapshot: snap('ok', new Date(since.getTime() - 1000)),
      hasUsageWindow: true,
    });
    expect(v).toEqual({ back: false, giveUp: false });
  });

  it('rejects a fresh snapshot that errored', () => {
    const since = armedAgo(SERVER_ERROR_COOLOFF_MS + 60_000);
    const v = serverErrorVerdict({
      since,
      now,
      snapshot: snap('error', new Date(since.getTime() + 1000)),
      hasUsageWindow: true,
    });
    expect(v).toEqual({ back: false, giveUp: false });
  });

  it('falls back to the cool-off alone for a CLI with no usage window', () => {
    // amp / ollama / antigravity expose no window, so no probe can ever exist.
    const v = serverErrorVerdict({
      since: armedAgo(SERVER_ERROR_COOLOFF_MS + 1),
      now,
      snapshot: null,
      hasUsageWindow: false,
    });
    expect(v).toEqual({ back: true, via: 'cooloff', giveUp: false });
  });

  it('gives up on a probe-backed watch the provider never answers', () => {
    const v = serverErrorVerdict({
      since: armedAgo(SERVER_ERROR_WATCH_MAX_MS + 1000),
      now,
      snapshot: null,
      hasUsageWindow: true,
    });
    expect(v).toEqual({ back: false, giveUp: true });
  });

  it('gives up when the arm moment is unknown (row predates the column)', () => {
    const v = serverErrorVerdict({ since: null, now, snapshot: null, hasUsageWindow: true });
    expect(v).toEqual({ back: false, giveUp: true });
  });
});

describe('allowance evidence freshness', () => {
  const now = Date.now();
  it.each([13 * 60_000, 13 * 60_000 + 1])(
    'applies the existing 13-minute age bound (%s)',
    (age) => {
      const windows = win({
        fetchedAt: new Date(now - age),
        fiveHourPct: 100,
        fiveHourResetAt: new Date(now - 1),
      });
      expect(constrainingResetAt(windows, now)).toEqual(
        age === 13 * 60_000 ? new Date(now - 1) : null,
      );
      const verdict = allowanceVerdict({
        resetAt: null,
        since: new Date(now - 14 * 60_000),
        limit: 'five_hour',
        windows: { ...windows, fiveHourPct: 10 },
        snapshotOk: true,
        now,
      });
      expect(verdict).toEqual(
        age === 13 * 60_000
          ? { back: true, via: 'usage_dropped' }
          : { back: false, unjudgeable: true },
      );
      expect(
        allowanceVerdict({
          resetAt: new Date(now - 1),
          windows,
          snapshotOk: true,
          since: null,
          limit: null,
          now,
        }),
      ).toEqual({ back: true, via: 'reset' });
    },
  );
});
