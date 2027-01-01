import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const lock = vi.hoisted(() => ({
  release: Object.assign(
    vi.fn(async () => {}),
    { assertHeld: vi.fn(async () => {}) },
  ),
  acquire: vi.fn(),
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: lock.acquire,
}));
import { CLI_SIGN_OUT_AUTH_WAIT_MS } from '@haive/shared/constants';
import { log } from '../src/queues/cli-exec/_shared.js';
import { handleSignOutJob } from '../src/queues/cli-exec-queue.js';
import type { Database } from '@haive/database';
import {
  VolumeLookupError,
  type DockerRunner,
  type DockerRunOpts,
  type DockerVolumeOpResult,
} from '../src/sandbox/docker-runner.js';

beforeEach(() => {
  lock.acquire.mockReset().mockResolvedValue(lock.release);
  lock.release.mockClear();
});

interface ProviderRowOverrides {
  id?: string;
  userId?: string;
  name?: string;
  isolateAuth?: boolean;
}

function makeProviderRow(overrides: ProviderRowOverrides = {}) {
  return {
    id: overrides.id ?? 'prov-default',
    userId: overrides.userId ?? 'user-1',
    name: overrides.name ?? 'gemini',
    isolateAuth: overrides.isolateAuth ?? false,
    label: 'test',
    executablePath: null,
    wrapperPath: null,
    envVars: null,
    cliArgs: null,
    supportsSubagents: false,
    networkPolicy: { mode: 'full' as const, domains: [], ips: [] },
    authMode: 'subscription' as const,
    cliVersion: null,
    effortLevel: null,
    sandboxDockerfileExtra: null,
    sandboxImageTag: null,
    sandboxImageBuildStatus: 'idle' as const,
    sandboxImageBuildError: null,
    sandboxImageBuiltAt: null,
    enabled: true,
    authStatus: 'ok' as const,
    authLastCheckedAt: null,
    authMessage: null,
    rulesContent: '',
    createdAt: new Date(),
    updatedAt: new Date(),
    wrapperContent: null,
  };
}

interface DbCalls {
  updateSet: Record<string, unknown> | null;
  deleted?: boolean;
  /** What a secret delete's `returning()` yields. */
  tokenRows?: { id: string }[];
}

