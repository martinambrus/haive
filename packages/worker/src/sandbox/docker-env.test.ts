import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { buildDockerEnv, DockerPrivateEnvRefusedError } from './docker-env.js';

it('describes private-env refusal for either Docker run/create or exec without a value', () => {
  const value = randomBytes(16).toString('hex');
  let error: unknown;
  try {
    buildDockerEnv({ DOCKER_HOST: value }, ['DOCKER_HOST']);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(DockerPrivateEnvRefusedError);
  expect(error).toMatchObject({
    code: 'DOCKER_PRIVATE_ENV_REFUSED',
    names: ['DOCKER_HOST'],
    message:
      'Refused to pass DOCKER_HOST privately to docker: the docker client reads it itself; remove it from the supplied environment (for a CLI provider, its secrets or environment variables)',
  });
  expect((error as Error).message.includes(value)).toBe(false);
});
