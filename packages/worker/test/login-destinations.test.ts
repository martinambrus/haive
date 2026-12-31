import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { resolveCliAuthUserVolumeName } from '@haive/shared';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
import type { BaseCliAdapter } from '../src/cli-adapters/base-adapter.js';

/** Docker volumes as the daemon keeps them: a label is set when a volume is created, never after. */
const docker = vi.hoisted(() => {
  const volumes = new Map<string, Record<string, string>>();
  const inUse = new Set<string>();
  const removed: string[] = [];
  const created: Array<[string, Record<string, string>]> = [];
  /** Volumes holding a login file. */
  const holders = new Set<string>();
  /** The mounts each container was run with. */
  const runs: Array<{ source: string; kind?: string }> = [];
  /** Each command run, and what a `codex exec` one answers. */
  const commands: Array<{ cmd: string[]; env?: Record<string, string>; guarded: boolean }> = [];
  const answer = { exitCode: 0, stdout: '', stderr: '' };
  /** Runs as a container is about to be made. */
  const barrier: { beforeCreate?: () => void } = {};
  const done = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
  const runner = {
    async run(opts?: {
      cmd: string[];
      env?: Record<string, string>;
      mounts?: Array<{ source: string; kind?: string }>;
      guardCreate?: (create: () => Promise<typeof done>) => Promise<typeof done | null>;
    }) {
      barrier.beforeCreate?.();
      if (opts?.guardCreate) {
        const made = await opts.guardCreate(async () => done);
        if (!made || made.exitCode !== 0) return made ?? { ...done, exitCode: 1 };
      }
      runs.push(...(opts?.mounts ?? []));
      if (opts) commands.push({ cmd: opts.cmd, env: opts.env, guarded: !!opts.guardCreate });
      if (opts?.cmd.includes('--version')) return { ...done, stdout: 'codex-cli 0.180.0' };
      if (opts?.cmd.includes('exec')) return { ...answer, durationMs: 1, timedOut: false };
      const reads = opts?.cmd[2]?.includes('"/vol/') && holders.has(opts.mounts![0]!.source);
      const stdout = reads ? '{}' : '';
      return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false };
    },
    async inspect() {
      return { exists: true, imageId: 'sha256:synthetic', labels: {} };
    },
    async volumeExists(name: string) {
      return volumes.has(name);
    },
    async volumeLabel(name: string, key: string) {
      return volumes.get(name)?.[key] ?? null;
    },
    async volumeCreate(name: string, labels: Record<string, string> = {}) {
      created.push([name, labels]);
      if (!volumes.has(name)) volumes.set(name, labels);
      return { ok: true, stderr: '' };
    },
    async volumeRemove(name: string) {
      if (inUse.has(name)) return { ok: false, stderr: 'volume is in use' };
      removed.push(name);
      volumes.delete(name);
      return { ok: true, stderr: '' };
    },
    async removeStoppedContainersUsingVolume() {
      return { ok: true, removed: [], stderr: '' };
    },
  };
  return { volumes, inUse, removed, created, holders, runs, commands, answer, barrier, runner };
});
const scopeLock = vi.hoisted(() => ({ held: false, unavailable: false }));
const login = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('../src/sandbox/docker-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: docker.runner,
}));
vi.mock('../src/sandbox/sandbox-core-image.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/sandbox-core-image.js')>()),
  ensureSandboxCoreImage: async () => undefined,
}));
vi.mock('../src/sandbox/login-container.js', () => ({ createSandboxLoginContainer: login.create }));
vi.mock('../src/sandbox/image-cache.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/image-cache.js')>()),
  resolveImageTag: () => ({ tag: 'probe-test' }),
}));

// A task copy is made under the login volume's lock, which needs a real connection.
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: async () => {
    if (scopeLock.unavailable) return null;
    scopeLock.held = true;
    return Object.assign(
      async () => {
        scopeLock.held = false;
      },
      { assertHeld: async () => {} },
    );
  },
}));

