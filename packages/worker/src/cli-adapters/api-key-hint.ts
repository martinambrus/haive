import { usesApiKeyAuth } from '@haive/shared/usage-window';
import type { CliAuthMode, CliProviderRecord } from './types.js';

/** Test and task failures should point at the same provider settings. */
export function apiKeyHint(
  providerName: string | null | undefined,
  authMode?: CliAuthMode,
  envVars?: CliProviderRecord['envVars'],
  cliArgs?: CliProviderRecord['cliArgs'],
): string | null {
  if (!usesApiKeyAuth(providerName, authMode, envVars, cliArgs)) return null;
  if (providerName === 'codex') return 'check the API key and gateway settings for this provider';
  // Grok reports exhausted credits and rejected keys with the same authentication error.
  if (providerName === 'grok') return 'check your API key and remaining xAI credits';
  return "check the API key in this provider's settings";
}
