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
});
