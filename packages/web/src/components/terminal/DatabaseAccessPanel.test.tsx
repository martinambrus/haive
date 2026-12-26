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
const URI = 'mysql://db:db@127.0.0.1:1111/db';
const endpoint = {
  enabled: true,
  accessUrls: [{ kind: 'database', label: 'Database', url: URI }],
};
const pending = { enabled: true, accessUrls: [], pending: true };
const TOO_LONG = 'taking longer than expected';

let answers: Array<unknown> = [];
let posts = 0;
/** What a post gets once `answers` is used up. */
let fallback: unknown;

async function fakeFetch(input: unknown, init?: { method?: string }) {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (init?.method === 'POST' && path.endsWith('/tasks/task/db-access')) {
    posts += 1;
    const body = await (answers.length > 0 ? answers.shift() : fallback);
    return reply((body as { pending?: boolean } | undefined)?.pending ? 202 : 200, body);
  }
  return reply(404, { error: `not stubbed: ${path}` });
}

let view: Renderer | null = null;
let shown = true;

beforeEach(() => {
  answers = [];
  posts = 0;
  fallback = undefined;
  progress = null;
  expanded = true;
  shown = true;
  vi.resetModules();
  vi.stubGlobal('fetch', fakeFetch);
  vi.useFakeTimers();
});

afterEach(() => {
  // Unmount, so the panel's timer is cleared.
  shown = false;
  view?.draw();
  view = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const text = (v: Renderer) => textOf(v.tree());

/** With every timer faked, `flush` would never return: fake time moves the panel on instead. */
async function advance(v: Renderer, ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  v.draw();
}

async function mount(maxWaitMs?: number): Promise<Renderer> {
  const { DatabaseAccessPanel } = await import('./DatabaseAccessPanel');
  view = createRenderer(() =>
    shown ? <DatabaseAccessPanel taskId="task" maxWaitMs={maxWaitMs} /> : null,
  );
  await advance(view, 0);
  return view;
}

/** Fake time in retry-sized steps, redrawn after each one. */
async function wait(v: Renderer, ms: number) {
  for (let t = 0; t < ms; t += 3000) await advance(v, 3000);
}

describe('the database panel while it waits', () => {
  it('keeps waiting past the retry budget while there is progress, then shows the URI', async () => {
    progress = 'Installing...';
    fallback = pending;
    const v = await mount();

    await wait(v, 60_000);
    expect(posts).toBeGreaterThanOrEqual(20);
    expect(text(v)).toContain('Installing...');
    fallback = endpoint;
    await wait(v, 6000);

    expect(text(v)).toContain(URI);
  });

  it('gives up without progress, and Try again starts over', async () => {
    fallback = pending;
    const v = await mount();

    await wait(v, 60_000);
    expect(text(v)).toContain(TOO_LONG);
    const spent = posts;
    await wait(v, 60_000);
    expect(posts).toBe(spent);

    answers = [pending, pending, pending];
    fallback = endpoint;
    fire.click(buttons(v.tree(), 'try again')[0]!);
    await advance(v, 0);
    expect(posts).toBe(spent + 1);
    await wait(v, 9000);

    expect(text(v)).toContain(URI);
  });

  it('gives up after its wait limit even while progress is reported', async () => {
    progress = 'Installing...';
    fallback = pending;
    const v = await mount(30_000);

    await wait(v, 24_000);
    expect(text(v)).not.toContain(TOO_LONG);
    await wait(v, 9_000);
    expect(text(v)).toContain(TOO_LONG);
    const spent = posts;
    await wait(v, 30_000);

    expect(posts).toBe(spent);
  });

  it('shows a failed boot once and asks no more', async () => {
    fallback = {
      enabled: true,
      accessUrls: [],
      unavailable: 'boot-failed',
      reason: 'the dev server exited with code 1',
    };
    const v = await mount();

    await wait(v, 60_000);

    expect(posts).toBe(1);
    expect(text(v)).toContain('The app failed to start: ');
    expect(text(v).split('the dev server exited with code 1')).toHaveLength(2);
    expect(buttons(v.tree(), 'try again')).toHaveLength(1);
  });

  it('asks no more once unmounted, even when an answer arrives late', async () => {
    let answerFirst!: (value: unknown) => void;
    answers = [new Promise((resolve) => (answerFirst = resolve))];
    fallback = pending;
    const v = await mount();

    shown = false;
    v.draw();
    answerFirst(pending);
    await wait(v, 60_000);

    expect(posts).toBe(1);
  });
});
