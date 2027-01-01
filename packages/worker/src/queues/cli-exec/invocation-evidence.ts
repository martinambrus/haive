import type {
  ExecutionLifecycleEvent,
  OwnedCleanupEvidence,
} from '../../cli-executor/execution-control.js';
import type {
  ExecutionOutcome,
  PreparedInvocation,
  InvocationSteering,
} from './invocation-contracts.js';

import { TransportPolicyRefusal } from '../../cli-adapters/transport-policy.js';
import {
  OWNED_CLEANUP_TIMEOUT_MS,
  OWNED_LOCAL_DEADLINE_MS,
} from '../../sandbox/owned-container.js';

export const DEFAULT_RAW_EVIDENCE_BYTES = 16 * 1024 * 1024;
export interface ObservedModel {
  channel: 'requested' | 'served' | 'billed' | 'used' | 'label';
  model: string;
  source:
    'stream-json' | 'codex-app-server' | 'gemini-stats' | 'antigravity-log' | 'muse-code-jsonl';
}
export interface InvocationEvidence {
  raw: {
    frames: { stream: 'stdout' | 'stderr'; bytes: Buffer }[];
    retainedBytes: number;
    observedBytes: number;
    complete: boolean;
  };
  termination: {
    cause: 'exit' | 'deadline' | 'cancel' | 'overflow' | null;
    phase: 'before-create' | 'creating' | 'after-create';
  };
  send: { stdinWritten: boolean; stdinClosed: boolean; turnSent: boolean; turnAccepted: boolean };
  models: ObservedModel[];
  cleanup?: OwnedCleanupEvidence;
  cleanupChecks: OwnedCleanupEvidence[];
  cleanupFailures: ('input-teardown' | 'runtime-cleanup' | 'steering-teardown')[];
}

class InvocationStopped extends Error {}

