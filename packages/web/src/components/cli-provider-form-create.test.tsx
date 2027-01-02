// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CliProviderForm } from './cli-provider-form';
import type { CliProviderCatalogEntry } from '@/lib/api-client';

const h = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() }));
const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<object>()),
  api: h,
}));
vi.mock('next/navigation', () => ({ useRouter: () => nav }));
const metadata = {
  name: 'claude-code',
  displayName: 'Claude Code',
  defaultExecutable: 'claude',
  defaultAuthMode: 'subscription',
  effortScale: null,
  versionPinnable: false,
  versionCache: null,
} as CliProviderCatalogEntry;

let rows: Set<string>;
let secretFails: boolean;
let creates: number;
const busy = () =>
  Object.assign(new Error('A sign-in is in progress'), { status: 409, code: 'cli_auth_busy' });

beforeEach(() => {
  vi.clearAllMocks();
  rows = new Set();
  secretFails = true;
  creates = 0;
  h.get.mockResolvedValue({});
  h.post.mockImplementation(async (path: string) => {
    if (path === '/cli-providers') {
      const id = `p${++creates}`;
      rows.add(id);
      return { provider: { id } };
    }
    if (secretFails) throw busy();
    return {};
  });
  h.delete.mockImplementation(async (path: string) => {
    rows.delete(path.split('/').pop()!);
    return {};
  });
});
afterEach(cleanup);

async function mount() {
  await act(async () => {
    render(<CliProviderForm mode="create" metadata={metadata} />);
  });
  fireEvent.change(document.querySelector('#secrets')!, {
    target: { value: 'FIRST_TOKEN=one\nSECOND_TOKEN=two' },
  });
}
const submit = () =>
  act(async () => {
    fireEvent.submit(screen.getByRole('button', { name: 'Create' }).closest('form')!);
  });

it('posts the secrets and leaves for the list when every write succeeds', async () => {
  secretFails = false;
  await mount();
  await submit();
  expect(h.post).toHaveBeenCalledWith('/cli-providers/p1/secrets', {
    secretName: 'FIRST_TOKEN',
    value: 'one',
  });
  expect(h.post).toHaveBeenCalledWith('/cli-providers/p1/secrets', {
    secretName: 'SECOND_TOKEN',
    value: 'two',
  });
  expect(h.delete).not.toHaveBeenCalled();
  expect(nav.push).toHaveBeenCalledWith('/cli-providers');
});

it('removes the created row when a secret is refused, so a second submit leaves one row', async () => {
  await mount();
  await submit();
  expect(h.delete).toHaveBeenCalledWith('/cli-providers/p1');
  expect(document.body.textContent).toContain('A sign-in is in progress');
  expect(nav.push).not.toHaveBeenCalled();
  secretFails = false;
  await submit();
  expect(creates).toBe(2);
  expect([...rows]).toEqual(['p2']);
});

it('refuses a second create when the row without its secrets could not be removed', async () => {
  h.delete.mockRejectedValue(new Error('delete refused'));
  await mount();
  await submit();
  expect(document.body.textContent).toContain(
    'The provider "Claude Code" was created without its secrets and could not be removed',
  );
  expect(screen.getByRole('button', { name: 'Create' })).toHaveProperty('disabled', true);
  secretFails = false;
  await submit();
  expect(creates).toBe(1);
});

it.each([
  [
    'muse-code',
    '1.5.5-R11585.1',
    'Haive installs the fixed build 1.5.5-R11585.1, checked against its recorded checksum. It cannot be pinned to another version.',
  ],
  [
    'antigravity',
    null,
    'This provider uses an installer script and cannot be pinned to a specific version. The sandbox image installs whichever version the installer ships the first time the provider runs.',
  ],
])('describes the nonpinnable install for %s', async (name, artifactVersion, copy) => {
  await act(async () => {
    render(
      <CliProviderForm
        mode="create"
        metadata={
          { ...metadata, name, installSupported: true, artifactVersion } as CliProviderCatalogEntry
        }
      />,
    );
  });
  expect(document.body.textContent?.replace(/\s+/g, ' ')).toContain(copy);
});

it('refuses a quoted blank secret before creating a provider', async () => {
  await mount();
  fireEvent.change(document.querySelector('#secrets')!, { target: { value: 'NAME="  "' } });
  await submit();
  expect(h.post).not.toHaveBeenCalled();
  expect(h.patch).not.toHaveBeenCalled();
  expect(h.delete).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Secret needs a non-blank value');
});
