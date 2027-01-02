// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RepositoryToolingConsent } from '../src/components/repository-tooling-consent';
const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ api: h }));
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
afterEach(() => {
  cleanup();
  if (originalScrollIntoView)
    Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  vi.clearAllMocks();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});
const reply = {
  family: 'claude',
  state: 'missing',
  generation: null,
  hasGrant: false,
  cwdRel: '.',
  loaderContract: 'test',
  previewToken: randomUUID(),
  form: {
    title: 'Review repository tooling',
    description: 'Review configuration',
    submitLabel: 'Approve',
    fields: [
      {
        id: 'acknowledge',
        type: 'checkbox',
        label: 'I understand.',
        required: true,
        default: false,
      },
    ],
  },
};
async function openReview() {
  const review = await screen.findByRole('button', { name: 'Review' });
  await waitFor(() => expect((review as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(review);
}
it('loads current root status, reviews with FormRenderer and keeps the decision out of generic Save', async () => {
  h.get.mockResolvedValue(reply);
  h.post.mockResolvedValue({});
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() =>
    expect(h.post).toHaveBeenCalledWith('/repositories/repo/tooling-consent', {
      action: 'approve',
      previewToken: reply.previewToken,
      acknowledge: true,
    }),
  );
  expect((await screen.findByRole('status')).textContent).toContain(
    'Claude tooling approved for the repository root',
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
  await openReview();
  fireEvent.click(screen.getByRole('button', { name: 'Close review' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  await screen.findByText('Review configuration');
  release({ ...reply, form: { ...reply.form, description: 'Stale review' } });
  await waitFor(() => expect(screen.queryByText('Stale review')).toBeNull());
});
it('scrolls a protection refusal into view once after the approval form in the named review dialog', async () => {
  const scrollIntoView = vi.fn();
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollIntoView,
  });
  window.history.replaceState(null, '', '/?toolingFamily=grok');
  const message =
    'The administrator turned off protection for Grok. You can’t approve Grok tooling until protection is back on.';
  const grok = { ...reply, family: 'grok' };
  h.get
    .mockResolvedValueOnce(grok)
    .mockResolvedValueOnce(grok)
    .mockResolvedValue({
      ...grok,
      state: 'unprotected',
      previewToken: null,
    });
  h.post.mockRejectedValue(new Error(message));
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  fireEvent.click(await screen.findByRole('checkbox'));
  expect(scrollIntoView).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Review repository tooling' }));
  const alert = await dialog.findByRole('alert');
  expect(alert.textContent).toBe(message);
  const approve = dialog.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
  const refusal = approve.form!.nextElementSibling!;
  expect(refusal.contains(alert)).toBe(true);
  expect(refusal.classList.contains('mt-3')).toBe(true);
  // The scroll runs in a passive effect, which a loaded runner can flush after the alert appears.
  await waitFor(() => expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' }));
  expect(scrollIntoView.mock.contexts[0]).toBe(refusal);
  expect(approve.disabled).toBe(true);
  fireEvent.click(dialog.getByRole('button', { name: 'Review again' }));
  await dialog.findByRole('button', { name: 'Approve' });
  expect(dialog.queryByRole('alert')).toBeNull();
  const refreshedApprove = dialog.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
  expect(refreshedApprove.form!.nextElementSibling?.classList.contains('mt-3')).toBe(false);
  expect(dialog.getByText(message)).toBeTruthy();
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
});

it('announces a review failure even when no preview loaded', async () => {
  h.get.mockResolvedValueOnce(reply).mockRejectedValueOnce(new Error('Review unavailable'));
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  const dialog = within(screen.getByRole('dialog', { name: 'Review repository tooling' }));
  expect((await dialog.findByRole('alert')).textContent).toBe('Review unavailable');
});

it.each(['Claude', 'Gemini', 'Grok'])(
  'explains why Approve is disabled when %s protection is off',
  async (name) => {
    const family = name.toLowerCase();
    window.history.replaceState(null, '', '/?toolingFamily=' + family);
    h.get.mockResolvedValue({ ...reply, family, state: 'unprotected', previewToken: null });
    render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    const dialog = within(screen.getByRole('dialog'));
    const approve = await dialog.findByRole('button', { name: 'Approve' });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    expect(
      dialog.getByText(
        `The administrator turned off protection for ${name}. You can’t approve ${name} tooling until protection is back on.`,
      ),
    ).toBeTruthy();
  },
);

it('a stale-token rejection disables approval until a new review', async () => {
  h.get.mockResolvedValue(reply);
  h.post.mockRejectedValue(new Error('Configuration changed; review again.'));
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await screen.findByText('Configuration changed; review again.');
  expect(screen.queryByRole('status')).toBeNull();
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
  await openReview();
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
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
  expect(screen.queryByRole('status')).toBeNull();
});

it('explicit hooks and permissions reveal is ephemeral and disappears when the review closes', async () => {
  h.get.mockResolvedValue({ ...reply, withheld: true });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  await screen.findByText('Review configuration');
  h.get.mockResolvedValueOnce({ markdown: 'Ephemeral hooks and permissions: Bash(*)' });
  fireEvent.click(screen.getByRole('button', { name: 'Reveal hooks and permissions' }));
  const revealed = await screen.findByText('Ephemeral hooks and permissions: Bash(*)');
  const body = revealed.closest('.haive-md')!;
  expect(body.classList.contains('max-h-none')).toBe(true);
  expect(body.classList.contains('overflow-visible')).toBe(true);
  expect(body.closest('.overflow-y-auto')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close review' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  await screen.findByText('Review configuration');
  expect(screen.queryByText('Ephemeral hooks and permissions: Bash(*)')).toBeNull();
});

it('requires a completed reveal for this preview before enabling approval of withheld text', async () => {
  h.get.mockResolvedValue({ ...reply, withheld: true });
  h.post.mockResolvedValue({});
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  expect(
    ((await screen.findByRole('button', { name: 'Approve' })) as HTMLButtonElement).disabled,
  ).toBe(true);
  h.get.mockResolvedValueOnce({
    markdown: 'Revealed permissions: Bash(echo -----BEGIN PRIVATE KEY-----)',
    revealToken: 'receipt',
  });
  fireEvent.click(screen.getByRole('button', { name: 'Reveal hooks and permissions' }));
  await screen.findByText('Revealed permissions: Bash(echo -----BEGIN PRIVATE KEY-----)');
  expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  fireEvent.click(screen.getByRole('checkbox'));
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

it('offers Gemini review and revokes a Gemini approval with its own family', async () => {
  h.get.mockImplementation(async (url: string) => ({
    ...reply,
    family: url.includes('family=gemini') ? 'gemini' : 'claude',
    hasGrant: true,
  }));
  h.post.mockResolvedValue({});
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.change(screen.getByRole('combobox', { name: 'CLI family' }), {
    target: { value: 'gemini' },
  });
  await openReview();
  await waitFor(() =>
    expect(h.get).toHaveBeenCalledWith(
      '/repositories/repo/tooling-consent?family=gemini&context=root',
    ),
  );
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const revoke = await screen.findByRole('button', { name: 'Revoke' });
  fireEvent.click(revoke);
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/Gemini.*root/));
  expect(h.post).not.toHaveBeenCalled();
  fireEvent.click(revoke);
  await waitFor(() =>
    expect(h.post).toHaveBeenCalledWith(
      '/repositories/repo/tooling-consent',
      expect.objectContaining({ action: 'revoke', family: 'gemini' }),
    ),
  );
  expect((await screen.findByRole('status')).textContent).toContain(
    'Gemini tooling approval for the repository root revoked',
  );
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'claude' } });
  expect(screen.queryByRole('status')).toBeNull();
});

it('a late Claude preview cannot fill a Gemini review after changing families', async () => {
  let release!: (v: any) => void;
  h.get
    .mockResolvedValueOnce(reply)
    .mockReturnValueOnce(
      new Promise((r) => {
        release = r;
      }),
    )
    .mockImplementation(async (url: string) => ({
      ...reply,
      family: url.includes('family=gemini') ? 'gemini' : 'claude',
      form: { ...reply.form, description: 'Gemini review' },
    }));
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  fireEvent.click(screen.getByRole('button', { name: 'Close review' }));
  fireEvent.change(screen.getByRole('combobox', { name: 'CLI family' }), {
    target: { value: 'gemini' },
  });
  await openReview();
  await screen.findByText('Gemini review');
  await act(async () => {
    release({ ...reply, form: { ...reply.form, description: 'Stale Claude review' } });
  });
  expect(screen.queryByText('Stale Claude review')).toBeNull();
});

it('keeps a task context link only for the family it came from', async () => {
  h.get.mockImplementation(async (url: string) => ({
    ...reply,
    family: url.includes('family=gemini') ? 'gemini' : 'claude',
  }));
  window.history.replaceState(null, '', `/?toolingFamily=gemini&toolingContext=${randomUUID()}`);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  expect(await screen.findByRole('button', { name: 'Review task context' })).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'CLI family' }), {
    target: { value: 'claude' },
  });
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Review task context' })).toBeNull(),
  );
  fireEvent.change(screen.getByRole('combobox', { name: 'CLI family' }), {
    target: { value: 'gemini' },
  });
  expect(await screen.findByRole('button', { name: 'Review task context' })).toBeTruthy();
});

