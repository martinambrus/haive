import type { acquireRuntimeSlot } from './runtime-admission.js';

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
