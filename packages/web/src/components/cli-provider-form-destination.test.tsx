// @vitest-environment jsdom
import { randomBytes } from 'node:crypto';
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
  envVars: { ANTHROPIC_BASE_URL: 'https://old.example' },
} as unknown as CliProvider;
const note = /sends the stored key to a new address/;

beforeEach(() => {
  vi.clearAllMocks();
  h.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/secrets')) return { secrets: [{ secretName: 'ANTHROPIC_AUTH_TOKEN' }] };
    throw new Error(`Unexpected GET ${path}`);
  });
  h.patch.mockResolvedValue({ provider });
  h.post.mockResolvedValue({});
  h.delete.mockResolvedValue({});
});
afterEach(cleanup);

async function open() {
  await act(async () => {
    render(<CliProviderForm mode="edit" metadata={metadata} provider={provider} />);
  });
}
const field = (label: string) => screen.getByLabelText(label);
const baseUrl = (url: string) =>
  fireEvent.change(field('Environment variables'), {
    target: { value: `ANTHROPIC_BASE_URL=${url}` },
  });
const secrets = (text: string) => fireEvent.change(field('Secrets'), { target: { value: text } });
const save = () =>
  act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  });

it('asks for the key again once the base URL moves to another origin', async () => {
  await open();
  baseUrl('https://old.example/v2');
  expect(screen.queryByText(note)).toBeNull();
  baseUrl('https://new.example');
  expect(screen.getByText(note).textContent).toContain('enter it again or clear it');
  secrets(`ANTHROPIC_AUTH_TOKEN=${randomBytes(8).toString('hex')}`);
  expect(screen.queryByText(note)).toBeNull();
  secrets('');
  expect(screen.queryByText(note)).toBeNull();
});

it('sends the key typed again with the move, and does not write it twice', async () => {
  const value = randomBytes(8).toString('hex');
  await open();
  baseUrl('https://new.example');
  secrets(`ANTHROPIC_AUTH_TOKEN=${value}`);
  await save();
  expect(h.patch).toHaveBeenCalledWith(
    '/cli-providers/provider',
    expect.objectContaining({ secrets: { ANTHROPIC_AUTH_TOKEN: value } }),
  );
  expect(h.post).not.toHaveBeenCalled();
});

it('clears a removed key in the same save as the move', async () => {
  await open();
  baseUrl('https://new.example');
  secrets('');
  await save();
  expect(h.patch).toHaveBeenCalledWith(
    '/cli-providers/provider',
    expect.objectContaining({ clearSecrets: ['ANTHROPIC_AUTH_TOKEN'] }),
  );
  expect(h.delete).not.toHaveBeenCalled();
});

it('keeps a removed key when the move is refused', async () => {
  h.patch.mockRejectedValue(new Error('refused'));
  await open();
  baseUrl('https://new.example');
  secrets('');
  await save();
  expect(h.patch).toHaveBeenCalled();
  expect(h.delete).not.toHaveBeenCalled();
});

it('says that a Claude login token is shared by the other Claude providers', async () => {
  h.get.mockResolvedValue({ secrets: [{ secretName: 'CLAUDE_CODE_OAUTH_TOKEN' }] });
  await open();
  baseUrl('https://new.example');
  expect(screen.getByText(note).textContent).toContain('shared');
  fireEvent.click(field('Isolate auth from other claude-code providers'));
  expect(screen.getByText(note).textContent).not.toContain('shared');
});

it('saves an edit on the same origin as before', async () => {
  await open();
  baseUrl('https://old.example/v2');
  await save();
  expect(h.patch.mock.calls[0]?.[1]).not.toHaveProperty('secrets');
  expect(h.delete).not.toHaveBeenCalled();
});
