import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { buttons, createRenderer, fire, textOf } from '../../../../test/render-tree';
import CliProvidersPage from './page';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../../../test/render-tree')).reactHooks,
}));
vi.mock('next/link', () => ({ default: ({ children }: { children: unknown }) => children }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle() {} }));
vi.mock('@/lib/use-cli-login', () => ({ useCliLogin: () => ({ requireCliLogin() {} }) }));
vi.mock('@/components/cli-upgrade-all', () => ({ CliUpgradeAll: () => null }));
vi.mock('@/components/markdown/markdown-view', () => ({ MarkdownView: () => null }));
vi.mock('@/components/action-menu', () => ({
  ActionMenu: ({
    items,
  }: {
    items: ({ key: string; label: string; onClick?: () => void } | false)[];
  }) =>
    items
      .filter(Boolean)
      .map(
        (item) =>
          item && createElement('button', { key: item.key, onClick: item.onClick }, item.label),
      ),
}));
const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<typeof import('@/lib/api-client')>()),
  api: h,
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('aborts sign-out polling when the providers page unmounts', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('confirm', () => true);
  h.post.mockResolvedValue({ jobId: '42' });
  h.get.mockImplementation(async (path: string) => {
    if (path === '/cli-providers')
      return {
        providers: [
          {
            id: 'p',
            name: 'codex',
            label: 'Codex',
            enabled: true,
            authStatus: 'ok',
            envVars: {},
            cliArgs: [],
          },
        ],
      };
    if (path === '/cli-providers/catalog') return { providers: [{ name: 'codex' }] };
    if (path === '/usage-window') return { snapshots: [] };
    return { status: 'pending', state: 'waiting' };
  });
  let mounted = true;
  const view = createRenderer(() => (mounted ? createElement(CliProvidersPage) : null));
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  fire.click(buttons(view.tree(), /^sign out$/i)[0]!);
  await vi.advanceTimersByTimeAsync(0);
  const signal = h.post.mock.calls[0]?.[2] as AbortSignal | undefined;
  mounted = false;
  view.draw();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(signal?.aborted).toBe(true);
  expect(h.get.mock.calls.filter(([path]) => path.includes('/sign-out/'))).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('offers Log in after a completed sign-out without running Test first', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('confirm', () => true);
  let authStatus = 'ok';
  h.post.mockResolvedValue({ jobId: '7' });
  h.get.mockImplementation(async (path: string) => {
    if (path === '/cli-providers')
      return {
        providers: [
          {
            id: 'p',
            name: 'codex',
            label: 'Codex',
            enabled: true,
            authMode: 'subscription',
            authStatus,
            envVars: {},
            cliArgs: [],
          },
        ],
      };
    if (path === '/cli-providers/catalog') return { providers: [{ name: 'codex' }] };
    if (path === '/usage-window') return { snapshots: [] };
    if (path.includes('/sign-out/')) {
      // The worker resets the row to 'unknown' when it removes the auth volume.
      authStatus = 'unknown';
      return {
        status: 'done',
        result: { ok: true, removed: ['haive_cli_auth_codex'], failed: [] },
      };
    }
    return { status: 'pending', state: 'waiting' };
  });
  const view = createRenderer(() => createElement(CliProvidersPage));
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  expect(buttons(view.tree(), /^sign out$/i)).toHaveLength(1);
  expect(buttons(view.tree(), /^log in$/i)).toHaveLength(0);
  fire.click(buttons(view.tree(), /^sign out$/i)[0]!);
  // The job answers done on its first poll, so no poll delay is armed: flushing the pending
  // promises is enough for the sign-out to finish and the page to reload the row.
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  expect(buttons(view.tree(), /^log in$/i)).toHaveLength(1);
  expect(buttons(view.tree(), /^sign out$/i)).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['unknown', 'ok'])(
  'offers Sign out on both rows and clears both Test states when the sibling was %s',
  async (status) => {
    vi.useFakeTimers();
    vi.stubGlobal('confirm', () => true);
    let signedOut = false;
    h.post.mockResolvedValue({ jobId: crypto.randomUUID() });
    const shared = { name: 'codex', enabled: true, authMode: 'subscription', isolateAuth: false };
    h.get.mockImplementation(async (path: string) => {
      if (path === '/cli-providers')
        return {
          providers: [
            {
              ...shared,
              id: 'a',
              userId: 'u',
              label: 'Codex A',
              authStatus: signedOut ? 'unknown' : 'ok',
              authLastCheckedAt: '2026-01-02T10:00:39.000Z',
              envVars: {},
              cliArgs: [],
            },
            {
              ...shared,
              id: 'b',
              userId: 'u',
              label: 'Codex B',
              authStatus: signedOut ? 'unknown' : status,
              authLastCheckedAt: '2026-01-02T10:00:00.000Z',
              envVars: {},
              cliArgs: [],
            },
          ],
        };
      if (path.includes('/test/')) {
        return { status: 'done', result: { ok: true, cli: { ok: true, authStatus: 'ok' } } };
      }
      if (path.includes('/sign-out/')) {
        signedOut = true;
        return { status: 'done', result: { ok: true, removed: [], failed: [] } };
      }
      if (path === '/cli-providers/catalog') return { providers: [{ name: 'codex' }] };
      if (path === '/usage-window') return { snapshots: [] };
      return { status: 'pending', state: 'waiting' };
    });
    const view = createRenderer(() => createElement(CliProvidersPage));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    fire.click(buttons(view.tree(), /^test$/i)[0]!);
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    // Row A verified the shared login more recently than row B.
    expect(buttons(view.tree(), /^sign out$/i)).toHaveLength(2);
    expect(buttons(view.tree(), /^log in$/i)).toHaveLength(0);

    fire.click(buttons(view.tree(), /^sign out$/i)[1]!);
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    // Signing out via B also invalidates A's cached successful Test.
    expect(buttons(view.tree(), /^sign out$/i)).toHaveLength(0);
    expect(buttons(view.tree(), /^log in$/i)).toHaveLength(2);
  },
);

it.each(['completed', 'superseded', 'outcomeUnknown'])(
  'keeps independent Test failures and clears a sign-out that may have happened (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    vi.stubGlobal('confirm', () => true);
    const shared = {
      userId: 'u',
      name: 'codex',
      enabled: true,
      authMode: 'api_key',
      isolateAuth: false,
      cliArgs: [],
    };
    const providers = [
      { ...shared, id: 'a', label: 'Login', authStatus: 'ok', envVars: {} },
      {
        ...shared,
        id: 'b',
        label: 'Gateway',
        authStatus: 'auth_denied',
        envVars: { OPENAI_BASE_URL: 'https://gateway.test' },
      },
    ];
    h.post.mockResolvedValue({ jobId: '7' });
    h.get.mockImplementation(async (path: string) => {
      if (path === '/cli-providers') return { providers };
      if (path === '/cli-providers/catalog') return { providers: [{ name: 'codex' }] };
      if (path === '/usage-window') return { snapshots: [] };
      if (path.includes('/test/')) {
        const cli = path.includes('/a/')
          ? { ok: true, authStatus: 'ok', detail: 'Login verified' }
          : { ok: false, authStatus: 'auth_denied', error: 'Gateway rejected the key' };
        return { status: 'done', result: { ok: cli.ok, cli } };
      }
      if (path.includes('/sign-out/')) {
        if (outcome === 'completed') for (const row of providers) row.authStatus = 'unknown';
        return {
          status: 'done',
          result: {
            ok: outcome !== 'outcomeUnknown',
            superseded: outcome === 'superseded',
            outcomeUnknown: outcome === 'outcomeUnknown',
            removed: [],
            failed: [],
          },
        };
      }
      throw new Error(path);
    });
    const view = createRenderer(() => createElement(CliProvidersPage));
    const flush = async () => {
      await vi.advanceTimersByTimeAsync(0);
      view.draw();
    };
    await flush();
    for (const i of [0, 1]) {
      fire.click(buttons(view.tree(), /^test$/i)[i]!);
      await flush();
    }
    expect(textOf(view.tree())).toContain('Login verified');
    expect(textOf(view.tree())).toContain('Gateway rejected the key');
    fire.click(buttons(view.tree(), /^sign out$/i)[0]!);
    await flush();
    expect(textOf(view.tree()).includes('Login verified')).toBe(outcome === 'superseded');
    expect(textOf(view.tree())).toContain('Gateway rejected the key');
  },
);
