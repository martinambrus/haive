import { describe, expect, it } from 'vitest';
import { renderSquidConfig } from '../src/sandbox/squid-config.js';
import { checkSquidConformance } from '../src/benchmark/egress-conformance.js';

const good = renderSquidConfig({
  domains: ['api.anthropic.com', '*.ollama.com'],
  ips: [],
  accessLog: true,
});

const codesOf = (config: string): string[] => {
  const result = checkSquidConformance(config);
  return result.ok ? [] : result.violations.map((v) => v.code);
};

describe('checkSquidConformance', () => {
  it('passes the rendered gateway config', () => {
    expect(checkSquidConformance(good)).toEqual({ ok: true });
  });

  it('passes a rendered config with no domains', () => {
    expect(checkSquidConformance(renderSquidConfig({ domains: [], ips: [] }))).toEqual({
      ok: true,
    });
  });

  const rows: [string, string, (c: string) => string][] = [
    ['directive_unknown', 'cache_peer', (c) => `${c}cache_peer evil.example parent 3128 0\n`],
    ['directive_unknown', 'dns_v4_first', (c) => `${c}dns_v4_first on\n`],
    ['http_port_count', 'second http_port', (c) => `${c}http_port 3129\n`],
    [
      'http_port_form',
      'http_port with an address',
      (c) => c.replace('http_port 3128', 'http_port 0.0.0.0:3128'),
    ],
    [
      'acl_type_forbidden',
      'src acl',
      (c) => c.replace('\nacl CONNECT', '\nacl x src 1.2.3.4\nacl CONNECT'),
    ],
    ['acl_missing_n', '-n removed', (c) => c.replace('dstdomain -n ', 'dstdomain ')],
    [
      'acl_unknown_reference',
      'unknown acl',
      (c) => c.replace('allow allowed_domains', 'allow nowhere'),
    ],
    [
      'rule_shape',
      'bare http_access',
      (c) => c.replace('http_access deny all', 'http_access deny'),
    ],
    ['private_dst_invalid', 'private_dst narrowed', (c) => c.replace(' 0.0.0.0/8', '')],
    [
      'deny_private_late',
      'deny private_dst after allow',
      (c) =>
        c
          .replace('http_access deny private_dst\n', '')
          .replace('http_access deny all', 'http_access deny private_dst\nhttp_access deny all'),
    ],
    [
      'deny_gate_missing',
      'Safe_ports gate removed',
      (c) => c.replace('http_access deny !Safe_ports\n', ''),
    ],
    [
      'port_acl_wide',
      'Safe_ports gains 22',
      (c) => c.replace('acl Safe_ports port 80', 'acl Safe_ports port 80\nacl Safe_ports port 22'),
    ],
    [
      'connect_acl_invalid',
      'CONNECT defined as method GET',
      (c) => c.replace('acl CONNECT method CONNECT', 'acl CONNECT method GET'),
    ],
    [
      'connect_acl_invalid',
      'second CONNECT definition',
      (c) =>
        c.replace(
          'acl CONNECT method CONNECT',
          'acl CONNECT method CONNECT\nacl CONNECT method GET',
        ),
    ],
    [
      'port_acl_type',
      'Safe_ports as dstdomain',
      (c) =>
        c.replace(
          'acl Safe_ports port 80',
          'acl Safe_ports dstdomain -n x\nacl Safe_ports port 80',
        ),
    ],
    [
      'port_acl_type',
      'SSL_ports as src',
      (c) =>
        c.replace('acl SSL_ports port 443', 'acl SSL_ports src 1.2.3.4\nacl SSL_ports port 443'),
    ],
    [
      'allow_unconditional',
      'allow all',
      (c) => c.replace('http_access deny all', 'http_access allow all\nhttp_access deny all'),
    ],
    [
      'allow_unconditional',
      'allow CONNECT',
      (c) => c.replace('http_access deny all', 'http_access allow CONNECT\nhttp_access deny all'),
    ],
    [
      'allow_unconditional',
      'allow private_dst',
      (c) =>
        c.replace('http_access deny all', 'http_access allow private_dst\nhttp_access deny all'),
    ],
    [
      'final_not_deny_all',
      'final allow all',
      (c) => c.replace('http_access deny all', 'http_access allow all'),
    ],
  ];

  it.each(rows)('flags %s (%s)', (code, _label, mutate) => {
    const mutated = mutate(good);
    expect(mutated).not.toBe(good);
    expect(codesOf(mutated)).toContain(code);
  });

  it('reports violations in line order with 1-based lines', () => {
    const mutated = good.replace('http_port 3128', 'http_port 0.0.0.0:3128') + 'cache_peer x\n';
    const result = checkSquidConformance(mutated);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const lines = result.violations.map((v) => v.line);
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
    expect(result.violations[0]).toEqual({ code: 'http_port_form', line: 1 });
  });
});
