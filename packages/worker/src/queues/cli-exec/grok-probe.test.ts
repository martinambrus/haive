import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import type { CliProviderRecord } from '../../cli-adapters/types.js';
import type { BaseCliAdapter } from '../../cli-adapters/base-adapter.js';
import { grokRefreshFingerprint } from '../../usage-window/grok-refresh-fence.js';

const f = vi.hoisted(() => ({
  held: false,
  liveCopy: false,
  credential: '',
  fence: 'none',
  refusal: null as string | null,
  spawn: vi.fn(),
  release: vi.fn(),
  acquire: vi.fn(),
  fetch: vi.fn(),
  inspect: vi.fn(),
  set: vi.fn(),
  write: vi.fn(),
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: f.acquire,
}));
vi.mock('../../usage-window/token-source.js', () => ({
  readVolumeFile: async (_vol: string, path: string) =>
    path === 'auth.json' ? f.credential : f.fence,
  writeVolumeFile: (...args: unknown[]) => f.write(...args),
}));
vi.mock('../../sandbox/auth-volume-reaper.js', () => ({
  listTaskAuthVolumes: async () => (f.liveCopy ? ['haive_cli_auth_task_dd682d32fe60_grok_0'] : []),
}));
vi.mock('../../sandbox/login-destinations.js', () => ({
  watchLogin: async () => null,
  storedLoginRefusal: async () => f.refusal,
  usableLoginMounts: async (_db: unknown, _provider: unknown, mounts: unknown) => mounts,
}));
vi.mock('../../sandbox/image-cache.js', () => ({ resolveImageTag: () => ({ tag: 'test-image' }) }));
vi.mock('../../sandbox/docker-runner.js', () => ({
  defaultDockerRunner: { inspect: f.inspect },
}));
vi.mock('./handlers.js', () => ({ handleBuildSandboxImageJob: vi.fn() }));
vi.mock('./exec-core.js', () => ({ createSandboxSpawner: () => f.spawn }));
import { probeCliPath } from './images.js';

const provider = {
  id: 'provider',
  userId: 'owner',
  name: 'grok',
  authMode: 'subscription',
  isolateAuth: false,
} as CliProviderRecord;
const db = {
  query: {
    cliProviders: { findFirst: async () => provider },
    tasks: {
      findMany: async () => [{ id: 'dd682d32-fe60-4000-8000-000000000001', status: 'running' }],
    },
  },
  update: () => ({ set: f.set }),
} as unknown as Database;
const probe = (row = provider) =>
  probeCliPath(db, { defaultExecutable: 'grok' } as BaseCliAdapter, row);
