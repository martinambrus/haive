import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import type { Database } from '@haive/database';
import type { AuthMode, CliProviderName } from '@haive/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveCliAuthMounts } from '../src/sandbox/cli-auth-volume.js';
import { CONFIG_KEYS, configService } from '@haive/shared';
import { resolveSandboxImageTag } from '../src/queues/cli-exec-queue.js';

const authLock = vi.hoisted(() => ({ held: false }));
vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  tryCliAuthLock: async () => {
    authLock.held = true;
    return Object.assign(
      async () => {
        authLock.held = false;
      },
      { assertHeld: async () => {} },
    );
  },
}));
vi.mock('../src/queues/cli-exec-queue.js', () => ({
  resolveSandboxImageTag: vi.fn(async () => 'tib-sandbox:test'),
}));
// Stored logins are checked for the address they were made for: `held` names the login volumes
// that exist, each holding an unlabelled login.
const held = vi.hoisted(() => new Set<string>());
const labels = vi.hoisted(() => new Map<string, string>());
// Login volumes whose existence check fails, as a Docker read error does.
const unreadable = vi.hoisted(() => new Set<string>());
vi.mock('../src/sandbox/docker-runner.js', async (original) => {
  const real = await original<typeof import('../src/sandbox/docker-runner.js')>();
  const read = { exitCode: 0, stdout: '{}', stderr: '', durationMs: 1, timedOut: false };
  return {
    ...real,
    defaultDockerRunner: {
      ...real.defaultDockerRunner,
      volumeExists: async (name: string) => {
        if (unreadable.has(name)) throw new Error('docker volume inspect failed');
        return held.has(name);
      },
      volumeLabel: async (name: string) => labels.get(name) ?? null,
      run: async () => read,
    },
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
  Labels: Record<string, string>;
  HostConfig: { Binds: string[]; Tmpfs?: Record<string, string> };
}
interface ExecCall {
  Cmd: string[];
  User?: string;
}

function harness(
  providerName: CliProviderName,
  firstExitCode = 0,
  opts: {
    authMode?: AuthMode;
    envVars?: Record<string, string>;
    mounted?: string;
    racingMount?: string;
    mountTarget?: string;
    mountType?: string;
    scope?: 'task' | 'repo';
    onCreate?: () => void;
  } = {},
) {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', '');
  const provider = {
    id: PROVIDER,
    userId: USER,
    name: providerName,
    enabled: true,
    authMode: opts.authMode ?? ('subscription' as AuthMode),
    isolateAuth: false,
    envVars: opts.envVars,
  };
  const execs: ExecCall[] = [];
  const created: CreateOptions[] = [];
  const remove = vi.fn(async (_opts: unknown) => undefined);
  let running = false;
  let raced = false;
  const start = vi.fn(async () => {
    running = true;
  });
  const container = {
    id: 'shell-id',
    start,
    stop: async () => undefined,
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
    // A shell already running with `opts.mounted` in it, until it is removed.
    inspect: async () => {
      const mounted = opts.mounted ?? (raced ? opts.racingMount : undefined);
      if (mounted && remove.mock.calls.length === 0) {
        const Mounts = [
          {
            Type: opts.mountType ?? 'volume',
            Name: mounted,
            Destination: opts.mountTarget ?? auth[0]!.target,
          },
        ];
        return {
          Id: container.id,
          State: { Running: true },
          Config: {
            Labels: {
              [opts.scope === 'task' ? 'haive.task.id' : 'haive.repository.id']: SCOPE,
              'haive.user.id': USER,
              'haive.provider.id': PROVIDER,
            },
          },
          Mounts,
        };
      }
      if (running)
        return {
          Id: container.id,
          State: { Running: true },
          Config: { Labels: created.at(-1)!.Labels },
          Mounts: [],
        };
      throw Object.assign(new Error('absent'), { statusCode: 404 });
    },
  };
  const docker = {
    getContainer: () => container,
    createContainer: async (options: CreateOptions) => {
      if (opts.racingMount) {
        raced = true;
        throw Object.assign(new Error('create conflict'), { statusCode: 409 });
      }
      created.push(options);
      opts.onCreate?.();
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
  return { open, auth, execs, created, remove, start };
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
        expect(execs[0]!.Cmd[2]).toContain(`cp -a '/haive/private-copy/${i}/.' '${m.target}/'`);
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

describe('terminals without the stored login', () => {
  afterEach(() => {
    held.clear();
    labels.clear();
    unreadable.clear();
  });

  it.each(
    SCOPES.flatMap((scope) =>
      (['codex', 'grok', 'amp'] as const).map((name) => [scope, name] as const),
    ),
  )('%s %s subscription terminal ignores a non-covering login label', async (scope, name) => {
    const envVars = {
      OPENAI_BASE_URL: 'https://gateway.test',
      AMP_URL: 'https://gateway.test',
    };
    const { open, auth, created } = harness(name, 0, { envVars });
    for (const mount of auth) {
      held.add(mount.source);
      labels.set(mount.source, JSON.stringify(['https://other.test']));
    }
    expect((await open(scope)).created).toBe(true);
    expect(created[0]!.HostConfig.Binds).toEqual([]);
    expect(Object.keys(created[0]!.HostConfig.Tmpfs ?? {})).toEqual(auth.map((m) => m.target));
  });

  it.each(
    SCOPES.flatMap((scope) =>
      (['codex', 'grok', 'amp'] as const).map((name) => [scope, name] as const),
    ),
  )('%s %s subscription terminal never reads its login volumes', async (scope, name) => {
    const envVars = {
      OPENAI_BASE_URL: 'https://gateway.test',
      AMP_URL: 'https://gateway.test',
    };
    const { open, auth } = harness(name, 0, { envVars });
    for (const mount of auth) unreadable.add(mount.source);
    expect((await open(scope)).created).toBe(true);
  });

  it.each(SCOPES)('%s antigravity terminal refuses a non-covering login label', async (scope) => {
    const { open, auth, created } = harness('antigravity', 0, {
      envVars: { OPENAI_BASE_URL: 'https://gateway.test' },
    });
    for (const mount of auth) {
      held.add(mount.source);
      labels.set(mount.source, JSON.stringify(['https://other.test']));
    }
    await expect(open(scope)).rejects.toThrow(/not made for the address/);
    expect(created).toHaveLength(0);
  });

  it.each(
    SCOPES.flatMap((scope) =>
      (['codex', 'grok', 'amp'] as const).flatMap((name) =>
        (['subscription', 'api_key'] as const).map((authMode) => [scope, name, authMode] as const),
      ),
    ),
  )('%s terminal of %s (%s) gets only empty auth homes', async (scope, name, authMode) => {
    const { open, auth, execs, created } = harness(name, 0, { authMode });
    await open(scope);

    expect(auth.length).toBeGreaterThan(0);
    const host = created[0]!.HostConfig;
    expect(host.Binds).toEqual([]);
    expect(host.Tmpfs).toEqual(
      Object.fromEntries(auth.map((m) => [m.target, 'exec,uid=1000,gid=1000,mode=0700'])),
    );
    expect(execs.some((e) => e.Cmd.join(' ').includes('/haive/private-copy'))).toBe(false);
    for (const mount of auth) {
      expect(execs).toContainEqual({
        Cmd: ['chown', '-R', 'node:node', mount.target],
        User: '0:0',
      });
    }
    if (name === 'codex') {
      expect(
        execs.some(
          (e) => e.Cmd[0] === 'node' && e.Cmd[1] === '-e' && e.Cmd[2]?.includes('config.toml'),
        ),
      ).toBe(true);
      expect(execs.some((e) => e.Cmd[0] === 'codex')).toBe(false);
    }
    if (name === 'grok') {
      expect(execs.some((e) => e.Cmd[0] === 'grok' && e.Cmd[1] === 'mcp')).toBe(true);
    }
  });

  const EMPTY_SHELLS = SCOPES.flatMap((scope) =>
    (['codex', 'grok', 'amp'] as const).map((name) => [scope, name] as const),
  );

  it.each(EMPTY_SHELLS)('reuses a private %s %s shell on reconnect', async (scope, name) => {
    const { open, created } = harness(name);
    await open(scope);
    expect((await open(scope)).created).toBe(false);
    expect(created).toHaveLength(1);
  });

  it.each(EMPTY_SHELLS)(
    'refuses a concurrent %s %s shell holding the stored login',
    async (scope, name) => {
      const racingMount = harness(name).auth[0]!.source;
      const { open, execs } = harness(name, 0, { racingMount, scope });
      await expect(open(scope)).rejects.toThrow('create conflict');
      expect(execs).toEqual([]);
    },
  );

  it.each(
    SCOPES.flatMap((scope) =>
      (
        [
          ['codex', 0],
          ['grok', 0],
          ['amp', 0],
          ['amp', 1],
        ] as const
      ).flatMap(([name, index]) =>
        (['reuse', 'sibling'] as const).map((path) => [scope, name, index, path] as const),
      ),
    ),
  )(
    '%s %s auth target %i rejects a differently named login volume on the %s path',
    async (scope, name, index, path) => {
      const auth = harness(name).auth;
      const mounted = `${auth[index]!.source}_previous_scope`;
      const { open, created, remove, execs } = harness(name, 0, {
        scope,
        mountTarget: auth[index]!.target,
        ...(path === 'reuse' ? { mounted } : { racingMount: mounted }),
      });
      if (path === 'sibling') {
        await expect(open(scope)).rejects.toThrow('create conflict');
        expect(execs).toEqual([]);
        expect(remove).not.toHaveBeenCalled();
      } else {
        expect((await open(scope)).created).toBe(true);
        expect(remove).toHaveBeenCalledExactlyOnceWith({ force: false });
        expect(created).toHaveLength(1);
        expect(created[0]!.HostConfig.Binds).toEqual([]);
      }
    },
  );

  it.each(
    (['codex', 'grok', 'amp'] as const).flatMap((name) =>
      (['reuse', 'sibling'] as const).flatMap((path) =>
        (['bind', 'other-target'] as const).map((kind) => [name, path, kind] as const),
      ),
    ),
  )('reuses %s on the %s path with a %s mount', async (name, path, kind) => {
    const auth = harness(name).auth;
    const mounted = `${auth[0]!.source}_unrelated`;
    const { open, created, remove } = harness(name, 0, {
      scope: 'repo',
      mountType: kind === 'bind' ? 'bind' : 'volume',
      mountTarget: kind === 'bind' ? auth[0]!.target : '/unrelated',
      ...(path === 'reuse' ? { mounted } : { racingMount: mounted }),
    });
    expect((await open('repo')).created).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it.each(EMPTY_SHELLS)(
    'replaces a running %s %s shell holding the stored login',
    async (scope, name) => {
      const mounted = harness(name).auth[0]!.source;
      const { open, created, remove } = harness(name, 0, { mounted, scope });
      const result = await open(scope);
      expect(result.created).toBe(true);
      expect(remove).toHaveBeenCalledExactlyOnceWith({ force: false });
      expect(created).toHaveLength(1);
      expect(created[0]!.HostConfig.Binds).toEqual([]);
    },
  );
});

describe('a shell for an api_key row connecting elsewhere', () => {
  const gateway = { authMode: 'api_key' as const, envVars: { OPENAI_BASE_URL: 'https://gw.test' } };
  afterEach(() => held.clear());

  it('mounts an empty directory where a login made for elsewhere is stored', async () => {
    const { open, auth, created } = harness('antigravity', 0, gateway);
    held.add(auth[0]!.source);
    await open('repo');
    const host = created[0]!.HostConfig;
    expect(host.Binds.filter((b) => b.startsWith(`${auth[0]!.source}:`))).toEqual([]);
    expect(Object.keys(host.Tmpfs ?? {})).toEqual([auth[0]!.target]);
  });

  it('replaces a running shell that still mounts it', async () => {
    const mounted = harness('antigravity', 0, gateway).auth[0]!.source;
    held.add(mounted);
    const { open, created, remove } = harness('antigravity', 0, { ...gateway, mounted });
    await open('repo');
    expect(remove).toHaveBeenCalledOnce();
    expect(created).toHaveLength(1);
  });
});

// A sibling row's login removes the volume and makes it again for its own address.
describe('a terminal whose login is replaced while it is made', () => {
  const vendor = ['default'];
  const labelled = (gateway: string) => JSON.stringify([...vendor, gateway]);
  const row = { envVars: { OPENAI_BASE_URL: 'https://gw.test' } };
  afterEach(() => {
    held.clear();
    labels.clear();
  });

  it.each([
    ['is started with the login it checked', 'https://gw.test', true],
    ['is removed unstarted with a login made since', 'https://other.test', false],
  ] as const)('%s', async (_what, after, starts) => {
    const volume = harness('antigravity', 0, row).auth[0]!.source;
    held.add(volume);
    labels.set(volume, labelled('https://gw.test'));
    const onCreate = () => void labels.set(volume, labelled(after));
    const { open, start, remove } = harness('antigravity', 0, { ...row, onCreate });
    if (starts) await open('repo');
    else await expect(open('repo')).rejects.toThrow(/replaced/);
    expect(start).toHaveBeenCalledTimes(starts ? 1 : 0);
    expect(remove).toHaveBeenCalledTimes(starts ? 0 : 1);
  });
});

it('does not hold the Codex scope lock through terminal creation', async () => {
  const { open } = harness('codex', 0, { onCreate: () => expect(authLock.held).toBe(false) });
  await open('repo');
  expect(authLock.held).toBe(false);
});

describe('Muse Code terminals', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    held.clear();
    labels.clear();
  });
  const gate = (enabled: boolean) =>
    vi
      .spyOn(configService, 'getFresh')
      .mockImplementation(async (key: string) =>
        key === CONFIG_KEYS.MUSE_CODE_ENABLED ? String(enabled) : '[]',
      );

  it.each(SCOPES)(
    'a %s shell with the gates off refuses before the image is resolved',
    async (scope) => {
      gate(false);
      vi.mocked(resolveSandboxImageTag).mockClear();
      const { open, created } = harness('muse-code');
      await expect(open(scope)).rejects.toThrow('Muse Code is not available for this account');
      expect(resolveSandboxImageTag).not.toHaveBeenCalled();
      expect(created).toHaveLength(0);
    },
  );

  it.each(SCOPES)('a %s shell with the gate on mounts no stored login', async (scope) => {
    gate(true);
    const { open, auth, created } = harness('muse-code');
    for (const mount of auth) held.add(mount.source);
    expect((await open(scope)).created).toBe(true);
    expect(created[0]!.HostConfig.Binds).toEqual([]);
  });
});