it('keeps a Claude-origin task context link only for Claude', async () => {
  h.get.mockImplementation(async (url: string) => ({
    ...reply,
    family: url.includes('family=gemini') ? 'gemini' : 'claude',
  }));
  window.history.replaceState(null, '', `/?toolingContext=${randomUUID()}`);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  expect(await screen.findByRole('button', { name: 'Review task context' })).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'CLI family' }), {
    target: { value: 'gemini' },
  });
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Review task context' })).toBeNull(),
  );
  fireEvent.change(screen.getByRole('combobox', { name: 'CLI family' }), {
    target: { value: 'claude' },
  });
  expect(await screen.findByRole('button', { name: 'Review task context' })).toBeTruthy();
});

it('a Gemini deep link never requests the Claude family', async () => {
  h.get.mockResolvedValue({ ...reply, family: 'gemini' });
  window.history.replaceState(null, '', '/?toolingFamily=gemini');
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  await screen.findByText('Review configuration');
  const urls = h.get.mock.calls.map(([url]) => url as string);
  expect(urls.filter((url) => !url.includes('family=gemini'))).toEqual([]);
});

it('keeps Grok root status separate from a linked task and requires its own hook reveal', async () => {
  const context = randomUUID();
  const grok = { ...reply, family: 'grok', loaderContract: 'grok-hooks-v1' };
  window.history.replaceState(null, '', '/?toolingFamily=grok&toolingContext=' + context);
  h.get.mockImplementation(async (url: string) =>
    url.includes('/hooks?')
      ? { markdown: 'ephemeral command', revealToken: 'receipt' }
      : url.endsWith(context)
        ? {
            ...grok,
            withheld: true,
            state: 'changed',
            hasGrant: true,
            previewToken: 'task-token',
            reason: 'The command files changed.',
          }
        : { ...grok, state: 'applied', hasGrant: true },
  );
  h.post.mockResolvedValue({});
  render(<RepositoryToolingConsent repositoryId="repo" />);
  const review = await screen.findByRole('button', { name: 'Review task context' });
  expect(h.get.mock.calls[0]![0]).toBe(
    '/repositories/repo/tooling-consent?family=grok&context=root',
  );
  expect(screen.getByRole('option', { name: 'Grok' })).toBeTruthy();
  await screen.findByText(/root Grok.*approved/i);
  fireEvent.click(review);
  await screen.findByText('The command files changed.');
  expect(h.get).toHaveBeenLastCalledWith(
    '/repositories/repo/tooling-consent?family=grok&context=' + context,
  );
  const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
  expect(approve.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Reveal hooks' }));
  await screen.findByText('ephemeral command');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(approve);
  await waitFor(() =>
    expect(h.post).toHaveBeenCalledWith('/repositories/repo/tooling-consent', {
      action: 'approve',
      previewToken: 'task-token',
      acknowledge: true,
      revealToken: 'receipt',
    }),
  );
  await waitFor(() => expect(screen.queryByText('ephemeral command')).toBeNull());
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'gemini' } });
  expect(screen.queryByRole('button', { name: 'Review task context' })).toBeNull();
});

