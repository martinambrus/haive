import { describe, expect, it } from 'vitest';
import { hasUsageWindow, usesApiKeyAuth } from '../src/cli-providers/usage-window.js';

describe('Codex key authentication', () => {
  const gateway = { OPENAI_BASE_URL: 'https://gateway.example/v1' };
  it.each([
    { env: gateway, cliArgs: [], key: true },
    { env: gateway, cliArgs: ['-c model_provider="openai"'], key: false },
    { env: gateway, cliArgs: ['--config', 'model_provider="mine"'], key: false },
    { env: gateway, cliArgs: ['-c model_providers.mine.name="Mine"'], key: true },
    { env: null, cliArgs: [], key: false },
  ])('uses key=$key with $env and $cliArgs', ({ env, cliArgs, key }) => {
    expect(usesApiKeyAuth('codex', 'api_key', env, cliArgs)).toBe(key);
    expect(hasUsageWindow('codex', 'api_key', env, cliArgs)).toBe(!key);
  });
});

describe('usage-window eligibility', () => {
  it.each(['api_key', null, undefined])(
    'requires explicit subscription auth for Claude (%s)',
    (mode) => {
      expect(hasUsageWindow('claude-code', mode)).toBe(false);
    },
  );

  it('allows subscription Claude', () => {
    expect(hasUsageWindow('claude-code', 'subscription')).toBe(true);
  });

  it.each(['codex', 'gemini', 'zai'])('preserves both auth modes for %s', (name) => {
    expect(hasUsageWindow(name, 'subscription')).toBe(true);
    expect(hasUsageWindow(name, 'api_key')).toBe(true);
  });

  // Its runs go to the gateway on its key, so a ChatGPT login stored for it says nothing.
  it('has none for a codex key row with a gateway', () => {
    const gateway = { OPENAI_BASE_URL: 'https://gateway.example/v1' };
    expect(hasUsageWindow('codex', 'api_key', gateway)).toBe(false);
    expect(hasUsageWindow('codex', 'subscription', gateway)).toBe(true);
    expect(hasUsageWindow('codex', 'api_key', { OPENAI_BASE_URL: ' ' })).toBe(true);
    expect(hasUsageWindow('zai', 'api_key', gateway)).toBe(true);
  });

  it.each(['ollama', 'grok', 'amp', 'antigravity', 'toString', null, undefined])(
    'has no snapshot expectation for %s',
    (name) => expect(hasUsageWindow(name, 'subscription')).toBe(false),
  );
});
