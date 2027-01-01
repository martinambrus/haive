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
let writtenAt: Record<string, number>;

beforeEach(() => {
  vi.clearAllMocks();
  refused = true;
  serverNames = ['STORED_NAME'];
  writtenAt = {};
  h.get.mockImplementation(async (path: string) => {
    if (!path.endsWith('/secrets')) throw new Error(`Unexpected GET ${path}`);
    if (refused) throw new Error('secrets are down');
    const row = (secretName: string) => ({
      secretName,
      updatedAt: String(writtenAt[secretName] ?? 0),
    });
    return { secrets: serverNames.map(row) };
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
const lines = () => box().value.split('\n');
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

it('keeps typed lines through the reload after a login', async () => {
  const login = await mountRead();
  const value = secretValue();
  type(`STORED_NAME=\nTYPED_NAME=${value}`);
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  await login();

  expect(lines()).toEqual(['STORED_NAME=', `TYPED_NAME=${value}`, 'CLAUDE_CODE_OAUTH_TOKEN=']);
  expect(text()).toContain('2 secrets configured');
  await press('Save');
  expect(h.delete).not.toHaveBeenCalled();
  expect(posted()).toEqual([
    ['/cli-providers/provider/secrets', { secretName: 'TYPED_NAME', value }],
  ]);
});

it('does not bring back a line removed before the reload', async () => {
  serverNames = ['STORED_NAME', 'OLD_NAME'];
  const login = await mountRead();
  type('STORED_NAME=');
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME', 'OLD_NAME'];
  await login();

  expect(lines()).toEqual(['STORED_NAME=', 'CLAUDE_CODE_OAUTH_TOKEN=']);
  await press('Save');
  expect(deleted()).toEqual(['/cli-providers/provider/secrets/OLD_NAME']);
});

it('follows the stored names through a reload when nothing was typed', async () => {
  const login = await mountRead();
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  await login();

  expect(box().value).toBe('CLAUDE_CODE_OAUTH_TOKEN=\nSTORED_NAME=');
});

it('keeps typed lines when the reload fails, and after its retry', async () => {
  const login = await mountRead();
  const typed = `STORED_NAME=\nTYPED_NAME=${secretValue()}`;
  type(typed);
  refused = true;
  await login();

  expect(box().value).toBe(typed);
  expect(box().readOnly).toBe(true);
  refused = false;
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  await press('Retry');
  expect(box().value).toBe(`${typed}\nCLAUDE_CODE_OAUTH_TOKEN=`);
  expect(box().readOnly).toBe(false);
});

it('keeps a line typed while a save is in flight', async () => {
  await mountRead();
  const value = secretValue();
  type(`STORED_NAME=${value}`);
  let answer!: (body: object) => void;
  h.patch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await press('Rebuild image');
  type(`STORED_NAME=${value}\nLATE_NAME=${value}`);
  await act(async () => {
    answer({});
  });

  expect(box().value).toBe(`STORED_NAME=${value}\nLATE_NAME=${value}`);
  expect(posted().map(([path]) => path)).toContain('/cli-providers/provider/sandbox-image/build');
});

it('lists a name again when a login stores it after a save removed it', async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  const login = await mountRead();
  type('STORED_NAME=');
  serverNames = ['STORED_NAME'];
  await press('Rebuild image');
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  await login();

  expect(lines()).toEqual(['CLAUDE_CODE_OAUTH_TOKEN=', 'STORED_NAME=']);
  await press('Save');
  expect(h.delete).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  'lists the token a login stored over a removed line (reload fails first: %s)',
  async (fails) => {
    serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
    const login = await mountRead();
    type('STORED_NAME=');
    writtenAt.CLAUDE_CODE_OAUTH_TOKEN = 1;
    refused = fails;
    await login();
    if (fails) {
      refused = false;
      await press('Retry');
    }

    expect(lines()).toEqual(['STORED_NAME=', 'CLAUDE_CODE_OAUTH_TOKEN=']);
    await press('Save');
    expect(h.delete).not.toHaveBeenCalled();
  },
);

it('keeps the token removed when nothing stored it again', async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  const login = await mountRead();
  type('STORED_NAME=');
  await login();

  expect(lines()).toEqual(['STORED_NAME=']);
  await press('Save');
  expect(deleted()).toEqual(['/cli-providers/provider/secrets/CLAUDE_CODE_OAUTH_TOKEN']);
});

it('says the save was done when a line typed during it outlives a failed read-back', async () => {
  await mountRead();
  const value = secretValue();
  type(`STORED_NAME=${value}`);
  let answer!: (body: object) => void;
  h.patch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await press('Rebuild image');
  type(`STORED_NAME=${value}\nLATE_NAME=${value}`);
  refused = true;
  await act(async () => {
    answer({});
  });

  expect(screen.getByRole('status').textContent).toContain('Saved. Later edits are not saved yet.');
  expect(box().value).toBe(`STORED_NAME=${value}\nLATE_NAME=${value}`);
});

it("takes the token's write time from its own save's read-back", async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  const login = await mountRead();
  type(`CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}\nSTORED_NAME=`);
  writtenAt.CLAUDE_CODE_OAUTH_TOKEN = 1;
  await press('Rebuild image');
  type('STORED_NAME=');
  await login();

  expect(lines()).toEqual(['STORED_NAME=']);
});

it.each([false, true])(
  'shows the stored marker over a token typed before a login (reload fails first: %s)',
  async (fails) => {
    serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
    const login = await mountRead();
    const value = secretValue();
    type(`export CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}\nSTORED_NAME=\nTYPED_NAME=${value}`);
    writtenAt.CLAUDE_CODE_OAUTH_TOKEN = 1;
    refused = fails;
    await login();
    const kept = ['CLAUDE_CODE_OAUTH_TOKEN=', 'STORED_NAME=', `TYPED_NAME=${value}`];
    expect(lines()).toEqual(kept);
    if (fails) {
      refused = false;
      await press('Retry');
      expect(lines()).toEqual(kept);
    }

    await press('Save');
    expect(posted()).toEqual([
      ['/cli-providers/provider/secrets', { secretName: 'TYPED_NAME', value }],
    ]);
    expect(h.delete).not.toHaveBeenCalled();
  },
);

it('keeps a typed token when the login stored nothing new', async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN'];
  const login = await mountRead();
  const typed = `CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}`;
  type(typed);
  await login();

  expect(box().value).toBe(typed);
});

it('keeps a token typed during a save through its retry', async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN'];
  await mountRead();
  type(`CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}`);
  let answer!: (body: object) => void;
  h.patch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await press('Rebuild image');
  const later = `CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}`;
  type(later);
  writtenAt.CLAUDE_CODE_OAUTH_TOKEN = 1;
  refused = true;
  await act(async () => {
    answer({});
  });
  refused = false;
  await press('Retry');

  expect(box().value).toBe(later);
});

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