it('discards a late Grok reveal after switching families and revokes an unavailable root grant', async () => {
  const grok = {
    ...reply,
    family: 'grok',
    loaderContract: 'grok-hooks-v1',
    hasGrant: true,
    withheld: true,
    generation: randomUUID(),
  };
  const pending = Promise.withResolvers<unknown>();
  h.get.mockImplementation(async (url: string) =>
    url.includes('/hooks?')
      ? pending.promise
      : url.includes('family=grok')
        ? grok
        : { ...reply, family: 'claude' },
  );
  h.post.mockResolvedValue({});
  render(<RepositoryToolingConsent repositoryId="repo" />);
  const select = screen.getByRole('combobox');
  expect(screen.getByRole('option', { name: 'Grok' })).toBeTruthy();
  fireEvent.change(select, { target: { value: 'grok' } });
  await screen.findByRole('button', { name: 'Revoke root approval' });
  await openReview();
  fireEvent.click(await screen.findByRole('button', { name: 'Reveal hooks' }));
  fireEvent.change(select, { target: { value: 'claude' } });
  await act(async () => pending.resolve({ markdown: 'stale command', revealToken: 'stale' }));
  expect(screen.queryByText('stale command')).toBeNull();
  h.get.mockResolvedValue({
    ...grok,
    state: 'unavailable',
    previewToken: null,
    form: undefined,
    otherGrantCwds: ['pkg', 'tools'],
  });
  fireEvent.change(select, { target: { value: 'grok' } });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const revoke = await screen.findByRole('button', { name: 'Revoke root approval' });
  fireEvent.click(revoke);
  expect(h.post).not.toHaveBeenCalled();
  fireEvent.click(revoke);
  expect(h.post).toHaveBeenCalledWith('/repositories/repo/tooling-consent', {
    action: 'revoke',
    family: 'grok',
    loaderContract: grok.loaderContract,
    cwdRel: '.',
    expectedGeneration: grok.generation,
  });

  const nested = await screen.findByRole('button', { name: /Revoke.*pkg/ });
  const row = nested.parentElement!;
  expect(screen.getByRole('button', { name: /Revoke.*tools/ }).parentElement).toBe(row);
  expect(row.classList.contains('flex')).toBe(true);
  expect(row.classList.contains('gap-2')).toBe(true);
  confirm.mockReturnValueOnce(false);
  fireEvent.click(nested);
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('"pkg"'));
  expect(h.post).toHaveBeenCalledTimes(1);
  fireEvent.click(nested);
  expect(h.post).toHaveBeenLastCalledWith('/repositories/repo/tooling-consent', {
    action: 'revoke',
    family: 'grok',
    loaderContract: grok.loaderContract,
    cwdRel: 'pkg',
    expectedGeneration: grok.generation,
  });
});

