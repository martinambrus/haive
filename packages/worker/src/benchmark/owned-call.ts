import { OWNED_LOCAL_DEADLINE_MS } from '../sandbox/owned-container.js';
import { EgressRefusal } from './egress-refusal.js';
import {
  bounded,
  makeInflight,
  makeStop,
  teardownEntries,
  type EgressTeardown,
} from './egress-scope.js';
import type { DockerPort, JournalEntry, ResourceJournal } from './resource-owner.js';

export const OWNED_CALL_COMMAND_TIMEOUT_MS = 30_000;
const DOCKER_KINDS: ReadonlySet<string> = new Set(['container', 'network', 'volume']);

export interface OwnedCallLimits {
  commandTimeoutMs?: number;
  totalMs?: number;
  cleanup?: { commandTimeoutMs?: number; totalMs?: number };
}

export interface OwnedCall {
  /** Each call is raced against its own timer and the stop; a call the race gave up on stays tracked. */
  docker: DockerPort;
  /**
   * Races `fn` against the stop and rethrows its own error unchanged. Tracked by default, so a
   * teardown waits for it; pass `track: false` for work that can create nothing (a connect).
   */
  stage<T>(fn: () => Promise<T>, opts?: { track?: boolean }): Promise<T>;
  /** The docker entries journalled since the call started, read when asked. */
  own(): JournalEntry[];
  teardown(): Promise<EgressTeardown>;
  /** Resolves once every call the race gave up on has settled. */
  settled(): Promise<void>;
  /** A once-teardown over exactly the entries `own()` holds now. */
  freeze(): () => Promise<EgressTeardown>;
  end(): void;
}

/** One bounded, owned unit of docker work: a deadline, an abort, and a teardown that owns only what it wrote. */
export function ownedCall(input: {
  docker: DockerPort;
  journal: ResourceJournal;
  signal?: AbortSignal;
  limits?: OwnedCallLimits;
}): OwnedCall {
  const { journal } = input;
  const limits = input.limits ?? {};
  const stop = makeStop();
  const timer = setTimeout(
    () => stop.abort(new EgressRefusal('egress_deadline', 'total')),
    limits.totalMs ?? OWNED_LOCAL_DEADLINE_MS,
  );
  const onAbort = () => stop.abort(new EgressRefusal('egress_deadline', 'aborted'));
  input.signal?.addEventListener('abort', onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  const inflight = makeInflight();
  const known = new Set(journal.entries().map((e) => e.name));

  const own = (): JournalEntry[] =>
    journal.entries().filter((e) => !known.has(e.name) && DOCKER_KINDS.has(e.kind));
  const once = (entries: () => JournalEntry[]): (() => Promise<EgressTeardown>) => {
    let done: Promise<EgressTeardown> | undefined;
    return () =>
      (done ??= teardownEntries(input.docker, journal, entries, limits.cleanup, inflight));
  };
  const teardown = once(own);

  return {
    docker: bounded(
      input.docker,
      limits.commandTimeoutMs ?? OWNED_CALL_COMMAND_TIMEOUT_MS,
      stop,
      inflight,
    ),
    async stage(fn, opts) {
      const stopped = stop.reason();
      if (stopped) throw stopped;
      const work = fn();
      if (opts?.track !== false) inflight.track(work);
      return await Promise.race([work, stop.promise]);
    },
    own,
    teardown,
    settled: () => inflight.idle(),
    freeze() {
      const names = new Set(own().map((e) => e.name));
      return once(() => journal.entries().filter((e) => names.has(e.name)));
    },
    end() {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    },
  };
}
