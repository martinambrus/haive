import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserVncPanelSession as BrowserVncPanel } from './BrowserVncPanel';

// This package uses Node tests. Keep hooks in slots and attach the panel's host refs.
const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  at: 0,
  effects: [] as (() => unknown)[],
  tree: undefined as unknown,
  sockets: [] as WebSocket[],
  urls: [] as string[],
  rfbs: [] as (EventTarget & {
    clipboardPasteFrom: ReturnType<typeof vi.fn>;
    sendKey: ReturnType<typeof vi.fn>;
  })[],
  canvases: new Set<object>(),
  post: vi.fn(),
  mailpitUrl: null as string | null,
  expanded: true,
}));
vi.mock('@/components/checkout-session-boundary', () => ({
  CheckoutSessionBoundary: () => null,
  useCheckoutEpoch: () => 'replacement/epoch',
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
vi.mock('@/lib/api-client', () => ({
  api: { post: h.post },
  apiWebSocketUrl: (path: string) => `ws://localhost${path}`,
}));
vi.mock('@/lib/use-persisted-toggle', () => ({
  usePersistedToggle: () => [
    h.expanded,
    (next: (open: boolean) => boolean) => {
      h.expanded = next(h.expanded);
    },
    vi.fn(),
  ],
}));
vi.mock('@/lib/use-float-window', () => ({ useFloatWindow: () => ({ dock: vi.fn() }) }));
vi.mock('@/lib/use-split-pane', () => ({ useSplitPane: () => ({}) }));
vi.mock('@/lib/use-keyboard-fullscreen', () => ({
  useKeyboardFullscreen: () => ({ exit: vi.fn() }),
}));
vi.mock('@/lib/suppress-novnc-log', () => ({ suppressNovncCloseLog: vi.fn() }));
vi.mock('@/components/markdown/inline-markdown', () => ({ InlineMarkdown: () => null }));
vi.mock('./SplitTerminalPane', () => ({ SplitTerminalPane: () => null }));
vi.mock('@novnc/novnc', () => ({
  default: class extends EventTarget {
    clipboardPasteFrom = vi.fn();
    sendKey = vi.fn();
    readonly canvas = { tagName: 'CANVAS' };
    constructor(_target: unknown, urlOrSocket: string | WebSocket) {
      super();
      // noVNC accepts a URL or an existing raw channel. Its public disconnect event
      // intentionally drops CloseEvent.code, matching the installed client's API.
      const socket = typeof urlOrSocket === 'string' ? new WebSocket(urlOrSocket) : urlOrSocket;
      socket.onclose = () =>
        this.dispatchEvent(new CustomEvent('disconnect', { detail: { clean: false } }));
      h.canvases.add(this.canvas);
      this.addEventListener('disconnect', () => h.canvases.delete(this.canvas));
      h.rfbs.push(this);
    }
    disconnect() {
      h.canvases.delete(this.canvas);
      // Client closes also emit disconnect, once the socket finishes closing.
      setTimeout(() => {
        this.dispatchEvent(new CustomEvent('disconnect', { detail: { clean: true } }));
      }, 10);
    }
    focus() {}
  },
}));

class Socket extends EventTarget {
  onclose: ((e: CloseEvent) => unknown) | null = null;
  constructor(_url: string) {
    super();
    h.sockets.push(this as unknown as WebSocket);
    h.urls.push(_url);
  }
  close() {}
  drop(code: number, reason: string) {
    const event = Object.assign(new Event('close'), { code, reason }) as CloseEvent;
    this.dispatchEvent(event);
    this.onclose?.(event);
  }
}
type Element = { type: unknown; props: Record<string, unknown> };
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const el = node as Element;
  return [el, ...elements(el.props.children)];
}
function draw(props: { mailpitUrl?: string | null; mailpitAvailable?: boolean } = {}) {
  // React detaches the canvas container ref when Hide removes it.
  for (const el of elements(h.tree)) {
    const ref = el.props.ref as { current: unknown } | undefined;
    if (ref && typeof ref === 'object') ref.current = null;
  }
  h.at = 0;
  h.effects = [];
  h.tree = BrowserVncPanel({
    taskId: 'task',
    autoCollapse: false,
    mailpitUrl: h.mailpitUrl,
    ...props,
  });
  for (const el of elements(h.tree)) {
    const ref = el.props.ref as { current: unknown } | undefined;
    if (ref && typeof ref === 'object') ref.current = {};
  }
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('document', { fullscreenElement: null });
  h.slots = [];
  h.sockets = [];
  h.urls = [];
  h.rfbs = [];
  h.canvases.clear();
  h.post.mockReset();
  h.mailpitUrl = null;
  h.expanded = true;
  draw();
  for (const effect of h.effects) effect();
  await vi.advanceTimersByTimeAsync(0);
  h.rfbs[0]!.dispatchEvent(new Event('connect'));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['arbitrary display copy', ''])(
  '1008 ends a live VNC session without reconnecting (reason %j)',
  async (reason) => {
    (h.sockets[0] as unknown as Socket).drop(1008, reason);
    draw();
    const error = elements(h.tree).find(
      (el) => el.type === 'p' && String(el.props.className).includes('text-amber-400'),
    );
    expect(error).toBeDefined();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.sockets).toHaveLength(1);
  },
);

it('an ordinary live drop still reconnects', async () => {
  (h.sockets[0] as unknown as Socket).drop(1006, 'session_revoked');
  await vi.advanceTimersByTimeAsync(3000);
  expect(h.sockets).toHaveLength(2);
});

it('sends the accepted checkout epoch on the initial attach and ordinary reconnect', async () => {
  expect(h.urls).toEqual(['ws://localhost/browser-vnc/task?checkoutEpoch=replacement%2Fepoch']);
  (h.sockets[0] as unknown as Socket).drop(1006, 'network drop');
  await vi.advanceTimersByTimeAsync(3000);
  expect(h.urls).toEqual([h.urls[0], h.urls[0]]);
});

function text(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(text).join('');
  if (!node || typeof node !== 'object' || !('props' in node)) return '';
  return text((node as Element).props.children);
}

it('offers Open Mailpit without a stale address when only its presence is known', () => {
  draw({ mailpitUrl: null, mailpitAvailable: true });
  expect(text(h.tree)).toContain('Open Mailpit');
  expect(text(h.tree)).not.toContain('Mail catcher');
  draw({ mailpitUrl: 'http://mail.local' });
  expect(text(h.tree)).toContain('Open Mailpit');
  expect(text(h.tree)).toContain('Mail catcher');
  draw({});
  expect(text(h.tree)).not.toContain('Open Mailpit');
});

const texts = () =>
  elements(h.tree).flatMap((el) =>
    typeof el.props.children === 'string' ? [el.props.children] : [],
  );
function clickButton(label: string) {
  draw();
  const button = elements(h.tree).find(
    (el) => el.type === 'button' && el.props.children === label,
  )!;
  (button.props.onClick as () => void)();
}

const openMailpit = async () => {
  h.mailpitUrl = 'http://p.ddev.site:8025';
  draw();
  const button = elements(h.tree).find((el) => el.props.children === 'Open Mailpit')!;
  (button.props.onClick as () => void)();
  await vi.advanceTimersByTimeAsync(0);
  draw();
};

it('Open Mailpit on a failed boot says why and keeps saying it', async () => {
  h.post.mockResolvedValue({ ok: false, unavailable: 'boot-failed', reason: 'web exited' });

  await openMailpit();
  await vi.advanceTimersByTimeAsync(60_000);
  draw();

  expect(texts()).toContain('The app failed to start: web exited');
  expect(texts()).not.toContain('Environment still starting…');
});

it('Open Mailpit on a runtime still coming up says so for a moment', async () => {
  h.post.mockResolvedValue({ ok: false, pending: true });

  await openMailpit();
  expect(texts()).toContain('Environment still starting…');

  await vi.advanceTimersByTimeAsync(4000);
  draw();
  expect(texts()).not.toContain('Environment still starting…');
});

it('a second Open Mailpit note gets its own full four seconds', async () => {
  h.post.mockResolvedValueOnce({ pending: true }).mockRejectedValueOnce({ status: 409 });
  await openMailpit();
  expect(texts()).toContain('Environment still starting…');
  await vi.advanceTimersByTimeAsync(2000);

  await openMailpit();
  await vi.advanceTimersByTimeAsync(3999);
  draw();
  expect(texts()).toContain('No Mailpit here');
  await vi.advanceTimersByTimeAsync(1);
  draw();
  expect(texts()).not.toContain('No Mailpit here');
});

async function unmount() {
  const cleanups = h.effects.map((effect) => effect());
  for (const cleanup of cleanups) {
    if (typeof cleanup === 'function') cleanup();
  }
  await vi.advanceTimersByTimeAsync(10); // Let the client disconnect finish.
}

it('unmount cancels the Open Mailpit note timer', async () => {
  h.post.mockResolvedValue({ pending: true });
  await openMailpit();
  await unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { button: 'Copy', repeat: 'Copied', note: 'Copied', duration: 1500 },
  {
    button: 'Paste',
    repeat: 'Paste',
    note: 'Allow clipboard access, then click Paste again',
    duration: 4000,
  },
])(
  '$button feedback lasts from the latest click and clears on unmount',
  async ({ button, repeat, note, duration }) => {
    h.mailpitUrl = 'http://p.ddev.site:8025';
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
        readText: vi.fn().mockRejectedValue(new Error('denied')),
      },
    });
    clickButton(button);
    await vi.advanceTimersByTimeAsync(500);
    draw();
    expect(texts()).toContain(note);

    clickButton(repeat);
    await vi.advanceTimersByTimeAsync(duration - 1);
    draw();
    expect.soft(texts()).toContain(note);
    await vi.advanceTimersByTimeAsync(1);
    draw();
    expect(texts()).not.toContain(note);

    clickButton(button);
    await vi.advanceTimersByTimeAsync(0);
    await unmount();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('a Mailpit copy that finishes after unmount cannot start a timer', async () => {
  const write = Promise.withResolvers<void>();
  h.mailpitUrl = 'http://p.ddev.site:8025';
  vi.stubGlobal('navigator', { clipboard: { writeText: () => write.promise } });
  clickButton('Copy');
  await unmount();
  write.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});

