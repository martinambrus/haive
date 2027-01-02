import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';

const boundary = vi.hoisted(() => ({
  calls: [] as { args: string[]; env: NodeJS.ProcessEnv }[],
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  spawn: (_command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
      pid: undefined,
    });
    boundary.calls.push({ args, env: options.env ?? {} });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  },
}));
vi.mock('../src/sandbox/image-cache.js', () => ({
  resolveImageTag: () => ({ tag: 'local-fixture' }),
}));
vi.mock('../src/cli-adapters/codex-app-server-verdict.js', async (original) => ({
  ...(await original<object>()),
  loadCodexAppServerVerdicts: async () => ({}),
  recordCodexAppServerVerdict: vi.fn(),
}));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { ensureCodexAppServerVerdict } from '../src/cli-adapters/codex-app-server-probe.js';
import { CodexAdapter } from '../src/cli-adapters/codex.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

afterEach(() => vi.restoreAllMocks());

it('keeps app-server probe provider headers off Docker argv and in the child env', async () => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({ exists: true, imageId: null });
  const value = randomBytes(16).toString('hex');
  const provider = {
    id: 'provider',
    name: 'codex',
    authMode: 'api_key',
    envVars: { ANTHROPIC_CUSTOM_HEADERS: value },
  } as unknown as CliProviderRecord;
  const verdict = await ensureCodexAppServerVerdict(
    {} as never,
    'task',
    provider,
    new CodexAdapter(),
  );
  expect(verdict?.status).toBe('unsupported');
  const call = boundary.calls.find((c) => ['run', 'create'].includes(c.args[0]!));
  expect(call).toBeDefined();
  expect(call!.args.includes('ANTHROPIC_CUSTOM_HEADERS')).toBe(true);
  expect(call!.args[call!.args.indexOf('ANTHROPIC_CUSTOM_HEADERS') - 1]).toBe('-e');
  expect(call!.args.join('\0').includes(value)).toBe(false);
  expect(call!.env.ANTHROPIC_CUSTOM_HEADERS === value).toBe(true);
});
