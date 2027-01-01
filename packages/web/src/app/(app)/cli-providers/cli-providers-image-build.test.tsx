import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import {
  buttons,
  createRenderer,
  findAll,
  fire,
  isDisabled,
  textOf,
  type Host,
} from '../../../../test/render-tree';
import CliProvidersPage from './page';
import { IMAGE_BUILDING_REASON, IMAGE_FAILED_REASON } from '@/lib/cli-image-build';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../../../test/render-tree')).reactHooks,
}));
vi.mock('lucide-react', async (original) => ({
  ...(await original<typeof import('lucide-react')>()),
  LoaderCircle: () => createElement('svg'),
}));
vi.mock('next/link', () => ({ default: ({ children }: { children: unknown }) => children }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle() {} }));
const login = vi.hoisted(() => ({ request: null as { providerId: string } | null }));
vi.mock('@/lib/use-cli-login', () => ({
  useCliLogin: () => ({ requireCliLogin() {}, request: login.request }),
}));
vi.mock('@/components/cli-upgrade-all', () => ({
  CliUpgradeAll: ({ onUpgrade }: { onUpgrade: (ids: string[]) => void }) =>
    createElement('button', { onClick: () => onUpgrade(['p']) }, 'Upgrade everything'),
}));
vi.mock('@/components/action-menu', () => ({
  ActionMenu: ({
    items,
  }: {
    items: (
      | { key: string; label: string; onClick?: () => void; disabled?: boolean; title?: string }
      | false
      | null
    )[];
  }) =>
    items
      .filter(Boolean)
      .map(
        (item) =>
          item &&
          createElement(
            'button',
            { key: item.key, onClick: item.onClick, disabled: item.disabled, title: item.title },
            item.label,
          ),
      ),
}));
const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  probe: vi.fn(),
}));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<typeof import('@/lib/api-client')>()),
  api: h,
}));
vi.mock('@/lib/cli-jobs', async (original) => ({
  ...(await original<typeof import('@/lib/cli-jobs')>()),
  runCliProbe: h.probe,
}));

type Status = 'idle' | 'building' | 'ready' | 'failed';
const state = {
  status: 'ready' as Status,
  error: null as string | null,
  authStatus: 'ok',
  version: '1.0',
};

function provider() {
  return {
    id: 'p',
    userId: 'u',
    name: 'codex',
    label: 'Codex',
    enabled: true,
    authMode: 'subscription',
    authStatus: state.authStatus,
    isolateAuth: false,
    envVars: {},
    cliArgs: [],
    cliVersion: state.version,
    sandboxImageBuildStatus: state.status,
    sandboxImageBuildError: state.error,
  };
}

const catalog = {
  providers: [
    { name: 'claude-code' },
    {
      name: 'codex',
      description: 'd',
      versionPinnable: true,
      versionCache: { versions: ['2.0', '1.0'] },
    },
  ],
};

const listCalls = () => h.get.mock.calls.filter(([path]) => path === '/cli-providers');
const pollCalls = () => listCalls().filter(([, signal]) => signal !== undefined);

function fakeDocument() {
  const doc = {
    hidden: false,
    listeners: [] as (() => void)[],
    addEventListener: (_: string, fn: () => void) => doc.listeners.push(fn),
    removeEventListener: (_: string, fn: () => void) => {
      doc.listeners = doc.listeners.filter((l) => l !== fn);
    },
  };
  vi.stubGlobal('document', doc);
  return doc;
}

async function mount() {
  const view = createRenderer(() => createElement(CliProvidersPage));
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  return view;
}

const menuButton = (root: Host, name: RegExp) => buttons(root, name)[0]!;
const inlineLogin = (root: Host) =>
  buttons(root, /^log in$/i).filter((b) => b.props.type === 'button');

