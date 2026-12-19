// Stopgap: delete when the shared real-io helper is on the base.
// A real event-loop turn through a pre-captured setImmediate (no timed delay), bounded by a real
// wall-clock deadline, with the fake clock flushed after each turn.
import { vi } from 'vitest';

// captured at import, before any vi.useFakeTimers() replaces them
const realSetImmediate = globalThis.setImmediate;
const realNow = performance.now.bind(performance);

const DEADLINE_MS = 10_000;

export async function turn(): Promise<void> {
  await new Promise<void>((resolve) => realSetImmediate(resolve));
  await vi.advanceTimersByTimeAsync(0);
}

export async function until(done: () => boolean, deadlineMs = DEADLINE_MS): Promise<void> {
  const end = realNow() + deadlineMs;
  while (!done()) {
    if (realNow() > end) throw new Error('the awaited point was never reached');
    await turn();
  }
}

export async function drive<T>(p: Promise<T>, deadlineMs = DEADLINE_MS): Promise<T> {
  let settled = false;
  p.then(
    () => (settled = true),
    () => (settled = true),
  );
  const end = realNow() + deadlineMs;
  while (!settled) {
    if (realNow() > end) throw new Error('the promise never settled');
    await turn();
  }
  return p;
}

export async function quietTurns(n = 40, deadlineMs = DEADLINE_MS): Promise<void> {
  const end = realNow() + deadlineMs;
  for (let i = 0; i < n; i += 1) {
    if (realNow() > end) throw new Error('the quiet turns did not finish');
    await turn();
  }
}
