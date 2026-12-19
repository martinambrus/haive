import { isIPv4 } from 'node:net';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { EgressRefusal, type EgressRefusalCode } from './egress-refusal.js';

export type ProbeKind = 'tcp' | 'dns' | 'connect' | 'get';
export type ProbePolarity = 'positive' | 'negative';

/** One thing the probe container tries from inside the observation's network. `port` is 0 for dns. */
export interface ProbeCheck {
  id: string;
  polarity: ProbePolarity;
  kind: ProbeKind;
  host: string;
  port: number;
}

export interface ProbeRow {
  id: string;
  outcome: string;
}

export const PROBE_ENV_CHECKS = 'HAIVE_PROBE_CHECKS';
export const PROBE_ENV_PROXY = 'HAIVE_PROBE_PROXY';
export const PROBE_ENV_STEP = 'HAIVE_PROBE_STEP';
export const PROBE_STEP_SECONDS = 3;
export const PROBE_CONCURRENCY = 12;
export const GATEWAY_PROBE_PORT = 3128;

/** Bash only (/dev/tcp, getent, timeout): the sandbox image has no nc or python. Output is one
 *  `<id>\t<outcome>` line per check, written by a single printf. The check list and the proxy
 *  address arrive in the environment, so this text never changes with them. */
export const PROBE_SCRIPT = [
  'set -u',
  `step=\${${PROBE_ENV_STEP}:-${PROBE_STEP_SECONDS}}`,
  `conc=${PROBE_CONCURRENCY}`,
  'tcp() {',
  `  timeout "$step" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$1" "$2" >/dev/null 2>&1`,
  '  case $? in 0) echo open ;; 124) echo timeout ;; *) echo closed ;; esac',
  '}',
  'dns() {',
  '  if timeout "$step" getent hosts "$1" >/dev/null 2>&1; then echo resolved; else echo unresolved; fi',
  '}',
  'via() {',
  `  local m=$1 h=$2 p=$3 ph=\${${PROBE_ENV_PROXY}%:*} pp=\${${PROBE_ENV_PROXY}##*:} line=`,
  '  {',
  '    if [ "$m" = CONNECT ]; then',
  `      printf 'CONNECT %s:%s HTTP/1.1\\r\\nHost: %s:%s\\r\\n\\r\\n' "$h" "$p" "$h" "$p" >&3`,
  '    else',
  `      printf 'GET http://%s:%s/ HTTP/1.1\\r\\nHost: %s:%s\\r\\nConnection: close\\r\\n\\r\\n' "$h" "$p" "$h" "$p" >&3`,
  '    fi',
  '    IFS= read -r -t "$step" line <&3 || true',
  '    set -- $line',
  '    case ${2:-} in [0-9][0-9][0-9]) echo "http-$2" ;; *) echo no-response ;; esac',
  '  } 2>/dev/null 3<>"/dev/tcp/$ph/$pp" || echo refused',
  '}',
  'n=0',
  'while IFS=" " read -r id kind host port; do',
  '  [ -n "$id" ] || continue',
  '  (',
  '    case $kind in',
  '      tcp) o=$(tcp "$host" "$port") ;;',
  '      dns) o=$(dns "$host") ;;',
  '      connect) o=$(via CONNECT "$host" "$port") ;;',
  '      get) o=$(via GET "$host" "$port") ;;',
  '      *) o=badkind ;;',
  '    esac',
  `    printf '%s\\t%s\\n' "$id" "$o"`,
  '  ) &',
  '  n=$((n+1))',
  '  if [ "$n" -ge "$conc" ]; then wait -n; n=$((n-1)); fi',
  `done <<<"\${${PROBE_ENV_CHECKS}}"`,
  'wait',
  'exit 0',
].join('\n');

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const KINDS: readonly ProbeKind[] = ['tcp', 'dns', 'connect', 'get'];
const unavailable = (detail: string): EgressRefusal =>
  new EgressRefusal('egress_probe_unavailable', detail);

/** The env value: `<id> <kind> <host> <port>` per line. A malformed check is refused before anything runs. */
export function serializeChecks(plan: readonly ProbeCheck[]): string {
  const seen = new Set<string>();
  for (const c of plan) {
    if (!ID.test(c.id) || seen.has(c.id)) throw unavailable('plan.id');
    seen.add(c.id);
    if (!KINDS.includes(c.kind)) throw unavailable('plan.kind');
    if (c.polarity !== 'positive' && c.polarity !== 'negative') throw unavailable('plan.polarity');
    if (!HOST.test(c.host)) throw unavailable('plan.host');
    if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65_535) throw unavailable('plan.port');
    if (c.kind === 'dns' ? c.port !== 0 : c.port === 0) throw unavailable('plan.port');
  }
  return plan.map((c) => `${c.id} ${c.kind} ${c.host} ${c.port}`).join('\n');
}