function makeDb(row: ReturnType<typeof makeProviderRow> | null, calls: DbCalls): Database {
  const db = {
    query: {
      cliProviders: {
        async findFirst() {
          return row;
        },
      },
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    select() {
      const chain = {
        from: () => chain,
        where: () => chain,
        orderBy: () => chain,
        for: async () => (row ? [{ id: row.id, envVars: row.envVars }] : []),
      };
      return chain;
    },
    delete() {
      return {
        where: () => {
          calls.deleted = true;
          return Object.assign(Promise.resolve(), {
            returning: async () => calls.tokenRows ?? [],
          });
        },
      };
    },
    update() {
      return {
        set(values: Record<string, unknown>) {
          calls.updateSet = values;
          return {
            where() {
              return Promise.resolve();
            },
          };
        },
      };
    },
  } as unknown as Database;
  return db;
}

interface MockRunner extends DockerRunner {
  existing: Set<string>;
  removed: string[];
  /** Volume names the container sweep was asked about, in call order. */
  swept: string[];
  /** Interleaved log of sweep/remove calls, so a test can assert the ORDER. */
  order: string[];
}

function makeRunner(
  opts: {
    existing?: string[];
    removalFailure?: DockerVolumeOpResult;
    sweep?: boolean;
    sweepFails?: boolean;
  } = {},
): MockRunner {
  const existing = new Set<string>(opts.existing ?? []);
  const removed: string[] = [];
  const swept: string[] = [];
  const order: string[] = [];
  return {
    existing,
    removed,
    swept,
    order,
    ...(opts.sweep
      ? {
          async removeStoppedContainersUsingVolume(name: string) {
            swept.push(name);
            order.push(`sweep:${name}`);
            return opts.sweepFails
              ? { ok: false, removed: [], stderr: 'docker ps failed' }
              : { ok: true, removed: ['helper-1'], stderr: '' };
          },
        }
      : {}),
    async build() {
      throw new Error('not used');
    },
    async run(_opts: DockerRunOpts) {
      throw new Error('not used');
    },
    async inspect() {
      return { exists: false, imageId: null };
    },
    async remove() {
      return { ok: true, stderr: '' };
    },
    async volumeCreate(): Promise<DockerVolumeOpResult> {
      return { ok: true, stderr: '' };
    },
    async volumeList(prefix: string) {
      return [...existing].filter((name) => name.startsWith(prefix));
    },
    async volumeExists(name: string) {
      return existing.has(name);
    },
    async volumeRemove(name: string): Promise<DockerVolumeOpResult> {
      order.push(`remove:${name}`);
      if (opts.removalFailure) return opts.removalFailure;
      existing.delete(name);
      removed.push(name);
      return { ok: true, stderr: '' };
    },
  };
}

describe('handleSignOutJob', () => {
  it('reports a missing provider without touching credentials', async () => {
    const calls: DbCalls = { updateSet: null };
    const db = makeDb(null, calls);
    const runner = makeRunner();
    const result = await handleSignOutJob(db, { providerId: 'missing', userId: 'user-1' }, runner);
    expect(result).toEqual({ ok: false, reason: 'provider_not_found', removed: [], failed: [] });
    expect(runner.removed).toEqual([]);
    expect(calls.updateSet).toBeNull();
  });

  it('refuses to act on a provider that belongs to a different user', async () => {
    const calls: DbCalls = { updateSet: null };
    const row = makeProviderRow({ userId: 'owner-A' });
    const db = makeDb(row, calls);
    const runner = makeRunner({ existing: ['haive_cli_auth_user1_gemini_1'] });
    const result = await handleSignOutJob(db, { providerId: row.id, userId: 'attacker-B' }, runner);
    expect(result).toEqual({ ok: false, reason: 'provider_not_found', removed: [], failed: [] });
    expect(runner.removed).toEqual([]);
  });

  it('reports the same reason when the provider disappears while acquiring the lock', async () => {
    const row = makeProviderRow();
    const db = makeDb(null, { updateSet: null });
    db.query.cliProviders.findFirst = vi
      .fn()
      .mockResolvedValueOnce(row)
      .mockResolvedValue(undefined);
    const runner = makeRunner();
    const result = await handleSignOutJob(db, { providerId: row.id, userId: row.userId }, runner);
    expect(result).toEqual({ ok: false, reason: 'provider_not_found', removed: [], failed: [] });
    expect(lock.release).toHaveBeenCalledOnce();
    expect(runner.removed).toEqual([]);
  });

  it('shared (non-isolated) provider removes per-user volume namespace', async () => {
    const userId = 'aaaa-bbbb-cccc-ee';
    const userSlug = 'aaaabbbbccccee'.replace(/-/g, '').slice(0, 12);
    const expectedVolName = `haive_cli_auth_${userSlug}_gemini_1`;
    const calls: DbCalls = { updateSet: null };
    const row = makeProviderRow({ userId, isolateAuth: false });
    const db = makeDb(row, calls);
    // gemini has 2 authConfigPaths; only idx=1 exists.
    const runner = makeRunner({ existing: [expectedVolName] });
    const result = await handleSignOutJob(db, { providerId: row.id, userId }, runner);
    expect(result.ok).toBe(true);
    expect(result.removed).toEqual([expectedVolName]);
    expect(calls.updateSet?.authStatus).toBe('unknown');
    expect(calls.updateSet?.authMessage).toBeNull();
  });

  it('reaps stopped auth helpers pinning the volume, before removing it', async () => {
    // A per-user auth volume is only ever removed here, so a helper stranded by a
    // worker killed between `docker create` and `docker start` would otherwise pin it
    // forever and make sign-out the one operation that can never succeed.
    const userId = 'aaaa-bbbb-cccc-ee';
    const volName = `haive_cli_auth_${'aaaabbbbccccee'.replace(/-/g, '').slice(0, 12)}_gemini_1`;
    const calls: DbCalls = { updateSet: null };
    const db = makeDb(makeProviderRow({ userId, isolateAuth: false }), calls);
    const runner = makeRunner({ existing: [volName], sweep: true });
    const result = await handleSignOutJob(db, { providerId: 'prov-default', userId }, runner);
    expect(result.ok).toBe(true);
    expect(runner.swept).toEqual([volName]);
    // Order is the whole point: sweeping after the removal fixes nothing.
    expect(runner.order).toEqual([`sweep:${volName}`, `remove:${volName}`]);
  });

  it('never sweeps a volume it is not going to remove', async () => {
    const userId = 'aaaa-bbbb-cccc-ee';
    const calls: DbCalls = { updateSet: null };
    const db = makeDb(makeProviderRow({ userId, isolateAuth: false }), calls);
    const runner = makeRunner({ existing: [], sweep: true });
    await handleSignOutJob(db, { providerId: 'prov-default', userId }, runner);
    expect(runner.swept).toEqual([]);
  });

  it('still removes the volume when the container sweep fails', async () => {
    // The sweep is a best-effort unblock. A docker ps that errors must not turn a
    // sign-out into a no-op — the removal may well succeed anyway.
    const userId = 'aaaa-bbbb-cccc-ee';
    const volName = `haive_cli_auth_${'aaaabbbbccccee'.replace(/-/g, '').slice(0, 12)}_gemini_1`;
    const calls: DbCalls = { updateSet: null };
    const db = makeDb(makeProviderRow({ userId, isolateAuth: false }), calls);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const runner = makeRunner({ existing: [volName], sweep: true, sweepFails: true });
    const result = await handleSignOutJob(db, { providerId: 'prov-default', userId }, runner);
    expect(result.ok).toBe(true);
    expect(result.removed).toEqual([volName]);
    const output = JSON.stringify(warn.mock.calls);
    warn.mockRestore();
    expect(output).not.toContain('docker ps failed');
    expect(output).toContain('exitCode');
  });

  it('isolated provider removes ONLY per-provider volume, not user-shared', async () => {
    const calls: DbCalls = { updateSet: null };
    const providerId = 'pppp-qqqq-rrrr-ssss';
    const providerSlug = 'ppppqqqqrrrr';
    const userId = 'uuuu-uuuu-uuuu';
    const userSlug = 'uuuuuuuuuuuu';
    const isolatedVol = `haive_cli_auth_p_${providerSlug}_gemini_1`;
    const sharedVol = `haive_cli_auth_${userSlug}_gemini_1`;
    const row = makeProviderRow({ id: providerId, userId, isolateAuth: true });
    const db = makeDb(row, calls);
    const runner = makeRunner({ existing: [isolatedVol, sharedVol] });
    const result = await handleSignOutJob(db, { providerId, userId }, runner);
    expect(result.ok).toBe(true);
    expect(result.removed).toEqual([isolatedVol]);
    // Crucially: the shared volume must remain so other providers stay signed in.
    expect(runner.existing.has(sharedVol)).toBe(true);
  });

  it.each([
    ['failed', false],
    ['timed out', false],
    ['failed', true],
  ] as const)(
    'keeps Claude tokens and status when volume lookup %s (resuming=%s)',
    async (reason, resuming) => {
      const row = makeProviderRow({ name: 'claude-code' });
      const calls: DbCalls = { updateSet: null, tokenRows: [{ id: 'secret' }] };
      const runner = makeRunner({ sweep: true });
      const volume = 'haive_cli_auth_user1_claude-code_0';
      runner.volumeExists = async (name, options) => {
        if (name !== volume || !options?.throwOnFailure) return false;
        if (reason === 'timed out') throw new VolumeLookupError('auth', null, true);
        throw new Error('daemon unavailable');
      };
      const job = resuming ? { timestamp: Date.now(), data: { signOutStarted: true } } : undefined;
      const result = await handleSignOutJob(
        makeDb(row, calls),
        { providerId: row.id, userId: row.userId },
        runner,
        job as never,
      );
      expect(result.ok).toBe(false);
      expect(result.failed).toEqual([{ name: volume, stderr: reason }]);
      expect(result.removed).not.toContain(volume);
      expect(runner.order).toEqual([]);
      expect(calls.deleted).toBeUndefined();
      expect(calls.updateSet).toBeNull();
    },
  );

  it('skips volumes that do not exist (idempotent on already-signed-out)', async () => {
    const calls: DbCalls = { updateSet: null };
    const row = makeProviderRow();
    const db = makeDb(row, calls);
    const runner = makeRunner();
    const result = await handleSignOutJob(db, { providerId: row.id, userId: row.userId }, runner);
    expect(result.ok).toBe(true);
    expect(result.removed).toEqual([]);
    // authStatus is still reset on the empty-but-successful path so the UI
    // re-syncs even when the underlying volumes were absent.
    expect(calls.updateSet?.authStatus).toBe('unknown');
  });

  it.each([
    ['in use', 'volume is in use', false],
    ['timed out', 'volume is in use', true],
    ['failed', 'daemon refused', false],
  ] as const)(
    'returns only the volume and %s after exhausting removal retries',
    async (reason, detail, timedOut) => {
      vi.useFakeTimers();
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      try {
        const output = randomBytes(16).toString('hex');
        const calls: DbCalls = { updateSet: null };
        const userId = 'failuser-1234';
        const userSlug = 'failuser1234';
        const failVol = `haive_cli_auth_${userSlug}_gemini_0`;
        const row = makeProviderRow({ userId });
        const db = makeDb(row, calls);
        const runner = makeRunner({
          existing: [failVol],
          removalFailure: { ok: false, exitCode: 1, stderr: `${detail} ${output}`, timedOut },
        });
        const removing = handleSignOutJob(db, { providerId: row.id, userId }, runner);
        await vi.runAllTimersAsync();
        const result = await removing;
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result)).not.toContain(output);
        expect(result.failed).toEqual([{ name: failVol, stderr: reason }]);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ volume: failVol, exitCode: 1, reason }),
          expect.any(String),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
        expect(calls.updateSet).toBeNull();
        expect(runner.order.filter((call) => call.startsWith('remove:'))).toHaveLength(6);
        expect(lock.release).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    },
  );
});

