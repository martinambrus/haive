import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserVncPanelSession as BrowserVncPanel } from './BrowserVncPanel';
import { BrowserDirectPanel } from './BrowserDirectPanel';

// Node tests: hooks kept in slots, as in BrowserVncPanel.test.tsx.
const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  at: 0,
  effects: [] as (() => unknown)[],
  rfbs: [] as EventTarget[],
  active: [] as boolean[],
  post: vi.fn(),
}));
vi.mock('@/components/checkout-session-boundary', () => ({
  CheckoutSessionBoundary: () => null,
  useCheckoutEpoch: () => 'epoch',
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const at = h.at++;
    if (!(at in h.slots)) h.slots[at] = initial;
    return [
      h.slots[at],
      (v: unknown) => {
        h.slots[at] = v;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const at = h.at++;
    if (!(at in h.slots)) h.slots[at] = { current: initial };
    return h.slots[at];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => unknown) => {
    h.effects.push(fn);
  },
}));
vi.mock('@/lib/use-runtime-progress', () => ({
  useRuntimeProgress: (_taskId: string, active: boolean) => {
    h.active.push(active);
    return active ? 'Saving the database' : null;
  },
}));
vi.mock('@/lib/api-client', () => ({
  api: { post: h.post },
  API_BASE_URL: '',
  apiWebSocketUrl: (path: string) => `ws://localhost${path}`,
}));
vi.mock('@/lib/use-global-pause', () => ({ useBrowserDirectAccess: () => undefined }));
vi.mock('@/lib/use-persisted-toggle', () => ({
  usePersistedToggle: () => [true, vi.fn(), vi.fn()],
}));
vi.mock('@/lib/use-float-window', () => ({ useFloatWindow: () => ({}) }));
vi.mock('@/lib/use-split-pane', () => ({ useSplitPane: () => ({}) }));
vi.mock('@/lib/use-keyboard-fullscreen', () => ({
  useKeyboardFullscreen: () => ({ exit: vi.fn() }),
}));
vi.mock('@/lib/suppress-novnc-log', () => ({ suppressNovncCloseLog: vi.fn() }));
vi.mock('@/components/markdown/inline-markdown', () => ({ InlineMarkdown: () => null }));
vi.mock('./SplitTerminalPane', () => ({ SplitTerminalPane: () => null }));
vi.mock('@novnc/novnc', () => ({
  default: class extends EventTarget {
    constructor() {
      super();
      h.rfbs.push(this);
    }
    disconnect() {}
    focus() {}
  },
}));
class Socket extends EventTarget {
  close() {}
}

type Element = { type: unknown; props: Record<string, unknown> };
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const el = node as Element;
  return [el, ...elements(el.props.children)];
}
const shown = (tree: unknown) =>
  elements(tree).some((el) => el.props.children === 'Saving the database');
function draw(panel: () => unknown) {
  h.at = 0;
  h.effects = [];
  const tree = panel();
  for (const el of elements(tree)) {
    const ref = el.props.ref as { current: unknown } | undefined;
    if (ref && typeof ref === 'object') ref.current = {};
  }
  return tree;
}
const run = () => {
  for (const effect of h.effects) effect();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('document', { fullscreenElement: null });
  h.slots = [];
  h.rfbs = [];
  h.active = [];
  h.post.mockReset();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('the VNC panel shows runtime progress while connecting and not once connected', async () => {
  const panel = () => BrowserVncPanel({ taskId: 'task', autoCollapse: false });
  draw(panel);
  run();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(draw(panel))).toBe(true);
  h.rfbs[0]!.dispatchEvent(new Event('connect'));
  expect(shown(draw(panel))).toBe(false);
  expect(h.active.at(-1)).toBe(false);
});

it('T986U-5 renders a URL-less caption only while it has a message', async () => {
  const panel = () =>
    BrowserVncPanel({ taskId: 'task', autoCollapse: false, mailpitAvailable: true });
  draw(panel);
  run();
  await vi.advanceTimersByTimeAsync(0);
  h.rfbs[0]!.dispatchEvent(new Event('connect'));
  const idle = elements(draw(panel));
  expect(
    idle.filter(
      (el) =>
        el.type === 'div' && Array.isArray(el.props.children) && !el.props.children.some(Boolean),
    ),
  ).toEqual([]);
  h.post.mockResolvedValueOnce({ unavailable: 'boot-failed', reason: 'start refused' });
  const button = idle.find((el) => el.props.children === 'Open Mailpit')!;
  (button.props.onClick as () => void)();
  await vi.advanceTimersByTimeAsync(0);
  expect(
    elements(draw(panel)).some(
      (el) => el.props.children === 'The app failed to start: start refused',
    ),
  ).toBe(true);
});

it.each(['reply', 'error', 'reconnect'])(
  'T986U-87b polls and shows progress for Open Mailpit until %s',
  async (end) => {
    const request = Promise.withResolvers<unknown>();
    h.post.mockReturnValue(request.promise);
    const panel = () =>
      BrowserVncPanel({ taskId: 'task', autoCollapse: false, mailpitAvailable: true });
    draw(panel);
    run();
    await vi.advanceTimersByTimeAsync(0);
    h.rfbs[0]!.dispatchEvent(new Event('connect'));
    const button = elements(draw(panel)).find((el) => el.props.children === 'Open Mailpit')!;
    expect(h.active.at(-1)).toBe(false);
    (button.props.onClick as () => void)();
    expect(h.post).toHaveBeenCalledWith('/tasks/task/open-mailpit', {});
    expect(shown(draw(panel))).toBe(true);
    expect(h.active.at(-1)).toBe(true);
    if (end === 'reconnect') {
      h.rfbs[0]!.dispatchEvent(new Event('disconnect'));
      await vi.advanceTimersByTimeAsync(3000);
      h.rfbs[1]!.dispatchEvent(new Event('connect'));
      expect(shown(draw(panel))).toBe(false);
      const next = Promise.withResolvers<unknown>();
      h.post.mockReturnValueOnce(next.promise);
      const again = elements(draw(panel)).find((el) => el.props.children === 'Open Mailpit')!;
      (again.props.onClick as () => void)();
      request.resolve({ unavailable: 'boot-failed', reason: 'stale failure' });
      await vi.advanceTimersByTimeAsync(0);
      const pending = draw(panel);
      expect(shown(pending)).toBe(true);
      expect(h.active.at(-1)).toBe(true);
      expect(
        elements(pending).some((el) => String(el.props.children).includes('stale failure')),
      ).toBe(false);
      next.resolve({ ok: true });
    } else if (end === 'reply') request.resolve({ ok: true });
    else request.reject({ status: 409 });
    await vi.advanceTimersByTimeAsync(0);
    expect(shown(draw(panel))).toBe(false);
    expect(h.active.at(-1)).toBe(false);
  },
);

it('the direct panel shows runtime progress while loading and pending, not once ready', async () => {
  let answer!: (value: unknown) => void;
  h.post.mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  const panel = () => BrowserDirectPanel({ taskId: 'task' });
  draw(panel);
  run();
  expect(shown(draw(panel))).toBe(true);
  answer({ enabled: true, accessUrls: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(draw(panel))).toBe(true);
  await vi.advanceTimersByTimeAsync(3000);
  answer({ enabled: true, accessUrls: [{ kind: 'localhost', label: 'l', url: 'http://x' }] });
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(draw(panel))).toBe(false);
  expect(h.active.at(-1)).toBe(false);
});
