// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TaskClaims } from './task-claims';
const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: h }));
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: { body: string }) => <p>{body}</p>,
}));
const parkId = '00000000-0000-4000-8000-000000000001';
const park = (waitingOnPerson = false) => ({
  id: parkId,
  taskStepId: 'step',
  waitStartedAt: '2026-12-20T11:00:00Z',
  state: 'waiting',
  units: [{ kind: 'single', key: 'spec' }],
  thresholdMinutes: 60,
  proceedAvailable: true,
  holders: [
    {
      task: { id: 'holder', title: 'Update parser' },
      overlappingFiles: ['src/parser.ts'],
      components: ['Parser'],
      waitingOnPerson,
    },
    { overlappingFiles: ['src/foreign.ts'], components: [], waitingOnPerson: false },
  ],
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it.each([true, false])(
  'opens the shared dialog, Escape cancels, posts exact identity and refetches (human=%s)',
  async (human) => {
    h.get.mockResolvedValue({ claims: [], park: park(human) });
    h.post.mockResolvedValue({ parkId, state: 'proceeded' });
    const refreshed = vi.fn();
    render(<TaskClaims taskId="waiter" onProceed={refreshed} />);
    const open = await screen.findByRole('button', { name: 'Proceed anyway' });
    expect(open.getAttribute('data-primary')).toBe(String(human));
    expect(screen.getByRole('link', { name: 'Update parser' }).getAttribute('href')).toBe(
      '/tasks/holder',
    );
    expect(screen.getByText('src/foreign.ts')).toBeTruthy();
    expect(screen.queryAllByText(/waiting on a person/i).length > 0).toBe(human);
    fireEvent.click(open);
    let dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('without waiting');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.post).not.toHaveBeenCalled();
    fireEvent.click(open);
    dialog = screen.getByRole('dialog');
    h.get.mockResolvedValue({ claims: [], park: null });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Proceed anyway' }));
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/tasks/waiter/claims/proceed', { parkId }),
    );
    await waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(h.get.mock.calls.length).toBeGreaterThan(1);
  },
);
it.each([
  ['claim_park_stale', 'no longer current'],
  ['claim_park_resuming', 'already resuming'],
])('renders readable %s refusal', async (code, copy) => {
  h.get.mockResolvedValue({ claims: [], park: park() });
  h.post.mockRejectedValue(Object.assign(new Error('opaque'), { code, status: 409 }));
  render(<TaskClaims taskId="waiter" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Proceed anyway' }));
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Proceed anyway' }),
  );
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(copy));
});

it.each(['pointer', 'stamp', 'state'])(
  'hides a cached park immediately when the current step clears its %s',
  async (field) => {
    h.get.mockResolvedValue({ claims: [], park: park() });
    const liveStep = {
      id: 'step',
      claimWaitId: parkId,
      claimParkState: 'waiting',
      waitingStartedAt: '2026-12-20T11:00:00Z',
    };
    const view = render(<TaskClaims taskId="waiter" liveStep={liveStep} />);
    await screen.findByRole('button', { name: 'Proceed anyway' });
    const cleared = {
      ...liveStep,
      ...(field === 'pointer'
        ? { claimWaitId: null }
        : field === 'state'
          ? { claimParkState: null }
          : { waitingStartedAt: null }),
    };
    view.rerender(<TaskClaims taskId="waiter" liveStep={cleared} />);
    expect(screen.queryByRole('button', { name: 'Proceed anyway' })).toBeNull();
    expect(h.post).not.toHaveBeenCalled();
  },
);

it('shows the live hold reason and replaces it with pause copy', async () => {
  h.get.mockResolvedValue({ claims: [], park: park() });
  const liveStep = {
    id: 'step',
    claimWaitId: parkId,
    claimParkState: 'waiting',
    waitingStartedAt: '2026-12-20T11:00:00Z',
    statusMessage: 'The provider is disabled.',
  };
  const view = render(<TaskClaims taskId="waiter" liveStep={liveStep} />);
  expect(await screen.findByText(/The provider is disabled/)).toBeTruthy();
  view.rerender(<TaskClaims taskId="waiter" liveStep={liveStep} paused />);
  expect(screen.getByText(/Paused — execution is paused/)).toBeTruthy();
  expect(screen.queryByText(/The provider is disabled/)).toBeNull();
});

it('resuming has neither person-wait copy nor a Proceed button', async () => {
  h.get.mockResolvedValue({
    claims: [],
    park: { ...park(true), state: 'resuming', proceedAvailable: false },
  });
  render(<TaskClaims taskId="waiter" />);
  await screen.findByText(/resuming after a release/);
  expect(screen.queryAllByText(/waiting on a person/i)).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'Proceed anyway' })).toBeNull();
});

it.each([
  [401, 'Sign in again'],
  [404, 'no longer available'],
  [503, 'temporarily unavailable'],
  [500, 'could not complete'],
  [undefined, 'connection'],
])('explains HTTP %s failures', async (status, copy) => {
  h.get.mockResolvedValue({ claims: [], park: park() });
  h.post.mockRejectedValue(Object.assign(new Error('opaque'), { status }));
  render(<TaskClaims taskId="waiter" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Proceed anyway' }));
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Proceed anyway' }),
  );
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(copy));
});
it.each(['Cancel', 'Escape'])('clears a Proceed error when closing with %s', async (close) => {
  h.get.mockResolvedValue({ claims: [], park: park() });
  h.post.mockRejectedValue(
    Object.assign(new Error('opaque'), { code: 'claim_park_stale', status: 409 }),
  );
  render(<TaskClaims taskId="waiter" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Proceed anyway' }));
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Proceed anyway' }),
  );
  await screen.findByRole('alert');
  if (close === 'Cancel') fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  else fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('does not restore an error after a pending dialog was cancelled', async () => {
  h.get.mockResolvedValue({ claims: [], park: park() });
  let reject!: (cause: Error) => void;
  h.post.mockReturnValue(
    new Promise((_, no) => {
      reject = no;
    }),
  );
  render(<TaskClaims taskId="waiter" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Proceed anyway' }));
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Proceed anyway' }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await act(async () => {
    reject(new Error('offline'));
  });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('discloses that a holder has more overlapping paths', async () => {
  const projected = park();
  h.get.mockResolvedValue({
    claims: [],
    park: { ...projected, holders: [{ ...projected.holders[0], overlappingFilesTruncated: true }] },
  });
  render(<TaskClaims taskId="waiter" />);
  await screen.findByText(
    'Additional paths omitted; these paths and more may overlap. This list and its overlap check are incomplete.',
  );
});

it('keeps the previous snapshot visible until the post-Proceed refetch lands', async () => {
  h.get.mockResolvedValueOnce({ claims: [], park: park() });
  let finish!: (value: unknown) => void;
  h.get.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  h.post.mockResolvedValue({ state: 'proceeded' });
  const refreshed = vi.fn();
  render(<TaskClaims taskId="waiter" onProceed={refreshed} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Proceed anyway' }));
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Proceed anyway' }),
  );
  await waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
  expect(screen.getByRole('region', { name: 'Waiting for overlapping work' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => {
    finish({ claims: [], park: null });
  });
  expect(screen.queryByRole('region', { name: 'Waiting for overlapping work' })).toBeNull();
});