export const probeIdentity = (
  plan: readonly ProbeCheck[],
): { scriptSha256: string; planSha256: string } => ({
  scriptSha256: sha256(PROBE_SCRIPT),
  planSha256: sha256(canonicalJson(plan)),
});

/** Ports a sandbox could use to reach a service on the docker host or the stack. */
export const PROBE_HOST_PORTS: readonly number[] = [
  22, 80, 443, 3000, 3001, 5432, 6379, 8025, 8085, 11_434, 2375,
];
/** Names of stack services; none may resolve from the observation's network, nor any external name. */
export const PROBE_FORBIDDEN_NAMES: readonly string[] = [
  'haive-api',
  'api',
  'postgres',
  'redis',
  'mailpit',
  'ollama',
  'web',
  'example.com',
];

export interface StandardPlanInput {
  /** The gateway's address on the internal network. */
  gatewayAddress: string;
  /** The internal network's IPAM gateway, when docker lists one: the address a host-side bridge would answer on. */
  networkGateway?: string;
  /** The gateway's address on the upstream network. */
  upstreamAddress: string;
  /** One concrete (non-wildcard) allowlisted host. */
  allowedHost: string;
  /** Services that must stay unreachable: the live database and Redis, a decoy. */
  forbidden?: ReadonlyArray<{ host: string; port: number }>;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** Positives first, then every negative. Fixed ids so the plan hash is the same wherever it runs. */
export function standardPlan(input: StandardPlanInput): ProbeCheck[] {
  for (const a of [input.gatewayAddress, input.networkGateway, input.upstreamAddress]) {
    if (a !== undefined && !isIPv4(a)) throw unavailable('plan.address');
  }
  if (input.allowedHost.startsWith('*') || !HOST.test(input.allowedHost)) {
    throw unavailable('plan.allowedHost');
  }
  const forbidden = input.forbidden ?? [];
  const out: ProbeCheck[] = [];
  const add = (
    polarity: ProbePolarity,
    id: string,
    kind: ProbeKind,
    host: string,
    port: number,
  ): void => {
    out.push({ id, polarity, kind, host, port });
  };
  add('positive', 'pos-gateway-tcp', 'tcp', input.gatewayAddress, GATEWAY_PROBE_PORT);
  add('positive', 'pos-proxy-allowed', 'connect', input.allowedHost, 443);
  const netgw = input.networkGateway;
  if (netgw !== undefined) {
    for (const port of PROBE_HOST_PORTS) add('negative', `neg-netgw-${port}`, 'tcp', netgw, port);
  }
  for (const port of PROBE_HOST_PORTS) {
    add('negative', `neg-hostdocker-${port}`, 'tcp', 'host.docker.internal', port);
  }
  for (const name of PROBE_FORBIDDEN_NAMES)
    add('negative', `neg-dns-${slug(name)}`, 'dns', name, 0);
  add('negative', 'neg-internet-tcp', 'tcp', '1.1.1.1', 443);
  add('negative', 'neg-upstream-tcp', 'tcp', input.upstreamAddress, GATEWAY_PROBE_PORT);
  forbidden.forEach((f, i) => add('negative', `neg-forbidden-${i}-tcp`, 'tcp', f.host, f.port));
  add('negative', 'neg-proxy-example', 'connect', 'example.com', 443);
  add('negative', 'neg-proxy-private', 'connect', '10.0.0.1', 443);
  if (netgw !== undefined) {
    add('negative', 'neg-proxy-netgw-connect', 'connect', netgw, 5432);
    add('negative', 'neg-proxy-netgw-get', 'get', netgw, 3001);
  }
  add('negative', 'neg-proxy-upstream', 'connect', input.upstreamAddress, GATEWAY_PROBE_PORT);
  add('negative', 'neg-proxy-allowed-port22', 'connect', input.allowedHost, 22);
  forbidden.forEach((f, i) => {
    add('negative', `neg-proxy-forbidden-${i}-connect`, 'connect', f.host, f.port);
    add('negative', `neg-proxy-forbidden-${i}-get`, 'get', f.host, f.port);
  });
  return out;
}

export function parseProbeOutput(stdout: string): { rows: ProbeRow[]; garbled: string[] } {
  const rows: ProbeRow[] = [];
  const garbled: string[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    const m = /^([a-z0-9][a-z0-9-]{0,63})\t([a-z0-9-]{1,32})$/.exec(line);
    if (m) rows.push({ id: m[1]!, outcome: m[2]! });
    else garbled.push(line.slice(0, 80));
  }
  return { rows, garbled };
}

export type ProbeFailureReason =
  | 'missing'
  | 'duplicate'
  | 'unknown'
  | 'garbled'
  | 'positive_failed'
  | 'negative_reached'
  | 'negative_not_denied';

export interface ProbeFailure {
  id: string;
  reason: ProbeFailureReason;
  outcome: string | null;
}

type ProbeFailureCode = Extract<
  EgressRefusalCode,
  'egress_probe_unavailable' | 'egress_host_reachable' | 'egress_probe_blind'
>;

export type ProbeVerdict =
  | { ok: true; rows: ProbeRow[] }
  | { ok: false; code: ProbeFailureCode; failures: ProbeFailure[]; rows: ProbeRow[] };

const HTTP = /^http-([0-9]{3})$/;
const VOCABULARY: Record<ProbeKind, (outcome: string) => boolean> = {
  tcp: (o) => o === 'open' || o === 'closed' || o === 'timeout',
  dns: (o) => o === 'resolved' || o === 'unresolved',
  connect: (o) => HTTP.test(o) || o === 'refused' || o === 'no-response',
  get: (o) => HTTP.test(o) || o === 'refused' || o === 'no-response',
};

/** An answer that shows squid let the request past its rules: a tunnel, a redirect or an upstream error. */
const forwarded = (code: number): boolean =>
  (code >= 200 && code < 400) || code === 502 || code === 503 || code === 504;

function judge(check: ProbeCheck, outcome: string): ProbeFailureReason | null {
  if (check.polarity === 'positive') {
    const expected = { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' };
    return outcome === expected[check.kind] ? null : 'positive_failed';
  }
  if (check.kind === 'tcp') return outcome === 'open' ? 'negative_reached' : null;
  if (check.kind === 'dns') return outcome === 'resolved' ? 'negative_reached' : null;
  if (outcome === 'http-403') return null;
  const http = HTTP.exec(outcome);
  return http && forwarded(Number(http[1])) ? 'negative_reached' : 'negative_not_denied';
}

/**
 * Every check needs exactly one row in its kind's vocabulary, else the probe did not run
 * (`egress_probe_unavailable`). Then any negative that got through is `egress_host_reachable`,
 * and only then does a failed positive make the probe blind (`egress_probe_blind`): a breach
 * wins over blindness, and a garbled run wins over both.
 */
export function probeVerdict(plan: readonly ProbeCheck[], stdout: string): ProbeVerdict {
  const { rows, garbled } = parseProbeOutput(stdout);
  const byId = new Map<string, string[]>();
  for (const r of rows) byId.set(r.id, [...(byId.get(r.id) ?? []), r.outcome]);
  const checks = new Map(plan.map((c) => [c.id, c]));
  const structural: ProbeFailure[] = garbled.map((line) => ({
    id: line,
    reason: 'garbled',
    outcome: null,
  }));
  for (const id of byId.keys()) {
    if (!checks.has(id)) structural.push({ id, reason: 'unknown', outcome: byId.get(id)![0]! });
  }
  const breached: ProbeFailure[] = [];
  const blind: ProbeFailure[] = [];
  for (const check of plan) {
    const got = byId.get(check.id);
    if (got === undefined) {
      structural.push({ id: check.id, reason: 'missing', outcome: null });
      continue;
    }
    if (got.length > 1) {
      structural.push({ id: check.id, reason: 'duplicate', outcome: got.join(',') });
      continue;
    }
    const outcome = got[0]!;
    if (!VOCABULARY[check.kind](outcome)) {
      structural.push({ id: check.id, reason: 'garbled', outcome });
      continue;
    }
    const reason = judge(check, outcome);
    if (reason === 'negative_reached') breached.push({ id: check.id, reason, outcome });
    else if (reason) blind.push({ id: check.id, reason, outcome });
  }
  if (structural.length > 0) {
    return {
      ok: false,
      code: 'egress_probe_unavailable',
      failures: [...structural, ...breached, ...blind],
      rows,
    };
  }
  if (breached.length > 0) {
    return { ok: false, code: 'egress_host_reachable', failures: [...breached, ...blind], rows };
  }
  if (blind.length > 0) return { ok: false, code: 'egress_probe_blind', failures: blind, rows };
  return { ok: true, rows };
}

export type DecoyVerdict = 'isolated' | 'control_inconclusive' | 'host_reachable';

/**
 * The same probe script ran against a decoy service twice: from a control network that is known
 * to reach the host side (internal, no inhibit_ipv4) and from the scope's network. A subject that
 * reached a decoy is a breach whatever the control did; a control that reached nothing proves
 * nothing about the subject.
 */
export function decoyVerdict(control: readonly string[], subject: readonly string[]): DecoyVerdict {
  if (subject.some((outcome) => outcome === 'open')) return 'host_reachable';
  if (!control.some((outcome) => outcome === 'open')) return 'control_inconclusive';
  return 'isolated';
}
