import { CLI_RUNNER_WAIT_HEADLINE, isFreeRedispatch } from '../queues/cli-exec/failure-class.js';

/** Live matches `cli_invocations_one_live_per_step_idx` (ended_at IS NULL AND superseded_at
 *  IS NULL): a Retry can supersede a run before it starts; nothing then picks it up. */
export function runIsLive(inv: { endedAt: Date | null; supersededAt: Date | null }): boolean {
  return inv.endedAt === null && inv.supersededAt === null;
}

// A superseding Retry releases even a failed admission. A started agent quoting the
// headline is never evidence that the worker refused to start it.
export function runnerAdmissionFailure(inv: {
  startedAt: Date | null;
  endedAt: Date | null;
  supersededAt: Date | null;
  exitCode: number | null;
  errorMessage: string | null;
}): string | null {
  return inv.startedAt === null &&
    inv.endedAt != null &&
    inv.supersededAt == null &&
    inv.exitCode === -1 &&
    inv.errorMessage?.startsWith(CLI_RUNNER_WAIT_HEADLINE)
    ? inv.errorMessage
    : null;
}

/** A run that produced no answer — it never started, was preempted, or a Retry, Resume or Stop
 *  superseded it. Check runnerAdmissionFailure before allowing a free retry. */
export function runNeverAnswered(inv: {
  errorMessage: string | null;
  startedAt: Date | null;
  supersededAt: Date | null;
}): boolean {
  return isFreeRedispatch(inv) || inv.supersededAt != null;
}

/** Exited 0 with no error text: the only run whose edits a merge commits as its answer. */
export function runFinishedCleanly(inv: {
  exitCode: number | null;
  errorMessage: string | null;
}): boolean {
  return inv.exitCode === 0 && !inv.errorMessage?.trim();
}
