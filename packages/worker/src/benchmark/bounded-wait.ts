import type { Inflight } from './egress-scope.js';

export function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true &&
    (error === signal.reason ||
      (error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason))
  );
}

/** The value, or `ok: false` when the work fails, hangs past `ms` or is aborted. Never rejects. `track` keeps the work referenced until it settles. */
export async function within<T>(
  work: () => Promise<T>,
  ms: number,
  signal?: AbortSignal,
  track?: Inflight,
): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const running = Promise.resolve().then(work);
  track?.track(running);
  try {
    return await Promise.race([
      running.then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      ),
      new Promise<{ ok: false }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false }), ms);
        onAbort = () => resolve({ ok: false });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** Resolves when `p` settles or after `ms`; never rejects. */
export async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      p.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
