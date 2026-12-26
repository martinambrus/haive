import { describe, expect, it } from 'vitest';
import { ZaiAdapter } from '../src/cli-adapters/zai.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const provider = (envVars: Record<string, string>): CliProviderRecord =>
  ({
    wrapperPath: null,
    executablePath: null,
    cliArgs: [],
    envVars,
    effortLevel: null,
    model: null,
    disableThinking: false,
  }) as unknown as CliProviderRecord;

const baseUrlFor = (envVars: Record<string, string>) =>
  new ZaiAdapter().buildCliInvocation(provider(envVars), 'do x', {}).env?.ANTHROPIC_BASE_URL;

// An empty ANTHROPIC_BASE_URL reads as unset to the claude binary, which would then send the
// z.ai key to its own default host.
describe('zai endpoint', () => {
  it('reads a blank Z_AI_API_URL as absent, never as an empty base URL', () => {
    expect(
      baseUrlFor({ Z_AI_API_URL: '', ANTHROPIC_BASE_URL: 'https://proxy.test/anthropic' }),
    ).toBe('https://proxy.test/anthropic');
    expect(baseUrlFor({ Z_AI_API_URL: '  ' })).toBe('https://api.z.ai/api/anthropic');
  });

  it("falls back to z.ai's own endpoint when every endpoint variable is blank", () => {
    expect(baseUrlFor({ Z_AI_API_URL: '', ANTHROPIC_BASE_URL: '' })).toBe(
      'https://api.z.ai/api/anthropic',
    );
  });

  it('keeps a stated endpoint', () => {
    expect(baseUrlFor({ Z_AI_API_URL: 'https://zai.test/anthropic' })).toBe(
      'https://zai.test/anthropic',
    );
  });

  it('does the same for an interactive terminal', () => {
    const env = new ZaiAdapter().buildShellEnv(
      provider({ Z_AI_API_URL: '', ANTHROPIC_BASE_URL: '' }),
      {},
    );
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
  });
});
