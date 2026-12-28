import { codexJwt } from './support/codex-jwt.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { cliAuthScope } from '@haive/shared/cli-auth-state';
import {
  ensureTaskAuthVolumes,
  syncProviderAuthBack,
  syncRefreshedAuthToUserVolumes,
} from '../src/sandbox/task-auth-volume.js';
import { CORE_IDENTITY_LABEL, sandboxCoreIdentity } from '../src/sandbox/sandbox-core-image.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cliAuthTaskVolumeName, resolveCliAuthUserVolumeName } from '@haive/shared';
import type { SQL } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: Object.assign(
    vi.fn(async () => {}),
    { assertHeld: vi.fn(async () => {}) },
  ),
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: h.acquire,
}));
const provider = {
  id: 'provider',
  userId: 'user',
  name: 'codex' as const,
  authMode: 'subscription' as const,
  isolateAuth: false,
};
function syncDb() {
  return {
    selectDistinct: () => ({ from: () => ({ where: async () => [{ providerId: provider.id }] }) }),
    query: {
      codexTerminalAuth: { findFirst: async () => undefined, findMany: async () => [] },
      cliProviders: { findFirst: async () => provider },
    },
  } as unknown as Database;
}
function sourceLabel(userVolume: string, authMode = 'subscription', isolateAuth = false) {
  return JSON.stringify({ userVolume, authMode, isolateAuth });
}
const defaultUserVolume = resolveCliAuthUserVolumeName(
  { ...provider, providerId: provider.id, providerName: provider.name },
  0,
);
beforeEach(() => {
  h.acquire.mockReset().mockResolvedValue(h.release);
  h.release.mockClear();
});
afterEach(() => vi.useRealTimers());
describe('task auth sync shares the sign-out critical section', () => {
  it('yields to login/sign-out without even reading a credential', async () => {
    h.acquire.mockResolvedValue(null);
    const runner = { volumeExists: vi.fn(), run: vi.fn() };
    expect(
      await syncProviderAuthBack(
        'task',
        provider,
        {} as Database,
        runner as unknown as DockerRunner,
        0,
      ),
    ).toBe(false);
    expect(runner.volumeExists).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
    expect(h.acquire).toHaveBeenCalledWith(expect.anything(), cliAuthScope(provider));
  });
  it('waits for a short-lived teardown contender before reading the surviving user volume', async () => {
    vi.useFakeTimers();
    h.acquire.mockResolvedValueOnce(null);
    const runner = { volumeExists: vi.fn(async () => false), run: vi.fn() };
    const pending = syncProviderAuthBack(
      'task',
      provider,
      syncDb(),
      runner as unknown as DockerRunner,
    );
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(h.acquire).toHaveBeenCalledTimes(2);
    expect(runner.volumeExists).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledOnce();
  });
  it('does not recreate a volume that sign-out removed', async () => {
    const runner = {
      volumeExists: vi.fn(async (name: string) => name.includes('_task_')),
      volumeLabel: async () => sourceLabel(defaultUserVolume),
      run: vi.fn(),
    };
    expect(
      await syncProviderAuthBack('task', provider, syncDb(), runner as unknown as DockerRunner),
    ).toBe(false);
    expect(runner.run).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });
  it('carries a rotated credential back under the lock without marking it as a new login', async () => {
    const update = vi.fn();
    const rotated = randomBytes(32).toString('hex');
    const prior = randomBytes(32).toString('hex');
    const runner = {
      volumeExists: vi.fn(async () => true),
      volumeLabel: async () => sourceLabel(defaultUserVolume),
      run: vi.fn(async (opts: DockerRunOpts) => {
        const task = opts.mounts?.[0]?.source.includes('_task_') === true;
        const script = opts.cmd[2] as string;
        return {
          exitCode: 0,
          stdout: script.startsWith('stat')
            ? task
              ? '200'
              : '100'
            : JSON.stringify({ tokens: { access_token: task ? rotated : prior } }),
          stderr: '',
        };
      }),
    };
    expect(
      await syncProviderAuthBack(
        'task',
        provider,
        { ...syncDb(), update } as unknown as Database,
        runner as unknown as DockerRunner,
      ),
    ).toBe(true);
    expect(runner.run.mock.calls.at(-1)?.[0].mounts).toHaveLength(2);
    expect(h.release).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('sync-back and the addresses a login was made for', () => {
  const LABEL = 'haive.login-destinations';
  const vendor = JSON.stringify(['https://api.openai.com', 'read https://api.openai.com']);
  const both = JSON.stringify([...JSON.parse(vendor), 'https://gateway.test']);

  it.each([
    ['goes to a volume whose login goes no further than the copy login', both, vendor, true],
    ['stays out of a volume logged in for an address it was not made for', vendor, both, false],
  ])('a rotated credential %s', async (_what, copy, stored, synced) => {
    const runner = {
      volumeExists: vi.fn(async () => true),
      volumeLabel: async (name: string, key: string) =>
        key === LABEL ? (name.includes('_task_') ? copy : stored) : sourceLabel(defaultUserVolume),
      run: vi.fn(async (opts: DockerRunOpts) => {
        const task = opts.mounts?.[0]?.source.includes('_task_') === true;
        const script = opts.cmd[2] as string;
        const token = randomBytes(32).toString('hex');
        return {
          exitCode: 0,
          stdout: script.startsWith('stat')
            ? task
              ? '200'
              : '100'
            : JSON.stringify({ tokens: { access_token: token } }),
          stderr: '',
        };
      }),
    };
    expect(
      await syncProviderAuthBack('task', provider, syncDb(), runner as unknown as DockerRunner),
    ).toBe(synced);
    expect(runner.run.mock.calls.some(([opts]) => opts.mounts?.length === 2)).toBe(synced);
  });
});

describe('a task copy replaced for a row that connects elsewhere', () => {
  const vendor = JSON.stringify(['https://api.openai.com', 'read https://api.openai.com']);
  const gatewayRow = {
    userId: 'user',
    providerId: 'gateway-row',
    providerName: 'codex' as const,
    authMode: 'api_key' as const,
    isolateAuth: false,
    destinations: ['https://gateway.test', 'read https://gateway.test'],
  };

  /** A copy holding the vendor row's login, about to be replaced for the gateway row. */
  function copyOf(taskId: string, copyExit = 0) {
    const taskVol = cliAuthTaskVolumeName(taskId, 'codex', 0);
    const events: string[] = [];
    const runner = {
      inspect: async () => ({
        exists: true,
        imageId: 'sha256:x',
        labels: { [CORE_IDENTITY_LABEL]: sandboxCoreIdentity() },
      }),
      volumeExists: async (name: string) => name === taskVol || name === defaultUserVolume,
      volumeLabel: async (_name: string, key: string) =>
        key === 'haive.login-destinations' ? vendor : sourceLabel(defaultUserVolume),
      volumeRemove: async (name: string) => {
        events.push(`remove ${name}`);
        return { ok: true, stderr: '' };
      },
      volumeCreate: async () => ({ ok: true, stderr: '' }),
      removeStoppedContainersUsingVolume: async () => {},
      run: async (opts: DockerRunOpts) => {
        const [from, to] = opts.mounts ?? [];
        const copying =
          from?.source === taskVol && from.target === '/src' && to?.source === defaultUserVolume;
        if (copying) events.push('sync back');
        const script = opts.cmd[2] as string;
        const token = randomBytes(32).toString('hex');
        return {
          exitCode: copying ? copyExit : 0,
          stdout: script.startsWith('stat')
            ? from?.source === taskVol
              ? '200'
              : '100'
            : JSON.stringify({ tokens: { access_token: token } }),
          stderr: '',
        };
      },
    };
    return { runner: runner as unknown as DockerRunner, events, taskVol };
  }

  it('creates no subscription task copy while a terminal owns the scope', async () => {
    const db = syncDb();
    vi.spyOn(db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({
      state: 'active',
    } as never);
    const { runner, events } = copyOf('owned-task');
    runner.volumeExists = async (name) => name === defaultUserVolume;
    await expect(
      ensureTaskAuthVolumes(
        { ...gatewayRow, authMode: 'subscription', destinations: [] },
        'owned-task',
        runner,
        db,
      ),
    ).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    expect(events).toEqual([]);
  });
  it('puts its login back in the volume it came from before replacing it', async () => {
    const { runner, events, taskVol } = copyOf('task-moved');
    await ensureTaskAuthVolumes(gatewayRow, 'task-moved', runner, syncDb());
    expect(events).toEqual(['sync back', `remove ${taskVol}`]);
  });

  it('keeps the copy while that volume is held by a login or sign-out', async () => {
    vi.useFakeTimers();
    h.acquire.mockResolvedValue(null);
    const { runner, events } = copyOf('task-held');
    const refused = expect(
      ensureTaskAuthVolumes(gatewayRow, 'task-held', runner, syncDb()),
    ).rejects.toThrow(/cli_auth_busy/);
    await vi.advanceTimersByTimeAsync(31_000);
    await refused;
    expect(events).toEqual([]);
  });

  // Only a held lock clears by itself. The other code is given up after its allowance of waves.
  it('counts a sync-back that fails against the bounded allowance, and keeps the copy', async () => {
    const { runner, events } = copyOf('task-failing', 1);
    await expect(
      ensureTaskAuthVolumes(gatewayRow, 'task-failing', runner, syncDb()),
    ).rejects.toThrow(/cli_auth_probe_unknown/);
    expect(events).toEqual(['sync back']);
  });
});

describe('sync-back temporary files', () => {
  async function scripts(): Promise<string[]> {
    const copies: string[] = [];
    const taskToken = randomBytes(32).toString('hex');
    const userToken = randomBytes(32).toString('hex');
    const runner = {
      volumeExists: async () => true,
      volumeLabel: async () => sourceLabel(defaultUserVolume),
      run: async (opts: DockerRunOpts) => {
        const script = opts.cmd[2]!;
        if (opts.mounts?.length === 2) copies.push(script);
        const task = opts.mounts?.[0]?.source.includes('_task_');
        return {
          exitCode: 0,
          stdout: script.startsWith('stat')
            ? task
              ? '200'
              : '100'
            : JSON.stringify({ tokens: { access_token: task ? taskToken : userToken } }),
          stderr: '',
        };
      },
    } as unknown as DockerRunner;
    await Promise.all(
      ['one', 'two'].map((task) => syncProviderAuthBack(task, provider, syncDb(), runner)),
    );
    return copies;
  }

  it('gives overlapping settlements distinct copy destinations', async () => {
    const copies = await scripts();
    const destinations = copies.map(
      (script) => script.match(/cp -pP "\/src\/auth.json" "([^"]+)"/)?.[1],
    );
    expect(destinations).toHaveLength(2);
    expect(destinations.every(Boolean)).toBe(true);
    expect(new Set(destinations).size).toBe(2);
  });

  it.each([0, 1])('cleans its temporary credential after chown exits %s', async (exit) => {
    const [script] = await scripts();
    const root = mkdtempSync(join(tmpdir(), 'haive-auth-sync-'));
    try {
      for (const dir of ['src', 'dst', 'bin']) mkdirSync(join(root, dir));
      const token = JSON.stringify({ tokens: { access_token: codexJwt() } });
      writeFileSync(join(root, 'src/auth.json'), token);
      writeFileSync(join(root, 'bin/chown'), `#!/bin/sh\nexit ${exit}\n`, { mode: 0o755 });
      const result = spawnSync(
        'sh',
        [
          '-c',
          script!
            .replaceAll("'/dst'", "'" + root + "/dst'")
            .replaceAll('/src/', `${root}/src/`)
            .replaceAll('/dst/', `${root}/dst/`),
        ],
        {
          env: { PATH: `${root}/bin:${dirname(process.execPath)}:/usr/bin:/bin` },
          encoding: 'utf8',
        },
      );
      expect(result.status).toBe(exit);
      expect(readdirSync(join(root, 'dst')).filter((name) => name.includes('.haive-tmp'))).toEqual(
        [],
      );
      if (exit === 0)
        expect(readFileSync(join(root, 'dst/auth.json'), 'utf8') === token).toBe(true);
      else expect(readdirSync(join(root, 'dst'))).toEqual(['.auth-mirror.lock']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it.each([
  ['subscription', true, 'haive_cli_auth_p_000000000000_codex_0'],
  ['api_key', true, 'haive_cli_auth_p_000000000000_codex_0'],
  ['subscription', false, 'haive_cli_auth_111111111111_codex_0'],
  ['api_key', false, 'haive_cli_auth_111111111111_codex_k_0'],
] as const)(
  'task-end sync uses the ledger provider for %s, isolation %s',
  async (authMode, isolateAuth, expectedUserVolume) => {
    const fake = createFakeDb({
      cliInvocations: schema.cliInvocations,
      codexTerminalAuth: schema.codexTerminalAuth,
      cliProviders: schema.cliProviders,
    });
    const providerId = '00000000-0000-4000-8000-000000000010';
    const taskId = '00000000-0000-4000-8000-000000000020';
    const userId = '11111111-1111-4111-8111-111111111111';
    fake.insert(schema.cliProviders, {
      ...provider,
      userId,
      id: providerId,
      isolateAuth,
      authMode,
    });
    fake.insert(schema.cliProviders, {
      ...provider,
      userId,
      id: '22222222-2222-4222-8222-222222222222',
      name: 'gemini',
    });
    for (const id of [
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
    ])
      fake.insert(schema.cliInvocations, { id, taskId, cliProviderId: providerId });
    const token = randomBytes(32).toString('hex');
    const copies: DockerRunOpts[] = [];
    const runner = {
      volumeExists: async () => true,
      volumeLabel: async () => sourceLabel(expectedUserVolume, authMode, isolateAuth),
      run: async (opts: DockerRunOpts) => {
        if (opts.mounts?.length === 2) copies.push(opts);
        const task = opts.mounts?.[0]?.source.includes('_task_');
        return {
          exitCode: 0,
          stdout: opts.cmd[2]!.startsWith('stat')
            ? task
              ? '200'
              : '100'
            : JSON.stringify({
                tokens: { access_token: task ? token : randomBytes(32).toString('hex') },
              }),
          stderr: '',
        };
      },
    } as unknown as DockerRunner;
    // The fake supports SELECT filtering but has no DISTINCT builder. Adapt just that
    // boundary here, retaining its evaluation of the actual ledger predicate.
    const database = {
      ...fake.db,
      selectDistinct: (fields: { providerId: typeof schema.cliInvocations.cliProviderId }) => ({
        from: (table: typeof schema.cliInvocations) => ({
          where: async (where: SQL) => {
            const rows = await (fake.db as unknown as Database)
              .select(fields)
              .from(table)
              .where(where);
            return [...new Map(rows.map((row) => [row.providerId, row])).values()];
          },
        }),
      }),
    } as unknown as Database;
    await syncRefreshedAuthToUserVolumes(database, taskId, runner);
    expect(copies).toHaveLength(1);
    expect(copies[0]!.mounts?.map((mount) => mount.source)).toEqual([
      'haive_cli_auth_task_000000000000_codex_0',
      expectedUserVolume,
    ]);
    expect(h.acquire).toHaveBeenCalledOnce();
  },
);

it('bounds teardown contention at thirty seconds without reading an unowned credential', async () => {
  vi.useFakeTimers();
  h.acquire.mockResolvedValue(null);
  const runner = { volumeExists: vi.fn(), run: vi.fn() };
  const pending = syncProviderAuthBack(
    'task',
    provider,
    {} as Database,
    runner as unknown as DockerRunner,
  );
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await pending).toBe(false);
  expect(h.acquire).toHaveBeenCalledTimes(61);
  expect(runner.volumeExists).not.toHaveBeenCalled();
  expect(h.release).not.toHaveBeenCalled();
});

// An isolated row logged in through a gateway, then switched to an API key with no base URL.
describe('an API-key copy of a login made through a gateway', () => {
  const LABEL = 'haive.login-destinations';
  const vendor = ['https://api.openai.com', 'read https://api.openai.com'];
  const both = [...vendor, 'https://gateway.test', 'read https://gateway.test'];
  const row = { ...provider, authMode: 'api_key' as const, isolateAuth: true };
  const ctx = {
    userId: row.userId,
    providerId: row.id,
    providerName: row.name,
    authMode: row.authMode,
    isolateAuth: row.isolateAuth,
    destinations: vendor,
  };

  it('reaches as far as the login, so a rotated token goes back', async () => {
    const taskVol = cliAuthTaskVolumeName('task-key', 'codex', 0);
    const userVol = resolveCliAuthUserVolumeName(ctx, 0);
    const volumes = new Map<string, Record<string, string>>([
      [userVol, { [LABEL]: JSON.stringify(both) }],
    ]);
    const runner = {
      inspect: async () => ({
        exists: true,
        imageId: 'sha256:x',
        labels: { [CORE_IDENTITY_LABEL]: sandboxCoreIdentity() },
      }),
      volumeExists: async (name: string) => volumes.has(name),
      volumeLabel: async (name: string, key: string) => volumes.get(name)?.[key] ?? null,
      volumeCreate: async (name: string, labels: Record<string, string>) => {
        volumes.set(name, labels);
        return { ok: true, stderr: '' };
      },
      run: async (opts: DockerRunOpts) => {
        const token = randomBytes(32).toString('hex');
        const rotatedAt = opts.mounts?.[0]?.source === taskVol ? '200' : '100';
        return {
          exitCode: 0,
          stdout: (opts.cmd[2] as string).startsWith('stat')
            ? rotatedAt
            : JSON.stringify({ tokens: { access_token: token } }),
          stderr: '',
        };
      },
    } as unknown as DockerRunner;
    const db = {
      selectDistinct: () => ({ from: () => ({ where: async () => [{ providerId: row.id }] }) }),
      query: {
        codexTerminalAuth: { findFirst: async () => undefined, findMany: async () => [] },
        cliProviders: { findFirst: async () => row },
      },
    } as unknown as Database;
    await ensureTaskAuthVolumes(ctx, 'task-key', runner, db);
    expect(JSON.parse(volumes.get(taskVol)![LABEL]!)).toEqual(both);
    expect(await syncProviderAuthBack('task-key', row, db, runner)).toBe(true);
  });
});
