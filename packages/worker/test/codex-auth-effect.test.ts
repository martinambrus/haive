import { beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
const h = vi.hoisted(() => ({ events: [] as string[], lost: false, loseDuringRead: false }));
vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  assertCliAuthLockOwner: async () => {
    h.events.push('assert');
    if (h.lost) throw new Error('synthetic lock loss');
  },
}));
import { withCodexAuthEffect } from '../src/sandbox/codex-auth-effect.js';
const provider = {
  id: 'provider',
  userId: 'user',
  name: 'codex',
  authMode: 'subscription',
  isolateAuth: false,
} as const;
const db = {
  query: {
    codexTerminalAuth: {
      findFirst: async () => {
        h.events.push('read');
        if (h.loseDuringRead) h.lost = true;
        return undefined;
      },
    },
  },
} as unknown as Database;
beforeEach(() => {
  h.events = [];
  h.lost = false;
  h.loseDuringRead = false;
});
it('performs no effect when the API backend is lost during the claim read', async () => {
  h.loseDuringRead = true;
  const effect = vi.fn();
  await expect(withCodexAuthEffect(db, provider, effect, 123)).rejects.toThrow(
    'synthetic lock loss',
  );
  expect(effect).not.toHaveBeenCalled();
});
it('performs no effect when the delegated lock was lost', async () => {
  h.lost = true;
  const effect = vi.fn();
  await expect(withCodexAuthEffect(db, provider, effect, 123)).rejects.toThrow(
    'synthetic lock loss',
  );
  expect(effect).not.toHaveBeenCalled();
  expect(h.events).toEqual(['read', 'assert']);
});

it('tracks a delegated effect after its backend ends until the operation really finishes', async () => {
  const { pendingCodexAuthEffects } = await import('../src/sandbox/codex-auth-effect.js');
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const work = withCodexAuthEffect(
    db,
    provider,
    async () => {
      entered.resolve();
      await finish.promise;
    },
    123,
  );
  await entered.promise;
  h.lost = true;
  try {
    expect(pendingCodexAuthEffects(cliAuthScope(provider))).toHaveLength(1);
    // The caller can stop waiting without retiring the underlying operation.
    await expect(Promise.race([work, Promise.resolve('caller timeout')])).resolves.toBe(
      'caller timeout',
    );
    const laterEffect = vi.fn();
    await expect(withCodexAuthEffect(db, provider, laterEffect, 123)).rejects.toThrow(
      'synthetic lock loss',
    );
    expect(laterEffect).not.toHaveBeenCalled();
    expect(pendingCodexAuthEffects(cliAuthScope(provider))).toHaveLength(1);
  } finally {
    finish.resolve();
    await work;
  }
  expect(pendingCodexAuthEffects(cliAuthScope(provider))).toHaveLength(0);
});

it('retains a timed-out helper whose cleanup is unconfirmed', async () => {
  const { trackCodexAuthEffect, pendingCodexAuthEffects } =
    await import('../src/sandbox/codex-auth-effect.js');
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const owner = { ...provider, userId: 'timeout-user' };
  await trackCodexAuthEffect(
    owner,
    async () => ({ timedOut: true }),
    (result) => !result.timedOut,
  );
  expect(pendingCodexAuthEffects(cliAuthScope(owner))).toHaveLength(1);
});

it('cleanup confirmation retires only settled entries from its inspected snapshot', async () => {
  const { trackCodexAuthEffect, pendingCodexAuthEffects, confirmCodexAuthEffectCleanup } =
    await import('../src/sandbox/codex-auth-effect.js');
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const owner = { ...provider, userId: 'cleanup-user' };
  const scope = cliAuthScope(owner);
  const finish = Promise.withResolvers<void>();
  const work = trackCodexAuthEffect(
    owner,
    () => finish.promise,
    () => false,
  );
  const snapshot = pendingCodexAuthEffects(scope);
  confirmCodexAuthEffectCleanup(scope, snapshot);
  expect(pendingCodexAuthEffects(scope)).toHaveLength(1);
  finish.resolve();
  await work;
  const laterFinish = Promise.withResolvers<void>();
  const later = trackCodexAuthEffect(owner, () => laterFinish.promise);
  confirmCodexAuthEffectCleanup(scope, snapshot);
  expect(pendingCodexAuthEffects(scope)).toHaveLength(1);
  laterFinish.resolve();
  await later;
  expect(pendingCodexAuthEffects(scope)).toHaveLength(0);
});