// A job snapshots the completed login, never the start of an attempt.
describe('sign-out reports whether saved tokens were deleted', () => {
  it.each([
    ['token rows existed', [{ id: 'secret' }], true],
    ['no token row existed', [], false],
  ])('claude-code without an auth volume, %s', async (_label, tokenRows, expected) => {
    const row = makeProviderRow({ name: 'claude-code' });
    const result = await handleSignOutJob(
      makeDb(row, { updateSet: null, tokenRows }),
      { providerId: row.id, userId: row.userId },
      makeRunner(),
    );
    expect(result).toMatchObject({ ok: true, removed: [] });
    expect(result.tokensDeleted === true).toBe(expected);
  });
});

describe('queued sign-out credential generation', () => {
  it.each(['gemini', 'claude-code'])(
    'preserves a newer %s login, volume, secrets and health',
    async (name) => {
      const calls: DbCalls = { updateSet: null };
      const row = { ...makeProviderRow({ name }), authGeneration: 'new-login' };
      const runner = makeRunner({
        existing: [
          name === 'gemini'
            ? 'haive_cli_auth_user1_gemini_0'
            : 'haive_cli_auth_user1_claude-code_0',
        ],
      });
      const before = [...runner.existing];
      const payload = { providerId: row.id, userId: row.userId, authGeneration: 'old-login' };
      const result = await handleSignOutJob(makeDb(row, calls), payload, runner);
      expect([...runner.existing]).toEqual(before);
      expect(calls.deleted).not.toBe(true);
      expect(calls.updateSet).toBeNull();
      expect(result).toMatchObject({ ok: true, superseded: true, removed: [], failed: [] });
    },
  );

  it('still deletes Claude credentials when no newer login completed (including an abandoned attempt)', async () => {
    const calls: DbCalls = { updateSet: null };
    const row = { ...makeProviderRow({ name: 'claude-code' }), authGeneration: 'same-login' };
    const volume = 'haive_cli_auth_user1_claude-code_0';
    const runner = makeRunner({ existing: [volume] });
    const payload = { providerId: row.id, userId: row.userId, authGeneration: 'same-login' };
    const result = await handleSignOutJob(makeDb(row, calls), payload, runner);
    expect(result.ok).toBe(true);
    expect(runner.existing.size).toBe(0);
    expect(calls.deleted).toBe(true);
    expect(calls.updateSet?.authStatus).toBe('unknown');
  });
});

it('delays without touching credentials while a login may have written but not yet stamped success', async () => {
  lock.acquire.mockResolvedValueOnce(null);
  const calls: DbCalls = { updateSet: null };
  const row = { ...makeProviderRow(), authGeneration: 'prior' };
  const runner = makeRunner({ existing: ['haive_cli_auth_user1_gemini_0'] });
  const job = {
    data: {},
    updateData: vi.fn(async () => {}),
    token: 'token',
    moveToDelayed: vi.fn(async () => {}),
  };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId, authGeneration: 'prior' },
      runner,
      job as any,
    ),
  ).rejects.toMatchObject({ name: 'DelayedError' });
  expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
  expect(runner.removed).toEqual([]);
  expect(calls.updateSet).toBeNull();
  row.authGeneration = 'new-login';
  expect(
    await handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId, authGeneration: 'prior' },
      runner,
    ),
  ).toMatchObject({ superseded: true });
  expect(lock.release).toHaveBeenCalledOnce();
});
it('re-reads generation after taking the lock and releases it on a thrown delete', async () => {
  const calls: DbCalls = { updateSet: null };
  const row = { ...makeProviderRow(), authGeneration: 'prior' };
  lock.acquire.mockImplementationOnce(async () => {
    row.authGeneration = 'new-login';
    return lock.release;
  });
  expect(
    await handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId, authGeneration: 'prior' },
      makeRunner(),
    ),
  ).toMatchObject({ superseded: true });
  expect(lock.release).toHaveBeenCalledOnce();
  lock.release.mockClear();
  const claude = makeProviderRow({ name: 'claude-code' });
  const db = makeDb(claude, calls);
  vi.spyOn(db, 'delete').mockImplementation(() => {
    throw new Error('delete refused');
  });
  await expect(
    handleSignOutJob(db, { providerId: claude.id, userId: claude.userId }, makeRunner()),
  ).rejects.toThrow('delete refused');
  expect(lock.release).toHaveBeenCalledOnce();
});

it('retries under the new scope when auth settings changed while the lock was taken', async () => {
  const calls: DbCalls = { updateSet: null };
  const row = { ...makeProviderRow(), authGeneration: 'prior' };
  lock.acquire.mockImplementationOnce(async () => {
    row.isolateAuth = true;
    return lock.release;
  });
  const runner = makeRunner({
    existing: ['haive_cli_auth_user1_gemini_0', 'haive_cli_auth_prov-default_gemini_0'],
  });
  const job = {
    data: {},
    token: 'token',
    updateData: vi.fn(async () => {}),
    moveToDelayed: vi.fn(async () => {}),
  };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId, authGeneration: 'prior' },
      runner,
      job as any,
    ),
  ).rejects.toMatchObject({ name: 'DelayedError' });
  expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
  expect(runner.removed).toEqual([]);
  expect(calls.updateSet).toBeNull();
  expect(lock.release).toHaveBeenCalledOnce();
  expect(lock.acquire).toHaveBeenCalledWith(expect.anything(), 'haive_cli_auth_user1_gemini_0');
});

