// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CliProviderForm } from './cli-provider-form';
import type { CliProvider, CliProviderCatalogEntry } from '@/lib/api-client';
const h = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api-client', async (original) => ({ ...(await original<object>()), api: h }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));
const meta = (
  autoCompactWindow: unknown = { kind: 'env', name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW' },
) =>
  ({
    name: 'claude-code',
    displayName: 'Claude Code',
    defaultExecutable: 'claude',
    defaultAuthMode: 'subscription',
    effortScale: null,
    autoCompactWindow,
    versionPinnable: false,
    versionCache: null,
  }) as CliProviderCatalogEntry;
const provider = {
  id: 'p',
  name: 'claude-code',
  label: 'CLI',
  enabled: true,
  autoCompactWindow: null,
} as CliProvider;
beforeEach(() => {
  vi.clearAllMocks();
  h.get.mockResolvedValue({ secrets: [] });
  h.patch.mockResolvedValue({ provider });
  h.post.mockResolvedValue({ provider });
});
afterEach(cleanup);
it('shows only with an adapter lever', async () => {
  const view = render(<CliProviderForm mode="edit" provider={provider} metadata={meta(null)} />);
  expect(screen.queryByLabelText('Auto-compact window (tokens)')).toBeNull();
  view.rerender(<CliProviderForm mode="edit" provider={provider} metadata={meta()} />);
  expect(screen.getByLabelText('Auto-compact window (tokens)')).toBeTruthy();
});
it('shows default, pricing and terminal precedence help', () => {
  render(<CliProviderForm mode="edit" provider={provider} metadata={meta()} />);
  expect(screen.getByPlaceholderText('CLI default')).toBeTruthy();
  expect(screen.getByText(/400,000/)).toBeTruthy();
  expect(screen.getByText(/subscription limits/)).toBeTruthy();
  expect(screen.getByText(/autocompact/)).toBeTruthy();
});
it.each(['create', 'edit'] as const)('saves integer and clears to null (%s)', async (mode) => {
  await act(async () => {
    render(
      <CliProviderForm
        mode={mode}
        provider={mode === 'edit' ? provider : undefined}
        metadata={meta()}
      />,
    );
  });
  fireEvent.change(screen.getByLabelText('Auto-compact window (tokens)'), {
    target: { value: '600000' },
  });
  await act(async () => {
    fireEvent.submit(screen.getByLabelText('Auto-compact window (tokens)').closest('form')!);
  });
  const save = mode === 'edit' ? h.patch : h.post;
  expect(save).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ autoCompactWindow: 600000 }),
  );
  fireEvent.change(screen.getByLabelText('Auto-compact window (tokens)'), {
    target: { value: '' },
  });
  await act(async () => {
    fireEvent.submit(screen.getByLabelText('Auto-compact window (tokens)').closest('form')!);
  });
  expect(save).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ autoCompactWindow: null }),
  );
});
it('warns above a known window and on a raw env conflict', () => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{
        ...provider,
        autoCompactWindow: 1000000,
        envVars: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' },
      }}
      metadata={meta()}
    />,
  );
  expect(screen.getByText(/above.*known.*window/i)).toBeTruthy();
  expect(screen.getByText(/raw override.*wins/i)).toBeTruthy();
});
it('warns on a raw codex config override', () => {
  render(
    <CliProviderForm
      mode="edit"
      provider={{
        ...provider,
        name: 'codex',
        autoCompactWindow: 800000,
        cliArgs: ['-c model_auto_compact_token_limit=500000'],
      }}
      metadata={{
        ...meta({ kind: 'config-arg', key: 'model_auto_compact_token_limit' }),
        name: 'codex',
      }}
    />,
  );
  expect(screen.getByText(/raw override.*wins/i)).toBeTruthy();
});
