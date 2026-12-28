import { codexJwt } from './support/codex-jwt.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { cliAuthTaskVolumeName, resolveCliAuthUserVolumeName } from '@haive/shared';
import { eq, type SQL } from 'drizzle-orm';
import { CODEX_AUTH_MAX_BYTES } from '../src/sandbox/codex-credentials.js';
import { readVolumeFile } from '../src/usage-window/token-source.js';
import { harvestInTaskCredentials } from '../src/usage-window/credential-harvest.js';
import { reapOrphanedAuthVolumes } from '../src/sandbox/auth-volume-reaper.js';
import {
  syncProviderAuthBack,
  syncRefreshedAuthToUserVolumes,
} from '../src/sandbox/task-auth-volume.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';

const logs = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => logs },
}));
const lock = vi.hoisted(() => ({ acquire: vi.fn(), afterAcquire: () => {} }));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: lock.acquire,
}));
const roots: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  lock.afterAcquire = () => {};
  lock.acquire.mockReset().mockImplementation(async () => {
    await lock.afterAcquire();
    return Object.assign(async () => {}, { assertHeld: async () => {} });
  });
});
afterEach(() => {
  vi.useRealTimers();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'haive-auth-lifecycle-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const fake = createFakeDb(
    {
      tasks: schema.tasks,
      users: schema.users,
      codexTerminalAuth: schema.codexTerminalAuth,
      cliProviders: schema.cliProviders,
      cliInvocations: schema.cliInvocations,
      auditEvents: schema.auditEvents,
    },
    { rowLocks: true },
  );
  const taskId = randomUUID();
  const userId = randomUUID();
  const provider = {
    id: randomUUID(),
    userId,
    name: 'codex' as const,
    authMode: 'subscription' as const,
    isolateAuth: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
  fake.insert(schema.tasks, {
    id: taskId,
    userId,
    status: 'failed',
    orchestrationEpoch: 1,
    createdAt: new Date('2026-11-11T00:00:00Z'),
  });
  fake.insert(schema.users, { id: userId });
  fake.insert(schema.cliProviders, provider);
  fake.insert(schema.cliInvocations, { id: randomUUID(), taskId, cliProviderId: provider.id });
  const db = {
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
  const volumeOf = (p = provider) =>
    resolveCliAuthUserVolumeName({ ...p, providerId: p.id, providerName: p.name }, 0);
  const userVol = volumeOf();
  const taskVol = cliAuthTaskVolumeName(taskId, 'codex', 0);
  const dirs = new Map<string, string>();
  const labels = new Map<string, string>();
  function addVolume(name: string, token: string, seconds: number) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    dirs.set(name, dir);
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: token } }));
    utimesSync(join(dir, 'auth.json'), seconds, seconds);
  }
  const prior = codexJwt();
  const rotated = codexJwt();
  addVolume(userVol, prior, 100);
  addVolume(taskVol, rotated, 200);
  labels.set(
    taskVol,
    JSON.stringify({ userVolume: userVol, authMode: provider.authMode, isolateAuth: false }),
  );
  const events: string[] = [];
  const runner = {
    volumeExists: async (name: string) => dirs.has(name),
    volumeLabel: async (name: string) => labels.get(name) ?? null,
    run: async (opts: DockerRunOpts) => {
      let script = opts.cmd[2]!;
      for (const mount of opts.mounts ?? []) {
        const dir = dirs.get(mount.source);
        if (!dir) throw new Error('fixture volume absent');
        script = script
          .replaceAll(`'${mount.target}'`, `'${dir}'`)
          .replaceAll(`${mount.target}/`, `${dir}/`);
      }
      if (opts.mounts?.length === 2) events.push('copy');
      const result = spawnSync(opts.cmd[0]!, ['-c', script], {
        encoding: 'utf8',
        timeout: 500,
        env: { PATH: `${root}/bin:${dirname(process.execPath)}:/usr/bin:/bin` },
      });
      return {
        exitCode: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: 0,
        timedOut: false,
      };
    },
  } as unknown as DockerRunner;
  const reap = () =>
    reapOrphanedAuthVolumes(db, {
      runner,
      listAuthVolumes: async () => [taskVol].filter((name) => dirs.has(name)),
      removeVolume: async (name) => {
        expect(fake.rowLocked(schema.tasks, taskId)).toBe(true);
        events.push('remove');
        dirs.delete(name);
      },
    });
  const unchanged = () =>
    expect(readFileSync(join(dirs.get(userVol)!, 'auth.json'), 'utf8').includes(prior)).toBe(true);
  return {
    root,
    fake,
    db,
    taskId,
    provider,
    runner,
    labels,
    dirs,
    events,
    taskVol,
    userVol,
    volumeOf,
    addVolume,
    prior,
    rotated,
    reap,
    unchanged,
  };
}

