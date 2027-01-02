import { normalizeCliArgsArray } from '../utils/shell-tokenize.js';
import { isInStackOllamaBaseUrl } from '../cli-providers/ollama.js';
import { isEndpointEnvName } from '../constants/secret-env.js';
import type { CliProviderName } from '../types/index.js';

/**
 * A stored write-only secret is sent only where it was entered to be sent. An edit that would send it
 * anywhere else needs it entered again, or cleared (T937; a module source token has the same rule).
 */
export function sendsSecretElsewhere(before: readonly string[], after: readonly string[]): boolean {
  return after.some((destination) => !before.includes(destination));
}

/** Where a URL sends: its scheme, host and port. Text that names none (no scheme, `data:`) matches
 *  only itself. */
export function urlDestination(url: string): string {
  const text = url.trim();
  try {
    const { origin } = new URL(text);
    return origin === 'null' ? text : origin;
  } catch {
    return text;
  }
}

/** Where mail settings send the SMTP password. `secure` picks the scheme. */
export function mailDestinations(mail: {
  secure: boolean;
  smtpHost: string;
  smtpPort: number;
}): string[] {
  const host = mail.smtpHost.trim().toLowerCase();
  return host ? [`${mail.secure ? 'smtps' : 'smtp'}://${host}:${mail.smtpPort}`] : [];
}

/** Where the test browser types a repository's app login: its login page. */
export function appLoginDestinations(
  config: { loginUrl?: string | null } | null | undefined,
): string[] {
  const url = config?.loginUrl?.trim();
  return url ? [urlDestination(url)] : [];
}

const ANTHROPIC_API = 'https://api.anthropic.com';

/** Where a provider sends when the variables that pick its endpoint are unset, and what the CLI
 *  falls back to when one of them is blank. `skipBlank`: the adapter reads a blank one as unset. */
const VENDOR_ENDPOINTS: Partial<
  Record<
    CliProviderName,
    { env: readonly string[]; url: string; blank?: string; skipBlank?: boolean }
  >
> = {
  'claude-code': { env: ['ANTHROPIC_BASE_URL'], url: ANTHROPIC_API },
  zai: { env: ['Z_AI_API_URL', 'ANTHROPIC_BASE_URL'], url: 'https://api.z.ai', skipBlank: true },
  // No native endpoint variable/default URL is confirmed; keep its destination symbolic.
  'muse-code': { env: [], url: 'default' },
  muse: { env: ['ANTHROPIC_BASE_URL'], url: 'https://api.meta.ai', blank: ANTHROPIC_API },
  openrouter: { env: ['ANTHROPIC_BASE_URL'], url: 'https://openrouter.ai', blank: ANTHROPIC_API },
  ollama: { env: ['ANTHROPIC_BASE_URL'], url: 'https://ollama.com', blank: ANTHROPIC_API },
  codex: { env: ['OPENAI_BASE_URL'], url: 'https://api.openai.com' },
  gemini: { env: ['GOOGLE_GEMINI_BASE_URL'], url: 'https://generativelanguage.googleapis.com' },
  amp: { env: ['AMP_URL'], url: 'https://ampcode.com' },
};

/** Where a provider row's CLI sends its key: every endpoint variable the row sets, the vendor while
 *  the variables that pick the endpoint are unset, and, compared on its own, the one the CLI reads,
 *  so that a value it ignored until now counts as new. */
export function providerKeyDestinations(
  name: CliProviderName,
  env: Record<string, string> | null | undefined,
): string[] {
  const vendor = VENDOR_ENDPOINTS[name];
  const destinationOf = (value: string): string | undefined => {
    // A blank value leaves the binary to its own default.
    const url = value.trim() ? value : (vendor?.blank ?? vendor?.url);
    if (url === undefined) return undefined;
    // The in-stack daemon and ollama.com are both Ollama's own.
    if (name === 'ollama' && vendor && isInStackOllamaBaseUrl(url)) return vendor.url;
    return urlDestination(url);
  };
  // zai's adapter reads a blank endpoint variable as unset (`zaiBaseUrl`), so it names nothing.
  const unset = (key: string, value: string) =>
    vendor?.skipBlank === true && vendor.env.includes(key) && !value.trim();
  const destinations = Object.entries(env ?? {})
    .filter(([key, value]) => isEndpointEnvName(key) && !unset(key, value))
    .flatMap(([, value]) => destinationOf(value) ?? []);
  // No vendor address is known for this CLI: with no variable naming one, it uses its own default.
  if (!vendor) return destinations.length > 0 ? destinations : ['default'];
  const read = vendor.env
    .map((key) => [key, env?.[key]] as const)
    .find(([key, value]) => value !== undefined && !unset(key, value))?.[1];
  if (read === undefined) destinations.push(vendor.url);
  destinations.push(`read ${read === undefined ? vendor.url : destinationOf(read)}`);
  return destinations;
}

/** Where a login made through a row connecting to `rowDestinations` may go. The CLI's vendor issues
 *  it and may receive it too, except amp's, which signs in at `AMP_URL`. */
export function loginDestinations(
  name: CliProviderName,
  rowDestinations: readonly string[],
): string[] {
  const issuer = name === 'amp' ? [] : providerKeyDestinations(name, {});
  return [...new Set([...rowDestinations, ...issuer])].sort();
}

/** Native endpoint settings/env precedence is unmeasured. Refuse alternate carriers before a key
 *  or file login is acquired rather than letting an argument bypass the row's destination check. */
export function hasMuseCodeDestinationOverride(row: {
  name: CliProviderName;
  envVars?: Record<string, string> | null;
  cliArgs?: readonly string[] | null;
  networkPolicy?: { mode: string; domains: string[]; ips: string[] } | null;
  egressDomains?: readonly string[] | null;
}): boolean {
  if (row.name !== 'muse-code') return false;
  if (row.networkPolicy?.mode === 'full' || row.networkPolicy?.ips.length) return true;
  if (
    [...(row.networkPolicy?.domains ?? []), ...(row.egressDomains ?? [])].some(
      (host) => host !== 'auth.meta.com',
    )
  )
    return true;
  if (Object.keys(row.envVars ?? {}).some(isEndpointEnvName)) return true;
  return normalizeCliArgsArray(row.cliArgs ?? []).some((arg) =>
    /^(?:--base-url|--config|--provider|--preset)(?:=|$)|^-c/.test(arg),
  );
}
