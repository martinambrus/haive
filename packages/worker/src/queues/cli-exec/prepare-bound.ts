import type { CliExecutionResult } from '../../cli-executor/runner.js';
import type { SpawnOptions } from '../../cli-executor/runner.js';

/** Thrown by a bounded pre-create step when the supervised signal aborted or the deadline passed. */
export class PreparationStopped extends Error {
  constructor(readonly timedOut: boolean) {
    super('Invocation stopped before the sandbox was created');
  }
}

export type PrepareBound = <T>(step: () => Promise<T>) => Promise<T>;

/** What a stopped preparation resolves to: the shape owned-container.ts `empty()` returns. */
export function stoppedResult(stop: PreparationStopped): CliExecutionResult {
  return { exitCode: null, stdout: '', stderr: '', durationMs: 0, timedOut: stop.timedOut };
}

/**
 * Without supervision: the identity (no timer, no listener). With it: each step is raced against
 * the signal and the deadline, with the stop condition checked before the step starts. A step
 * that loses the race keeps running but its outcome, including a rejection, is discarded.
 * Returns the bound and a release that clears its one timer and listener.
 */
export function createPrepareBound(opts: SpawnOptions): {
  bound: PrepareBound;
  release: () => void;
} {
  if (!opts.supervision) return { bound: (step) => step(), release: () => {} };
  const { signal, deadline } = opts;
  const timedOut = () =>
    !signal?.aborted && deadline !== undefined && deadline.now() >= deadline.atMs;
  const stopError = () => new PreparationStopped(timedOut());
  const stopped = () => signal?.aborted === true || timedOut();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    if (deadline && Number.isFinite(deadline.atMs))
      timer = setTimeout(
        () => reject(new PreparationStopped(!signal?.aborted)),
        Math.max(0, deadline.atMs - deadline.now()),
      );
    if (signal) {
      onAbort = () => reject(new PreparationStopped(false));
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  // Never unhandled when no step is racing it.
  stop.catch(() => {});
  return {
    bound: async (step) => {
      if (stopped()) throw stopError();
      const running = step();
      running.catch(() => {});
      return Promise.race([running, stop]);
    },
    release: () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    },
  };
}
