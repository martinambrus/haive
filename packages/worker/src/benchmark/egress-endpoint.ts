import { isIP } from 'node:net';
import { classifyDomain } from '../sandbox/squid-config.js';
import { EgressRefusal } from './egress-refusal.js';

/** The environment variables adapters use to point a CLI at an endpoint. Absent means the CLI default, which the profile domains cover. */
export const ENDPOINT_ENV_NAMES = [
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_BASE_URL',
] as const;

/** The gateway's own matching (squid-config classifyDomain), so this check cannot disagree with it. */
function allowed(host: string, domains: readonly string[]): boolean {
  return domains.some((entry) => {
    const { dstdomain, dstRegex } = classifyDomain(entry.toLowerCase());
    if (dstdomain.some((d) => host === d.slice(1) || host.endsWith(d))) return true;
    return dstRegex !== null && new RegExp(dstRegex).test(host);
  });
}

/** Refuses an endpoint variable whose host the egress allowlist would not let through. The detail is the variable name only: a URL can carry credentials. */
export function assertEndpointAllowlisted(
  env: Readonly<Record<string, string>>,
  domains: readonly string[],
): void {
  for (const name of ENDPOINT_ENV_NAMES) {
    if (!Object.hasOwn(env, name)) continue;
    const refuse = (): never => {
      throw new EgressRefusal('egress_endpoint_not_allowlisted', name);
    };
    let url: URL;
    try {
      url = new URL(env[name]!);
    } catch {
      return refuse();
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') refuse();
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host === '' || isIP(host) !== 0 || host.startsWith('[')) refuse();
    if (!allowed(host, domains)) refuse();
  }
}
