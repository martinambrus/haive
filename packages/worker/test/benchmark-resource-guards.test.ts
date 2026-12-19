import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  HARNESS_ENV_ALLOWLIST,
  REFUSAL_CODES,
  ResourceRefusal,
  assertBenchmarkInstall,
  assertDockerSelection,
  assertEndpoint,
  assertHarnessEnv,
  assertExistingResourceOwned,
  assertMounts,
  assertNetwork,
  assertVolumeDevice,
  assertVolumeSource,
  type EndpointPolicy,
  type RefusalCode,
} from '../src/benchmark/resource-guards.js';
import { ownershipLabels, resolveIdentity } from '../src/benchmark/resource-owner.js';

const LIVE = 'live_a';
const hex = (n = 8): string => randomBytes(n).toString('hex');
const seen = new Set<RefusalCode>();

function refusal(fn: () => unknown): ResourceRefusal {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ResourceRefusal);
    const r = e as ResourceRefusal;
    seen.add(r.code);
    return r;
  }
  throw new Error('expected a ResourceRefusal, nothing was thrown');
}

function expectCode(fn: () => unknown, code: RefusalCode): ResourceRefusal {
  const r = refusal(fn);
  expect(r.code).toBe(code);
  return r;
}

async function endpointRefusal(raw: string | undefined, policy: EndpointPolicy) {
  try {
    await assertEndpoint(raw, policy);
  } catch (e) {
    expect(e).toBeInstanceOf(ResourceRefusal);
    const r = e as ResourceRefusal;
    seen.add(r.code);
    return r;
  }
  throw new Error(`expected a refusal for ${String(raw)}`);
}

function policy(over: Partial<EndpointPolicy> = {}, aliases: Record<string, string[]> = {}) {
  const resolve = vi.fn(async (host: string) => aliases[host.toLowerCase()] ?? ['10.9.8.7']);
  const p: EndpointPolicy = {
    forbidden: [
      { host: '127.0.0.1', port: 6379 },
      { host: '127.0.0.1', port: 5432 },
    ],
    resolve,
    ...over,
  };
  return p;
}

const creds = () => ({ user: `bench_${hex(4)}`, pw: hex(16) });
const pg = (c: { user: string; pw: string }, host: string, port = 5432, db = `bench_${hex(4)}`) =>
  `postgres://${c.user}:${c.pw}@${host}:${port}/${db}`;

const identity = {
  owner: 's3d1-test',
  experiment: randomUUID(),
  observation: randomUUID(),
  installId: 'bench_0123456789abcdef0123',
};

describe('install ids', () => {
  it('G2 install refusals carry their own codes', () => {
    expectCode(() => assertBenchmarkInstall(undefined, LIVE), 'install_missing');
    expectCode(() => assertBenchmarkInstall('', LIVE), 'install_missing');
    for (const bad of ['Bench_a', 'bench-a', 'a'.repeat(33), '_a', 'a b']) {
      expectCode(() => assertBenchmarkInstall(bad, LIVE), 'install_invalid');
    }
    expectCode(() => assertBenchmarkInstall('haive', LIVE), 'install_default');
    expectCode(() => assertBenchmarkInstall(LIVE, LIVE), 'install_live');
    expectCode(() => assertBenchmarkInstall('bench_x', 'bench_x'), 'install_live');
  });

  it('G3 a generated nondefault install is accepted', () => {
    expect(() => assertBenchmarkInstall(`bench_${hex(10)}`, LIVE)).not.toThrow();
    expect(() => assertBenchmarkInstall(`bench_${hex(10)}`, 'haive')).not.toThrow();
  });

  it('G2 identity and label conflicts from the owner module carry their codes', () => {
    expectCode(
      () =>
        resolveIdentity(
          { owner: 'Bad Owner', experiment: randomUUID(), observation: randomUUID() },
          LIVE,
        ),
      'identity_invalid',
    );
    expectCode(
      () => ownershipLabels(identity, 'workspace', { 'haive.install': 'haive' }),
      'label_conflict',
    );
  });
});

