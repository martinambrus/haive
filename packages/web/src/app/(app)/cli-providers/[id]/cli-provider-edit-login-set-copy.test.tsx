import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import {
  buttons,
  createRenderer,
  findAll,
  norm,
  textOf,
  type Host,
} from '../../../../../test/render-tree';
import EditCliProviderPage from './page';
import { ClaudeUsageAuth } from '@/components/claude-usage-auth';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../../../../test/render-tree')).reactHooks,
}));
vi.mock('next/link', () => ({ default: ({ children }: { children: unknown }) => children }));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'a' }) }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle() {} }));
vi.mock('@/components/cli-provider-form', () => ({ CliProviderForm: () => null }));
vi.mock('@/components/cli-provider-test', () => ({ CliProviderTest: () => null }));
const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<typeof import('@/lib/api-client')>()),
  api: h,
}));

vi.mock('@/components/markdown/inline-markdown', () => ({
  InlineMarkdown: ({ body, className }: { body: string; className: string }) =>
    createElement('div', { className }, body),
}));

const SENTENCE =
  'Your Claude Code rows share a login by auth mode unless isolated. Pasted tokens go only to rows using the same address. Log in also covers rows connecting directly to Anthropic. Sign out and Connect or Disconnect usage affect the whole set. Deleting a token clears it across the set unless you also change the address. After you delete a token, status stays unchanged until the next Test or run.';

function sentenceHosts(root: Host): Host[] {
  const want = norm(SENTENCE);
  const has = (host: Host) => norm(textOf(host)).includes(want);
  return findAll(
    root,
    (host) => has(host) && !host.kids.some((k) => typeof k !== 'string' && has(k)),
  );
}

function answer(
  name: string,
  usage: {
    connected: boolean;
    dead?: boolean;
    authMode?: 'subscription' | 'api_key';
    isolateAuth?: boolean;
  },
) {
  const provider = {
    id: 'a',
    userId: 'u',
    name,
    label: 'Row a',
    enabled: true,
    authMode: usage.authMode ?? 'subscription',
    authStatus: 'ok',
    isolateAuth: usage.isolateAuth ?? false,
    envVars: {},
    cliArgs: [],
  };
  h.get.mockImplementation(async (path: string) => {
    if (path === '/cli-providers/a') return { provider };
    if (path === '/cli-providers/catalog')
      return { providers: [{ name, description: 'd', defaultExecutable: name }] };
    if (path === '/cli-providers') return { providers: [provider] };
    if (path === '/usage-window')
      return {
        snapshots: usage.dead ? [{ providerId: 'a', status: 'needs_reconnect' }] : [],
      };
    if (path === '/cli-providers/a/usage-auth')
      return { connected: usage.connected, connectedAt: null };
    return {};
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  h.get.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('login set copy on the edit page and the usage card', () => {
  it('shows the login-set sentence once on a claude-code row, in a readable colour', async () => {
    answer('claude-code', { connected: true });
    const view = createRenderer(() => createElement(EditCliProviderPage));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    const hosts = sentenceHosts(view.tree());
    expect(hosts).toHaveLength(1);
    const classes = String(hosts[0]!.props.className ?? '').split(/\s+/);
    expect(classes).toContain('text-neutral-400');
    expect(classes).not.toContain('text-neutral-600');
    expect(classes).not.toContain('text-neutral-700');
  });

  it('does not show the sentence on a codex row', async () => {
    answer('codex', { connected: false });
    const view = createRenderer(() => createElement(EditCliProviderPage));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(textOf(view.tree())).toContain('Configuration');
    expect(sentenceHosts(view.tree())).toHaveLength(0);
  });

  it('says on a dead-token usage card that Disconnect removes the token from the whole login set', async () => {
    answer('claude-code', { connected: true, dead: true });
    const view = createRenderer(() =>
      createElement(ClaudeUsageAuth, {
        providerId: 'a',
        authMode: 'subscription',
        isolateAuth: false,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    const text = textOf(view.tree());
    expect(text).toContain('Token expired');
    expect(text).not.toContain('duplicate');
    expect(norm(text)).toContain('every row that shares');
    expect(buttons(view.tree(), /^reconnect$/i)).toHaveLength(1);
    expect(buttons(view.tree(), /^disconnect$/i)).toHaveLength(1);
  });
});

it.each([false, true])(
  'API-key edit page offers no usage authorization (legacy=%s)',
  async (legacy) => {
    answer('claude-code', { connected: legacy, dead: legacy, authMode: 'api_key' });
    const view = createRenderer(() => createElement(EditCliProviderPage));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(buttons(view.tree(), /^reconnect$/i)).toHaveLength(0);
    expect(buttons(view.tree(), /^connect usage tracking$/i)).toHaveLength(0);
    expect(buttons(view.tree(), /^disconnect$/i)).toHaveLength(legacy ? 1 : 0);
    expect(textOf(view.tree())).not.toContain('Token expired');
  },
);
it('isolated usage card says Disconnect removes only this row’s token', async () => {
  answer('claude-code', { connected: true, dead: true, isolateAuth: true });
  const view = createRenderer(() => createElement(EditCliProviderPage));
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  expect(norm(textOf(view.tree()))).toContain('from this row');
  expect(norm(textOf(view.tree()))).not.toContain('from every row');
});
