import { spawnAndCollect } from '../sandbox/docker-runner.js';
import { createDockerPort, type DockerPortOptions } from './docker-port.js';
import { assertDockerSelection } from './resource-guards.js';
import type { DockerPort } from './resource-owner.js';

export const DOCKER_CONTEXT_TIMEOUT_MS = 5_000;
const CONTEXT_MAX_OUTPUT_BYTES = 4096;

/**
 * The production DockerPort. A named DOCKER_CONTEXT, DOCKER_HOST or DOCKER_CONFIG refuses before any
 * spawn; otherwise `docker context show` is asked once, and a failed, timed out or rejected answer
 * counts as no answer, which `assertDockerSelection` refuses.
 */
export async function productionDockerPort(
  options: Pick<DockerPortOptions, 'env' | 'collect'> & { timeoutMs?: number } = {},
): Promise<DockerPort> {
  const env = options.env ?? process.env;
  assertDockerSelection({ ...env });
  const collect = options.collect ?? spawnAndCollect;
  let contextShow = '';
  try {
    const shown = await collect('docker', ['context', 'show'], {
      timeoutMs: options.timeoutMs ?? DOCKER_CONTEXT_TIMEOUT_MS,
      maxOutputBytes: CONTEXT_MAX_OUTPUT_BYTES,
      commandEnv: { PATH: env.PATH ?? '/usr/bin:/bin', LANG: env.LANG ?? 'C' },
    });
    if (shown.exitCode === 0 && !shown.timedOut) contextShow = shown.stdout;
  } catch {
    /* no answer: createDockerPort refuses */
  }
  return createDockerPort({ env, contextShow, collect });
}
