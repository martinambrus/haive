import { CLI_PROVIDER_CATALOG, type CliProviderName } from '@haive/shared';

// Wrapper precedence lives here so credential isolation follows the names the adapters read.
const KEY_ALIASES: Partial<Record<CliProviderName, readonly string[]>> = {
  zai: ['Z_AI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  ollama: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OLLAMA_API_KEY'],
  openrouter: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  muse: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
};

export function providerKeyEnvNames(name: CliProviderName): readonly string[] {
  const canonical = CLI_PROVIDER_CATALOG[name].apiKeyEnvName;
  return KEY_ALIASES[name] ?? (canonical ? [canonical] : []);
}

export function adapterApiKey(
  name: CliProviderName,
  env: Record<string, string>,
): string | undefined {
  return providerKeyEnvNames(name)
    .map((key) => env[key])
    .find((value) => value !== undefined);
}

export function providerCredentialNames(): ReadonlySet<string> {
  return new Set([
    ...Object.keys(CLI_PROVIDER_CATALOG).flatMap((name) =>
      providerKeyEnvNames(name as CliProviderName),
    ),
    'CLAUDE_CODE_OAUTH_TOKEN',
  ]);
}
