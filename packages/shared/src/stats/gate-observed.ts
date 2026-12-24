import { GATE_SIGNAL_NAMES, GATE_SIGNALS, type GateSignal } from '../constants/gate-signals.js';

/** How many of the newest approvals the summary lists. */
export const GATE_OBSERVED_LATEST_LIMIT = 10;

/** One observe event joined to its task. */
export interface GateObservedRow {
  taskId: string;
  title: string;
  createdAt: Date;
  payload: unknown;
}

/** What the statistics show of the observe events in a window. */
export interface GateObservedSummary {
  decisions: number;
  skipped: number;
  signals: { signal: GateSignal; decisions: number; tasks: number }[];
  latest: { taskId: string; title: string; createdAt: string; signals: GateSignal[] }[];
}

/** The stored jsonb is never trusted: null unless every field has the expected shape. */
function parseSignals(value: unknown): GateSignal[] | null {
  const p = value as {
    version?: unknown;
    stepId?: unknown;
    round?: unknown;
    signals?: unknown;
  } | null;
  if (!p || p.version !== 1 || typeof p.stepId !== 'string' || !Number.isInteger(p.round))
    return null;
  if (!Array.isArray(p.signals) || p.signals.length === 0) return null;
  const names = new Set<GateSignal>();
  for (const entry of p.signals as unknown[]) {
    const signal = (entry as { signal?: unknown } | null)?.signal;
    if (typeof signal !== 'string' || !Object.hasOwn(GATE_SIGNALS, signal)) return null;
    names.add(signal as GateSignal);
  }
  return GATE_SIGNAL_NAMES.filter((name) => names.has(name));
}

/** Counts observe events per signal and lists the newest approvals, without paths or checks. */
export function summarizeGateObserved(
  rows: readonly GateObservedRow[],
  limit = GATE_OBSERVED_LATEST_LIMIT,
): GateObservedSummary {
  const counted = rows.flatMap((row) => {
    const signals = parseSignals(row.payload);
    return signals ? [{ ...row, signals }] : [];
  });
  counted.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return {
    decisions: counted.length,
    skipped: rows.length - counted.length,
    signals: GATE_SIGNAL_NAMES.map((signal) => {
      const standing = counted.filter((row) => row.signals.includes(signal));
      return {
        signal,
        decisions: standing.length,
        tasks: new Set(standing.map((row) => row.taskId)).size,
      };
    }),
    latest: counted.slice(0, limit).map(({ taskId, title, createdAt, signals }) => ({
      taskId,
      title,
      createdAt: createdAt.toISOString(),
      signals,
    })),
  };
}
