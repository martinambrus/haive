import { describe, expect, it } from 'vitest';
import { PRIVATE_DESTINATIONS, renderSquidConfig } from '../src/sandbox/squid-config.js';

describe('renderSquidConfig', () => {
  it('emits default port and deny-all when no allowlist', () => {
    const cfg = renderSquidConfig({ domains: [], ips: [] });
    expect(cfg).toContain('http_port 3128');
    expect(cfg).toContain('http_access deny all');
    expect(cfg).not.toContain('allowed_domains');
    expect(cfg).not.toContain('allowed_ips');
  });

  it('emits a single leading-dot dstdomain form for a bare domain', () => {
    const cfg = renderSquidConfig({ domains: ['api.anthropic.com'], ips: [] });
    // Leading-dot only: squid's `.api.anthropic.com` matches the apex AND every
    // subdomain, and also emitting the bare form is a FATAL overlap squid rejects.
    expect(cfg).toContain('acl allowed_domains dstdomain -n .api.anthropic.com');
    expect(cfg).not.toContain('dstdomain -n .api.anthropic.com api.anthropic.com');
    expect(cfg).toContain('http_access allow allowed_domains');
  });

  it('preserves leading-dot domains as-is without duplication', () => {
    const cfg = renderSquidConfig({ domains: ['.internal.example'], ips: [] });
    expect(cfg).toContain('acl allowed_domains dstdomain -n .internal.example');
    expect(cfg).not.toContain('.internal.example .internal.example');
  });

  it('emits dst ACL for IPs and CIDRs', () => {
    const cfg = renderSquidConfig({
      domains: [],
      ips: ['10.0.0.0/8', '192.168.1.42'],
    });
    expect(cfg).toContain('acl allowed_ips dst 10.0.0.0/8 192.168.1.42');
    expect(cfg).toContain('http_access allow allowed_ips');
  });

  it('rejects junk tokens silently without emitting an ACL', () => {
    const cfg = renderSquidConfig({
      domains: ['not a domain', 'good.example'],
      ips: ['garbage here', '10.0.0.1'],
    });
    expect(cfg).toContain('good.example');
    expect(cfg).toContain('10.0.0.1');
    expect(cfg).not.toContain('not a domain');
    expect(cfg).not.toContain('garbage here');
  });

  it('deduplicates and sorts entries', () => {
    const cfg = renderSquidConfig({
      domains: ['b.com', 'a.com', 'a.com'],
      ips: ['10.0.0.2', '10.0.0.1', '10.0.0.1'],
    });
    const domainLine = cfg.split('\n').find((l) => l.startsWith('acl allowed_domains'));
    expect(domainLine).toBe('acl allowed_domains dstdomain -n .a.com .b.com');
    const ipLine = cfg.split('\n').find((l) => l.startsWith('acl allowed_ips'));
    expect(ipLine).toBe('acl allowed_ips dst 10.0.0.1 10.0.0.2');
  });

  it('disables cache and lets the squid entrypoint own log routing', () => {
    // The image entrypoint tails /var/log/squid/*.log to docker stdout, so the
    // generated config must NOT redirect logs to /dev/stdout itself — that path
    // bypasses the entrypoint perm setup and squid dies with FATAL on boot.
    const cfg = renderSquidConfig({ domains: [], ips: [] });
    expect(cfg).toContain('cache deny all');
    expect(cfg).not.toContain('access_log stdio:');
    expect(cfg).not.toContain('cache_log stdio:');
  });

  it('honors custom port', () => {
    const cfg = renderSquidConfig({ domains: [], ips: [], port: 8888 });
    expect(cfg).toContain('http_port 8888');
  });

  it('translates *.example.com into the leading-dot dstdomain form', () => {
    const cfg = renderSquidConfig({ domains: ['*.example.com'], ips: [] });
    expect(cfg).toContain('acl allowed_domains dstdomain -n .example.com');
    expect(cfg).toContain('http_access allow allowed_domains');
    expect(cfg).not.toContain('dstdom_regex');
  });

  it('translates example.* into a dstdom_regex ACL', () => {
    const cfg = renderSquidConfig({ domains: ['example.*'], ips: [] });
    expect(cfg).toContain('acl allowed_domain_regex dstdom_regex -n ^example\\.[^.]+$');
    expect(cfg).toContain('http_access allow allowed_domain_regex');
    expect(cfg).not.toContain('acl allowed_domains dstdomain');
  });

  it('emits both dstdomain and dstdom_regex ACLs when both kinds are present', () => {
    const cfg = renderSquidConfig({
      domains: ['api.anthropic.com', '*.npmjs.org', 'example.*'],
      ips: [],
    });
    const dstLine = cfg.split('\n').find((l) => l.startsWith('acl allowed_domains'));
    expect(dstLine).toBe('acl allowed_domains dstdomain -n .api.anthropic.com .npmjs.org');
    const regexLine = cfg.split('\n').find((l) => l.startsWith('acl allowed_domain_regex'));
    expect(regexLine).toBe('acl allowed_domain_regex dstdom_regex -n ^example\\.[^.]+$');
    expect(cfg).toContain('http_access allow allowed_domains');
    expect(cfg).toContain('http_access allow allowed_domain_regex');
  });

  it('escapes dots in the prefix of a trailing-wildcard domain', () => {
    const cfg = renderSquidConfig({ domains: ['foo.bar.*'], ips: [] });
    expect(cfg).toContain('^foo\\.bar\\.[^.]+$');
  });

  it('silently drops pathological wildcard patterns', () => {
    const cfg = renderSquidConfig({
      domains: ['*', '*.*', '**.example.com', '*.example.*', '.example.*', '*..com'],
      ips: [],
    });
    expect(cfg).not.toContain('allowed_domains');
    expect(cfg).not.toContain('allowed_domain_regex');
  });

  it('does not duplicate the dstdomain form when *.example.com and example.com are both listed', () => {
    const cfg = renderSquidConfig({ domains: ['example.com', '*.example.com'], ips: [] });
    const dstLine = cfg.split('\n').find((l) => l.startsWith('acl allowed_domains'));
    expect(dstLine).toBe('acl allowed_domains dstdomain -n .example.com');
  });

  it('puts -n before the patterns on every dstdomain and dstdom_regex line', () => {
    const cfg = renderSquidConfig({
      domains: ['api.anthropic.com', '*.npmjs.org', 'example.*'],
      ips: [],
    });
    const lines = cfg.split('\n').filter((l) => /^acl \S+ (dstdomain|dstdom_regex) /.test(l));
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toMatch(/^acl \S+ (dstdomain|dstdom_regex) -n \S/);
  });

  it('orders operator ip allow, private deny, then domain allows', () => {
    const cfg = renderSquidConfig({
      domains: ['api.anthropic.com', 'example.*'],
      ips: ['10.0.0.0/8'],
    });
    const lines = cfg.split('\n');
    const ipAllow = lines.indexOf('http_access allow allowed_ips');
    const deny = lines.indexOf('http_access deny private_dst');
    const domAllow = lines.indexOf('http_access allow allowed_domains');
    const rxAllow = lines.indexOf('http_access allow allowed_domain_regex');
    expect(ipAllow).toBeGreaterThan(-1);
    expect(ipAllow).toBeLessThan(deny);
    expect(deny).toBeLessThan(domAllow);
    expect(deny).toBeLessThan(rxAllow);
    lines.forEach((l, i) => {
      if (l.startsWith('http_access allow') && l !== 'http_access allow allowed_ips') {
        expect(i).toBeGreaterThan(deny);
      }
    });
  });

  it('pins the private destination ranges and denies them even with no allowlist', () => {
    expect(PRIVATE_DESTINATIONS).toEqual([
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
    ]);
    const cfg = renderSquidConfig({ domains: [], ips: [] });
    expect(cfg).toContain(`acl private_dst dst ${PRIVATE_DESTINATIONS.join(' ')}`);
    expect(cfg).toContain('http_access deny private_dst');
  });

  it('renders the golden config', () => {
    const cfg = renderSquidConfig({
      domains: ['api.anthropic.com', '*.npmjs.org', 'example.*'],
      ips: ['10.0.0.0/8', '192.168.1.42'],
    });
    expect(cfg).toBe(
      [
        'http_port 3128',
        '',
        'acl SSL_ports port 443',
        'acl Safe_ports port 80',
        'acl Safe_ports port 443',
        'acl Safe_ports port 8080',
        'acl Safe_ports port 8443',
        'acl CONNECT method CONNECT',
        '',
        'acl allowed_domains dstdomain -n .api.anthropic.com .npmjs.org',
        'acl allowed_domain_regex dstdom_regex -n ^example\\.[^.]+$',
        'acl allowed_ips dst 10.0.0.0/8 192.168.1.42',
        'acl private_dst dst 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 ::/128 ::1/128 fc00::/7 fe80::/10',
        '',
        'http_access deny !Safe_ports',
        'http_access deny CONNECT !SSL_ports',
        'http_access allow allowed_ips',
        'http_access deny private_dst',
        'http_access allow allowed_domains',
        'http_access allow allowed_domain_regex',
        'http_access deny all',
        '',
        'cache deny all',
        'pid_filename none',
        'coredump_dir /tmp',
        '',
      ].join('\n'),
    );
  });

  it('routes an IPv4-literal domain token to the ip ACL, deduped against ips', () => {
    const cfg = renderSquidConfig({
      domains: ['192.168.1.5', 'good.example'],
      ips: ['192.168.1.5', '10.0.0.1'],
    });
    const lines = cfg.split('\n');
    expect(lines).toContain('acl allowed_ips dst 10.0.0.1 192.168.1.5');
    expect(lines).toContain('acl allowed_domains dstdomain -n .good.example');
    expect(cfg).not.toContain('.192.168.1.5');
  });

  it('keeps names that only look numeric as domains', () => {
    const cfg = renderSquidConfig({
      domains: ['1.2.3.4.example.com', '256.1.1.1'],
      ips: [],
    });
    expect(cfg).toContain('acl allowed_domains dstdomain -n .1.2.3.4.example.com .256.1.1.1');
    expect(cfg).not.toContain('allowed_ips');
  });

  it('keeps malformed or non-canonical IPv4-looking tokens as dstdomain entries', () => {
    // A malformed `dst` value is FATAL in squid, so only a canonical IPv4 literal may reach the IP ACL.
    const cfg = renderSquidConfig({
      domains: ['010.0.0.1', '999.1.1.1', '1.2.3', '0x7f.1', '*.10.0.0.1', '.10.0.0.1'],
      ips: [],
    });
    const domainLine = cfg.split('\n').find((l) => l.startsWith('acl allowed_domains'));
    expect(domainLine).toBe(
      'acl allowed_domains dstdomain -n .010.0.0.1 .0x7f.1 .1.2.3 .10.0.0.1 .999.1.1.1',
    );
    expect(cfg).not.toContain('acl allowed_ips');
    expect(cfg).not.toContain('http_access allow allowed_ips');
  });
});

