import { isIPv4 } from 'node:net';

export interface SquidConfigInput {
  domains: string[];
  ips: string[];
  port?: number;
}

const DEFAULT_PORT = 3128;

// Loopback, private, link-local, ULA and unspecified ranges, denied before the
// domain allows. An operator IP/CIDR allow still wins because it is ordered first.
export const PRIVATE_DESTINATIONS: readonly string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::/128',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
];

const DOMAIN_TOKEN = /^[A-Za-z0-9*.-]+$/;
const IP_TOKEN = /^[0-9a-fA-F:./]+$/;

function sanitizeDomains(input: string[]): string[] {
  const seen = new Set<string>();
  for (const raw of input) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;
    if (!DOMAIN_TOKEN.test(trimmed)) continue;
    seen.add(trimmed);
  }
  return Array.from(seen).sort();
}

function sanitizeIps(input: string[]): string[] {
  const seen = new Set<string>();
  for (const raw of input) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!IP_TOKEN.test(trimmed)) continue;
    seen.add(trimmed);
  }
  return Array.from(seen).sort();
}

interface DomainClassification {
  dstdomain: string[];
  dstRegex: string | null;
}

function classifyDomain(domain: string): DomainClassification {
  if (domain.startsWith('*.')) {
    const tail = domain.slice(2);
    if (!tail || tail.includes('*') || tail.startsWith('.')) {
      return { dstdomain: [], dstRegex: null };
    }
    return { dstdomain: [`.${tail}`], dstRegex: null };
  }
  if (domain.endsWith('.*')) {
    const head = domain.slice(0, -2);
    if (!head || head.includes('*') || head.startsWith('.')) {
      return { dstdomain: [], dstRegex: null };
    }
    const escaped = head.replace(/\./g, '\\.');
    return { dstdomain: [], dstRegex: `^${escaped}\\.[^.]+$` };
  }
  if (domain.includes('*')) return { dstdomain: [], dstRegex: null };
  if (domain.startsWith('.')) return { dstdomain: [domain], dstRegex: null };
  // Leading-dot form ONLY: squid's `.example.com` already matches the apex AND
  // all subdomains, so also emitting the bare `example.com` is a redundant
  // overlap squid rejects as FATAL ("'.example.com' is a subdomain of
  // 'example.com'"). This also dedupes cleanly when both `example.com` and
  // `*.example.com` are listed (both -> `.example.com`).
  return { dstdomain: [`.${domain}`], dstRegex: null };
}

export function renderSquidConfig(input: SquidConfigInput): string {
  const port = input.port ?? DEFAULT_PORT;
  const allDomains = sanitizeDomains(input.domains);
  // An IPv4 literal is not a name: route it to the IP ACL so squid never has to
  // reverse-resolve it (and so the private deny cannot silently break it).
  const domains = allDomains.filter((d) => !isIPv4(d));
  const ips = sanitizeIps([...input.ips, ...allDomains.filter((d) => isIPv4(d))]);
  const lines: string[] = [];

  const dstDomainSet = new Set<string>();
  const dstRegexSet = new Set<string>();
  for (const domain of domains) {
    const classification = classifyDomain(domain);
    for (const form of classification.dstdomain) dstDomainSet.add(form);
    if (classification.dstRegex) dstRegexSet.add(classification.dstRegex);
  }
  const dstDomainList = Array.from(dstDomainSet).sort();
  const dstRegexList = Array.from(dstRegexSet).sort();

  lines.push(`http_port ${port}`);
  lines.push('');
  lines.push('acl SSL_ports port 443');
  lines.push('acl Safe_ports port 80');
  lines.push('acl Safe_ports port 443');
  lines.push('acl Safe_ports port 8080');
  lines.push('acl Safe_ports port 8443');
  lines.push('acl CONNECT method CONNECT');
  lines.push('');

  if (dstDomainList.length > 0) {
    lines.push(`acl allowed_domains dstdomain -n ${dstDomainList.join(' ')}`);
  }
  if (dstRegexList.length > 0) {
    lines.push(`acl allowed_domain_regex dstdom_regex -n ${dstRegexList.join(' ')}`);
  }
  if (ips.length > 0) {
    lines.push(`acl allowed_ips dst ${ips.join(' ')}`);
  }
  lines.push(`acl private_dst dst ${PRIVATE_DESTINATIONS.join(' ')}`);
  lines.push('');

  lines.push('http_access deny !Safe_ports');
  lines.push('http_access deny CONNECT !SSL_ports');
  if (ips.length > 0) lines.push('http_access allow allowed_ips');
  lines.push('http_access deny private_dst');
  if (dstDomainList.length > 0) lines.push('http_access allow allowed_domains');
  if (dstRegexList.length > 0) lines.push('http_access allow allowed_domain_regex');
  lines.push('http_access deny all');
  lines.push('');

  lines.push('cache deny all');
  lines.push('pid_filename none');
  lines.push('coredump_dir /tmp');
  lines.push('');

  return lines.join('\n');
}