it('keeps deletion behavior for legacy jobs without a generation even after a newer login', async () => {
  const row = { ...makeProviderRow({ name: 'claude-code' }), authGeneration: 'new-login' };
  const calls: DbCalls = { updateSet: null };
  const runner = makeRunner({ existing: ['haive_cli_auth_user1_claude-code_0'] });
  expect(
    (await handleSignOutJob(makeDb(row, calls), { providerId: row.id, userId: row.userId }, runner))
      .ok,
  ).toBe(true);
  expect(runner.existing.size).toBe(0);
  expect(calls.deleted).toBe(true);
  expect(calls.updateSet?.authStatus).toBe('unknown');
});

it('backs off contended sign-out from two seconds to fifteen seconds', async () => {
  vi.useFakeTimers();
  try {
    lock.acquire.mockResolvedValue(null);
    const row = makeProviderRow();
    const calls: DbCalls = { updateSet: null };
    const job = {
      timestamp: Date.now(),
      token: 'token',
      data: {},
      updateData: vi.fn(async (data: unknown) => {
        job.data = data as typeof job.data;
      }),
      moveToDelayed: vi.fn(async () => {}),
    };
    for (const delay of [2000, 4000, 8000, 15000, 15000]) {
      await expect(
        handleSignOutJob(
          makeDb(row, calls),
          { providerId: row.id, userId: row.userId },
          makeRunner(),
          job as any,
        ),
      ).rejects.toMatchObject({ name: 'DelayedError' });
      expect(job.moveToDelayed).toHaveBeenLastCalledWith(Date.now() + delay, 'token');
    }
  } finally {
    vi.useRealTimers();
  }
});
it('fails after thirty minutes of auth contention without removing anything', async () => {
  lock.acquire.mockResolvedValue(null);
  const row = makeProviderRow();
  const calls: DbCalls = { updateSet: null };
  const runner = makeRunner({ existing: ['haive_cli_auth_user1_gemini_0'] });
  const now = Date.now();
  const job = {
    token: 'token',
    data: { authContentionStartedAt: now - CLI_SIGN_OUT_AUTH_WAIT_MS, authContentionAttempts: 123 },
    updateData: vi.fn(),
    moveToDelayed: vi.fn(),
  };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId },
      runner,
      job as any,
    ),
  ).rejects.toThrow(
    'Sign-out did not start within 30 minutes. Nothing was removed. Try signing out again.',
  );
  expect(job.moveToDelayed).not.toHaveBeenCalled();
  expect(runner.removed).toEqual([]);
  expect(calls.updateSet).toBeNull();
});

it.each(['LOADING Redis is loading', 'OOM command not allowed'])(
  'retries a refused sign-out metadata write before deferring (%s)',
  async (reason) => {
    vi.useFakeTimers();
    try {
      lock.acquire.mockResolvedValue(null);
      const row = makeProviderRow();
      const calls: DbCalls = { updateSet: null };
      const runner = makeRunner({ existing: ['haive_cli_auth_user1_gemini_0'] });
      const job = {
        data: {},
        timestamp: Date.now(),
        token: 'token',
        updateData: vi.fn().mockRejectedValueOnce(new Error(reason)).mockResolvedValue(undefined),
        moveToDelayed: vi.fn(async () => {}),
      };
      const result = handleSignOutJob(
        makeDb(row, calls),
        { providerId: row.id, userId: row.userId },
        runner,
        job as any,
      ).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toMatchObject({ name: 'DelayedError' });
      expect(job.updateData).toHaveBeenCalledTimes(2);
      expect(job.moveToDelayed).toHaveBeenCalledOnce();
      expect(runner.removed).toEqual([]);
      expect(calls.updateSet).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([false, true])('bounds repeated scope changes with resumed=%s', async (resuming) => {
  const row = makeProviderRow();
  const calls: DbCalls = { updateSet: null };
  const runner = makeRunner({ existing: ['haive_cli_auth_user1_gemini_0'] });
  lock.acquire.mockImplementation(async () => {
    row.isolateAuth = !row.isolateAuth;
    return lock.release;
  });
  const job = {
    timestamp: Date.now(),
    data: { signOutStarted: resuming },
    token: 'token',
    updateData: vi.fn(async (data: any) => {
      job.data = data;
    }),
    moveToDelayed: vi.fn(async () => {}),
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    await expect(
      handleSignOutJob(
        makeDb(row, calls),
        { providerId: row.id, userId: row.userId },
        runner,
        job as any,
      ),
    ).rejects.toMatchObject({ name: 'DelayedError' });
  }
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId },
      runner,
      job as any,
    ),
  ).rejects.toThrow(
    resuming
      ? "Sign-out stopped: this CLI's sign-in settings changed while it was interrupted. Some credentials may already be removed. Sign out again."
      : 'CLI authentication settings kept changing. Nothing was removed. Try signing out again.',
  );
  expect(job.moveToDelayed).toHaveBeenCalledTimes(5);
  expect(lock.release).toHaveBeenCalledTimes(6);
  expect(runner.removed).toEqual([]);
  expect(calls.updateSet).toBeNull();
});

