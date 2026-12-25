// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import AccountPage from './page';
import { buttons, createRenderer, fire, textOf } from '../../../../../test/render-tree';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../../../../../test/render-tree')).reactHooks,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: { body: string }) => body,
}));
vi.mock('@/components/markdown/inline-markdown', () => ({
  InlineMarkdown: ({ body }: { body: string }) => body,
}));

const h = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: h }));

beforeEach(() => {
  h.get.mockReset();
  h.put.mockReset().mockResolvedValue({ ok: true });
});

async function open() {
  const view = createRenderer(() => createElement(AccountPage));
  await view.flush();
  return view;
}
async function trySave(view: ReturnType<typeof createRenderer>) {
  const save = buttons(view.tree(), /^save profile$/i)[0];
  if (save) fire.click(save);
  await view.flush();
}

describe('the account profile form', () => {
  it('offers no save after a failed read, and keeps the password card', async () => {
    h.get.mockRejectedValue(new Error('account read refused'));
    const view = await open();
    await trySave(view);

    expect(h.put).not.toHaveBeenCalled();
    expect(buttons(view.tree(), /^save profile$/i)).toHaveLength(0);
    expect(textOf(view.tree())).toContain('account read refused');
    expect(buttons(view.tree(), /^change password$/i)).toHaveLength(1);
  });

  it('saves the values it read', async () => {
    h.get.mockResolvedValue({ name: 'Ada', phone: '+1 555', email: 'ada@example.com' });
    const view = await open();
    await trySave(view);

    expect(h.put).toHaveBeenCalledWith('/user-settings/account', { name: 'Ada', phone: '+1 555' });
  });
});