it('boot reaper carries a rotated token through the real ledger sync before fenced removal', async () => {
  const f = fixture();
  expect(await f.reap()).toBe(1);
  expect(f.events).toEqual(['copy', 'remove']);
  expect(readFileSync(join(f.dirs.get(f.userVol)!, 'auth.json'), 'utf8').includes(f.rotated)).toBe(
    true,
  );
});
it.each(['authMode', 'isolateAuth'] as const)(
  'refuses a %s switch after the copy was prepared',
  async (field) => {
    const f = fixture();
    const changed = { ...f.provider, [field]: field === 'authMode' ? 'api_key' : true };
    f.fake.patch(schema.cliProviders, f.provider.id, changed);
    const target = resolveCliAuthUserVolumeName(
      {
        ...changed,
        authMode: changed.authMode as 'api_key',
        providerId: changed.id,
        providerName: changed.name,
        isolateAuth: changed.isolateAuth as boolean,
      },
      0,
    );
    f.addVolume(target, f.prior, 100);
    await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
    expect(f.events).toEqual([]);
    expect(readFileSync(join(f.dirs.get(target)!, 'auth.json'), 'utf8').includes(f.prior)).toBe(
      true,
    );
  },
);
it('re-reads the row after acquiring the original scope lock', async () => {
  const f = fixture();
  lock.afterAcquire = () => f.fake.patch(schema.cliProviders, f.provider.id, { isolateAuth: true });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  f.unchanged();
});
it('a labeled copy names its source among different ledger scopes', async () => {
  const f = fixture();
  const sibling = { ...f.provider, id: randomUUID(), isolateAuth: true };
  f.fake.insert(schema.cliProviders, sibling);
  f.fake.insert(schema.cliInvocations, {
    id: randomUUID(),
    taskId: f.taskId,
    cliProviderId: sibling.id,
  });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual(['copy']);
});
it('boot retains an unrecorded legacy source without writing any user credential', async () => {
  const f = fixture();
  f.labels.clear();
  expect(await f.reap()).toBe(0);
  expect(f.events).toEqual([]);
  expect(f.dirs.has(f.taskVol)).toBe(true);
  f.unchanged();
});
it('task-end and summary sync carry back an unlabeled copy with an unchanged provider row', async () => {
  const f = fixture();
  f.labels.clear();
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: false,
  });
  expect(f.events).toEqual(['copy']);
  expect(readFileSync(join(f.dirs.get(f.userVol)!, 'auth.json'), 'utf8').includes(f.rotated)).toBe(
    true,
  );
});
function authEvent(f: ReturnType<typeof fixture>, fields: unknown, targetId = f.provider.id) {
  f.fake.insert(schema.auditEvents, {
    id: randomUUID(),
    actorUserId: f.provider.userId,
    targetType: 'cli_provider',
    targetId,
    action: 'cli_provider.update',
    metadata: { fields },
    createdAt: new Date('2026-11-12T00:00:00Z'),
  });
}
it.each(['authMode', 'isolateAuth'] as const)(
  'refuses an unlabeled copy after a %s change with the new target present',
  async (field) => {
    const f = fixture();
    f.labels.clear();
    const changed = { ...f.provider, [field]: field === 'authMode' ? 'api_key' : true };
    f.fake.patch(schema.cliProviders, f.provider.id, changed);
    authEvent(f, [field]);
    const target = resolveCliAuthUserVolumeName(
      {
        ...changed,
        providerId: changed.id,
        providerName: changed.name,
        authMode: changed.authMode as 'api_key',
        isolateAuth: changed.isolateAuth as boolean,
      },
      0,
    );
    f.addVolume(target, f.prior, 100);
    await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
    expect(f.events).toEqual([]);
    expect(readFileSync(join(f.dirs.get(target)!, 'auth.json'), 'utf8').includes(f.prior)).toBe(
      true,
    );
  },
);
it.each([
  ['settings save', { label: 'edited', rulesContent: 'edited', enabled: false }],
  ['manual rebuild', { sandboxImageEnqueueId: randomUUID(), sandboxImageBuildStatus: 'building' }],
  ['probe result', { authStatus: 'ok', authLastCheckedAt: new Date() }],
  ['image build write', { sandboxImageTag: 'fixture', sandboxImageBuildStatus: 'ready' }],
  ['boot reconcile', { sandboxImageTag: null, sandboxImageBuildStatus: 'idle' }],
  [
    'learned model limit',
    { modelLimits: { model: 'fixture', learnedAt: '2026-11-12T00:00:00Z', maxOutputTokens: 100 } },
  ],
  ['generation-only login', { authGeneration: randomUUID() }],
  ['ollama provisioning fields', { modelProvisionStatus: 'ready' }],
])('an unrelated %s does not block an unlabeled carry', async (_writer, updates) => {
  const f = fixture();
  f.labels.clear();
  f.fake.patch(schema.cliProviders, f.provider.id, {
    ...updates,
    updatedAt: new Date('2026-11-12T00:00:00Z'),
  });
  authEvent(f, ['rulesContent', 'cliVersion']);
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual(['copy']);
});
it('reads auth change evidence after acquiring the lock, including a switch away and back', async () => {
  const f = fixture();
  f.labels.clear();
  lock.afterAcquire = () => authEvent(f, ['isolateAuth']);
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  f.unchanged();
});
it('checks auth events for every same-scope ledger row', async () => {
  const f = fixture();
  f.labels.clear();
  const sibling = { ...f.provider, id: randomUUID() };
  f.fake.insert(schema.cliProviders, sibling);
  f.fake.insert(schema.cliInvocations, {
    id: randomUUID(),
    taskId: f.taskId,
    cliProviderId: sibling.id,
  });
  authEvent(f, ['authMode'], sibling.id);
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  f.unchanged();
});
it.each([null, randomUUID()])(
  'refuses an unlabeled copy with a deleted ledger provider (%s)',
  async (id) => {
    const f = fixture();
    f.labels.clear();
    f.fake.insert(schema.cliInvocations, { id: randomUUID(), taskId: f.taskId, cliProviderId: id });
    await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
    expect(f.events).toEqual([]);
    f.unchanged();
  },
);
it.each([null, new Date('2026-11-13T00:00:00Z')])(
  'refuses an unlabeled copy whose provider creation has no safe baseline (%s)',
  async (createdAt) => {
    const f = fixture();
    f.labels.clear();
    f.fake.patch(schema.cliProviders, f.provider.id, { createdAt });
    await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
    expect(f.events).toEqual([]);
  },
);
it('refuses an unlabeled copy when the task timestamp is missing', async () => {
  const f = fixture();
  f.labels.clear();
  f.fake.patch(schema.tasks, f.taskId, { createdAt: null });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
});
it('a sign-out through a sibling still blocks an unlabeled copy after volume recreation', async () => {
  const f = fixture();
  f.labels.clear();
  const sibling = { ...f.provider, id: randomUUID() };
  f.fake.insert(schema.cliProviders, sibling);
  f.fake.insert(schema.auditEvents, {
    id: randomUUID(),
    actorUserId: f.provider.userId,
    targetType: 'cli_provider',
    targetId: sibling.id,
    action: 'cli_provider.sign_out',
    metadata: { setIds: [sibling.id, f.provider.id], setSize: 2 },
    createdAt: new Date('2026-11-12T00:00:00Z'),
  });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  f.unchanged();
});
it('does not treat audit text mentioning an auth field as a structured field change', async () => {
  const f = fixture();
  f.labels.clear();
  authEvent(f, ['rulesContent']);
  f.fake.insert(schema.auditEvents, {
    id: randomUUID(),
    actorUserId: f.provider.userId,
    targetType: 'cli_provider',
    targetId: f.provider.id,
    action: 'cli_provider.secret.set',
    metadata: { source: 'authMode isolateAuth' },
    createdAt: new Date('2026-11-12T00:00:00Z'),
  });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual(['copy']);
});
it('keeps the multi-row scope refusal for an unlabeled copy', async () => {
  const f = fixture();
  f.labels.clear();
  const sibling = { ...f.provider, id: randomUUID(), isolateAuth: true };
  f.fake.insert(schema.cliProviders, sibling);
  f.fake.insert(schema.cliInvocations, {
    id: randomUUID(),
    taskId: f.taskId,
    cliProviderId: sibling.id,
  });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  f.unchanged();
});
it('mid-task sync carries an unchanged unlabeled copy under the transition predicate', async () => {
  const f = fixture();
  f.labels.clear();
  expect(await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner, 0, undefined, true)).toBe(
    true,
  );
  expect(f.events).toEqual(['copy']);
});
it('labeled copies still sync after unrelated row updates', async () => {
  const f = fixture();
  f.fake.patch(schema.cliProviders, f.provider.id, {
    updatedAt: new Date('2026-11-12T00:00:00Z'),
  });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual(['copy']);
});
it('boot keeps a busy copy and syncs it on the next pass', async () => {
  const f = fixture();
  vi.useFakeTimers();
  const acquire = lock.acquire.getMockImplementation()!;
  lock.acquire.mockResolvedValue(null);
  const pending = f.reap();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await pending).toBe(0);
  lock.acquire.mockImplementation(acquire);
  expect(f.events).toEqual([]);
  expect(f.dirs.has(f.taskVol)).toBe(true);
  expect(await f.reap()).toBe(1);
  expect(f.events).toEqual(['copy', 'remove']);
});
it.each([undefined, 1500, 90_000])(
  'T994.35 waits for the permanent login flock within the helper timeout (waitMs=%s)',
  async (waitMs) => {
    const f = fixture();
    const calls = vi.spyOn(f.runner, 'run');
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner, waitMs)).toEqual({
      retainTaskCopy: false,
    });
    const [copy] = calls.mock.calls.find(([opts]) => opts.mounts?.length === 2)!;
    const wait = Number(copy.cmd[2]!.match(/flock -x -w ([\d.]+) -E/)?.[1]) * 1000;
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThan(copy.timeoutMs!);
    if (waitMs !== 90_000) expect(wait).toBe(waitMs ?? 30_000);
  },
);

