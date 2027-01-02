// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TaskClaimEventView } from '@haive/shared/task-claim-paths';
import { TaskClaims } from './task-claims';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api }));
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: { body: string }) => <p data-testid="markdown">{body}</p>,
}));
const fact = {
  kind: 'landed' as const,
  paths: ['<b>file</b>'],
  components: ['Parser'],
  matchesIncomplete: false,
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('shows history after the park and live claims disappear, with only projected fields', async () => {
  api.get.mockImplementation(async (path: string) =>
    path.endsWith('/claims')
      ? { claims: [], park: null }
      : {
          items: [
            fact,
            {
              ...fact,
              kind: 'proceeded',
              task: { id: 'peer', title: 'Other task' },
              paths: [],
              components: [],
            },
          ],
          nextCursor: null,
        },
  );
  render(<TaskClaims taskId="ended" active={false} />);
  expect(await screen.findByText('Claim history')).toBeTruthy();
  expect(screen.getByText('<b>file</b>')).toBeTruthy();
  expect(screen.getByRole('link').getAttribute('href')).toBe('/tasks/peer');
  expect(screen.getByText('Another task')).toBeTruthy();
  expect(screen.queryByText('Other in-flight work')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Proceed anyway' })).toBeNull();
  expect(api.get.mock.calls.map((args) => args[0]).sort()).toEqual([
    '/tasks/ended/claims',
    '/tasks/ended/claims/events',
  ]);
  expect(api.post).not.toHaveBeenCalled();
});

it('hides recipient identity and summary on a foreign delivery but renders the same fields on the source', async () => {
  const title = 'CANARY-title';
  const sourceTaskId = 'CANARY-id';
  const data = { summary: 'CANARY-summary' };
  const item: TaskClaimEventView = {
    ...fact,
    kind: 'rename',
    recipients: [{ id: sourceTaskId, title }],
    summary: data.summary,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/claims')) return { claims: [] };
    const source = path === '/tasks/source/claims/events';
    return { items: [source ? { ...item, source: true } : item], nextCursor: null };
  });
  const view = render(<TaskClaims taskId="foreign" />);
  expect(await screen.findByText('Summary hidden.')).toBeTruthy();
  expect(screen.getByText('Another task')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  expect(view.container.innerHTML).not.toContain('CANARY');

  view.rerender(<TaskClaims taskId="source" />);
  const link = await screen.findByRole('link', { name: title });
  expect(link.getAttribute('href')).toBe(`/tasks/${sourceTaskId}`);
  expect(screen.getByTestId('markdown').textContent).toBe(data.summary);
});

it('pages older facts on demand and renders an owner summary through MarkdownView', async () => {
  api.get.mockImplementation(async (path: string) =>
    path.endsWith('/claims')
      ? { claims: [] }
      : path.endsWith('?cursor=older')
        ? {
            items: [
              {
                ...fact,
                kind: 'contract_change',
                paths: [],
                components: [],
                summary: '**details**',
                source: true,
              },
            ],
            nextCursor: null,
          }
        : { items: [fact], nextCursor: 'older' },
  );
  render(<TaskClaims taskId="page" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Load older' }));
  expect((await screen.findByTestId('markdown')).textContent).toBe('**details**');
  expect(screen.getAllByText('Parser')).toHaveLength(1);
  expect(screen.queryByText('Load older')).toBeNull();
  expect(api.get).toHaveBeenCalledWith('/tasks/page/claims/events?cursor=older');
});

it('discards a late page on a switch and flags a failed poll until the head refreshes', async () => {
  vi.useFakeTimers();
  const late = Promise.withResolvers<unknown>();
  let fail = false;
  api.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/claims')) return { claims: [] };
    if (path.includes('?')) return late.promise;
    if (fail) throw new Error('offline');
    return path.includes('/first/')
      ? { items: [fact], nextCursor: 'older' }
      : { items: [{ ...fact, paths: ['second.ts'] }], nextCursor: null };
  });
  const view = render(<TaskClaims taskId="first" />);
  await act(async () => {});
  fireEvent.click(screen.getByText('Load older'));
  view.rerender(<TaskClaims taskId="second" />);
  expect(screen.queryByText('<b>file</b>')).toBeNull();
  await act(async () => late.resolve({ items: [fact], nextCursor: null }));
  expect(screen.getByText('second.ts')).toBeTruthy();
  expect(screen.queryByText('<b>file</b>')).toBeNull();
  fail = true;
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(screen.getByRole('status').textContent).toContain('Could not refresh');
  fail = false;
  await act(async () => vi.advanceTimersByTimeAsync(30000));
  expect(screen.queryByRole('status')).toBeNull();
});

it('replaces the history head on every poll without duplicating the growth entry', async () => {
  vi.useFakeTimers();
  let reads = 0;
  api.get.mockImplementation(async (path: string) =>
    path.endsWith('/claims')
      ? { claims: [] }
      : { items: [{ ...fact, kind: 'grown', paths: [`change-${++reads}.ts`] }], nextCursor: null },
  );
  render(<TaskClaims taskId="task" />);
  await act(async () => {});
  expect(screen.getByText('change-1.ts')).toBeTruthy();
  for (const poll of [2, 3]) {
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText(`change-${poll}.ts`)).toBeTruthy();
    expect(screen.queryByText(`change-${poll - 1}.ts`)).toBeNull();
    expect(screen.getAllByText('Claim grew')).toHaveLength(1);
  }
  expect(api.post).not.toHaveBeenCalled();
});

it('distinguishes hidden and expired summaries without displaying residual text', async () => {
  api.get.mockImplementation(async (path: string) =>
    path.endsWith('/claims')
      ? { claims: [] }
      : {
          items: [
            { ...fact, kind: 'rename', summary: 'CANARY' },
            {
              ...fact,
              source: true,
              kind: 'rename',
              summary: 'CANARY',
              summaryScrubbed: true,
              recipients: [{ id: 'local', title: 'Linked receiver' }],
            },
          ],
          nextCursor: null,
        },
  );
  const view = render(<TaskClaims taskId="task" />);
  expect(await screen.findByText('Summary expired.')).toBeTruthy();
  expect(screen.getByText('Summary hidden.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Linked receiver' }).getAttribute('href')).toBe(
    '/tasks/local',
  );
  expect(view.container.textContent).not.toContain('CANARY');
});
