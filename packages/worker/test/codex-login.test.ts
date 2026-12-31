import { codexJwt } from './support/codex-jwt.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { runInSandbox } from '../src/sandbox/sandbox-runner.js';
import { resolveTaskAuthMounts } from '../src/sandbox/task-auth-volume.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';
import * as credentials from '../src/sandbox/codex-credentials.js';

import { SANDBOX_CORE_IMAGE } from '../src/sandbox/image-composer.js';
import { cliAuthTaskVolumeName } from '@haive/shared';
import { cliAuthScope } from '@haive/shared/cli-auth-state';
import { codexLoginForRun, syncProviderAuthBack } from '../src/sandbox/task-auth-volume.js';
import * as locks from '../src/sandbox/cli-auth-lock.js';

const logged = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('@haive/shared', async (original) => {
  const real = await original<typeof import('@haive/shared')>();
  return { ...real, logger: Object.assign(Object.create(real.logger), { child: () => logged }) };
});

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function token(seconds: number) {
  return JSON.stringify({
    tokens: {
      access_token: codexJwt(undefined, Math.floor(Date.now() / 1000) + seconds),
      refresh_token: randomBytes(18).toString('base64url'),
    },
  });
}

function fixture(seconds = 600) {
  const base = mkdtempSync(join(tmpdir(), 'codex-login-'));
  dirs.push(base);
  const login = join(base, 'login');
  mkdirSync(login);
  const initial = token(seconds),
    fresh = token(7200);
  const auth = (dir: string) => join(dir, 'auth.json');
  writeFileSync(auth(login), initial);
  utimesSync(auth(login), 100, 100);
  writeFileSync(join(base, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(base, 'runuser'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(
    join(base, 'codex'),
    `#!/bin/sh
set -eu
flock -n "$ROOT/.auth-mirror.lock" true && exit 81
echo "$2" >> "$BASE/calls"
cat "$BASE/fresh" > "\${CODEX_HOME:-$ROOT}/auth.json"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(base, 'fresh'), fresh);
  writeFileSync(join(base, 'calls'), '');
  const active = new Set<string>();
  const markers = () => readdirSync(login).filter((n) => n.startsWith('.haive-codex-run-'));
  const calls: DockerRunOpts[] = [];
  const roots = new Map<string, string>();
  function task() {
    const taskId = randomUUID(),
      invocationId = randomUUID();
    const root = join(base, taskId);
    roots.set(cliAuthTaskVolumeName(taskId, 'codex', 0), root);
    mkdirSync(root);
    const shared = join(root, '.haive-cred');
    mkdirSync(shared);
    for (const dir of [root, shared]) {
      writeFileSync(auth(dir), initial);
      utimesSync(auth(dir), 100, 100);
    }
    if (process.getuid?.() === 0)
      expect(spawnSync('chown', ['-R', '1000:1000', base]).status).toBe(0);
    const gate: credentials.CodexLogin = {
      taskId,
      invocationId,
      withLock: async (run) => run({ volume: 'permanent', active: [...active] }),
    };
    const mounts = resolveTaskAuthMounts('codex', taskId);
    mounts[0]!.codexLogin = gate;
    const starts: boolean[] = [];
    const docker = {
      volumeExists: async () => true,
      run: async (opts: DockerRunOpts) => {
        calls.push(opts);
        const ok = { exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 0 };
        if (opts.user === 'node') {
          expect(opts.mounts?.some((m) => m.source === 'permanent')).toBe(false);
          starts.push(existsSync(auth(shared)) && readFileSync(auth(shared), 'utf8') === fresh);
          return ok;
        }
        let body = opts.cmd[2]!;
        for (const m of opts.mounts!) {
          const path = roots.get(m.source) ?? login;
          body = body
            .replaceAll("'" + m.target + "'", "'" + path + "'")
            .replaceAll(m.target + '/', m.target === '/auth' ? '/auth/' : root + '/');
        }
        return promisify(execFile)('sh', ['-c', body], {
          timeout: 3000,
          env: { PATH: base + ':' + process.env.PATH, ROOT: root, BASE: base, LOGIN: login },
        }).then(
          ({ stdout, stderr }) => ({ ...ok, stdout, stderr }),
          (err) => ({ ...ok, exitCode: err.code, stdout: err.stdout, stderr: err.stderr }),
        );
      },
    } as unknown as DockerRunner;
    const dispatch = (beforeRun?: () => Promise<boolean>, timeoutMs = 900_000) =>
      runInSandbox(
        { command: 'codex', args: [], timeoutMs, beforeRun },
        { image: 'test-image', extraMounts: mounts, docker, invocationId },
      );
    return {
      invocationId,
      taskId,
      root,
      dispatch,
      docker,
      mounts,
      starts,
      rotate: () => writeFileSync(auth(shared), fresh),
    };
  }
  return {
    login,
    roots,
    task,
    active,
    markers,
    calls,
    rotated: () => readFileSync(auth(login), 'utf8') === fresh,
    commands: () => readFileSync(join(base, 'calls'), 'utf8'),
  };
}

it('S serializes different tasks of one login before create and publishes an in-run rotation at release', async () => {
  const f = fixture(),
    a = f.task(),
    b = f.task();
  const live = () =>
    credentials.liveCodexClaims(
      [{ id: a.invocationId, endedAt: null, supersededAt: null }],
      async () => [],
    );
  await a.dispatch(async () => {
    expect(await live()).toEqual([a.invocationId]);
    f.active.add(a.invocationId);
    await expect(b.dispatch()).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    a.rotate();
    return true;
  });
  expect(await live()).toEqual([]);
  expect(f.rotated()).toBe(true);
  await b.dispatch();
  expect(b.starts).toEqual([true]);
});
it('S carries refresh to a previously seeded task before its next decision', async () => {
  const f = fixture(-1),
    a = f.task(),
    b = f.task();
  await a.dispatch();
  expect(f.rotated()).toBe(true);
  await b.dispatch();
  expect(b.starts).toEqual([true]);
  expect(f.commands()).toBe('list\n');
});
it('S reseeds a stale task even when a permanent rotation ties its mtime', async () => {
  const f = fixture(-1),
    a = f.task(),
    b = f.task();
  await a.dispatch();
  utimesSync(join(f.login, 'auth.json'), 100, 100);
  await b.dispatch();
  expect(f.commands()).toBe('list\n');
  expect(b.starts).toEqual([true]);
});
// A signed-out subscription must reach the run, whose login-required failure offers the login,
// and its release must not report a publication it never owed.
it.each(['unscoped', 'per-login'])(
  'admits and releases a %s subscription whose login holds no auth.json yet',
  async (kind) => {
    const f = kind === 'per-login' ? guarded() : fixture(),
      a = f.task();
    rmSync(join(f.login, 'auth.json'));
    rmSync(join(a.root, '.haive-cred', 'auth.json'), { force: true });
    rmSync(join(a.root, 'auth.json'), { force: true });
    // A signed-out `codex` call writes no login, so nothing exists to publish afterwards.
    writeFileSync(
      join(dirname(f.login), 'codex'),
      `#!/bin/sh
set -eu
flock -n "$ROOT/.auth-mirror.lock" true && exit 81
echo "$2" >> "$BASE/calls"
`,
      { mode: 0o755 },
    );
    expect(existsSync(join(a.root, 'auth.json'))).toBe(false);
    logged.warn.mockClear();
    await a.dispatch();
    expect(logged.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/publication still owed/i),
    );
  },
);

it('S uses only login then task lock order, including admission and release', async () => {
  const f = fixture(),
    a = f.task();
  await a.dispatch();
  const scripts = f.calls.filter((c) => c.user === 'root').map((c) => c.cmd[2]!);
  expect(scripts.filter((s) => s.includes('exec 8>>'))).toHaveLength(2);
  for (const s of scripts) {
    if (!s.includes('exec 8>>')) {
      expect(s).toMatch(/flock .* 9\b/);
      continue;
    }
    expect(s).toMatch(/flock .* 8\b[^]*flock .* 9\b/);
    expect(s).not.toMatch(/flock .* 9\b[^]*flock .* 8\b/);
  }
});

it('S verifies the current provider and both labels under the same advisory lock as harvest', async () => {
  const { codexLoginForRun } = await import('../src/sandbox/task-auth-volume.js');
  const locks = await import('../src/sandbox/cli-auth-lock.js');
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const release = Object.assign(
    vi.fn(async () => {}),
    { assertHeld: vi.fn(async () => {}) },
  );
  const lock = vi.spyOn(locks, 'waitForCliAuthLock').mockResolvedValue(release);
  const provider = {
    id: randomUUID(),
    userId: randomUUID(),
    name: 'codex',
    isolateAuth: false,
    authMode: 'subscription',
  } as const;
  const volume = cliAuthScope(provider);
  let source = volume;
  const db = {
    select: () => ({ from: () => ({ where: () => [] }) }),
    selectDistinct: () => ({ from: () => ({ where: async () => [{ providerId: provider.id }] }) }),
    query: {
      codexTerminalAuth: { findFirst: async () => undefined },
      cliProviders: { findFirst: async () => provider },
      cliInvocations: { findMany: async () => [] },
    },
  } as unknown as import('@haive/database').Database;
  const docker = {
    run: async () => ({ exitCode: 0, stdout: '' }),
    volumeExists: async () => true,
    volumeLabel: async (_: string, key: string) =>
      key === 'haive.auth-source'
        ? JSON.stringify({ ...provider, userVolume: source, version: 1 })
        : null,
  } as unknown as DockerRunner;
  const login = codexLoginForRun(db, provider, randomUUID(), randomUUID(), docker);
  const run = vi.fn(async (scope?: credentials.CodexScope) => {
    expect(lock).toHaveBeenCalledWith(db, volume, 15_000);
    expect(release.assertHeld).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledTimes(2);
    expect(scope?.volume).toBe(volume);
  });
  try {
    await login.withLock(run, 'refresh');
    source = 'elsewhere';
    await expect(login.withLock(run, 'refresh')).rejects.toThrow('cli_auth_probe_unknown');
    expect(run).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledTimes(3);
  } finally {
    lock.mockRestore();
  }
});
it('D2 replaces its own orphan and labels every helper', async () => {
  const f = fixture(),
    a = f.task();
  f.active.add(a.invocationId);
  writeFileSync(
    join(f.login, '.haive-codex-run-' + a.invocationId + '-' + (Date.now() + 999999)),
    '',
  );
  await a.dispatch(async () => {
    expect(f.markers()).toHaveLength(1);
    expect(f.markers()[0]).toContain(a.invocationId);
    return true;
  });
  expect(f.markers()).toEqual([]);
  for (const c of f.calls.filter((c) => c.user === 'root'))
    expect(c.labels).toMatchObject({
      'haive.credential-helper': a.taskId,
      'haive.credential-invocation': a.invocationId,
    });
});
it.each(['ended', 'superseded', 'gone', 'unknown'] as const)(
  'D2 checks %s holder against the ledger and container',
  async (state) => {
    const id = randomUUID();
    const row = {
      id,
      endedAt: state === 'ended' ? new Date() : null,
      supersededAt: state === 'superseded' ? new Date() : null,
    };
    const active = await credentials.liveCodexClaims([row], async () =>
      state === 'unknown' ? null : state === 'gone' ? [] : ['container'],
    );
    expect(active).toEqual(state === 'unknown' ? [id] : []);
    const f = fixture(),
      a = f.task();
    writeFileSync(join(f.login, '.haive-codex-run-' + id + '-' + (Date.now() + 999999)), '');
    active.forEach((s) => f.active.add(s));
    if (state === 'unknown')
      await expect(a.dispatch()).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    else await a.dispatch();
    expect(f.markers()).toHaveLength(active.length);
  },
);
it.each(['refused', 'threw'])('D7 drops the actual claim when create was %s', async (mode) => {
  const f = fixture(),
    a = f.task();
  const seen: string[] = [];
  const run = a.docker.run;
  vi.spyOn(a.docker, 'run').mockImplementation(async (o) => {
    if (o.user === 'node') throw Error('agent creation failed');
    return run(o);
  });
  const result = a.dispatch(async () => {
    seen.push(...f.markers());
    return mode === 'threw';
  });
  if (mode === 'threw') await expect(result).rejects.toThrow('agent creation failed');
  else await result;
  expect(seen).toHaveLength(1);
  expect(f.markers()).toEqual([]);
});
it('S carries and releases even when Stop races a successful refresh', async () => {
  const f = fixture(-1),
    a = f.task();
  const controller = new AbortController();
  const run = a.docker.run;
  vi.spyOn(a.docker, 'run').mockImplementation(async (o) => {
    const result = await run(o);
    if (o.image === 'test-image') {
      expect(o.signal).toBeUndefined();
      controller.abort();
    }
    return result;
  });
  await expect(
    runInSandbox(
      { command: 'codex', args: [], signal: controller.signal },
      {
        image: 'test-image',
        extraMounts: a.mounts,
        docker: a.docker,
        invocationId: a.invocationId,
      },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.rotated()).toBe(true);
  expect(f.markers()).toEqual([]);
  expect(a.starts).toEqual([]);
});
it('D3 never blocks a pickup on the login or task flock', async () => {
  const f = fixture(),
    a = f.task();
  await a.dispatch();
  expect(f.calls[0]!.cmd[2]!.match(/flock .*?-n .*? [89]\b/g)).toHaveLength(2);
});

it.each(['login', 'task'])(
  'D3 an occupied %s lock defers launch without a marker',
  async (which) => {
    const f = fixture(),
      a = f.task();
    const lock = join(which === 'login' ? f.login : a.root, '.auth-mirror.lock');
    // Run each contender inside an independent flock holder.
    const opts: DockerRunOpts[] = [];
    vi.spyOn(a.docker, 'run').mockImplementation(async (o) => {
      opts.push(o);
      const script = o.cmd[2]!.replaceAll("'/auth'", "'" + a.root + "'")
        .replaceAll('/home/node/.codex', a.root)
        .replaceAll('/root/haive-login', f.login);
      const code = await promisify(execFile)('flock', [lock, 'sh', '-c', script], {
        timeout: 2000,
      }).then(
        () => 0,
        (e) => e.code,
      );
      return { durationMs: 0, exitCode: code, timedOut: false, stdout: '', stderr: '' };
    });
    await expect(a.dispatch()).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    expect(opts).toHaveLength(1);
    expect(f.markers()).toEqual([]);
  },
);
it('D5 covers sequential steps and synthesis with one full-budget claim', async () => {
  const f = fixture(),
    a = f.task(),
    b = f.task();
  f.active.add(a.invocationId);
  await credentials.withCodexSequence(a.mounts, 3, 200_000, async () => {
    for (let i = 0; i < 3; i++) {
      await a.dispatch(undefined, 200_000);
      expect(f.markers()).toHaveLength(1);
      expect(Number(f.markers()[0]!.split('-').at(-1))).toBeGreaterThan(Date.now() + 600_000);
      await expect(b.dispatch()).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    }
  });
  expect(a.starts).toHaveLength(3);
  expect(
    f.calls.filter(
      (c) => c.user === 'root' && c.labels?.['haive.credential-invocation'] === a.invocationId,
    ),
  ).toHaveLength(2);
  expect(f.markers()).toEqual([]);
});

function guarded(mode: 'api_key' | 'subscription' = 'subscription', legacy = false, seconds = 600) {
  const f = fixture(seconds);
  const provider = {
    id: randomUUID(),
    userId: randomUUID(),
    name: 'codex',
    authMode: mode,
    isolateAuth: false,
  } as const;
  const volume = cliAuthScope(provider);
  let held = false,
    busy = false;
  const acquire = vi.spyOn(locks, 'waitForCliAuthLock').mockImplementation(async () => {
    if (busy || held) return null;
    held = true;
    return Object.assign(
      async () => {
        held = false;
      },
      {
        assertHeld: async () => {
          expect(held).toBe(true);
        },
      },
    );
  });
  const db = {
    select: () => ({ from: () => ({ where: () => [] }) }),
    selectDistinct: () => ({ from: () => ({ where: async () => [{ providerId: provider.id }] }) }),
    query: {
      codexTerminalAuth: { findFirst: async () => undefined },
      cliProviders: { findFirst: async () => provider },
      cliInvocations: { findMany: async () => [] },
      tasks: { findFirst: async () => undefined },
    },
  } as unknown as import('@haive/database').Database;
  function task() {
    const t = f.task();
    t.docker.volumeExists = async (name) => name === volume || f.roots.has(name);
    t.docker.volumeLabel = async (name, key) => {
      if (key === 'haive.auth-source')
        return legacy ? null : JSON.stringify({ ...provider, userVolume: volume, version: 1 });
      if (mode === 'api_key' && name !== volume)
        return JSON.stringify(['https://api.openai.com', 'https://gateway.invalid']);
      return null;
    };
    t.mounts[0]!.codexLogin = codexLoginForRun(db, provider, t.taskId, t.invocationId, t.docker);
    return t;
  }
  return {
    ...f,
    task,
    acquire,
    db,
    provider,
    held: () => held,
    block: (value: boolean) => {
      busy = value;
    },
  };
}

it.each(['pickup', 'release', 'harvest', 'gone'])(
  'R2.1 recovers an owed release on %s',
  async (path) => {
    const f = guarded(),
      a = f.task(),
      b = f.task();
    await a.dispatch(async () => {
      a.rotate();
      f.block(true);
      return true;
    });
    expect(f.markers()).toHaveLength(1);
    expect(f.rotated()).toBe(false);
    await expect(b.dispatch()).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    expect(b.starts).toEqual([]);
    f.block(false);
    if (path === 'gone') f.roots.delete(a.mounts[0]!.source);
    if (path === 'release')
      await credentials.releaseCodexClaim(b.mounts[0]!, b.docker, b.invocationId);
    else if (path === 'harvest')
      await syncProviderAuthBack(b.taskId, f.provider, f.db, b.docker, 0);
    else
      expect(
        await credentials.codexLoginBusy(
          b.mounts[0]!.source,
          900000,
          b.docker,
          b.mounts[0]!.codexLogin,
        ),
      ).toBe(false);
    expect(f.rotated()).toBe(path !== 'gone');
    expect(f.markers()).toEqual([]);
    await b.dispatch();
    expect(b.starts).toEqual([path !== 'gone']);
    expect(f.acquire.mock.calls.some((c) => c[2] === 60_000)).toBe(true);
  },
);

it('R2.1 refuses a second launch until the owed mirror succeeds', async () => {
  const f = guarded(),
    a = f.task(),
    b = f.task();
  await a.dispatch(async () => {
    a.rotate();
    f.block(true);
    return true;
  });
  f.block(false);
  const run = b.docker.run;
  const spy = vi
    .spyOn(b.docker, 'run')
    .mockImplementation(async (o) =>
      o.mounts?.some((m) => m.source === a.mounts[0]!.source)
        ? { exitCode: 93, timedOut: false, stdout: '', stderr: '', durationMs: 0 }
        : run(o),
    );
  await expect(b.dispatch()).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
  expect(b.starts).toEqual([]);
  expect(f.markers()).toHaveLength(1);
  spy.mockRestore();
  await b.dispatch();
  expect(b.starts).toEqual([true]);
});
it('R2.2 uses a gateway key with an existing unlabelled key volume without login work', async () => {
  const f = guarded('api_key'),
    a = f.task();
  expect(
    await credentials.codexLoginBusy(
      a.mounts[0]!.source,
      900000,
      a.docker,
      a.mounts[0]!.codexLogin,
    ),
  ).toBe(false);
  await a.dispatch();
  expect(a.starts).toHaveLength(1);
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.calls.filter((c) => c.user === 'root')).toHaveLength(0);
  expect(
    f.calls.flatMap((c) => c.mounts ?? []).every((m) => m.source !== cliAuthScope(f.provider)),
  ).toBe(true);
});
it('R2.4 waits briefly for the login and runs far helpers outside the advisory lock', async () => {
  const f = guarded(),
    a = f.task();
  const run = a.docker.run,
    states: boolean[] = [];
  vi.spyOn(a.docker, 'run').mockImplementation(async (o) => {
    if (o.guardCreate)
      await o.guardCreate(async () => {
        expect(f.held()).toBe(true);
        return { exitCode: 0, durationMs: 0, stdout: '', stderr: '', timedOut: false };
      });
    states.push(f.held());
    return run(o);
  });
  await credentials.codexLoginBusy(a.mounts[0]!.source, 120000, a.docker, a.mounts[0]!.codexLogin);
  await a.dispatch(undefined, 120000);
  expect(states).not.toContain(true);
  expect(f.acquire.mock.calls[0]?.[2]).toBe(15000);
});
it('R2.5 isolates refresh from the permanent login and publishes with core', async () => {
  const f = fixture(-1),
    a = f.task();
  await a.dispatch();
  const helpers = f.calls.filter((c) => c.user === 'root');
  const cli = helpers.find((c) => c.image === 'test-image')!;
  expect(cli.mounts?.map((m) => m.source)).toEqual([a.mounts[0]!.source]);
  const permanent = helpers.filter((c) => c.mounts?.some((m) => m.source === 'permanent'));
  expect(permanent.length).toBeGreaterThan(0);
  for (const c of permanent) expect(c.image).toBe(SANDBOX_CORE_IMAGE);
  expect(f.rotated()).toBe(true);
});
it('R2.6 keeps a claim live after create when Docker no longer lists the agent', async () => {
  const f = fixture(),
    a = f.task();
  const run = a.docker.run;
  vi.spyOn(a.docker, 'run').mockImplementation(async (o) => {
    const result = await run(o);
    if (o.user === 'node') {
      await o.guardCreate!(async () => result);
      expect(
        await credentials.liveCodexClaims(
          [{ id: a.invocationId, endedAt: null, supersededAt: null }],
          async () => [],
        ),
      ).toEqual([a.invocationId]);
    }
    return result;
  });
  await runInSandbox(
    { command: 'codex', args: [], createFence: async (create) => create() },
    { image: 'test-image', extraMounts: a.mounts, docker: a.docker, invocationId: a.invocationId },
  );
});
it('R2.7 keeps credential helpers out of agent and task sweeps', async () => {
  const f = fixture(-1),
    a = f.task();
  await a.dispatch();
  for (const c of f.calls.filter((c) => c.user === 'root')) {
    expect(c.labels?.['haive.credential-helper']).toBe(a.taskId);
    expect(c.labels?.['haive.task.id']).toBeUndefined();
    expect(c.labels?.['haive.invocation.id']).toBeUndefined();
  }
});

it('R2.7 aborts a pending login wait before any helper starts', async () => {
  const f = guarded(),
    a = f.task(),
    b = f.task();
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const first = a.mounts[0]!.codexLogin!.withLock(async () => {
    started.resolve();
    await finish.promise;
  }, 'check');
  try {
    await started.promise;
    const stop = new AbortController();
    const before = f.calls.length;
    const second = b.mounts[0]!.codexLogin!.withLock(
      async () => {
        throw Error('entered');
      },
      'refresh',
      stop.signal,
    );
    stop.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.calls).toHaveLength(before);
  } finally {
    finish.resolve();
    await first;
  }
});
it('R2.8 runs an unverifiable pre-label copy without syncing it back', async () => {
  const f = guarded('subscription', true),
    a = f.task();
  await a.dispatch(async () => {
    a.rotate();
    return true;
  });
  expect(a.starts).toHaveLength(1);
  expect(f.rotated()).toBe(false);
  expect(
    f.calls.some(
      (c) => c.mounts?.length === 2 && c.mounts.some((m) => m.source === cliAuthScope(f.provider)),
    ),
  ).toBe(false);
});

it.each(['unparsable', 'deleted provider', 'invalid login'])(
  'T994.10 R3.1 clears the %s copy and publishes the next marker before admission',
  async (reason) => {
    const f = guarded(),
      bad = f.task(),
      good = f.task(),
      next = f.task();
    const ids = [randomUUID(), randomUUID()].sort();
    for (const [i, task] of [bad, good].entries()) {
      writeFileSync(join(f.login, `.haive-codex-run-${ids[i]}-owed-${task.taskId}-1`), '');
    }
    good.rotate();
    const path = join(bad.root, '.haive-cred', 'auth.json');
    const copy = reason === 'unparsable' ? '{' : reason === 'invalid login' ? '{}' : token(3000);
    writeFileSync(path, copy);
    utimesSync(path, 2_000_000_000, 2_000_000_000);
    if (reason === 'deleted provider')
      vi.spyOn(f.db.query.cliProviders, 'findFirst').mockResolvedValueOnce(undefined);
    logged.error.mockClear();
    expect(
      await credentials.codexLoginWait(
        next.mounts[0]!.source,
        900000,
        next.docker,
        next.mounts[0]!.codexLogin,
      ),
    ).toBe(false);
    expect(f.markers()).toEqual([]);
    expect(f.rotated()).toBe(true);
    if (reason === 'deleted provider') expect(readFileSync(path, 'utf8') === copy).toBe(true);
    else {
      await bad.dispatch();
      expect(bad.starts).toEqual([true]);
    }
    expect(logged.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: bad.taskId, reason: expect.any(String) }),
      expect.any(String),
    );
    await next.dispatch();
    expect(next.starts).toEqual([true]);
  },
);

// A fault that says nothing about the copy must never clear its marker: the next run would be
// admitted on the spent refresh token while the rotation sits unpublished in the task copy.
it.each(['database fault', 'mirror timeout', 'killed parse'])(
  'R3.5 keeps the owed marker on a %s and holds the next run',
  async (fault) => {
    const f = guarded(),
      owing = f.task(),
      next = f.task();
    writeFileSync(join(f.login, `.haive-codex-run-${randomUUID()}-owed-${owing.taskId}-1`), '');
    owing.rotate();
    if (fault === 'database fault')
      vi.spyOn(f.db.query.cliProviders, 'findFirst').mockRejectedValueOnce(new Error('db down'));
    else {
      const run = next.docker.run.bind(next.docker);
      let calls = 0;
      vi.spyOn(next.docker, 'run').mockImplementation(async (spec) => {
        // The first helper lists the markers; the second publishes the owed copy.
        if (++calls !== 2) return run(spec);
        return fault === 'mirror timeout'
          ? { exitCode: 124, timedOut: true, stdout: '', stderr: '', durationMs: 0 }
          : { exitCode: 92, timedOut: false, stdout: '', stderr: '', durationMs: 0 };
      });
    }
    logged.error.mockClear();
    expect(
      await credentials.codexLoginWait(
        next.mounts[0]!.source,
        900000,
        next.docker,
        next.mounts[0]!.codexLogin,
      ),
    ).not.toBe(false);
    expect(f.markers()).toHaveLength(1);
    expect(f.rotated()).toBe(false);
    expect(logged.error).not.toHaveBeenCalled();
  },
);

// A read fault on the snapshot says nothing about the copy either. Only a parse of bytes that
// were read is a verdict on them.
it('R3.6 keeps the owed marker when the publication cannot read its snapshot', async () => {
  const f = guarded(),
    owing = f.task(),
    next = f.task();
  writeFileSync(join(f.login, `.haive-codex-run-${randomUUID()}-owed-${owing.taskId}-1`), '');
  owing.rotate();
  // The token check reads a directory in place of the snapshot: EISDIR, a read fault.
  writeFileSync(
    join(dirname(f.login), 'node'),
    `#!/bin/sh
if [ "$#" = 3 ] && [ "$1" = -e ]; then exec ${JSON.stringify(process.execPath)} "$1" "$2" "$BASE"; fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
    { mode: 0o755 },
  );
  logged.error.mockClear();
  expect(
    await credentials.codexLoginWait(
      next.mounts[0]!.source,
      900000,
      next.docker,
      next.mounts[0]!.codexLogin,
    ),
  ).not.toBe(false);
  expect(f.markers()).toHaveLength(1);
  expect(f.rotated()).toBe(false);
  expect(logged.error).not.toHaveBeenCalled();
});

it('R3.3 admits pickup with one warning when the drain list fails', async () => {
  const f = guarded(),
    a = f.task();
  vi.spyOn(a.docker, 'run').mockResolvedValueOnce({
    exitCode: 125,
    timedOut: false,
    stdout: '',
    stderr: '',
    durationMs: 0,
  });
  logged.warn.mockClear();
  expect(
    await credentials.codexLoginWait(
      a.mounts[0]!.source,
      900000,
      a.docker,
      a.mounts[0]!.codexLogin,
    ),
  ).toBe(false);
  expect(logged.warn).toHaveBeenCalledOnce();
});

it('R3.3 counts a busy drain flock as a busy sync retry', async () => {
  const f = guarded(),
    a = f.task();
  vi.spyOn(a.docker, 'run').mockResolvedValueOnce({
    exitCode: 93,
    timedOut: false,
    stdout: '',
    stderr: '',
    durationMs: 0,
  });
  const outcome = { retry: false, busy: false };
  await syncProviderAuthBack(a.taskId, f.provider, f.db, a.docker, 0, outcome, true);
  expect(outcome).toEqual({ retry: true, busy: true });
});

it('R3.4 leaves an expired pre-label copy for the agent to refresh', async () => {
  const f = guarded('subscription', true),
    a = f.task();
  writeFileSync(join(a.root, '.haive-cred', 'auth.json'), token(-1));
  await a.dispatch();
  expect(a.starts).toEqual([false]);
  expect(f.commands()).toBe('');
  expect(f.calls.filter((c) => c.image === 'test-image' && c.user === 'root')).toEqual([]);
});

it('R3.4 Stop cancels the login check wait', async () => {
  const f = guarded(),
    a = f.task(),
    mount = a.mounts[0]!;
  const stop = new AbortController();
  const watcher = { signal: stop.signal, poll: vi.fn(), stop: vi.fn() };
  const superseded = await import('../src/queues/cli-exec/run-superseded.js');
  vi.spyOn(superseded, 'watchSupersededRun').mockReturnValue(watcher);
  f.acquire.mockImplementationOnce(async (_db, _volume, _ms, signal) => {
    stop.abort();
    signal?.throwIfAborted();
    return null;
  });
  const wait = credentials.codexLoginWait(mount.source, 900000, a.docker, mount.codexLogin);
  await expect(wait).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.acquire.mock.calls[0]?.[3]).toBe(stop.signal);
  expect(watcher.stop).toHaveBeenCalledOnce();
  expect(f.calls).toEqual([]);
});

it.each(['run', 'refresh'])('T994.9 publishes after Stop during %s', async (phase) => {
  const f = guarded('subscription', false, phase === 'refresh' ? -1 : 600),
    a = f.task();
  const controller = new AbortController();
  const run = a.docker.run;
  vi.spyOn(a.docker, 'run').mockImplementation(async (opts) => {
    const result = await run(opts);
    if (phase === 'refresh' && result.stdout.startsWith('rotate ')) {
      a.rotate();
      controller.abort();
    }
    return result;
  });
  const result = runInSandbox(
    {
      command: 'codex',
      args: [],
      signal: controller.signal,
      beforeRun: async () => {
        a.rotate();
        controller.abort();
        return false;
      },
    },
    { image: 'test-image', extraMounts: a.mounts, docker: a.docker, invocationId: a.invocationId },
  );
  if (phase === 'refresh') await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  else await result;
  expect(f.rotated()).toBe(true);
  expect(f.markers()).toEqual([]);
  expect(f.acquire.mock.calls.at(-1)?.[3]).toBeInstanceOf(AbortSignal);
  expect(f.acquire.mock.calls.at(-1)?.[3]).not.toBe(controller.signal);
  expect(f.calls.at(-1)?.signal).toBeInstanceOf(AbortSignal);
  expect(f.calls.at(-1)?.signal).not.toBe(controller.signal);
});

it.each(['exit', 'throw'])(
  'T994.11 defers a failed clear (%s) after draining later markers',
  async (failure) => {
    const f = guarded(),
      good = f.task(),
      next = f.task();
    const ids = [randomUUID(), randomUUID()].sort();
    const gone = `.haive-codex-run-${ids[0]}-owed-${randomUUID()}-1`;
    writeFileSync(join(f.login, gone), '');
    writeFileSync(join(f.login, `.haive-codex-run-${ids[1]}-owed-${good.taskId}-1`), '');
    good.rotate();
    const run = next.docker.run;
    vi.spyOn(next.docker, 'run').mockImplementation(async (opts) => {
      if (!opts.cmd[2]?.includes(gone)) return run(opts);
      if (failure === 'throw') throw new Error('docker failed');
      return { exitCode: 1, timedOut: false, stdout: '', stderr: 'disk error', durationMs: 0 };
    });
    logged.warn.mockClear();
    const mount = next.mounts[0]!;
    expect(
      await credentials.codexLoginWait(mount.source, 900000, next.docker, mount.codexLogin),
    ).toBe('checking');
    expect(f.markers()).toEqual([gone]);
    expect(f.rotated()).toBe(true);
    expect(logged.warn).toHaveBeenCalled();
  },
);

it('T994.12 records the cause when listing markers throws', async () => {
  const f = guarded(),
    a = f.task();
  const err = new Error('docker unavailable');
  vi.spyOn(a.docker, 'run').mockRejectedValueOnce(err);
  logged.warn.mockClear();
  const mount = a.mounts[0]!;
  expect(await credentials.codexLoginWait(mount.source, 900000, a.docker, mount.codexLogin)).toBe(
    false,
  );
  expect(logged.warn).toHaveBeenCalledWith(expect.objectContaining({ err }), expect.any(String));
});

it.each([
  ['node', 137],
  ['node', 1],
  ['node', 3],
  ['flock', 1],
] as const)('T994.14/15 maps %s exit %i to 92 and keeps publication owed', async (tool, status) => {
  const f = guarded(),
    a = f.task();
  a.rotate();
  writeFileSync(join(f.login, `.haive-codex-run-${randomUUID()}-owed-${a.taskId}-1`), '');
  writeFileSync(
    join(dirname(f.login), tool),
    `#!/bin/sh
if [ "$1" = -e ] || [ "\${6:-$5}" = 9 ]; then exit ${status}; fi
exec ${tool === 'node' ? JSON.stringify(process.execPath) : '/usr/bin/flock'} "$@"
`,
    { mode: 0o755 },
  );
  const run = vi.spyOn(a.docker, 'run');
  const mount = a.mounts[0]!;
  const wait = await credentials.codexLoginWait(mount.source, 900000, a.docker, mount.codexLogin);
  expect(await run.mock.results[1]!.value).toMatchObject({ exitCode: 92 });
  expect(wait).toBe('checking');
  expect(f.markers()).toHaveLength(1);
  expect(f.rotated()).toBe(false);
});

it('T994.16 logs helper status and redacts stderr before taking its tail', async () => {
  const f = guarded(),
    a = f.task();
  const secret = randomBytes(410).toString('base64url');
  writeFileSync(join(f.login, `.haive-codex-run-${randomUUID()}-owed-${a.taskId}-1`), '');
  const run = a.docker.run;
  vi.spyOn(a.docker, 'run').mockImplementation(async (opts) => {
    if (opts.mounts?.length !== 2) return run(opts);
    return {
      exitCode: 124,
      timedOut: true,
      stdout: '',
      stderr: `refresh_token="${secret}"\nBearer ${secret}\ndisk error`,
      durationMs: 0,
    };
  });
  logged.warn.mockClear();
  const mount = a.mounts[0]!;
  expect(await credentials.codexLoginWait(mount.source, 900000, a.docker, mount.codexLogin)).toBe(
    'checking',
  );
  expect(logged.warn).toHaveBeenCalledWith(
    expect.objectContaining({
      exitCode: 124,
      timedOut: true,
      stderr: expect.stringContaining('disk error'),
    }),
    expect.stringContaining('marker kept'),
  );
  expect(JSON.stringify(logged.warn.mock.calls)).not.toContain(secret.slice(-32));
});

it.each(['size', 'depth'])(
  'T994.17 refuses a copy over the %s limit and readmits its owner',
  async (limit) => {
    const f = fixture(),
      a = f.task();
    const file = join(a.root, '.haive-cred', 'auth.json');
    const copy = JSON.parse(token(7200));
    copy.extra = limit === 'size' ? 'x'.repeat(512) : [[[[[0]]]]];
    writeFileSync(file, JSON.stringify(copy));
    writeFileSync(join(f.login, `.haive-codex-run-${randomUUID()}-owed-${a.taskId}-1`), '');
    const scope = { volume: 'permanent', maxAuthBytes: 512, maxAuthDepth: 4 };
    logged.error.mockClear();
    expect(
      await credentials.drainCodexPublications(
        scope,
        a.docker,
        async () => a.mounts[0]!.source,
        async () => [],
      ),
    ).toBe(true);
    expect(f.markers()).toEqual([]);
    expect(logged.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'invalid login copy' }),
      expect.any(String),
    );
    await a.dispatch();
    expect(readFileSync(file, 'utf8') === readFileSync(join(f.login, 'auth.json'), 'utf8')).toBe(
      true,
    );
    expect(readFileSync(file, 'utf8') === JSON.stringify(copy)).toBe(false);
  },
);