const { handleLoginCreateJob } = await import('../src/queues/cli-exec/handlers.js');
const { resolveAuthMounts } = await import('../src/queues/cli-exec/resolvers.js');
const { probeCliPath } = await import('../src/queues/cli-exec/images.js');
const { cliAdapterRegistry } = await import('../src/cli-adapters/registry.js');
const { ensureShellContainer } = await import('../src/terminal/terminal-container.js');

/** The label the volume of a login carries: where it was made for. */
const LABEL = 'haive.login-destinations';
const GATEWAY = { OPENAI_BASE_URL: 'https://gateway.test/v1' };
const vendorLogin = ['https://api.openai.com', 'read https://api.openai.com'];
const gatewayLogin = [...vendorLogin, 'https://gateway.test', 'read https://gateway.test'];

const row = (envVars: Record<string, string> = {}): CliProviderRecord =>
  ({
    id: 'provider',
    userId: 'user',
    name: 'codex',
    authMode: 'subscription',
    isolateAuth: false,
    authStatus: 'ok',
    enabled: true,
    envVars,
  }) as CliProviderRecord;

const userVolume = resolveCliAuthUserVolumeName(
  {
    userId: 'user',
    providerId: 'provider',
    providerName: 'codex',
    authMode: 'subscription',
    isolateAuth: false,
  },
  0,
);
const stored = (destinations?: string[]) =>
  docker.volumes.set(
    userVolume,
    destinations ? { [LABEL]: JSON.stringify(destinations) } : ({} as Record<string, string>),
  );

function database(provider: CliProviderRecord): Database {
  return {
    query: {
      codexTerminalAuth: { findFirst: async () => undefined },
      cliProviders: { findFirst: async () => ({ ...provider }) },
      cliProviderSecrets: { findMany: async () => [] },
    },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  } as unknown as Database;
}

beforeEach(() => {
  scopeLock.unavailable = false;
  docker.volumes.clear();
  docker.inUse.clear();
  docker.removed.length = 0;
  docker.created.length = 0;
  docker.holders.clear();
  docker.runs.length = 0;
  docker.commands.length = 0;
  docker.barrier.beforeCreate = undefined;
  Object.assign(docker.answer, { exitCode: 0, stdout: '', stderr: '' });
  login.create.mockReset().mockResolvedValue({ containerRowId: 'r', dockerContainerId: 'c' });
});

const attempt = (provider: CliProviderRecord) =>
  handleLoginCreateJob(database(provider), { providerId: 'provider', userId: 'user' });

describe('logging in through a row', () => {
  it('starts the login volume afresh when the row connects somewhere else', async () => {
    stored();
    expect((await attempt(row(GATEWAY))).ok).toBe(true);
    expect(docker.removed).toEqual([userVolume]);
    const [name, labels] = docker.created[0]!;
    expect(name).toBe(userVolume);
    expect((JSON.parse(labels[LABEL]!) as string[]).sort()).toEqual([...gatewayLogin].sort());
    expect(login.create).toHaveBeenCalledOnce();
  });

  it('keeps the volume of a login made where the row connects', async () => {
    stored();
    expect((await attempt(row())).ok).toBe(true);
    expect(docker.removed).toEqual([]);
    expect(docker.volumes.get(userVolume)).toEqual({});
  });

  it('is refused while the volume of a login made elsewhere is in use', async () => {
    stored();
    docker.inUse.add(userVolume);
    const result = await attempt(row(GATEWAY));
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toBe(
      'codex: the login stored for another address is still in use; close the terminals and login windows using it, let running tasks and provider tests finish, then log in again.',
    );
    expect(login.create).not.toHaveBeenCalled();
  });

  it('is refused when something made the volume again before it could be labelled', async () => {
    stored(vendorLogin);
    // A helper mounting a volume that is gone creates it, with no label.
    const remove = docker.runner.volumeRemove;
    const spy = vi.spyOn(docker.runner, 'volumeRemove').mockImplementation(async (name) => {
      const result = await remove.call(docker.runner, name);
      docker.volumes.set(name, {});
      return result;
    });
    const result = await attempt(row(GATEWAY));
    spy.mockRestore();
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(/Log in again/);
    expect(login.create).not.toHaveBeenCalled();
  });
});

