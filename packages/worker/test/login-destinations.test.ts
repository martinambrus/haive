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
  const runner = {
    async run(opts?: { cmd: string[]; mounts?: Array<{ source: string; kind?: string }> }) {
      runs.push(...(opts?.mounts ?? []));
      const reads = opts?.cmd[2]?.includes('cat "/vol/') && holders.has(opts.mounts![0]!.source);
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
  return { volumes, inUse, removed, created, holders, runs, runner };
});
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
vi.mock('../src/queues/cli-exec/exec-core.js', async (original) => ({
  ...(await original<typeof import('../src/queues/cli-exec/exec-core.js')>()),
  createSandboxSpawner: () => async () => ({ exitCode: 0, stdout: 'ready', stderr: '' }),
}));

const { handleLoginCreateJob } = await import('../src/queues/cli-exec/handlers.js');
const { resolveAuthMounts } = await import('../src/queues/cli-exec/resolvers.js');
const { probeCliPath } = await import('../src/queues/cli-exec/images.js');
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
      cliProviders: { findFirst: async () => ({ ...provider }) },
      cliProviderSecrets: { findMany: async () => [] },
    },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  } as unknown as Database;
}

beforeEach(() => {
  docker.volumes.clear();
  docker.inUse.clear();
  docker.removed.length = 0;
  docker.created.length = 0;
  docker.holders.clear();
  docker.runs.length = 0;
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
    expect((result as { error: string }).error).toMatch(/in use/);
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
    await expect(run(row({ ...env }))).resolves.toHaveLength(1);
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

  it('leaves a login made elsewhere out of the provider test of an api_key row', async () => {
    const keyRow = (envVars: Record<string, string> = {}) =>
      ({ ...row(envVars), authMode: 'api_key' }) as CliProviderRecord;
    const probe = (provider: CliProviderRecord) =>
      probeCliPath(database(provider), { defaultExecutable: 'codex' } as BaseCliAdapter, provider);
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

  it('opens no terminal with it for a row it was not made for', async () => {
    stored();
    await expect(
      ensureShellContainer({
        db: database(row(GATEWAY)),
        docker: {} as never,
        userId: 'user',
        scope: 'repo',
        scopeId: 'repository',
        providerId: 'provider',
      } as never),
    ).rejects.toThrow(/Log in to codex/);
  });
});