it('T994.35 keeps a rotated copy while the permanent login flock is busy, then retries', async () => {
  const f = fixture();
  const login = f.dirs.get(f.userVol)!;
  // A second open of the same inode must conflict throughout publication.
  writeFileSync(
    join(f.root, 'bin/mv'),
    `#!/bin/sh
flock -n "${login}/.auth-mirror.lock" true && exit 77
exec /bin/mv "$@"
`,
    { mode: 0o755 },
  );
  const held = join(login, '.auth-mirror.lock');
  const run = f.runner.run;
  const busy = vi.spyOn(f.runner, 'run').mockImplementation(async (opts) => {
    if (opts.mounts?.length !== 2) return run(opts);
    return run({
      ...opts,
      cmd: ['sh', '-c', `exec 7>>"${held}" && flock -x 7 || exit 78\n${opts.cmd[2]}`],
    });
  });
  const outcome = { retry: false, busy: false };
  expect(await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner, 0, outcome)).toBe(false);
  expect(outcome).toEqual({ retry: true, busy: true });
  expect(logs.warn).not.toHaveBeenCalled();
  f.unchanged();
  busy.mockRestore();
  expect(await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner)).toBe(true);
});

it('T994.35 retains a rotated copy when the permanent lock path is a link', async () => {
  const f = fixture();
  symlinkSync('auth.json', join(f.dirs.get(f.userVol)!, '.auth-mirror.lock'));
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: true,
  });
  f.unchanged();
});

it('sweeps only old credential temps inside the copy helper', async () => {
  const f = fixture();
  const dir = f.dirs.get(f.userVol)!;
  for (const name of [
    'auth.json.haive-tmp-old',
    'auth.json.haive-tmp-new',
    'other.haive-tmp-old',
  ]) {
    writeFileSync(join(dir, name), randomBytes(32));
  }
  utimesSync(join(dir, 'auth.json.haive-tmp-old'), 1, 1);
  utimesSync(join(dir, 'other.haive-tmp-old'), 1, 1);
  const run = vi.spyOn(f.runner, 'run');
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(readdirSync(dir).sort()).toEqual([
    '.auth-mirror.lock',
    'auth.json',
    'auth.json.haive-tmp-new',
    'other.haive-tmp-old',
  ]);
  expect(f.events).toEqual(['copy']);
  expect(run).toHaveBeenCalledTimes(6);
});
it('starts boot auth reaping after the task and CLI queues', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const call = source.indexOf('reapOrphanedAuthVolumes(getDb())');
  expect(call).toBeGreaterThan(source.indexOf('const cliExecWorker = await startCliExecWorker()'));
  expect(source.slice(call - 10, call)).not.toContain('await');
});