const lastSocket = () => h.sockets.at(-1) as unknown as Socket;
const dropAndWait = async (code: number, reason = '') => {
  lastSocket().drop(code, reason);
  await vi.advanceTimersByTimeAsync(3000);
};
const tryAgain = async () => {
  draw();
  const button = elements(h.tree).find((el) => el.props.children === 'Try again')!;
  (button.props.onClick as () => void)();
  await vi.advanceTimersByTimeAsync(0);
};

it.each([
  { reason: 'web exited', shown: 'The app failed to start: web exited' },
  { reason: '', shown: 'The app failed to start.' },
])('a failed boot stops reconnecting until Try again (reason $reason)', async (boot) => {
  await dropAndWait(1006);
  await dropAndWait(4430, boot.reason);
  await vi.advanceTimersByTimeAsync(600_000);
  draw();
  expect(texts()).toContain(boot.shown);
  expect(texts()).toContain('Try again');
  expect(h.sockets).toHaveLength(2);

  await tryAgain();
  expect(h.sockets).toHaveLength(3);

  await dropAndWait(4430, boot.reason);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(h.sockets).toHaveLength(3);
});

it('Try again after a failed boot gets a fresh retry budget', async () => {
  for (let i = 0; i < 57; i += 1) await dropAndWait(1006);
  await dropAndWait(4430, 'web exited');

  await tryAgain();
  const before = h.sockets.length;
  for (let i = 0; i < 10; i += 1) await dropAndWait(1006);
  expect(h.sockets).toHaveLength(before + 10);
});

