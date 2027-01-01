import { spawnAndCollect } from '../sandbox/docker-runner.js';
import { ResourceRefusal, assertDockerSelection } from './resource-guards.js';
import type { DockerPort } from './resource-owner.js';
import { NOT_RUN_EXIT_CODES } from './verify-run.js';

export interface DockerPortOptions {
  /** Read for the docker selection check and for PATH and LANG, the only two handed to docker; default process.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The output of `docker context show` when the caller has it; anything but `default` refuses. */
  contextShow?: string;
  /** The one spawn seam; default `spawnAndCollect`. */
  collect?: typeof spawnAndCollect;
  maxOutputBytes?: number;
  defaultTimeoutMs?: number;
  probeTimeoutMs?: number;
}

const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const PROBE_MAX_OUTPUT_BYTES = 65536;

function containerName(args: string[]): string | undefined {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const value = arg === '--name' ? args[i + 1] : arg.startsWith('--name=') ? arg.slice(7) : null;
    if (value === null) continue;
    return value !== undefined && CONTAINER_NAME.test(value) ? value : undefined;
  }
  return undefined;
}

/** `.State` of a container that started and stopped with this exit code. */
function ranAndExited(stdout: string, exitCode: number): boolean {
  const state = JSON.parse(stdout) as {
    Running?: unknown;
    ExitCode?: unknown;
    StartedAt?: unknown;
  } | null;
  return (
    state?.Running === false &&
    state.ExitCode === exitCode &&
    typeof state.StartedAt === 'string' &&
    Date.parse(state.StartedAt) > 0
  );
}

/** The production DockerPort. Throws `docker_context_named` for a named docker selection or, before any
 *  spawn, for a call that does not begin with a command. `outputLimited` is the runner's overflow event,
 *  never its message. `started: true` needs the State of the run's `--name` container after an exit of
 *  125 to 127, so it must still exist: a `--rm` run reports nothing. Absent `started` means unknown. */
export function createDockerPort(options: DockerPortOptions = {}): DockerPort {
  const env = options.env ?? process.env;
  assertDockerSelection({ ...env }, options.contextShow);
  const commandEnv = { PATH: env.PATH ?? '/usr/bin:/bin', LANG: env.LANG ?? 'C' };
  const collect = options.collect ?? spawnAndCollect;
  const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5_000;

  const proved = async (name: string, exitCode: number): Promise<boolean> => {
    try {
      const probe = await collect(
        'docker',
        ['inspect', '--type', 'container', '--format', '{{json .State}}', name],
        { timeoutMs: probeTimeoutMs, maxOutputBytes: PROBE_MAX_OUTPUT_BYTES, commandEnv },
      );
      return ranAndExited(probe.stdout, exitCode);
    } catch {
      return false;
    }
  };

  return async (args, opts) => {
    const verb = args[0];
    if (verb === undefined || verb === '' || verb.startsWith('-')) {
      throw new ResourceRefusal('docker_context_named', 'a docker call must begin with a command');
    }
    let outputLimited = false;
    const result = await collect('docker', args, {
      timeoutMs: opts?.timeoutMs ?? defaultTimeoutMs,
      maxOutputBytes: Math.min(opts?.maxOutputBytes ?? maxOutputBytes, maxOutputBytes),
      commandEnv,
      env: opts?.env === undefined ? undefined : { ...opts.env },
      onLifecycle: (event) => {
        if (event.type === 'overflow') outputLimited = true;
      },
    });
    const out: Awaited<ReturnType<DockerPort>> = {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      outputLimited,
    };
    if (verb === 'run' && result.exitCode !== null && NOT_RUN_EXIT_CODES.has(result.exitCode)) {
      const name = containerName(args);
      if (name !== undefined && (await proved(name, result.exitCode))) out.started = true;
    }
    return out;
  };
}