it('T994.60 keeps sync-back helper stderr out of warnings', async () => {
  const f = fixture();
  const privateText = randomBytes(16).toString('hex');
  writeFileSync(join(f.root, 'bin/chown'), '#!/bin/sh\necho ' + privateText + ' >&2\nexit 17\n', {
    mode: 0o755,
  });
  expect(await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner)).toBe(false);
  f.unchanged();
  expect(JSON.stringify(logs.warn.mock.calls)).not.toContain(privateText);
  expect(logs.warn).toHaveBeenCalledWith(
    expect.objectContaining({ exitCode: 17, reason: expect.any(String) }),
    expect.any(String),
  );
});
it('a failed temp sweep logs and still carries the rotated credential', async () => {
  const f = fixture();
  writeFileSync(join(f.root, 'bin/find'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual(['copy']);
  expect(logs.warn).toHaveBeenCalledWith(
    expect.any(Object),
    'auth sync-back temp sweep failed; credential carry continued',
  );
});
it('an unchanged credential mirrors before the four read helpers', async () => {
  const f = fixture();
  utimesSync(join(f.dirs.get(f.userVol)!, 'auth.json'), 300, 300);
  const run = vi.spyOn(f.runner, 'run');
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  expect(run).toHaveBeenCalledTimes(5);
  expect(run.mock.calls[0]![0].cmd[2]).toContain('.auth-mirror-XXXXXX');
  for (const [opts] of run.mock.calls.slice(1)) {
    expect(opts.cmd[2]).not.toContain('.auth-mirror-');
    expect(opts.cmd[2]).toMatch(/head -c |stat /);
  }
});
it.each([
  ['task read', 'head -c', true],
  ['user read', 'head -c', false],
  ['task stat', 'stat', true],
  ['user stat', 'stat', false],
] as const)(
  'a failed %s helper retains the copy for the next boot',
  async (_name, command, task) => {
    const f = fixture();
    const run = f.runner.run.bind(f.runner);
    vi.spyOn(f.runner, 'run').mockImplementation(async (opts) => {
      if (
        (command === 'head -c'
          ? opts.cmd[2]?.includes(command)
          : opts.cmd[2]?.startsWith(command)) &&
        opts.mounts?.[0]?.source === (task ? f.taskVol : f.userVol)
      )
        return { exitCode: 1, stdout: '', stderr: '', durationMs: 0, timedOut: false };
      return run(opts);
    });
    expect(await f.reap()).toBe(0);
    expect(f.events).toEqual([]);
    expect(f.dirs.has(f.taskVol)).toBe(true);
    f.unchanged();
  },
);
it('a missing credential file is absence rather than a failed helper', async () => {
  const f = fixture();
  rmSync(join(f.dirs.get(f.taskVol)!, 'auth.json'));
  expect(await f.reap()).toBe(1);
  expect(f.events).toEqual(['remove']);
});
it.each([1, undefined])(
  'compares structural source fields for a known label version (%s)',
  async (version) => {
    const f = fixture();
    f.labels.set(
      f.taskVol,
      JSON.stringify({
        isolateAuth: false,
        extra: 'ignored',
        authMode: 'subscription',
        userVolume: f.userVol,
        ...(version ? { version } : {}),
      }),
    );
    await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
    expect(f.events).toEqual(['copy']);
  },
);
it.each([2, '1', null])('refuses an unknown label version (%s)', async (version) => {
  const f = fixture();
  f.labels.set(
    f.taskVol,
    JSON.stringify({
      version,
      userVolume: f.userVol,
      authMode: 'subscription',
      isolateAuth: false,
    }),
  );
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  f.unchanged();
});

async function harvest(f: ReturnType<typeof fixture>, providers = [f.provider]) {
  f.fake.patch(schema.tasks, f.taskId, { status: 'waiting_user' });
  const chain = (rows: unknown[]) => {
    const query = { from: () => query, innerJoin: () => query, where: async () => rows };
    return query;
  };
  const db = {
    ...f.db,
    selectDistinct: vi
      .fn()
      .mockImplementation(f.db.selectDistinct.bind(f.db))
      .mockReturnValueOnce(chain(providers.map((p) => ({ taskId: f.taskId, ...p }))))
      .mockReturnValueOnce(chain([])),
  } as unknown as Database;
  await harvestInTaskCredentials(db, f.runner);
}
it('harvest carries an unchanged unlabeled copy through the real sync path', async () => {
  const f = fixture();
  f.labels.clear();
  await harvest(f);
  expect(f.events).toEqual(['copy']);
});
it('harvest lets a source label disambiguate mixed ledger scopes', async () => {
  const f = fixture();
  const sibling = { ...f.provider, id: randomUUID(), isolateAuth: true };
  f.fake.insert(schema.cliProviders, sibling);
  f.fake.insert(schema.cliInvocations, {
    id: randomUUID(),
    taskId: f.taskId,
    cliProviderId: sibling.id,
  });
  await harvest(f, [f.provider, sibling as typeof f.provider]);
  expect(f.events).toEqual(['copy']);
});
it('warns once per unlabeled copy across repeated harvest ticks and ledger rows', async () => {
  const f = fixture();
  f.labels.clear();
  const sibling = { ...f.provider, id: randomUUID() };
  f.fake.insert(schema.cliProviders, sibling);
  f.fake.insert(schema.cliInvocations, {
    id: randomUUID(),
    taskId: f.taskId,
    cliProviderId: sibling.id,
  });
  authEvent(f, ['authMode']);
  await harvest(f);
  await harvest(f);
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  expect(logs.warn.mock.calls.filter((call) => String(call[1]).includes('unlabeled'))).toHaveLength(
    1,
  );
});
it('an unknown source label version is logged as a refusal', async () => {
  const f = fixture();
  f.labels.set(
    f.taskVol,
    JSON.stringify({
      version: 99,
      userVolume: f.userVol,
      authMode: 'subscription',
      isolateAuth: false,
    }),
  );
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(f.events).toEqual([]);
  expect(logs.warn).toHaveBeenCalledWith(
    expect.objectContaining({ reason: 'unsupported_source_version' }),
    'auth sync-back refused',
  );
});
it('a timed-out read never supplies a credential even with successful exit and output', async () => {
  const f = fixture();
  const run = f.runner.run.bind(f.runner);
  vi.spyOn(f.runner, 'run').mockImplementation(async (opts) => {
    const result = await run(opts);
    return opts.cmd[2]?.includes('head -c ') ? { ...result, timedOut: true } : result;
  });
  expect(await f.reap()).toBe(0);
  expect(f.dirs.has(f.taskVol)).toBe(true);
  expect(f.events).toEqual([]);
});

it('pre-audit-floor legacy tasks refuse sync, retain their copy and warn once', async () => {
  const f = fixture();
  f.labels.clear();
  f.fake.patch(schema.tasks, f.taskId, { createdAt: new Date('2026-11-10T16:04:54Z') });
  await harvest(f);
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: true,
  });
  f.fake.patch(schema.tasks, f.taskId, { status: 'failed' });
  expect(await f.reap()).toBe(0);
  expect(f.dirs.has(f.taskVol)).toBe(true);
  expect(f.events).toEqual([]);
  f.unchanged();
  expect(
    logs.warn.mock.calls.filter(([fields]) => fields.reason === 'legacy_audit_history_unavailable'),
  ).toHaveLength(1);
});
it('a task at the audit floor can carry an unchanged unlabeled source', async () => {
  const f = fixture();
  f.labels.clear();
  f.fake.patch(schema.tasks, f.taskId, { createdAt: new Date('2026-11-10T16:04:55Z') });
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: false,
  });
  expect(f.events).toEqual(['copy']);
});
it.each(['scope', 'ambiguous', 'missing timestamp'])(
  'retains an unlabeled refusal: %s',
  async (reason) => {
    const f = fixture();
    f.labels.clear();
    if (reason === 'scope') authEvent(f, ['authMode']);
    if (reason === 'missing timestamp') f.fake.patch(schema.tasks, f.taskId, { createdAt: null });
    if (reason === 'ambiguous') {
      const sibling = { ...f.provider, id: randomUUID(), isolateAuth: true };
      f.fake.insert(schema.cliProviders, sibling);
      f.fake.insert(schema.cliInvocations, {
        id: randomUUID(),
        taskId: f.taskId,
        cliProviderId: sibling.id,
      });
    }
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: true,
    });
    expect(await f.reap()).toBe(0);
    expect(f.dirs.has(f.taskVol)).toBe(true);
    f.unchanged();
  },
);
it('boot retains an unknown label version unsynced and logs once per copy', async () => {
  const f = fixture();
  f.labels.set(
    f.taskVol,
    JSON.stringify({
      version: 99,
      userVolume: f.userVol,
      authMode: 'subscription',
      isolateAuth: false,
    }),
  );
  expect(await f.reap()).toBe(0);
  expect(await f.reap()).toBe(0);
  expect(f.dirs.has(f.taskVol)).toBe(true);
  expect(f.events).toEqual([]);
  f.unchanged();
  expect(
    logs.warn.mock.calls.filter(([fields]) => fields.reason === 'unsupported_source_version'),
  ).toHaveLength(1);
});
it('a no-source copy is silent across harvest ticks and needs no sync', async () => {
  const f = fixture();
  f.labels.set(f.taskVol, 'none');
  const run = vi.spyOn(f.runner, 'run');
  await harvest(f);
  await harvest(f);
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: false,
  });
  expect(run).not.toHaveBeenCalled();
  expect(logs.warn).not.toHaveBeenCalled();
});
it.each(
  ['directory', 'fifo', 'symlink', 'dangling symlink'].flatMap((kind) =>
    ['root', 'shared'].map((location) => ({ kind, location })),
  ),
)(
  'carries root credentials past a structural $kind at $location before disposal',
  async ({ kind, location }) => {
    const f = fixture();
    const dir = f.dirs.get(f.taskVol)!;
    if (location === 'shared') mkdirSync(join(dir, '.haive-cred'));
    const path = join(dir, location === 'shared' ? '.haive-cred/auth.json' : 'auth.json');
    rmSync(path, { force: true });
    if (kind === 'directory') mkdirSync(path);
    if (kind === 'fifo') expect(spawnSync('mkfifo', [path]).status).toBe(0);
    if (kind === 'dangling symlink') symlinkSync(join(f.root, 'absent'), path);
    if (kind === 'symlink') symlinkSync(join(f.dirs.get(f.userVol)!, 'auth.json'), path);
    // Poller callers keep the same best-effort null contract.
    expect(
      await readVolumeFile(
        f.taskVol,
        location === 'shared' ? '.haive-cred/auth.json' : 'auth.json',
        f.runner,
        { provider: 'codex' },
      ),
    ).toBeNull();
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: false,
    });
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: false,
    });
    expect(
      logs.warn.mock.calls.filter(([fields]) => fields.reason === 'non_regular_credential_file'),
    ).toHaveLength(location === 'root' ? 1 : 0);
    expect(await f.reap()).toBe(1);
    expect(f.events).toEqual(location === 'root' ? ['remove'] : ['copy', 'remove']);
    if (location === 'shared')
      expect(readFileSync(join(f.dirs.get(f.userVol)!, 'auth.json'), 'utf8')).toContain(f.rotated);
    else f.unchanged();
  },
);
it.each(['docker exit', 'spawn', 'timeout'] as const)(
  'retains a transient %s failure and retries successfully',
  async (failure) => {
    const f = fixture();
    const run = f.runner.run;
    f.runner.run = vi.fn(async () => {
      if (failure === 'spawn') throw Object.assign(new Error('fixture'), { code: 'EAGAIN' });
      return {
        exitCode: failure === 'docker exit' ? 125 : 0,
        timedOut: failure === 'timeout',
        stdout: '',
        stderr: '',
        durationMs: 0,
      };
    });
    expect(await f.reap()).toBe(0);
    expect(f.dirs.has(f.taskVol)).toBe(true);
    f.runner.run = run;
    expect(await f.reap()).toBe(1);
    expect(f.events).toEqual(['copy', 'remove']);
  },
);

