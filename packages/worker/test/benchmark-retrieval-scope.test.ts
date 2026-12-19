import { randomBytes, randomUUID } from 'node:crypto';
import { verifyTaskToken } from '@haive/shared/task-token';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildEgressScope,
  gatewayProxyEnv,
  type EgressScope,
} from '../src/benchmark/egress-scope.js';
import { startPrivatePostgres, type PrivatePostgres } from '../src/benchmark/private-postgres.js';
import {
  RETRIEVAL_ALIAS,
  RETRIEVAL_ENV,
  RETRIEVAL_STORE_ALIAS,
  RETRIEVAL_URL,
} from '../src/benchmark/retrieval-config.js';
import {
  RETRIEVAL_SCOPE_CODES,
  RetrievalScopeFailure,
  buildRetrievalScope,
  type RetrievalScope,
} from '../src/benchmark/retrieval-scope.js';
import {
  ResourceJournal,
  containerReservations,
  ownershipLabels,
  resolveIdentity,
  type JournalEntry,
} from '../src/benchmark/resource-owner.js';
import { PROOF_REFUSAL_DETAILS } from '../src/benchmark/run.js';
import { FakeEgressDocker, type FakeHook } from './support/benchmark-egress-fake-docker.js';

afterEach(() => {
  vi.useRealTimers();
});

const hex = (n: number) => randomBytes(n).toString('hex');
const RAG_IMAGE = `sha256:${hex(32)}`;
const PG_IMAGE = `sha256:${hex(32)}`;
const GW_IMAGE = `sha256:${hex(32)}`;
const PASSWORD = hex(12);
const SETTINGS = { lexicalOnly: true, topK: 5 } as never;
const INHIBIT = 'com.docker.network.bridge.inhibit_ipv4';

const isNetCreate = (a: string[]) => a[0] === 'network' && a[1] === 'create';
const isNetRm = (a: string[]) => a[0] === 'network' && a[1] === 'rm';
const isConnect = (a: string[]) => a[0] === 'network' && a[1] === 'connect';
const isDisconnect = (a: string[]) => a[0] === 'network' && a[1] === 'disconnect';
const isRagCreate = (a: string[]) => a[0] === 'create' && a[a.length - 1] === RAG_IMAGE;
const isStart = (a: string[]) => a[0] === 'start';
const isReady = (a: string[]) => a[0] === 'exec' && a.includes('--ready');
const isRagStore = (a: string[]) => isNetCreate(a) && a[a.length - 1]!.includes('-rag-store-');
const hookOf = (match: FakeHook['match'], action: FakeHook['action'], nth = 1): FakeHook => ({
  match,
  action,
  nth,
});
const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );
const reached = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i += 1) await vi.advanceTimersByTimeAsync(0);
  expect(cond()).toBe(true);
};