const clickBrowserToggle = () => {
  draw();
  const button = elements(h.tree).find(
    (el) => Array.isArray(el.props.children) && el.props.children[1] === ' browser',
  )!;
  (button.props.onClick as () => void)();
  draw();
  for (const effect of h.effects) effect();
};
const toggleBrowser = async () => {
  clickBrowserToggle();
  await vi.advanceTimersByTimeAsync(0);
};

it('Paste sends Ctrl+V to the same connection after loading its clipboard', async () => {
  vi.stubGlobal('navigator', { clipboard: { readText: async () => 'host text' } });
  clickButton('Paste');
  await vi.advanceTimersByTimeAsync(149);
  const rfb = h.rfbs[0]!;
  expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith('host text');
  expect(rfb.sendKey).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(rfb.sendKey.mock.calls).toEqual([
    [0xffe3, 'ControlLeft', true],
    [0x76, 'KeyV', true],
    [0x76, 'KeyV', false],
    [0xffe3, 'ControlLeft', false],
  ]);
});

it('Paste drops a clipboard read that finishes after reconnecting', async () => {
  const read = Promise.withResolvers<string>();
  vi.stubGlobal('navigator', { clipboard: { readText: () => read.promise } });
  clickButton('Paste');
  await dropAndWait(1006);
  h.rfbs[1]!.dispatchEvent(new Event('connect'));
  read.resolve('host text');
  await vi.advanceTimersByTimeAsync(150);

  for (const rfb of h.rfbs) {
    expect.soft(rfb.clipboardPasteFrom).not.toHaveBeenCalled();
    expect.soft(rfb.sendKey).not.toHaveBeenCalled();
  }
});

it('Paste cancels Ctrl+V if Hide and Show replaces the connection during the delay', async () => {
  vi.stubGlobal('navigator', { clipboard: { readText: async () => 'host text' } });
  clickButton('Paste');
  await vi.advanceTimersByTimeAsync(0);
  expect(h.rfbs[0]!.clipboardPasteFrom).toHaveBeenCalledWith('host text');

  await toggleBrowser();
  await toggleBrowser();
  h.rfbs[1]!.dispatchEvent(new Event('connect'));
  await vi.advanceTimersByTimeAsync(150);
  for (const rfb of h.rfbs) expect(rfb.sendKey).not.toHaveBeenCalled();
});

