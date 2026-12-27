import { safeErrorMessage } from '@haive/shared/logger';
import { discoverTaskRunner, RunnerAbsentError, RunnerProbeError } from './runner-probe.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Docker from 'dockerode';
import { DDEV_RUNNER_VNC_PORT, appRunnerName, ddevRunnerName } from '@haive/shared';

const runnerNames = (taskId: string): string[] => [ddevRunnerName(taskId), appRunnerName(taskId)];

/** Execs in flight in each runtime runner, by container name. The reaper and every runner exec
 *  run in the worker process, so this count is what the reaper sees. */
const inFlight = new Map<string, number>();
// Removal yields to queued callers as well. A manual restore owns the fence
// those callers are waiting on, so only an executing command competes with it.
const executing = new Map<string, number>();
/** A new exec waits for every removal decision and replacement on its runner. A failed
 *  replacement reports the error to waiters even when no container survived to exec into. */
type Fence = Promise<void | Error>;
const fences = new Map<string, Set<Fence>>();
const replacement = new AsyncLocalStorage<{ taskId: string; fence: Fence; active: boolean }>();

/** Allow a cold start (15 minutes) and a snapshot restore (30 minutes), plus admission. */
export const RUNNER_FENCE_WAIT_MS = 60 * 60_000;
export class RunnerWaitError extends Error {}

/** Whether a command would have to wait for a removal decision, replacement or restore. */
export function runnerFenced(container: string): boolean {
  return fences.has(container);
}

function hold(taskId: string, fence: Fence): void {
  for (const name of runnerNames(taskId))
    fences.set(name, (fences.get(name) ?? new Set()).add(fence));
}

function drop(taskId: string, fence: Fence): void {
  for (const name of runnerNames(taskId)) {
    const held = fences.get(name);
    held?.delete(fence);
    if (held?.size === 0) fences.delete(name);
  }
}

/** The access job and CLI recovery use this scope. Their boot and restore execs must pass their
 *  own fence, but still wait for any independent removal decision. Returning false means
 *  the ensure returned a handle but the replacement is still owed a restore. */
export async function withRunnerReplacement<T>(
  taskId: string,
  boot: () => Promise<T>,
  refused?: (error: unknown) => boolean,
): Promise<T> {
  const { promise: fence, resolve } = Promise.withResolvers<void | Error>();
  const owner = { taskId, fence, active: true };
  let ready = false;
  try {
    const result = await replacement.run(owner, boot);
    ready = result !== false;
    return result;
  } catch (error) {
    // A refused decision leaves the runner untouched. Only the requester
    // receives that refusal, while waiting commands can proceed normally.
    ready = refused?.(error) ?? false;
    throw error;
  } finally {
    owner.active = false;
    drop(taskId, fence);
    resolve(
      ready
        ? undefined
        : new RunnerWaitError(
            'Runner replacement or database restore failed. Command was not run.',
          ),
    );
  }
}

/** Start only once this caller owns the boot, so joining another ensure or waiting for an
 *  app turn cannot block the very execs it is waiting for. Safe to repeat on a cold boot. */
export function beginRunnerReplacement(taskId: string): void {
  const owner = replacement.getStore();
  if (owner?.active && owner.taskId === taskId) hold(taskId, owner.fence);
}

/** Preserve the command result contract when the command never reached Docker. */
export function runnerWaitFailure(err: unknown): { exitCode: number; output: string } {
  if (!(
    err instanceof RunnerWaitError ||
    err instanceof RunnerAbsentError ||
    err instanceof RunnerProbeError
  ))
    throw err;
  return { exitCode: 1, output: safeErrorMessage(err) };
}

