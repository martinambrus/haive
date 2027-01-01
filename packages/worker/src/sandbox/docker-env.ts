import { SECRET_LIKE_ENV_NAME, isDockerClientEnvName } from '@haive/shared';

export class DockerPrivateEnvRefusedError extends Error {
  readonly code = 'DOCKER_PRIVATE_ENV_REFUSED';
  constructor(readonly names: readonly string[]) {
    super(
      `Refused to pass ${names.join(', ')} privately to docker: the docker client reads it itself; remove it from the supplied environment (for a CLI provider, its secrets or environment variables)`,
    );
    this.name = 'DockerPrivateEnvRefusedError';
  }
}

/** The names whose values travel in the docker client's environment rather than its argv: every
 *  secret-like name, so a provider key cannot be leaked by a caller that forgot to mark it, plus
 *  the caller's own list. Refuses, before any spawn, a name the docker client reads itself. */
export function resolvePrivateEnvNames(
  env: Record<string, string> | undefined,
  explicit: readonly string[] | undefined,
): Set<string> {
  const names = new Set(explicit ?? []);
  for (const key of Object.keys(env ?? {})) if (SECRET_LIKE_ENV_NAME.test(key)) names.add(key);
  const refused = [...names].filter(isDockerClientEnvName);
  if (refused.length > 0) throw new DockerPrivateEnvRefusedError(refused);
  return names;
}

/** Build Docker's environment flags once for run/create/exec. Private values are supplied
 *  separately to the child environment, merged over its parent's by the spawn boundary. */
export function buildDockerEnv(
  env: Record<string, string> | undefined,
  explicit?: readonly string[],
): { args: string[]; privateEnv: Record<string, string>; privateNames: Set<string> } {
  const privateNames = resolvePrivateEnvNames(env, explicit);
  const privateEnv: Record<string, string> = Object.create(null);
  const args: string[] = [];
  for (const [key, value] of Object.entries(env ?? {})) {
    if (privateNames.has(key)) {
      args.push('-e', key);
      privateEnv[key] = value;
    } else args.push('-e', `${key}=${value}`);
  }
  return { args, privateEnv, privateNames };
}