it.each(['claude', 'gemini', 'grok'])(
  'keeps an approved %s review readable without asking again',
  async (family) => {
    window.history.replaceState(null, '', '/?toolingFamily=' + family);
    h.get.mockResolvedValue({ ...reply, family, hasGrant: true, state: 'applied', withheld: true });
    render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    await screen.findByText('Review configuration');
    const dialog = within(document.querySelector<HTMLElement>('[data-haive-dialog]')!);
    expect(dialog.getByText(/approved/i)).toBeTruthy();
    expect(dialog.queryByRole('checkbox')).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(dialog.getByRole('button', { name: 'Revoke' })).toBeTruthy();
    expect(dialog.getByRole('button', { name: /Reveal hooks/ })).toBeTruthy();
  },
);

it('explains why only inactive Grok approvals are listed and identifies each one', async () => {
  window.history.replaceState(null, '', '/?toolingFamily=grok');
  h.get.mockResolvedValue({
    ...reply,
    family: 'grok',
    loaderContract: 'grok-hooks-v1',
    inactiveGrants: [
      { cwdRel: '.', loaderContract: 'grok-hooks-v1', reason: 'former_owner' },
      { cwdRel: '__pkg__', loaderContract: 'old__loader__', reason: 'older_contract' },
    ],
  });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await screen.findByText(/None are approved for the repository root/);
  expect(screen.getByText(/inactive approvals below/i)).toBeTruthy();
  const former = screen.getByRole('button', { name: /Revoke inactive Grok.*repository root/ });
  expect(former.parentElement?.textContent).toMatch(/former owner.*no longer applies/i);
  const older = screen.getByRole('button', { name: /Revoke inactive Grok.*__pkg__/ });
  expect(older.parentElement?.textContent).toMatch(/older.*loading rules.*no longer applies/i);
  expect(within(older.parentElement!).getByText('"old__loader__"').tagName).toBe('CODE');
  expect(former.parentElement?.textContent).toContain('Loading rules version "grok-hooks-v1"');
  expect(former.getAttribute('aria-label')).toContain('Loading rules version "grok-hooks-v1"');
  fireEvent.click(former);
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/former owner.*no longer applies/i));
  expect(h.post).not.toHaveBeenCalled();
});

