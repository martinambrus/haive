import { PRIVATE_DESTINATIONS } from '../sandbox/squid-config.js';

export type ConformanceCode =
  | 'directive_unknown'
  | 'http_port_count'
  | 'http_port_form'
  | 'acl_type_forbidden'
  | 'acl_missing_n'
  | 'acl_unknown_reference'
  | 'rule_shape'
  | 'private_dst_invalid'
  | 'deny_private_late'
  | 'deny_gate_missing'
  | 'port_acl_wide'
  | 'port_acl_type'
  | 'connect_acl_invalid'
  | 'allow_unconditional'
  | 'final_not_deny_all';

export interface ConformanceViolation {
  code: ConformanceCode;
  line: number;
}

const DIRECTIVES = new Set([
  'http_port',
  'acl',
  'http_access',
  'cache',
  'pid_filename',
  'coredump_dir',
  'logformat',
  'access_log',
]);
const ACL_TYPES = new Set(['port', 'method', 'dstdomain', 'dstdom_regex', 'dst']);
const SAFE_PORTS = new Set(['80', '443', '8080', '8443']);

interface Rule {
  verb: string;
  terms: string[];
  line: number;
}

export function checkSquidConformance(
  config: string,
): { ok: true } | { ok: false; violations: ConformanceViolation[] } {
  const violations: ConformanceViolation[] = [];
  const add = (code: ConformanceCode, line: number) => violations.push({ code, line });
  const acls = new Map<string, { type: string; args: string[]; line: number }[]>();
  const rules: Rule[] = [];
  const ports: { arg: string | undefined; line: number }[] = [];

  config.split('\n').forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trim();
    if (!text || text.startsWith('#')) return;
    const [directive = '', ...args] = text.split(/\s+/);
    if (!DIRECTIVES.has(directive)) return add('directive_unknown', line);
    if (directive === 'http_port') {
      ports.push({ arg: args.length === 1 ? args[0] : undefined, line });
    } else if (directive === 'acl') {
      const [name = '', type = '', ...rest] = args;
      if (!ACL_TYPES.has(type)) add('acl_type_forbidden', line);
      else if ((type === 'dstdomain' || type === 'dstdom_regex') && rest[0] !== '-n') {
        add('acl_missing_n', line);
      }
      const list = acls.get(name) ?? [];
      list.push({ type, args: rest, line });
      acls.set(name, list);
    } else if (directive === 'http_access') {
      const [verb = '', ...terms] = args;
      if ((verb !== 'allow' && verb !== 'deny') || terms.length === 0) add('rule_shape', line);
      else rules.push({ verb, terms, line });
    }
  });

  if (ports.length !== 1) add('http_port_count', ports[1]?.line ?? 0);
  for (const port of ports) {
    const n = port.arg !== undefined && /^[0-9]+$/.test(port.arg) ? Number(port.arg) : 0;
    if (n < 1 || n > 65535) add('http_port_form', port.line);
  }

  const name = (term: string) => (term.startsWith('!') ? term.slice(1) : term);
  for (const rule of rules) {
    for (const term of rule.terms) {
      if (name(term) !== 'all' && !acls.has(name(term))) add('acl_unknown_reference', rule.line);
    }
  }

  const priv = acls.get('private_dst');
  const privOk =
    priv !== undefined &&
    priv.length === 1 &&
    priv[0]!.type === 'dst' &&
    priv[0]!.args.join(' ') === PRIVATE_DESTINATIONS.join(' ');
  if (!privOk) add('private_dst_invalid', priv?.[0]?.line ?? 0);

  const firstAllow = rules.find((r) => r.verb === 'allow');
  const late = (rule: Rule | undefined) => !rule || (firstAllow && rule.line > firstAllow.line);
  const findDeny = (terms: string[]) =>
    rules.find((r) => r.verb === 'deny' && r.terms.join(' ') === terms.join(' '));
  const denyPrivate = findDeny(['private_dst']);
  if (late(denyPrivate)) add('deny_private_late', denyPrivate?.line ?? 0);
  for (const gate of [['!Safe_ports'], ['CONNECT', '!SSL_ports']]) {
    const found = findDeny(gate);
    if (late(found)) add('deny_gate_missing', found?.line ?? 0);
  }

  const portArgs = (aclName: string) =>
    (acls.get(aclName) ?? []).filter((a) => a.type === 'port').flatMap((a) => a.args);
  for (const gateAcl of ['Safe_ports', 'SSL_ports']) {
    const defs = acls.get(gateAcl);
    const bad = defs?.find((a) => a.type !== 'port');
    if (bad) add('port_acl_type', bad.line);
  }
  const connect = acls.get('CONNECT');
  if (
    connect &&
    (connect.length !== 1 ||
      connect[0]!.type !== 'method' ||
      connect[0]!.args.join(' ') !== 'CONNECT')
  ) {
    add('connect_acl_invalid', connect[0]!.line);
  }
  const safe = acls.get('Safe_ports');
  if (safe && portArgs('Safe_ports').some((p) => !SAFE_PORTS.has(p))) {
    add('port_acl_wide', safe[0]!.line);
  }
  const ssl = acls.get('SSL_ports');
  if (ssl && portArgs('SSL_ports').join(' ') !== '443') add('port_acl_wide', ssl[0]!.line);

  for (const rule of rules) {
    if (rule.verb !== 'allow') continue;
    const types = (term: string) => (acls.get(name(term)) ?? []).map((a) => a.type);
    const positive = rule.terms.filter((t) => !t.startsWith('!'));
    const hasDomain = positive.some((t) =>
      types(t).some((type) => type === 'dstdomain' || type === 'dstdom_regex'),
    );
    const hasDst = rule.terms.some((t) => name(t) === 'private_dst' || types(t).includes('dst'));
    if (!hasDomain || hasDst) add('allow_unconditional', rule.line);
  }

  const last = rules[rules.length - 1];
  if (!last || last.verb !== 'deny' || last.terms.join(' ') !== 'all') {
    add('final_not_deny_all', last?.line ?? 0);
  }

  if (violations.length === 0) return { ok: true };
  return { ok: false, violations: violations.sort((a, b) => a.line - b.line) };
}