it('boot retains an unknown version even when the provider scope moved under the lock', async () => {
  const f = fixture();
  f.labels.set(
    f.taskVol,
    JSON.stringify({
      version: 99,
      userVolume: f.userVol,
      authMode: 'subscription',
      isolateAuth: false,
    }),
  );
  lock.afterAcquire = () => f.fake.patch(schema.cliProviders, f.provider.id, { isolateAuth: true });
  expect(await f.reap()).toBe(0);
  expect(f.dirs.has(f.taskVol)).toBe(true);
  expect(f.events).toEqual([]);
  f.unchanged();
  expect(logs.warn).toHaveBeenCalledWith(
    expect.objectContaining({ reason: 'unsupported_source_version', retained: true }),
    'auth sync-back refused',
  );
});

it.each([
  ['task volume', 1],
  ['user volume', 2],
  ['task credential volume', 3],
  ['user credential volume', 4],
  ['task mtime volume', 5],
  ['user mtime volume', 6],
] as const)(
  'retains a failed %s lookup even if Docker recovers before removal',
  async (_name, at) => {
    const f = fixture();
    let calls = 0;
    vi.spyOn(f.runner, 'volumeExists').mockImplementation(
      async (name, options?: { throwOnFailure?: boolean }) => {
        if (++calls === at) {
          if (options?.throwOnFailure) throw Object.assign(new Error('fixture'), { code: 'EIO' });
          return false;
        }
        return f.dirs.has(name);
      },
    );
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: true,
    });
    calls = 0;
    expect(await f.reap()).toBe(0);
    expect(f.dirs.has(f.taskVol)).toBe(true);
    expect(f.events).toEqual([]);
    f.unchanged();
    expect(await f.reap()).toBe(1);
    expect(f.events).toEqual(['copy', 'remove']);
  },
);

async function deleteLastLedgerProvider(f: ReturnType<typeof fixture>, nullReference = true) {
  // A sibling still serves the shared user volume, but has no invocation on this task.
  f.fake.insert(schema.cliProviders, { ...f.provider, id: randomUUID() });
  await f.db.delete(schema.cliProviders).where(eq(schema.cliProviders.id, f.provider.id));
  // The fake implements cascades, not SET NULL; model PostgreSQL's FK action explicitly.
  if (nullReference)
    await f.db
      .update(schema.cliInvocations)
      .set({ cliProviderId: null })
      .where(eq(schema.cliInvocations.taskId, f.taskId));
}