it('Hide past the retry delay and Show starts a fresh connection', async () => {
  await toggleBrowser();
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.sockets).toHaveLength(1);

  await toggleBrowser();
  expect(h.sockets).toHaveLength(2);
  h.rfbs[1]!.dispatchEvent(new Event('connect'));
  draw();
  expect(texts()).toContain('● live');
});

it('a quick Hide and Show ignores the previous connection closing late', async () => {
  await toggleBrowser();
  await toggleBrowser();
  h.rfbs[1]!.dispatchEvent(new Event('connect'));
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.sockets).toHaveLength(2);
  draw();
  expect(texts()).toContain('● live');
});

it('Hide during the lazy import cancels that connection attempt', async () => {
  await toggleBrowser();
  clickBrowserToggle();
  await toggleBrowser();
  expect(h.sockets).toHaveLength(1);
});

it('Show, Hide, Show during the lazy import adds one socket and one canvas', async () => {
  await toggleBrowser();
  expect(h.canvases.size).toBe(0);
  const before = h.sockets.length;

  clickBrowserToggle();
  clickBrowserToggle();
  clickBrowserToggle();
  await vi.advanceTimersByTimeAsync(0);

  expect.soft(h.sockets.length - before).toBe(1);
  expect(h.canvases.size).toBe(1);
});

it('Hide and Show after a failed boot connects once', async () => {
  await dropAndWait(1006);
  await dropAndWait(4430, 'web exited');

  await toggleBrowser();
  expect(h.sockets).toHaveLength(2);
  await toggleBrowser();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(h.sockets).toHaveLength(3);
});

it('a failed boot after a failed Open Mailpit says why once', async () => {
  h.post.mockResolvedValue({ ok: false, unavailable: 'boot-failed', reason: 'web exited' });
  await openMailpit();

  await dropAndWait(1006);
  await dropAndWait(4430, 'web exited');
  draw();

  expect(texts().filter((t) => t === 'The app failed to start: web exited')).toHaveLength(1);
});

it('an Open Mailpit answer that arrives after the failed boot shows the reason once', async () => {
  let answer!: (value: unknown) => void;
  h.post.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await openMailpit();

  await dropAndWait(1006);
  await dropAndWait(4430, 'web exited');
  answer({ ok: false, unavailable: 'boot-failed', reason: 'web exited' });
  await vi.advanceTimersByTimeAsync(0);
  draw();

  expect(texts().filter((t) => t === 'The app failed to start: web exited')).toHaveLength(1);
});

it('an Open Mailpit answer that arrives after a new connection shows nothing', async () => {
  let answer!: (value: unknown) => void;
  h.post.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await openMailpit();

  await dropAndWait(1006);
  h.rfbs.at(-1)!.dispatchEvent(new Event('connect'));
  answer({ ok: false, unavailable: 'boot-failed', reason: 'web exited' });
  await vi.advanceTimersByTimeAsync(0);
  draw();

  expect(texts()).not.toContain('The app failed to start: web exited');
});

it('an Open Mailpit answer that arrives after the browser was hidden shows nothing', async () => {
  let answer!: (value: unknown) => void;
  h.post.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await openMailpit();

  await toggleBrowser();
  answer({ ok: false, unavailable: 'boot-failed', reason: 'web exited' });
  await vi.advanceTimersByTimeAsync(0);
  draw();

  expect(texts()).not.toContain('The app failed to start: web exited');
});

it('an Open Mailpit error that arrives after a new connection shows nothing', async () => {
  let fail!: (reason: unknown) => void;
  h.post.mockReturnValue(new Promise((_, reject) => (fail = reject)));
  await openMailpit();

  await dropAndWait(1006);
  h.rfbs.at(-1)!.dispatchEvent(new Event('connect'));
  fail(Object.assign(new Error('gone'), { status: 500 }));
  await vi.advanceTimersByTimeAsync(0);
  draw();

  expect(texts()).not.toContain('Could not open Mailpit');
});

it('a new connection drops what an earlier Open Mailpit found', async () => {
  h.post.mockResolvedValue({ ok: false, unavailable: 'boot-failed', reason: 'web exited' });
  await openMailpit();

  await dropAndWait(1006);
  h.rfbs.at(-1)!.dispatchEvent(new Event('connect'));
  draw();

  expect(texts()).not.toContain('The app failed to start: web exited');
});