describe('endpoints', () => {
  it('G2 endpoint_missing for undefined, empty and unparseable input', async () => {
    for (const raw of [undefined, '', 'not a url at all']) {
      expect((await endpointRefusal(raw, policy())).code).toBe('endpoint_missing');
    }
  });

  it('G2 endpoint_multi_host for host lists and repeated host parameters', async () => {
    const c = creds();
    const raws = [
      `postgres://${c.user}:${c.pw}@h1:5432,h2:5432/db`,
      `postgres://${c.user}:${c.pw}@h1:5432/db?host=a&host=b`,
    ];
    for (const raw of raws) {
      expect((await endpointRefusal(raw, policy())).code).toBe('endpoint_multi_host');
    }
  });

  it('G2 endpoint_socket for socket hosts and unix schemes', async () => {
    const c = creds();
    const raws = [
      `postgres://${c.user}:${c.pw}@/db?host=/var/run/postgresql`,
      `postgres://${c.user}:${c.pw}@h:5432/db?host=%2Fvar%2Frun%2Fpostgresql`,
      'redis+unix:///tmp/r.sock',
      'unix:///tmp/r.sock',
    ];
    for (const raw of raws) {
      expect((await endpointRefusal(raw, policy())).code).toBe('endpoint_socket');
    }
  });

  it('G2 endpoint_forbidden treats every loopback spelling as the forbidden entry', async () => {
    const c = creds();
    for (const host of [
      'localhost',
      'LOCALHOST',
      '127.0.0.1',
      '[::1]',
      '2130706433',
      '0x7f.1',
      '127.1',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
    ]) {
      const r = await endpointRefusal(`redis://${c.user}:${c.pw}@${host}:6379`, policy());
      expect(r.code, host).toBe('endpoint_forbidden');
    }
    await expect(
      assertEndpoint(`redis://${c.user}:${c.pw}@[::ffff:a00:1]:6379`, policy()),
    ).resolves.toMatchObject({ port: 6379 });
  });

  it('G2 endpoint_forbidden folds the whole local-host class and a trailing dot', async () => {
    const c = creds();
    for (const host of [
      '0.0.0.0',
      '127.0.0.2',
      '127.255.0.9',
      'localhost.',
      '[::]',
      '127.0.0.1.',
    ]) {
      const r = await endpointRefusal(pg(c, host, 5432), policy());
      expect(r.code, host).toBe('endpoint_forbidden');
    }
  });

  it('G2 endpoint_ambiguous for URLs the client would read differently', async () => {
    const c = creds();
    const raws = [
      `postgres://${c.user}:${c.pw}@127.0.0.1:55432/db?port=5432`,
      `postgres://${c.user}:${c.pw}@benchhost:55432#@127.0.0.1:5432/db`,
      `postgres://${c.user}:${c.pw}@benchhost:55432@127.0.0.1:5432/db`,
      `postgres://${c.user}:${c.pw}@127.0.0.1:55432/db#fragment`,
      `postgres://${c.user}:${c.pw}@127.0.0.1:55432/db?sslmode=disable`,
    ];
    for (const raw of raws) {
      expect((await endpointRefusal(raw, policy())).code, raw).toBe('endpoint_ambiguous');
    }
  });

  it('G3 generated endpoints with no extra parts are accepted', async () => {
    const c = creds();
    const p = () => policy({ forbidden: [{ host: '127.0.0.1', port: 5432 }] });
    for (const raw of [
      `postgres://${c.user}:${c.pw}@127.0.0.1:55432/db`,
      `redis://:${c.pw}@127.0.0.1:55001`,
      `redis://:${c.pw}@127.0.0.1:55001/0`,
    ]) {
      await expect(assertEndpoint(raw, p())).resolves.toMatchObject({ host: '127.0.0.1' });
    }
  });

  it('G2 endpoint_alias_forbidden when a different name resolves to a forbidden address', async () => {
    const c = creds();
    const p = policy({}, { 'alias.bench.test': ['10.0.0.1', '127.0.0.1'] });
    const r = await endpointRefusal(`redis://${c.user}:${c.pw}@alias.bench.test:6379`, p);
    expect(r.code).toBe('endpoint_alias_forbidden');
    expect(p.resolve).toHaveBeenCalledWith('alias.bench.test');
    const other = policy({}, { 'alias.bench.test': ['127.0.0.1'] });
    await expect(
      assertEndpoint(`redis://${c.user}:${c.pw}@alias.bench.test:41234`, other),
    ).resolves.toMatchObject({ port: 41234 });
  });

  it('G2 a forbidden NAME is resolved at its port and compared by address', async () => {
    const c = creds();
    const forbidden = [{ host: 'live-db.test', port: 5432 }];
    const same = vi.fn(async (h: string) =>
      h === 'alias.test' || h === 'live-db.test' ? ['10.1.2.3'] : [],
    );
    expect((await endpointRefusal(pg(c, 'alias.test'), { forbidden, resolve: same })).code).toBe(
      'endpoint_alias_forbidden',
    );
    const apart = vi.fn(async (h: string) => (h === 'live-db.test' ? ['10.1.2.3'] : ['10.9.9.9']));
    await expect(
      assertEndpoint(pg(c, 'alias.test'), { forbidden, resolve: apart }),
    ).resolves.toMatchObject({
      host: 'alias.test',
    });
    const dead = vi.fn(async (h: string) => {
      if (h === 'live-db.test') throw new Error('nxdomain');
      return ['10.9.9.9'];
    });
    expect((await endpointRefusal(pg(c, 'alias.test'), { forbidden, resolve: dead })).code).toBe(
      'endpoint_alias_forbidden',
    );
  });

  it('G2 a bare IPv6 answer from the resolver is canonicalized before comparison', async () => {
    const c = creds();
    for (const answer of ['::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
      const p = policy({}, { 'alias.bench.test': [answer] });
      const r = await endpointRefusal(`redis://${c.user}:${c.pw}@alias.bench.test:6379`, p);
      expect(r.code, answer).toBe('endpoint_alias_forbidden');
    }
    const forbidden = [{ host: 'live-db.test', port: 5432 }];
    const spelled = vi.fn(async (h: string) =>
      h === 'live-db.test' ? ['2001:db8::1'] : ['2001:db8:0:0:0:0:0:1'],
    );
    expect((await endpointRefusal(pg(c, 'alias.test'), { forbidden, resolve: spelled })).code).toBe(
      'endpoint_alias_forbidden',
    );
  });

  it('G2 endpoint_default for default host, container and database names', async () => {
    const c = creds();
    for (const host of ['postgres', 'redis', 'api', 'haive-postgres', 'haive-redis']) {
      expect((await endpointRefusal(pg(c, host), policy())).code, host).toBe('endpoint_default');
    }
    for (const db of ['haive', 'postgres', 'template1']) {
      const r = await endpointRefusal(pg(c, `bench-db-${hex(3)}`, 5432, db), policy());
      expect(r.code, db).toBe('endpoint_default');
    }
  });

  it('G3 policy.allow lets an exact default-named endpoint through', async () => {
    const c = creds();
    const allow = { host: 'postgres', port: 5432, database: 'haive' };
    await expect(
      assertEndpoint(pg(c, 'postgres', 5432, 'haive'), policy({ allow })),
    ).resolves.toMatchObject({ host: 'postgres', port: 5432, database: 'haive' });
    const r = await endpointRefusal(pg(c, 'postgres', 5433, 'haive'), policy({ allow }));
    expect(r.code).toBe('endpoint_default');
  });

  it('G2 credentials_default for empty and default passwords and users', async () => {
    const host = `bench-db-${hex(3)}`;
    const good = creds();
    const cases = [
      `postgres://${good.user}:@${host}:5432/bench_x`,
      `postgres://${good.user}@${host}:5432/bench_x`,
      `postgres://postgres:${good.pw}@${host}:5432/bench_x`,
      `postgres://haive:${good.pw}@${host}:5432/bench_x`,
      `postgres://${good.user}:haive_dev_password@${host}:5432/bench_x`,
      `postgres://${good.user}:password@${host}:5432/bench_x`,
      `postgres://${good.user}:root@${host}:5432/bench_x`,
    ];
    for (const raw of cases) {
      expect((await endpointRefusal(raw, policy())).code, raw).toBe('credentials_default');
    }
  });

  it('G2 rule order: missing, multi host, socket, forbidden, alias, default, credentials', async () => {
    const p = () => policy({}, { 'sneaky.test': ['127.0.0.1'] });
    const ordered: Array<[string | undefined, RefusalCode]> = [
      [undefined, 'endpoint_missing'],
      [
        'postgres://postgres:@127.0.0.1:6379,h2:5432/haive?host=/var/run/postgresql',
        'endpoint_multi_host',
      ],
      ['postgres://postgres:@localhost:6379/haive?host=/var/run/postgresql', 'endpoint_socket'],
      ['postgres://postgres:@localhost:6379/haive', 'endpoint_forbidden'],
      ['postgres://postgres:@sneaky.test:6379/haive', 'endpoint_alias_forbidden'],
      ['postgres://postgres:@postgres:5432/haive', 'endpoint_default'],
      [`postgres://${creds().user}:@bench-db-${hex(3)}:5432/bench_x`, 'credentials_default'],
    ];
    for (const [raw, code] of ordered) {
      expect((await endpointRefusal(raw, p())).code, String(raw)).toBe(code);
    }
  });

  it('G3 valid generated endpoints are accepted and returned without the password', async () => {
    const c = creds();
    const host = `bench-db-${hex(3)}`;
    const db = `bench_${hex(4)}`;
    const parsed = await assertEndpoint(pg(c, host, 5432, db), policy());
    expect(parsed.protocol.replace(':', '')).toBe('postgres');
    expect(parsed).toMatchObject({ host, port: 5432, database: db, user: c.user });
    expect(Object.keys(parsed)).not.toContain('password');
    expect(JSON.stringify(parsed)).not.toContain(c.pw);
    const redis = await assertEndpoint(
      `redis://${c.user}:${c.pw}@127.0.0.1:41234`,
      policy({ forbidden: [{ host: '127.0.0.1', port: 6379 }] }),
    );
    expect(redis.port).toBe(41234);
  });
});

describe('volumes, mounts, networks, docker selection, existing resources', () => {
  const owned = { installId: 'bench_0123456789abcdef0123' };

  it('G5 default families come from names: every haive_ family is refused', () => {
    for (const name of [
      'haive_wrappers',
      'haive_repos',
      'haive_cli_auth_u1',
      'haive_npm_cache',
      'haive_squid_configs',
      'haive_bundles',
      'haive_ddev_ca',
    ]) {
      expectCode(() => assertVolumeSource(name, owned, LIVE), 'volume_default_family');
    }
  });

  it('G2 volume sources: live family and unowned names', () => {
    expectCode(() => assertVolumeSource(`${LIVE}_repos`, owned, LIVE), 'volume_default_family');
    expectCode(() => assertVolumeSource('foreign_data', owned, LIVE), 'volume_unowned');
    expectCode(
      () => assertVolumeSource('bench_0123456789abcdef01234_x', owned, LIVE),
      'volume_unowned',
    );
    expectCode(
      () => assertVolumeSource('bench_0123456789abcdef0123', owned, LIVE),
      'volume_unowned',
    );
  });

  it('G3 an owned volume is accepted', () => {
    expect(() =>
      assertVolumeSource(`${owned.installId}_workspace_${hex(16)}`, owned, LIVE),
    ).not.toThrow();
  });

  it('G2 mount refusals', () => {
    const vol = `${owned.installId}_ws_${hex(16)}`;
    const p = { ownedVolumes: new Set([vol]), bindRoots: ['/tmp/bench-root'] };
    const bind = (source: string) => [{ source, target: '/work' }];
    expectCode(() => assertMounts(bind('/var/run/docker.sock'), p), 'mount_socket');
    expectCode(() => assertMounts(bind('/tmp/bench-root/x/agent.sock'), p), 'mount_socket');
    expectCode(() => assertMounts(bind('/etc'), p), 'mount_bind_arbitrary');
    expectCode(() => assertMounts(bind('/tmp/bench-root/../etc'), p), 'mount_bind_arbitrary');
    expectCode(() => assertMounts(bind('/tmp/bench-rootx/a'), p), 'mount_bind_arbitrary');
    expectCode(() => assertMounts(bind('rel/dir'), p), 'mount_bind_arbitrary');
    expectCode(() => assertMounts(bind('../escape'), p), 'mount_bind_arbitrary');
    expectCode(() => assertMounts(bind('haive_repos'), p), 'volume_default_family');
    expectCode(() => assertMounts(bind('other_volume'), p), 'volume_unowned');
  });

  it('G3 tmpfs, owned volume and bind under a root are accepted', () => {
    const vol = `${owned.installId}_ws_${hex(16)}`;
    const p = { ownedVolumes: new Set([vol]), bindRoots: ['/tmp/bench-root'] };
    expect(() =>
      assertMounts(
        [
          { source: '', target: '/tmp', tmpfs: true as const },
          { source: vol, target: '/work' },
          { source: vol, target: '/ro', readOnly: true, subpath: 'a' },
          { source: '/tmp/bench-root/./a/../b', target: '/b', readOnly: true },
        ],
        p,
      ),
    ).not.toThrow();
  });

  it('G2 networks', () => {
    const p = { ownedNetworks: new Set(['bench_x-net']), liveInstallId: LIVE };
    for (const name of [
      'host',
      'bridge',
      'container:abc',
      'foreign-net',
      'haive-network',
      'haive-sandbox',
      `${LIVE}-net`,
      `${LIVE}-sandbox`,
    ]) {
      expectCode(() => assertNetwork(name, p), 'network_unowned');
    }
  });

  it('G3 an owned network, none and undefined are accepted', () => {
    const p = { ownedNetworks: new Set(['bench_x-net']), liveInstallId: LIVE };
    expect(() => assertNetwork('bench_x-net', p)).not.toThrow();
    expect(() => assertNetwork('none', p)).not.toThrow();
    expect(() => assertNetwork(undefined, p)).not.toThrow();
  });

  it('G2 docker selection', () => {
    for (const key of ['DOCKER_CONTEXT', 'DOCKER_HOST', 'DOCKER_CONFIG']) {
      expectCode(() => assertDockerSelection({ [key]: 'x' }), 'docker_context_named');
    }
    expectCode(() => assertDockerSelection({}, 'remote\n'), 'docker_context_named');
    expectCode(() => assertDockerSelection({}, ''), 'docker_context_named');
  });

  it('G3 docker selection accepts the default context and empty variables', () => {
    expect(() => assertDockerSelection({})).not.toThrow();
    expect(() =>
      assertDockerSelection({ DOCKER_HOST: '', DOCKER_CONTEXT: undefined }),
    ).not.toThrow();
    expect(() => assertDockerSelection({}, 'default\n')).not.toThrow();
    expect(() => assertDockerSelection({}, ' default ')).not.toThrow();
  });

  it('G2 existing resources', () => {
    const labels = ownershipLabels(identity, 'workspace');
    expect(() => assertExistingResourceOwned(undefined, identity)).not.toThrow();
    expect(() => assertExistingResourceOwned({ name: 'n', labels }, identity)).not.toThrow();
    expectCode(
      () => assertExistingResourceOwned({ name: 'n', labels: {} }, identity),
      'resource_unlabelled',
    );
    expectCode(
      () => assertExistingResourceOwned({ name: 'n', labels: { role: 'x' } }, identity),
      'resource_unlabelled',
    );
    for (const key of [
      'haive.install',
      'haive.benchmark.owner',
      'haive.benchmark.experiment',
      'haive.benchmark.observation',
    ]) {
      expectCode(
        () =>
          assertExistingResourceOwned(
            { name: 'n', labels: { ...labels, [key]: 'other' } },
            identity,
          ),
        'resource_foreign',
      );
    }
    expectCode(
      () =>
        assertExistingResourceOwned(
          { name: 'n', labels: { ...labels, 'haive.benchmark.owner': '' } },
          identity,
        ),
      'resource_foreign',
    );
  });
});

describe('harness environment', () => {
  const denied = [
    'NODE_OPTIONS',
    'NODE_PATH',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_CERT_PATH',
    'DOCKER_TLS_VERIFY',
    'DATABASE_URL',
    'REDIS_URL',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
    'DEBUG_CLI_STREAM_DIR',
    'HAIVE_INSTALL_ID',
    'HOME',
    'PATH',
    'LANG',
    'MY_API_KEY',
    'GH_TOKEN',
    'SOME_SECRET',
    'DB_PASSWORD',
    'SSH_PASSPHRASE',
    'X_CREDENTIAL',
    'ANTHROPIC_BASE_URL',
    'OPENAI_BASE_URL',
    'GEMINI_MODEL',
    'GOOGLE_APPLICATION_X',
    'OLLAMA_HOST',
    'CODEX_HOME',
    'AWS_REGION',
  ];

  it.each(denied)('P1 %s is refused with env_poison in any case', (key) => {
    for (const k of [key, key.toLowerCase()]) {
      expectCode(() => assertHarnessEnv({ [k]: 'x' }), 'env_poison');
    }
    expectCode(() => assertHarnessEnv({ [key]: undefined }), 'env_poison');
  });

  it('P1 an unknown key is refused by default', () => {
    expectCode(() => assertHarnessEnv({ SOME_RANDOM_FLAG: '1' }), 'env_poison');
  });

  it('P2 the allowlist is non-empty, has LOG_LEVEL and holds no denied key', () => {
    expect(HARNESS_ENV_ALLOWLIST.length).toBeGreaterThan(0);
    expect(HARNESS_ENV_ALLOWLIST).toContain('LOG_LEVEL');
    for (const name of HARNESS_ENV_ALLOWLIST) {
      expect(() => assertHarnessEnv({ [name]: 'x' }), name).not.toThrow();
    }
  });

  it('P3 empty settings and LOG_LEVEL pass', () => {
    expect(() => assertHarnessEnv({})).not.toThrow();
    expect(() => assertHarnessEnv({ LOG_LEVEL: 'warn' })).not.toThrow();
  });
});

describe('refusal hygiene and completeness', () => {
  it('G4 a refusal message never contains the password or the credentialed URL', async () => {
    const c = creds();
    const host = `bench-db-${hex(3)}`;
    const raws: Array<[string, EndpointPolicy]> = [
      [`postgres://${c.user}:${c.pw}@h1:5432,h2:5432/db`, policy()],
      [`postgres://${c.user}:${c.pw}@${host}:5432/db?host=/var/run/postgresql`, policy()],
      [`redis://${c.user}:${c.pw}@localhost:6379`, policy()],
      [
        `redis://${c.user}:${c.pw}@alias.bench.test:6379`,
        policy({}, { 'alias.bench.test': ['127.0.0.1'] }),
      ],
      [`postgres://${c.user}:${c.pw}@postgres:5432/bench_x`, policy()],
      [`postgres://${c.user}:${c.pw}@${host}:5432/haive`, policy()],
      [`postgres://postgres:${c.pw}@${host}:5432/bench_x`, policy()],
    ];
    for (const [raw, p] of raws) {
      const r = await endpointRefusal(raw, p);
      for (const text of [r.message, String(r), r.stack ?? '']) {
        expect(text).not.toContain(c.pw);
        expect(text).not.toContain(`${c.user}:${c.pw}`);
        expect(text).not.toContain(raw);
      }
    }
  });

  it('G5 a volume device is an absolute path strictly inside its root, in a safe alphabet', () => {
    const root = `/tmp/bench-${hex(4)}`;
    expect(() => assertVolumeDevice(`${root}/wrappers`, root)).not.toThrow();
    expect(() => assertVolumeDevice(`${root}/a/b_c-d.e`, root)).not.toThrow();
    const refused: Array<[string, string, string]> = [
      ['relative device', 'wrappers', root],
      ['relative root', `${root}/w`, 'tmp/x'],
      ['outside the root', '/tmp/other/wrappers', root],
      ['a sibling sharing the root prefix', `${root}x/w`, root],
      ['the root itself', root, root],
      ['the root with a trailing slash', `${root}/`, root],
      ['a trailing slash trick', `${root}/w/`, root],
      ['dot dot', `${root}/../etc`, root],
      ['dot dot inside', `${root}/a/../b`, root],
      ['a dot segment', `${root}/./w`, root],
      ['a doubled slash', `${root}//w`, root],
      ['a comma', `${root}/a,b`, root],
      ['a space', `${root}/a b`, root],
      ['an equals sign', `${root}/a=b`, root],
      ['a newline', `${root}/a\nb`, root],
      ['the filesystem root as root', '/etc/x', '/'],
      ['empty', '', root],
    ];
    for (const [, device, base] of refused) {
      expectCode(() => assertVolumeDevice(device, base), 'mount_bind_arbitrary');
    }
  });

  it('G1 every refusal code is exercised by at least one scenario in this file', () => {
    expect(new Set(REFUSAL_CODES)).toEqual(seen);
    expect(REFUSAL_CODES).toHaveLength(new Set(REFUSAL_CODES).size);
  });
});
