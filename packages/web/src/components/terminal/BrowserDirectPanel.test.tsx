import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Loaded before any module reset, so the mocked hooks and the renderer are one instance.
import 'react';
import { buttons, createRenderer, fire, textOf, type Renderer } from '../../../test/render-tree';

// No DOM in this package: the panel runs through test/render-tree.ts, and the network is a stub of
// fetch. The system-state poller keeps module state, so every test loads fresh modules.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../../../test/render-tree')).reactHooks,
}));
let expanded = true;
vi.mock('@/lib/use-persisted-toggle', () => ({
  usePersistedToggle: () => [expanded, vi.fn(), vi.fn()],
}));
// Like the real hook, it answers only while the panel asks for it.
let progress: string | null = null;
vi.mock('@/lib/use-runtime-progress', () => ({
  useRuntimeProgress: (_taskId: string, active: boolean) => (active ? progress : null),
}));

const reply = (code: number, body: unknown) => ({
  ok: code < 400,
  status: code,
  json: async () => structuredClone(body),
});
const link = (url: string) => ({
  enabled: true,
  accessUrls: [{ kind: 'localhost', label: 'Localhost', url }],
});

let access = true;
/** Holds reads of the switch until it settles. */
let stateGate: Promise<void> | null = null;
let answers: Array<unknown> = [];
let posts = 0;
/** What a post gets once `answers` is used up. */
let fallback: unknown;

async function fakeFetch(input: unknown, init?: { method?: string }) {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (path.endsWith('/system/state')) {
    await stateGate;
    return reply(200, { globalPause: false, maintenance: 'normal', browserDirectAccess: access });
  }
  if (init?.method === 'POST' && path.endsWith('/tasks/task/access-urls')) {
    posts += 1;
    const body = await (answers.length > 0 ? answers.shift() : fallback);
    return reply((body as { pending?: boolean } | undefined)?.pending ? 202 : 200, body);
  }
  return reply(404, { error: `not stubbed: ${path}` });
}

let view: Renderer | null = null;
let shown = true;

