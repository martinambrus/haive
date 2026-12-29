import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  calls: [] as { args: string[]; env: Record<string, string | undefined> }[],
}));
vi.mock('node:child_process', () => ({
  spawn: (_command: string, args: string[], options: { env?: Record<string, string> }) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
      pid: undefined,
    });
    boundary.calls.push({ args, env: options?.env ?? {} });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  },
}));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';

const hex = () => randomBytes(12).toString('hex');
const secretValue = hex();
const plainValue = hex();
const run = (extra: Record<string, unknown> = {}) =>
  defaultDockerRunner.run({
    image: 'local-fixture',
    cmd: ['cli'],
    env: { MY_PROVIDER_API_KEY: secretValue, PLAIN_SETTING: plainValue },
    ...extra,
  });
const dockerCalls = (verb: string) => boundary.calls.filter((c) => c.args[0] === verb);

beforeEach(() => {
  boundary.calls.length = 0;
});

describe('secret-like env names reach docker as private names', () => {
  it('keeps the value off the argv of a plain run and in the client environment', async () => {
    await run();
    const [call] = dockerCalls('run');
    expect(call!.args).toContain('MY_PROVIDER_API_KEY');
    expect(call!.args.join('\0')).not.toContain(secretValue);
    expect(call!.args[call!.args.indexOf('MY_PROVIDER_API_KEY') - 1]).toBe('-e');
    expect(call!.env.MY_PROVIDER_API_KEY).toBe(secretValue);
  });

  it('leaves a non-secret value on the argv unchanged', async () => {
    await run();
    const [call] = dockerCalls('run');
    expect(call!.args).toContain(`PLAIN_SETTING=${plainValue}`);
    expect(call!.env.PLAIN_SETTING).toBeUndefined();
  });

  it('applies the same rule to the create path', async () => {
    await run({ connectNetworks: ['internal-net'] });
    const [call] = dockerCalls('create');
    expect(call!.args).toContain('MY_PROVIDER_API_KEY');
    expect(call!.args.join('\0')).not.toContain(secretValue);
    expect(call!.env.MY_PROVIDER_API_KEY).toBe(secretValue);
    expect(call!.args).toContain(`PLAIN_SETTING=${plainValue}`);
  });

  it('applies the same rule to an owned, supervised run', async () => {
    await run({
      supervision: { installId: 'inst_fixture', cleanupTimeoutMs: 20, killGraceMs: 5 },
    }).catch(() => undefined);
    const [call] = dockerCalls('create');
    expect(call).toBeDefined();
    expect(call!.args.join('\0')).not.toContain(secretValue);
    expect(call!.args).toContain('MY_PROVIDER_API_KEY');
    expect(call!.env.MY_PROVIDER_API_KEY).toBe(secretValue);
  });

  it('still honours an explicitly private name that is not secret-like', async () => {
    const value = hex();
    await run({ env: { ENDPOINT_URL: value }, privateEnvNames: ['ENDPOINT_URL'] });
    const [call] = dockerCalls('run');
    expect(call!.args.join('\0')).not.toContain(value);
    expect(call!.env.ENDPOINT_URL).toBe(value);
  });
});

describe('a private name the docker client itself reads is refused', () => {
  it.each(['DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'PATH', 'HOME', 'XDG_RUNTIME_DIR'])(
    '%s as an explicit private name: no spawn, coded error',
    async (name) => {
      await expect(run({ env: { [name]: hex() }, privateEnvNames: [name] })).rejects.toMatchObject({
        code: 'DOCKER_PRIVATE_ENV_REFUSED',
      });
      expect(boundary.calls).toEqual([]);
    },
  );

  it('refuses a secret-like name that is also a docker client name', async () => {
    await expect(run({ env: { DOCKER_AUTH_TOKEN: hex() } })).rejects.toMatchObject({
      code: 'DOCKER_PRIVATE_ENV_REFUSED',
    });
    expect(boundary.calls).toEqual([]);
  });

  it('does not name the value in the refusal', async () => {
    const value = hex();
    const error = await run({
      env: { DOCKER_HOST: value },
      privateEnvNames: ['DOCKER_HOST'],
    }).catch((e: unknown) => e as Error);
    expect((error as Error).message).not.toContain(value);
  });

  it('leaves a non-private docker-client-named value on the argv as before', async () => {
    await run({ env: { DOCKER_HOST: 'tcp://fixture:1' } });
    expect(dockerCalls('run')[0]!.args).toContain('DOCKER_HOST=tcp://fixture:1');
  });
});

describe('create guards release unstarted resources', () => {
  it('removes a container when the guard throws after creation', async () => {
    const fault = new Error('synthetic claim read failure');
    await expect(
      run({
        guardCreate: async (create: () => Promise<unknown>) => {
          await create();
          throw fault;
        },
      }),
    ).rejects.toBe(fault);
    expect(dockerCalls('create')).toHaveLength(1);
    expect(dockerCalls('rm')).toHaveLength(1);
    expect(dockerCalls('start')).toHaveLength(0);
  });
  it('removes a container when the guard returns null after creation', async () => {
    await run({
      guardCreate: async (create: () => Promise<unknown>) => {
        await create();
        return null;
      },
    });
    expect(dockerCalls('rm')).toHaveLength(1);
    expect(dockerCalls('start')).toHaveLength(0);
  });
});
