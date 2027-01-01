// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import type { ModuleTaskTabProps } from '@haive/web-kit/host';
import { taskRow } from '../../../../../test/task-page-fixture';
import TaskDetailPage from './page';
import { api } from '@/lib/api-client';
import { MarkdownView } from '@/components/markdown/markdown-view';

const h = vi.hoisted(() => ({
  route: 'a',
  type: 'acme__sync',
  status: 'completed',
  modules: [] as unknown[],
  loaded: true,
  hold: null as Promise<unknown> | null,
  load: vi.fn(),
  fetches: [] as string[],
  providers: [] as unknown[],
  hangProviders: false,
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: h.route }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/generated/module-task-tabs', () => ({ moduleTaskTabLoaders: { acme: () => h.load() } }));
vi.mock('@/lib/use-modules', () => ({
  useModules: () => ({ modules: h.loaded ? h.modules : null, error: null }),
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('@/lib/use-global-pause', () => ({ useGlobalPause: () => false }));
vi.mock('@/lib/use-cli-login', () => ({
  useCliLogin: () => ({ requireCliLogin: vi.fn(), closeCliLogin: vi.fn(), request: null }),
}));
vi.mock('@/components/editor/editor-tab', () => ({ EditorTab: () => null }));
vi.mock('@/components/terminal/StepTerminal', () => ({ StepTerminal: () => null }));
vi.mock('@/components/terminal/BrowserVncPanel', () => ({ BrowserVncPanel: () => null }));
vi.mock('@/components/terminal/BrowserDirectPanel', () => ({ BrowserDirectPanel: () => null }));
vi.mock('@/components/terminal/DatabaseAccessPanel', () => ({ DatabaseAccessPanel: () => null }));
vi.mock('@/components/terminal/InteractiveShell', () => ({
  InteractiveShell: ({ cliProviderId }: { cliProviderId: string }) => (
    <div data-shell-provider={cliProviderId} />
  ),
  ShellUnavailable: () => null,
}));

const declared = {
  id: 'acme',
  compiledWeb: true,
  taskTabs: [
    { id: 'results', label: 'Module results', component: 'results', taskTypes: ['acme__sync'] },
  ],
};
const seen: ModuleTaskTabProps[] = [];
const mounted: string[] = [];
const unmounted: string[] = [];
function Probe(props: ModuleTaskTabProps) {
  seen.push(props);
  useEffect(() => {
    mounted.push(props.taskId);
    void props.api.get(`/m/acme/tasks/${props.taskId}/results`);
    return () => {
      unmounted.push(props.taskId);
    };
  }, [props.taskId, props.api]);
  return <div>Results for {props.taskId}</div>;
}
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  h.route = 'a';
  h.type = 'acme__sync';
  h.status = 'completed';
  h.modules = [declared];
  h.loaded = true;
  h.hold = null;
  h.fetches = [];
  h.providers = [];
  h.hangProviders = false;
  seen.length = 0;
  mounted.length = 0;
  unmounted.length = 0;
  h.load.mockReset().mockResolvedValue({ default: {}, taskTabs: { results: Probe } });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('fetch', async (input: unknown) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    h.fetches.push(path);
    if (path === '/cli-providers' && h.hangProviders) return new Promise(() => {});
    if (/^\/tasks\/[ab]$/.test(path)) {
      if (h.hold) return h.hold;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task: taskRow({ id: path.slice(-1), type: h.type, status: h.status, pausedAt: null }),
          steps: [],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        providers: h.providers,
        defaultProviderId: 'p1',
        events: [],
        claims: [],
        categories: [],
        choices: [],
        grants: [],
        candidates: [],
        total: 0,
      }),
    };
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const render = () =>
  act(async () => {
    root.render(<TaskDetailPage />);
  });
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === label);
const click = (label: string) =>
  act(async () => {
    expect(button(label)).toBeDefined();
    button(label)!.click();
  });

it.each(['completed', 'failed'])(
  'mounts only the selected %s task tab with the host props',
  async (status) => {
    h.status = status;
    await render();
    expect(button('Module results')).toBeDefined();
    expect(h.load).not.toHaveBeenCalled();
    expect(mounted).toEqual([]);
    expect(h.fetches.some((p) => p.startsWith('/m/acme'))).toBe(false);
    await click('Module results');
    expect(container.textContent).toContain('Results for a');
    expect(seen.at(-1)).toMatchObject({ taskId: 'a', moduleId: 'acme' });
    expect(seen.at(-1)?.api).toBe(api);
    expect(seen.at(-1)?.MarkdownView).toBe(MarkdownView);
    await click('Steps');
    expect(unmounted).toEqual(['a']);
  },
);
it.each(['workflow', 'other__sync', 'acme__sync-extra'])(
  'shows no module tab on %s',
  async (type) => {
    h.type = type;
    await render();
    expect(button('Module results')).toBeUndefined();
    expect(h.load).not.toHaveBeenCalled();
  },
);
it.each(['unloaded', 'withheld', 'missing', 'old-api'])(
  'shows no tab for %s metadata',
  async (state) => {
    if (state === 'unloaded') h.loaded = false;
    if (state === 'withheld') h.modules = [{ ...declared, compiledWeb: false }];
    if (state === 'missing') h.modules = [];
    if (state === 'old-api') h.modules = [{ id: 'acme', compiledWeb: true }];
    await render();
    expect(button('Module results')).toBeUndefined();
    expect(h.load).not.toHaveBeenCalled();
  },
);
it('falls back to Steps immediately when a selected contribution disappears', async () => {
  await render();
  await click('Module results');
  h.modules = [];
  await render();
  expect(container.textContent).not.toContain('Results for a');
  expect(button('Steps')?.className).toContain('border-indigo-500');
  expect(unmounted).toEqual(['a']);
});
it('never mounts A under route B, including a late lazy import and late detail', async () => {
  let finishImport!: (value: unknown) => void;
  h.load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishImport = resolve;
      }),
  );
  await render();
  await click('Module results');
  let finishDetail!: (value: unknown) => void;
  h.route = 'b';
  h.hold = new Promise((resolve) => {
    finishDetail = resolve;
  });
  await render();
  await act(async () => finishImport({ default: {}, taskTabs: { results: Probe } }));
  expect(mounted).toEqual([]);
  h.hold = null;
  await act(async () =>
    finishDetail({
      ok: true,
      status: 200,
      json: async () => ({
        task: taskRow({ id: 'b', type: h.type, status: 'completed' }),
        steps: [],
      }),
    }),
  );
  expect(mounted).toEqual([]);
  await click('Module results');
  expect(mounted).toEqual(['b']);
});
it('keys the mounted panel by task so a route switch unmounts the previous task', async () => {
  await render();
  await click('Module results');
  h.route = 'b';
  await render();
  expect(unmounted).toEqual(['a']);
  expect(mounted).toEqual(['a']);
  await click('Module results');
  expect(mounted).toEqual(['a', 'b']);
});
it.each(['missing-export', 'throw', 'import'])(
  'contains %s failures and retries with a fresh loader',
  async (failure) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    if (failure === 'missing-export') h.load.mockResolvedValueOnce({ default: {} });
    if (failure === 'throw')
      h.load.mockResolvedValueOnce({
        default: {},
        taskTabs: {
          results: () => {
            throw new Error('module crash');
          },
        },
      });
    if (failure === 'import') h.load.mockRejectedValueOnce(new Error('import failed'));
    await render();
    await click('Module results');
    expect(container.textContent).toContain('Unable to load this tab.');
    expect(button('Steps')).toBeDefined();
    await click('Retry');
    expect(container.textContent).toContain('Results for a');
    expect(h.load).toHaveBeenCalledTimes(2);
  },
);
it('keeps server output deterministic and never loads a tab during the initial render', () => {
  expect(renderToString(<TaskDetailPage />)).toBe(renderToString(<TaskDetailPage />));
  expect(h.load).not.toHaveBeenCalled();
});
it('says in the Terminal tab that git commands that write fail there', async () => {
  h.status = 'failed';
  h.providers = [{ id: 'p1', name: 'codex', label: 'Codex', enabled: true }];
  await render();
  await click('Terminal');
  expect(container.textContent).toContain('Git commands that write (commit, checkout) fail here.');
});

it('opens the last good shell when the Terminal entry refresh never settles', async () => {
  h.status = 'failed';
  h.providers = [{ id: 'p1', name: 'codex', label: 'Codex', enabled: true }];
  await render();
  h.hangProviders = true;
  await click('Terminal');
  await act(() => vi.advanceTimersByTimeAsync(2_999));
  expect(container.textContent).toContain('Loading CLI providers…');
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(container.querySelector('[data-shell-provider="p1"]')).not.toBeNull();
});

it('leaves loading when no provider list ever arrives', async () => {
  h.status = 'failed';
  h.hangProviders = true;
  await render();
  await click('Terminal');
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(container.textContent).toContain('No CLI providers configured.');
});
