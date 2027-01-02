import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';

// The run path a provider secret takes: executeCliSpec (what handleCliExecJob calls with the
// secrets resolveProviderSecrets returned) down through the real kernel, sandbox runner and docker
// runner, stopping only at the child-process spawn.
const boundary = vi.hoisted(() => ({
  calls: [] as { args: string[]; env: Record<string, string | undefined> }[],
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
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
vi.mock('../src/db.js', () => ({
  getDb: () => {
    throw new Error('unexpected database access');
  },
}));
vi.mock('../src/redis.js', () => ({
  getRedis: () => ({ publish: async () => 1 }),
  getPatientRedis: () => ({ duplicate: () => new EventEmitter() }),
}));

import { createSandboxSpawner, executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';

const hex = () => randomBytes(12).toString('hex');

const runCall = () => boundary.calls.find((c) => c.args[0] === 'run' || c.args[0] === 'create');

beforeEach(() => {
  boundary.calls.length = 0;
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());

describe('a provider secret on its way to docker', () => {
  it('is named on the argv, never valued, and carried by the client environment', async () => {
    const providerKey = hex();
    const typedKey = hex();
    const plain = hex();
    const spec = {
      command: 'claude',
      args: ['-p'],
      env: { TYPED_SERVICE_TOKEN: typedKey, PLAIN_SETTING: plain },
      outputFormat: 'text',
    } as unknown as CliCommandSpec;
    await executeCliSpec(spec, defaultDeps, 5_000, { FOO: providerKey });
    const call = runCall();
    expect(call, JSON.stringify(boundary.calls.map((c) => c.args.slice(0, 3)))).toBeDefined();
    const argv = call!.args.join('\0');
    expect(argv).not.toContain(providerKey);
    expect(argv).not.toContain(typedKey);
    expect(call!.args).toContain('FOO');
    expect(call!.args).toContain('TYPED_SERVICE_TOKEN');
    expect(call!.env.FOO).toBe(providerKey);
    expect(call!.env.TYPED_SERVICE_TOKEN).toBe(typedKey);
    expect(call!.args).toContain(`PLAIN_SETTING=${plain}`);
  });

  it('is refused, with no spawn, when its secret-like name is one the docker client reads', async () => {
    const spec = { command: 'claude', args: ['-p'], env: {}, outputFormat: 'text' } as never;
    const outcome = await executeCliSpec(spec, defaultDeps, 5_000, {
      DOCKER_AUTH_TOKEN: 'tcp://fixture:1',
    }).catch((e: unknown) => e);
    expect(boundary.calls.filter((c) => c.args[0] === 'run' || c.args[0] === 'create')).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain('fixture:1');
  });
});

it('carries explicit provider names through the sandbox spawner', async () => {
  const value = hex();
  const spawn = createSandboxSpawner(null);
  await spawn(
    { command: 'claude', args: ['-p'], env: { FOO: value }, privateEnvNames: ['FOO'] },
    { timeoutMs: 5_000 },
  );
  const call = runCall()!;
  expect(call.args).toContain('FOO');
  expect(call.args.join('\0')).not.toContain(value);
  expect(call.env.FOO).toBe(value);
});

it.each(['HTTPS_PROXY', 'GODEBUG', 'SSL_CERT_FILE', 'SSL_CERT_DIR'])(
  'refuses stored client name %s with its refusal code',
  async (name) => {
    const value = hex();
    const spec = { command: 'claude', args: ['-p'], env: {} };
    await expect(executeCliSpec(spec, defaultDeps, 5_000, { [name]: value })).rejects.toMatchObject(
      { code: 'DOCKER_PRIVATE_ENV_REFUSED' },
    );
    expect(runCall()).toBeUndefined();
  },
);

it('keeps plain ANTHROPIC_CUSTOM_HEADERS private on a run', async () => {
  const value = hex();
  await executeCliSpec(
    {
      command: 'claude',
      args: ['-p'],
      env: { ANTHROPIC_CUSTOM_HEADERS: value },
      outputFormat: 'text',
    } as unknown as CliCommandSpec,
    defaultDeps,
    5_000,
    {},
  );
  const call = runCall()!;
  expect(call.args).toContain('ANTHROPIC_CUSTOM_HEADERS');
  expect(call.args[call.args.indexOf('ANTHROPIC_CUSTOM_HEADERS') - 1]).toBe('-e');
  expect(call.args.join('\0').includes(value)).toBe(false);
  expect(call.env.ANTHROPIC_CUSTOM_HEADERS === value).toBe(true);
});
