import { randomBytes } from 'node:crypto';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ create: vi.fn(), run: vi.fn(), inspect: vi.fn(), prepare: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  h.run.mockResolvedValue({ exitCode: 0 });
  h.inspect.mockResolvedValue({ exists: true, imageId: 'sha256:synthetic' });
  h.create.mockResolvedValue({ containerRowId: 'row', dockerContainerId: 'container' });
});
vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  tryCliAuthLock: async () => Object.assign(async () => {}, { assertHeld: async () => {} }),
}));
vi.mock('../src/sandbox/login-destinations.js', async (original) => ({
  ...(await original<object>()),
  prepareLoginVolumes: h.prepare,
}));
vi.mock('../src/sandbox/login-container.js', () => ({ createSandboxLoginContainer: h.create }));
vi.mock('../src/sandbox/docker-runner.js', () => ({
  defaultDockerRunner: { run: h.run, inspect: h.inspect },
}));
vi.mock('../src/cli-adapters/registry.js', () => ({
  cliAdapterRegistry: { has: () => true, get: () => ({ defaultExecutable: 'claude' }) },
}));
vi.mock('../src/cli-adapters/setup-token-command.js', () => ({
  buildSetupTokenCommand: () => ({ executable: 'claude', args: [] }),
}));

import { logger } from '@haive/shared';
import { handleLoginCreateJob } from '../src/queues/cli-exec/handlers.js';

afterEach(() => vi.restoreAllMocks());

it('returns a safe failure when the container insert binds environment secrets', async () => {
  const secret = randomBytes(24).toString('base64url');
  h.create.mockRejectedValueOnce(
    new DrizzleQueryError(
      'insert into containers (env_vars) values ($1)',
      [secret],
      new Error(secret),
    ),
  );
  const db = {
    query: {
      cliProviders: {
        findFirst: async () => ({ id: 'provider', userId: 'user', name: 'claude-code' }),
      },
    },
  };
  // The shared serializer itself is exercised with the real DB control; do not print a fixture here.
  vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  const result = await handleLoginCreateJob(db as never, {
    providerId: 'provider',
    userId: 'user',
  });
  expect(result.ok).toBe(false);
  const text = JSON.stringify(result);
  expect(
    Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).some((part) =>
      text.includes(part),
    ),
  ).toBe(false);
  expect(h.create).toHaveBeenCalledOnce();
});

const provider = () => ({
  id: 'provider',
  userId: 'user',
  name: 'claude-code' as const,
  authMode: 'subscription' as const,
  isolateAuth: false,
});
const makeDb = (row = provider()) => ({
  query: { cliProviders: { findFirst: vi.fn(async () => ({ ...row })) } },
});
const payload = { providerId: 'provider', userId: 'user' };
it('returns a failure when login container creation fails', async () => {
  h.create.mockRejectedValueOnce(new Error('create failed'));
  expect(await handleLoginCreateJob(makeDb() as never, payload)).toMatchObject({ ok: false });
});

it('passes the API-owned attempt lease to Docker creation', async () => {
  const result = await handleLoginCreateJob(
    makeDb() as never,
    { ...payload, leaseId: 'api-attempt' },
    async () => true,
  );
  expect(result.ok).toBe(true);
  expect(h.create).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ leaseId: 'api-attempt' }),
  );
});

it.each(['gone', 'unknown'] as const)(
  'uses the chown removal outcome %s to settle tracking',
  async (containerRemoval) => {
    const { pendingCodexAuthEffects } = await import('../src/sandbox/codex-auth-effect.js');
    const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
    const row = { ...provider(), name: 'codex' as const, userId: crypto.randomUUID() };
    const db = {
      query: {
        cliProviders: { findFirst: async () => row },
        codexTerminalAuth: { findFirst: async () => undefined },
      },
    };
    h.run.mockResolvedValue({ exitCode: null, timedOut: true, containerRemoval });
    expect(
      await handleLoginCreateJob(db as never, { providerId: row.id, userId: row.userId }),
    ).toMatchObject({ ok: true });
    expect(h.run).toHaveBeenCalled();
    expect(pendingCodexAuthEffects(cliAuthScope(row))).toHaveLength(
      containerRemoval === 'gone' ? 0 : 1,
    );
  },
);
it('tracks the whole login job while delegated volume preparation is unfinished', async () => {
  const { pendingCodexAuthEffects } = await import('../src/sandbox/codex-auth-effect.js');
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const row = { ...provider(), name: 'codex' as const, userId: crypto.randomUUID() };
  const db = {
    query: {
      cliProviders: { findFirst: async () => row },
      codexTerminalAuth: { findFirst: async () => undefined },
    },
  };
  const entered = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  h.prepare.mockImplementationOnce(async () => {
    entered.resolve();
    await finish.promise;
  });
  const work = handleLoginCreateJob(db as never, { providerId: row.id, userId: row.userId });
  await entered.promise;
  try {
    expect(pendingCodexAuthEffects(cliAuthScope(row))).toHaveLength(1);
  } finally {
    finish.resolve();
    await work;
  }
  expect(pendingCodexAuthEffects(cliAuthScope(row))).toHaveLength(0);
});

it('returns the daemon safe text from a real Codex login create rejection', async () => {
  const real = await vi.importActual<typeof import('../src/sandbox/login-container.js')>(
    '../src/sandbox/login-container.js',
  );
  const row = { ...provider(), name: 'codex' as const, userId: crypto.randomUUID() };
  const db = {
    query: {
      cliProviders: { findFirst: async () => row },
      codexTerminalAuth: { findFirst: async () => undefined },
    },
  };
  h.create.mockImplementationOnce((database, opts) =>
    real.createSandboxLoginContainer(database, {
      ...opts,
      docker: {
        createContainer: async () => {
          throw new Error('daemon refused the requested login image');
        },
      },
    }),
  );
  expect(
    await handleLoginCreateJob(db as never, { providerId: row.id, userId: row.userId }),
  ).toMatchObject({ ok: false, error: 'daemon refused the requested login image' });
});