it.each(['labeled', 'unlabeled', 'unknown version', 'unparseable'] as const)(
  'retains a %s copy after the last ledger provider is deleted while siblings share its volume',
  async (kind) => {
    const f = fixture();
    await deleteLastLedgerProvider(f);
    if (kind === 'unlabeled') f.labels.clear();
    if (kind === 'unknown version') f.labels.set(f.taskVol, JSON.stringify({ version: 99 }));
    if (kind === 'unparseable') writeFileSync(join(f.dirs.get(f.taskVol)!, 'auth.json'), '{');
    for (let pass = 0; pass < 2; pass++) {
      expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
        retainTaskCopy: true,
      });
      expect(await f.reap()).toBe(0);
    }
    expect(f.dirs.has(f.taskVol)).toBe(true);
    expect(f.dirs.has(f.userVol)).toBe(true);
    expect(f.events).toEqual([]);
    f.unchanged();
    expect(
      logs.warn.mock.calls.filter(([fields]) => fields.reason === 'unresolved_auth_source'),
    ).toEqual([
      [
        expect.objectContaining({ taskId: f.taskId, taskVol: f.taskVol, retained: true }),
        expect.any(String),
      ],
    ]);
  },
);

it('retains a copy whose non-null ledger reference no longer resolves', async () => {
  const f = fixture();
  await deleteLastLedgerProvider(f, false);
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: true,
  });
  expect(await f.reap()).toBe(0);
  f.unchanged();
});

it('retains the copy when the last provider is deleted while acquiring the auth lock', async () => {
  const f = fixture();
  lock.afterAcquire = async () => {
    await deleteLastLedgerProvider(f);
  };
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: true,
  });
  expect(f.events).toEqual([]);
  f.unchanged();
});

it.each(['existence', 'label', 'credential'] as const)(
  'retains an unresolved copy when its %s inspection fails',
  async (kind) => {
    const f = fixture();
    await deleteLastLedgerProvider(f);
    if (kind === 'existence')
      vi.spyOn(f.runner, 'volumeExists').mockRejectedValue(new Error('fixture'));
    if (kind === 'label') vi.spyOn(f.runner, 'volumeLabel').mockRejectedValue(new Error('fixture'));
    if (kind === 'credential') vi.spyOn(f.runner, 'run').mockRejectedValue(new Error('fixture'));
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: true,
    });
    expect(await f.reap()).toBe(0);
    expect(f.dirs.has(f.taskVol)).toBe(true);
    f.unchanged();
  },
);

it('T994.35 bounds the unresolved Codex read and retains an oversized copy', async () => {
  const f = fixture();
  await deleteLastLedgerProvider(f);
  writeFileSync(join(f.dirs.get(f.taskVol)!, 'auth.json'), ' '.repeat(CODEX_AUTH_MAX_BYTES + 2));
  const run = f.runner.run.bind(f.runner);
  let bytes = 0;
  vi.spyOn(f.runner, 'run').mockImplementation(async (opts) => {
    const result = await run(opts);
    if (opts.mounts?.[0]?.target === '/vol') bytes = Buffer.byteLength(result.stdout);
    return result;
  });
  const result = await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(bytes).toBe(CODEX_AUTH_MAX_BYTES + 1);
  expect(result.retainTaskCopy).toBe(true);
  expect(logs.warn).toHaveBeenCalledWith(
    expect.objectContaining({ reason: 'unresolved_auth_source', retained: true }),
    expect.any(String),
  );
  f.unchanged();
});

it.each(['gemini', 'grok'] as const)(
  'T994.48 bounds resolved %s credentials on both volumes and at publication',
  async (name) => {
    for (const side of ['task', 'user', 'replacement', 'exact']) {
      const f = fixture();
      const provider = { ...f.provider, name, authMode: 'api_key' as const };
      f.fake.patch(schema.cliProviders, provider.id, provider);
      const idx = name === 'gemini' ? 1 : 0;
      const file = name === 'gemini' ? 'oauth_creds.json' : 'auth.json';
      const userVol = resolveCliAuthUserVolumeName(
        { ...provider, providerId: provider.id, providerName: name },
        idx,
      );
      const taskVol = cliAuthTaskVolumeName(f.taskId, name, idx);
      f.labels.set(
        taskVol,
        JSON.stringify({ userVolume: userVol, authMode: provider.authMode, isolateAuth: false }),
      );
      const secret = randomBytes(16).toString('hex');
      const raw = (key: string) =>
        JSON.stringify(name === 'gemini' ? { access_token: key } : { issuer: { key } });
      const fresh = raw(secret);
      const old = raw(randomBytes(16).toString('hex'));
      const maxAuthBytes = Buffer.byteLength(fresh);
      const oversized = fresh + '  ';
      const user = join(f.root, userVol, file);
      const task = join(f.root, taskVol, file);
      for (const vol of [userVol, taskVol]) {
        f.dirs.set(vol, join(f.root, vol));
        mkdirSync(f.dirs.get(vol)!);
      }
      const original = side === 'user' ? oversized : old;
      writeFileSync(user, original);
      utimesSync(user, 100, 100);
      writeFileSync(task, side === 'task' ? oversized : fresh);
      const run = f.runner.run;
      const reads: number[] = [];
      f.runner.run = async (opts) => {
        if (opts.mounts?.length === 2 && side === 'replacement') writeFileSync(task, oversized);
        const result = await run(opts);
        if (opts.mounts?.[0]?.target === '/vol' && opts.cmd[2]?.includes('"/vol/' + file + '"'))
          reads.push(Buffer.byteLength(result.stdout));
        return result;
      };
      const outcome = { retry: false };
      const copied = await syncProviderAuthBack(
        f.taskId,
        provider,
        f.db,
        f.runner,
        30000,
        outcome,
        true,
        { maxAuthBytes },
      );
      expect(copied, side).toBe(side === 'exact');
      expect(readFileSync(user, 'utf8') === (copied ? fresh : original)).toBe(true);
      expect(f.events).toEqual(side === 'task' || side === 'user' ? [] : ['copy']);
      if (side === 'user' || side === 'task') expect(reads.at(-1)).toBe(maxAuthBytes + 1);
      expect(outcome.retry).toBe(side === 'user');
      if (!copied)
        expect(logs.warn).toHaveBeenCalledWith(
          expect.objectContaining({ taskVol, reason: 'credential_size_limit' }),
          expect.any(String),
        );
      expect(JSON.stringify(logs.warn.mock.calls).includes(secret)).toBe(false);
    }
  },
);