it('revokes an inactive grant by its own contract while keeping the current root control', async () => {
  const generation = randomUUID();
  const inactive = { cwdRel: '.', loaderContract: 'old__loader__' };
  h.get.mockResolvedValue({
    ...reply,
    generation,
    hasGrant: true,
    inactiveGrants: [{ ...inactive, reason: 'older_contract' }],
  });
  h.post.mockResolvedValue({});
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await screen.findByRole('button', { name: 'Revoke root approval' });
  fireEvent.click(screen.getByRole('button', { name: /Revoke inactive Claude.*old__loader__/ }));
  expect(screen.queryByText(/inactive approvals below/i)).toBeNull();
  const version = 'Loading rules version "old__loader__"';
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(version));
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/older.*loading rules/i));
  expect(h.post).toHaveBeenCalledWith('/repositories/repo/tooling-consent', {
    action: 'revoke',
    family: 'claude',
    ...inactive,
    expectedGeneration: generation,
  });
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain(version);
});

it('drops the approved notice once a failed reveal marks the review stale', async () => {
  window.history.replaceState(null, '', '/?toolingFamily=grok');
  const grok = { ...reply, family: 'grok', hasGrant: true, state: 'applied', withheld: true };
  h.get.mockImplementation(async (url: string) => {
    if (url.includes('/hooks?')) throw new Error('Configuration changed; review again.');
    return grok;
  });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  const dialog = within(document.querySelector<HTMLElement>('[data-haive-dialog]')!);
  await dialog.findByText(/Grok hook declarations are approved/);
  fireEvent.click(await dialog.findByRole('button', { name: /Reveal hooks/ }));
  await dialog.findByText('Configuration changed; review again.');
  expect(dialog.queryByText(/Grok hook declarations are approved/)).toBeNull();
});

it.each(['Claude', 'Gemini'])('revokes a nested %s grant from the root card', async (name) => {
  const family = name.toLowerCase();
  window.history.replaceState(null, '', '/?toolingFamily=' + family);
  const generation = randomUUID();
  h.get.mockResolvedValue({ ...reply, family, generation, otherGrantCwds: ['app/cli'] });
  h.post.mockResolvedValue({});
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.click(
    await screen.findByRole('button', { name: `Revoke ${name} approval for "app/cli"` }),
  );
  expect(h.post).toHaveBeenCalledWith('/repositories/repo/tooling-consent', {
    action: 'revoke',
    family,
    cwdRel: 'app/cli',
    loaderContract: reply.loaderContract,
    expectedGeneration: generation,
  });
});

it('names a revoked directory as literal text in the success notice', async () => {
  window.history.replaceState(null, '', '/?toolingFamily=grok');
  h.get.mockResolvedValue({
    ...reply,
    family: 'grok',
    loaderContract: 'grok-hooks-v1',
    hasGrant: true,
    generation: randomUUID(),
    state: 'unavailable',
    previewToken: null,
    form: undefined,
    otherGrantCwds: ['__pkg__'],
  });
  h.post.mockResolvedValue({});
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  fireEvent.click(await screen.findByRole('button', { name: /Revoke.*__pkg__/ }));
  const status = await screen.findByRole('status');
  expect(status.querySelector('code')?.textContent).toBe('"__pkg__"');
  expect(status.querySelector('strong')).toBeNull();
});

it('leads with the literal Grok subdirectory cause on the card and in review', async () => {
  window.history.replaceState(null, '', '/?toolingFamily=grok');
  h.get.mockResolvedValue({
    ...reply,
    family: 'grok',
    state: 'unsupported',
    reason:
      'The subdirectory `".grok/hooks/__extra__"` prevents approval of the entire Grok hook set.',
    previewToken: null,
    form: undefined,
  });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  expect((await screen.findByText('".grok/hooks/__extra__"')).tagName).toBe('CODE');
  expect(screen.getByText(/Task runs remain protected/).textContent).toBe(
    'The subdirectory ".grok/hooks/__extra__" prevents approval of the entire Grok hook set. Task runs remain protected.',
  );
  await openReview();
  const dialog = within(screen.getByRole('dialog'));
  expect((await dialog.findByText('".grok/hooks/__extra__"')).tagName).toBe('CODE');
  expect(dialog.queryByText(/unsupported declarations/)).toBeNull();
  expect(dialog.getByText(/^Root review.*The subdirectory/).textContent).toContain(
    'Task runs remain protected.',
  );
});