it.each([false, true])('expires from enqueue even with a %s busy scope', async (busy) => {
  if (busy) lock.acquire.mockResolvedValue(null);
  const row = makeProviderRow();
  const calls: DbCalls = { updateSet: null };
  const runner = makeRunner({ existing: ['haive_cli_auth_user1_gemini_0'] });
  const job = {
    timestamp: Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS - 1,
    data: { authContentionStartedAt: Date.now() },
    token: 'token',
    updateData: vi.fn(),
    moveToDelayed: vi.fn(),
  };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId },
      runner,
      job as any,
    ),
  ).rejects.toThrow(
    'Sign-out did not start within 30 minutes. Nothing was removed. Try signing out again.',
  );
  expect(job.moveToDelayed).not.toHaveBeenCalled();
  expect(runner.removed).toEqual([]);
  expect(calls.updateSet).toBeNull();
});
it('never defers auth contention beyond the enqueue deadline', async () => {
  vi.useFakeTimers();
  try {
    lock.acquire.mockResolvedValue(null);
    const row = makeProviderRow();
    const job = {
      timestamp: Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS + 500,
      data: {},
      token: 'token',
      updateData: vi.fn(async () => {}),
      moveToDelayed: vi.fn(async () => {}),
    };
    await expect(
      handleSignOutJob(
        makeDb(row, { updateSet: null }),
        { providerId: row.id, userId: row.userId },
        makeRunner(),
        job as any,
      ),
    ).rejects.toMatchObject({ name: 'DelayedError' });
    expect(job.moveToDelayed).toHaveBeenCalledWith(
      job.timestamp + CLI_SIGN_OUT_AUTH_WAIT_MS,
      'token',
    );
    expect(job.updateData).toHaveBeenCalledWith(
      expect.objectContaining({ signOutWaitReason: 'auth_busy' }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it('retries removal until an abandoned login ownership helper releases its volume', async () => {
  vi.useFakeTimers();
  try {
    const row = makeProviderRow();
    const calls: DbCalls = { updateSet: null };
    const volume = 'haive_cli_auth_user1_gemini_0';
    const runner = makeRunner({ existing: [volume] });
    const remove = vi
      .spyOn(runner, 'volumeRemove')
      .mockResolvedValueOnce({ ok: false, stderr: 'volume is in use' })
      .mockResolvedValueOnce({ ok: false, stderr: 'volume is in use' });
    const removing = handleSignOutJob(
      makeDb(row, calls),
      {
        providerId: row.id,
        userId: row.userId,
      },
      runner,
    );
    await vi.runAllTimersAsync();
    expect(await removing).toMatchObject({ ok: true, removed: [volume], failed: [] });
    expect(remove).toHaveBeenCalledTimes(3);
    expect(calls.updateSet?.authStatus).toBe('unknown');
    expect(lock.release).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('resumes partially removed auth after redelivery past the start deadline', async () => {
  const row = makeProviderRow({ name: 'claude-code' });
  const calls: DbCalls = { updateSet: null };
  const runner = makeRunner({ existing: [] });
  const job = {
    timestamp: Date.now(),
    data: {},
    token: 'token',
    updateData: vi.fn(async (data: any) => {
      job.data = data;
    }),
  };
  const db = makeDb(row, calls);
  const originalDelete = db.delete.bind(db);
  // Simulate a worker dying after volume cleanup but before secret removal.
  db.delete = vi
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('worker died');
    })
    .mockImplementation(originalDelete);
  await expect(
    handleSignOutJob(db, { providerId: row.id, userId: row.userId }, runner, job as any),
  ).rejects.toThrow('worker died');
  expect(job.data).toMatchObject({ signOutStarted: true });
  job.timestamp -= CLI_SIGN_OUT_AUTH_WAIT_MS + 1;
  await expect(
    handleSignOutJob(db, { providerId: row.id, userId: row.userId }, runner, job as any),
  ).resolves.toMatchObject({ ok: true, failed: [] });
  expect(calls.deleted).toBe(true);
  expect(calls.updateSet?.authStatus).toBe('unknown');
});

it('resumes remaining volumes and stopped helpers after redelivery past the deadline', async () => {
  const row = makeProviderRow();
  const calls: DbCalls = { updateSet: null };
  const volumes = ['haive_cli_auth_user1_gemini_0', 'haive_cli_auth_user1_gemini_1'];
  const runner = makeRunner({ existing: [volumes[1]!], sweep: true });
  const job = {
    timestamp: Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS - 1,
    data: { signOutStarted: true },
  };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId },
      runner,
      job as any,
    ),
  ).resolves.toEqual({ ok: true, removed: volumes, failed: [] });
  expect(runner.swept).toEqual([volumes[1]]);
  expect(runner.removed).toEqual([volumes[1]]);
  expect(calls.updateSet?.authStatus).toBe('unknown');
});

it.each(['LOADING Redis is loading', 'OOM command not allowed'])(
  'persists the start marker before any removal despite a refused write (%s)',
  async (reason) => {
    vi.useFakeTimers();
    try {
      const row = makeProviderRow();
      const calls: DbCalls = { updateSet: null };
      const volume = 'haive_cli_auth_user1_gemini_0';
      const runner = makeRunner({ existing: [volume], sweep: true });
      const job = {
        timestamp: Date.now(),
        data: {},
        updateData: vi.fn().mockRejectedValueOnce(new Error(reason)).mockResolvedValue(undefined),
      };
      const result = handleSignOutJob(
        makeDb(row, calls),
        { providerId: row.id, userId: row.userId },
        runner,
        job as any,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.order).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toMatchObject({ ok: true });
      expect(job.updateData).toHaveBeenCalledTimes(2);
      expect(job.updateData).toHaveBeenLastCalledWith(
        expect.objectContaining({ signOutStarted: true }),
      );
      expect(runner.removed).toEqual([volume]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('stops a resumed sign-out whose auth scope changed while it was interrupted', async () => {
  const row = makeProviderRow();
  const calls: DbCalls = { updateSet: null };
  const runner = makeRunner({ existing: ['haive_cli_auth_user1_gemini_0'], sweep: true });
  const job = {
    timestamp: Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS - 1,
    data: { signOutStarted: true, signOutScope: 'a-scope-the-settings-no-longer-give' },
  };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId },
      runner,
      job as any,
    ),
  ).rejects.toThrow(/settings changed while it was interrupted/);
  expect(runner.removed).toEqual([]);
  expect(calls.updateSet).toBeNull();
});

it('records the scope it starts on with the start marker', async () => {
  const row = makeProviderRow();
  const calls: DbCalls = { updateSet: null };
  const runner = makeRunner({ existing: [] });
  const job = {
    timestamp: Date.now(),
    data: {},
    updateData: vi.fn(async (data: any) => {
      job.data = data;
    }),
  };
  await handleSignOutJob(
    makeDb(row, calls),
    { providerId: row.id, userId: row.userId },
    runner,
    job as any,
  );
  expect(job.data).toMatchObject({ signOutStarted: true, signOutScope: expect.any(String) });
  // The recorded scope is the one the resumed job compares against, so a resume on it proceeds.
  await expect(
    handleSignOutJob(makeDb(row, calls), { providerId: row.id, userId: row.userId }, runner, {
      ...job,
      timestamp: Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS - 1,
    } as any),
  ).resolves.toMatchObject({ ok: true });
});

it('Grok sign-out removes retired copies even after its login volume is gone', async () => {
  const row = makeProviderRow({ name: 'grok' });
  const calls: DbCalls = { updateSet: null };
  const base = 'haive_cli_auth_user1_grok_0';
  const runner = makeRunner({
    existing: [
      `${base}_retired_copy`,
      `${base}_retired_legacy`,
      'haive_cli_auth_other_grok_0_retired_copy',
    ],
  });
  const result = await handleSignOutJob(
    makeDb(row, calls),
    { providerId: row.id, userId: row.userId },
    runner,
  );
  expect(result.ok).toBe(true);
  expect(runner.removed).toEqual([`${base}_retired_copy`, `${base}_retired_legacy`]);
  expect(runner.existing.size).toBe(1);
});

it('clears sign-out exclusion on a settled partial removal failure', async () => {
  vi.useFakeTimers();
  const row = {
    ...makeProviderRow({ name: 'codex' }),
    authGeneration: 'login',
    authSignOutScope: 'scope',
  };
  const calls: DbCalls = { updateSet: null };
  const runner = {
    volumeExists: async () => true,
    volumeRemove: async () => ({ ok: false, stderr: 'synthetic refusal' }),
  } as unknown as DockerRunner;
  try {
    const pending = handleSignOutJob(
      makeDb(row, calls),
      { providerId: row.id, userId: row.userId, authGeneration: row.authGeneration },
      runner,
    );
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ ok: false });
    expect(calls.updateSet).toMatchObject({ authSignOutScope: null });
  } finally {
    vi.useRealTimers();
  }
});

it('a superseded job cannot retire the current sign-out marker', async () => {
  const row = {
    ...makeProviderRow({ name: 'codex' }),
    authGeneration: 'new',
    authSignOutScope: 'owned-by-new-job',
  };
  const calls: DbCalls = { updateSet: null };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      {
        providerId: row.id,
        userId: row.userId,
        authGeneration: 'old',
      },
      makeRunner(),
    ),
  ).resolves.toMatchObject({ superseded: true });
  expect(calls.updateSet).toBeNull();
});
it('an expired queued job cannot retire another same-generation job marker', async () => {
  const row = {
    ...makeProviderRow({ name: 'codex' }),
    authGeneration: 'same',
    authSignOutScope: 'other-job',
  };
  const calls: DbCalls = { updateSet: null };
  await expect(
    handleSignOutJob(
      makeDb(row, calls),
      {
        providerId: row.id,
        userId: row.userId,
        authGeneration: 'same',
      },
      makeRunner(),
      { timestamp: Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS - 1, data: {} } as never,
    ),
  ).rejects.toThrow();
  expect(calls.updateSet).toBeNull();
});

