// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
const h = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: { post: h.post } }));
import { DdevRebuildDialog, canRebuildDdev } from './ddev-rebuild-dialog';
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
function Fixture() {
  const [open, setOpen] = useState(true);
  const [notice, setNotice] = useState('');
  return (
    <>
      <p>{notice}</p>
      <DdevRebuildDialog
        taskId={open ? 'task' : null}
        onClose={() => setOpen(false)}
        onQueued={(message: string) => {
          setNotice(message);
          setOpen(false);
        }}
      />
    </>
  );
}
it('states removal, snapshot restoration, loss, and Retry of a failed step', () => {
  render(<Fixture />);
  const copy = screen.getByRole('alertdialog').textContent;
  expect(copy).toMatch(/runner.*removed/i);
  expect(copy).toMatch(/last snapshot.*if one exists/i);
  expect(copy).toMatch(/every change since.*lost/i);
  expect(copy).toMatch(/failed step stays failed.*Retry/i);
});
it('Escape cancels without making a request', () => {
  render(<Fixture />);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(h.post).not.toHaveBeenCalled();
});
it('only confirmation posts a rebuild', async () => {
  h.post.mockResolvedValue({ ok: true, removed: true });
  render(<Fixture />);
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild DDEV' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(h.post).toHaveBeenCalledWith('/tasks/task/ddev/rebuild', {});
});
it('offers the menu action from structured DDEV output only while steps are idle', () => {
  const ddev = {
    stepId: '01c-ddev-env',
    status: 'failed',
    detectOutput: { ddevConfigured: true },
    output: null,
  };
  expect(canRebuildDdev([ddev])).toBe(true);
  expect(canRebuildDdev([{ ...ddev, status: 'running' }])).toBe(false);
  expect(canRebuildDdev([{ ...ddev, status: 'waiting_cli' }])).toBe(false);
  expect(canRebuildDdev([{ ...ddev, detectOutput: null, output: { started: true } }])).toBe(true);
  expect(canRebuildDdev([{ ...ddev, detectOutput: { ddevConfigured: false } }])).toBe(false);
});

it('recognizes DDEV detected after the initial runtime step', () => {
  const step = { status: 'waiting_form', output: null };
  expect(
    canRebuildDdev([{ ...step, stepId: '08a-browser-setup', detectOutput: { ddevMode: true } }]),
  ).toBe(true);
  expect(
    canRebuildDdev([{ ...step, stepId: '99-run-app-ready', detectOutput: { mode: 'ddev' } }]),
  ).toBe(true);
  expect(
    canRebuildDdev([{ ...step, stepId: '99-run-app-ready', detectOutput: { mode: 'app-runner' } }]),
  ).toBe(false);
  expect(
    canRebuildDdev([
      {
        ...step,
        stepId: '01c-ddev-env',
        detectOutput: { ddevConfigured: false, needsConfig: true },
      },
    ]),
  ).toBe(false);
});

it.each([
  [{ ok: true, removed: true }, /removed.*recovery.*queued/i],
  [{ ok: true, removed: false }, /recovery.*queued.*already absent runner/i],
  [{ ok: false, pending: true }, /still pending.*not.*confirmed/i],
])('shows the API rebuild outcome %j', async (reply, text) => {
  h.post.mockResolvedValueOnce(reply);
  render(<Fixture />);
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild DDEV' }));
  expect(await screen.findByText(text)).toBeTruthy();
});
it.each(['busy', 'unknown Docker probe; retry', 'foreign runner', 'no DDEV runtime'])(
  'shows the API refusal: %s',
  async (reason) => {
    h.post.mockRejectedValueOnce(new Error(reason));
    render(<Fixture />);
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild DDEV' }));
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  },
);

it('points pending requests at Activity and asks the user to check again', async () => {
  h.post.mockResolvedValueOnce({ ok: false, pending: true });
  render(<Fixture />);
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild DDEV' }));
  expect(await screen.findByText(/still pending.*Activity tab.*check again/i)).toBeTruthy();
  expect(screen.queryByText(/check task history/i)).toBeNull();
});
it('keeps a finished rebuild failure visible in the dialog', async () => {
  const message = 'DDEV rebuild failed. Try again; recovery may still be needed.';
  h.post.mockRejectedValueOnce(new Error(message));
  render(<Fixture />);
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild DDEV' }));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  expect(screen.queryByText(/still pending/i)).toBeNull();
});

it.each([true, false])(
  'confirms discard with status-specific next steps (failed %s)',
  async (failed) => {
    h.post.mockResolvedValue({ ok: true, outcome: 'discard_rename' });
    const recovery = {
      eventId: 'event',
      snapshot: 'haive-pre-rename-task-backup',
      rename: true,
      failed,
    };
    const queued = vi.fn();
    render(
      <DdevRebuildDialog taskId="task" recovery={recovery} onClose={() => {}} onQueued={queued} />,
    );
    const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(screen.getByRole('alertdialog').textContent).toContain(recovery.snapshot);
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('radio', { name: /discard rename/i }));
    expect(screen.getByRole('alertdialog').textContent).not.toMatch(/removed at cleanup/i);
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
    expect(h.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
    await waitFor(() => expect(queued).toHaveBeenCalledOnce());
    expect(h.post).toHaveBeenCalledWith('/tasks/task/ddev/resolve-restore', {
      eventId: 'event',
      action: 'discard_rename',
      confirm: true,
    });
    expect(queued.mock.calls[0]?.[0]).toMatch(/discard/i);
    expect(queued.mock.calls[0]?.[0].includes('Retry or Skip the failed step')).toBe(failed);
  },
);
it('offers only Restore without Keep eligibility and never submits automatically', () => {
  render(
    <DdevRebuildDialog
      taskId="task"
      recovery={{ eventId: 'event', snapshot: 'saved', rename: false }}
      onClose={() => {}}
      onQueued={() => {}}
    />,
  );
  expect(screen.queryByRole('radio', { name: /discard/i })).toBeNull();
  expect(screen.queryByRole('radio', { name: /keep the live/i })).toBeNull();
  expect(screen.getByRole('checkbox')).toBeTruthy();
  expect(h.post).not.toHaveBeenCalled();
});

