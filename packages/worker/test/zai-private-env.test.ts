import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ZaiAdapter } from '../src/cli-adapters/zai.js';
import { providerPrivateEnvNames } from '../src/cli-adapters/private-env.js';
import { buildDockerEnv } from '../src/sandbox/docker-env.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const provider = {
  wrapperPath: null,
  executablePath: null,
  cliArgs: [],
  envVars: {},
  effortLevel: null,
  model: null,
  disableThinking: false,
} as unknown as CliProviderRecord;

describe('Z.AI private environment copies', () => {
  it.each([
    ['Z_AI_MODEL', 'CLAUDE_MODEL'],
    ['Z_AI_API_URL', 'ANTHROPIC_BASE_URL'],
  ])('keeps private %s and its %s copy off Docker argv', (source, target) => {
    const value = randomBytes(24).toString('hex');
    const secrets = { [source]: value };
    const spec = new ZaiAdapter().buildCliInvocation(provider, 'do x', { extraEnv: secrets });
    const names = providerPrivateEnvNames(spec.env, secrets, spec.privateEnvNames);
    const docker = buildDockerEnv(spec.env, names);
    expect(docker.args.includes(target)).toBe(true);
    expect(docker.args.join('\0').includes(value)).toBe(false);
    expect(docker.privateEnv[source] === value).toBe(true);
    expect(docker.privateEnv[target] === value).toBe(true);
  });

  it('propagates explicit private names through a trimmed endpoint copy', () => {
    const value = randomBytes(24).toString('hex');
    const spec = new ZaiAdapter().buildCliInvocation(provider, 'do x', {
      extraEnv: { Z_AI_API_URL: `  ${value}  ` },
    });
    const docker = buildDockerEnv(
      spec.env,
      providerPrivateEnvNames(spec.env, {}, ['Z_AI_API_URL']),
    );
    expect(docker.args.join('\0').includes(value)).toBe(false);
    expect(docker.privateEnv.ANTHROPIC_BASE_URL === value).toBe(true);
  });

  it('leaves public copies public', () => {
    const spec = new ZaiAdapter().buildCliInvocation(provider, 'do x', {
      extraEnv: { Z_AI_MODEL: randomBytes(24).toString('hex') },
    });
    expect(providerPrivateEnvNames(spec.env, {})).not.toContain('CLAUDE_MODEL');
  });
});