it.each([
  ['gemini', 1, 'oauth_creds.json'],
  ['grok', 0, 'auth.json'],
] as const)(
  'T994.44 bounds the unresolved %s read and retains an oversized copy',
  async (provider, idx, file) => {
    const f = fixture();
    await deleteLastLedgerProvider(f);
    f.dirs.delete(f.taskVol);
    const taskVol = cliAuthTaskVolumeName(f.taskId, provider, idx);
    f.dirs.set(taskVol, f.root);
    // An unbounded read would trim this to empty and authorize deletion.
    writeFileSync(join(f.root, file), ' '.repeat(CODEX_AUTH_MAX_BYTES + 2));
    const run = vi.spyOn(f.runner, 'run');
    const result = await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
    expect(run).toHaveBeenCalledOnce();
    const read = await run.mock.results[0]!.value;
    expect(Buffer.byteLength(read.stdout)).toBe(CODEX_AUTH_MAX_BYTES + 1);
    expect(result.retainTaskCopy).toBe(true);
    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        taskVol,
        provider,
        reason: 'unresolved_auth_source',
        retained: true,
      }),
      expect.any(String),
    );
    f.unchanged();
  },
);

it('does not treat an unresolved credential link as an empty copy', async () => {
  const f = fixture();
  await deleteLastLedgerProvider(f);
  const path = join(f.dirs.get(f.taskVol)!, 'auth.json');
  rmSync(path);
  symlinkSync(join(f.root, 'absent'), path);
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: true,
  });
  expect(await f.reap()).toBe(0);
  f.unchanged();
});

it.each(['none', 'missing credential', 'empty credential', 'missing volume'] as const)(
  'allows cleanup of a provably empty unresolved copy: %s',
  async (kind) => {
    const f = fixture();
    await deleteLastLedgerProvider(f);
    if (kind === 'none') f.labels.set(f.taskVol, 'none');
    if (kind === 'missing credential') rmSync(join(f.dirs.get(f.taskVol)!, 'auth.json'));
    if (kind === 'empty credential') writeFileSync(join(f.dirs.get(f.taskVol)!, 'auth.json'), '');
    if (kind === 'missing volume') f.dirs.delete(f.taskVol);
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: false,
    });
    expect(logs.warn).not.toHaveBeenCalled();
    expect(await f.reap()).toBe(kind === 'missing volume' ? 0 : 1);
    f.unchanged();
  },
);

it.each(['sync', 'retention'] as const)(
  'a failed Codex mirror retains the copy during %s',
  async (path) => {
    const f = fixture();
    if (path === 'retention') {
      await deleteLastLedgerProvider(f);
      rmSync(join(f.dirs.get(f.taskVol)!, 'auth.json'));
    }
    const run = f.runner.run.bind(f.runner);
    vi.spyOn(f.runner, 'run').mockImplementation(async (opts) => {
      if (opts.cmd[2]?.includes('.auth-mirror-XXXXXX'))
        return {
          exitCode: 125,
          stdout: '',
          stderr: 'fixture mirror refusal',
          durationMs: 0,
          timedOut: false,
        };
      return run(opts);
    });
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: true,
    });
    expect(await f.reap()).toBe(0);
    expect(f.dirs.has(f.taskVol)).toBe(true);
    f.unchanged();
  },
);

it.each(['sync', 'retention'] as const)(
  'a token only in shared credentials is mirrored before %s reads',
  async (path) => {
    const f = fixture();
    const dir = f.dirs.get(f.taskVol)!;
    mkdirSync(join(dir, '.haive-cred'));
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: f.prior } }));
    utimesSync(join(dir, 'auth.json'), 100, 100);
    writeFileSync(
      join(dir, '.haive-cred/auth.json'),
      JSON.stringify({ tokens: { access_token: f.rotated } }),
    );
    utimesSync(join(dir, '.haive-cred/auth.json'), 200, 200);
    if (path === 'retention') {
      const run = vi.spyOn(f.runner, 'run').mockResolvedValueOnce({
        exitCode: 125,
        stdout: '',
        stderr: 'transient mirror failure',
        durationMs: 0,
        timedOut: false,
      });
      expect(await f.reap()).toBe(0);
      expect(f.dirs.has(f.taskVol)).toBe(true);
      f.unchanged();
      run.mockRestore();
    }
    expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
      retainTaskCopy: false,
    });
    expect(readFileSync(join(f.dirs.get(f.userVol)!, 'auth.json'), 'utf8')).toContain(f.rotated);
    expect(await f.reap()).toBe(1);
  },
);

it('never mirrors or syncs shared Codex credentials past a broader destination label', async () => {
  const f = fixture();
  const dir = f.dirs.get(f.taskVol)!;
  mkdirSync(join(dir, '.haive-cred'));
  writeFileSync(
    join(dir, '.haive-cred/auth.json'),
    JSON.stringify({ tokens: { access_token: f.rotated } }),
  );
  utimesSync(join(dir, '.haive-cred/auth.json'), 300, 300);
  const label = f.runner.volumeLabel!.bind(f.runner);
  f.runner.volumeLabel = async (name, key) =>
    key === 'haive.login-destinations'
      ? JSON.stringify(
          name === f.taskVol
            ? ['https://api.openai.com']
            : ['https://api.openai.com', 'https://gateway.invalid'],
        )
      : label(name, key);
  const run = vi.spyOn(f.runner, 'run');
  await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner);
  expect(run).not.toHaveBeenCalled();
  f.unchanged();
});
it('E6 successful unresolved mirror precedes the root credential read', async () => {
  const f = fixture();
  await deleteLastLedgerProvider(f);
  const dir = f.dirs.get(f.taskVol)!;
  mkdirSync(join(dir, '.haive-cred'));
  rmSync(join(dir, 'auth.json'));
  writeFileSync(
    join(dir, '.haive-cred/auth.json'),
    JSON.stringify({ tokens: { access_token: f.rotated } }),
  );
  const run = f.runner.run.bind(f.runner);
  const calls: string[] = [];
  vi.spyOn(f.runner, 'run').mockImplementation(async (opts) => {
    calls.push(opts.cmd[2]!);
    return run(opts);
  });
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: true,
  });
  expect(calls[0]).toContain('.auth-mirror-XXXXXX');
  expect(calls.length).toBeGreaterThan(1);
  expect(readFileSync(join(dir, 'auth.json'), 'utf8')).toContain(f.rotated);
  f.unchanged();
});

