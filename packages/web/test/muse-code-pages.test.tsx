import type { CliProviderName as SharedName } from '@haive/shared';
import type { CliProviderName as WebName } from '@/lib/api-client';
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createElement } from 'react';
import { createRenderer, textOf, findAll } from './render-tree';
const h = vi.hoisted(() => ({ get: vi.fn(), available: false }));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./render-tree')).reactHooks,
}));
vi.mock('next/link', () => ({
  default: (props: Record<string, unknown>) => createElement('a', props),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('name=muse-code'),
  useParams: () => ({ id: 'native' }),
}));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: { get: h.get },
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('@/lib/use-cli-login', () => ({ useCliLogin: () => ({ requireCliLogin: vi.fn() }) }));
vi.mock('@/components/cli-provider-form', () => ({
  CliProviderForm: () => createElement('div', null, 'Editable provider form'),
}));
vi.mock('@/components/cli-provider-test', () => ({ CliProviderTest: () => null }));
import NewPage from '../src/app/(app)/cli-providers/new/page';
import EditPage from '../src/app/(app)/cli-providers/[id]/page';
import ListPage from '../src/app/(app)/cli-providers/page';
const meta = () => ({
  name: 'muse-code',
  displayName: 'Muse Code',
  description: 'Native provider',
  defaultExecutable: 'muse',
  createAvailable: h.available,
  versionCache: null,
});
beforeEach(() => {
  vi.useFakeTimers();
  h.available = false;
  h.get.mockImplementation(async (path: string) => {
    if (path === '/cli-providers/catalog')
      return {
        providers: [
          meta(),
          { ...meta(), name: 'muse', displayName: 'Legacy Muse', createAvailable: true },
        ],
      };
    if (path === '/cli-providers/native')
      return {
        provider: { id: 'native', name: 'muse-code', label: 'Stored native row', cliArgs: [] },
      };
    if (path === '/usage-window') return { snapshots: [] };
    return { providers: [] };
  });
});
afterEach(() => vi.useRealTimers());
async function settle(view: ReturnType<typeof createRenderer>) {
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
  }
}
describe('Muse Code catalog visibility', () => {
  it('refuses a gated direct create URL', async () => {
    const view = createRenderer(() => createElement(NewPage));
    await settle(view);
    expect(textOf(view.tree())).toContain('not available');
    expect(textOf(view.tree())).not.toContain('Editable provider form');
  });
  it('allows an available create URL', async () => {
    h.available = true;
    const view = createRenderer(() => createElement(NewPage));
    await settle(view);
    expect(textOf(view.tree())).toContain('Editable provider form');
  });
  it('keeps existing-row edit metadata usable with gates off', async () => {
    const view = createRenderer(() => createElement(EditPage));
    await settle(view);
    expect(textOf(view.tree())).toContain('Stored native row');
    expect(textOf(view.tree())).toContain('Editable provider form');
  });
  it('filters only unavailable create cards and retains legacy creation', async () => {
    const view = createRenderer(() => createElement(ListPage));
    await settle(view);
    const links = findAll(view.tree(), (host) => host.tag === 'a').map((host) => host.props.href);
    expect(links).toContain('/cli-providers/new?name=muse');
    expect(links).not.toContain('/cli-providers/new?name=muse-code');
  });
});

it('keeps the public DTO provider union equal to the shared identity', () => {
  expectTypeOf<WebName>().toEqualTypeOf<SharedName>();
});