async function world(persist?: (entries: readonly JournalEntry[]) => Promise<void>) {
  const identity = resolveIdentity(
    { owner: 't867p6-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  const journal = new ResourceJournal(identity, persist);
  const fake = new FakeEgressDocker();
  for (const image of [RAG_IMAGE, PG_IMAGE, GW_IMAGE]) fake.addImage(image);
  const egress: EgressScope = await buildEgressScope({
    docker: fake.port,
    journal,
    containers: containerReservations(journal),
    gatewayImageId: GW_IMAGE,
    config: 'http_port 3128\n',
    extraNoProxy: [RETRIEVAL_ALIAS],
  });
  const pg: PrivatePostgres = await startPrivatePostgres({
    docker: fake.port,
    journal,
    image: PG_IMAGE,
    connect: async () => ({ unsafe: async () => [{ x: 1 }], end: async () => undefined }),
  });
  const generated: string[] = [];
  const random = (n: number): string => {
    const v = hex(n);
    generated.push(v);
    return v;
  };
  const taskId = randomUUID();
  const repositoryId = randomUUID();
  const build = (extra: Record<string, unknown> = {}): Promise<RetrievalScope> =>
    buildRetrievalScope({
      docker: fake.port,
      journal,
      image: RAG_IMAGE,
      network: egress.network,
      proxyEnv: egress.proxyEnv,
      postgres: { id: pg.id, name: pg.name },
      provision: async () => ({
        password: PASSWORD,
        storeUrl: (a: { host: string; port: number }) =>
          `postgres://reader@${a.host}:${a.port}/bench`,
      }),
      repositoryId,
      settings: SETTINGS,
      taskId,
      random,
      ...extra,
    } as never);
  const pgContainer = () => fake.containers.find((c) => c.id === pg.id)!;
  const pgNetworksBefore = [...pgContainer().networks];
  const signingKey = () => generated.find((v) => v.length === 64)!;
  return {
    identity,
    journal,
    fake,
    egress,
    pg,
    build,
    taskId,
    repositoryId,
    pgContainer,
    pgNetworksBefore,
    signingKey,
  };
}
type World = Awaited<ReturnType<typeof world>>;

async function failure(w: World, extra: Record<string, unknown> = {}) {
  const e = await caught(w.build(extra));
  expect(e).toBeInstanceOf(RetrievalScopeFailure);
  expect(String(e)).not.toContain(PASSWORD);
  return e as RetrievalScopeFailure;
}

const ragNetwork = (w: World) => w.fake.networks.find((n) => n.name.includes('-rag-store-'));
function expectOnlyPgAndEgress(w: World) {
  expect(w.fake.containers.map((c) => c.id).sort()).toEqual([w.pg.id, w.egress.gateway.id].sort());
  expect(w.fake.networks.map((n) => n.id).sort()).toEqual(
    [w.egress.network.id, w.egress.upstream.id].sort(),
  );
  expect(w.pgContainer().networks).toEqual(w.pgNetworksBefore);
}
function rewriteInspect(
  w: World,
  kind: 'network' | 'container' | 'pg',
  mutate: (doc: Record<string, any>) => void,
) {
  w.fake.rewrite = (args, r) => {
    const net = args[0] === 'network' && args[1] === 'inspect' && args[2] === ragNetwork(w)?.id;
    const ctr = args[0] === 'inspect' && args[1] === '--type';
    const isPg = ctr && args[3] === w.pg.id;
    const hit =
      (kind === 'network' && net) ||
      (kind === 'pg' && isPg) ||
      (kind === 'container' && ctr && !isPg);
    if (!hit) return r;
    const doc = JSON.parse(r.stdout) as Array<Record<string, any>>;
    mutate(doc[0]!);
    return { ...r, stdout: JSON.stringify(doc) };
  };
}

describe('buildRetrievalScope happy path', () => {
  it('builds the container on N by alias and S with the exact argv, and keeps secrets out of it', async () => {
    const jpersist: JournalEntry[][] = [];
    const w = await world(async (entries) => {
      jpersist.push(entries.map((e) => ({ ...e })));
    });
    let intendedAtCreate: string | undefined;
    let persistedAtCreate = false;
    w.fake.onCall = (args) => {
      if (!isRagCreate(args)) return;
      const n = args[args.indexOf('--name') + 1]!;
      intendedAtCreate = w.journal.entries().find((e) => e.name === n)?.status;
      persistedAtCreate = jpersist[jpersist.length - 1]!.some(
        (e) => e.name === n && e.status === 'intended',
      );
    };
    const scope = await w.build();
    const key = w.signingKey();
    expect(intendedAtCreate).toBe('intended');
    expect(persistedAtCreate).toBe(true);

    const idx = w.fake.calls.findIndex(isRagCreate);
    const argv = w.fake.calls[idx]!;
    const s = ragNetwork(w)!;
    const name = argv[argv.indexOf('--name') + 1]!;
    expect(name).toMatch(new RegExp(`^${w.identity.installId}-retrieval-[0-9a-f]{32}$`));
    const labels = Object.entries(ownershipLabels(w.identity, 'retrieval')).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    const envNames = [
      RETRIEVAL_ENV.storeUrl,
      RETRIEVAL_ENV.storePassword,
      RETRIEVAL_ENV.signingKey,
      RETRIEVAL_ENV.taskId,
      RETRIEVAL_ENV.repositoryId,
      RETRIEVAL_ENV.settings,
    ];
    expect(argv).toEqual([
      'create',
      '--pull',
      'never',
      '--name',
      name,
      '--network',
      w.egress.network.name,
      '--network-alias',
      RETRIEVAL_ALIAS,
      ...labels,
      '--read-only',
      '--user',
      '65534:65534',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--memory',
      '512m',
      '--cpus',
      '1',
      '--pids-limit',
      '128',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=16m',
      '--sysctl',
      'net.ipv6.conf.all.disable_ipv6=1',
      '--log-driver',
      'json-file',
      '--log-opt',
      'max-size=1m',
      '--log-opt',
      'max-file=1',
      ...envNames.flatMap((n) => ['-e', n]),
      RAG_IMAGE,
    ]);
    for (const banned of ['-p', '--publish', '-v', '--volume', '--mount', '--privileged']) {
      expect(argv).not.toContain(banned);
    }

    const env = w.fake.callOpts[idx]!.env!;
    expect(Object.keys(env).sort()).toEqual([...envNames].sort());
    expect(env[RETRIEVAL_ENV.storePassword]).toBe(PASSWORD);
    expect(env[RETRIEVAL_ENV.signingKey]).toBe(key);
    expect(env[RETRIEVAL_ENV.storeUrl]).toBe(
      `postgres://reader@${RETRIEVAL_STORE_ALIAS}:5432/bench`,
    );
    expect(env[RETRIEVAL_ENV.taskId]).toBe(w.taskId);
    expect(env[RETRIEVAL_ENV.repositoryId]).toBe(w.repositoryId);
    expect(env[RETRIEVAL_ENV.settings]).toBe(JSON.stringify(SETTINGS));

    const c = w.fake.containers.find((x) => x.id === scope.container.id)!;
    expect(c.envValues[RETRIEVAL_ENV.signingKey]).toBe(key);
    expect([...c.networks].sort()).toEqual([w.egress.network.name, s.name].sort());
    expect(c.aliases[w.egress.network.name]).toContain(RETRIEVAL_ALIAS);
    expect(w.pgContainer().aliases[s.name]).toContain(RETRIEVAL_STORE_ALIAS);
    const members = Object.keys(
      (scope.inspect.network.Containers ?? {}) as Record<string, unknown>,
    ).sort();
    expect(members).toEqual([scope.container.id, w.pg.id].sort());
    expect(s.internal).toBe(true);
    expect(s.options[INHIBIT]).toBe('true');
    expect(scope.network).toEqual({ id: s.id, name: s.name });
    expect(scope.url).toBe(RETRIEVAL_URL);
    expect(scope.alias).toBe(RETRIEVAL_ALIAS);
    expect(Object.keys(scope.inspect.container.Config as object)).not.toContain('Env');

    const { token, url } = scope.delivery(60);
    expect(url).toBe(RETRIEVAL_URL);
    expect(verifyTaskToken(token, 'rag', key)?.taskId).toBe(w.taskId);
    expect(verifyTaskToken(token, 'rag', hex(32))).toBeNull();
    const seen = [
      JSON.stringify(w.fake.calls),
      JSON.stringify(scope),
      JSON.stringify(w.journal.entries()),
      JSON.stringify(jpersist),
    ].join('\n');
    for (const secret of [key, PASSWORD, token]) expect(seen).not.toContain(secret);
    await scope.teardown();
  });
});

describe('buildRetrievalScope refusals', () => {
  const imageOf = (w: World) => w.fake.images;
  const cases: Array<{
    code: (typeof RETRIEVAL_SCOPE_CODES)[number];
    proof: string;
    setup: (w: World) => Record<string, unknown> | void;
  }> = [
    {
      code: 'retrieval_image_missing',
      proof: 'image_mismatch',
      setup: (w) => void imageOf(w).delete(RAG_IMAGE),
    },
    {
      code: 'retrieval_image_unpinned',
      proof: 'image_mismatch',
      setup: (w) => void imageOf(w).set(RAG_IMAGE, `sha256:${hex(32)}`),
    },
    {
      code: 'retrieval_store_failed',
      proof: 'store_unreachable',
      setup: () => ({
        provision: async () => {
          throw new Error(`boom ${PASSWORD}`);
        },
      }),
    },
    {
      code: 'retrieval_network_failed',
      proof: 'network_create_failed',
      setup: (w) => void w.fake.hooks.push(hookOf(isRagStore, 'fail')),
    },
    {
      code: 'retrieval_create_failed',
      proof: 'network_create_failed',
      setup: (w) => void w.fake.hooks.push(hookOf(isRagCreate, 'fail')),
    },
    {
      code: 'retrieval_connect_failed',
      proof: 'network_create_failed',
      setup: (w) => void w.fake.hooks.push(hookOf(isConnect, 'fail', 1)),
    },
    {
      code: 'retrieval_connect_failed',
      proof: 'network_create_failed',
      setup: (w) => void w.fake.hooks.push(hookOf(isConnect, 'fail', 2)),
    },
    {
      code: 'retrieval_start_failed',
      proof: 'network_create_failed',
      setup: (w) => void w.fake.hooks.push(hookOf(isStart, 'fail')),
    },
    {
      code: 'retrieval_unready',
      proof: 'store_unreachable',
      setup: (w) => void (w.fake.exitOnStart = true),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'network', (d) => (d.Internal = false)),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'network', (d) => (d.Options = {})),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'network', (d) => (d.EnableIPv6 = true)),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'network', (d) => (d.Labels = {})),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'container', (d) => (d.HostConfig.ReadonlyRootfs = false)),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'container', (d) => (d.Config.User = 'root')),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'container', (d) => (d.HostConfig.CapDrop = [])),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'container', (d) => (d.HostConfig.Privileged = true)),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) =>
        rewriteInspect(w, 'container', (d) => (d.HostConfig.PortBindings = { '8080/tcp': [{}] })),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'container', (d) => (d.HostConfig.Binds = ['/h:/c'])),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'container', (d) => (d.Mounts = [{ Type: 'bind' }])),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) =>
        rewriteInspect(w, 'container', (d) => {
          const nets = d.NetworkSettings.Networks;
          nets[w.egress.network.name].Aliases = [];
        }),
    },
    {
      code: 'retrieval_not_isolated',
      proof: 'network_not_isolated',
      setup: (w) => rewriteInspect(w, 'pg', (d) => (d.NetworkSettings.Networks = {})),
    },
    {
      code: 'retrieval_member_set',
      proof: 'member_set_mismatch',
      setup: (w) =>
        rewriteInspect(w, 'network', (d) => {
          d.Containers[hex(32)] = { Name: 'stray' };
        }),
    },
    {
      code: 'retrieval_member_set',
      proof: 'member_set_mismatch',
      setup: (w) =>
        rewriteInspect(w, 'network', (d) => {
          delete d.Containers[w.pg.id];
        }),
    },
    {
      code: 'retrieval_member_set',
      proof: 'member_set_mismatch',
      setup: (w) =>
        rewriteInspect(w, 'container', (d) => {
          d.NetworkSettings.Networks.bridge = { Aliases: null };
        }),
    },
  ];

  it.each(cases.map((c, i) => [c.code, i] as const))(
    'refuses with %s (case %i), maps its proof detail, leaves only PG and N',
    async (_code, i) => {
      const c = cases[i]!;
      const w = await world();
      const extra = c.setup(w) ?? {};
      const e = await failure(w, extra);
      expect(e.code).toBe(c.code);
      expect(e.message).toBe(c.code);
      expect(e.proofDetail).toBe(c.proof);
      expect(e.cleanup.status).toBe('verified-absent');
      expect(String(e)).not.toContain(w.signingKey() ?? 'none');
      w.fake.rewrite = undefined;
      expectOnlyPgAndEgress(w);
    },
  );

  it('pins the code list and maps every code to a known proof detail', async () => {
    expect([...RETRIEVAL_SCOPE_CODES]).toEqual([
      'retrieval_image_missing',
      'retrieval_image_unpinned',
      'retrieval_proxy_env',
      'retrieval_store_failed',
      'retrieval_network_failed',
      'retrieval_create_failed',
      'retrieval_connect_failed',
      'retrieval_start_failed',
      'retrieval_deadline',
      'retrieval_unready',
      'retrieval_not_isolated',
      'retrieval_member_set',
    ]);
    const w = await world();
    const e = await failure(w, { image: 'latest' });
    expect(PROOF_REFUSAL_DETAILS).toContain(e.proofDetail);
  });

  it('refuses an unpinned image id without a single docker call', async () => {
    const w = await world();
    const before = w.fake.calls.length;
    const e = await failure(w, { image: 'latest' });
    expect(e.code).toBe('retrieval_image_unpinned');
    expect(w.fake.calls.length).toBe(before);
  });

  it.each([
    ['both lists lack the alias', gatewayProxyEnv('10.1.2.3')],
    [
      'only NO_PROXY has it',
      { ...gatewayProxyEnv('10.1.2.3', [RETRIEVAL_ALIAS]), no_proxy: 'localhost' },
    ],
    [
      'only no_proxy has it',
      { ...gatewayProxyEnv('10.1.2.3', [RETRIEVAL_ALIAS]), NO_PROXY: 'localhost' },
    ],
    ['a longer host only contains it', gatewayProxyEnv('10.1.2.3', [`${RETRIEVAL_ALIAS}-db`])],
  ])(
    'refuses the alias missing from NO_PROXY (%s) with zero docker calls',
    async (_n, proxyEnv) => {
      const w = await world();
      const before = w.fake.calls.length;
      const e = await failure(w, { proxyEnv });
      expect(e.code).toBe('retrieval_proxy_env');
      expect(e.proofDetail).toBe('proxy_env_mismatch');
      expect(w.fake.calls.length).toBe(before);
      expectOnlyPgAndEgress(w);
    },
  );

  it('refuses an empty task id and a malformed network id before any docker call', async () => {
    const w = await world();
    const before = w.fake.calls.length;
    await failure(w, { taskId: '' });
    await failure(w, { network: { id: 'x', name: w.egress.network.name } });
    expect(w.fake.calls.length).toBe(before);
  });

  it('journals the container before the create call even when the create then fails', async () => {
    const w = await world();
    w.fake.hooks.push(hookOf(isRagCreate, 'crash'));
    const e = await failure(w);
    expect(e.code).toBe('retrieval_create_failed');
    expect(e.cleanup.status).toBe('verified-absent');
    expectOnlyPgAndEgress(w);
  });

  it('never leaks a secret through a failure, its cleanup or the journal', async () => {
    const w = await world();
    w.fake.hooks.push(hookOf(isStart, 'fail'));
    const e = await failure(w);
    const seen = [String(e), JSON.stringify(e), JSON.stringify(w.fake.calls)].join('\n');
    for (const secret of [PASSWORD, w.signingKey()]) expect(seen).not.toContain(secret);
  });
});

