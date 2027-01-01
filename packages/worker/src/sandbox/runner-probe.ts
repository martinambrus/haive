import { safeErrorDetails } from '@haive/shared/logger';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const RUNNER_PROBE_TIMEOUT_MS = 15_000;

export type RunnerPresence =
  | { state: 'present'; running: boolean }
  | { state: 'absent' }
  | { state: 'unknown'; error: RunnerProbeError };

// The key must also be available when a test mocks the logger at module load.
const SERIALIZE_CAUSE = Symbol.for('haive.serialize-cause');

// Only diagnoses written by Haive are safe to quote. Even a JSON parse error
// without command fields can include bytes from Docker's reply.
export class RunnerProbeDiagnosis extends Error {}

export class RunnerProbeError extends Error {
  readonly retryable = true;

  constructor(
    name: string,
    cause: unknown,
    readonly reason: 'probe' | 'editor_removal' = 'probe',
  ) {
    super(
      reason === 'editor_removal'
        ? `Could not remove editor ${name}. Retry after checking the container.`
        : `Cannot determine whether runner ${name} exists or is running. Retry when Docker is available.`,
      { cause },
    );
    this.name = 'RunnerProbeError';
  }

  [SERIALIZE_CAUSE]() {
    // Docker diagnostics in the cause would otherwise be appended to the retry message by pino.
    if (this.cause instanceof RunnerProbeDiagnosis)
      return { name: this.cause.constructor.name, message: this.cause.message };
    return safeErrorDetails(this.cause);
  }
}

async function runnerListing(name: string, format: string, timeout: number): Promise<string> {
  // Runner names use the install id's [a-z0-9_] plus hyphens and UUIDs. Validate
  // before embedding a name in the regex filter; a bad caller is a programming error.
  if (!/^[a-z0-9]/.test(name) || /[^a-z0-9_-]/.test(name)) {
    throw new Error(`Invalid runner name: ${name}`);
  }
  try {
    // MEASURED by the session with Docker 29.9.2 (host CLI) and 29.9.3 (worker
    // image CLI): this exact-name ps filter reports "running" for haive-postgres,
    // and empty stdout, exit 0, for a missing name or the partial haive-postgr.
    // Mirror ddevRunnerLife's anchored listing: absence needs no stderr wording.
    const { stdout } = await promisify(execFile)(
      'docker',
      ['ps', '-a', '--no-trunc', '--filter', `name=^/${name}$`, '--format', format],
      { timeout },
    );
    return stdout.replace(/\r?\n$/, '');
  } catch (cause) {
    throw new RunnerProbeError(name, cause);
  }
}

function runnerState(name: string, value: string): RunnerPresence {
  switch (value) {
    case '':
      return { state: 'absent' };
    case 'running':
    case 'paused':
    case 'restarting':
      return { state: 'present', running: true };
    case 'created':
    case 'exited':
    case 'dead':
    case 'removing':
      return { state: 'present', running: false };
    default:
      return {
        state: 'unknown',
        error: new RunnerProbeError(
          name,
          new RunnerProbeDiagnosis('Docker ps returned an invalid runner state listing'),
        ),
      };
  }
}

/** One read for existence and liveness. Neither an invalid successful reply nor a
 * daemon, spawn or timeout failure is evidence that a runner may be replaced. */
export async function probeRunner(
  name: string,
  timeout = RUNNER_PROBE_TIMEOUT_MS,
): Promise<RunnerPresence> {
  try {
    return runnerState(name, (await runnerListing(name, '{{.State}}', timeout)).trim());
  } catch (error) {
    if (error instanceof RunnerProbeError) return { state: 'unknown', error };
    throw error;
  }
}

/** Destructive and persistent decisions must not proceed on an unknown read. */
export async function requireRunnerPresence(
  name: string,
  timeout = RUNNER_PROBE_TIMEOUT_MS,
): Promise<Exclude<RunnerPresence, { state: 'unknown' }>> {
  const presence = await probeRunner(name, timeout);
  if (presence.state === 'unknown') throw presence.error;
  return presence;
}

export class RunnerAbsentError extends Error {}

export class RunnerCollisionError extends Error {
  constructor(name: string) {
    super(
      `Runner name collision: ${name} does not have the expected ownership labels. Runner left untouched.`,
    );
  }
}

/** Read the immutable ID and owner together. A name can be taken again between any
 * two Docker calls, including while a caller is waiting behind a removal fence. */
export async function findTaskRunner(
  name: string,
  taskId: string,
): Promise<{ id: string; running: boolean } | null> {
  const repository = taskId.startsWith('repo-');
  const label = repository ? 'haive.repo.id' : 'haive.task.id';
  const value = await runnerListing(
    name,
    `{{.State}}|{{.ID}}|{{.Label "${label}"}}`,
    RUNNER_PROBE_TIMEOUT_MS,
  );
  if (!value) return null;
  const [state = '', id, owner, ...extra] = value.split('|');
  const presence = runnerState(name, state);
  if (presence.state !== 'present' || !id || extra.length || value.includes('\n'))
    throw new RunnerProbeError(name, new RunnerProbeDiagnosis('Invalid runner identity listing'));
  if (!owner || owner !== (repository ? taskId.slice(5) : taskId))
    throw new RunnerCollisionError(name);
  return { id, running: presence.running };
}

/**
 * Discovery across runner kinds only. A different task can own the app name
 * while this task owns the DDEV name. Never use this to authorize a replacement.
 */
export async function discoverTaskRunner(name: string, taskId: string) {
  try {
    return await findTaskRunner(name, taskId);
  } catch (err) {
    if (err instanceof RunnerCollisionError) return null;
    throw err;
  }
}

/** Access URL polls can omit links on a failed listing. A collision still refuses. */
export async function runnerIdForAccessUrls(name: string, taskId: string): Promise<string | null> {
  try {
    return (await findTaskRunner(name, taskId))?.id ?? null;
  } catch (err) {
    if (err instanceof RunnerProbeError) return null;
    throw err;
  }
}

export async function taskRunnerId(handle: {
  container: string;
  taskId: string;
  pinnedId?: string;
}): Promise<string> {
  if (handle.pinnedId) return handle.pinnedId;
  const runner = await findTaskRunner(handle.container, handle.taskId);
  if (!runner) throw new RunnerAbsentError(`Runner ${handle.container} is absent`);
  return runner.id;
}
