import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EgressRefusal } from '../src/benchmark/egress-refusal.js';
import {
  EgressBuildFailure,
  GATEWAY_ENTRYPOINT,
  GATEWAY_ENV,
  GATEWAY_PORT,
  GATEWAY_SCRIPT,
  GATEWAY_USER,
  buildEgressScope,
  gatewayProxyEnv,
  type EgressScope,
} from '../src/benchmark/egress-scope.js';
import {
  ResourceJournal,
  containerReservations,
  ownershipLabels,
  resolveIdentity,
  type JournalEntry,
} from '../src/benchmark/resource-owner.js';
import { FakeEgressDocker, type FakeHook } from './support/benchmark-egress-fake-docker.js';

const LIVE = 'live_a';
const IMAGE = `sha256:${randomBytes(32).toString('hex')}`;
const CONFIG = 'http_port 3128\nacl allowed dstdomain .example.test\n';
const PROBE = ['bash', '-c', 'exec 3<>/dev/tcp/127.0.0.1/3128'];

afterEach(() => {
  vi.useRealTimers();
});

function world(persist?: (e: readonly JournalEntry[]) => Promise<void>) {
  const identity = resolveIdentity(
    { owner: 't867g-test', experiment: randomUUID(), observation: randomUUID() },
    LIVE,
  );
  const journal = new ResourceJournal(identity, persist);
  const fake = new FakeEgressDocker();
  fake.addImage(IMAGE);
  const containers = containerReservations(journal);
  const input = (extra: Record<string, unknown> = {}) => ({
    docker: fake.port,
    journal,
    containers,
    gatewayImageId: IMAGE,
    config: CONFIG,
    ...extra,
  });
  return { identity, journal, fake, input };
}
type World = ReturnType<typeof world>;

const isCreate = (a: string[]) => a[0] === 'create';
const isNetCreate = (a: string[]) => a[0] === 'network' && a[1] === 'create';
const isStart = (a: string[]) => a[0] === 'start';
const isConnect = (a: string[]) => a[0] === 'network' && a[1] === 'connect';
const isRm = (a: string[]) => a[0] === 'rm' || (a[0] === 'network' && a[1] === 'rm');

async function failure(w: World, extra: Record<string, unknown> = {}): Promise<EgressBuildFailure> {
  const err = await buildEgressScope(w.input(extra)).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(EgressBuildFailure);
  return err as EgressBuildFailure;
}

/** Containers first, then networks, each in creation order: what the teardown must remove, by id. */
const expectedRemovals = (fake: FakeEgressDocker): string[][] => [
  ...fake.created.filter((c) => c.kind === 'container').map((c) => ['rm', '-f', '-v', c.id]),
  ...fake.created.filter((c) => c.kind === 'network').map((c) => ['network', 'rm', c.id]),
];

describe('gatewayProxyEnv', () => {
  const base = 'localhost,127.0.0.1,::1';
  const url = 'http://10.1.2.3:3128';
  it('sets the four proxy variables and exactly the loopback bypass', () => {
    expect(gatewayProxyEnv('10.1.2.3')).toEqual({
      HTTP_PROXY: url,
      HTTPS_PROXY: url,
      http_proxy: url,
      https_proxy: url,
      NO_PROXY: base,
      no_proxy: base,
    });
  });
  it('appends extras in order and keeps none of the production extras', () => {
    const env = gatewayProxyEnv('10.1.2.3', ['broker', 'a.b-c.test']);
    expect(env.NO_PROXY).toBe(`${base},broker,a.b-c.test`);
    expect(env.no_proxy).toBe(env.NO_PROXY);
    expect(gatewayProxyEnv('10.1.2.3').NO_PROXY?.split(',')).toHaveLength(3);
  });
  it.each([
    ['not an address', 'gateway', [], 'address'],
    ['an ipv6 address', '::1', [], 'address'],
    ['an empty address', '', [], 'address'],
    ['a url as address', 'http://10.1.2.3', [], 'address'],
    ['an extra with a comma', '10.1.2.3', ['a,b'], 'noProxy'],
    ['an extra with a space', '10.1.2.3', ['a b'], 'noProxy'],
    ['an empty extra', '10.1.2.3', [''], 'noProxy'],
    ['an extra with a leading dot', '10.1.2.3', ['.a.test'], 'noProxy'],
    ['an extra with a port', '10.1.2.3', ['a.test:80'], 'noProxy'],
  ])('refuses %s', (_label, address, extras, detail) => {
    try {
      gatewayProxyEnv(address, extras);
      throw new Error('expected a refusal');
    } catch (e) {
      expect(e).toBeInstanceOf(EgressRefusal);
      expect((e as EgressRefusal).code).toBe('egress_proxy_env_mismatch');
      expect((e as EgressRefusal).detail).toBe(detail);
    }
  });
});