describe('buildRetrievalScope deadline and readiness', () => {
  it('a given-up start is waited for before the PG leg is detached, then everything is removed', async () => {
    vi.useFakeTimers();
    const w = await world();
    const hook = hookOf(isStart, 'late');
    w.fake.hooks.push(hook);
    const p = caught(w.build({ limits: { totalMs: 1_000 } }));
    await reached(() => w.fake.calls.some(isStart));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.fake.calls.some(isDisconnect)).toBe(false);
    hook.release!();
    const e = (await p) as RetrievalScopeFailure;
    expect(e).toBeInstanceOf(RetrievalScopeFailure);
    expect(e.code).toBe('retrieval_deadline');
    expect(e.proofDetail).toBe('network_create_failed');
    expect(e.cleanup.status).toBe('verified-absent');
    expectOnlyPgAndEgress(w);
  });

  it('stops waiting for a hung call after detachMs and still detaches', async () => {
    vi.useFakeTimers();
    const w = await world();
    w.fake.hooks.push(hookOf(isStart, 'hang'));
    const p = caught(
      w.build({ limits: { totalMs: 1_000, detachMs: 500, cleanup: { totalMs: 2_000 } } }),
    );
    await reached(() => w.fake.calls.some(isStart));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(w.fake.calls.some(isDisconnect)).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await reached(() => w.fake.calls.some(isDisconnect));
    await vi.advanceTimersByTimeAsync(2_000);
    const e = (await p) as RetrievalScopeFailure;
    expect(e.code).toBe('retrieval_deadline');
    expect(w.pgContainer().networks).toEqual(w.pgNetworksBefore);
  });

  it('readiness that never comes is retrieval_unready at readyMs, polling in between', async () => {
    vi.useFakeTimers();
    const w = await world();
    w.fake.readyAfterPolls = Infinity;
    const p = caught(w.build({ limits: { readyMs: 1_000, pollMs: 250 } }));
    await reached(() => w.fake.calls.filter(isReady).length === 1);
    await vi.advanceTimersByTimeAsync(250);
    await reached(() => w.fake.calls.filter(isReady).length === 2);
    await vi.advanceTimersByTimeAsync(1_000);
    const e = (await p) as RetrievalScopeFailure;
    expect(e).toBeInstanceOf(RetrievalScopeFailure);
    expect(e.code).toBe('retrieval_unready');
    expect(w.fake.calls.filter(isReady).length).toBeGreaterThan(1);
    const ready = w.fake.calls.find(isReady)!;
    expect(ready.slice(2)).toEqual(['node', '/app/retrieval.mjs', '--ready']);
    expectOnlyPgAndEgress(w);
  });

  it('becomes ready after a few failed probes', async () => {
    vi.useFakeTimers();
    const w = await world();
    w.fake.readyAfterPolls = 3;
    const p = w.build({ limits: { readyMs: 5_000, pollMs: 250 } });
    await reached(() => w.fake.calls.filter(isReady).length === 1);
    await vi.advanceTimersByTimeAsync(1_000);
    const scope = await p;
    expect(w.fake.calls.filter(isReady).length).toBe(3);
    await scope.teardown();
  });

  it('a probe the deadline gave up on cannot outlast readyMs', async () => {
    vi.useFakeTimers();
    const w = await world();
    const hook = hookOf(isReady, 'late');
    w.fake.hooks.push(hook);
    const p = caught(w.build({ limits: { readyMs: 1_000, pollMs: 250 } }));
    await reached(() => w.fake.calls.some(isReady));
    await vi.advanceTimersByTimeAsync(1_000);
    hook.release!();
    const e = (await p) as RetrievalScopeFailure;
    expect(e.code).toBe('retrieval_unready');
  });
});