/** Runs `run` while the runner counts as busy, which keeps preemption off it. */
export async function whileRunnerBusy<T>(
  container: string,
  run: () => Promise<T>,
  waitMs = RUNNER_FENCE_WAIT_MS,
): Promise<T> {
  inFlight.set(container, (inFlight.get(container) ?? 0) + 1);
  try {
    if (fences.has(container)) {
      const own = replacement.getStore()?.fence;
      const deadline = Promise.withResolvers<never>();
      const timer = setTimeout(
        () =>
          deadline.reject(
            new RunnerWaitError('Timed out waiting for the runner. Command was not run.'),
          ),
        waitMs,
      );
      try {
        for (;;) {
          const pending = [...(fences.get(container) ?? [])].filter((f) => f !== own);
          if (!pending.length) break;
          const results = await Promise.race([Promise.all(pending), deadline.promise]);
          for (const result of results) if (result) throw result;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    executing.set(container, (executing.get(container) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const remaining = executing.get(container)! - 1;
      if (remaining) executing.set(container, remaining);
      else executing.delete(container);
    }
  } finally {
    const left = (inFlight.get(container) ?? 1) - 1;
    if (left > 0) inFlight.set(container, left);
    else inFlight.delete(container);
  }
}

/** Runs `run` while both of the task's runners count as busy: a CLI run drives them from its own
 *  container, so a reap decision must neither start under it nor see it as settled. */
export function whileTaskRunnersBusy<T>(taskId: string, run: () => Promise<T>): Promise<T> {
  return whileRunnerBusy(ddevRunnerName(taskId), () => whileRunnerBusy(appRunnerName(taskId), run));
}

/** Whether either runtime runner of the task has an exec in flight in this process. */
export function taskRunnerBusy(taskId: string, scope: 'all' | 'executing' = 'all'): boolean {
  const commands = scope === 'all' ? inFlight : executing;
  return runnerNames(taskId).some((name) => commands.has(name));
}

/** Runs `remove` only if the task's runners may still be taken, and says whether it did. Passed to
 *  an ensure only by a caller that does not use them itself. */
export type RemovalGuard = (remove: () => Promise<void>) => Promise<boolean>;

/** Holds new execs on the task's runners while `decide` runs. `decide` calls `idle()` last, right
 *  before it removes a runner: an exec that arrived meanwhile has registered and makes it false. */
export async function withRunnersFenced<T>(
  taskId: string,
  decide: (idle: () => boolean) => Promise<T>,
): Promise<T> {
  const { promise: fence, resolve: release } = Promise.withResolvers<void>();
  hold(taskId, fence);
  try {
    return await decide(() => !taskRunnerBusy(taskId));
  } finally {
    drop(taskId, fence);
    release();
  }
}

/** Whether Docker still runs an attached exec in either runner of the task. An exec outlives the
 *  worker or client that started it; a detached one (a port forwarder) never ends and is not work. */
export async function runnerExecLive(
  taskId: string,
  docker: Docker = new Docker(),
  timeoutMs = 8_000,
): Promise<boolean> {
  // Runs inside a reap fence, so a daemon that never answers must not hold the runner's execs; the
  // aborted request rejects, which reads as busy.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    return await attachedExecRunning(runnerNames(taskId), docker, deadline.signal);
  } finally {
    clearTimeout(timer);
  }
}

export function replayExecLive(id: string) {
  return inFlight.has(id) || attachedExecRunning([id], new Docker(), AbortSignal.timeout(8000));
}

async function attachedExecRunning(
  names: string[],
  docker: Docker,
  abortSignal: AbortSignal,
): Promise<boolean> {
  for (const name of names) {
    let execIds: string[];
    try {
      execIds = (await docker.getContainer(name).inspect({ abortSignal })).ExecIDs ?? [];
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) continue;
      return true;
    }
    for (const id of execIds) {
      try {
        const info = await docker.getExec(id).inspect({ abortSignal });
        if (info.Running && info.OpenStdout) return true;
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode !== 404) return true;
      }
    }
  }
  return false;
}

/** The runner ports a person holds a connection to while watching the app or debugging it: the
 *  browser desktop's VNC, Chrome's DevTools forward, the Node inspector and Xdebug. */
const SESSION_PORTS = new Set([DDEV_RUNNER_VNC_PORT, 9223, 9229, 9003]);

/** /proc/net/tcp state of an established connection. */
const ESTABLISHED = '01';

/** Whether /proc/net/tcp or tcp6 text holds a connection into one of those ports. */
function holdsSession(sockets: string): boolean {
  return sockets.split('\n').some((line) => {
    const [, local, , state] = line.trim().split(/\s+/);
    if (state !== ESTABLISHED || !local) return false;
    return SESSION_PORTS.has(Number.parseInt(local.slice(local.lastIndexOf(':') + 1), 16));
  });
}

/** Whether someone is connected to either runner of the task through one of those ports. Nothing
 *  else records a viewer or a debugger: the api pipes VNC straight to the runner. A runner that
 *  cannot be asked counts as connected. */
export async function runnerSessionOpen(taskId: string): Promise<boolean> {
  // Promisified on use, so importing this module asks nothing of node:child_process.
  const exec = promisify(execFile);
  for (const name of runnerNames(taskId)) {
    try {
      const runner = await discoverTaskRunner(name, taskId);
      if (!runner?.running) continue;
      const { stdout } = await exec(
        'docker',
        [
          'exec',
          runner.id,
          'sh',
          '-c',
          'cat /proc/net/tcp && { cat /proc/net/tcp6 2>/dev/null || true; }',
        ],
        { timeout: 8_000 },
      );
      if (holdsSession(stdout)) return true;
    } catch (err) {
      const stderr = String((err as { stderr?: unknown }).stderr ?? '');
      if (!/No such container|is not running/.test(stderr)) return true;
    }
  }
  return false;
}
