// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import RagPlaygroundPage from './page';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('queryId=original'),
}));
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: { body: string }) => <div>{body}</div>,
}));

afterEach(cleanup);

it('shows the global warning with current results, including zero hits, until a healthy rerun', async () => {
  api.get.mockImplementation(async (path: string) =>
    path.endsWith('/queries/original')
      ? { taskId: 'task', taskTitle: 'Task', query: 'cookies', hits: [], text: '' }
      : { tasks: [], queries: [], hasMore: false },
  );
  const note = 'Global KB unavailable. Ask an admin to check Settings > Global KB.';
  api.post
    .mockResolvedValueOnce({ hits: [{}], text: 'Local result', note })
    .mockResolvedValueOnce({ hits: [], text: '', note })
    .mockResolvedValueOnce({ hits: [{}], text: 'Recovered result' });

  render(<RagPlaygroundPage />);
  const run = await screen.findByRole('button', { name: 'Run query' });
  fireEvent.click(run);
  expect(await screen.findByText('Local result')).toBeTruthy();
  expect(screen.getByText(note)).toBeTruthy();
  fireEvent.click(run);
  expect(await screen.findByText('Current results · 0 hits')).toBeTruthy();
  expect(screen.getByText(note)).toBeTruthy();
  fireEvent.click(run);
  expect(await screen.findByText('Recovered result')).toBeTruthy();
  expect(screen.queryByText(note)).toBeNull();
});
