// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CANCEL_POLL_LIMIT_MS, TaskLeftMergeBanner } from './task-left-merge-banner';

const h = vi.hoisted(() => ({
  viewer: 'owner',
  readEvents: vi.fn(),
  post: vi.fn(),
  events: [] as { eventType: string; payload: Record<string, unknown> }[],
}));
vi.mock('@/lib/api-client', () => ({
  api: {
    get: async (url: string, signal?: AbortSignal) =>
      url === '/auth/me' ? { user: { id: h.viewer } } : h.readEvents(signal),
    post: h.post,
  },
}));
vi.mock('@/components/markdown/inline-markdown', () => ({
  InlineMarkdown: ({ body }: { body: string }) => <p>{body}</p>,
}));
const payload = {
  dir: '/repo',
  repoPath: '/repo',
  landedOn: 'main',
  baseShaBefore: 'a'.repeat(40),
  baseShaAfter: 'b'.repeat(40),
  landedAt: '2026-11-11T00:00:00Z',
  featureBranch: 'feature',
  featureSha: 'c'.repeat(40),
  mergeStage: 'feature',
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  h.viewer = 'owner';
  h.readEvents.mockReset().mockImplementation(() => ({ events: h.events }));
  h.post.mockReset();
  h.post.mockResolvedValue({ queued: true });
  h.events = [
    { eventType: 'merge.left_committed', payload },
    { eventType: 'task.cancel_finished', payload: {} },
  ];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const render = (pollLimitMs = 7500, taskId = 'task', readTimeoutMs?: number) =>
  act(async () => {
    root.render(
      <TaskLeftMergeBanner
        taskId={taskId}
        taskStatus="cancelled"
        ownerId="owner"
        pollLimitMs={pollLimitMs}
        readTimeoutMs={readTimeoutMs}
      />,
    );
  });
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const click = (label: string) =>
  act(async () => {
    expect(button(label)).toBeDefined();
    button(label)!.click();
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const openMerge = {
  eventType: 'merge.left_open',
  payload: { dir: '/other', ref: 'feature', head: 'h1', mergeHead: 'm1' },
};
async function confirmAction(action: string) {
  await click(action);
  const dialog = document.querySelector('[role="dialog"]')!;
  const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent === action)!;
  await act(async () => confirm.click());
}

it('allows five minutes for cancellation feedback by default', async () => {
  expect(CANCEL_POLL_LIMIT_MS).toBe(300_000);
  h.events = [];
  await act(async () => {
    root.render(<TaskLeftMergeBanner taskId="task" taskStatus="cancelled" ownerId="owner" />);
  });
  await advance(CANCEL_POLL_LIMIT_MS - 1);
  expect(container.textContent).toBe('');
  await advance(1);
  expect(container.textContent).toMatch(/cleanup is still running.*reload later/i);
  const reads = h.readEvents.mock.calls.length;
  await advance(6000);
  expect(h.readEvents).toHaveBeenCalledTimes(reads);
});

it('aborts a hung read and polls again even when the request never settles', async () => {
  h.readEvents.mockImplementationOnce(() => new Promise(() => {}));
  await render(7500, 'task', 1000);
  const first = h.readEvents.mock.calls[0]![0] as AbortSignal;
  await advance(999);
  expect(first.aborted).toBe(false);
  await advance(1);
  expect(first.aborted).toBe(true);
  await advance(2000);
  expect(h.readEvents).toHaveBeenCalledTimes(2);
  expect(button('Undo merge')).toBeDefined();
  await advance(10_000);
  expect(h.readEvents).toHaveBeenCalledTimes(2);
});

it('limits each read to ten seconds by default without extending the polling window', async () => {
  h.readEvents.mockImplementation(() => new Promise(() => {}));
  await render(13_000);
  await advance(9999);
  expect(h.readEvents).toHaveBeenCalledTimes(1);
  expect(h.readEvents.mock.calls[0]![0].aborted).toBe(false);
  await advance(1);
  expect(h.readEvents.mock.calls[0]![0].aborted).toBe(true);
  await advance(2000);
  expect(h.readEvents).toHaveBeenCalledTimes(2);
  expect(h.readEvents.mock.calls[1]![0].aborted).toBe(false);
  await advance(1000);
  expect(h.readEvents.mock.calls[1]![0].aborted).toBe(true);
  await advance(30_000);
  expect(h.readEvents).toHaveBeenCalledTimes(2);
});

it('bounds missing cleanup even without a merge and starts fresh for another task', async () => {
  h.events = [];
  await render();
  await advance(6000);
  expect(h.readEvents).toHaveBeenCalledTimes(3);
  expect(container.textContent).toBe('');
  await advance(1500);
  expect(container.textContent).toMatch(/cleanup is still running.*reload later/i);
  await advance(30_000);
  expect(h.readEvents).toHaveBeenCalledTimes(3);
  await render(7500, 'next');
  expect(container.textContent).toBe('');
  expect(h.readEvents).toHaveBeenCalledTimes(4);
});

it('bounds failed event reads without needing a successful response', async () => {
  h.readEvents.mockRejectedValue(new Error('Unavailable'));
  await render();
  await advance(30_000);
  expect(h.readEvents).toHaveBeenCalledTimes(3);
  expect(container.textContent).toMatch(/cleanup status could not be read.*reload later/i);
  expect(container.textContent).not.toMatch(/cleanup is still running/i);
});

it('keeps a successful empty read when later polls fail', async () => {
  h.readEvents.mockResolvedValueOnce({ events: [] }).mockRejectedValue(new Error('Unavailable'));
  await render();
  await advance(7500);
  expect(container.textContent).toMatch(/cleanup is still running.*reload later/i);
});

it.each(['Abort merge', 'Undo merge'])(
  'bounds a missing %s outcome after cleanup',
  async (action) => {
    if (action === 'Abort merge') h.events[0] = openMerge;
    await render();
    await advance(10_000);
    expect(container.textContent).not.toMatch(/reload later/i);
    await confirmAction(action);
    const reads = h.readEvents.mock.calls.length;
    await advance(6000);
    expect(h.readEvents).toHaveBeenCalledTimes(reads + 2);
    await advance(30_000);
    expect(h.readEvents).toHaveBeenCalledTimes(reads + 2);
    expect(container.textContent).toMatch(/merge recovery is still pending.*reload later/i);
  },
);

it.each([
  ['Undo merge', 'Abort merge'],
  ['Abort merge', 'Undo merge'],
] as const)('restarts an expired %s wait when the owner requests %s', async (first, second) => {
  h.events.unshift(openMerge);
  await render();
  await confirmAction(first);
  await advance(7500);
  expect(container.textContent).toMatch(/merge recovery is still pending.*reload later/i);
  const reads = h.readEvents.mock.calls.length;
  await confirmAction(second);
  expect(h.post).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toMatch(/reload later/i);
  await advance(6000);
  expect(h.readEvents).toHaveBeenCalledTimes(reads + 3);
  await advance(1500);
  expect(container.textContent).toMatch(/merge recovery is still pending.*reload later/i);
});

it('shows Undo only to the owner', async () => {
  h.viewer = 'other';
  await render();
  expect(button('Undo merge')).toBeUndefined();
});
it('shows abandonment without a merge and stops polling after the marker', async () => {
  h.events = [
    {
      eventType: 'task.cancel_finished',
      payload: { abandoned: true, reason: 'cancelled before the re-drive window' },
    },
  ];
  await render();
  expect(container.textContent).toMatch(/cleanup was abandoned.*worktree or sandbox may remain/i);
  expect(container.textContent).toContain('cancelled before the re-drive window');
  const reads = h.readEvents.mock.calls.length;
  await advance(30_000);
  expect(h.readEvents).toHaveBeenCalledTimes(reads);
  expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
});

it('keeps owner recovery available alongside an abandoned cleanup warning', async () => {
  h.events.push({ eventType: 'task.cancel_finished', payload: { abandoned: true } });
  await render();
  expect(container.textContent).toMatch(/cleanup was abandoned/i);
  expect(button('Undo merge')).toBeDefined();
  oweResync();
  await render(7500, 'next');
  expect(container.textContent).toMatch(/cleanup was abandoned/i);
  expect(button('Retry')).toBeDefined();
  await advance(7500);
  expect(container.textContent).toMatch(/cleanup was abandoned.*reload later/i);
  expect(container.textContent).not.toMatch(/cleanup is still running/i);
});
it('confirms the exact move, posts only after confirmation, then displays the outcome', async () => {
  await render();
  await click('Undo merge');
  expect(document.body.textContent).toContain(payload.baseShaBefore);
  expect(document.body.textContent).toContain(payload.baseShaAfter);
  expect(document.body.textContent).toContain('main');
  expect(h.post).not.toHaveBeenCalled();
  await click('Cancel');
  expect(h.post).not.toHaveBeenCalled();
  await confirmAction('Undo merge');
  expect(h.post).toHaveBeenCalledWith('/tasks/task/merges/undo', {
    dir: '/repo',
    baseShaAfter: payload.baseShaAfter,
  });
  h.events = [
    ...h.events,
    {
      eventType: 'merge.left_committed_settled',
      payload: {
        dir: '/repo',
        baseShaAfter: payload.baseShaAfter,
        outcome: 'undone',
        reason: 'Restored main',
      },
    },
  ];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(document.body.textContent).toContain('Restored main');
  expect(button('Undo merge')).toBeUndefined();
});

it('offers another Undo after a retryable refusal and shows the reason', async () => {
  await render();
  await confirmAction('Undo merge');
  expect(document.body.textContent).toContain('Undoing…');
  h.events = [
    ...h.events,
    {
      eventType: 'merge.left_committed_settled',
      payload: { ...payload, outcome: 'refused', reason: 'The root is busy.' },
    },
  ];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(document.body.textContent).toContain('The root is busy.');
  expect(document.body.textContent).not.toContain('Undoing…');
  expect(button('Undo merge')).toBeDefined();
});

it('waits for cancellation teardown before offering Undo', async () => {
  h.events = h.events.filter((e) => e.eventType !== 'task.cancel_finished');
  await render();
  expect(button('Undo merge')).toBeUndefined();
  h.events = [...h.events, { eventType: 'task.cancel_finished', payload: {} }];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(button('Undo merge')).toBeDefined();
});

const oweResync = () =>
  h.events.push({
    eventType: 'merge.left_committed_settled',
    payload: { ...payload, outcome: 'undone', reason: 'Restored main' },
  });

it.each(['Abort merge', 'Undo merge', 'Retry'])(
  'shows the queue error and watches for a late %s outcome after an unknown result',
  async (action) => {
    if (action === 'Abort merge') h.events[0] = openMerge;
    if (action === 'Retry') oweResync();
    h.post.mockRejectedValueOnce(
      Object.assign(new Error('The action may still complete.'), {
        status: 503,
        code: 'queue_outcome_unknown',
      }),
    );
    await render();
    await advance(30_000);
    const reads = h.readEvents.mock.calls.length;
    if (action === 'Retry') await click(action);
    else await confirmAction(action);
    expect(document.body.textContent).toContain('The action may still complete.');
    expect(h.readEvents).toHaveBeenCalledTimes(reads + 1);
    expect(container.textContent).not.toMatch(/reload later/i);
    await advance(3000);
    expect(h.readEvents).toHaveBeenCalledTimes(reads + 2);

    const outcome =
      action === 'Retry'
        ? { eventType: 'merge.left_committed_resynced', payload }
        : action === 'Abort merge'
          ? {
              eventType: 'merge.left_open_settled',
              payload: { ...openMerge.payload, outcome: 'aborted', reason: 'Aborted' },
            }
          : {
              eventType: 'merge.left_committed_settled',
              payload: { ...payload, outcome: 'moved', reason: 'Branch moved' },
            };
    h.events = [...h.events, outcome];
    await advance(3000);
    expect(button(action)).toBeUndefined();
    expect(document.body.textContent).not.toContain('The action may still complete.');
    await advance(30_000);
    expect(h.readEvents).toHaveBeenCalledTimes(reads + 3);
    expect(container.textContent).not.toMatch(/reload later/i);
    expect(h.post).toHaveBeenCalledTimes(1);
  },
);

it('does not restart an expired wait for a different 503 response', async () => {
  oweResync();
  h.post.mockRejectedValueOnce(
    Object.assign(new Error('Queue unavailable'), { status: 503, code: 'queue_unavailable' }),
  );
  await render();
  await advance(7500);
  const reads = h.readEvents.mock.calls.length;
  await click('Retry');
  await advance(3000);
  expect(container.textContent).toContain('Queue unavailable');
  expect(h.readEvents).toHaveBeenCalledTimes(reads);
});

it('bounds owed re-sync and gives Retry a fresh window to observe completion', async () => {
  oweResync();
  await render();
  await advance(30_000);
  expect(h.readEvents).toHaveBeenCalledTimes(3);
  expect(container.textContent).toMatch(/merge recovery is still pending.*reload later/i);
  await click('Retry');
  expect(container.textContent).not.toMatch(/reload later/i);
  h.events = [...h.events, { eventType: 'merge.left_committed_resynced', payload }];
  await advance(3000);
  expect(button('Retry')).toBeUndefined();
  const reads = h.readEvents.mock.calls.length;
  await advance(30_000);
  expect(h.readEvents).toHaveBeenCalledTimes(reads);
  expect(container.textContent).not.toMatch(/reload later/i);
});
it('offers Retry for owed re-sync, keeps it available, and observes completion while polling', async () => {
  oweResync();
  await render();
  expect(document.body.textContent).toContain('project files were not re-synced');
  expect(button('Undo merge')).toBeUndefined();
  await click('Retry');
  expect(h.post).toHaveBeenCalledWith('/tasks/task/merges/resync', {
    dir: payload.dir,
    baseShaAfter: payload.baseShaAfter,
  });
  expect(button('Retry')).toBeDefined();
  h.events = [...h.events, { eventType: 'merge.left_committed_resynced', payload }];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(button('Retry')).toBeUndefined();
  expect(document.body.textContent).not.toContain('project files were not re-synced');
});
it('shows a failed Retry request and allows another press', async () => {
  oweResync();
  h.post.mockRejectedValueOnce(new Error('Queue unavailable'));
  await render();
  await click('Retry');
  expect(document.body.textContent).toContain('Queue unavailable');
  await click('Retry');
  expect(h.post).toHaveBeenCalledTimes(2);
});
it('shows owed recovery to a viewer but reserves Retry for the owner', async () => {
  oweResync();
  h.viewer = 'other';
  await render();
  expect(document.body.textContent).toContain('project files were not re-synced');
  expect(button('Retry')).toBeUndefined();
});
it('never derives Retry from stale display copy after completion', async () => {
  oweResync();
  h.events[2]!.payload.reason = 'project files were not re-synced';
  h.events.push({ eventType: 'merge.left_committed_resynced', payload });
  await render();
  expect(button('Retry')).toBeUndefined();
});
