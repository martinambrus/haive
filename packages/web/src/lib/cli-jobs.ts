import { CLI_SIGN_OUT_AUTH_WAIT_MS, CLI_POLLABLE_JOB_OPTS } from '@haive/shared/constants';
import type { CliSignOutJobResult, RefreshCliVersionsJobResult } from '@haive/shared/constants';
import { api, type CliPackageVersionsEntry, type CliProbeResult } from './api-client';

/** What a running cli-exec job the UI started is doing right now, for the button label.
 *
 *  `queued` is the state this whole polling path exists for: these jobs share `cli-exec-queue`
 *  with agent invocations and cannot preempt one, so waiting minutes behind multi-minute CLI
 *  runs is normal operation, not a failure. Showing it as its own phase is the difference
 *  between "the machine is busy" and the 504 this replaced, which read as "provider broken". */
export type QueuedJobPhase = 'queued' | 'running';

/** Map a BullMQ job state to the two phases the UI distinguishes.
 *
 *  Only `active` means a worker holds the job. `waiting`, `prioritized` and `delayed` are all
 *  just different ways of waiting for a slot, so they collapse into one user-facing phase. */
export function jobPhaseForState(state: string | undefined): QueuedJobPhase {
  return state === 'active' ? 'running' : 'queued';
}

export type SignOutResult = CliSignOutJobResult & { outcomeUnknown?: boolean };

export function signOutSummary(result: SignOutResult): string {
  if (result.outcomeUnknown)
    return 'Sign-out result is no longer available. Check the account status before trying again.';
  if (result.superseded)
    return 'Sign-out skipped because you signed in again. Your current login was kept.';
  if (!result.ok && result.failed.length === 0)
    return result.reason === 'provider_not_found'
      ? 'Sign-out failed. Provider not found.'
      : 'Sign-out failed. Check the account status before trying again.';
  if (!result.ok)
    return `Failed: ${result.failed.map((f) => `${f.name} (${f.stderr})`).join('; ')}. The saved login tokens and the recorded login status were left as they were; try again once that is resolved.`;
  if (result.removed.length > 0) return `Removed: ${result.removed.join(', ')}`;
  return result.tokensDeleted ? 'Your saved Claude tokens were deleted.' : 'Already signed out.';
}

const POLL_INTERVAL_MS = 2_000;

/** Default browser wait budget. CLI_POLLABLE_JOB_OPTS retains results from completion,
 *  not enqueue: the gap between polls must fit retention, not this total duration. */
export const POLL_TIMEOUT_MS = 10 * 60 * 1000;
// Leave time for the worker's deferred retry and the final status request after its auth wait.
export const SIGN_OUT_POLL_TIMEOUT_MS = CLI_SIGN_OUT_AUTH_WAIT_MS + 2 * 60_000;

function signOutPollTimeout(
  phase: QueuedJobPhase,
  state: string | undefined,
  waitReason?: string,
): Error {
  if (state !== 'delayed') return pollTimeout(phase);
  if (waitReason === 'settings_changed')
    return new Error(
      'CLI authentication settings changed. Sign-out keeps going in the background. Check the account status before trying again.',
    );
  if (waitReason !== 'auth_busy')
    return new Error(
      'Sign-out is still queued. It keeps going in the background. Check the account status before trying again.',
    );
  return new Error(
    'Still waiting for this account to become available. Sign-out keeps going in the background. Check the account status before trying again.',
  );
}

function pollTimeout(phase: QueuedJobPhase): Error {
  const state = phase === 'running' ? 'running' : 'queued behind running CLI jobs';
  return new Error(
    `Still ${state}. The job keeps going in the background. Check its status before trying again.`,
  );
}

function refreshPollTimeout(phase: QueuedJobPhase): Error {
  const state = phase === 'running' ? 'running' : 'queued behind running CLI jobs';
  return new Error(
    `Still ${state}. The refresh keeps going in the background. The latest refresh result is saved. Administrators can view it here after it finishes, including after reopening this page.`,
  );
}

const MAX_CONSECUTIVE_POLL_FAILURES = 3;

function pollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

type PollResponse<TDone> =
  | { status: 'pending'; state?: string; waitReason?: string }
  | ({ status: 'done' } & TDone)
  | { status: 'failed'; error: string };

/** Start a cli-exec job and poll its status route until it finishes.
 *
 *  Resolves with the done response, or throws with a message fit to show the user: the job's
 *  own failure reason, an expired job, or the last observed phase once the poll window is
 *  spent. Giving up polling does NOT cancel the job — it runs to completion either way. */
