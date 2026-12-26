import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Loaded before any module reset, so the mocked hooks and the renderer are one instance.
import 'react';
import { createRenderer, textOf, type Renderer } from '../../../test/render-tree';

// No DOM in this package: the panel runs through test/render-tree.ts, and the network is a stub of
// fetch. The system-state poller keeps module state, so every test loads fresh modules.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../../../test/render-tree')).reactHooks,
}));
vi.mock('@/lib/use-persisted-toggle', () => ({
  usePersistedToggle: () => [true, vi.fn(), vi.fn()],
}));
vi.mock('@/lib/use-runtime-progress', () => ({ useRuntimeProgress: () => null }));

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

async function fakeFetch(input: unknown, init?: { method?: string }) {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (path.endsWith('/system/state')) {
    await stateGate;
    return reply(200, { globalPause: false, maintenance: 'normal', browserDirectAccess: access });
  }
  if (init?.method === 'POST' && path.endsWith('/tasks/task/access-urls')) {
    posts += 1;
    return reply(200, await answers.shift());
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
