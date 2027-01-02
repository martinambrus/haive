import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<object>()),
  logger: { child: () => ({ info: vi.fn(), error: h.error, warn: h.warn }) },
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  tryCliAuthLock: async () => Object.assign(async () => {}, { assertHeld: async () => {} }),
}));
import { safeErrorMessage } from '@haive/shared/logger';
import { createSandboxLoginContainer } from '../src/sandbox/login-container.js';
import { pendingCodexAuthEffects } from '../src/sandbox/codex-auth-effect.js';
import { cliAuthScope } from '@haive/shared/cli-auth-state';

async function attempt(createError?: Error, cleanupError?: Error) {
  const provider = {
    id: 'provider',
    userId: crypto.randomUUID(),
    name: 'codex',
    authMode: 'subscription',
    isolateAuth: false,
  } as const;
  const insertError = new Error('original insert failure');
  const db = {
    query: {},
    insert: () => ({
      values: () => ({
        returning: async () => {
          throw insertError;
        },
      }),
    }),
  };
  const value = randomBytes(12).toString('hex');
  const create = vi.fn(async (opts: { Env?: string[]; Cmd?: string[] }) => {
    expect(opts.Env).toContain(`FOO=${value}`);
    expect(opts.Cmd).toEqual(['codex', 'login']);
    if (createError) throw createError;
    return {
      id: 'container',
      remove: async () => {
        if (cleanupError) throw cleanupError;
      },
    };
  });
  const error = await createSandboxLoginContainer(db as never, {
    provider: provider as never,
    commandSpec: { command: 'codex', args: ['login'], env: { FOO: value } },
    imageTag: 'fixture',
    docker: {
      createContainer: create,
    } as never,
  }).catch((err: unknown) => err);
  expect(create).toHaveBeenCalledOnce();
  return { error, provider, insertError };
}
it('shows the daemon cause while keeping ambiguous creation discoverable', async () => {
  const cause = new Error('daemon connection reset');
  const { error, provider } = await attempt(cause);
  expect(safeErrorMessage(error)).toBe(safeErrorMessage(cause));
  expect(pendingCodexAuthEffects(cliAuthScope(provider))).toHaveLength(1);
});
it('shows and logs the insert cause plus the cleanup failure while retaining discovery', async () => {
  const cleanup = new Error('daemon remove unavailable');
  const { error, provider, insertError } = await attempt(undefined, cleanup);
  expect(safeErrorMessage(error)).toBe(safeErrorMessage(insertError));
  expect(h.error).toHaveBeenCalledWith(
    expect.objectContaining({ err: insertError }),
    'failed to persist login container row',
  );
  expect(h.warn).toHaveBeenCalledWith(
    expect.objectContaining({ err: cleanup }),
    'docker remove failed',
  );
  expect(pendingCodexAuthEffects(cliAuthScope(provider))).toHaveLength(1);
});
it.each([400, 404, 409])(
  'a definite daemon refusal %s retires creation tracking',
  async (statusCode) => {
    const cause = Object.assign(new Error('daemon refused creation'), { statusCode });
    const { error, provider } = await attempt(cause);
    expect(safeErrorMessage(error)).toBe(cause.message);
    expect(pendingCodexAuthEffects(cliAuthScope(provider))).toHaveLength(0);
  },
);