it('shows the startup refusal in the Restore dialog without announcing a request', async () => {
  const message = 'The task’s runtime is starting. Wait for startup to finish, then retry Restore.';
  h.post.mockRejectedValueOnce(new Error(message));
  const queued = vi.fn();
  render(
    <DdevRebuildDialog
      taskId="task"
      recovery={{ eventId: 'event', snapshot: 'saved', rename: false }}
      onClose={() => {}}
      onQueued={queued}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  expect(queued).not.toHaveBeenCalled();
});

it('keeps the same form through a started receipt and displays the command failure', async () => {
  const request = Promise.withResolvers<never>();
  h.post.mockReturnValueOnce(request.promise);
  const dialog = (eventId: string) => (
    <DdevRebuildDialog
      taskId={eventId === 'settled' ? null : eventId}
      recovery={
        eventId === 'settled'
          ? undefined
          : { eventId, obligationId: 'owed', snapshot: 'saved', rename: true }
      }
      onClose={() => {}}
      onQueued={vi.fn()}
    />
  );
  const { rerender } = render(dialog('owed'));
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
  await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
  rerender(dialog('started'));
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  rerender(dialog('settled'));
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  rerender(dialog('failure'));
  request.reject(new Error('The restore command failed.'));
  expect(await screen.findByText('The restore command failed.')).toBeTruthy();
});

it('only offers confirmed discard on an ended task and explains cleanup', async () => {
  const recovery = {
    eventId: 'event',
    rename: true,
    snapshot: 'haive-pre-rename-task-backup',
    discardOnly: true,
  };
  h.post.mockResolvedValueOnce({ ok: true, outcome: 'discard_rename' });
  render(
    <DdevRebuildDialog taskId="task" recovery={recovery} onClose={() => {}} onQueued={vi.fn()} />,
  );
  expect(screen.queryByRole('radio', { name: /^restore$/i })).toBeNull();
  expect(screen.getByRole('alertdialog').textContent).toMatch(
    /worktree.*backup.*removed at cleanup/i,
  );
  const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
  await waitFor(() =>
    expect(h.post).toHaveBeenCalledWith('/tasks/task/ddev/resolve-restore', {
      eventId: 'event',
      action: 'discard_rename',
      confirm: true,
    }),
  );
});

it.each(['haive-import-task', null])(
  'confirms Keep separately and names what is given up (%s)',
  async (snapshot) => {
    h.post.mockResolvedValueOnce({ ok: true, outcome: 'keep_live' });
    const queued = vi.fn();
    render(
      <DdevRebuildDialog
        taskId="task"
        recovery={{
          eventId: 'event',
          snapshot,
          rename: false,
          canKeepLive: true,
          started: !!snapshot,
        }}
        onClose={() => {}}
        onQueued={queued}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('radio', { name: /keep the live database/i }));
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    const body = screen.getByRole('alertdialog').textContent;
    expect(body).toMatch(/current tables.*incomplete/i);
    if (snapshot) expect(body).toMatch(/restore may not have finished.*incomplete/i);
    expect(body).toMatch(
      snapshot
        ? /stop restoring.*haive-import-task.*until.*task/i
        : /could not name.*nothing will be restored.*nothing is deleted/i,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
    expect(h.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
    await waitFor(() => expect(queued).toHaveBeenCalledOnce());
    expect(h.post).toHaveBeenCalledWith('/tasks/task/ddev/resolve-restore', {
      eventId: 'event',
      action: 'keep_live',
      confirm: true,
    });
    expect(queued.mock.calls[0]?.[0]).toMatch(/kept/i);
  },
);

it('explains an already removed workspace when discarding a rename restore', async () => {
  h.post.mockResolvedValueOnce({ ok: true, outcome: 'discard_rename' });
  const queued = vi.fn();
  render(
    <DdevRebuildDialog
      taskId="task"
      recovery={{
        eventId: 'event',
        rename: true,
        snapshot: 'saved',
        discardOnly: true,
        workspaceGone: true,
      }}
      onClose={() => {}}
      onQueued={queued}
    />,
  );
  expect(screen.getByRole('alertdialog').textContent).toContain('The workspace is gone');
  expect(screen.getByRole('alertdialog').textContent).not.toContain('will be removed at cleanup');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm choice' }));
  await waitFor(() => expect(queued).toHaveBeenCalled());
  expect(queued.mock.calls[0]![0]).toContain('workspace is gone');
  expect(queued.mock.calls[0]![0]).not.toContain('stays until');
});
