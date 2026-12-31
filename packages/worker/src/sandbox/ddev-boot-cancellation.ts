import { logger, safeErrorDetails } from '@haive/shared/logger';
import { withToolOutput } from '../tool-output-error.js';

export class DdevBootAbortedError extends Error {
  constructor() {
    super('DDEV startup was stopped');
    this.name = 'DdevBootAbortedError';
  }
}

export interface DdevBootScope {
  readonly signal: AbortSignal | undefined;
  throwIfAborted(): void;
  /** The immutable ID returned by docker run, never the reusable task container name. */
  created(containerId: string): void;
}

type ExclusiveOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
type BootEntry<T> =
  | {
      exclusive: false;
      controller: AbortController;
      promise: Promise<T>;
      subpath: string | symbol | undefined;
    }
  | { exclusive: true; promise: Promise<ExclusiveOutcome<unknown>> };

/** A caller at a newer epoch, or for another subpath, waits out the old boot and then gets its own.
 * Successful concurrent ensures still share one runner, as the runtime/VNC paths require. */
export class DdevBoots<T> {
  private readonly inFlight = new Map<string, BootEntry<T>>();

  /** Skip optional work if a boot owns the turn. The check and reservation are synchronous. */
  async tryExclusive(
    taskId: string,
    run: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.inFlight.has(taskId)) return;
    return this.exclusive(taskId, run, signal);
  }

  /** Reserve the same task entry for a destructive lifecycle operation. Unlike an
   * ensure, it must run after an earlier boot, including one that failed warm. */
  async exclusive<R>(taskId: string, run: () => Promise<R>, signal?: AbortSignal): Promise<R> {
    if (signal?.aborted) throw new DdevBootAbortedError();
    const entry = this.inFlight.get(taskId);
    if (entry) {
      await settledOrAborted(
        entry.promise.catch(() => {}),
        signal,
      );
      return this.exclusive(taskId, run, signal);
    }
    // Waiters need only the end of this operation. Its refusal/failure belongs to
    // the exclusive caller; a later ensure probes the runner for itself.
    const promise = Promise.resolve()
      .then(async (): Promise<ExclusiveOutcome<R>> => {
        try {
          return { ok: true, value: await run() };
        } catch (error) {
          return { ok: false, error };
        }
      })
      .finally(() => this.inFlight.delete(taskId));
    this.inFlight.set(taskId, { exclusive: true, promise });
    const outcome = await promise;
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  async ensure(
    taskId: string,
    signal: AbortSignal | undefined,
    boot: (signal: AbortSignal) => Promise<T>,
    subpath?: string | symbol,
  ): Promise<T> {
    if (signal?.aborted) throw new DdevBootAbortedError();
    let entry = this.inFlight.get(taskId);
    if (entry && (entry.exclusive || entry.subpath !== subpath)) {
      // Only the symbol-keyed boot can repair the name collision that failed a panel's start.
      const prior = typeof subpath === 'symbol' ? entry.promise.catch(() => {}) : entry.promise;
      await settledOrAborted(prior, signal);
      return this.ensure(taskId, signal, boot, subpath);
    }
    const joined = entry !== undefined;
    if (!entry) {
      const controller = new AbortController();
      // Publish the entry before invoking the boot so every concurrent caller can
      // attach its cancellation, including a step joining a signal-less runtime job.
      const promise = Promise.resolve()
        .then(() => boot(controller.signal))
        .finally(() => {
          this.inFlight.delete(taskId);
        });
      entry = { exclusive: false, controller, promise, subpath };
      this.inFlight.set(taskId, entry);
    }
    const held = entry;
    const abort = (): void => held.controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const result = await held.promise;
      if (signal?.aborted) throw new DdevBootAbortedError();
      return result;
    } catch (err) {
      if (!joined || !(err instanceof DdevBootAbortedError) || signal?.aborted) throw err;
      return this.ensure(taskId, signal, boot, subpath);
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
}

/** Waits out another subpath's boot: resolves once it succeeded or was stopped, and rejects with
 *  any other failure, which may have left its runner half-removed, or when `signal` aborts. */
function settledOrAborted(p: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(new DdevBootAbortedError());
    signal?.addEventListener('abort', onAbort, { once: true });
    void p
      .then(
        () => resolve(),
        (err: unknown) => (err instanceof DdevBootAbortedError ? resolve() : reject(err)),
      )
      .finally(() => signal?.removeEventListener('abort', onAbort));
  });
}

/** An interrupted cold boot owns its new runner until bring-up (including wiring) ends.
 * Remove it on abort to terminate nested builds too: killing the docker exec client alone
 * leaves its process running inside the container. A pre-existing runtime is not owned here,
 * since Stop must preserve its imported database. Failed bring-up also removes its new
 * runner so Retry cannot reuse a serving runtime whose database restore failed.
 * Await teardown before releasing the boot. */
export async function withDdevBootCancellation<T>(
  signal: AbortSignal | undefined,
  remove: (containerId: string) => Promise<void>,
  run: (scope: DdevBootScope) => Promise<T>,
): Promise<T> {
  let containerId: string | null = null;
  let teardown: Promise<void> | null = null;
  const removeOwnedRunner = (): void => {
    if (!containerId || teardown) return;
    teardown = remove(containerId);
    // The operation unwinds when removal closes docker exec. Observe this promise now,
    // then await it below, so a teardown failure cannot become an unhandled rejection.
    void teardown.catch(() => {});
  };
  const scope: DdevBootScope = {
    signal,
    throwIfAborted() {
      if (signal?.aborted) throw new DdevBootAbortedError();
    },
    created(id) {
      containerId = id;
      if (signal?.aborted) removeOwnedRunner();
    },
  };
  signal?.addEventListener('abort', removeOwnedRunner, { once: true });
  try {
    scope.throwIfAborted();
    const result = await run(scope);
    scope.throwIfAborted();
    return result;
  } catch (err) {
    try {
      removeOwnedRunner();
      if (teardown) await teardown;
    } catch (cause) {
      logger.warn(
        { containerId, cause: safeErrorDetails(cause) },
        'could not remove incomplete DDEV runner',
      );
      // A clean Stop lets waiters boot again. Failed removal must block that retry.
      // Otherwise keep the original boot failure so Gate 2 can classify it.
      if (signal?.aborted) {
        if (cause instanceof Error && Object.isExtensible(cause)) withToolOutput(cause);
        throw cause;
      }
    }
    if (signal?.aborted) throw new DdevBootAbortedError();
    throw err;
  } finally {
    signal?.removeEventListener('abort', removeOwnedRunner);
  }
}
