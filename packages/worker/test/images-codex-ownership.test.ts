import { beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const seam = vi.hoisted(() => ({
  claim: undefined as { state: string } | undefined,
  spawn: vi.fn(async (_spec: unknown, _opts: { startRefusal?: () => Promise<string | null> }) => ({
    exitCode: 1,
    stdout: '',
    stderr: 'synthetic stop',
  })),
}));
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({ createSandboxSpawner: () => seam.spawn }));
vi.mock('../src/sandbox/image-cache.js', () => ({ resolveImageTag: () => ({ tag: 'fixture' }) }));
vi.mock('../src/sandbox/docker-runner.js', () => ({
  defaultDockerRunner: { inspect: async () => ({ exists: true }) },
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  tryCliAuthLock: async () => Object.assign(async () => {}, { assertHeld: async () => {} }),
}));
const { probeCliPath } = await import('../src/queues/cli-exec/images.js');
const { cliAdapterRegistry } = await import('../src/cli-adapters/registry.js');
const db = {
  query: {
    codexTerminalAuth: { findFirst: async () => seam.claim },
    cliProviderSecrets: { findMany: async () => [] },
  },
} as unknown as Database;
const provider = (authMode: 'subscription' | 'api_key') =>
  ({
    id: 'provider',
    userId: 'user',
    name: 'codex',
    authMode,
    isolateAuth: false,
    envVars: {},
  }) as CliProviderRecord;
beforeEach(() => {
  seam.claim = undefined;
  seam.spawn.mockClear();
});

it('keeps API-key version probes on the plain Docker path', async () => {
  await probeCliPath(db, cliAdapterRegistry.get('codex'), provider('api_key'));
  expect(seam.spawn.mock.calls[0]?.[1].startRefusal).toBeUndefined();
});
it('refuses terminal-owned Test without expiring provider authentication', async () => {
  seam.claim = { state: 'active' };
  const result = await probeCliPath(db, cliAdapterRegistry.get('codex'), provider('subscription'));
  expect(result.ok).toBe(false);
  expect(result.authStatus).toBeUndefined();
  expect(seam.spawn).not.toHaveBeenCalled();
});