it('refuses a save while the secrets are being read', async () => {
  const login = await mountRead();
  type(`STORED_NAME=${secretValue()}`);
  let answer!: (body: object) => void;
  h.get.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await login();

  expect(button('Save').disabled).toBe(true);
  expect(button('Rebuild image').disabled).toBe(true);
  await act(async () => {
    fireEvent.submit(document.querySelector('form')!);
  });
  expect(h.patch).not.toHaveBeenCalled();
  await act(async () => {
    answer({ secrets: [{ secretName: 'STORED_NAME' }] });
  });
  await press('Save');
  expect(h.patch).toHaveBeenCalledTimes(1);
});

it('offers no retry while a save is in flight', async () => {
  await mount();
  let answer!: (body: object) => void;
  h.patch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await press('Save');

  expect(button('Retry').disabled).toBe(true);
  await act(async () => {
    answer({});
  });
});

const envBox = () => document.getElementById('envVars') as HTMLTextAreaElement;
const typeEnv = (value: string) => fireEvent.change(envBox(), { target: { value } });

it.each([false, true])(
  'takes a stored secret-like line out of the env box (read-back fails: %s)',
  async (fails) => {
    await mountRead();
    const value = secretValue();
    typeEnv(`# note\nPLAIN=1\nNEW_KEY=${value}\nEMPTY_TOKEN=`);
    serverNames = ['NEW_KEY', 'STORED_NAME'];
    refused = fails;
    await press('Rebuild image');
    expect(posted()[0]).toEqual([
      '/cli-providers/provider/secrets',
      { secretName: 'NEW_KEY', value },
    ]);
    expect(envBox().value).toBe('# note\nPLAIN=1');
    if (fails) {
      refused = false;
      await press('Retry');
    }

    type('STORED_NAME=');
    h.post.mockClear();
    await press('Save');
    expect(deleted()).toEqual(['/cli-providers/provider/secrets/NEW_KEY']);
    expect(h.post).not.toHaveBeenCalled();
  },
);

