// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RepositoryToolingConsent } from '../src/components/repository-tooling-consent';
const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: h }));
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: any) => <div data-md>{body}</div>,
}));
vi.mock('@/components/form-renderer', () => ({
  FormRenderer: ({ onSubmit, submitDisabled, schema }: any) => (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ acknowledge: true });
      }}
    >
      <span>{schema.title}</span>
      <button disabled={submitDisabled}>Approve</button>
    </form>
  ),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});
const reply = {
  state: 'missing',
  generation: null,
  hasGrant: false,
  cwdRel: '.',
  loaderContract: 'test',
  previewToken: randomUUID(),
  form: {
    title: 'Review configuration',
    fields: [{ id: 'acknowledge', type: 'checkbox', default: false }],
  },
};
it('loads current root status, reviews with FormRenderer and keeps the decision out of generic Save', async () => {
  h.get.mockResolvedValue(reply);
  h.post.mockResolvedValue({});
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  await waitFor(() =>
    expect(h.post).toHaveBeenCalledWith('/repositories/repo/tooling-consent', {
      action: 'approve',
      previewToken: reply.previewToken,
      acknowledge: true,
    }),
  );
});
it('a slow closed review cannot populate a reopened context and reveal is cleared on close', async () => {
  let release!: (v: any) => void;
  h.get
    .mockResolvedValueOnce(reply)
    .mockReturnValueOnce(
      new Promise((r) => {
        release = r;
      }),
    )
    .mockResolvedValue(reply);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close review' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  await screen.findByText('Review configuration');
  release({ ...reply, form: { ...reply.form, title: 'Stale review' } });
  await waitFor(() => expect(screen.queryByText('Stale review')).toBeNull());
});
it('a stale-token rejection disables approval until a new review', async () => {
  h.get.mockResolvedValue(reply);
  h.post.mockRejectedValue(new Error('Configuration changed; review again.'));
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  await screen.findByText('Configuration changed; review again.');
  expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it('a decision finishing after navigation cannot replace the new repository notice', async () => {
  let finish!: (v: any) => void;
  h.get.mockResolvedValue(reply);
  h.post.mockReturnValue(
    new Promise((r) => {
      finish = r;
    }),
  );
  const ui = render(<RepositoryToolingConsent repositoryId="old" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  ui.rerender(<RepositoryToolingConsent repositoryId="new" />);
  await waitFor(() =>
    expect(h.get).toHaveBeenCalledWith(
      '/repositories/new/tooling-consent?family=claude&context=root',
    ),
  );
  const before = h.get.mock.calls.length;
  await act(async () => {
    finish({});
  });
  expect(h.get.mock.calls.length).toBe(before);
});

it('explicit hook reveal is ephemeral and disappears when the review closes', async () => {
  h.get.mockResolvedValue(reply);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
  await screen.findByText('Review configuration');
  h.get.mockResolvedValueOnce({ markdown: 'Ephemeral hook text' });
  fireEvent.click(screen.getByRole('button', { name: 'Reveal hook text' }));
  await screen.findByText('Ephemeral hook text');
  fireEvent.click(screen.getByRole('button', { name: 'Close review' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  await screen.findByText('Review configuration');
  expect(screen.queryByText('Ephemeral hook text')).toBeNull();
});

it('requires a completed reveal for this preview before enabling approval of withheld text', async () => {
  h.get.mockResolvedValue({ ...reply, withheld: true });
  h.post.mockResolvedValue({});
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
  expect(
    ((await screen.findByRole('button', { name: 'Approve' })) as HTMLButtonElement).disabled,
  ).toBe(true);
  h.get.mockResolvedValueOnce({ markdown: 'Revealed hook', revealToken: 'receipt' });
  fireEvent.click(screen.getByRole('button', { name: 'Reveal hook text' }));
  await screen.findByText('Revealed hook');
  expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() =>
    expect(h.post).toHaveBeenCalledWith('/repositories/repo/tooling-consent', {
      action: 'approve',
      previewToken: reply.previewToken,
      acknowledge: true,
      revealToken: 'receipt',
    }),
  );
});