it('scopes malformed Grok hooks to the root card and the linked task review', async () => {
  window.history.replaceState(null, '', '/?toolingFamily=grok&toolingContext=' + randomUUID());
  h.get.mockResolvedValue({
    ...reply,
    family: 'grok',
    state: 'unsupported',
    reason: 'A Grok hook file is malformed.',
    previewToken: null,
    form: undefined,
  });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await screen.findByText(/A Grok hook file is malformed/);
  expect(screen.getByText(/Task runs remain protected/).textContent).toBe(
    'A Grok hook file is malformed. Task runs remain protected.',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review task context' }));
  const dialog = within(screen.getByRole('dialog'));
  await dialog.findByText(/A Grok hook file is malformed/);
  expect(dialog.getByText(/Task runs remain protected/).textContent).toMatch(
    /^Task review.*A Grok hook file is malformed/,
  );
});

it('flags reviewable Grok hooks on the card before opening the dialog', async () => {
  window.history.replaceState(null, '', '/?toolingFamily=grok');
  h.get.mockResolvedValue({ ...reply, family: 'grok', withheld: true });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await screen.findByText(/Grok command hooks to review/);
  expect(h.get).toHaveBeenCalledTimes(1);
});

it('does not advertise a review when Grok found no hooks', async () => {
  window.history.replaceState(null, '', '/?toolingFamily=grok');
  h.get.mockResolvedValue({
    ...reply,
    family: 'grok',
    form: undefined,
    previewToken: null,
    reason: 'No Grok command hooks were found in this directory.',
  });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await screen.findByText(/No Grok command hooks were found/);
  expect(screen.queryByText(/Grok command hooks to review/)).toBeNull();
});

it.each(['claude', 'gemini', 'grok'])('shows one review title for %s', async (family) => {
  window.history.replaceState(null, '', '/?toolingFamily=' + family);
  h.get.mockResolvedValue({ ...reply, family });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  await screen.findByRole('checkbox');
  expect(screen.getAllByRole('heading', { name: 'Review repository tooling' })).toHaveLength(1);
});

it('names the modal with its single review heading', async () => {
  h.get.mockResolvedValue(reply);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  await screen.findByRole('checkbox');
  const dialog = screen.getByRole('dialog', { name: 'Review repository tooling' });
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(dialog.getAttribute('aria-labelledby')).toBe(within(dialog).getByRole('heading').id);
});

it('gives the scrolling review panel the full review width', async () => {
  h.get.mockResolvedValue(reply);
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  const panel = (await screen.findByRole('checkbox')).closest('.overflow-y-auto')!;
  expect(panel.classList.contains('max-w-3xl')).toBe(true);
  expect(panel.classList.contains('max-w-lg')).toBe(false);
});

it('uses the first Escape for a maximized section and the next for the review', async () => {
  h.get.mockResolvedValue({
    ...reply,
    form: { ...reply.form, infoSections: [{ title: 'Sources', body: 'Files', defaultOpen: true }] },
  });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  await openReview();
  fireEvent.click(await screen.findByRole('button', { name: 'Maximize' }));
  expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('button', { name: 'Exit fullscreen' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Maximize' })).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('button', { name: 'Close review' })).toBeNull();
});

it.each(['Exit fullscreen', 'Download'])(
  'returns focus to Maximize when Escape leaves fullscreen from %s',
  async (name) => {
    h.get.mockResolvedValue({
      ...reply,
      form: {
        ...reply.form,
        infoSections: [{ title: 'Sources', body: 'Files', defaultOpen: true }],
      },
    });
    render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    fireEvent.click(await screen.findByRole('button', { name: 'Maximize' }));
    screen.getByRole('button', { name }).focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Maximize' }));
    expect(screen.getByRole('button', { name: 'Close review' })).toBeTruthy();
  },
);

it.each([true, false])(
  'refreshes the card and retains a failed decision (closed early: %s)',
  async (early) => {
    const post = Promise.withResolvers<never>();
    h.get
      .mockResolvedValueOnce(reply)
      .mockResolvedValueOnce(reply)
      .mockResolvedValue({ ...reply, hasGrant: true, state: 'applied' });
    h.post.mockReturnValue(post.promise);
    const { container } = render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    const close = screen.getByRole('button', { name: 'Close review' });
    if (early) fireEvent.click(close);
    await act(async () => post.reject(new Error('Approval changed')));
    expect(h.get).toHaveBeenCalledTimes(3);
    expect(within(container).getByRole('button', { name: 'Revoke root approval' })).toBeTruthy();
    if (!early) {
      expect(screen.getByRole('button', { name: 'Review again' })).toBeTruthy();
      fireEvent.click(close);
    }
    expect(within(container).getByText('Approval changed')).toBeTruthy();
  },
);

it.each(['claude', 'gemini'])(
  'explains empty %s settings on the card and in review',
  async (family) => {
    window.history.replaceState(null, '', '/?toolingFamily=' + family);
    const reason = 'No supported settings in this directory.';
    h.get.mockResolvedValue({ ...reply, family, previewToken: null, form: undefined, reason });
    const { container } = render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    await waitFor(() => expect(screen.getAllByText(reason)).toHaveLength(2));
    expect(within(container).queryByText(/Review it to enable/)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  },
);

it.each([
  ['claude', 'applied', 'There are no Claude settings to approve in this directory.'],
  ['gemini', 'applied', 'There are no Gemini settings to approve in this directory.'],
  ['grok', 'changed', 'No Grok command hooks were found in this directory.'],
] as const)(
  'shows only the empty %s notice on the card and in review',
  async (family, state, reason) => {
    window.history.replaceState(null, '', '/?toolingFamily=' + family);
    h.get.mockResolvedValue({
      ...reply,
      family,
      state,
      hasGrant: true,
      previewToken: null,
      form: undefined,
      reason,
    });
    const { container } = render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    const dialog = within(screen.getByRole('dialog'));
    await dialog.findByText(reason);
    for (const view of [within(container), dialog]) {
      expect(view.getAllByText(reason)).toHaveLength(1);
      expect(
        view.queryByText(/configuration is approved|previous approval does not cover/i),
      ).toBeNull();
    }
  },
);

it.each(['claude', 'gemini', 'grok'])('explains when %s approval is checked', async (family) => {
  window.history.replaceState(null, '', '/?toolingFamily=' + family);
  h.get.mockResolvedValue({ ...reply, family, state: 'applied', hasGrant: true });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  const notice = await screen.findByText(/is approved|are approved/);
  expect(notice.textContent).toContain('checks again whether the approval still applies');
  expect(notice.textContent).not.toMatch(/managed process|eligibility/i);
});

it.each([true, false])(
  'matches revoke guidance to the action and confirmation (grant: %s)',
  async (hasGrant) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    h.get.mockResolvedValue({ ...reply, hasGrant });
    render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    await screen.findByRole('checkbox');
    expect(screen.getByText(/Environment values are never revealed/)).toBeTruthy();
    const guidance = screen.queryByText(/Revoke affects/);
    if (!hasGrant) {
      expect(guidance).toBeNull();
      return;
    }
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(guidance?.textContent).toContain('Revoke affects future runs only.');
    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('Revoke affects future runs only.'),
    );
  },
);

it.each(['claude', 'gemini', 'grok'])(
  'omits Reveal when all %s text is already visible',
  async (family) => {
    window.history.replaceState(null, '', '/?toolingFamily=' + family);
    h.get.mockResolvedValue({ ...reply, family, withheld: false });
    render(<RepositoryToolingConsent repositoryId="repo" />);
    await openReview();
    await screen.findByRole('checkbox');
    expect(screen.queryByRole('button', { name: /Reveal hooks/ })).toBeNull();
  },
);

it.each(['claude', 'gemini'])('keeps Revoke available for an empty %s grant', async (family) => {
  window.history.replaceState(null, '', '/?toolingFamily=' + family);
  h.get.mockResolvedValue({
    ...reply,
    family,
    state: 'applied',
    hasGrant: true,
    previewToken: null,
    form: undefined,
    reason: 'No supported settings in this directory.',
  });
  render(<RepositoryToolingConsent repositoryId="repo" />);
  expect(await screen.findByRole('button', { name: 'Revoke root approval' })).toBeTruthy();
  await openReview();
  const dialog = within(screen.getByRole('dialog'));
  expect(await dialog.findByRole('button', { name: 'Revoke' })).toBeTruthy();
  expect(dialog.queryByRole('button', { name: 'Approve' })).toBeNull();
});