it.each(['changed', 'raced', 'lost'] as const)(
  'retires the persisted resumed marker on terminal %s',
  async (mode) => {
    const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
    const row = {
      ...makeProviderRow({ name: 'codex' }),
      authGeneration: 'same',
      authSignOutScope: '',
    };
    const scope = cliAuthScope({ ...row, name: 'codex' });
    row.authSignOutScope = scope;
    const calls: DbCalls = { updateSet: null };
    const job = {
      data: { signOutStarted: true, signOutScope: scope, authScopeChangeAttempts: 5 },
      attemptsMade: 0,
      opts: { attempts: 1 },
    };
    if (mode === 'changed') row.isolateAuth = true;
    if (mode === 'raced')
      lock.acquire.mockImplementationOnce(async () => {
        row.isolateAuth = true;
        return lock.release;
      });
    const original = new Error('original operation failure');
    const db = makeDb(row, calls);
    if (mode === 'lost') lock.release.assertHeld.mockRejectedValueOnce(original);
    try {
      await expect(
        handleSignOutJob(
          db,
          { providerId: row.id, userId: row.userId, authGeneration: 'same' },
          makeRunner(),
          job as never,
        ),
      ).rejects.toThrow(mode === 'lost' ? original : /settings changed while it was interrupted/);
      expect(calls.updateSet).toMatchObject({ authSignOutScope: null });
    } finally {
      lock.release.assertHeld.mockReset().mockResolvedValue(undefined);
    }
  },
);
it.each(['available', 'deadline', 'lock-error'] as const)(
  'preserves a saved sign-out result on retirement delivery: %s',
  async (mode) => {
    const output = randomBytes(16).toString('hex');
    const result = {
      ok: false,
      removed: ['already-removed'],
      failed: [
        { name: 'remaining', stderr: output },
        { name: 'held', stderr: `volume is in use ${output}` },
        { name: 'slow', stderr: 'timed out' },
      ],
    };
    const calls: DbCalls = { updateSet: null };
    const db = makeDb(makeProviderRow({ name: 'codex' }), calls);
    const runner = makeRunner();
    runner.volumeExists = vi.fn(async () => {
      throw new Error('removal must not run again');
    });
    const job = {
      data: {
        signOutRetirement: {
          scope: 'old-scope',
          generation: 'same',
          deadline: Date.now() - 1,
          result,
        },
      },
      moveToDelayed: vi.fn(async () => {}),
    };
    if (mode === 'deadline') lock.acquire.mockResolvedValueOnce(null);
    if (mode === 'lock-error')
      lock.acquire.mockRejectedValueOnce(new Error('database unavailable'));
    const replay = await handleSignOutJob(
      db,
      { providerId: 'provider', userId: 'user' },
      runner,
      job as never,
    );
    expect(JSON.stringify(replay)).not.toContain(output);
    expect(replay).toEqual({
      ...result,
      failed: [
        { name: 'remaining', stderr: 'failed' },
        { name: 'held', stderr: 'in use' },
        { name: 'slow', stderr: 'timed out' },
      ],
    });
    expect(lock.acquire).toHaveBeenCalledOnce();
    expect(runner.volumeExists).not.toHaveBeenCalled();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(calls.updateSet).toEqual(mode === 'available' ? { authSignOutScope: null } : null);
  },
);

it('does not reassert a lost lock after sign-out has committed marker retirement', async () => {
  const row = {
    ...makeProviderRow({ name: 'codex' }),
    authGeneration: 'same',
    authSignOutScope: null,
  };
  const db = makeDb(row, { updateSet: null });
  const originalTransaction = db.transaction.bind(db);
  let transactions = 0;
  db.transaction = (async (fn: any) => {
    if (++transactions > 2) throw new Error('redundant retirement after successful commit');
    return originalTransaction(fn);
  }) as typeof db.transaction;
  await expect(
    handleSignOutJob(db, { providerId: row.id, userId: row.userId }, makeRunner()),
  ).resolves.toMatchObject({ ok: true });
  expect(transactions).toBe(2);
});
it('a cleanup failure preserves the original operation error', async () => {
  const row = { ...makeProviderRow({ name: 'codex' }), authGeneration: 'same' };
  const db = makeDb(row, { updateSet: null });
  const runner = makeRunner();
  const original = new Error('volume removal failed');
  runner.volumeExists = async () => true;
  runner.volumeRemove = async () => {
    lock.release.assertHeld.mockRejectedValue(new Error('lock lost in cleanup'));
    throw original;
  };
  try {
    await expect(
      handleSignOutJob(db, { providerId: row.id, userId: row.userId }, runner, {
        data: {},
        updateData: async () => {},
        attemptsMade: 0,
        opts: { attempts: 1 },
      } as never),
    ).rejects.toBe(original);
  } finally {
    lock.release.assertHeld.mockReset().mockResolvedValue(undefined);
  }
});

