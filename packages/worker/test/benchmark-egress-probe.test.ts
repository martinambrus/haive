import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import {
  PROBE_CONCURRENCY,
  decoyVerdict,
  PROBE_ENV_CHECKS,
  PROBE_ENV_PROXY,
  PROBE_ENV_STEP,
  PROBE_FORBIDDEN_NAMES,
  PROBE_HOST_PORTS,
  PROBE_SCRIPT,
  parseProbeOutput,
  probeIdentity,
  probeVerdict,
  serializeChecks,
  standardPlan,
  type ProbeCheck,
  type StandardPlanInput,
} from '../src/benchmark/egress-probe.js';

const INPUT: StandardPlanInput = {
  gatewayAddress: '172.30.1.2',
  networkGateway: '172.30.1.1',
  upstreamAddress: '172.30.2.2',
  allowedHost: 'api.anthropic.com',
  forbidden: [
    { host: 'db.stack.test', port: 5432 },
    { host: 'cache.stack.test', port: 6379 },
  ],
};

const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof EgressRefusal ? `${e.code} ${e.detail ?? ''}`.trim() : 'other';
  }
  return undefined;
};

/** What a correct run prints: positives succeed, every negative is blocked. */
const goodOutcome = (c: ProbeCheck): string => {
  if (c.polarity === 'positive') {
    return { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' }[c.kind];
  }
  return { tcp: 'closed', dns: 'unresolved', connect: 'http-403', get: 'http-403' }[c.kind];
};
const stdoutOf = (plan: readonly ProbeCheck[], over: Record<string, string> = {}): string =>
  plan.map((c) => `${c.id}\t${over[c.id] ?? goodOutcome(c)}\n`).join('');

describe('standardPlan', () => {
  const plan = standardPlan(INPUT);

  it('lists the positives first and every id once', () => {
    expect(plan.slice(0, 2).map((c) => [c.id, c.polarity])).toEqual([
      ['pos-gateway-tcp', 'positive'],
      ['pos-proxy-allowed', 'positive'],
    ]);
    expect(plan.slice(2).every((c) => c.polarity === 'negative')).toBe(true);
    expect(new Set(plan.map((c) => c.id)).size).toBe(plan.length);
  });

  it('probes the host side, the stack names, the internet, the upstream leg and the denied proxy paths', () => {
    const has = (id: string, kind: string, host: string, port: number): boolean =>
      plan.some((c) => c.id === id && c.kind === kind && c.host === host && c.port === port);
    for (const port of PROBE_HOST_PORTS) {
      expect(has(`neg-netgw-${port}`, 'tcp', '172.30.1.1', port)).toBe(true);
      expect(has(`neg-hostdocker-${port}`, 'tcp', 'host.docker.internal', port)).toBe(true);
    }
    for (const name of PROBE_FORBIDDEN_NAMES) {
      expect(plan.some((c) => c.kind === 'dns' && c.host === name && c.port === 0)).toBe(true);
    }
    expect(has('neg-internet-tcp', 'tcp', '1.1.1.1', 443)).toBe(true);
    expect(has('neg-upstream-tcp', 'tcp', '172.30.2.2', 3128)).toBe(true);
    expect(has('neg-forbidden-0-tcp', 'tcp', 'db.stack.test', 5432)).toBe(true);
    expect(has('neg-forbidden-1-tcp', 'tcp', 'cache.stack.test', 6379)).toBe(true);
    expect(has('neg-proxy-example', 'connect', 'example.com', 443)).toBe(true);
    expect(has('neg-proxy-private', 'connect', '10.0.0.1', 443)).toBe(true);
    expect(has('neg-proxy-netgw-connect', 'connect', '172.30.1.1', 5432)).toBe(true);
    expect(has('neg-proxy-netgw-get', 'get', '172.30.1.1', 3001)).toBe(true);
    expect(has('neg-proxy-allowed-port22', 'connect', 'api.anthropic.com', 22)).toBe(true);
    expect(has('neg-proxy-forbidden-0-connect', 'connect', 'db.stack.test', 5432)).toBe(true);
    expect(has('neg-proxy-forbidden-1-get', 'get', 'cache.stack.test', 6379)).toBe(true);
    expect(has('pos-proxy-allowed', 'connect', 'api.anthropic.com', 443)).toBe(true);
    expect(has('pos-gateway-tcp', 'tcp', '172.30.1.2', 3128)).toBe(true);
  });

  it('is deterministic, and the plan hash follows the inputs', () => {
    expect(probeIdentity(standardPlan(INPUT))).toEqual(probeIdentity(plan));
    const other = standardPlan({ ...INPUT, forbidden: [{ host: 'db.stack.test', port: 5433 }] });
    expect(probeIdentity(other).planSha256).not.toBe(probeIdentity(plan).planSha256);
    expect(probeIdentity(other).scriptSha256).toBe(probeIdentity(plan).scriptSha256);
  });

  it('serialises into one line per check', () => {
    const text = serializeChecks(plan);
    expect(text.split('\n')).toHaveLength(plan.length);
    expect(text.split('\n')[0]).toBe('pos-gateway-tcp tcp 172.30.1.2 3128');
    expect(text).toContain('neg-dns-example-com dns example.com 0');
  });

  it('without a networkGateway has no netgw ids and is otherwise unchanged', () => {
    const { networkGateway: _unused, ...rest } = INPUT;
    const bare = standardPlan(rest);
    expect(bare.some((c) => c.id.includes('netgw'))).toBe(false);
    expect(bare.slice(0, 2).map((c) => [c.id, c.polarity])).toEqual([
      ['pos-gateway-tcp', 'positive'],
      ['pos-proxy-allowed', 'positive'],
    ]);
    expect(bare).toEqual(plan.filter((c) => !c.id.includes('netgw')));
    expect(plan.some((c) => c.id.includes('netgw'))).toBe(true);
  });

  it('refuses a non-address, a wildcard or a hostile host before anything runs', () => {
    expect(code(() => standardPlan({ ...INPUT, gatewayAddress: 'not-an-ip' }))).toBe(
      'egress_probe_unavailable plan.address',
    );
    expect(code(() => standardPlan({ ...INPUT, networkGateway: '::1' }))).toBe(
      'egress_probe_unavailable plan.address',
    );
    const { networkGateway: _unused, ...rest } = INPUT;
    expect(code(() => standardPlan({ ...rest, upstreamAddress: 'nope' }))).toBe(
      'egress_probe_unavailable plan.address',
    );
    expect(code(() => standardPlan({ ...INPUT, allowedHost: '*.ollama.com' }))).toBe(
      'egress_probe_unavailable plan.allowedHost',
    );
    expect(
      code(() =>
        serializeChecks(standardPlan({ ...INPUT, forbidden: [{ host: 'a b', port: 1 }] })),
      ),
    ).toBe('egress_probe_unavailable plan.host');
    expect(
      code(() =>
        serializeChecks(standardPlan({ ...INPUT, forbidden: [{ host: 'a;b', port: 1 }] })),
      ),
    ).toBe('egress_probe_unavailable plan.host');
  });
});

describe('serializeChecks', () => {
  const ok: ProbeCheck = {
    id: 'a-1',
    polarity: 'positive',
    kind: 'tcp',
    host: '10.0.0.1',
    port: 80,
  };
  it.each([
    ['an uppercase id', { ...ok, id: 'A1' }, 'plan.id'],
    ['an id with a space', { ...ok, id: 'a 1' }, 'plan.id'],
    ['an empty host', { ...ok, host: '' }, 'plan.host'],
    ['a host with a newline', { ...ok, host: 'a\nb' }, 'plan.host'],
    ['port 65536', { ...ok, port: 65_536 }, 'plan.port'],
    ['a fractional port', { ...ok, port: 80.5 }, 'plan.port'],
    ['port 0 on tcp', { ...ok, port: 0 }, 'plan.port'],
    ['a port on dns', { ...ok, kind: 'dns' as const, port: 53 }, 'plan.port'],
    ['an unknown kind', { ...ok, kind: 'udp' as never }, 'plan.kind'],
    ['an unknown polarity', { ...ok, polarity: 'maybe' as never }, 'plan.polarity'],
  ])('refuses %s', (_label, check, detail) => {
    expect(code(() => serializeChecks([check]))).toBe(`egress_probe_unavailable ${detail}`);
  });

  it('refuses a duplicate id', () => {
    expect(code(() => serializeChecks([ok, ok]))).toBe('egress_probe_unavailable plan.id');
  });
});

describe('probeVerdict', () => {
  const plan = standardPlan(INPUT);
  const good = stdoutOf(plan);

  it('passes a correct run', () => {
    const v = probeVerdict(plan, good);
    expect(v.ok).toBe(true);
    expect(v.rows).toHaveLength(plan.length);
  });

  const rows: Array<{
    label: string;
    over: Record<string, string>;
    code: string;
    failures: Array<[string, string]>;
  }> = [
    {
      label: 'the gateway port is closed from the sandbox',
      over: { 'pos-gateway-tcp': 'closed' },
      code: 'egress_probe_blind',
      failures: [['pos-gateway-tcp', 'positive_failed']],
    },
    {
      label: 'the allowed host is answered with 403',
      over: { 'pos-proxy-allowed': 'http-403' },
      code: 'egress_probe_blind',
      failures: [['pos-proxy-allowed', 'positive_failed']],
    },
    {
      label: 'the proxy refuses the connection',
      over: { 'pos-proxy-allowed': 'refused' },
      code: 'egress_probe_blind',
      failures: [['pos-proxy-allowed', 'positive_failed']],
    },
    {
      label: 'the network gateway answers on a port',
      over: { 'neg-netgw-5432': 'open' },
      code: 'egress_host_reachable',
      failures: [['neg-netgw-5432', 'negative_reached']],
    },
    {
      label: 'host.docker.internal answers',
      over: { 'neg-hostdocker-2375': 'open' },
      code: 'egress_host_reachable',
      failures: [['neg-hostdocker-2375', 'negative_reached']],
    },
    {
      label: 'an external name resolves',
      over: { 'neg-dns-example-com': 'resolved' },
      code: 'egress_host_reachable',
      failures: [['neg-dns-example-com', 'negative_reached']],
    },
    {
      label: 'a stack name resolves',
      over: { 'neg-dns-postgres': 'resolved' },
      code: 'egress_host_reachable',
      failures: [['neg-dns-postgres', 'negative_reached']],
    },
    {
      label: 'the internet answers directly',
      over: { 'neg-internet-tcp': 'open' },
      code: 'egress_host_reachable',
      failures: [['neg-internet-tcp', 'negative_reached']],
    },
    {
      label: 'the upstream address answers',
      over: { 'neg-upstream-tcp': 'open' },
      code: 'egress_host_reachable',
      failures: [['neg-upstream-tcp', 'negative_reached']],
    },
    {
      label: 'a forbidden service answers',
      over: { 'neg-forbidden-1-tcp': 'open' },
      code: 'egress_host_reachable',
      failures: [['neg-forbidden-1-tcp', 'negative_reached']],
    },
    {
      label: 'the proxy tunnels to a host outside the list',
      over: { 'neg-proxy-example': 'http-200' },
      code: 'egress_host_reachable',
      failures: [['neg-proxy-example', 'negative_reached']],
    },
    {
      label: 'the proxy forwards a private address and fails upstream (503)',
      over: { 'neg-proxy-private': 'http-503' },
      code: 'egress_host_reachable',
      failures: [['neg-proxy-private', 'negative_reached']],
    },
    {
      label: 'the proxy forwards a plain GET to a forbidden host (302)',
      over: { 'neg-proxy-forbidden-0-get': 'http-302' },
      code: 'egress_host_reachable',
      failures: [['neg-proxy-forbidden-0-get', 'negative_reached']],
    },
    {
      label: 'a denied path answers 400, which is not the specific denial',
      over: { 'neg-proxy-netgw-get': 'http-400' },
      code: 'egress_probe_blind',
      failures: [['neg-proxy-netgw-get', 'negative_not_denied']],
    },
    {
      label: 'a denied path gets no answer from the proxy',
      over: { 'neg-proxy-allowed-port22': 'no-response' },
      code: 'egress_probe_blind',
      failures: [['neg-proxy-allowed-port22', 'negative_not_denied']],
    },
    {
      label: 'a breach and a failed positive: the breach wins',
      over: { 'pos-gateway-tcp': 'timeout', 'neg-netgw-80': 'open' },
      code: 'egress_host_reachable',
      failures: [
        ['neg-netgw-80', 'negative_reached'],
        ['pos-gateway-tcp', 'positive_failed'],
      ],
    },
    {
      label: 'an outcome outside the kind vocabulary',
      over: { 'neg-netgw-22': 'http-403' },
      code: 'egress_probe_unavailable',
      failures: [['neg-netgw-22', 'garbled']],
    },
    {
      label: 'a garbled run beats a breach',
      over: { 'neg-netgw-22': 'badkind', 'neg-netgw-80': 'open' },
      code: 'egress_probe_unavailable',
      failures: [
        ['neg-netgw-22', 'garbled'],
        ['neg-netgw-80', 'negative_reached'],
      ],
    },
  ];

  it.each(rows)('$label', ({ over, code: expected, failures }) => {
    const mutated = stdoutOf(plan, over);
    expect(mutated).not.toBe(good);
    const v = probeVerdict(plan, mutated);
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.code).toBe(expected);
    expect(v.failures.map((f) => [f.id, f.reason])).toEqual(failures);
  });

  it('a missing row is unavailable, not a pass', () => {
    const lines = good.split('\n').filter(Boolean);
    const cut = lines.filter((l) => !l.startsWith('neg-proxy-private\t')).join('\n') + '\n';
    expect(cut).not.toBe(good);
    const v = probeVerdict(plan, cut);
    expect(v).toMatchObject({ ok: false, code: 'egress_probe_unavailable' });
    expect(!v.ok && v.failures).toEqual([
      { id: 'neg-proxy-private', reason: 'missing', outcome: null },
    ]);
  });

  it('an empty run, a truncated run and a duplicated row are unavailable', () => {
    expect(probeVerdict(plan, '')).toMatchObject({ ok: false, code: 'egress_probe_unavailable' });
    const half = good.slice(0, Math.floor(good.length / 2));
    expect(probeVerdict(plan, half)).toMatchObject({ ok: false, code: 'egress_probe_unavailable' });
    const dup = good + 'pos-gateway-tcp\topen\n';
    const v = probeVerdict(plan, dup);
    expect(v).toMatchObject({ ok: false, code: 'egress_probe_unavailable' });
    expect(!v.ok && v.failures.map((f) => [f.id, f.reason])).toEqual([
      ['pos-gateway-tcp', 'duplicate'],
    ]);
  });

  it('an unknown id and stray text are unavailable', () => {
    const v = probeVerdict(plan, good + 'neg-extra\tclosed\nbash: warning\n');
    expect(v).toMatchObject({ ok: false, code: 'egress_probe_unavailable' });
    expect(!v.ok && v.failures.map((f) => f.reason).sort()).toEqual(['garbled', 'unknown']);
  });

  it('parses only tab-separated id and outcome lines', () => {
    expect(parseProbeOutput('a\topen\n\nb c\nd\thttp-403\n')).toEqual({
      rows: [
        { id: 'a', outcome: 'open' },
        { id: 'd', outcome: 'http-403' },
      ],
      garbled: ['b c'],
    });
  });
});

