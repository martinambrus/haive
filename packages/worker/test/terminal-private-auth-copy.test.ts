import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import type { Database } from '@haive/database';
import type { AuthMode, CliProviderName } from '@haive/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveCliAuthMounts } from '../src/sandbox/cli-auth-volume.js';

vi.mock('../src/queues/cli-exec-queue.js', () => ({
  resolveSandboxImageTag: vi.fn(async () => 'tib-sandbox:test'),
}));
// An amp row's stored login is checked for the address it was made for. None is stored here.
vi.mock('../src/sandbox/docker-runner.js', async (original) => {
  const real = await original<typeof import('../src/sandbox/docker-runner.js')>();
  return {
    ...real,
    defaultDockerRunner: { ...real.defaultDockerRunner, volumeExists: async () => false },
  };
});

import { ensureShellContainer } from '../src/terminal/terminal-container.js';

const USER = 'aaaaaaaa-1111-4111-8111-111111111111';
const PROVIDER = 'bbbbbbbb-2222-4222-8222-222222222222';
const SCOPE = 'cccccccc-3333-4333-8333-333333333333';

afterEach(() => {
  vi.unstubAllEnvs();
});

interface CreateOptions {
  HostConfig: { Binds: string[]; Tmpfs?: Record<string, string> };
}
interface ExecCall {
  Cmd: string[];
  User?: string;
}

function harness(providerName: CliProviderName, firstExitCode = 0) {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', '');
  const provider = {
    id: PROVIDER,
    userId: USER,
    name: providerName,
    enabled: true,
    authMode: 'subscription' as AuthMode,
    isolateAuth: false,
  };
  const execs: ExecCall[] = [];
  const created: CreateOptions[] = [];
  const remove = vi.fn(async (_opts: unknown) => undefined);
  let running = false;
  const container = {
    start: async () => {
      running = true;
    },
    remove,
    exec: async (call: ExecCall) => {
      const code = execs.push({ Cmd: call.Cmd, User: call.User }) === 1 ? firstExitCode : 0;
      return {
        start: async (opts: { stdin?: boolean }) => {
          const stream = new PassThrough();
          if (opts.stdin) stream.resume();
          else setImmediate(() => stream.end());
          return stream;
        },
        inspect: async () => ({ ExitCode: code }),
      };
    },
    inspect: async () => {
      if (running) return { State: { Running: true }, Config: { Labels: {} } };
      throw Object.assign(new Error('absent'), { statusCode: 404 });
    },
  };
  const docker = {
    getContainer: () => container,
    createContainer: async (opts: CreateOptions) => {
      created.push(opts);
      return container;
    },
    getNetwork: () => ({ connect: async () => undefined }),
  } as unknown as Docker;
  const db = {
    query: {
      cliProviders: { findFirst: async () => provider },
      cliProviderSecrets: { findMany: async () => [] },
    },
  } as unknown as Database;
  const auth = resolveCliAuthMounts(
    {
      userId: USER,
      providerId: PROVIDER,
      providerName,
      authMode: provider.authMode,
      isolateAuth: provider.isolateAuth,
    },
    { writable: true },
  );
  const open = (scope: 'task' | 'repo') =>
    ensureShellContainer({
      db,
      docker,
      userId: USER,
      scope,
      scopeId: SCOPE,
      providerId: PROVIDER,
      repoMount: null,
      mcpServers: [],
    });
  return { open, auth, execs, created, remove };
}

const SCOPES = ['task', 'repo'] as const;

describe('terminal of a private-copy CLI', () => {
  it.each(
    SCOPES.flatMap((scope) =>
      (['claude-code', 'ollama', 'antigravity', 'gemini'] as const).map(
        (name) => [scope, name] as const,
      ),
    ),
  )(
    '%s terminal of %s gets the login volumes read-only and a private copy',
    async (scope, name) => {
      const { open, auth, execs, created } = harness(name);
      await open(scope);

      expect(auth.length).toBeGreaterThan(0);
      const host = created[0]!.HostConfig;
      expect(host.Binds).toEqual(auth.map((m, i) => `${m.source}:/haive/private-copy/${i}:ro`));
      expect(host.Tmpfs).toEqual(
        Object.fromEntries(auth.map((m) => [m.target, 'exec,uid=1000,gid=1000,mode=0700'])),
      );
      expect(execs[0]!.User).toBe('0:0');
      expect(execs[0]!.Cmd.slice(0, 2)).toEqual(['sh', '-c']);
      auth.forEach((m, i) => {
        expect(execs[0]!.Cmd[2]).toContain(`cp -a /haive/private-copy/${i}/. ${m.target}/`);
        expect(execs.slice(1)).toContainEqual({
          Cmd: ['chown', '-R', 'node:node', m.target],
          User: '0:0',
        });
      });
    },
  );

  it.each(SCOPES)('a reconnect reuses the %s container without copying again', async (scope) => {
    const { open, execs, created } = harness('claude-code');
    const first = await open(scope);
    const before = execs.length;
    const second = await open(scope);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(created).toHaveLength(1);
    expect(execs.slice(before).some((e) => e.Cmd.join(' ').includes('/haive/private-copy'))).toBe(
      false,
    );
  });

  it.each(SCOPES)(
    'removes the %s container and runs nothing else when the copy fails',
    async (scope) => {
      const { open, execs, remove } = harness('claude-code', 97);
      await expect(open(scope)).rejects.toThrow('CLI login could not be copied');
      expect(remove).toHaveBeenCalledExactlyOnceWith({ force: true });
      expect(execs).toHaveLength(1);
    },
  );
});

describe('terminals that keep the writable login volumes', () => {
  it.each(
    SCOPES.flatMap((scope) =>
      (['codex', 'grok', 'amp'] as const).map((name) => [scope, name] as const),
    ),
  )('%s terminal of %s', async (scope, name) => {
    const { open, auth, execs, created } = harness(name);
    await open(scope);

    expect(auth.length).toBeGreaterThan(0);
    const host = created[0]!.HostConfig;
    expect(host.Binds).toEqual(auth.map((m) => `${m.source}:${m.target}`));
    expect(host).not.toHaveProperty('Tmpfs');
    expect(execs.some((e) => e.Cmd.join(' ').includes('/haive/private-copy'))).toBe(false);
  });
});
