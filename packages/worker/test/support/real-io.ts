import { vi } from 'vitest';

/*
 * Real file io is not on the fake clock. These helpers yield one real event-loop turn per
 * iteration (no timed delay) and are bounded by a real wall-clock deadline. Every reference is
 * captured at module load, before vi.useFakeTimers() can replace the global.
 */
const realSetImmediate = setImmediate;
const realNow = performance.now.bind(performance);

const DEFAULT_DEADLINE_MS = 10_000;

export interface RealIoOptions {
  /** Real wall-clock deadline in ms. */
  deadlineMs?: number;
  /** The clock the deadline is read from (ms). Defaults to the real `performance.now`. */
  now?: () => number;
}

/** One real event-loop turn with no timed delay: completed thread-pool io callbacks run. */
export const ioTurn = (): Promise<void> =>
  new Promise<void>((resolve) => realSetImmediate(resolve));

/** One real turn followed by a flush of the fake clock (no fake time passes). */
async function turn(): Promise<void> {
  await ioTurn();
  await vi.advanceTimersByTimeAsync(0);
}

/** Runs `turns` pump turns: a window for real io to settle where nothing is awaited. */
export async function pump(turns: number): Promise<void> {
  for (let i = 0; i < turns; i += 1) await turn();
}

/** Drives a promise on the fake clock, yielding to real io, until it settles. No fake time passes. */
export async function drive<T>(p: Promise<T>, opts: RealIoOptions = {}): Promise<T> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  const now = opts.now ?? realNow;
  const end = now() + (opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  while (!done && now() < end) await turn();
  if (!done) throw new Error('the promise never settled');
  return p;
}

export async function reached(predicate: () => boolean, opts: RealIoOptions = {}): Promise<void> {
  const now = opts.now ?? realNow;
  const end = now() + (opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  while (now() < end) {
    if (predicate()) return;
    await turn();
  }
  throw new Error('the awaited point was never reached');
}

/** Waits until `activity()` has not changed for `calmTurns` consecutive real turns. */
export async function quiet(
  activity: () => number,
  calmTurns = 2000,
  opts: RealIoOptions = {},
): Promise<void> {
  const now = opts.now ?? realNow;
  const end = now() + (opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  let last = activity();
  for (let calm = 0; calm < calmTurns;) {
    if (now() >= end) throw new Error('the activity never went quiet');
    await turn();
    const current = activity();
    calm = current === last ? calm + 1 : 0;
    last = current;
  }
}