beforeEach(() => {
  vi.useFakeTimers();
  h.get.mockReset();
  h.post.mockReset();
  h.patch.mockReset();
  h.probe.mockReset();
  login.request = null;
  state.status = 'ready';
  state.error = null;
  state.authStatus = 'ok';
  state.version = '1.0';
  h.get.mockImplementation(async (path: string) => {
    if (path === '/cli-providers') return { providers: [provider()] };
    if (path === '/cli-providers/catalog') return catalog;
    if (path === '/usage-window') return { snapshots: [] };
    if (path === '/cli-providers/usage-auth') return { providers: [] };
    return {};
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('image build state on the providers list', () => {
  it('P1 shows the rebuilding badge with its version only on a building row', async () => {
    fakeDocument();
    state.status = 'building';
    let view = await mount();
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image · 1.0');
    state.status = 'ready';
    view = await mount();
    expect(textOf(view.tree())).not.toContain('Rebuilding sandbox image');
  });

  it('P2 shows the stored error and Rebuild image, which posts the build and reloads', async () => {
    fakeDocument();
    state.status = 'failed';
    state.error = 'step 4 failed: npm ERR';
    let finish!: () => void;
    h.post.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            state.status = 'building';
            resolve();
          };
        }),
    );
    const view = await mount();
    expect(textOf(view.tree())).toContain('Image build failed');
    expect(textOf(view.tree())).toContain('step 4 failed: npm ERR');
    fire.click(buttons(view.tree(), /^rebuild image$/i)[0]!);
    view.draw();
    expect(h.post.mock.calls[0]?.[0]).toBe('/cli-providers/p/sandbox-image/build');
    expect(isDisabled(buttons(view.tree(), /^starting\.\.\.$/i)[0]!)).toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image');
    expect(textOf(view.tree())).not.toContain('step 4 failed');
  });

  it('P3 shows no failed block for a ready row holding stale error text', async () => {
    fakeDocument();
    state.error = 'old failure';
    const view = await mount();
    expect(textOf(view.tree())).not.toContain('old failure');
    expect(textOf(view.tree())).not.toContain('Image build failed');
    expect(buttons(view.tree(), /^rebuild image$/i)).toHaveLength(0);
  });

  it('P4 repeats only the provider list at the interval', async () => {
    fakeDocument();
    state.status = 'building';
    h.get.mockImplementation(async (path: string) => {
      if (path === '/cli-providers')
        return { providers: [{ ...provider(), name: 'claude-code', label: 'Claude' }] };
      if (path === '/cli-providers/catalog') return catalog;
      if (path === '/usage-window') return { snapshots: [] };
      if (path === '/cli-providers/usage-auth') return { providers: [] };
      return {};
    });
    await mount();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(pollCalls()).toHaveLength(2);
    const count = (path: string) => h.get.mock.calls.filter(([p]) => p === path).length;
    expect(count('/cli-providers/catalog')).toBe(1);
    expect(count('/usage-window')).toBe(1);
    expect(count('/cli-providers/usage-auth')).toBe(1);
  });

  it('P5 stops once the row is ready', async () => {
    fakeDocument();
    state.status = 'building';
    const view = await mount();
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image');
    state.status = 'ready';
    await vi.advanceTimersByTimeAsync(3000);
    view.draw();
    expect(textOf(view.tree())).not.toContain('Rebuilding sandbox image');
    const before = listCalls().length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(listCalls()).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('P6 starts no poll when nothing is building', async () => {
    fakeDocument();
    await mount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(listCalls()).toHaveLength(1);
  });

  it('P7 holds requests while the tab is hidden and reads at once on return', async () => {
    const doc = fakeDocument();
    state.status = 'building';
    doc.hidden = true;
    await mount();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollCalls()).toHaveLength(0);
    doc.hidden = false;
    for (const listener of doc.listeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(pollCalls()).toHaveLength(1);
  });

  it('P8 aborts and clears its timer on unmount', async () => {
    fakeDocument();
    state.status = 'building';
    let mounted = true;
    const view = createRenderer(() => (mounted ? createElement(CliProvidersPage) : null));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    await vi.advanceTimersByTimeAsync(3000);
    const signal = pollCalls()[0]?.[1] as AbortSignal | undefined;
    expect(signal).toBeDefined();
    mounted = false;
    view.draw();
    expect(signal?.aborted).toBe(true);
    const before = listCalls().length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(listCalls()).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('P9 gates Test and both Log in entries by the build state', async () => {
    fakeDocument();
    state.authStatus = 'unknown';
    for (const [status, reason] of [
      ['building', IMAGE_BUILDING_REASON],
      ['failed', IMAGE_FAILED_REASON],
    ] as const) {
      state.status = status;
      const view = await mount();
      for (const name of [/^test$/i, /^log in$/i]) {
        const button = menuButton(view.tree(), name);
        expect(isDisabled(button)).toBe(true);
        expect(button.props.title).toBe(reason);
      }
    }
    state.status = 'ready';
    const ready = await mount();
    expect(isDisabled(menuButton(ready.tree(), /^test$/i))).toBe(false);
    expect(isDisabled(menuButton(ready.tree(), /^log in$/i))).toBe(false);
  });

  async function failedTest(
    name: string,
    authMode: string,
    authStatus: string,
    error: string,
    gateway = true,
    cliArgs: string[] = [],
  ) {
    fakeDocument();
    const row = {
      ...provider(),
      name,
      label: name,
      authMode,
      cliArgs,
      envVars:
        gateway && name === 'codex' && authMode === 'api_key'
          ? { OPENAI_BASE_URL: 'https://gateway.test' }
          : {},
    };
    h.get.mockImplementation(async (path: string) => {
      if (path === '/cli-providers') return { providers: [row] };
      if (path === '/cli-providers/catalog') return catalog;
      return { snapshots: [] };
    });
    h.probe.mockResolvedValue({
      ok: false,
      cli: { ok: false, authStatus, error },
    });
    const view = await mount();
    fire.click(menuButton(view.tree(), /^test$/i));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    return view.tree();
  }

  it('offers Log in when the Codex row overrides the gateway model provider', async () => {
    const tree = await failedTest('codex', 'api_key', 'auth_denied', 'Please sign in', true, [
      '-c model_provider="openai"',
    ]);
    expect(buttons(tree, /^log in$/i)).toHaveLength(2);
    expect(textOf(tree)).toContain('login denied');
  });

  it('offers both Log in controls for a codex key row without a gateway', async () => {
    const tree = await failedTest('codex', 'api_key', 'auth_denied', 'Please sign in', false);
    expect(buttons(tree, /^log in$/i)).toHaveLength(2);
    expect(textOf(tree)).toContain('login denied');
  });

  it.each(['auth_expired', 'auth_denied', 'timeout', 'unknown', 'rate_limited', 'network_error'])(
    'keeps the API-key failure visible on the list for %s',
    async (status) => {
      const tree = await failedTest('codex', 'api_key', status, 'Probe failed');
      expect(inlineLogin(tree)).toHaveLength(0);
      expect(textOf(tree)).not.toMatch(/login (expired|denied)/i);
      expect(buttons(tree, /^log in$/i)).toHaveLength(0);
      expect(textOf(tree)).toContain('Probe failed');
    },
  );

  it.each([
    ['codex', 'api_key'],
    ['codex', 'subscription'],
    ['claude-code', 'api_key'],
    ['claude-code', 'subscription'],
  ] as const)('handles a %s unknown error for %s on the list', async (name, authMode) => {
    const tree = await failedTest(name, authMode, 'unknown_error', 'HTTP 502 Bad Gateway');
    if (authMode === 'subscription') {
      expect(inlineLogin(tree)).toHaveLength(1);
      return;
    }
    expect(inlineLogin(tree)).toHaveLength(0);
    expect(textOf(tree)).toContain('HTTP 502 Bad Gateway');
    expect(textOf(tree)).not.toContain('Not logged in');
  });

  it('P9 gates the inline Log in of a test result the same way', async () => {
    fakeDocument();
    h.probe.mockImplementation(async () => {
      state.status = 'building';
      return { ok: false, cli: { ok: false, authStatus: 'auth_expired', error: 'login' } };
    });
    state.status = 'ready';
    const view = await mount();
    fire.click(menuButton(view.tree(), /^test$/i));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    const inline = inlineLogin(view.tree());
    expect(inline).toHaveLength(1);
    expect(isDisabled(inline[0]!)).toBe(true);
    expect(inline[0]!.props.title).toBe(IMAGE_BUILDING_REASON);
  });

  it('P10 an Upgrade shows the rebuild without a manual reload', async () => {
    fakeDocument();
    h.patch.mockImplementation(async () => {
      state.status = 'building';
      return { provider: { ...provider(), sandboxImageBuildStatus: 'building' } };
    });
    const view = await mount();
    fire.click(menuButton(view.tree(), /^upgrade$/i));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(h.patch.mock.calls[0]).toEqual(['/cli-providers/p', { cliVersion: '2.0' }]);
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image');
    const notice = findAll(view.tree(), (n) => n.props.role === 'status').map((n) => textOf(n));
    expect(notice).toEqual(['Codex is pinned to 2.0; its sandbox image rebuild has started.']);
  });

  it('P10 Upgrade All reports the started rebuilds', async () => {
    fakeDocument();
    h.patch.mockImplementation(async () => {
      state.status = 'building';
      return { provider: { ...provider(), sandboxImageBuildStatus: 'building' } };
    });
    const view = await mount();
    fire.click(buttons(view.tree(), /^upgrade everything$/i)[0]!);
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image');
    const notice = findAll(view.tree(), (n) => n.props.role === 'status').map((n) => textOf(n));
    expect(notice).toEqual(['1 sandbox image rebuild has started.']);
  });

  it('P11 stops reading while the tab is hidden mid-chain and reads at once on return', async () => {
    const doc = fakeDocument();
    state.status = 'building';
    await mount();
    await vi.advanceTimersByTimeAsync(3000);
    expect(pollCalls()).toHaveLength(1);
    doc.hidden = true;
    for (const listener of doc.listeners) listener();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pollCalls()).toHaveLength(1);
    doc.hidden = false;
    for (const listener of doc.listeners) listener();
    await vi.advanceTimersByTimeAsync(0);
    expect(pollCalls()).toHaveLength(2);
  });

  it('P12 a failed poll read does not end the chain', async () => {
    fakeDocument();
    state.status = 'building';
    let polls = 0;
    h.get.mockImplementation(async (path: string, signal?: AbortSignal) => {
      if (path === '/cli-providers') {
        if (signal === undefined) return { providers: [provider()] };
        polls++;
        if (polls === 1) throw new Error('network down');
        state.status = 'ready';
        return { providers: [provider()] };
      }
      if (path === '/cli-providers/catalog') return catalog;
      if (path === '/usage-window') return { snapshots: [] };
      return { connected: false };
    });
    const view = await mount();
    await vi.advanceTimersByTimeAsync(3000);
    view.draw();
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image');
    await vi.advanceTimersByTimeAsync(3000);
    view.draw();
    expect(polls).toBe(2);
    expect(textOf(view.tree())).not.toContain('Rebuilding sandbox image');
  });

  it('P13 a poll response held from before an Upgrade cannot undo its reload', async () => {
    fakeDocument();
    state.status = 'building';
    let release!: (v: { providers: unknown[] }) => void;
    h.get.mockImplementation(async (path: string, signal?: AbortSignal) => {
      if (path === '/cli-providers') {
        if (signal === undefined) return { providers: [provider()] };
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      if (path === '/cli-providers/catalog') return catalog;
      if (path === '/usage-window') return { snapshots: [] };
      return { connected: false };
    });
    h.patch.mockImplementation(async () => {
      state.version = '2.0';
      state.status = 'building';
      return { provider: provider() };
    });
    const view = await mount();
    await vi.advanceTimersByTimeAsync(3000);
    expect(pollCalls()).toHaveLength(1);
    const stale = { providers: [{ ...provider(), sandboxImageBuildStatus: 'ready' }] };
    fire.click(menuButton(view.tree(), /^upgrade$/i));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image · 2.0');
    release(stale);
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image · 2.0');
  });

  it('P14 the notice follows the PATCH response, and clears once the poll sees ready', async () => {
    fakeDocument();
    h.patch.mockImplementation(async () => ({ provider: provider() }));
    const view = await mount();
    fire.click(menuButton(view.tree(), /^upgrade$/i));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    const notices = () =>
      findAll(view.tree(), (n) => n.props.role === 'status').map((n) => textOf(n));
    expect(notices()).toEqual([]);
    h.patch.mockImplementation(async () => {
      state.status = 'building';
      return { provider: provider() };
    });
    fire.click(menuButton(view.tree(), /^upgrade$/i));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(notices()).toEqual(['Codex is pinned to 2.0; its sandbox image rebuild has started.']);
    state.status = 'ready';
    await vi.advanceTimersByTimeAsync(3000);
    view.draw();
    expect(notices()).toEqual([]);
  });

  it('P15 no notice when the build already finished before the list reloads', async () => {
    fakeDocument();
    // The PATCH answer says building, but a cached build is ready by the time load() reads the
    // list, so no poll starts that could clear the notice later.
    h.patch.mockImplementation(async () => ({
      provider: { ...provider(), sandboxImageBuildStatus: 'building' },
    }));
    state.status = 'ready';
    const view = await mount();
    fire.click(menuButton(view.tree(), /^upgrade$/i));
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    const notices = () =>
      findAll(view.tree(), (n) => n.props.role === 'status').map((n) => textOf(n));
    expect(notices()).toEqual([]);
    fire.click(buttons(view.tree(), /^upgrade everything$/i)[0]!);
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(notices()).toEqual([]);
  });

  it('P16 reads the list while a login is open, so the build that login starts shows', async () => {
    fakeDocument();
    state.authStatus = 'unknown';
    const view = await mount();
    expect(isDisabled(menuButton(view.tree(), /^log in$/i))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    login.request = { providerId: 'p' };
    view.draw();
    // The worker began the image build for this idle row after the page had read it.
    state.status = 'building';
    await vi.advanceTimersByTimeAsync(3000);
    view.draw();
    expect(pollCalls()).toHaveLength(1);
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image');
    expect(isDisabled(menuButton(view.tree(), /^log in$/i))).toBe(true);
  });

  it('P17 keeps reading while the login stays open, then stops once it closes', async () => {
    fakeDocument();
    const view = await mount();
    login.request = { providerId: 'p' };
    view.draw();
    state.status = 'building';
    await vi.advanceTimersByTimeAsync(3000);
    state.status = 'ready';
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(3000);
    view.draw();
    expect(textOf(view.tree())).not.toContain('Rebuilding sandbox image');
    expect(pollCalls()).toHaveLength(3);
    login.request = null;
    view.draw();
    await vi.advanceTimersByTimeAsync(0);
    const before = listCalls().length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(listCalls()).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('P18 reads the list once when the login closes, for a build that began after the last read', async () => {
    fakeDocument();
    const view = await mount();
    const loads = () => listCalls().filter(([, signal]) => signal === undefined).length;
    expect(loads()).toBe(1);
    login.request = { providerId: 'p' };
    view.draw();
    state.status = 'building';
    login.request = null;
    view.draw();
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(loads()).toBe(2);
    expect(textOf(view.tree())).toContain('Rebuilding sandbox image');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
  });
});