describe('using the stored login', () => {
  const run = (provider: CliProviderRecord) =>
    resolveAuthMounts(database(provider), provider, 'task', null);

  it('keeps a login made through AMP_URL from a row that connects to ampcode.com', async () => {
    const amp = (envVars: Record<string, string> = {}) =>
      ({ ...row(envVars), name: 'amp' }) as CliProviderRecord;
    const gateway = { AMP_URL: 'https://amp.gateway.test' };
    expect((await attempt(amp(gateway))).ok).toBe(true);
    await expect(run(amp())).rejects.toThrow(/not made for the address/);
    await expect(run(amp(gateway))).resolves.toBeDefined();
  });

  it('refuses a run of a row the login was not made for, and says to log in again', async () => {
    stored();
    await expect(run(row(GATEWAY))).rejects.toThrow(/not made for.*Log in to codex/);
    expect(docker.created).toEqual([]);
  });

  it.each([
    ['the vendor, which made it', {}, undefined],
    ['the vendor after a login through a gateway', {}, gatewayLogin],
    ['the gateway it was made through', GATEWAY, gatewayLogin],
  ] as const)('lets a row connecting to %s run', async (_what, env, label) => {
    stored(label ? [...label] : undefined);
    const mounts = await run(row({ ...env }));
    expect(mounts).toHaveLength(2);
    expect(mounts[0]?.privateCopy).toBe(true);
    expect(mounts[1]?.subpath).toBe('.haive-cred');
  });

  it('fails the provider test of a row the login was not made for, asking for a login', async () => {
    stored();
    const result = await probeCliPath(
      database(row(GATEWAY)),
      { defaultExecutable: 'codex' } as BaseCliAdapter,
      row(GATEWAY),
    );
    expect(result).toMatchObject({ ok: false, authStatus: 'auth_expired' });
    expect(result.error).toMatch(/Log in to codex/);
  });

  // `codex login status` reads no env key, so such a row is asked through the run's own argv.
  it('tests a gateway key row by asking the gateway, as a run would', async () => {
    const keyRow = { ...row(GATEWAY), authMode: 'api_key' } as CliProviderRecord;
    const secrets = { OPENAI_API_KEY: randomBytes(24).toString('hex') };
    const test = () =>
      probeCliPath(database(keyRow), cliAdapterRegistry.get('codex'), keyRow, secrets);
    // The model's words and token counts are not an auth failure.
    docker.answer.stdout = '{"input_tokens":401}';
    expect(await test()).toMatchObject({ ok: true, authStatus: 'ok' });
    const asked = docker.commands.at(-1)!;
    expect(asked.cmd).toEqual(expect.arrayContaining(['exec', 'model_provider="haive_gateway"']));
    expect(
      asked.cmd.slice(asked.cmd.indexOf('--effort'), asked.cmd.indexOf('--effort') + 2),
    ).toEqual(['--effort', 'low']);
    expect(asked.env?.OPENAI_API_KEY).toBe(secrets.OPENAI_API_KEY);
    Object.assign(docker.answer, {
      exitCode: 1,
      stderr: 'Reading additional input from stdin...',
      stdout: JSON.stringify({
        type: 'error',
        message: `HTTP 502 Bad Gateway ${secrets.OPENAI_API_KEY}`,
      }),
    });
    const refused = await test();
    expect(refused.error).toContain('HTTP 502 Bad Gateway');
    expect(JSON.stringify(refused).includes(secrets.OPENAI_API_KEY)).toBe(false);
    Object.assign(docker.answer, { exitCode: 1, stderr: 'unexpected status 401 Unauthorized' });
    expect(await test()).toMatchObject({ ok: false, authStatus: 'auth_expired' });
  });

  it('leaves a login made elsewhere out of the provider test of an api_key row', async () => {
    const keyRow = (envVars: Record<string, string> = {}) =>
      ({ ...row(envVars), authMode: 'api_key' }) as CliProviderRecord;
    const probe = (provider: CliProviderRecord) =>
      probeCliPath(database(provider), cliAdapterRegistry.get('codex'), provider);
    const keyVolume = resolveCliAuthUserVolumeName(
      {
        userId: 'user',
        providerId: 'provider',
        providerName: 'codex',
        authMode: 'api_key',
        isolateAuth: false,
      },
      0,
    );
    docker.volumes.set(keyVolume, {});
    docker.holders.add(keyVolume);
    // The login mounts of the containers the test runs.
    const probeMounts = async (provider: CliProviderRecord) => {
      docker.runs.length = 0;
      await probe(provider);
      return new Set(docker.runs.filter((m) => m.kind === 'auth').map((m) => m.source));
    };
    expect(await probeMounts(keyRow(GATEWAY))).toEqual(new Set(['']));
    expect(await probeMounts(keyRow())).toEqual(new Set([keyVolume]));
  });

  // A sibling row's login replaces the volume after the Test checked it.
  it('starts no provider test with a login made since it checked', async () => {
    const other = [...vendorLogin, 'https://other.test', 'read https://other.test'];
    stored(gatewayLogin);
    docker.barrier.beforeCreate = () => stored(other);
    const result = await probeCliPath(
      database(row(GATEWAY)),
      cliAdapterRegistry.get('codex'),
      row(GATEWAY),
    );
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toMatch(/replaced/);
    expect(docker.runs.filter((m) => m.source === userVolume)).toEqual([]);
  });

  it('opens no antigravity terminal with a login made for elsewhere', async () => {
    const provider = { ...row(GATEWAY), name: 'antigravity' } as CliProviderRecord;
    const volume = resolveCliAuthUserVolumeName(
      {
        userId: provider.userId,
        providerId: provider.id,
        providerName: provider.name,
        authMode: provider.authMode,
        isolateAuth: provider.isolateAuth,
      },
      0,
    );
    docker.volumes.set(volume, {});
    await expect(
      ensureShellContainer({
        db: database(provider),
        docker: {} as never,
        userId: 'user',
        scope: 'repo',
        scopeId: 'repository',
        providerId: 'provider',
      } as never),
    ).rejects.toThrow(/Log in to antigravity/);
  });
});