beforeEach(() => {
  access = true;
  stateGate = null;
  answers = [];
  posts = 0;
  fallback = undefined;
  progress = null;
  expanded = true;
  shown = true;
  vi.resetModules();
  vi.stubGlobal('fetch', fakeFetch);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
  // Unmount, so the poller's timer is cleared.
  shown = false;
  view?.draw();
  view = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(): Promise<Renderer> {
  const { BrowserDirectPanel } = await import('./BrowserDirectPanel');
  view = createRenderer(() => (shown ? <BrowserDirectPanel taskId="task" /> : null));
  await settle(view);
  return view;
}

async function settle(v: Renderer) {
  for (let i = 0; i < 4; i += 1) await v.flush();
}

/** One poll of the system state, and whatever it sets off. */
async function poll(v: Renderer) {
  vi.advanceTimersByTime(15_000);
  await settle(v);
}

const text = (v: Renderer) => textOf(v.tree());

describe('the direct-access panel and the access switch', () => {
  it('loads its links again when the switch changes, in either direction', async () => {
    answers = [
      link('http://localhost:1111'),
      { enabled: false, accessUrls: [] },
      link('http://localhost:2222'),
    ];
    const v = await mount();
    expect(text(v)).toContain('http://localhost:1111');

    access = false;
    await poll(v);
    expect(text(v)).toContain('turned off by an administrator');

    access = true;
    await poll(v);
    expect(text(v)).toContain('http://localhost:2222');
    expect(posts).toBe(3);
  });

  it('loads once while the switch stays as it was', async () => {
    answers = [link('http://localhost:1111')];
    const v = await mount();

    await poll(v);
    await poll(v);
    await poll(v);

    expect(posts).toBe(1);
    expect(text(v)).toContain('http://localhost:1111');
  });

  it('drops an answer still on its way when the switch changed', async () => {
    let answerFirst!: (value: unknown) => void;
    answers = [
      new Promise((resolve) => (answerFirst = resolve)),
      { enabled: false, accessUrls: [] },
    ];
    const v = await mount();

    access = false;
    await poll(v);
    answerFirst(link('http://localhost:1111'));
    await settle(v);

    expect(posts).toBe(2);
    expect(text(v)).toContain('turned off by an administrator');
    expect(text(v)).not.toContain('http://localhost:1111');
  });

  it('does not hold the switch against an answer it dropped', async () => {
    let answerFirst!: (value: unknown) => void;
    let answerSecond!: (value: unknown) => void;
    answers = [
      new Promise((resolve) => (answerFirst = resolve)),
      new Promise((resolve) => (answerSecond = resolve)),
    ];
    const v = await mount();

    access = false;
    await poll(v);
    answerFirst(link('http://localhost:1111'));
    await settle(v);
    answerSecond({ enabled: false, accessUrls: [] });
    await settle(v);

    expect(posts).toBe(2);
    expect(text(v)).toContain('turned off by an administrator');
  });

  it('loads again when the first read of the switch disagrees with an answer given', async () => {
    let readSwitch!: () => void;
    stateGate = new Promise((resolve) => (readSwitch = resolve));
    answers = [link('http://localhost:1111'), { enabled: false, accessUrls: [] }];
    const v = await mount();
    expect(text(v)).toContain('http://localhost:1111');

    access = false;
    readSwitch();
    await settle(v);

    expect(posts).toBe(2);
    expect(text(v)).toContain('turned off by an administrator');
  });

  it('loads again when an answer under the other setting follows the first read', async () => {
    let answerFirst!: (value: unknown) => void;
    access = false;
    answers = [
      new Promise((resolve) => (answerFirst = resolve)),
      { enabled: false, accessUrls: [] },
    ];
    const v = await mount();
    answerFirst(link('http://localhost:1111'));
    await settle(v);

    expect(posts).toBe(2);
    expect(text(v)).toContain('turned off by an administrator');
  });
});

const pending = { enabled: true, accessUrls: [], pending: true };
const TOO_LONG = 'taking longer than expected';

/** With every timer faked, `flush` would never return: fake time moves the panel on instead. */
async function advance(v: Renderer, ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  v.draw();
}

async function mountFaked(maxWaitMs?: number): Promise<Renderer> {
  vi.useFakeTimers();
  const { BrowserDirectPanel } = await import('./BrowserDirectPanel');
  view = createRenderer(() =>
    shown ? <BrowserDirectPanel taskId="task" maxWaitMs={maxWaitMs} /> : null,
  );
  await advance(view, 0);
  return view;
}

it('copying the same URL renews the copied indicator and unmount cancels it', async () => {
  answers = [link('http://localhost:1111')];
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  const v = await mountFaked();
  fire.click(buttons(v.tree(), 'copy')[0]!);
  await advance(v, 500);
  expect(buttons(v.tree(), 'copied')).toHaveLength(1);

  fire.click(buttons(v.tree(), 'copied')[0]!);
  await advance(v, 1499);
  expect.soft(buttons(v.tree(), 'copied')).toHaveLength(1);
  await advance(v, 1);
  expect(buttons(v.tree(), 'copied')).toHaveLength(0);

  fire.click(buttons(v.tree(), 'copy')[0]!);
  await advance(v, 0);
  shown = false;
  v.draw();
  expect(vi.getTimerCount()).toBe(0);
});

/** Fake time in retry-sized steps, redrawn after each one. */
async function wait(v: Renderer, ms: number) {
  for (let t = 0; t < ms; t += 3000) await advance(v, 3000);
}

describe('the direct-access panel while it waits', () => {
  it('keeps waiting past the retry budget while the runtime reports progress', async () => {
    progress = 'Installing...';
    fallback = pending;
    const v = await mountFaked();

    await wait(v, 60_000);
    expect(posts).toBeGreaterThanOrEqual(20);
    fallback = link('http://localhost:1111');
    await wait(v, 6000);

    expect(text(v)).toContain('http://localhost:1111');
  });

  it('gives up without progress, and Try again starts over', async () => {
    fallback = pending;
    const v = await mountFaked();

    await wait(v, 60_000);
    expect(text(v)).toContain(TOO_LONG);
    const spent = posts;
    await wait(v, 60_000);
    expect(posts).toBe(spent);

    // The budget is whole again: several empty answers after the click still end in the link.
    answers = [pending, pending, pending];
    fallback = link('http://localhost:1111');
    fire.click(buttons(v.tree(), 'try again')[0]!);
    await advance(v, 0);
    expect(posts).toBe(spent + 1);
    await wait(v, 9000);

    expect(text(v)).toContain('http://localhost:1111');
  });

  it('reads the progress line when the retry is due, not when the answer came', async () => {
    fallback = pending;
    const v = await mountFaked();
    // Nine quiet answers: the budget is spent, and the last one's retry is due in 3 s.
    await wait(v, 24_000);
    expect(posts).toBe(9);

    progress = 'Installing...';
    v.draw();
    await advance(v, 3000);

    expect(posts).toBe(10);
    expect(text(v)).not.toContain(TOO_LONG);
  });

  it('counts only quiet retries, so a runtime that goes quiet still has the whole budget', async () => {
    progress = 'Installing...';
    fallback = pending;
    const v = await mountFaked();
    await wait(v, 60_000);
    const covered = posts;

    progress = null;
    await wait(v, 15_000);

    expect(text(v)).not.toContain(TOO_LONG);
    expect(posts).toBeGreaterThan(covered);
    await wait(v, 60_000);
    expect(text(v)).toContain(TOO_LONG);
  });

  it('keeps reading progress while collapsed, so hiding the panel does not end the wait', async () => {
    progress = 'Installing...';
    fallback = pending;
    const v = await mountFaked();
    expanded = false;
    v.draw();

    await wait(v, 60_000);
    fallback = link('http://localhost:1111');
    await wait(v, 6000);
    expanded = true;
    v.draw();

    expect(text(v)).toContain('http://localhost:1111');
  });

  it('gives up after its wait limit even while progress is reported', async () => {
    progress = 'Installing...';
    fallback = pending;
    const v = await mountFaked(30_000);

    await wait(v, 24_000);
    expect(text(v)).not.toContain(TOO_LONG);
    await wait(v, 9_000);
    expect(text(v)).toContain(TOO_LONG);
    const spent = posts;
    await wait(v, 30_000);

    expect(posts).toBe(spent);
  });

  it('waits 15 minutes by default', async () => {
    const { BROWSER_PANEL_MAX_WAIT_MS } = await import('./BrowserDirectPanel');
    expect(BROWSER_PANEL_MAX_WAIT_MS).toBe(15 * 60_000);
  });

  it('stops at once when the task has no booted app, and offers to try again', async () => {
    fallback = { enabled: true, accessUrls: [], unavailable: 'no-app' };
    const v = await mountFaked();

    await wait(v, 60_000);

    expect(posts).toBe(1);
    expect(text(v)).toContain('this task has no booted app');
    expect(buttons(v.tree(), 'try again')).toHaveLength(1);
  });

  it('stops for good when the task publishes nothing to the machine', async () => {
    fallback = { enabled: true, accessUrls: [], unavailable: 'not-published' };
    const v = await mountFaked();

    await wait(v, 60_000);

    expect(posts).toBe(1);
    expect(text(v)).toContain('was not set up to publish an app to your machine');
    expect(buttons(v.tree(), 'try again')).toHaveLength(0);
  });

  it('asks no more once unmounted, even when an answer arrives late', async () => {
    let answerFirst!: (value: unknown) => void;
    answers = [new Promise((resolve) => (answerFirst = resolve))];
    fallback = pending;
    const v = await mountFaked();

    shown = false;
    v.draw();
    answerFirst(pending);
    await wait(v, 60_000);

    expect(posts).toBe(1);
  });
});

describe('the direct-access panel when the app failed to boot', () => {
  it('shows the reason once, asks no more, and Try again asks again', async () => {
    fallback = {
      enabled: true,
      accessUrls: [],
      unavailable: 'boot-failed',
      reason: 'the dev server exited with code 1',
    };
    const v = await mountFaked();

    await wait(v, 60_000);

    expect(posts).toBe(1);
    expect(text(v).split('the dev server exited with code 1')).toHaveLength(2);
    expect(text(v)).toContain('The app failed to start: ');
    expect(buttons(v.tree(), 'try again')).toHaveLength(1);

    fallback = link('http://localhost:1111');
    fire.click(buttons(v.tree(), 'try again')[0]!);
    await advance(v, 0);

    expect(posts).toBe(2);
    expect(text(v)).toContain('http://localhost:1111');
  });
});