it('delays contended marker retirement and replays its saved failure without removing again', async () => {
  vi.useFakeTimers();
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const { CliAuthLockLostError } = await import('@haive/database');
  const row = {
    ...makeProviderRow({ name: 'codex' }),
    authGeneration: 'same',
    authSignOutScope: '',
  };
  const scope = cliAuthScope({ ...row, name: 'codex' });
  row.authSignOutScope = scope;
  const calls: DbCalls = { updateSet: null };
  const db = makeDb(row, calls);
  const original = new Error('original volume failure');
  const runner = makeRunner();
  runner.volumeExists = async () => true;
  runner.volumeRemove = vi.fn(async () => {
    lock.release.assertHeld.mockRejectedValueOnce(new CliAuthLockLostError());
    throw original;
  });
  const job = {
    data: { signOutStarted: true, signOutScope: scope },
    timestamp: Date.now(),
    token: 'token',
    attemptsMade: 0,
    opts: { attempts: 1 },
    updateData: vi.fn(async (data: any) => {
      job.data = data;
    }),
    moveToDelayed: vi.fn(async () => {}),
  };
  lock.acquire
    .mockResolvedValueOnce(lock.release)
    .mockResolvedValueOnce(null)
    .mockResolvedValue(lock.release);
  try {
    const result = handleSignOutJob(
      db,
      { providerId: row.id, userId: row.userId, authGeneration: 'same' },
      runner,
      job as never,
    ).catch((e) => e);
    await vi.runAllTimersAsync();
    expect((await result).name).toBe('DelayedError');
    expect(lock.acquire).toHaveBeenCalledTimes(2);
    expect(job.moveToDelayed).toHaveBeenCalledOnce();
    expect(calls.updateSet).toMatchObject({ authSignOutScope: scope });
    await expect(
      handleSignOutJob(
        db,
        { providerId: row.id, userId: row.userId, authGeneration: 'same' },
        runner,
        job as never,
      ),
    ).rejects.toThrow(original.message);
    expect(runner.volumeRemove).toHaveBeenCalledOnce();
    expect(calls.updateSet).toMatchObject({ authSignOutScope: null });
  } finally {
    lock.release.assertHeld.mockReset().mockResolvedValue(undefined);
    vi.useRealTimers();
  }
});

it.each([0, 1])(
  'reacquires after backend loss at cleanup transaction assertion %s',
  async (position) => {
    const { CliAuthLockLostError } = await import('@haive/database');
    const row = { ...makeProviderRow({ name: 'codex' }), authGeneration: 'same' };
    const calls: DbCalls = { updateSet: null };
    const runner = makeRunner();
    const original = new Error('original volume failure');
    runner.volumeExists = async () => true;
    runner.volumeRemove = async () => {
      if (position === 1) lock.release.assertHeld.mockResolvedValueOnce(undefined);
      lock.release.assertHeld.mockRejectedValueOnce(new CliAuthLockLostError());
      throw original;
    };
    try {
      await expect(
        handleSignOutJob(makeDb(row, calls), { providerId: row.id, userId: row.userId }, runner, {
          data: {},
          updateData: async () => {},
          attemptsMade: 0,
          opts: { attempts: 1 },
        } as never),
      ).rejects.toBe(original);
      expect(lock.acquire).toHaveBeenCalledTimes(2);
      expect(calls.updateSet).toMatchObject({ authSignOutScope: null });
    } finally {
      lock.release.assertHeld.mockReset().mockResolvedValue(undefined);
    }
  },
);

it.each(['read', 'lock'] as const)(
  'retires a resumed marker on a final admission %s failure',
  async (phase) => {
    const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
    const row = {
      ...makeProviderRow({ name: 'codex' }),
      authGeneration: 'same',
      authSignOutScope: '',
    };
    const scope = cliAuthScope({ ...row, name: 'codex' });
    row.authSignOutScope = scope;
    const calls: DbCalls = { updateSet: null };
    const db = makeDb(row, calls);
    const original = new Error('admission failed');
    if (phase === 'read')
      db.query.cliProviders.findFirst = vi
        .fn()
        .mockRejectedValueOnce(original)
        .mockResolvedValue(row);
    else lock.acquire.mockRejectedValueOnce(original);
    await expect(
      handleSignOutJob(
        db,
        { providerId: row.id, userId: row.userId, authGeneration: 'same' },
        makeRunner(),
        {
          data: { signOutStarted: true, signOutScope: scope },
          attemptsMade: 0,
          opts: { attempts: 1 },
        } as never,
      ),
    ).rejects.toBe(original);
    expect(calls.updateSet).toMatchObject({ authSignOutScope: null });
    expect(lock.acquire).toHaveBeenLastCalledWith(db, scope);
    expect(lock.release).toHaveBeenCalledOnce();
  },
);

it.each(['retry', 'generation', 'user', 'scope', 'busy', 'deferred'] as const)(
  'keeps a resumed marker on admission %s',
  async (mode) => {
    const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
    const row = {
      ...makeProviderRow({ name: 'codex' }),
      authGeneration: 'same',
      authSignOutScope: '',
    };
    const scope = cliAuthScope({ ...row, name: 'codex' });
    row.authSignOutScope = mode === 'scope' ? 'another-marker' : scope;
    const calls: DbCalls = { updateSet: null };
    const db = makeDb(row, calls);
    const original = new Error('admission failed');
    if (mode === 'deferred') lock.acquire.mockResolvedValueOnce(null);
    else lock.acquire.mockRejectedValueOnce(original);
    if (mode === 'busy') lock.acquire.mockResolvedValueOnce(null);
    const job = {
      data: { signOutStarted: true, signOutScope: scope },
      attemptsMade: 0,
      opts: { attempts: mode === 'retry' ? 2 : 1 },
      token: 'token',
      updateData: async () => {},
      moveToDelayed: vi.fn(async () => {}),
    };
    const result = await handleSignOutJob(
      db,
      {
        providerId: row.id,
        userId: mode === 'user' ? 'another-user' : row.userId,
        authGeneration: mode === 'generation' ? 'old' : 'same',
      },
      makeRunner(),
      job as never,
    ).catch((e) => e);
    if (mode === 'user') expect(result).toMatchObject({ ok: false });
    else
      expect(result.name).toBe(mode === 'deferred' || mode === 'busy' ? 'DelayedError' : 'Error');
    expect(calls.updateSet).toBeNull();
    expect(lock.acquire.mock.calls.length).toBeLessThanOrEqual(2);
    if (mode === 'deferred' || mode === 'busy') expect(job.moveToDelayed).toHaveBeenCalledOnce();
  },
);

