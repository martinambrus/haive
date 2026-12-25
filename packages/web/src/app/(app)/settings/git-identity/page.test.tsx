// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import GitIdentityPage from './page';
import { buttons, createRenderer, fire, textOf } from '../../../../../test/render-tree';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../../../../../test/render-tree')).reactHooks,
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));

const h = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: h }));

beforeEach(() => {
  h.get.mockReset();
  h.put.mockReset().mockResolvedValue({ ok: true });
});

async function open() {
  const view = createRenderer(() => createElement(GitIdentityPage));
  await view.flush();
  return view;
}
async function trySave(view: ReturnType<typeof createRenderer>) {
  const save = buttons(view.tree(), /^save$/i)[0];
  if (save) fire.click(save);
  await view.flush();
}

describe('the git identity form', () => {
  it('offers no save after a failed read', async () => {
    h.get.mockRejectedValue(new Error('identity read refused'));
    const view = await open();
    await trySave(view);

    expect(h.put).not.toHaveBeenCalled();
    expect(buttons(view.tree(), /^save$/i)).toHaveLength(0);
    expect(textOf(view.tree())).toContain('identity read refused');
  });

  it('saves the values it read', async () => {
    h.get.mockResolvedValue({ gitName: 'Ada', gitEmail: 'ada@example.com' });
    const view = await open();
    await trySave(view);

    expect(h.put).toHaveBeenCalledWith('/user-settings/git-identity', {
      gitName: 'Ada',
      gitEmail: 'ada@example.com',
    });
  });
});
