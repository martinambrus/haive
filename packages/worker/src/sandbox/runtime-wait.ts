import { ConfigUnavailableError } from '@haive/shared';
import { REDIS_UNAVAILABLE_CODE } from '@haive/shared/constants';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import { RunnerWaitError } from './runner-activity.js';
import { RuntimeListingError, type acquireRuntimeSlot } from './runtime-admission.js';
import { RuntimeSizingError } from './runtime-caps.js';

/** Shared cold-boot progress for app and DDEV runners. */
export function runtimeWaitProgress(
  onProgress?: (line: string) => void,
): NonNullable<Parameters<typeof acquireRuntimeSlot>[2]> {
  return (busyMb, budgetMb, reason) =>
    onProgress?.(
      reason === 'sizing_failed'
        ? 'waiting for the runtime memory budget to be calculated'
        : reason === 'docker_unavailable'
          ? 'waiting for Docker to list running containers before starting the runtime'
          : `waiting for a free runtime slot — ${busyMb} MB of ${budgetMb} MB in use`,
    );
}

/** Only these refusals can defer a step during runtime acquisition. */
export function appBootWaitReason(err: unknown): string | undefined {
  if (err instanceof CheckoutUnavailableError) return 'The repository checkout is unavailable.';
  if (err instanceof ConfigUnavailableError) return 'The configuration store is unavailable.';
  if (err instanceof RuntimeListingError) return 'Docker could not list running containers.';
  if (err instanceof RuntimeSizingError) return 'Runtime limits could not be determined.';
  // The reservation gate's Redis outage (RedisUnavailableError). Matched by its
  // code, not its class, so the many test mocks of redis.js need not export it.
  if (err instanceof Error && (err as { code?: unknown }).code === REDIS_UNAVAILABLE_CODE) {
    return 'Worker Redis is unavailable.';
  }
  return undefined;
}

/** Only an acquiring caller opts in. The same cause after launch must never replay a step. */
export class RuntimeAdmissionDeferredError extends Error {}

export function deferRuntimeRefusal(err: unknown): never {
  const reason = appBootWaitReason(err);
  if (reason) throw new RuntimeAdmissionDeferredError(reason, { cause: err });
  throw err;
}

/** A probe blocked by runner replacement can retry. Other exec errors leave health unknown. */
export function deferRunnerWait(err: unknown): never {
  if (err instanceof RunnerWaitError) {
    throw new RuntimeAdmissionDeferredError('The runner was not ready for the probe.', {
      cause: err,
    });
  }
  throw err;
}
