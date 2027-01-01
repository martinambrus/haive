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
const baseUrl = (url: string, name = 'ANTHROPIC_BASE_URL') =>
  fireEvent.change(field('Environment variables'), {
    target: { value: `${name}=${url}` },
  });
const secrets = (text: string) => fireEvent.change(field('Secrets'), { target: { value: text } });
const env = (text: string) =>
  fireEvent.change(field('Environment variables'), { target: { value: text } });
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

it('deletes an endpoint stored as a secret after the keys, which the api requires', async () => {
  h.get.mockResolvedValue({
    secrets: [{ secretName: 'ANTHROPIC_BASE_URL' }, { secretName: 'ANTHROPIC_AUTH_TOKEN' }],
  });
  await open();
  secrets('');
  await save();
  expect(h.delete.mock.calls.map(([path]) => path)).toEqual([
    '/cli-providers/provider/secrets/ANTHROPIC_AUTH_TOKEN',
    '/cli-providers/provider/secrets/ANTHROPIC_BASE_URL',
  ]);
});

it.each(['codex', 'gemini'] as const)(
  'shows address binding only when it applies to %s',
  async (name) => {
    await act(async () => {
      render(
        <CliProviderForm
          mode="edit"
          metadata={{ ...metadata, name }}
          provider={{ ...provider, name, authMode: 'subscription', envVars: {} }}
        />,
      );
    });
    const help = screen.getByText(/providers share a login by default/);
    expect(help.textContent?.includes('only at an address it covers')).toBe(name === 'codex');
  },
);

it('says a stored file login must be made again once the address moves elsewhere', async () => {
  const relogin = /stored login is not sent to a new address/;
  await act(async () => {
    render(
      <CliProviderForm
        mode="edit"
        metadata={{ ...metadata, name: 'codex' } as CliProviderCatalogEntry}
        provider={{ ...provider, name: 'codex', authMode: 'subscription', envVars: {} }}
      />,
    );
  });
  expect(screen.queryByText(relogin)).toBeNull();
  baseUrl('https://gateway.test', 'OPENAI_BASE_URL');
  expect(screen.getByText(relogin)).toBeTruthy();
  baseUrl('https://api.openai.com/v1', 'OPENAI_BASE_URL');
  expect(screen.queryByText(relogin)).toBeNull();
});

it('says an amp login made through AMP_URL must be made again for ampcode.com', async () => {
  await act(async () => {
    render(
      <CliProviderForm
        mode="edit"
        metadata={{ ...metadata, name: 'amp' } as CliProviderCatalogEntry}
        provider={{
          ...provider,
          name: 'amp',
          authMode: 'subscription',
          envVars: { AMP_URL: 'https://gateway.test' },
        }}
      />,
    );
  });
  baseUrl('https://ampcode.com', 'AMP_URL');
  expect(screen.getByText(/stored login is not sent to a new address/)).toBeTruthy();
});

it('explains a missing shared token on opening and drops the note after login', async () => {
  const missing = /shared login token does not cover this address/i;
  h.get.mockResolvedValue({ secrets: [], loginTokenExcluded: true });
  const form = (nonce: number) => (
    <CliProviderForm
      mode="edit"
      metadata={metadata}
      provider={provider}
      secretsReloadNonce={nonce}
    />
  );
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(form(0));
  });
  expect(screen.getByText(missing).textContent).toContain('Log in');
  fireEvent.click(field('Isolate auth from other claude-code providers'));
  expect(screen.queryByText(missing)).toBeNull();
  fireEvent.click(field('Isolate auth from other claude-code providers'));
  h.get.mockResolvedValue({ secrets: [{ secretName: 'CLAUDE_CODE_OAUTH_TOKEN' }] });
  await act(async () => view.rerender(form(1)));
  expect(screen.queryByText(missing)).toBeNull();
});

it('does not imply a shared token exists just because a row has a custom address', async () => {
  await open();
  expect(screen.queryByText(/shared login token does not cover/i)).toBeNull();
});