it('keeps a secret-like env line whose value was not stored', async () => {
  serverNames = ['API_KEY'];
  await mountRead();
  const line = `API_KEY=${secretValue()}`;
  typeEnv(line);
  await press('Rebuild image');

  expect(posted().map(([path]) => path)).toEqual(['/cli-providers/provider/sandbox-image/build']);
  expect(envBox().value).toBe(line);
});

it.each([false, true])(
  'drops a read from before a save that answers after the save read the names again (late failure: %s)',
  async (failsLate) => {
    serverNames = ['STORED_NAME', 'DROPPED_NAME'];
    const login = await mountRead();
    type('STORED_NAME=');
    let patched!: (body: object) => void;
    h.patch.mockReturnValueOnce(new Promise((resolve) => (patched = resolve)));
    await press('Rebuild image');
    // A login completes while the save is still writing, so its read is out before the save's.
    let answerLate!: (body: object) => void;
    let failLate!: (error: Error) => void;
    h.get.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        answerLate = resolve;
        failLate = reject;
      }),
    );
    await login();
    serverNames = ['STORED_NAME'];
    await act(async () => {
      patched({});
    });
    const typed = `STORED_NAME=\nTYPED_NAME=${secretValue()}`;
    type(typed);
    await act(async () => {
      if (failsLate) failLate(new Error('secrets are down'));
      else answerLate({ secrets: [{ secretName: 'STORED_NAME' }, { secretName: 'DROPPED_NAME' }] });
    });

    expect(box().value).toBe(typed);
    expect(text()).toContain('1 secret configured');
    expect(alerts()).toEqual([]);
  },
);

it('keeps the token a login stored when its read fails and a save comes first', async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  const login = await mountRead();
  type('STORED_NAME=');
  refused = true;
  await login();
  await press('Save');

  expect(h.delete).not.toHaveBeenCalled();
  expect(h.post).not.toHaveBeenCalled();
});

it('does not post an env-box token over a login that was not read', async () => {
  const login = await mountRead();
  const line = `CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}`;
  typeEnv(line);
  refused = true;
  await login();
  await press('Rebuild image');

  expect(posted().map(([path]) => path)).toEqual(['/cli-providers/provider/sandbox-image/build']);
  expect(envBox().value).toBe(line);
});

it('reads again after a save that a login completed during', async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  const login = await mountRead();
  const value = secretValue();
  type(`CLAUDE_CODE_OAUTH_TOKEN=\nSTORED_NAME=\nNEW_NAME=${value}`);
  let patched!: (body: object) => void;
  h.patch.mockReturnValueOnce(new Promise((resolve) => (patched = resolve)));
  await press('Rebuild image');
  type(`CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}\nSTORED_NAME=\nNEW_NAME=${value}`);
  writtenAt.CLAUDE_CODE_OAUTH_TOKEN = 1;
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME', 'NEW_NAME'];
  const serve = h.get.getMockImplementation()!;
  let answerAgain!: (body: unknown) => void;
  h.get
    .mockReturnValueOnce(new Promise(() => {})) // the login's read, never answered
    .mockImplementationOnce(serve) // the save's own read
    .mockReturnValueOnce(new Promise((resolve) => (answerAgain = resolve)));
  await login();
  await act(async () => {
    patched({});
  });

  expect(button('Save').disabled).toBe(true);
  await act(async () => {
    answerAgain(await serve('/cli-providers/provider/secrets'));
  });
  expect(lines()).toEqual(['CLAUDE_CODE_OAUTH_TOKEN=', 'STORED_NAME=', `NEW_NAME=${value}`]);
});