const token = () => randomBytes(24).toString('hex');
function credential(minutes = -1) {
  return JSON.stringify({
    'issuer::client': {
      key: token(),
      refresh_token: token(),
      oidc_client_id: 'client',
      expires_at: new Date(Date.now() + minutes * 60_000).toISOString(),
    },
  });
}
const success = { exitCode: 0, stdout: '', stderr: '' };
const expired = { exitCode: 1, stdout: '', stderr: 'You are not authenticated.' };
function failFirstProbe() {
  f.spawn.mockImplementation(async (spec) => {
    expect(f.held).toBe(false);
    return spec.args[0] === '--version' || f.fetch.mock.calls.length > 0 ? success : expired;
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  f.held = false;
  f.liveCopy = false;
  f.refusal = null;
  f.fence = 'none';
  f.credential = credential();
  f.inspect.mockResolvedValue({ exists: true });
  f.release.mockImplementation(async () => {
    f.held = false;
  });
  const release = Object.assign(f.release, {
    assertHeld: async () => {
      expect(f.held).toBe(true);
    },
  });
  f.acquire.mockImplementation(async () => {
    f.held = true;
    return release;
  });
  f.write.mockImplementation(async (_vol, path, value) => {
    if (path === 'auth.json') f.credential = value;
    else f.fence = value;
    return true;
  });
  f.fetch.mockImplementation(async () => {
    expect(f.held).toBe(true);
    return {
      ok: true,
      json: async () => ({ access_token: token(), refresh_token: token(), expires_in: 21600 }),
    };
  });
  vi.stubGlobal('fetch', f.fetch);
  f.spawn.mockImplementation(async () => {
    expect(f.held).toBe(false);
    return success;
  });
});
afterEach(() => vi.unstubAllGlobals());

it('D1 runs the login verification while its API caller owns the scope', async () => {
  f.acquire.mockResolvedValue(null);
  expect((await probe()).authStatus).toBe('ok');
  expect(f.spawn).toHaveBeenCalledTimes(2);
  expect(f.acquire).not.toHaveBeenCalled();
});
it('D3 probes a fresh token normally while another task holds a copy', async () => {
  f.credential = credential(360);
  f.liveCopy = true;
  expect((await probe()).authStatus).toBe('ok');
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.acquire).not.toHaveBeenCalled();
});
it('renews only after auth_expired, once, and releases before re-probing', async () => {
  failFirstProbe();
  expect((await probe()).authStatus).toBe('ok');
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(f.spawn).toHaveBeenCalledTimes(4);
  expect(f.release).toHaveBeenCalledOnce();
});
it.each(['busy', 'held', 'failed'])('leaves row status alone when renewal is %s', async (kind) => {
  failFirstProbe();
  if (kind === 'busy') f.acquire.mockResolvedValue(null);
  if (kind === 'held') f.liveCopy = true;
  if (kind === 'failed') f.fetch.mockRejectedValue(new Error('offline'));
  const result = await probe();
  expect(result.ok).toBe(false);
  expect(result.authStatus).toBeUndefined();
  expect(result.error).toBe(
    "Grok's sign-in is due for renewal and could not be renewed right now; try Test again in a few minutes.",
  );
  expect(f.set).not.toHaveBeenCalled();
  expect(f.spawn).toHaveBeenCalledTimes(2);
  expect(f.fetch).toHaveBeenCalledTimes(kind === 'failed' ? 1 : 0);
});
it('D4 reports a fenced dead login as auth_expired without renewal', async () => {
  f.fence = grokRefreshFingerprint(JSON.parse(f.credential)['issuer::client'].refresh_token);
  failFirstProbe();
  expect((await probe()).authStatus).toBe('auth_expired');
  expect(f.fetch).not.toHaveBeenCalled();
});
it.each(['fresh', 'api_key', 'other'])(
  'preserves auth_expired for %s credentials',
  async (kind) => {
    if (kind === 'fresh') f.credential = credential(360);
    f.spawn.mockImplementation(async (spec) => (spec.args[0] === '--version' ? success : expired));
    const row =
      kind === 'api_key'
        ? { ...provider, authMode: 'api_key' as const }
        : kind === 'other'
          ? { ...provider, name: 'codex' as const }
          : provider;
    expect((await probe(row)).authStatus).toBe('auth_expired');
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.acquire).not.toHaveBeenCalled();
  },
);
it.each([true, false])(
  'H2 re-probes once after a credential change, same refresh token=%s',
  async (sameToken) => {
    let calls = 0;
    f.spawn.mockImplementation(async (spec) => {
      expect(f.held).toBe(false);
      if (spec.args[0] === '--version') return success;
      if (++calls === 1) {
        const prior = JSON.parse(f.credential)['issuer::client'];
        const next = JSON.parse(credential(360));
        if (sameToken) next['issuer::client'].refresh_token = prior.refresh_token;
        f.credential = JSON.stringify(next);
        return expired;
      }
      return success;
    });
    expect((await probe()).authStatus).toBe('ok');
    expect(f.spawn).toHaveBeenCalledTimes(4);
    expect(f.fetch).not.toHaveBeenCalled();
  },
);
it('D7 checks stored refusal before preparing the image', async () => {
  f.refusal = 'Sign in again';
  expect((await probe()).authStatus).toBe('auth_expired');
  expect(f.inspect).not.toHaveBeenCalled();
});
