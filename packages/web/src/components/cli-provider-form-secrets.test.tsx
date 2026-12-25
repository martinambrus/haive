// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CliProviderForm } from './cli-provider-form';
import type { CliProvider, CliProviderCatalogEntry } from '@/lib/api-client';

const h = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<object>()),
  api: h,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));
const metadata = {
  name: 'claude-code',
  displayName: 'Claude Code',
  defaultExecutable: 'claude',
  defaultAuthMode: 'subscription',
  effortScale: null,
  versionPinnable: false,
  versionCache: null,
} as CliProviderCatalogEntry;
const provider = {
  id: 'provider',
  name: 'claude-code',
  label: 'CLI',
  enabled: true,
} as CliProvider;
const stored = { secretName: 'STORED_NAME' };
let refused: boolean;

beforeEach(() => {
  vi.clearAllMocks();
  refused = true;
  h.get.mockImplementation(async (path: string) => {
    if (!path.endsWith('/secrets')) throw new Error(`Unexpected GET ${path}`);
    if (refused) throw new Error('secrets are down');
    return { secrets: [stored] };
  });
  h.patch.mockResolvedValue({});
  h.post.mockResolvedValue({});
});
afterEach(cleanup);

const box = () => document.getElementById('secrets') as HTMLTextAreaElement;
const text = () => document.body.textContent;
async function mount() {
  await act(async () => {
    render(<CliProviderForm mode="edit" metadata={metadata} provider={provider} />);
  });
}
async function press(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

it('says the secrets were not read and keeps the box closed through a save', async () => {
  await mount();
  expect(text()).toContain('The stored secrets could not be read: secrets are down');
  expect(box().readOnly).toBe(true);
  expect(box().getAttribute('aria-busy')).toBe('false');
  await press('Save');
  expect(h.patch).toHaveBeenCalledTimes(1);
  expect(h.delete).not.toHaveBeenCalled();
  expect(h.post).not.toHaveBeenCalled();
  expect(box().readOnly).toBe(true);
});

it('opens the box with the stored names after a successful retry', async () => {
  await mount();
  refused = false;
  await press('Retry');
  expect(box().value).toBe('STORED_NAME=');
  expect(box().readOnly).toBe(false);
  expect(text()).not.toContain('could not be read');
  const value = randomUUID();
  fireEvent.change(box(), { target: { value: `STORED_NAME=${value}` } });
  await press('Save');
  expect(h.post).toHaveBeenCalledWith('/cli-providers/provider/secrets', {
    secretName: 'STORED_NAME',
    value,
  });
  expect(h.delete).not.toHaveBeenCalled();
});

it('opens the box when the read after a save succeeds', async () => {
  await mount();
  refused = false;
  await press('Save');
  expect(box().value).toBe('STORED_NAME=');
  expect(box().readOnly).toBe(false);
  expect(text()).not.toContain('could not be read');
});