describe('RetrievalScope teardown', () => {
  it('detaches the PG leg, then removes exactly the container and S by id, never the PG', async () => {
    const w = await world();
    const scope = await w.build();
    const mark = w.fake.calls.length;
    const result = await scope.teardown();
    const calls = w.fake.calls.slice(mark);
    const at = (pred: (a: string[]) => boolean) => calls.findIndex(pred);
    const rmContainer = at((a) => a[0] === 'rm' && a.includes(scope.container.id));
    const disconnect = at(isDisconnect);
    const rmNetwork = at((a) => isNetRm(a) && a[2] === scope.network.id);
    expect(calls[disconnect]).toEqual([
      'network',
      'disconnect',
      '--force',
      scope.network.id,
      w.pg.id,
    ]);
    expect(disconnect).toBeGreaterThanOrEqual(0);
    expect(disconnect).toBeLessThan(rmNetwork);
    expect(rmContainer).toBeGreaterThanOrEqual(0);
    expect(rmContainer).toBeLessThan(rmNetwork);
    const removals = calls.filter((a) => a[0] === 'rm' || isNetRm(a));
    expect(removals).toEqual([
      ['rm', '-f', '-v', scope.container.id],
      ['network', 'rm', scope.network.id],
    ]);
    expect(result.status).toBe('verified-absent');
    expect(result.removed.sort()).toEqual([scope.container.name, scope.network.name].sort());
    expectOnlyPgAndEgress(w);
    expect(w.pgContainer().aliases[scope.network.name]).toBeUndefined();
  });

  it('is the same promise on a second call and issues no further docker call', async () => {
    const w = await world();
    const scope = await w.build();
    const first = scope.teardown();
    expect(scope.teardown()).toBe(first);
    await first;
    const n = w.fake.calls.length;
    expect(await scope.teardown()).toBe(await first);
    expect(w.fake.calls.length).toBe(n);
  });

  it('works when the PG container was already removed', async () => {
    const w = await world();
    const scope = await w.build();
    w.fake.containers = w.fake.containers.filter((c) => c.id !== w.pg.id);
    const result = await scope.teardown();
    expect(result.status).toBe('verified-absent');
    expect(w.fake.containers.map((c) => c.id)).toEqual([w.egress.gateway.id]);
    expect(w.fake.networks.map((n) => n.id).sort()).toEqual(
      [w.egress.network.id, w.egress.upstream.id].sort(),
    );
  });

  it('cannot remove S while the PG leg is attached: a failed detach is reported, not hidden', async () => {
    const w = await world();
    const scope = await w.build();
    w.fake.hooks.push(hookOf(isDisconnect, 'fail'));
    const result = await scope.teardown();
    expect(result.status).toBe('egress_cleanup_unverified');
    expect(result.unverified).toContain(scope.network.name);
    expect(w.fake.networks.some((n) => n.id === scope.network.id)).toBe(true);
    expect(w.fake.containers.some((c) => c.id === scope.container.id)).toBe(false);
  });

  it('a crashing detach is ignored and the removals still run', async () => {
    const w = await world();
    const scope = await w.build();
    w.fake.hooks.push(hookOf(isDisconnect, 'crash'));
    const result = await scope.teardown();
    expect(result.status).toBe('verified-absent');
    expectOnlyPgAndEgress(w);
  });

  it('after a failed build the PG leg is gone, so S is removable', async () => {
    const w = await world();
    w.fake.hooks.push(hookOf(isStart, 'fail'));
    const e = await failure(w);
    expect(e.cleanup.removed.some((n) => n.includes('-rag-store-'))).toBe(true);
    expect(w.fake.calls.some(isDisconnect)).toBe(true);
    expectOnlyPgAndEgress(w);
  });

  it('a build that failed before S existed never issues a disconnect', async () => {
    const w = await world();
    w.fake.hooks.push(hookOf(isRagStore, 'fail'));
    await failure(w);
    expect(w.fake.calls.some(isDisconnect)).toBe(false);
  });
});