async function runQueuedJob<TDone>(
  startPath: string,
  statusPath: (jobId: string) => string,
  onPhase?: (phase: QueuedJobPhase) => void,
  signal?: AbortSignal,
  polling: {
    timeoutMs: number;
    timeoutError: (phase: QueuedJobPhase, state: string | undefined, waitReason?: string) => Error;
    expiredResult?: () => TDone;
  } = { timeoutMs: POLL_TIMEOUT_MS, timeoutError: pollTimeout },
): Promise<TDone> {
  signal?.throwIfAborted();
  const { jobId } = signal
    ? await api.post<{ jobId: string }>(startPath, undefined, signal)
    : await api.post<{ jobId: string }>(startPath);
  signal?.throwIfAborted();
  let phase: QueuedJobPhase = 'queued';
  let lastState: string | undefined;
  let lastWaitReason: string | undefined;
  let lastObservedAt: number | undefined;
  onPhase?.(phase);

  const deadline = Date.now() + polling.timeoutMs;
  let failures = 0;
  for (;;) {
    signal?.throwIfAborted();
    // A resumed sign-out tab gets one final lookup even after its polling window:
    // completion or an expired result is more useful than stale timeout copy.
    if (Date.now() >= deadline && !polling.expiredResult)
      throw polling.timeoutError(phase, lastState, lastWaitReason);
    let res: PollResponse<TDone>;
    try {
      res = signal
        ? await api.get<PollResponse<TDone>>(statusPath(jobId), signal)
        : await api.get<PollResponse<TDone>>(statusPath(jobId));
    } catch (error) {
      signal?.throwIfAborted();
      const { status, code } = error as { status?: number; code?: string };
      // Once an owned job was observed and a full retention window passed, a missing
      // result cannot prove failure. Sign-out can return a neutral unknown outcome;
      // other job kinds keep their existing error behavior.
      if (
        code === 'job_expired' &&
        lastObservedAt !== undefined &&
        Date.now() - lastObservedAt >= CLI_POLLABLE_JOB_OPTS.removeOnComplete.age * 1000 &&
        polling.expiredResult
      )
        return polling.expiredResult();
      // Expiry and other client refusals are final; retry only transient requests.
      if (
        code === 'job_expired' ||
        (status !== undefined && status < 500 && status !== 408 && status !== 429) ||
        ++failures >= MAX_CONSECUTIVE_POLL_FAILURES
      )
        throw error;
      if (Date.now() >= deadline) throw polling.timeoutError(phase, lastState, lastWaitReason);
      await pollDelay(Math.min(POLL_INTERVAL_MS, deadline - Date.now()), signal);
      continue;
    }
    signal?.throwIfAborted();
    failures = 0;
    if (res.status === 'done') return res;
    if (res.status === 'failed') throw new Error(res.error);

    lastObservedAt = Date.now();
    lastState = res.state;
    lastWaitReason = res.waitReason;
    phase = jobPhaseForState(lastState);
    onPhase?.(phase);
    if (Date.now() >= deadline) throw polling.timeoutError(phase, lastState, lastWaitReason);
    await pollDelay(Math.min(POLL_INTERVAL_MS, deadline - Date.now()), signal);
  }
}

export async function runCliProbe(
  providerId: string,
  onPhase?: (phase: QueuedJobPhase) => void,
): Promise<CliProbeResult> {
  const { result } = await runQueuedJob<{ result: CliProbeResult }>(
    `/cli-providers/${providerId}/test`,
    (jobId) => `/cli-providers/${providerId}/test/${jobId}`,
    onPhase,
  );
  return result;
}

export async function runCliSignOut(
  providerId: string,
  onPhase?: (phase: QueuedJobPhase) => void,
  signal?: AbortSignal,
): Promise<SignOutResult> {
  const { result } = await runQueuedJob<{ result: SignOutResult }>(
    `/cli-providers/${providerId}/sign-out`,
    (jobId) => `/cli-providers/${providerId}/sign-out/${jobId}`,
    onPhase,
    signal,
    {
      timeoutMs: SIGN_OUT_POLL_TIMEOUT_MS,
      timeoutError: signOutPollTimeout,
      expiredResult: () => ({
        result: { ok: false, outcomeUnknown: true, removed: [], failed: [] },
      }),
    },
  );
  return result;
}

/** Neither refresh runner throws when `result.ok` is false: the sources that did refresh were
 *  applied, and a throw would make the caller skip using them. The caller shows `result`. The
 *  catalog poll answers it to an admin only, so for anyone else it is undefined. */
export async function runCatalogVersionRefresh(
  name: string,
  onPhase?: (phase: QueuedJobPhase) => void,
): Promise<{ entry: CliPackageVersionsEntry; result: RefreshCliVersionsJobResult | undefined }> {
  const { entry, result } = await runQueuedJob<{
    entry: CliPackageVersionsEntry;
    result?: RefreshCliVersionsJobResult;
  }>(
    `/cli-providers/catalog/${name}/refresh-versions`,
    (jobId) => `/cli-providers/catalog/${name}/refresh-versions/${jobId}`,
    onPhase,
    undefined,
    { timeoutMs: POLL_TIMEOUT_MS, timeoutError: refreshPollTimeout },
  );
  return { entry, result };
}

export async function runPricingRefresh(
  onPhase?: (phase: QueuedJobPhase) => void,
  signal?: AbortSignal,
): Promise<RefreshCliVersionsJobResult> {
  const { result } = await runQueuedJob<{ result: RefreshCliVersionsJobResult }>(
    '/cli-pricing/refresh',
    (jobId) => `/cli-pricing/refresh/${jobId}`,
    onPhase,
    signal,
    { timeoutMs: POLL_TIMEOUT_MS, timeoutError: refreshPollTimeout },
  );
  return result;
}