describe('probe create fence compatibility', () => {
  it.each([
    ['claude-code', 'subscription'],
    ['codex', 'api_key'],
  ] as const)('keeps the plain run path for %s %s at the vendor', async (name, authMode) => {
    const provider = { ...row(), name, authMode } as CliProviderRecord;
    await probeCliPath(database(provider), cliAdapterRegistry.get(name), provider);
    expect(docker.commands.find((c) => c.cmd.includes('--version'))?.guarded).toBe(false);
  });
});

it('turns a late claim-read failure into a probe refusal', async () => {
  const provider = row();
  const db = database(provider);
  docker.barrier.beforeCreate = () => {
    vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockRejectedValue(
      new Error('synthetic read failure'),
    );
  };
  const result = await probeCliPath(db, cliAdapterRegistry.get('codex'), provider);
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(/could not be read/);
});

it('defers ownership at auth resolution without expiring the login', async () => {
  stored();
  const provider = row();
  const db = database(provider);
  const update = vi.spyOn(db, 'update');
  vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({ state: 'active' } as never);
  await expect(resolveAuthMounts(db, provider, 'task', null)).rejects.toMatchObject({
    name: 'CodexLoginBusyError',
  });
  expect(update).not.toHaveBeenCalled();
});

it('returns Test ownership refusal without changing authentication health', async () => {
  const provider = row();
  const db = database(provider);
  vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({ state: 'active' } as never);
  const result = await probeCliPath(db, cliAdapterRegistry.get('codex'), provider);
  expect(result).toMatchObject({ ok: false, error: 'A Codex terminal owns this login.' });
  expect(result.authStatus).toBeUndefined();
  expect(docker.commands).toEqual([]);
});