describe('buildEgressScope happy path', () => {
  it('issues exactly this docker sequence and returns the facts a proof reads', async () => {
    const w = world();
    const scope = await buildEgressScope(w.input());
    const calls = w.fake.calls;
    expect(calls).toHaveLength(11);
    expect(calls[0]).toEqual(['image', 'inspect', IMAGE, '--format', '{{.Id}}']);
    const [up, inner, gw] = w.fake.created;
    expect(w.fake.created.map((c) => c.kind)).toEqual(['network', 'network', 'container']);
    expect(up!.name).toBe(scope.upstream.name);
    expect(inner!.name).toBe(scope.network.name);
    expect(scope.upstream.name).toMatch(
      new RegExp(`^${w.identity.installId}-egress-up-[0-9a-f]{32}$`),
    );
    expect(scope.network.name).toMatch(
      new RegExp(`^${w.identity.installId}-egress-in-[0-9a-f]{32}$`),
    );

    expect(calls[1]!.slice(0, 2)).toEqual(['network', 'create']);
    expect(calls[1]).not.toContain('--internal');
    expect(calls[1]).not.toContain('--opt');
    expect(calls[1]![calls[1]!.length - 1]).toBe(scope.upstream.name);
    expect(calls[2]!.slice(0, 2)).toEqual(['network', 'create']);
    expect(calls[2]).toContain('--internal');
    expect(calls[2]).toContain('com.docker.network.bridge.inhibit_ipv4=true');
    expect(calls[2]![calls[2]!.length - 1]).toBe(scope.network.name);

    const labels = Object.entries(ownershipLabels(w.identity, 'gateway')).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    expect(calls[3]).toEqual([
      'create',
      '--pull',
      'never',
      '--name',
      gw!.name,
      '--network',
      scope.network.name,
      ...labels,
      '--read-only',
      '--user',
      GATEWAY_USER,
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=16m',
      '--tmpfs',
      '/var/log/squid:rw,noexec,nosuid,size=16m,uid=13,gid=13',
      '--tmpfs',
      '/var/spool/squid:rw,noexec,nosuid,size=16m,uid=13,gid=13',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '256m',
      '--pids-limit',
      '128',
      '--ulimit',
      'nofile=4096:4096',
      '--sysctl',
      'net.ipv6.conf.all.disable_ipv6=1',
      '--log-driver',
      'json-file',
      '--log-opt',
      'max-size=1m',
      '--log-opt',
      'max-file=1',
      '--env',
      `HAIVE_SQUID_CONF=${CONFIG}`,
      '--entrypoint',
      '/bin/sh',
      IMAGE,
      '-c',
      GATEWAY_SCRIPT,
    ]);
    expect(calls[4]).toEqual(['network', 'connect', scope.upstream.name, gw!.id]);
    expect(calls[5]).toEqual(['start', gw!.id]);
    expect(calls[6]).toEqual(['inspect', '--format', '{{.State.Running}}', gw!.id]);
    expect(calls[7]).toEqual(['exec', gw!.id, ...PROBE]);
    expect(calls[8]).toEqual(['network', 'inspect', inner!.id]);
    expect(calls[9]).toEqual(['network', 'inspect', up!.id]);
    expect(calls[10]).toEqual(['inspect', '--type', 'container', gw!.id]);

    expect(scope.gateway).toMatchObject({ id: gw!.id, name: gw!.name });
    expect(scope.network.id).toBe(inner!.id);
    expect(scope.upstream.id).toBe(up!.id);
    expect(scope.gateway.address).toMatch(/^172\.30\.\d+\.\d+$/);
    expect(scope.proxyEnv).toEqual(gatewayProxyEnv(scope.gateway.address));
    expect(scope.proxyEnv.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(scope.inspect.network).toMatchObject({ Id: inner!.id, Internal: true });
    expect(scope.inspect.upstream).toMatchObject({ Id: up!.id, Internal: false });
    expect(scope.inspect.gateway).toMatchObject({ Id: gw!.id, State: { Running: true } });
  });

  it('pins the exported gateway constants', () => {
    expect(GATEWAY_PORT).toBe(3128);
    expect(GATEWAY_ENTRYPOINT).toBe('/bin/sh');
    expect(GATEWAY_USER).toBe('13:13');
    expect(GATEWAY_ENV).toBe('HAIVE_SQUID_CONF');
    expect(GATEWAY_SCRIPT).toBe(
      'printf "%s\\n" "$HAIVE_SQUID_CONF" > /tmp/squid.conf && exec squid -N -d 1 -f /tmp/squid.conf',
    );
  });

  it('journals each resource as intended before its create and as created with the id after', async () => {
    const w = world();
    const seen: Array<{ kind: string; entry: JournalEntry | undefined }> = [];
    w.fake.onCall = (args) => {
      if (isNetCreate(args) || isCreate(args)) {
        const name = isCreate(args) ? args[args.indexOf('--name') + 1] : args[args.length - 1];
        seen.push({
          kind: args[0]!,
          entry: w.journal.entries().find((e) => e.name === name),
        });
      }
    };
    const scope = await buildEgressScope(w.input());
    expect(seen).toHaveLength(3);
    for (const s of seen) {
      expect(s.entry?.status).toBe('intended');
      expect(s.entry?.id).toBeUndefined();
    }
    const entries = w.journal.entries();
    expect(entries.map((e) => [e.kind, e.name, e.id, e.status])).toEqual([
      ['network', scope.upstream.name, scope.upstream.id, 'created'],
      ['network', scope.network.name, scope.network.id, 'created'],
      ['container', scope.gateway.name, scope.gateway.id, 'created'],
    ]);
  });

  it('tears down by exact id, container first, then U, then N, once', async () => {
    const w = world();
    const scope = await buildEgressScope(w.input());
    const before = w.fake.calls.length;
    const first = scope.teardown();
    expect(scope.teardown()).toBe(first);
    const result = await first;
    await scope.teardown();
    expect(w.fake.calls.slice(before).filter(isRm)).toEqual([
      ['rm', '-f', '-v', scope.gateway.id],
      ['network', 'rm', scope.upstream.id],
      ['network', 'rm', scope.network.id],
    ]);
    expect(result).toEqual({
      status: 'verified-absent',
      removed: [scope.upstream.name, scope.network.name, scope.gateway.name],
      unverified: [],
    });
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.journal.entries().every((e) => e.status === 'removed')).toBe(true);
  });

  it('owns only the entries its build journalled, not a later network or container in the same journal', async () => {
    const w = world();
    const scope = await buildEgressScope(w.input());
    await w.journal.intend('container', 'later-probe', 'probe');
    await w.journal.intend('network', 'later-net', 'probe');
    const before = w.fake.calls.length;
    const result = await scope.teardown();
    expect(result).toEqual({
      status: 'verified-absent',
      removed: [scope.upstream.name, scope.network.name, scope.gateway.name],
      unverified: [],
    });
    expect(w.fake.calls.slice(before).flat()).not.toContain('later-probe');
    expect(w.fake.calls.slice(before).flat().join(' ')).not.toContain('later-net');
    expect(w.journal.entries().find((e) => e.name === 'later-probe')?.status).toBe('intended');
  });

  it('keeps the production extras out and puts the given extras in NO_PROXY', async () => {
    const w = world();
    const scope = await buildEgressScope(w.input({ extraNoProxy: ['broker'] }));
    expect(scope.proxyEnv.NO_PROXY).toBe('localhost,127.0.0.1,::1,broker');
  });

  it('reads readiness after N polls', async () => {
    const w = world();
    w.fake.readyAfterPolls = 3;
    const sleeps: number[] = [];
    await buildEgressScope(
      w.input({
        limits: {
          pollMs: 7,
          sleep: async (ms: number) => {
            sleeps.push(ms);
          },
        },
      }),
    );
    expect(sleeps).toEqual([7, 7, 7]);
  });
});

