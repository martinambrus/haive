import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { GlobalKbStatusPanel } from './global-kb-status-panel';
import { api } from '@/lib/api-client';
import { createRenderer, textOf } from '../../test/render-tree';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../test/render-tree')).reactHooks,
}));
vi.mock('@/lib/api-client', () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const config = {
  enabled: true,
  mode: 'external',
  ollamaUrl: 'http://ollama:11434',
  embedModel: 'qwen3-embedding:4b',
  embedDimensions: 2560,
  canEnforce: false,
  connectionStringUnreadable: true,
};
const NOTE = 'The stored connection string is unreadable, enter it again.';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.post).mockResolvedValue({ ok: true, message: 'OK' });
});
afterEach(() => vi.unstubAllGlobals());

async function panel(overrides: Record<string, unknown> = {}) {
  vi.mocked(api.get).mockResolvedValue({ ...config, ...overrides });
  const view = createRenderer(() =>
    createElement(GlobalKbStatusPanel, { repositoryId: null, cliProviderId: null }),
  );
  view.draw();
  await view.flush();
  return textOf(view.tree());
}

describe('the status panel with an unreadable connection string', () => {
  it('does not call an external store healthy for a user who cannot test it', async () => {
    const text = await panel();
    expect(text).toContain(NOTE);
    expect(text).toContain('Fix Settings');
  });

  it('keeps the built-in store healthy, which needs no string', async () => {
    const text = await panel({ mode: 'internal' });
    expect(text).not.toContain(NOTE);
    expect(text).toContain('Add Global House KB');
  });
});
