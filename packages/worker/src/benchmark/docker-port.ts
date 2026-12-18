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
  now?: () => number;
}

const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const SKEW_ALLOWANCE_S = 30;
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

function hasStartEvent(stdout: string): boolean {
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const event = JSON.parse(line) as { Type?: unknown; Action?: unknown; status?: unknown };
      if (event === null || typeof event !== 'object') continue;
      if (
        event.Action === undefined
          ? event.status === 'start'
          : event.Type === 'container' && event.Action === 'start'
      )
        return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** The production DockerPort. The factory throws `docker_context_named` for a named docker selection; a
 *  call whose first argument is missing or an option is refused before any spawn. The result carries
 *  `outputLimited` (the runner's structured overflow event, never its message) and `started: true` only
 *  when the daemon's own `start` event for the run's `--name` is found after an exit of 125 to 127:
 *  `--rm` removes the container, so an inspect cannot answer. Absent `started` means unknown. */
export function createDockerPort(options: DockerPortOptions = {}): DockerPort {
  const env = options.env ?? process.env;
  assertDockerSelection({ ...env }, options.contextShow);
  const commandEnv = { PATH: env.PATH ?? '/usr/bin:/bin', LANG: env.LANG ?? 'C' };
  const collect = options.collect ?? spawnAndCollect;
  const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
  const now = options.now ?? Date.now;

  const proved = async (name: string, runStartMs: number): Promise<boolean> => {
    try {
      const probe = await collect(
        'docker',
        [
          'events',
          '--since',
          String(Math.floor(runStartMs / 1000) - SKEW_ALLOWANCE_S),
          '--until',
          String(Math.ceil(now() / 1000)),
          '--filter',
          'type=container',
          '--filter',
          `container=${name}`,
          '--filter',
          'event=start',
          '--format',
          '{{json .}}',
        ],
        { timeoutMs: probeTimeoutMs, maxOutputBytes: PROBE_MAX_OUTPUT_BYTES, commandEnv },
      );
      return hasStartEvent(probe.stdout);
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
    const runStartMs = now();
    const result = await collect('docker', args, {
      timeoutMs: opts?.timeoutMs ?? defaultTimeoutMs,
      maxOutputBytes,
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
      if (name !== undefined && (await proved(name, runStartMs))) out.started = true;
    }
    return out;
  };
}