describe('buildEgressScope failures', () => {
  const rows: Array<{
    label: string;
    arrange: (w: World) => void;
    code: string;
    detail?: string;
    created: number;
  }> = [
    {
      label: 'upstream create fails',
      arrange: (w) => w.fake.hooks.push({ match: isNetCreate, nth: 1, action: 'fail' }),
      code: 'egress_network_create_failed',
      detail: 'upstream',
      created: 0,
    },
    {
      label: 'network create fails',
      arrange: (w) => w.fake.hooks.push({ match: isNetCreate, nth: 2, action: 'fail' }),
      code: 'egress_network_create_failed',
      detail: 'network',
      created: 1,
    },
    {
      label: 'gateway create fails',
      arrange: (w) => w.fake.hooks.push({ match: isCreate, action: 'fail' }),
      code: 'egress_network_create_failed',
      detail: 'gateway_create',
      created: 2,
    },
    {
      label: 'connect fails',
      arrange: (w) => w.fake.hooks.push({ match: isConnect, action: 'fail' }),
      code: 'egress_network_create_failed',
      detail: 'gateway_connect',
      created: 3,
    },
    {
      label: 'start fails',
      arrange: (w) => w.fake.hooks.push({ match: isStart, action: 'fail' }),
      code: 'egress_network_create_failed',
      detail: 'gateway_start',
      created: 3,
    },
    {
      label: 'the gateway exits at once',
      arrange: (w) => {
        w.fake.exitOnStart = true;
      },
      code: 'egress_gateway_unready',
      created: 3,
    },
    {
      label: 'the network inspect is malformed',
      arrange: (w) => {
        w.fake.rewrite = (args, r) =>
          args[0] === 'network' && args[1] === 'inspect' ? { ...r, stdout: '{}' } : r;
      },
      code: 'egress_construction_invalid',
      detail: 'inspect',
      created: 3,
    },
    {
      label: 'the container inspect holds two objects',
      arrange: (w) => {
        w.fake.rewrite = (args, r) =>
          args[0] === 'inspect' && args[1] === '--type'
            ? {
                ...r,
                stdout: `[${(JSON.parse(r.stdout) as unknown[]).map((o) => JSON.stringify(o)).join(',')},{}]`,
              }
            : r;
      },
      code: 'egress_construction_invalid',
      detail: 'inspect',
      created: 3,
    },
    {
      label: 'the gateway has no address on the network',
      arrange: (w) => {
        w.fake.rewrite = (args, r) => {
          if (args[0] !== 'inspect' || args[1] !== '--type') return r;
          const [c] = JSON.parse(r.stdout) as Array<{
            NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
          }>;
          for (const n of Object.values(c!.NetworkSettings.Networks)) n.IPAddress = '';
          return { ...r, stdout: JSON.stringify([c]) };
        };
      },
      code: 'egress_construction_invalid',
      detail: 'gateway.address',
      created: 3,
    },
  ];

  it.each(rows)('$label', async ({ arrange, code, detail, created }) => {
    const w = world();
    arrange(w);
    const err = await failure(w);
    expect(err.code).toBe(code);
    expect(err.detail).toBe(detail);
    expect(w.fake.created).toHaveLength(created);
    expect(w.fake.calls.filter(isRm)).toEqual(expectedRemovals(w.fake));
    expect(err.cleanup).toEqual({
      status: 'verified-absent',
      removed: w.journal.entries().map((e) => e.name),
      unverified: [],
    });
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.journal.entries().every((e) => e.status === 'removed')).toBe(true);
  });

  it('a missing image is refused before anything is created', async () => {
    const w = world();
    w.fake.images.clear();
    const err = await failure(w);
    expect(err.code).toBe('egress_image_missing');
    expect(w.fake.calls).toHaveLength(1);
    expect(w.fake.created).toEqual([]);
    expect(w.journal.entries()).toEqual([]);
    expect(err.cleanup).toEqual({ status: 'verified-absent', removed: [], unverified: [] });
  });

  it('an image whose id differs is unpinned and nothing is created', async () => {
    const w = world();
    w.fake.addImage(IMAGE, `sha256:${randomBytes(32).toString('hex')}`);
    const err = await failure(w);
    expect(err.code).toBe('egress_image_unpinned');
    expect(w.fake.calls).toHaveLength(1);
    expect(w.fake.created).toEqual([]);
  });

  it('a persist failure while reserving the gateway name is a gateway_reserve failure', async () => {
    const w = world(async (entries) => {
      if (entries.some((e) => e.kind === 'container')) throw new Error('disk full');
    });
    const err = await failure(w);
    expect(err.code).toBe('egress_network_create_failed');
    expect(err.detail).toBe('gateway_reserve');
    expect(w.fake.calls.filter(isCreate)).toEqual([]);
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('readiness that never comes is egress_gateway_unready and everything is removed', async () => {
    vi.useFakeTimers();
    const w = world();
    w.fake.readyAfterPolls = Infinity;
    const err = await failure(w, {
      limits: {
        readyTimeoutMs: 1000,
        pollMs: 250,
        sleep: (ms: number) => vi.advanceTimersByTimeAsync(ms),
      },
    });
    expect(err.code).toBe('egress_gateway_unready');
    expect(w.fake.calls.filter((c) => c[0] === 'exec').length).toBeGreaterThan(1);
    expect(w.fake.isEmpty()).toBe(true);
    expect(err.cleanup.status).toBe('verified-absent');
  });

  it('a crash between the journal intent and the network create is cleaned up by name', async () => {
    const w = world();
    w.fake.hooks.push({ match: isNetCreate, nth: 2, action: 'crash' });
    const err = await failure(w);
    expect(err.code).toBe('egress_network_create_failed');
    expect(err.detail).toBe('network');
    expect(w.fake.created).toHaveLength(2);
    const crashed = w.fake.created[1]!;
    expect(
      w.fake.calls.some(
        (c) => c[0] === 'network' && c[1] === 'ls' && c.includes(`name=^${crashed.name}$`),
      ),
    ).toBe(true);
    expect(w.fake.calls.filter(isRm)).toEqual(expectedRemovals(w.fake));
    expect(err.cleanup.status).toBe('verified-absent');
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.journal.entries().find((e) => e.name === crashed.name)).toMatchObject({
      status: 'removed',
      id: crashed.id,
    });
  });

  it('a crash between the gateway intent and its create is cleaned up by name', async () => {
    const w = world();
    w.fake.hooks.push({ match: isCreate, action: 'crash' });
    const err = await failure(w);
    expect(err.detail).toBe('gateway_create');
    const ghost = w.fake.created.find((c) => c.kind === 'container')!;
    expect(w.fake.calls.some((c) => c[0] === 'ps' && c.includes(`name=^/${ghost.name}$`))).toBe(
      true,
    );
    expect(w.fake.calls.filter(isRm)).toEqual(expectedRemovals(w.fake));
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('a start that settles late fails at the command timeout and leaves an empty world', async () => {
    vi.useFakeTimers();
    const w = world();
    w.fake.hooks.push({ match: isStart, action: 'late' });
    const hook = w.fake.hooks[0]!;
    const settled = buildEgressScope(w.input({ limits: { commandTimeoutMs: 10_000 } })).then(
      () => undefined,
      (e: unknown) => e,
    );
    await vi.waitFor(() => expect(w.fake.calls.some(isStart)).toBe(true));
    await vi.advanceTimersByTimeAsync(10_000);
    hook.release!();
    const err = (await settled) as EgressBuildFailure;
    expect(err).toBeInstanceOf(EgressBuildFailure);
    expect(err.code).toBe('egress_network_create_failed');
    expect(err.detail).toBe('gateway_start');
    expect(w.fake.calls.filter(isRm)).toEqual(expectedRemovals(w.fake));
    expect(w.fake.isEmpty()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a total deadline ends a hanging build with egress_deadline and an empty world', async () => {
    vi.useFakeTimers();
    const w = world();
    const hook: FakeHook = { match: isStart, action: 'late' };
    w.fake.hooks.push(hook);
    const settled = buildEgressScope(
      w.input({ limits: { commandTimeoutMs: 500_000, totalMs: 2_000 } }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    await vi.waitFor(() => expect(w.fake.calls.some(isStart)).toBe(true));
    await vi.advanceTimersByTimeAsync(2_000);
    hook.release!();
    const err = (await settled) as EgressBuildFailure;
    expect(err).toBeInstanceOf(EgressBuildFailure);
    expect(err.code).toBe('egress_deadline');
    expect(err.cleanup.status).toBe('verified-absent');
    expect(w.fake.isEmpty()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an abort signal ends a hanging build with egress_deadline and an empty world', async () => {
    const w = world();
    const hook: FakeHook = { match: isStart, action: 'late' };
    w.fake.hooks.push(hook);
    const ac = new AbortController();
    const settled = buildEgressScope(w.input({ signal: ac.signal })).then(
      () => undefined,
      (e: unknown) => e,
    );
    await vi.waitFor(() => expect(w.fake.calls.some(isStart)).toBe(true));
    ac.abort();
    hook.release!();
    const err = (await settled) as EgressBuildFailure;
    expect(err).toBeInstanceOf(EgressBuildFailure);
    expect(err.code).toBe('egress_deadline');
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('an already aborted signal creates nothing', async () => {
    const w = world();
    const ac = new AbortController();
    ac.abort();
    const err = await failure(w, { signal: ac.signal });
    expect(err.code).toBe('egress_deadline');
    expect(w.fake.created).toEqual([]);
  });

  it('a failed container removal leaves the failure carrying an unverified cleanup', async () => {
    const w = world();
    w.fake.hooks.push({ match: isStart, action: 'fail' });
    w.fake.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail' });
    const err = await failure(w);
    expect(err.code).toBe('egress_network_create_failed');
    expect(err.cleanup.status).toBe('egress_cleanup_unverified');
    expect(err.cleanup.removed).toEqual([]);
    expect(w.fake.containers).toHaveLength(1);
  });
});

describe('EgressScope.teardown', () => {
  const built = async (w: World): Promise<EgressScope> => buildEgressScope(w.input());

  it('a failing rm is egress_cleanup_unverified, entries stay unverified and the container stays', async () => {
    const w = world();
    const scope = await built(w);
    w.fake.hooks.push({ match: (a) => a[0] === 'rm', action: 'fail' });
    const result = await scope.teardown();
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.removed).toEqual([]);
    expect(result.unverified.sort()).toEqual(
      [scope.gateway.name, scope.upstream.name, scope.network.name].sort(),
    );
    expect(w.journal.entries().map((e) => e.status)).toEqual([
      'unverified',
      'unverified',
      'unverified',
    ]);
    expect(w.fake.containers.map((c) => c.id)).toEqual([scope.gateway.id]);
  });

  it('a network at the id that carries foreign labels is refused, not removed', async () => {
    const w = world();
    const scope = await built(w);
    const foreign = w.fake.networks.find((n) => n.id === scope.upstream.id)!;
    foreign.labels['haive.benchmark.owner'] = 'someone-else';
    const result = await scope.teardown();
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.unverified).toEqual([scope.upstream.name]);
    expect(w.fake.calls.filter((c) => c[0] === 'network' && c[1] === 'rm')).not.toContainEqual([
      'network',
      'rm',
      scope.upstream.id,
    ]);
    expect(w.fake.networks.map((n) => n.id)).toEqual([scope.upstream.id]);
    expect(w.journal.entries().find((e) => e.name === scope.upstream.name)?.status).toBe('refused');
  });

  it('a removal that never settles ends at the cleanup command timeout, unverified', async () => {
    vi.useFakeTimers();
    const w = world();
    const scope = await buildEgressScope(
      w.input({ limits: { cleanup: { commandTimeoutMs: 1_000, totalMs: 600_000 } } }),
    );
    w.fake.hooks.push({ match: (a) => a[0] === 'rm', action: 'hang' });
    const settled = scope.teardown();
    await vi.waitFor(() => expect(w.fake.calls.some((c) => c[0] === 'rm')).toBe(true));
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await settled;
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.unverified).toContain(scope.gateway.name);
    expect(w.fake.containers.map((c) => c.id)).toEqual([scope.gateway.id]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a teardown total deadline ends a hanging removal, unverified', async () => {
    vi.useFakeTimers();
    const w = world();
    const scope = await buildEgressScope(
      w.input({ limits: { cleanup: { commandTimeoutMs: 500_000, totalMs: 2_000 } } }),
    );
    w.fake.hooks.push({ match: (a) => a[0] === 'rm', action: 'hang' });
    const settled = scope.teardown();
    await vi.waitFor(() => expect(w.fake.calls.some((c) => c[0] === 'rm')).toBe(true));
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await settled;
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.removed).not.toContain(scope.gateway.name);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never throws when docker rejects every call', async () => {
    const w = world();
    const scope = await built(w);
    w.fake.rewrite = () => {
      throw new Error('docker down');
    };
    const result = await scope.teardown();
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.removed).toEqual([]);
    expect(result.unverified).toHaveLength(3);
    expect(w.fake.containers).toHaveLength(1);
  });
});

describe('calls and persists that outlive their caller', () => {
  const settle = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e,
    );

  it('a create that lands after the deadline is listed and removed before the teardown says absent', async () => {
    vi.useFakeTimers();
    const w = world();
    const hook: FakeHook = { match: isNetCreate, nth: 1, action: 'late' };
    w.fake.hooks.push(hook);
    const settled = settle(
      buildEgressScope(w.input({ limits: { totalMs: 2_000, cleanup: { totalMs: 60_000 } } })),
    );
    await vi.waitFor(() => expect(w.fake.calls.some(isNetCreate)).toBe(true));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(w.fake.calls.some(isRm)).toBe(false);
    hook.release!();
    const err = (await settled) as EgressBuildFailure;
    expect(err.code).toBe('egress_deadline');
    expect(err.cleanup.status).toBe('verified-absent');
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.fake.calls.filter(isRm)).toEqual(expectedRemovals(w.fake));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a create that never settles leaves the cleanup unverified, naming the scope entry', async () => {
    vi.useFakeTimers();
    const w = world();
    w.fake.hooks.push({ match: isNetCreate, nth: 1, action: 'hang' });
    const settled = settle(
      buildEgressScope(w.input({ limits: { totalMs: 2_000, cleanup: { totalMs: 3_000 } } })),
    );
    await vi.waitFor(() => expect(w.fake.calls.some(isNetCreate)).toBe(true));
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(3_000);
    const err = (await settled) as EgressBuildFailure;
    expect(err.code).toBe('egress_deadline');
    expect(err.cleanup.status).toBe('egress_cleanup_unverified');
    const named = w.journal.entries().map((e) => e.name);
    expect(named).toHaveLength(1);
    expect(err.cleanup.unverified).toEqual(named);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a call abandoned at its command timeout makes the success-path teardown wait and, if it never settles, report unverified', async () => {
    vi.useFakeTimers();
    const w = world();
    w.fake.hooks.push({ match: (a) => a[0] === 'exec', nth: 1, action: 'hang' });
    const scope = await (async () => {
      const building = buildEgressScope(
        w.input({
          limits: {
            commandTimeoutMs: 1_000,
            sleep: async () => undefined,
            cleanup: { totalMs: 3_000 },
          },
        }),
      );
      await vi.waitFor(() => expect(w.fake.calls.some((a) => a[0] === 'exec')).toBe(true));
      await vi.advanceTimersByTimeAsync(1_000);
      return building;
    })();
    const done = scope.teardown();
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await done;
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.unverified.sort()).toEqual(
      [scope.gateway.name, scope.upstream.name, scope.network.name].sort(),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a persist that never resolves ends the build at totalMs and the teardown at its deadline, with no docker call after stop', async () => {
    vi.useFakeTimers();
    const w = world(() => new Promise<void>(() => undefined));
    const settled = settle(
      buildEgressScope(w.input({ limits: { totalMs: 2_000, cleanup: { totalMs: 3_000 } } })),
    );
    await vi.waitFor(() => expect(w.journal.entries()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(3_000);
    const err = (await settled) as EgressBuildFailure;
    expect(err).toBeInstanceOf(EgressBuildFailure);
    expect(err.code).toBe('egress_deadline');
    expect(err.cleanup.status).toBe('egress_cleanup_unverified');
    expect(w.fake.calls.map((a) => a[0])).toEqual(['image']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a persist that never resolves ends the build at an abort signal', async () => {
    vi.useFakeTimers();
    const w = world(() => new Promise<void>(() => undefined));
    const ac = new AbortController();
    const settled = settle(
      buildEgressScope(w.input({ signal: ac.signal, limits: { cleanup: { totalMs: 3_000 } } })),
    );
    await vi.waitFor(() => expect(w.journal.entries()).toHaveLength(1));
    ac.abort();
    await vi.advanceTimersByTimeAsync(3_000);
    const err = (await settled) as EgressBuildFailure;
    expect(err.code).toBe('egress_deadline');
    expect(err.detail).toBe('aborted');
    expect(w.fake.calls.map((a) => a[0])).toEqual(['image']);
  });

  it('a persist that resolves after stop starts no docker work', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const w = world(() => gate);
    const settled = settle(
      buildEgressScope(w.input({ limits: { totalMs: 2_000, cleanup: { totalMs: 60_000 } } })),
    );
    await vi.waitFor(() => expect(w.journal.entries()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(2_000);
    release();
    const err = (await settled) as EgressBuildFailure;
    expect(err.code).toBe('egress_deadline');
    expect(w.fake.calls.some(isNetCreate)).toBe(false);
    expect(err.cleanup.status).toBe('verified-absent');
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('a journal mark that never resolves ends the teardown at its deadline', async () => {
    vi.useFakeTimers();
    let hang = false;
    const w = world(() => (hang ? new Promise<void>(() => undefined) : Promise.resolve()));
    const scope = await buildEgressScope(w.input({ limits: { cleanup: { totalMs: 3_000 } } }));
    hang = true;
    const done = scope.teardown();
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await done;
    expect(result.status).toBe('verified-absent');
    expect(w.fake.isEmpty()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