it('says that a Claude login token is shared, typed again or removed', async () => {
  const shared = /login token is shared/;
  h.get.mockResolvedValue({ secrets: [{ secretName: 'CLAUDE_CODE_OAUTH_TOKEN' }] });
  await open();
  baseUrl('https://new.example');
  expect(screen.getByText(shared)).toBeTruthy();
  // The token is written only to the providers that connect where this one does.
  expect(screen.getByText(/connects to the same address/)).toBeTruthy();
  secrets(`CLAUDE_CODE_OAUTH_TOKEN=${randomBytes(8).toString('hex')}`);
  expect(screen.getByText(shared)).toBeTruthy();
  secrets('');
  expect(screen.getByText(shared)).toBeTruthy();
  fireEvent.click(field('Isolate auth from other claude-code providers'));
  expect(screen.queryByText(shared)).toBeNull();
});

it('asks for no value of an endpoint an older version stored as a secret', async () => {
  h.get.mockResolvedValue({ secrets: [{ secretName: 'ANTHROPIC_BASE_URL' }] });
  await open();
  baseUrl('https://new.example');
  expect(screen.queryByText(note)).toBeNull();
});

it('sends a key typed in the env field with the move, and takes its line out', async () => {
  const value = randomBytes(8).toString('hex');
  await open();
  env(`ANTHROPIC_BASE_URL=https://new.example\nANTHROPIC_AUTH_TOKEN=${value}`);
  expect(screen.queryByText(note)).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild image' }));
  });
  expect(h.patch).toHaveBeenCalledWith(
    '/cli-providers/provider',
    expect.objectContaining({ secrets: { ANTHROPIC_AUTH_TOKEN: value } }),
  );
  expect(h.post.mock.calls.map(([path]) => path)).toEqual([
    '/cli-providers/provider/sandbox-image/build',
  ]);
  expect((field('Environment variables') as HTMLTextAreaElement).value).toBe(
    'ANTHROPIC_BASE_URL=https://new.example',
  );
});

// A stored login token, and what the parent does when an interactive login completes.
async function openBeforeLogin() {
  let writtenAt = 0;
  h.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/disable-impact')) return { taskCount: 1, stepCount: 1 };
    if (path.endsWith('/secrets'))
      return { secrets: [{ secretName: 'CLAUDE_CODE_OAUTH_TOKEN', updatedAt: `${writtenAt}` }] };
    throw new Error(`Unexpected GET ${path}`);
  });
  const form = (nonce: number) => (
    <CliProviderForm
      mode="edit"
      metadata={metadata}
      provider={provider}
      secretsReloadNonce={nonce}
    />
  );
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(form(0));
  });
  return async () => {
    writtenAt = 1;
    await act(async () => {
      view.rerender(form(1));
    });
  };
}
const typedToken = () => `CLAUDE_CODE_OAUTH_TOKEN=${randomBytes(8).toString('hex')}`;
const patched = () => h.patch.mock.calls.map(([, body]) => body);

it.each(['typed', 'removed', 'typed in the env field'])(
  'leaves a login token stored while a move waited for confirmation (%s)',
  async (line) => {
    const login = await openBeforeLogin();
    if (line === 'typed in the env field') {
      env(`ANTHROPIC_BASE_URL=https://new.example\n${typedToken()}`);
    } else {
      baseUrl('https://new.example');
      secrets(line === 'typed' ? typedToken() : '');
    }
    fireEvent.click(field('Enabled'));
    await save();
    // The login lands while the disable dialog is open.
    await login();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Disable provider' }));
    });
    expect(patched()).toEqual([expect.not.objectContaining({ secrets: expect.anything() })]);
    expect(patched()[0]).not.toHaveProperty('clearSecrets');
    expect(h.delete).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  },
);

it("keeps a login's token over one typed in the env field before it, on a move", async () => {
  const login = await openBeforeLogin();
  env(`ANTHROPIC_BASE_URL=https://new.example\n${typedToken()}`);
  await login();
  await save();
  expect(patched()).toHaveLength(1);
  expect(patched()[0]).not.toHaveProperty('secrets');
  expect(h.delete).not.toHaveBeenCalled();
  expect(h.post).not.toHaveBeenCalled();
});

it.each(['Save', 'Rebuild image'])(
  'refuses a blank env secret hidden by a stored marker on a moving %s',
  async (button) => {
    await open();
    env('ANTHROPIC_BASE_URL=https://new.example\nANTHROPIC_AUTH_TOKEN="  "');
    secrets('ANTHROPIC_AUTH_TOKEN=');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: button })));
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    expect(h.delete).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Secret needs a non-blank value');
  },
);
