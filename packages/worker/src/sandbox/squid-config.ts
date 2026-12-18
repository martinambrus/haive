import { BlockList, isIPv4, isIPv6 } from 'node:net';

export interface SquidConfigInput {
  domains: string[];
  ips: string[];
  port?: number;
  /** Log every request to stdout. Only for a gateway whose entrypoint does not tail the log files:
   *  the production entrypoint dies with FATAL on this path. */
  accessLog?: boolean;
  /** Prefer A records, for a gateway on a network with no IPv6 route. */
  dnsV4First?: boolean;
}

const DEFAULT_PORT = 3128;

// Loopback, private, link-local, ULA and unspecified ranges, denied before the
// domain allows. An operator IP/CIDR that overlaps one of them is ordered before the deny, so it
// wins; any other operator entry is ordered after it.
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

function parseRange(
  entry: string,
): { type: 'ipv4' | 'ipv6'; address: string; prefix: number | null } | null {
  const [address, prefixText, ...rest] = entry.split('/');
  if (!address || rest.length > 0) return null;
  const type = isIPv4(address) ? 'ipv4' : isIPv6(address) ? 'ipv6' : null;
  if (!type) return null;
  if (prefixText === undefined) return { type, address, prefix: null };
  const prefix = Number(prefixText);
  const max = type === 'ipv4' ? 32 : 128;
  if (!/^\d+$/.test(prefixText) || prefix > max) return null;
  return { type, address, prefix };
}

function toBlockList(ranges: readonly string[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const r = parseRange(range);
    if (!r) continue;
    if (r.prefix === null) list.addAddress(r.address, r.type);
    else list.addSubnet(r.address, r.prefix, r.type);
  }
  return list;
}

const PRIVATE_LIST = toBlockList(PRIVATE_DESTINATIONS);

/** True when an operator IP or CIDR shares an address with a private destination. CIDR blocks
 *  nest or are disjoint, so one contains the other's network address exactly when they overlap.
 *  An entry that does not parse is not an overlap: it is ordered after the deny. */
function overlapsPrivate(entry: string): boolean {
  const r = parseRange(entry);
  if (!r) return false;
  if (PRIVATE_LIST.check(r.address, r.type)) return true;
  if (r.prefix === null) return false;
  const own = toBlockList([entry]);
  return PRIVATE_DESTINATIONS.some((range) => {
    const p = parseRange(range)!;
    return p.type === r.type && own.check(p.address, p.type);
  });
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
  const privateIps = ips.filter(overlapsPrivate);
  const publicIps = ips.filter((ip) => !overlapsPrivate(ip));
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
  if (privateIps.length > 0) {
    lines.push(`acl allowed_ips dst ${privateIps.join(' ')}`);
  }
  if (publicIps.length > 0) {
    lines.push(`acl allowed_public_ips dst ${publicIps.join(' ')}`);
  }
  lines.push(`acl private_dst dst ${PRIVATE_DESTINATIONS.join(' ')}`);
  lines.push('');

  lines.push('http_access deny !Safe_ports');
  lines.push('http_access deny CONNECT !SSL_ports');
  if (privateIps.length > 0) lines.push('http_access allow allowed_ips');
  lines.push('http_access deny private_dst');
  if (publicIps.length > 0) lines.push('http_access allow allowed_public_ips');
  if (dstDomainList.length > 0) lines.push('http_access allow allowed_domains');
  if (dstRegexList.length > 0) lines.push('http_access allow allowed_domain_regex');
  lines.push('http_access deny all');
  lines.push('');

  lines.push('cache deny all');
  lines.push('pid_filename none');
  lines.push('coredump_dir /tmp');
  if (input.dnsV4First) lines.push('dns_v4_first on');
  if (input.accessLog) {
    lines.push('logformat haive_gateway %ts %>a %rm %>rd:%>rP %>Hs %Ss');
    lines.push('access_log stdio:/dev/stdout haive_gateway');
  }
  lines.push('');

  return lines.join('\n');
}
