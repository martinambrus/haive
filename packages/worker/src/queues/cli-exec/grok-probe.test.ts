import { beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import type { CliProviderRecord } from '../../cli-adapters/types.js';
import type { BaseCliAdapter } from '../../cli-adapters/base-adapter.js';

const f = vi.hoisted(() => ({
  held: false,
  refreshed: false,
  refresh: vi.fn(),
  spawn: vi.fn(),
  release: vi.fn(),
  acquire: vi.fn(),
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<typeof import('@haive/database')>()),
  tryCliAuthLock: f.acquire,
}));
vi.mock('../../usage-window/credential-refresh.js', () => ({
  refreshGrokCredentialsBeforeUse: f.refresh,
}));
vi.mock('../../sandbox/login-destinations.js', () => ({
  watchLogin: async () => null,
  storedLoginRefusal: async () => null,
  usableLoginMounts: async (_db: unknown, _provider: unknown, mounts: unknown) => mounts,
}));
vi.mock('../../sandbox/image-cache.js', () => ({ resolveImageTag: () => ({ tag: 'test-image' }) }));
vi.mock('../../sandbox/docker-runner.js', () => ({
  defaultDockerRunner: { inspect: async () => ({ exists: true }) },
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
const db = { query: { cliProviders: { findFirst: async () => provider } } } as unknown as Database;
const probe = () => probeCliPath(db, { defaultExecutable: 'grok' } as BaseCliAdapter, provider);
beforeEach(() => {
  vi.clearAllMocks();
  f.held = false;
  f.refreshed = false;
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
  f.refresh.mockImplementation(async () => {
    expect(f.held).toBe(true);
    f.refreshed = true;
  });
  f.spawn.mockImplementation(async () => {
    expect(f.held).toBe(true);
    expect(f.refreshed).toBe(true);
    return { exitCode: 0, stdout: '', stderr: '' };
  });
});
it('T994.89 renews before probing and holds the same login lock through the writable probe', async () => {
  expect((await probe()).authStatus).toBe('ok');
  expect(f.refresh).toHaveBeenCalledOnce();
  expect(f.spawn).toHaveBeenCalledTimes(2);
  expect(f.release).toHaveBeenCalledOnce();
});
it('T994.89 reports an uncertain renewal without a signed-out verdict or running grok', async () => {
  f.refresh.mockRejectedValueOnce(new Error('cli_auth_busy'));
  const result = await probe();
  expect(result.ok).toBe(false);
  expect(result.authStatus).toBeUndefined();
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledOnce();
});
it('T994.89 yields to a busy login without probing or refreshing', async () => {
  f.acquire.mockResolvedValueOnce(null);
  const result = await probe();
  expect(result.ok).toBe(false);
  expect(result.authStatus).toBeUndefined();
  expect(f.refresh).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});
