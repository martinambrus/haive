import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { buttons, createRenderer, fire, isDisabled, textOf } from '../../test/render-tree';
import { CliProviderTest } from './cli-provider-test';
import { IMAGE_BUILDING_REASON } from '@/lib/cli-image-build';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../test/render-tree')).reactHooks,
}));
vi.mock('@/lib/use-cli-login', () => ({ useCliLogin: () => ({ requireCliLogin() {} }) }));
const h = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock('@/lib/cli-jobs', async (original) => ({
  ...(await original<typeof import('@/lib/cli-jobs')>()),
  runCliProbe: h.probe,
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const card = (
  loginBlockMessage?: string | null,
  rowAuthMode: 'subscription' | 'api_key' = 'subscription',
  providerName: 'codex' | 'claude-code' = 'codex',
  envVars: Record<string, string> = {},
  cliArgs: string[] = [],
) =>
  createRenderer(() =>
    createElement(CliProviderTest, {
      providerId: 'p',
      providerName,
      providerLabel: 'Codex',
      rowAuthMode,
      envVars,
      cliArgs,
      rowAuthStatus: 'auth_expired',
      loginBlockMessage,
    }),
  );

it('T1 disables Log in with the reason while the image is not usable, and leaves Test alone', () => {
  const view = card(IMAGE_BUILDING_REASON);
  const login = buttons(view.tree(), /^log in$/i)[0]!;
  expect(isDisabled(login)).toBe(true);
  expect(login.props.title).toBe(IMAGE_BUILDING_REASON);
  expect(isDisabled(buttons(view.tree(), /^test connection$/i)[0]!)).toBe(false);
});

it('T1 keeps Log in enabled without a block message', () => {
  const view = card(null);
  const login = buttons(view.tree(), /^log in$/i)[0]!;
  expect(isDisabled(login)).toBe(false);
  expect(login.props.title).toBeUndefined();
});

it('T1 gates the Log in inside a test result as well', async () => {
  h.probe.mockResolvedValue({
    ok: false,
    targetMode: 'cli',
    cli: { ok: false, authStatus: 'auth_expired', error: 'login' },
  });
  const view = card(IMAGE_BUILDING_REASON);
  fire.click(buttons(view.tree(), /^test connection$/i)[0]!);
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  const logins = buttons(view.tree(), /^log in$/i);
  expect(logins).toHaveLength(2);
  expect(logins.every(isDisabled)).toBe(true);
});

const gateway = { OPENAI_BASE_URL: 'https://gateway.test' };

it('offers Log in when the Codex row names its own model provider', () => {
  const view = card(null, 'api_key', 'codex', gateway, ['-c', 'model_provider="openai"']);
  expect(buttons(view.tree(), /^log in$/i)).toHaveLength(1);
});

it('offers both Log in controls for a codex key row without a gateway', async () => {
  h.probe.mockResolvedValue({
    ok: false,
    cli: { ok: false, authStatus: 'auth_expired', error: 'Please sign in' },
  });
  const view = card(null, 'api_key');
  expect(buttons(view.tree(), /^log in$/i)).toHaveLength(1);
  fire.click(buttons(view.tree(), /^test connection$/i)[0]!);
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  expect(buttons(view.tree(), /^log in$/i)).toHaveLength(2);
  expect(textOf(view.tree())).toContain('login expired');
});

it.each(['auth_expired', 'auth_denied', 'timeout', 'unknown', 'rate_limited', 'network_error'])(
  'keeps the API-key failure visible on the card for %s',
  async (authStatus) => {
    h.probe.mockResolvedValue({
      ok: false,
      targetMode: 'cli',
      cli: { ok: false, authStatus, error: 'Probe failed' },
    });
    const view = card(null, 'api_key', 'codex', gateway);
    fire.click(buttons(view.tree(), /^test connection$/i)[0]!);
    await vi.advanceTimersByTimeAsync(0);
    view.draw();
    expect(textOf(view.tree())).not.toContain('Not logged in');
    expect(textOf(view.tree())).not.toMatch(/login (expired|denied)/i);
    expect(buttons(view.tree(), /^log in$/i)).toHaveLength(0);
    expect(textOf(view.tree())).toContain('Probe failed');
  },
);

it.each([
  ['codex', 'api_key'],
  ['codex', 'subscription'],
  ['claude-code', 'api_key'],
] as const)('handles a %s unknown error for %s', async (name, mode) => {
  const error = 'HTTP 502 Bad Gateway';
  h.probe.mockResolvedValue({
    ok: false,
    targetMode: 'cli',
    cli: { ok: false, authStatus: 'unknown_error', authMessage: error, error },
  });
  const view = card(null, mode, name, name === 'codex' ? gateway : {});
  fire.click(buttons(view.tree(), /^test connection$/i)[0]!);
  await vi.advanceTimersByTimeAsync(0);
  view.draw();
  if (mode === 'subscription') {
    expect(textOf(view.tree())).toContain('Not logged in');
    expect(buttons(view.tree(), /^log in$/i)).toHaveLength(2);
    return;
  }
  expect(textOf(view.tree()).match(/HTTP 502 Bad Gateway/g)).toHaveLength(1);
  expect(textOf(view.tree())).not.toContain('Not logged in');
});