describe('operator ips versus the private deny', () => {
  const rules = (cfg: string) => cfg.split('\n');
  const mixed = () => renderSquidConfig({ domains: [], ips: ['93.184.216.34', '10.1.0.0/16'] });

  it('keeps an entry overlapping a private range before the deny and puts a public one after it', () => {
    const lines = rules(mixed());
    const deny = lines.indexOf('http_access deny private_dst');
    const priv = lines.findIndex((l) => l.startsWith('acl allowed_ips '));
    expect(lines[priv]).toBe('acl allowed_ips dst 10.1.0.0/16');
    expect(lines.indexOf('http_access allow allowed_ips')).toBeLessThan(deny);
    const pub = lines.findIndex((l) => l.startsWith('acl allowed_public_ips '));
    expect(lines[pub]).toBe('acl allowed_public_ips dst 93.184.216.34');
    expect(lines.indexOf('http_access allow allowed_public_ips')).toBeGreaterThan(deny);
  });

  it('negative control: the order assertion fails when a public entry is placed before the deny', () => {
    const lines = rules(renderSquidConfig({ domains: [], ips: ['10.1.0.0/16'] }));
    // a private-overlapping entry is before the deny, so asserting "after" must fail
    expect(lines.indexOf('http_access allow allowed_ips')).toBeLessThan(
      lines.indexOf('http_access deny private_dst'),
    );
    expect(
      lines.indexOf('http_access allow allowed_ips') >
        lines.indexOf('http_access deny private_dst'),
    ).toBe(false);
  });

  it('treats a broader CIDR containing a private range, and an ipv6 ULA, as overlapping', () => {
    const cfg = renderSquidConfig({ domains: [], ips: ['10.0.0.0/7', 'fd00::/8', '2001:db8::1'] });
    expect(cfg).toContain('acl allowed_ips dst 10.0.0.0/7 fd00::/8');
    expect(cfg).toContain('acl allowed_public_ips dst 2001:db8::1');
  });

  it('matches an IPv4-mapped IPv6 entry against the IPv4 ranges', () => {
    const cfg = renderSquidConfig({
      domains: [],
      ips: ['::ffff:10.0.0.1', '::ffff:93.184.216.34'],
    });
    expect(cfg).toContain('acl allowed_ips dst ::ffff:10.0.0.1');
    expect(cfg).toContain('acl allowed_public_ips dst ::ffff:93.184.216.34');
  });

  it('puts a public IPv4 literal domain after the deny', () => {
    const cfg = renderSquidConfig({ domains: ['93.184.216.34'], ips: [] });
    expect(cfg).not.toContain('acl allowed_ips');
    expect(cfg).toContain('acl allowed_public_ips dst 93.184.216.34');
  });

  describe('gateway options', () => {
    const golden = {
      domains: ['api.anthropic.com', '*.npmjs.org', 'example.*'],
      ips: ['10.0.0.0/8', '192.168.1.42'],
    };
    const plain = renderSquidConfig(golden);
    const dns = 'dns_v4_first on';
    const fmt = 'logformat haive_gateway %ts %>a %rm %>rd:%>rP %>Hs %Ss';
    const log = 'access_log stdio:/dev/stdout haive_gateway';

    it('is byte-identical when both options are absent or false', () => {
      expect(renderSquidConfig({ ...golden, accessLog: false, dnsV4First: false })).toBe(plain);
      expect(plain).not.toContain('access_log');
      expect(plain).not.toContain('dns_v4_first');
    });

    it('appends dns_v4_first after coredump_dir', () => {
      expect(renderSquidConfig({ ...golden, dnsV4First: true })).toBe(`${plain}${dns}\n`);
    });

    it('appends the logformat and access_log after coredump_dir', () => {
      const cfg = renderSquidConfig({ ...golden, accessLog: true });
      expect(cfg).toBe(`${plain}${fmt}\n${log}\n`);
      const head = cfg.slice(0, cfg.indexOf('coredump_dir /tmp'));
      expect(head).toBe(plain.slice(0, plain.indexOf('coredump_dir /tmp')));
    });

    it('orders dns_v4_first before the log lines when both are set', () => {
      const cfg = renderSquidConfig({ ...golden, accessLog: true, dnsV4First: true });
      expect(cfg).toBe(`${plain}${dns}\n${fmt}\n${log}\n`);
    });
  });
});