// Greptile on PR 1795: a size refusal of the live task copy compared the file with itself,
// so a rotation renamed over it after the stat was deleted and the marker cleared unpublished.
it('T994a keeps a rotation renamed over an oversized task copy after its size check', async () => {
  const f = fixture(),
    a = f.task();
  const file = join(a.root, '.haive-cred', 'auth.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(token(7200)), extra: 'x'.repeat(512) }));
  const marker = `.haive-codex-run-${randomUUID()}-owed-${a.taskId}-1`;
  writeFileSync(join(f.login, marker), '');
  // The first stat of the task copy measures the oversized file, then a rotation lands.
  writeFileSync(
    join(dirname(f.login), 'stat'),
    `#!/bin/sh
out=$(PATH="\${PATH#*:}" stat "$@") || exit $?
case "$*" in *.haive-cred/auth.json*)
  if [ ! -e "$BASE/stat-rotated" ]; then
    : > "$BASE/stat-rotated"
    cp "$BASE/fresh" "$ROOT/.haive-cred/.rotation"
    mv -f "$ROOT/.haive-cred/.rotation" "$ROOT/.haive-cred/auth.json"
  fi;;
esac
printf '%s\\n' "$out"
`,
    { mode: 0o755 },
  );
  const scope = { volume: 'permanent', maxAuthBytes: 512, maxAuthDepth: 4 };
  const drain = () =>
    credentials.drainCodexPublications(
      scope,
      a.docker,
      async () => a.mounts[0]!.source,
      async () => [],
    );
  await expect(drain()).rejects.toBeInstanceOf(credentials.CodexLoginBusyError);
  expect(f.markers()).toEqual([marker]);
  expect(existsSync(file)).toBe(true);
  await expect(drain()).resolves.toBe(true);
  expect(f.markers()).toEqual([]);
  expect(f.rotated()).toBe(true);
});

it('T994.17 bounds Codex login reads and ignores escaped strings at the depth limit', async () => {
  expect(credentials.CODEX_AUTH_MAX_BYTES).toBe(256 * 1024);
  expect(credentials.CODEX_AUTH_MAX_DEPTH).toBe(64);
  const f = fixture(),
    a = f.task();
  const raw = JSON.stringify({ ...JSON.parse(token(7200)), extra: '[[["[[[' });
  writeFileSync(join(a.root, '.haive-cred', 'auth.json'), raw);
  writeFileSync(join(f.login, `.haive-codex-run-${randomUUID()}-owed-${a.taskId}-1`), '');
  const scope = { volume: 'permanent', maxAuthBytes: Buffer.byteLength(raw), maxAuthDepth: 2 };
  expect(
    await credentials.drainCodexPublications(
      scope,
      a.docker,
      async () => a.mounts[0]!.source,
      async () => [],
    ),
  ).toBe(true);
  expect(readFileSync(join(f.login, 'auth.json'), 'utf8') === raw).toBe(true);
});

it('T994a D1 keeps publication owed when aborted Docker attach returns zero', async () => {
  const f = fixture(),
    a = f.task();
  a.rotate();
  const marker = `.haive-codex-run-${a.invocationId}-owed-${a.taskId}-1`;
  writeFileSync(join(f.login, marker), '');
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const run = vi.spyOn(a.docker, 'run').mockImplementation(async () => {
    deadline.abort();
    return { exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 };
  });
  logged.warn.mockClear();
  await credentials.releaseCodexClaim(a.mounts[0]!, a.docker, a.invocationId);
  expect(run.mock.calls[0]?.[0].signal).toBe(deadline.signal);
  expect(f.markers()).toEqual([marker]);
  expect(f.rotated()).toBe(false);
  expect(logged.warn).toHaveBeenCalledWith(
    expect.objectContaining({ claim: a.invocationId }),
    expect.stringContaining('publication still owed'),
  );
});

it('T994a D2 gives publication a fresh minute after the lock and drain', async () => {
  const f = guarded(),
    a = f.task();
  a.rotate();
  const deadlines = vi.spyOn(AbortSignal, 'timeout');
  const run = a.docker.run;
  vi.spyOn(a.docker, 'run').mockImplementation(async (opts) => {
    await opts.guardCreate?.(async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: '',
      stderr: '',
      durationMs: 1,
    }));
    return run(opts);
  });
  await credentials.releaseCodexClaim(a.mounts[0]!, a.docker, a.invocationId);
  const [list, publish] = f.calls;
  const minute = deadlines.mock.results
    .filter((_, i) => deadlines.mock.calls[i]![0] === 60_000)
    .map((result) => result.value);
  expect(minute).toContain(list!.signal);
  expect(minute).toContain(publish!.signal);
  expect(publish!.signal).not.toBe(list!.signal);
  expect(publish!.timeoutMs).toBe(60_000);
  expect(f.acquire.mock.calls.at(-1)?.[3]).toBe(publish!.signal);
  expect(f.rotated()).toBe(true);
});