/** Opt-in wrapper. Production without these options never enters this path. */
export async function superviseInvocation(
  input: PreparedInvocation,
  execute: (input: PreparedInvocation) => Promise<ExecutionOutcome>,
): Promise<ExecutionOutcome> {
  if (!input.runtime.spawner.capturesRawBytes) {
    throw new Error('Complete invocation evidence requires a raw-byte spawner');
  }
  const cap = input.supervision?.maxRawBytes ?? DEFAULT_RAW_EVIDENCE_BYTES;
  if (!Number.isSafeInteger(cap) || cap < 0) throw new Error('Invalid raw evidence byte limit');
  const cleanupMs = input.supervision?.cleanupTimeoutMs ?? OWNED_CLEANUP_TIMEOUT_MS;
  if (!Number.isSafeInteger(cleanupMs) || cleanupMs <= 0 || cleanupMs > 2_147_483_647)
    throw new Error('Invalid invocation cleanup bound');
  const enclosing = input.limits.deadline;
  const now = () => (enclosing ? enclosing.now() : performance.now());
  const started = now();
  const localBound =
    input.limits.timeoutMs === undefined
      ? enclosing
        ? Infinity
        : started + OWNED_LOCAL_DEADLINE_MS
      : started + input.limits.timeoutMs;
  const deadline = { atMs: Math.min(enclosing?.atMs ?? Infinity, localBound), now };
  if (
    !Number.isFinite(deadline.atMs) ||
    !Number.isFinite(deadline.now()) ||
    deadline.atMs - deadline.now() > 2_147_483_647
  ) {
    throw new Error('Invalid monotonic invocation deadline');
  }
  const evidence: InvocationEvidence = {
    raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: true },
    termination: { cause: null, phase: 'before-create' },
    send: { stdinWritten: false, stdinClosed: false, turnSent: false, turnAccepted: false },
    models: [],
    cleanupChecks: [],
    cleanupFailures: [],
  };
  const abort = new AbortController();
  let phase: InvocationEvidence['termination']['phase'] = 'before-create';
  let collecting = true;
  const latch = (cause: InvocationEvidence['termination']['cause']) => {
    if (evidence.termination.cause !== null) return;
    evidence.termination = { cause, phase };
  };
  const stop = (cause: 'cancel' | 'deadline' | 'overflow') => {
    latch(cause);
    abort.abort();
  };
  const cancel = () => stop('cancel');
  input.signal?.addEventListener('abort', cancel, { once: true });
  if (input.signal?.aborted) cancel();
  const check = () => {
    if (deadline.now() >= deadline.atMs) stop('deadline');
    if (abort.signal.aborted) throw new InvocationStopped('Invocation stopped before send');
  };
  // Recheck the monotonic clock at every phase boundary too: timers can run late.
  const timer = setTimeout(() => stop('deadline'), Math.max(0, deadline.atMs - deadline.now()));
  const wait = async <T>(pending: Promise<T>): Promise<T> => {
    const stopped = () =>
      rejectStop(new InvocationStopped('Invocation stopped during preparation'));
    let rejectStop: (error: Error) => void = () => {};
    const cut = new Promise<never>((_resolve, reject) => {
      rejectStop = reject;
    });
    abort.signal.addEventListener('abort', stopped, { once: true });
    try {
      check();
      const value = await Promise.race([pending, cut]);
      check();
      return value;
    } finally {
      abort.signal.removeEventListener('abort', stopped);
    }
  };
  // A sink publication never holds a supervised run past cancel or deadline. Once stopped, stop
  // waiting for it without failing the run; a late rejection is still handled.
  const release = (pending: Promise<void>): Promise<void> => {
    if (abort.signal.aborted) {
      pending.catch(() => {});
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const stop = () => resolve();
      abort.signal.addEventListener('abort', stop, { once: true });
      pending.then(
        () => {
          abort.signal.removeEventListener('abort', stop);
          resolve();
        },
        (error: unknown) => {
          abort.signal.removeEventListener('abort', stop);
          reject(error);
        },
      );
    });
  };
  const onLifecycle = (event: ExecutionLifecycleEvent) => {
    if (!collecting) return;
    switch (event.type) {
      case 'deadline':
        latch('deadline');
        break;
      case 'cancel':
        latch('cancel');
        break;
      case 'overflow':
        stop('overflow');
        break;
      case 'creating':
        phase = 'creating';
        break;
      case 'created':
        phase = 'after-create';
        break;
      case 'stdin-written':
        evidence.send.stdinWritten = true;
        break;
      case 'stdin-closed':
        evidence.send.stdinClosed = true;
        break;
      case 'exit':
        latch(event.timedOut ? 'deadline' : 'exit');
        break;
    }
  };
  const modelKeys = new Set<string>();
  const model = (entry: ObservedModel) => {
    if (!collecting) return;
    const key = JSON.stringify(entry);
    if (!modelKeys.has(key)) {
      modelKeys.add(key);
      evidence.models.push(entry);
    }
    input.sinks.model?.(entry);
  };
  const spawner = Object.assign(
    async (...args: Parameters<PreparedInvocation['runtime']['spawner']>) => {
      check();
      const [spec, options, context] = args;
      const output = await input.runtime.spawner(
        spec,
        {
          ...options,
          timeoutMs: Math.max(
            0,
            Math.min(options.timeoutMs ?? Infinity, deadline.atMs - deadline.now()),
          ),
          signal: options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal,
          deadline,
          ...(input.supervision ? { supervision: input.supervision } : {}),
          onOutputBytes: (stream, bytes) => {
            if (!collecting) return;
            evidence.raw.observedBytes += bytes.length;
            if (evidence.raw.complete && evidence.raw.retainedBytes + bytes.length <= cap) {
              evidence.raw.frames.push({ stream, bytes: Buffer.from(bytes) });
              evidence.raw.retainedBytes += bytes.length;
            } else {
              evidence.raw.complete = false;
              stop('overflow');
            }
            options.onOutputBytes?.(stream, bytes);
          },
          onLifecycle: (event) => {
            onLifecycle(event);
            options.onLifecycle?.(event);
          },
        },
        {
          ...context,
          onPreparedSpec: (preparedSpec) => wait(context.onPreparedSpec(preparedSpec)),
        },
      );
      if (output.clientClosed === false) evidence.raw.complete = false;
      if (output.timedOut) latch('deadline');
      else if (output.clientClosed !== false) latch('exit');
      if (output.cleanup) {
        if (!evidence.cleanup || evidence.cleanup.status === 'verified-absent')
          evidence.cleanup = output.cleanup;
        evidence.cleanupChecks.push(output.cleanup);
      }
      return output;
    },
    {
      capturesRawBytes: true,
      publishesRawOutput: input.runtime.spawner.publishesRawOutput,
    },
  );
  const opening = new Set<Promise<unknown>>();
  const steeringTeardowns: (() => Promise<void>)[] = [];
  // Returned evidence is sealed: a teardown rejecting after the return is still handled, but
  // never changes what the caller already holds.
  let sealed = false;
  const recordSteeringTeardownFailure = () => {
    if (!sealed && !evidence.cleanupFailures.includes('steering-teardown'))
      evidence.cleanupFailures.push('steering-teardown');
  };
  const guardedSoftTimeout =
    (
      schedule: InvocationSteering['scheduleSoftTimeout'],
    ): InvocationSteering['scheduleSoftTimeout'] =>
    async (invocationId, timeoutMs) => {
      check();
      const pending = schedule(invocationId, timeoutMs);
      // A timer handed over after the run stopped has no owner left to clear it.
      pending.then(
        (timer) => {
          if (timer && abort.signal.aborted) clearTimeout(timer);
        },
        () => undefined,
      );
      return wait(pending);
    };
  const guardedOpen =
    (open: InvocationSteering['open']): InvocationSteering['open'] =>
    async (options) => {
      check();
      const pending = open({ ...options, signal: abort.signal });
      opening.add(pending);
      const ready = pending.then(
        (opened) => {
          opening.delete(pending);
          if (!opened.steer) return opened;
          const original = opened.steer;
          let closed: Promise<void> | undefined;
          const close = () => (closed ??= Promise.resolve().then(() => original.teardown()));
          steeringTeardowns.push(close);
          // A late dependency cannot reopen a cancelled run. Its outcome is already unknown.
          if (abort.signal.aborted) void close().catch(() => recordSteeringTeardownFailure());
          return {
            ...opened,
            steer: {
              ...original,
              teardown: () => {
                // Handled where it is first launched: the cleanup loop awaits the same promise later.
                void close().catch(() => recordSteeringTeardownFailure());
              },
            },
          };
        },
        (error) => {
          opening.delete(pending);
          throw error;
        },
      );
      return wait(ready);
    };
  let outcome: ExecutionOutcome;
  try {
    check();
    outcome = await execute({
      ...input,
      signal: abort.signal,
      limits: { ...input.limits, deadline },
      sinks: {
        ...input.sinks,
        chunk: (stream, data) => release(input.sinks.chunk(stream, data)),
        ...(input.sinks.steerable
          ? { steerable: (value: boolean) => release(input.sinks.steerable!(value)) }
          : {}),
        ...(input.sinks.steeringUnavailable
          ? { steeringUnavailable: () => release(input.sinks.steeringUnavailable!()) }
          : {}),
        model,
        phaseDeadline: () => {
          latch('deadline');
          input.sinks.phaseDeadline?.();
        },
        turnSent: () => {
          evidence.send.turnSent = true;
          input.sinks.turnSent?.();
        },
        turnAccepted: () => {
          evidence.send.turnAccepted = true;
          input.sinks.turnAccepted?.();
        },
      },
      runtime: {
        ...input.runtime,
        spawner,
        input: {
          ...input.runtime.input,
          ...(input.runtime.input.open ? { open: guardedOpen(input.runtime.input.open) } : {}),
          ...(input.runtime.input.scheduleSoftTimeout
            ? { scheduleSoftTimeout: guardedSoftTimeout(input.runtime.input.scheduleSoftTimeout) }
            : {}),
        },
        ...(input.runtime.steering
          ? {
              steering: {
                ...input.runtime.steering,
                open: guardedOpen(input.runtime.steering.open),
                scheduleSoftTimeout: guardedSoftTimeout(input.runtime.steering.scheduleSoftTimeout),
              },
            }
          : {}),
        validate: (...args) => {
          check();
          return wait(input.runtime.validate(...args));
        },
        materializeEnvironment: () => {
          check();
          return wait(input.runtime.materializeEnvironment());
        },
        config: {
          promptCaching1h: () => {
            check();
            return wait(input.runtime.config.promptCaching1h());
          },
        },
      },
    });
  } catch (error) {
    outcome = {
      exitCode: null,
      rawOutput: '',
      parsedOutput: null,
      errorMessage: error instanceof Error ? error.message : 'Invocation execution failed',
      ...(error instanceof TransportPolicyRefusal
        ? {
            transportPolicyRefusal: { code: error.code, capability: error.capability ?? null },
            ...(error.record ? { transportPolicy: error.record } : {}),
          }
        : {}),
    };
  } finally {
    collecting = false;
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', cancel);
    const bounded = async <T>(action: (signal: AbortSignal) => T | Promise<T>): Promise<T> => {
      const cleanupAbort = new AbortController();
      let bound: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          Promise.resolve().then(() => action(cleanupAbort.signal)),
          new Promise<never>((_resolve, reject) => {
            bound = setTimeout(() => {
              cleanupAbort.abort();
              reject(new Error('Cleanup deadline'));
            }, cleanupMs);
          }),
        ]);
      } finally {
        clearTimeout(bound);
        cleanupAbort.abort();
      }
    };
    if (opening.size) evidence.cleanup = { status: 'unknown', reason: 'steering-setup-unverified' };
    for (const close of steeringTeardowns) {
      try {
        await bounded(() => close());
      } catch {
        recordSteeringTeardownFailure();
      }
    }
    if (input.runtime.input.teardown) {
      try {
        await bounded((signal) => input.runtime.input.teardown!(signal));
      } catch {
        evidence.cleanupFailures.push('input-teardown');
      }
    }
    if (input.runtime.cleanup) {
      try {
        const checked = await bounded((signal) => input.runtime.cleanup!(signal));
        evidence.cleanupChecks.push(checked);
        if (!evidence.cleanup || evidence.cleanup.status === 'verified-absent')
          evidence.cleanup = checked;
      } catch {
        evidence.cleanupFailures.push('runtime-cleanup');
      }
    }
    if (evidence.cleanupFailures.length) {
      evidence.cleanup = { ...evidence.cleanup, status: 'failed', reason: 'cleanup-incomplete' };
    }
  }
  sealed = true;
  return { ...outcome, evidence };
}