it('reads again when a login read answers before the read of the save', async () => {
  const login = await mountRead();
  type(`STORED_NAME=\nNEW_NAME=${secretValue()}`);
  let answerSave!: (body: object) => void;
  h.get.mockReturnValueOnce(new Promise((resolve) => (answerSave = resolve)));
  await press('Rebuild image');
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME', 'NEW_NAME'];
  await login();
  await act(async () => {
    answerSave({ secrets: [{ secretName: 'STORED_NAME' }, { secretName: 'NEW_NAME' }] });
  });

  expect(text()).toContain('3 secrets configured');
});

it.each(['typed', 'removed'])(
  'leaves a token alone that was stored and read while the settings write was pending (%s line)',
  async (line) => {
    serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
    const login = await mountRead();
    const older = `CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}\n`;
    type(`${line === 'typed' ? older : ''}STORED_NAME=`);
    let patched!: (body: object) => void;
    h.patch.mockReturnValueOnce(new Promise((resolve) => (patched = resolve)));
    await press('Save');
    writtenAt.CLAUDE_CODE_OAUTH_TOKEN = 1;
    await login();
    await act(async () => {
      patched({});
    });

    expect(h.delete).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  },
);

it('leaves the token alone when a login lands between two secret writes', async () => {
  serverNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'STORED_NAME'];
  const login = await mountRead();
  type(`CLAUDE_CODE_OAUTH_TOKEN=${secretValue()}`);
  let removed!: (body: object) => void;
  h.delete.mockReturnValueOnce(new Promise((resolve) => (removed = resolve)));
  await press('Save');
  writtenAt.CLAUDE_CODE_OAUTH_TOKEN = 1;
  await login();
  await act(async () => {
    removed({});
  });

  expect(h.post).not.toHaveBeenCalled();
});

it('posts a token typed after a login was read', async () => {
  const login = await mountRead();
  await login();
  const value = secretValue();
  type(`CLAUDE_CODE_OAUTH_TOKEN=${value}\nSTORED_NAME=`);
  await press('Save');

  expect(posted()).toEqual([
    ['/cli-providers/provider/secrets', { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', value }],
  ]);
});

it.each(['Save', 'Rebuild image'])(
  'refuses quoted whitespace before any %s request',
  async (action) => {
    await mountRead();
    type('FOO="  "');
    h.get.mockClear();
    await press(action);
    expect(h.get).not.toHaveBeenCalled();
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.delete).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    expect(text()).toContain('Secret needs a non-blank value');
  },
);

it('sends an ordinary save with a generated secret', async () => {
  await mountRead();
  const value = secretValue();
  type(`STORED_NAME=\nFOO=${value}`);
  await press('Save');
  expect(h.patch).toHaveBeenCalledTimes(1);
  expect(h.post).toHaveBeenCalledWith('/cli-providers/provider/secrets', {
    secretName: 'FOO',
    value,
  });
});

it('refuses an endpoint name typed as a secret before deleting a removed one', async () => {
  await mountRead();
  type(`ANTHROPIC_BASE_URL=${secretValue()}`);
  await press('Save');
  expect(h.patch).not.toHaveBeenCalled();
  expect(h.post).not.toHaveBeenCalled();
  expect(h.delete).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('ANTHROPIC_BASE_URL chooses where the CLI connects');
});

it.each(['HTTPS_PROXY', 'https_proxy', 'DOCKER_HOST', 'GODEBUG'])(
  'refuses docker client secret name %s before any save request',
  async (name) => {
    await mountRead();
    type(`STORED_NAME=\n${name}=${secretValue()}`);
    await press('Save');
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    expect(h.delete).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(name);
  },
);