it.each(['mirror', 'clear'])(
  'T994a D2 stops the drain on aborted %s even on exit zero',
  async (phase) => {
    const f = fixture(),
      a = f.task();
    const marker = `.haive-codex-run-${randomUUID()}-owed-${a.taskId}-1`;
    writeFileSync(join(f.login, marker), '');
    const deadline = new AbortController();
    const run = a.docker.run;
    const calls = vi
      .spyOn(a.docker, 'run')
      .mockImplementationOnce(run)
      .mockImplementationOnce(async () => {
        deadline.abort();
        return { exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 };
      });
    await expect(
      credentials.drainCodexPublications(
        { volume: 'permanent', signal: deadline.signal },
        a.docker,
        async () => (phase === 'mirror' ? a.mounts[0]!.source : null),
        async () => [],
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls.mock.calls[1]?.[0].signal).toBe(deadline.signal);
    expect(f.markers()).toEqual([marker]);
  },
);

it.each(['bytes', 'depth'])(
  'T994a D5 checks the Node %s bound without a shell snapshot',
  async (limit) => {
    const f = fixture(),
      a = f.task();
    const raw = JSON.stringify({ ...JSON.parse(token(7200)), extra: [[0]] });
    writeFileSync(join(f.login, 'auth.json'), raw);
    // Check reads the permanent login directly. The extra byte is whitespace so
    // even a reader that truncates at the cap would still parse a valid token.
    const scope = { volume: 'permanent', maxAuthBytes: Buffer.byteLength(raw), maxAuthDepth: 3 };
    const check = () =>
      a.docker.run({
        image: SANDBOX_CORE_IMAGE,
        mounts: [{ source: scope.volume, target: '/auth', readOnly: false }],
        cmd: [
          'sh',
          '-c',
          credentials.codexCredentialScript('check', '/auth', undefined, '', undefined, scope),
        ],
      });
    expect((await check()).exitCode).toBe(0);
    if (limit === 'bytes') writeFileSync(join(f.login, 'auth.json'), raw + ' ');
    else scope.maxAuthDepth = 2;
    expect((await check()).exitCode).toBe(91);
  },
);

it('T994a D5 keeps a rotation newer than the refused publication snapshot', async () => {
  const f = fixture(),
    a = f.task();
  const marker = `.haive-codex-run-${randomUUID()}-owed-${a.taskId}-1`;
  writeFileSync(join(f.login, marker), '');
  const file = join(a.root, '.haive-cred', 'auth.json');
  writeFileSync(file, '{');
  utimesSync(file, 200, 200);
  // Rotate after cp -a captured the invalid copy, just before Node reads it.
  writeFileSync(
    join(dirname(f.login), 'node'),
    `#!/bin/sh
cp "$BASE/fresh" "$ROOT/.haive-cred/auth.json"
exec ${JSON.stringify(process.execPath)} "$@"
`,
    { mode: 0o755 },
  );
  const drain = () =>
    credentials.drainCodexPublications(
      { volume: 'permanent' },
      a.docker,
      async () => a.mounts[0]!.source,
      async () => [],
    );
  await expect(drain()).rejects.toBeInstanceOf(credentials.CodexLoginBusyError);
  expect(f.markers()).toEqual([marker]);
  expect(existsSync(file)).toBe(true);
  expect(f.rotated()).toBe(false);
  await expect(drain()).resolves.toBe(true);
  expect(f.markers()).toEqual([]);
  expect(f.rotated()).toBe(true);
});

it('D6 releases an unadmitted sequential claim and runs its release mirror', async () => {
  const f = guarded('subscription', true),
    a = f.task();
  let beforeRelease = 0;
  await credentials.withCodexSequence(a.mounts, 2, 200_000, async () => {
    await a.dispatch();
    await a.dispatch();
    expect(
      await credentials.liveCodexClaims(
        [{ id: a.invocationId, endedAt: null, supersededAt: null }],
        async () => [],
      ),
    ).toEqual([a.invocationId]);
    beforeRelease = f.calls.length;
  });
  expect(
    await credentials.liveCodexClaims(
      [{ id: a.invocationId, endedAt: null, supersededAt: null }],
      async () => [],
    ),
  ).toEqual([]);
  expect(f.calls.length).toBeGreaterThan(beforeRelease);
  expect(f.calls.at(-1)?.cmd[2]).toContain('.haive-codex-run-');
});

it('T994.21 sweeps interrupted publications only with the permanent login locked', async () => {
  const f = fixture(),
    a = f.task();
  const temp = join(f.login, '.auth-mirror-orphan');
  writeFileSync(temp, randomBytes(16));
  await credentials.mirrorCodexCredentials(a.mounts[0]!.source, a.docker);
  expect(existsSync(temp)).toBe(true);
  await credentials.mirrorCodexCredentials(
    a.mounts[0]!.source,
    a.docker,
    a.invocationId,
    a.mounts[0]!.codexLogin,
  );
  expect(existsSync(temp)).toBe(false);
  expect(existsSync(join(f.login, '.auth-mirror.lock'))).toBe(true);
});

it('T994.21 keeps a live temp until another process releases the login flock', () => {
  const { login } = fixture();
  const temp = join(login, '.auth-mirror-live');
  writeFileSync(temp, randomBytes(16));
  const script = credentials.codexCredentialScript('check', login, undefined, '', undefined, {
    volume: 'permanent',
  });
  const lock = join(login, '.auth-mirror.lock');
  const held = spawnSync('flock', [lock, 'sh', '-c', script], { timeout: 2000 });
  expect(held.status).toBe(credentials.CODEX_LOGIN_BUSY);
  expect(existsSync(temp)).toBe(true);
  expect(spawnSync('sh', ['-c', script], { timeout: 2000 }).status).toBe(0);
  expect(existsSync(temp)).toBe(false);
});

it.each(['changed', 'removed', 'same', 'added', 'absent login'])(
  'T994.5 checks the %s account on the publication snapshot',
  async (change) => {
    const f = fixture(),
      a = f.task();
    const file = join(f.login, 'auth.json');
    const previous = JSON.parse(token(600)),
      next = JSON.parse(token(7200));
    if (change !== 'added') previous.tokens.account_id = randomUUID();
    if (change !== 'removed')
      next.tokens.account_id = change === 'same' ? previous.tokens.account_id : randomUUID();
    if (change === 'absent login') rmSync(file);
    else {
      writeFileSync(file, JSON.stringify(previous));
      utimesSync(file, 100, 100);
    }
    writeFileSync(join(a.root, '.haive-cred', 'auth.json'), JSON.stringify(next));
    logged.warn.mockClear();
    const result = await credentials.mirrorCodexCredentials(
      a.mounts[0]!.source,
      a.docker,
      a.invocationId,
      a.mounts[0]!.codexLogin,
    );
    expect(result).toBe(change === 'same' ? true : 'structural');
    if (change === 'absent login') expect(existsSync(file)).toBe(false);
    else
      expect(
        readFileSync(file, 'utf8') === JSON.stringify(change === 'same' ? next : previous),
      ).toBe(true);
    if (change !== 'same') {
      expect(logged.warn).toHaveBeenCalled();
      const log = JSON.stringify(logged.warn.mock.calls);
      for (const value of [...Object.values(previous.tokens), ...Object.values(next.tokens)])
        expect(log.includes(String(value))).toBe(false);
    }
  },
);

it('T994b D9 skips mirror directories while sweeping regular files under both locks', async () => {
  const f = fixture();
  const a = f.task();
  for (const dir of [f.login, a.root]) {
    mkdirSync(join(dir, '.auth-mirror-dir'));
    writeFileSync(join(dir, '.auth-mirror-orphan'), randomBytes(16));
  }
  const mount = a.mounts[0]!;
  expect(
    await credentials.mirrorCodexCredentials(
      mount.source,
      a.docker,
      a.invocationId,
      mount.codexLogin,
    ),
  ).toBe(true);
  for (const dir of [f.login, a.root]) {
    expect(existsSync(join(dir, '.auth-mirror-dir'))).toBe(true);
    expect(existsSync(join(dir, '.auth-mirror-orphan'))).toBe(false);
  }
});

it.each(['unparsable', 'oversized'])(
  'T994b D9 reports an %s permanent login and keeps the rotation',
  async (kind) => {
    const f = fixture();
    const a = f.task();
    a.rotate();
    const file = join(f.login, 'auth.json');
    const raw = kind === 'unparsable' ? '{' : JSON.stringify({ extra: 'x'.repeat(512) });
    writeFileSync(file, raw);
    utimesSync(file, 100, 100);
    logged.warn.mockClear();
    const mount = a.mounts[0]!;
    const login: credentials.CodexLogin = {
      ...mount.codexLogin!,
      withLock: async (run) => run({ volume: 'permanent', maxAuthBytes: 512 }),
    };
    expect(
      await credentials.mirrorCodexCredentials(mount.source, a.docker, a.invocationId, login),
    ).toBe(false);
    expect(readFileSync(file, 'utf8') === raw).toBe(true);
    expect(logged.warn).toHaveBeenCalledWith(
      expect.objectContaining({ exitCode: 92 }),
      expect.stringContaining('needs a new login'),
    );
  },
);

it('terminal ownership overrides safe-budget overlap and is rechecked at launch', async () => {
  const f = guarded('subscription', false, 7200),
    a = f.task();
  const read = vi.spyOn(f.db.query.codexTerminalAuth, 'findFirst');
  expect(
    await credentials.codexLoginWait(a.mounts[0]!.source, 1000, a.docker, a.mounts[0]!.codexLogin),
  ).toBe(false);
  read.mockResolvedValue({ state: 'draining' } as any);
  expect(
    await credentials.codexLoginWait(a.mounts[0]!.source, 1000, a.docker, a.mounts[0]!.codexLogin),
  ).not.toBe(false);
  await expect(a.dispatch(undefined, 1000)).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
  expect(a.starts).toEqual([]);
});

it('an agent admitted before terminal intent can publish its recorded rotation while draining', async () => {
  const f = guarded(),
    a = f.task();
  await a.dispatch(async () => {
    expect(f.markers()).toHaveLength(1);
    vi.spyOn(f.db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({
      state: 'draining',
    } as any);
    a.rotate();
    return true;
  });
  expect(f.markers()).toEqual([]);
  expect(f.rotated()).toBe(true);
});

it('the helper create guard rechecks a terminal intent arriving after scope verification', async () => {
  const f = guarded(),
    a = f.task();
  const created = { exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false };
  const create = vi.fn(async () => created);
  await a.mounts[0]!.codexLogin!.withLock(async (scope) => {
    vi.spyOn(f.db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({
      state: 'draining',
    } as any);
    await expect(scope!.guard!()!(create)).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
    expect(create).not.toHaveBeenCalled();
    // The publication role belongs to the already-recorded agent obligation.
    expect(await scope!.guard!(undefined, undefined, true)!(create)).toBe(created);
  }, 'refresh');
});

it('drains an already owed publication at pickup before refusing terminal ownership', async () => {
  const f = guarded(),
    a = f.task();
  a.rotate();
  const marker = `.haive-codex-run-${a.invocationId}-owed-${a.taskId}-1`;
  writeFileSync(join(f.login, marker), '');
  vi.spyOn(f.db.query.codexTerminalAuth, 'findFirst').mockResolvedValue({
    state: 'draining',
  } as never);
  expect(
    await credentials.codexLoginWait(a.mounts[0]!.source, 1000, a.docker, a.mounts[0]!.codexLogin),
  ).not.toBe(false);
  expect(f.markers()).toEqual([]);
  expect(f.rotated()).toBe(true);
  expect(a.starts).toEqual([]);
});

// Extraction controls: enter the real agent wrapper, before any credential helper.
it.each(['identity', 'destinations', 'missing copy'])(
  'refactor parity refuses %s before running the caller',
  async (change) => {
    const f = guarded(),
      a = f.task();
    const label = a.docker.volumeLabel!;
    if (change === 'missing copy')
      a.docker.volumeExists = async (name) => name === cliAuthScope(f.provider);
    else
      a.docker.volumeLabel = async (name, key) => {
        if (change === 'identity' && key === 'haive.auth-source')
          return JSON.stringify({
            version: 1,
            userVolume: 'another-owner',
            authMode: 'subscription',
            isolateAuth: false,
          });
        if (
          change === 'destinations' &&
          key === 'haive.login-destinations' &&
          name !== cliAuthScope(f.provider)
        )
          return JSON.stringify(['https://unrelated.invalid']);
        return label(name, key);
      };
    const run = vi.fn();
    await expect(a.mounts[0]!.codexLogin!.withLock(run, 'refresh')).rejects.toMatchObject({
      code: 'cli_auth_probe_unknown',
    });
    expect(run).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  },
);
