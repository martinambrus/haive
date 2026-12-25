// @vitest-environment jsdom
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CliProviderForm } from './cli-provider-form';
import type { CliProvider, CliProviderCatalogEntry } from '@/lib/api-client';

const h = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<object>()),
  api: h,
}));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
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
let refused: boolean;
let serverNames: string[];

beforeEach(() => {
  vi.clearAllMocks();
  refused = true;
  serverNames = ['STORED_NAME'];
  h.get.mockImplementation(async (path: string) => {
    if (!path.endsWith('/secrets')) throw new Error(`Unexpected GET ${path}`);
    if (refused) throw new Error('secrets are down');
    return { secrets: serverNames.map((secretName) => ({ secretName })) };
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

const secretValue = () => randomBytes(12).toString('hex');
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const alerts = () => screen.queryAllByRole('alert').map((el) => el.textContent);
const deleted = () => h.delete.mock.calls.map(([path]) => path);
const posted = () => h.post.mock.calls.map(([path, body]) => [path, body]);
const unread = 'The stored secrets could not be read: secrets are down';

async function mountRead(nonce = 0) {
  refused = false;
  const form = (secretsReloadNonce: number) => (
    <CliProviderForm
      mode="edit"
      metadata={metadata}
      provider={provider}
      secretsReloadNonce={secretsReloadNonce}
    />
  );
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(form(nonce));
  });
  // What the parent does when an interactive login completes.
  return async () => {
    await act(async () => {
      view.rerender(form(nonce + 1));
    });
  };
}

it('reports a save as done when only the read-back fails', async () => {
  serverNames = ['STORED_NAME', 'DROPPED_NAME'];
  await mountRead();
  const value = secretValue();
  type(`STORED_NAME=\nNEW_NAME=${value}`);
  refused = true;
  await press('Save');

  expect(deleted()).toEqual(['/cli-providers/provider/secrets/DROPPED_NAME']);
  expect(posted()).toEqual([
    ['/cli-providers/provider/secrets', { secretName: 'NEW_NAME', value }],
  ]);
  expect(alerts()).toEqual([unread]);
  expect(screen.getByRole('status').textContent).toContain('Saved.');
  expect(router.push).not.toHaveBeenCalled();
  expect(box().value).toBe('STORED_NAME=\nNEW_NAME=');
  expect(box().readOnly).toBe(true);
  expect(text()).toContain('2 secrets configured');

  await press('Save');
  expect(h.delete).toHaveBeenCalledTimes(1);
  expect(h.post).toHaveBeenCalledTimes(1);

  refused = false;
  serverNames = ['NEW_NAME', 'STORED_NAME'];
  await press('Retry');
  expect(box().value).toBe('NEW_NAME=\nSTORED_NAME=');
  expect(box().readOnly).toBe(false);
  expect(alerts()).toEqual([]);
});

it('still starts the image build when the read-back fails', async () => {
  await mountRead();
  type(`STORED_NAME=${secretValue()}`);
  refused = true;
  await press('Rebuild image');

  expect(posted().map(([path]) => path)).toContain('/cli-providers/provider/sandbox-image/build');
  expect(alerts()).toEqual([unread]);
  expect(box().readOnly).toBe(true);
});