it('defers a final resumed provider-read failure behind a busy retirement lock and replays its safe error', async () => {
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const { safeErrorMessage } = await import('@haive/shared');
  const row = {
    ...makeProviderRow({ name: 'codex' }),
    authGeneration: 'same',
    authSignOutScope: '',
  };
  const scope = cliAuthScope({ ...row, name: 'codex' });
  row.authSignOutScope = scope;
  const calls: DbCalls = { updateSet: null };
  const db = makeDb(row, calls);
  const entered = Promise.withResolvers<void>();
  const failRead = Promise.withResolvers<void>();
  const original = new Error('original provider read failure');
  db.query.cliProviders.findFirst = vi
    .fn()
    .mockResolvedValue(row)
    .mockImplementationOnce(async () => {
      entered.resolve();
      await failRead.promise;
      throw original;
    });
  const job = {
    data: { signOutStarted: true, signOutScope: scope },
    timestamp: Date.now(),
    token: 'token',
    attemptsMade: 0,
    opts: { attempts: 1 },
    updateData: vi.fn(async (data: any) => {
      job.data = data;
    }),
    moveToDelayed: vi.fn(async () => {}),
  };
  const runner = makeRunner();
  runner.volumeExists = vi.fn();
  const warning = vi.spyOn(log, 'warn');
  try {
    const pending = handleSignOutJob(
      db,
      { providerId: row.id, userId: row.userId },
      runner,
      job as never,
    );
    const outcome = pending.catch((err) => err);
    await entered.promise;
    lock.acquire.mockResolvedValueOnce(null);
    failRead.resolve();
    expect(await outcome).toMatchObject({ name: 'DelayedError' });
    expect(job.data).toMatchObject({
      signOutRetirement: {
        scope,
        generation: 'same',
        error: safeErrorMessage(original),
        deadline: job.timestamp + CLI_SIGN_OUT_AUTH_WAIT_MS,
      },
    });
    expect(job.moveToDelayed).toHaveBeenCalledOnce();
    expect(calls.updateSet).toBeNull();
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({ err: original, providerId: row.id }),
      'sign-out failed; marker retirement deferred',
    );
    expect(warning.mock.invocationCallOrder[0]).toBeLessThan(
      job.updateData.mock.invocationCallOrder[0]!,
    );
    await expect(
      handleSignOutJob(db, { providerId: row.id, userId: row.userId }, runner, job as never),
    ).rejects.toMatchObject({ name: 'UnrecoverableError', message: safeErrorMessage(original) });
    expect(calls.updateSet).toEqual({ authSignOutScope: null });
    expect(runner.volumeExists).not.toHaveBeenCalled();
  } finally {
    failRead.resolve();
    warning.mockRestore();
  }
});

it.each([
  ['resumed', 'deadline'],
  ['resumed', 'defer-failed'],
  ['main', 'deadline'],
  ['main', 'defer-failed'],
  ['replay', 'deadline'],
  ['replay', 'defer-failed'],
] as const)('warns when %s retirement leaves a marker after %s', async (path, reason) => {
  vi.useFakeTimers();
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const { CliAuthLockLostError } = await import('@haive/database');
  const row = {
    ...makeProviderRow({ name: 'codex' }),
    authGeneration: 'same',
    authSignOutScope: '',
  };
  const scope = cliAuthScope({ ...row, name: 'codex' });
  row.authSignOutScope = scope;
  const calls: DbCalls = { updateSet: null };
  const db = makeDb(row, calls);
  const original = new Error('original failure');
  const job = {
    data: { signOutStarted: true, signOutScope: scope } as Record<string, unknown>,
    timestamp: reason === 'deadline' ? Date.now() - CLI_SIGN_OUT_AUTH_WAIT_MS - 1 : Date.now(),
    token: 'token',
    attemptsMade: 0,
    opts: { attempts: 1 },
    updateData: vi.fn(async (data: any) => {
      job.data = data;
    }),
    moveToDelayed: vi.fn(async () => {
      throw new Error('defer refused');
    }),
  };
  const runner = makeRunner();
  if (path === 'resumed') {
    vi.spyOn(db.query.cliProviders, 'findFirst').mockRejectedValueOnce(original);
    lock.acquire.mockResolvedValueOnce(null);
  } else if (path === 'main') {
    runner.volumeExists = async () => true;
    runner.volumeRemove = async () => {
      lock.release.assertHeld.mockRejectedValueOnce(new CliAuthLockLostError());
      throw original;
    };
    lock.acquire.mockResolvedValueOnce(lock.release).mockResolvedValueOnce(null);
  } else {
    job.data.signOutRetirement = {
      scope,
      generation: 'same',
      deadline: job.timestamp + CLI_SIGN_OUT_AUTH_WAIT_MS,
      error: original.message,
    };
    lock.acquire.mockResolvedValueOnce(null);
  }
  const warning = vi.spyOn(log, 'warn');
  try {
    const result = handleSignOutJob(
      db,
      { providerId: row.id, userId: row.userId },
      runner,
      job as never,
    ).catch((err) => err);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ message: original.message });
    expect(warning).toHaveBeenCalledWith(
      { providerId: row.id, scope },
      'sign-out marker left: retirement deadline passed or deferral failed',
    );
    if (reason === 'deadline') expect(job.moveToDelayed).not.toHaveBeenCalled();
    else expect(job.moveToDelayed).toHaveBeenCalled();
    expect(calls.updateSet?.authSignOutScope).not.toBeNull();
  } finally {
    warning.mockRestore();
    lock.release.assertHeld.mockReset().mockResolvedValue(undefined);
    vi.useRealTimers();
  }
});