it('holds the scope through a standalone login volume replacement', async () => {
  const { prepareLoginVolumes } = await import('../src/sandbox/login-destinations.js');
  stored();
  const remove = vi.spyOn(docker.runner, 'volumeRemove');
  remove.mockImplementationOnce(async () => {
    expect(scopeLock.held).toBe(true);
    return { ok: false, stderr: 'synthetic refusal' };
  });
  try {
    await prepareLoginVolumes(database(row(GATEWAY)), row(GATEWAY));
  } finally {
    remove.mockRestore();
  }
  expect(scopeLock.held).toBe(false);
});

it('runs the Test with no claim while another holder owns the scope lock', async () => {
  scopeLock.unavailable = true;
  docker.barrier.beforeCreate = () => expect(scopeLock.held).toBe(false);
  const provider = row();
  expect(
    (await probeCliPath(database(provider), cliAdapterRegistry.get('codex'), provider)).ok,
  ).toBe(true);
  expect(scopeLock.held).toBe(false);
});

it('refuses terminal-owned login preparation before building or changing volumes', async () => {
  const provider = row();
  const db = database(provider);
  vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({ state: 'active' } as never);
  const inspect = vi.spyOn(docker.runner, 'inspect');
  expect(
    await handleLoginCreateJob(db, { providerId: provider.id, userId: provider.userId }),
  ).toMatchObject({ ok: false });
  expect(inspect).not.toHaveBeenCalled();
  expect(docker.commands).toEqual([]);
  inspect.mockRestore();
});

it('refuses a terminal claim appearing while the login image is ensured', async () => {
  const provider = row();
  const db = database(provider);
  const read = vi.spyOn(db.query.codexTerminalAuth, 'findFirst');
  const inspect = vi.spyOn(docker.runner, 'inspect').mockImplementationOnce(async () => {
    read.mockResolvedValue({ state: 'active' } as never);
    return { exists: true, imageId: 'sha256:synthetic', labels: {} };
  });
  const result = await handleLoginCreateJob(db, {
    providerId: provider.id,
    userId: provider.userId,
  });
  expect(result.ok).toBe(false);
  expect(docker.commands).toEqual([]);
  expect(login.create).not.toHaveBeenCalled();
  inspect.mockRestore();
});

it('refuses standalone login volume replacement under a terminal claim', async () => {
  const { prepareLoginVolumes } = await import('../src/sandbox/login-destinations.js');
  const provider = row(GATEWAY);
  const db = database(provider);
  stored();
  vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({ state: 'active' } as never);
  await expect(prepareLoginVolumes(db, provider)).rejects.toMatchObject({
    name: 'CodexLoginBusyError',
  });
  expect(docker.removed).toEqual([]);
  expect(docker.created).toEqual([]);
});

it('refuses the Test launch when a claim appears after its initial check', async () => {
  const provider = row();
  const db = database(provider);
  docker.barrier.beforeCreate = () => {
    vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({
      state: 'active',
    } as never);
  };
  const result = await probeCliPath(db, cliAdapterRegistry.get('codex'), provider);
  expect(result.ok).toBe(false);
  expect(docker.commands).toEqual([]);
});

it('starts no chown helper if a terminal owns the scope after volume preparation', async () => {
  const provider = row();
  const db = database(provider);
  stored();
  const read = vi.spyOn(db.query.codexTerminalAuth, 'findFirst');
  const label = vi.spyOn(docker.runner, 'volumeLabel').mockImplementationOnce(async () => {
    read.mockResolvedValue({ state: 'active' } as never);
    return null;
  });
  await handleLoginCreateJob(db, { providerId: provider.id, userId: provider.userId });
  expect(docker.commands).toEqual([]);
  label.mockRestore();
});