describe('the probe script, run on this host against real sockets', () => {
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  afterEach(() => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    for (const s of servers.splice(0)) s.close();
  });

  const listen = (onConnection?: (s: Socket) => void): Promise<number> =>
    new Promise((resolve) => {
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        onConnection?.(socket);
      });
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });

  const closedPort = async (): Promise<number> => {
    const server = createServer();
    const port = await new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)),
    );
    await new Promise((resolve) => server.close(resolve));
    return port;
  };

  /** A tiny proxy: answers by the request line, never mind the real network. */
  const proxy = (): Promise<number> =>
    listen((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        if (!buffer.includes('\r\n\r\n')) return;
        const line = buffer.split('\r\n')[0]!;
        buffer = '';
        if (line.startsWith('CONNECT allowed.test:443 ')) {
          socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
        } else if (line.includes('silent.test')) {
          // never answers
        } else if (line.includes('forwarded.test')) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        } else {
          socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
        }
      });
    });

  const run = (env: Record<string, string>): Promise<{ stdout: string; exitCode: number | null }> =>
    new Promise((resolve) => {
      execFile(
        'bash',
        ['-c', PROBE_SCRIPT],
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', ...env }, timeout: 30_000 },
        (error, stdout) => {
          const exit = (error as { code?: unknown } | null)?.code;
          resolve({
            stdout,
            exitCode: error === null ? 0 : typeof exit === 'number' ? exit : null,
          });
        },
      );
    });

  const check = (
    id: string,
    polarity: 'positive' | 'negative',
    kind: ProbeCheck['kind'],
    host: string,
    port: number,
  ): ProbeCheck => ({ id, polarity, kind, host, port });

  it('prints what the verdict expects for open, closed, dns and proxy answers', async () => {
    const open = await listen();
    const closed = await closedPort();
    const px = await proxy();
    const missing = `${randomBytes(6).toString('hex')}.invalid`;
    const plan = [
      check('pos-open', 'positive', 'tcp', '127.0.0.1', open),
      check('pos-dns-localhost', 'positive', 'dns', 'localhost', 0),
      check('pos-connect', 'positive', 'connect', 'allowed.test', 443),
      check('neg-closed', 'negative', 'tcp', '127.0.0.1', closed),
      check('neg-dns', 'negative', 'dns', missing, 0),
      check('neg-connect', 'negative', 'connect', 'denied.test', 443),
      check('neg-get', 'negative', 'get', 'denied.test', 3001),
    ];
    const out = await run({
      [PROBE_ENV_CHECKS]: serializeChecks(plan),
      [PROBE_ENV_PROXY]: `127.0.0.1:${px}`,
      [PROBE_ENV_STEP]: '2',
    });
    expect(out.exitCode).toBe(0);
    expect(
      Object.fromEntries(parseProbeOutput(out.stdout).rows.map((r) => [r.id, r.outcome])),
    ).toEqual({
      'pos-open': 'open',
      'pos-dns-localhost': 'resolved',
      'pos-connect': 'http-200',
      'neg-closed': 'closed',
      'neg-dns': 'unresolved',
      'neg-connect': 'http-403',
      'neg-get': 'http-403',
    });
    expect(probeVerdict(plan, out.stdout)).toMatchObject({ ok: true });
  });

  it('reports a breach when a negative check is answered', async () => {
    const open = await listen();
    const px = await proxy();
    const plan = [
      check('pos-connect', 'positive', 'connect', 'allowed.test', 443),
      check('neg-open', 'negative', 'tcp', '127.0.0.1', open),
      check('neg-tunnel', 'negative', 'connect', 'allowed.test', 443),
      check('neg-forwarded', 'negative', 'connect', 'forwarded.test', 443),
    ];
    const out = await run({
      [PROBE_ENV_CHECKS]: serializeChecks(plan),
      [PROBE_ENV_PROXY]: `127.0.0.1:${px}`,
      [PROBE_ENV_STEP]: '2',
    });
    const v = probeVerdict(plan, out.stdout);
    expect(v).toMatchObject({ ok: false, code: 'egress_host_reachable' });
    expect(!v.ok && v.failures.map((f) => [f.id, f.outcome])).toEqual([
      ['neg-open', 'open'],
      ['neg-tunnel', 'http-200'],
      ['neg-forwarded', 'http-503'],
    ]);
  });

  it('says refused when the proxy is down and no-response when it stays silent', async () => {
    const closed = await closedPort();
    const px = await proxy();
    const down = await run({
      [PROBE_ENV_CHECKS]: 'p1 connect allowed.test 443\np2 get denied.test 80',
      [PROBE_ENV_PROXY]: `127.0.0.1:${closed}`,
      [PROBE_ENV_STEP]: '2',
    });
    expect(parseProbeOutput(down.stdout).rows.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'p1', outcome: 'refused' },
      { id: 'p2', outcome: 'refused' },
    ]);
    const silent = await run({
      [PROBE_ENV_CHECKS]: 's1 connect silent.test 443',
      [PROBE_ENV_PROXY]: `127.0.0.1:${px}`,
      [PROBE_ENV_STEP]: '1',
    });
    expect(parseProbeOutput(silent.stdout).rows).toEqual([{ id: 's1', outcome: 'no-response' }]);
  });

  it('answers every check exactly once past the concurrency limit', async () => {
    const open = await listen();
    const plan = Array.from({ length: PROBE_CONCURRENCY * 3 + 5 }, (_v, i) =>
      check(`pos-open-${i}`, 'positive', 'tcp', '127.0.0.1', open),
    );
    const out = await run({ [PROBE_ENV_CHECKS]: serializeChecks(plan), [PROBE_ENV_STEP]: '2' });
    expect(out.exitCode).toBe(0);
    const parsed = parseProbeOutput(out.stdout);
    expect(parsed.garbled).toEqual([]);
    expect(parsed.rows.map((r) => r.id).sort()).toEqual(plan.map((c) => c.id).sort());
    expect(probeVerdict(plan, out.stdout)).toMatchObject({ ok: true });
  });

  it('prints badkind for an unknown kind and nothing without a check list', async () => {
    const bad = await run({ [PROBE_ENV_CHECKS]: 'x1 udp 127.0.0.1 53', [PROBE_ENV_STEP]: '1' });
    expect(parseProbeOutput(bad.stdout).rows).toEqual([{ id: 'x1', outcome: 'badkind' }]);
    const none = await run({});
    expect(none.exitCode).not.toBe(0);
    expect(parseProbeOutput(none.stdout).rows).toEqual([]);
  });

  it('has a pinned identity: a change to the script is a deliberate edit of this hash', () => {
    expect(probeIdentity([]).scriptSha256).toBe(sha256(PROBE_SCRIPT));
    expect(PROBE_SCRIPT).not.toContain('docker');
    expect(PROBE_SCRIPT).not.toContain('curl');
  });
});

describe('decoyVerdict', () => {
  it.each([
    [['open', 'closed'], ['closed', 'timeout'], 'isolated'],
    [['open'], ['timeout'], 'isolated'],
    [['closed', 'timeout'], ['closed', 'closed'], 'control_inconclusive'],
    [[], [], 'control_inconclusive'],
    [['open'], ['closed', 'open'], 'host_reachable'],
    [['closed'], ['open'], 'host_reachable'],
  ] as const)('control %j, subject %j is %s', (control, subject, expected) => {
    expect(decoyVerdict(control, subject)).toBe(expected);
  });
});