it('T994.5 rejects a Codex account swap during teardown, even after the initial read', async () => {
  const f = fixture();
  const user = join(f.dirs.get(f.userVol)!, 'auth.json');
  const task = join(f.dirs.get(f.taskVol)!, 'auth.json');
  const account = randomUUID();
  const auth = (id: string, token: string) =>
    JSON.stringify({ tokens: { access_token: token, account_id: id } });
  writeFileSync(user, auth(account, f.prior));
  utimesSync(user, 100, 100);
  writeFileSync(task, auth(account, f.rotated));
  const run = f.runner.run;
  f.runner.run = async (opts) => {
    if (opts.mounts?.length === 2) writeFileSync(task, auth(randomUUID(), f.rotated));
    return run(opts);
  };
  expect(await syncRefreshedAuthToUserVolumes(f.db, f.taskId, f.runner)).toEqual({
    retainTaskCopy: false,
  });
  f.unchanged();
  expect(logs.warn).toHaveBeenCalled();
  expect(JSON.stringify(logs.warn.mock.calls).includes(f.rotated)).toBe(false);
});

it.each(['bytes', 'depth'])(
  'T994.27 refuses a Codex task root over the %s limit at teardown',
  async (limit) => {
    const f = fixture();
    const extra = limit === 'bytes' ? 'x'.repeat(512) : [[[[0]]]];
    writeFileSync(
      join(f.dirs.get(f.taskVol)!, 'auth.json'),
      JSON.stringify({ tokens: { access_token: f.rotated }, extra }),
    );
    const result = await syncProviderAuthBack(
      f.taskId,
      f.provider,
      f.db,
      f.runner,
      30000,
      undefined,
      true,
      { maxAuthBytes: 512, maxAuthDepth: 4 },
    );
    expect(result).toBe(false);
    f.unchanged();
    expect(f.events).toEqual([]);
  },
);

it.each(['bytes', 'depth'])(
  'T994.27 checks %s again on a replacement at copy time',
  async (limit) => {
    const f = fixture();
    const run = f.runner.run;
    f.runner.run = async (opts) => {
      if (opts.mounts?.length === 2) {
        const extra = limit === 'bytes' ? 'x'.repeat(512) : [[[[0]]]];
        writeFileSync(
          join(f.dirs.get(f.taskVol)!, 'auth.json'),
          JSON.stringify({ tokens: { access_token: f.rotated }, extra }),
        );
      }
      return run(opts);
    };
    const outcome = { retry: false };
    expect(
      await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner, 30000, outcome, true, {
        maxAuthBytes: 512,
        maxAuthDepth: 4,
      }),
    ).toBe(false);
    expect(f.events).toEqual(['copy']);
    expect(outcome.retry).toBe(false);
    f.unchanged();
  },
);

it.each([
  ['access_token', 'changed'],
  ['id_token', 'changed'],
  ['access_token', 'added'],
  ['id_token', 'removed'],
  ['access_token', 'malformed copy'],
  ['id_token', 'malformed login'],
  ['both', 'matching'],
] as const)(
  'T994b D2 compares %s account claims with unchanged account_id (%s)',
  async (field, change) => {
    const f = fixture();
    const id = randomUUID();
    const other = randomUUID();
    function auth(side: 'copy' | 'login') {
      const tokens = { account_id: id, access_token: codexJwt(id), id_token: codexJwt(id) };
      if (field !== 'both') {
        if (change === 'changed' && side === 'copy') tokens[field] = codexJwt(other);
        if ((change === 'added' && side === 'login') || (change === 'removed' && side === 'copy'))
          tokens[field] = codexJwt();
        if (change === 'malformed ' + side)
          tokens[field] = tokens[field]
            .split('.')
            .map((part, i) => (i === 1 ? Buffer.from('{').toString('base64url') : part))
            .join('.');
      }
      return tokens;
    }
    const login = auth('login');
    const copy = auth('copy');
    const file = join(f.dirs.get(f.userVol)!, 'auth.json');
    writeFileSync(file, JSON.stringify({ tokens: login }));
    utimesSync(file, 100, 100);
    writeFileSync(join(f.dirs.get(f.taskVol)!, 'auth.json'), JSON.stringify({ tokens: copy }));
    const published = await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner);
    expect(f.events).toEqual(['copy']);
    expect(published).toBe(change === 'matching');
    const expected = change === 'matching' ? copy : login;
    expect(readFileSync(file, 'utf8') === JSON.stringify({ tokens: expected })).toBe(true);
    const output = JSON.stringify([
      logs.warn.mock.calls,
      logs.error.mock.calls,
      logs.info.mock.calls,
    ]);
    for (const value of [...Object.values(login), ...Object.values(copy), other])
      expect(output.includes(value)).toBe(false);
  },
);

it('T994b D7 warns once when repeated harvests refuse a changed Codex account', async () => {
  const f = fixture();
  const task = join(f.dirs.get(f.taskVol)!, 'auth.json');
  writeFileSync(
    task,
    JSON.stringify({ tokens: { access_token: f.rotated, account_id: randomUUID() } }),
  );
  await harvest(f);
  await harvest(f);
  expect(f.events).toEqual(['copy', 'copy']);
  f.unchanged();
  expect(logs.warn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ taskVol: f.taskVol, reason: 'codex_account_changed' }),
    'Codex publication refused',
  );
});

it('T994b keeps a newer permanent login written between the snapshot check and rename', async () => {
  const f = fixture();
  const login = join(f.dirs.get(f.userVol)!, 'auth.json');
  writeFileSync(join(f.root, 'bin/chown'), `#!/bin/sh\ntouch "${login}"\n`, { mode: 0o755 });
  expect(await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner)).toBe(false);
  expect(f.events).toEqual(['copy']);
  f.unchanged();
});

it.each(['missing', 'already published'])(
  'permits teardown under a terminal claim with %s task credentials',
  async (kind) => {
    const f = fixture();
    f.fake.insert(schema.codexTerminalAuth, {
      id: randomUUID(),
      scope: f.userVol,
      state: 'active',
    });
    const taskFile = join(f.dirs.get(f.taskVol)!, 'auth.json');
    if (kind === 'missing') rmSync(taskFile);
    else writeFileSync(taskFile, readFileSync(join(f.dirs.get(f.userVol)!, 'auth.json')));
    const outcome = { retry: false };
    expect(await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner, 30_000, outcome)).toBe(
      false,
    );
    expect(outcome.retry).toBe(false);
    expect(f.events).toEqual([]);
  },
);

it('retains an owed task rotation without publishing through an active terminal claim', async () => {
  const f = fixture();
  f.fake.insert(schema.codexTerminalAuth, { id: randomUUID(), scope: f.userVol, state: 'active' });
  const outcome = { retry: false };
  expect(await syncProviderAuthBack(f.taskId, f.provider, f.db, f.runner, 30_000, outcome)).toBe(
    false,
  );
  expect(outcome.retry).toBe(true);
  expect(f.events).toEqual([]);
  f.unchanged();
});
