import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWNED_CALL_COMMAND_TIMEOUT_MS } from '../src/benchmark/owned-call.js';
import {
  POSTGRES_CPUS,
  POSTGRES_MEMORY,
  POSTGRES_PIDS_LIMIT,
  POSTGRES_POLL_MS,
  POSTGRES_READY_MS,
  POSTGRES_TMPFS,
  POSTGRES_USER,
  PrivatePostgresFailure,
  startPrivatePostgres,
  type PrivatePostgres,
} from '../src/benchmark/private-postgres.js';
import type { SqlRunner } from '../src/benchmark/private-database.js';
import {
  ResourceJournal,
  cleanupJournalled,
  ownershipLabels,
  resolveIdentity,
  type JournalEntry,
} from '../src/benchmark/resource-owner.js';
import { FakeEgressDocker, type FakeContainer } from './support/benchmark-egress-fake-docker.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);
const IMAGE = `sha256:${randomBytes(32).toString('hex')}`;
const FULL_ID = /^[0-9a-f]{64}$/;
const isRun = (a: string[]) => a[0] === 'run';
const isRm = (a: string[]) => a[0] === 'rm';
const isPorts = (a: string[]) => a[0] === 'inspect' && a[2] === '{{json .NetworkSettings.Ports}}';

interface Runner extends SqlRunner {
  ended: boolean;
  queries: string[];
}

function world(opts: { persist?: (n: number, e: readonly JournalEntry[]) => Promise<void> } = {}) {
  const identity = resolveIdentity(
    { owner: 't867p5-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  const snapshots: JournalEntry[][] = [];
  const journal = new ResourceJournal(identity, async (entries) => {
    snapshots.push(entries.map((e) => ({ ...e })));
    await opts.persist?.(snapshots.length, entries);
  });
  const fake = new FakeEgressDocker();
  fake.addImage(IMAGE);
  const generated: string[] = [];
  const random = (n: number): string => {
    const v = randomBytes(n).toString('hex');
    generated.push(v);
    return v;
  };
  const runners: Runner[] = [];
  const urls: string[] = [];
  const probe = { failConnects: 0, failQuery: false, hangQuery: false, slowQueryMs: 0 };
  const connect = async (url: string): Promise<SqlRunner> => {
    urls.push(url);
    if (probe.failConnects > 0) {
      probe.failConnects -= 1;
      throw new Error('connect refused');
    }
    const r: Runner = {
      ended: false,
      queries: [],
      unsafe: async (text) => {
        r.queries.push(text);
        if (probe.failQuery) throw new Error('not ready');
        if (probe.hangQuery) await new Promise<void>(() => undefined);
        if (probe.slowQueryMs > 0) {
          await new Promise<void>((done) => setTimeout(done, probe.slowQueryMs));
        }
        return [{ '?column?': 1 }];
      },
      end: async () => {
        r.ended = true;
      },
    };
    runners.push(r);
    return r;
  };
  const start = (extra: Record<string, unknown> = {}): Promise<PrivatePostgres> =>
    startPrivatePostgres({
      docker: fake.port,
      journal,
      image: IMAGE,
      random,
      connect,
      ...extra,
    });
  return { identity, journal, fake, snapshots, generated, runners, urls, probe, start };
}
type World = ReturnType<typeof world>;

async function refusal(w: World, extra: Record<string, unknown> = {}, ms = 0) {
  const p = w.start(extra).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
  const e = await p;
  expect(e).toBeInstanceOf(PrivatePostgresFailure);
  return e as PrivatePostgresFailure;
}

const secrets = (w: World): string[] => [w.generated[1]!, ...w.urls];
function expectNoLeak(w: World, failure?: PrivatePostgresFailure) {
  const password = w.generated[1];
  if (password === undefined) return;
  const text = [
    ...w.fake.calls.flat(),
    failure?.message ?? '',
    failure ? JSON.stringify(failure) : '',
    failure ? JSON.stringify(failure.cleanup) : '',
  ].join('\n');
  for (const s of secrets(w)) expect(text).not.toContain(s);
}

describe('startPrivatePostgres happy path', () => {
  it('issues exactly this docker sequence, the password only in opts.env', async () => {
    const w = world();
    const pg = await w.start();
    const [name, password] = [
      `${w.identity.installId}-postgres-${w.generated[0]}`,
      w.generated[1]!,
    ];
    expect(w.generated).toHaveLength(2);
    expect([w.generated[0]!.length, password.length]).toEqual([32, 48]);
    const labels = Object.entries(ownershipLabels(w.identity, 'postgres')).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    const c = w.fake.containers[0]!;
    expect(w.fake.calls).toEqual([
      ['image', 'inspect', IMAGE, '--format', '{{.Id}}'],
      ['image', 'inspect', IMAGE, '--format', '{{json .Config.Volumes}}'],
      [
        'run',
        '-d',
        '--pull',
        'never',
        '--name',
        name,
        ...labels,
        '--read-only',
        '--user',
        '999:999',
        '--memory',
        '1g',
        '--cpus',
        '1',
        '--pids-limit',
        '256',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges:true',
        '--tmpfs',
        '/var/lib/postgresql:rw,nosuid,nodev,noexec,size=384m,uid=999,gid=999,mode=0700',
        '--tmpfs',
        '/var/run/postgresql:rw,nosuid,nodev,noexec,size=16m,uid=999,gid=999',
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,noexec,size=64m',
        '-p',
        '127.0.0.1::5432',
        '-e',
        'POSTGRES_PASSWORD',
        IMAGE,
        'postgres',
        '-c',
        'fsync=off',
        '-c',
        'synchronous_commit=off',
        '-c',
        'full_page_writes=off',
        '-c',
        'shared_buffers=64MB',
        '-c',
        'max_connections=50',
      ],
      ['inspect', '--format', '{{json .NetworkSettings.Ports}}', c.id],
    ]);
    expect(w.fake.callOpts[2]?.env).toEqual({ POSTGRES_PASSWORD: password });
    for (const i of [0, 1, 3]) expect(w.fake.callOpts[i]?.env).toBeUndefined();
    expect(c.envValues).toEqual({ POSTGRES_PASSWORD: password });
    expect(pg).toMatchObject({ id: c.id, name, port: c.hostPort });
    expect(pg.endpoint).toEqual({ host: '127.0.0.1', port: c.hostPort });
    expect(pg.adminUrl).toBe(`postgres://postgres:${password}@127.0.0.1:${c.hostPort}/postgres`);
    expect(w.urls).toEqual([pg.adminUrl]);
    expect(w.runners.map((r) => [r.queries, r.ended])).toEqual([[['SELECT 1'], true]]);
    expectNoLeak(w);
    expect(w.fake.calls.flat().join('\n')).not.toContain(password);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('journals the intent before the run call and the created id after it', async () => {
    const w = world();
    let atRun: { entry?: JournalEntry; persisted?: JournalEntry } | undefined;
    w.fake.onCall = (args) => {
      if (!isRun(args)) return;
      const name = args[args.indexOf('--name') + 1];
      atRun = {
        entry: w.journal.entries().find((e) => e.name === name),
        persisted: w.snapshots.at(-1)?.find((e) => e.name === name),
      };
    };
    const pg = await w.start();
    expect(atRun?.entry).toMatchObject({ kind: 'container', role: 'postgres', status: 'intended' });
    expect(atRun?.persisted).toMatchObject({ status: 'intended' });
    expect(atRun?.persisted?.id).toBeUndefined();
    expect(w.journal.entries()).toEqual([
      { kind: 'container', name: pg.name, role: 'postgres', status: 'created', id: pg.id },
    ]);
    expect(pg.id).toMatch(FULL_ID);
  });

  it('tears down by exact id, once, and owns only its own entry', async () => {
    const w = world();
    const foreignName = `${w.identity.installId}-foreign-x`;
    await w.journal.intend('container', foreignName, 'foreign');
    const labels = Object.entries(ownershipLabels(w.identity, 'foreign')).flatMap(([k, v]) => [
      '--label',
      `${k}=${v}`,
    ]);
    const made = await w.fake.port(['create', '--name', foreignName, ...labels, 'img']);
    await w.journal.created(foreignName, made.stdout.trim());

    const pg = await w.start();
    const before = w.fake.calls.length;
    const first = pg.teardown();
    expect(pg.teardown()).toBe(first);
    const result = await first;
    expect(result).toEqual({ status: 'verified-absent', removed: [pg.name], unverified: [] });
    expect(w.fake.calls.slice(before).filter(isRm)).toEqual([['rm', '-f', '-v', pg.id]]);
    expect(w.fake.containers.map((c) => c.name)).toEqual([foreignName]);
    expect(w.journal.entries().find((e) => e.name === foreignName)?.status).toBe('created');
    const after = w.fake.calls.length;
    await pg.teardown();
    expect(w.fake.calls).toHaveLength(after);
  });

  it('retries readiness after N failed connects and ends every probe runner', async () => {
    const w = world();
    w.probe.failConnects = 2;
    const sleeps: number[] = [];
    const pg = await w.start({
      limits: {
        pollMs: 9,
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
      },
    });
    expect(sleeps).toEqual([9, 9]);
    expect(w.urls).toHaveLength(3);
    expect(w.runners).toHaveLength(1);
    expect(w.runners.every((r) => r.ended)).toBe(true);
    expect(pg.id).toMatch(FULL_ID);
  });

  it('retries when the query fails and ends that runner too', async () => {
    const w = world();
    w.probe.failQuery = true;
    const p = w.start({ limits: { pollMs: 250 } });
    await vi.advanceTimersByTimeAsync(500);
    expect(w.runners.length).toBeGreaterThanOrEqual(2);
    w.probe.failQuery = false;
    await vi.advanceTimersByTimeAsync(250);
    await p;
    expect(w.runners.every((r) => r.ended)).toBe(true);
  });
});

describe('startPrivatePostgres refusals before any create', () => {
  const rows: Array<[string, (w: World) => void, string, string]> = [
    ['an unpinned reference', () => undefined, 'postgres_image_unpinned', 'pgvector/pgvector:pg18'],
    ['a short digest', () => undefined, 'postgres_image_unpinned', 'sha256:abc'],
    [
      'an upper-case digest',
      () => undefined,
      'postgres_image_unpinned',
      `sha256:${'A'.repeat(64)}`,
    ],
    [
      'an image docker does not have',
      () => undefined,
      'postgres_image_missing',
      `sha256:${'b'.repeat(64)}`,
    ],
    [
      'an image that reports another id',
      (w) => w.fake.addImage(IMAGE, `sha256:${'c'.repeat(64)}`),
      'postgres_image_unpinned',
      IMAGE,
    ],
    [
      'an image with a volume no tmpfs covers',
      (w) => {
        w.fake.imageVolumes = { '/var/lib/postgresql': {}, '/data': {} };
      },
      'postgres_image_volumes',
      IMAGE,
    ],
    [
      'an image whose volumes are not an object',
      (w) => {
        w.fake.imageVolumes = [] as unknown as Record<string, unknown>;
      },
      'postgres_image_volumes',
      IMAGE,
    ],
  ];
  it.each(rows)('refuses %s and creates and journals nothing', async (_l, arrange, code, image) => {
    const w = world();
    arrange(w);
    const f = await refusal(w, { image });
    expect(f.code).toBe(code);
    expect(f.proofDetail).toBe('store_unreachable');
    expect(f.cleanup).toEqual({ status: 'verified-absent', removed: [], unverified: [] });
    expect(w.fake.calls.some(isRun)).toBe(false);
    expect(w.fake.created).toEqual([]);
    expect(w.journal.entries()).toEqual([]);
    expect(w.snapshots).toEqual([]);
    expectNoLeak(w, f);
  });

  it('makes no docker call at all for an unpinned image', async () => {
    const w = world();
    await refusal(w, { image: 'latest' });
    expect(w.fake.calls).toEqual([]);
  });

  it('accepts an image with no declared volume and one that declares a tmpfs target', async () => {
    for (const volumes of [null, { '/var/lib/postgresql': {} }, { '/tmp': {} }]) {
      const w = world();
      w.fake.imageVolumes = volumes;
      await expect(w.start()).resolves.toMatchObject({ id: expect.stringMatching(FULL_ID) });
    }
  });
});

describe('startPrivatePostgres binding refusals', () => {
  const rows: Array<[string, (c: FakeContainer) => unknown]> = [
    [
      'two bindings',
      () => ({
        '5432/tcp': [
          { HostIp: '127.0.0.1', HostPort: '41000' },
          { HostIp: '127.0.0.1', HostPort: '41001' },
        ],
      }),
    ],
    ['a binding on 0.0.0.0', () => ({ '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '41000' }] })],
    ['a binding with no host ip', () => ({ '5432/tcp': [{ HostPort: '41000' }] })],
    ['no binding', () => ({})],
    ['a null binding', () => ({ '5432/tcp': null })],
    ['a non-integer host port', () => ({ '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: 'x' }] })],
  ];
  it.each(rows)('refuses %s, removing the container by exact id', async (_l, ports) => {
    const w = world();
    w.fake.portsOf = ports;
    const f = await refusal(w);
    expect(f.code).toBe('postgres_binding');
    expect(f.cleanup.status).toBe('verified-absent');
    const id = w.fake.created[0]!.id;
    expect(w.fake.calls.filter(isRm)).toEqual([['rm', '-f', '-v', id]]);
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.journal.entries()[0]).toMatchObject({ status: 'removed', id });
    expect(w.urls).toEqual([]);
    expectNoLeak(w, f);
  });

  it('refuses a run that did not print a container id and removes by name', async () => {
    const w = world();
    w.fake.rewrite = (a, r) => (isRun(a) ? { ...r, stdout: 'not an id\n' } : r);
    const f = await refusal(w);
    expect(f.code).toBe('postgres_start_failed');
    expect(w.fake.isEmpty()).toBe(true);
    expect(w.fake.calls.filter(isRm)[0]![3]).toMatch(FULL_ID);
  });

  it('refuses a failed run', async () => {
    const w = world();
    w.fake.hooks.push({ match: isRun, action: 'fail' });
    const f = await refusal(w);
    expect(f.code).toBe('postgres_start_failed');
    expect(w.fake.isEmpty()).toBe(true);
  });
});

describe('startPrivatePostgres readiness expiry', () => {
  it('fails postgres_unready after readyMs and ends every probe runner', async () => {
    const w = world();
    w.probe.failQuery = true;
    const f = await refusal(w, { limits: { readyMs: 1_000, pollMs: 250 } }, 1_250);
    expect(f.code).toBe('postgres_unready');
    expect(w.runners.length).toBeGreaterThanOrEqual(4);
    expect(w.runners.every((r) => r.ended)).toBe(true);
    expect(w.fake.isEmpty()).toBe(true);
    expect(f.cleanup.status).toBe('verified-absent');
    expect(vi.getTimerCount()).toBe(0);
    expectNoLeak(w, f);
  });

  it('fails postgres_unready at readyMs when a probe query never settles', async () => {
    const w = world();
    w.probe.hangQuery = true;
    const p = refusal(w, { limits: { readyMs: 1_000, pollMs: 250 } });
    for (let i = 0; i < 1000 && w.runners.length === 0; i += 1) await flush();
    expect(w.runners).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const f = await p;
    expect(f.code).toBe('postgres_unready');
    expect(w.fake.isEmpty()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails postgres_unready at readyMs when a probe succeeds only after it', async () => {
    const w = world();
    w.probe.slowQueryMs = 5_000;
    const p = refusal(w, { limits: { readyMs: 1_000, pollMs: 250 } });
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    const f = await p;
    expect(f.code).toBe('postgres_unready');
    expect(w.fake.isEmpty()).toBe(true);
    // the late probe still ends its runner once it settles
    await vi.advanceTimersByTimeAsync(5_000);
    expect(w.runners.every((r) => r.ended)).toBe(true);
    expect(w.runners.length).toBeGreaterThanOrEqual(1);
  });

  it('fails postgres_unready when connects never succeed', async () => {
    const w = world();
    w.probe.failConnects = Infinity;
    const f = await refusal(w, { limits: { readyMs: 600, pollMs: 250 } }, 1_000);
    expect(f.code).toBe('postgres_unready');
    expect(w.urls.length).toBeGreaterThanOrEqual(3);
    expect(w.fake.isEmpty()).toBe(true);
  });
});

/** Make every rm fail so the in-process teardown cannot prove removal; the journal replay must. */
function blockRemoval(w: World): void {
  for (let n = 1; n <= 8; n += 1) w.fake.hooks.push({ match: isRm, nth: n, action: 'fail' });
}

describe('startPrivatePostgres crash points', () => {
  interface Scenario {
    name: string;
    world: () => World;
    arrange?: (w: World) => void;
    ms: number;
    code: string;
    reached?: (w: World) => boolean;
  }
  const hang = () => new Promise<void>(() => undefined);
  const scenarios: Scenario[] = [
    {
      name: 'the intent persist rejects',
      world: () =>
        world({
          persist: async () => {
            throw new Error('disk full');
          },
        }),
      ms: 0,
      code: 'postgres_start_failed',
    },
    {
      name: 'run crashes after taking effect',
      world: () => world(),
      arrange: (w) => w.fake.hooks.push({ match: isRun, action: 'crash' }),
      ms: 0,
      code: 'postgres_start_failed',
    },
    {
      name: 'the created write never settles',
      world: () => world({ persist: (n) => (n === 2 ? hang() : Promise.resolve()) }),
      ms: 5_000,
      code: 'postgres_deadline',
      reached: (w) => w.snapshots.length === 2,
    },
    {
      name: 'the port inspect crashes',
      world: () => world(),
      arrange: (w) => w.fake.hooks.push({ match: isPorts, action: 'crash' }),
      ms: 0,
      code: 'postgres_start_failed',
    },
    {
      name: 'the connect hangs',
      world: () => world(),
      arrange: (w) => {
        w.probe.failConnects = 0;
      },
      ms: 5_000,
      code: 'postgres_deadline',
    },
  ];

  for (const s of scenarios) {
    const limits = { totalMs: 5_000, cleanup: { commandTimeoutMs: 1_000, totalMs: 2_000 } };
    const go = async (w: World) => {
      s.arrange?.(w);
      let connectsSeen = 0;
      const extra: Record<string, unknown> = { limits };
      if (s.name === 'the connect hangs') {
        extra.connect = (url: string) => {
          connectsSeen += 1;
          w.urls.push(url);
          return new Promise(() => undefined);
        };
      }
      const p = w.start(extra).then(
        () => undefined,
        (e: unknown) => e,
      );
      await flush();
      if (s.reached) expect(s.reached(w)).toBe(true);
      if (s.name === 'the connect hangs') expect(connectsSeen).toBe(1);
      await vi.advanceTimersByTimeAsync(s.ms);
      await vi.advanceTimersByTimeAsync(limits.cleanup.totalMs);
      const e = await p;
      expect(e).toBeInstanceOf(PrivatePostgresFailure);
      return e as PrivatePostgresFailure;
    };

    it(`leaves docker empty when ${s.name}`, async () => {
      const w = s.world();
      const f = await go(w);
      expect(f.code).toBe(s.code);
      expect(w.fake.isEmpty()).toBe(true);
      expectNoLeak(w, f);
      expect(vi.getTimerCount()).toBe(0);
    });

    it(`replays the persisted journal to an empty docker when ${s.name}`, async () => {
      const w = s.world();
      blockRemoval(w);
      const f = await go(w);
      expect(f.code).toBe(s.code);
      w.fake.hooks = [];
      const snapshot = w.snapshots.filter((x) => x.length > 0).at(-1);
      if (w.fake.containers.length === 0) {
        // nothing took effect (the intent persist rejected): nothing to replay
        expect(w.fake.isEmpty()).toBe(true);
        return;
      }
      expect(snapshot).toBeDefined();
      const restored = ResourceJournal.restore(w.identity, snapshot);
      const id = w.fake.containers[0]!.id;
      const before = w.fake.calls.length;
      const report = await cleanupJournalled(restored, w.fake.port);
      expect(report.unverified).toEqual([]);
      expect(w.fake.calls.slice(before).filter(isRm)).toEqual([['rm', '-f', '-v', id]]);
      expect(id).toMatch(FULL_ID);
      expect(w.fake.isEmpty()).toBe(true);
    });
  }

  it('settles a never-settling journal write at its deadline, the awaited write reached first', async () => {
    let writes = 0;
    const w = world({
      persist: () => {
        writes += 1;
        return hang();
      },
    });
    const p = w.start({ limits: { totalMs: 5_000, cleanup: { totalMs: 2_000 } } }).then(
      () => undefined,
      (e: unknown) => e,
    );
    await flush();
    expect(writes).toBe(1);
    expect(w.fake.calls.some(isRun)).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const f = (await p) as PrivatePostgresFailure;
    expect(f).toBeInstanceOf(PrivatePostgresFailure);
    expect(f.code).toBe('postgres_deadline');
    expect(w.fake.calls.some(isRun)).toBe(false);
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('settles a never-settling docker call at the command timeout', async () => {
    const w = world();
    w.fake.hooks.push({ match: isRun, action: 'hang' });
    const p = w.start({ limits: { commandTimeoutMs: 1_000, cleanup: { totalMs: 2_000 } } }).then(
      () => undefined,
      (e: unknown) => e,
    );
    await flush();
    expect(w.fake.calls.some(isRun)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    const f = (await p) as PrivatePostgresFailure;
    expect(f.code).toBe('postgres_start_failed');
    // the call that never settled is waited for until the cleanup deadline, then reported, never swallowed
    expect(f.cleanup.status).toBe('egress_cleanup_unverified');
  });

  it('waits for a late run before the teardown lists, then removes that container by id', async () => {
    const w = world();
    const hook = { match: isRun, action: 'late' as const } as {
      match: typeof isRun;
      action: 'late';
      release?: () => void;
    };
    w.fake.hooks.push(hook);
    const p = w.start({ limits: { commandTimeoutMs: 1_000, cleanup: { totalMs: 10_000 } } }).then(
      () => undefined,
      (e: unknown) => e,
    );
    await flush();
    expect(w.fake.calls.some(isRun)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(w.fake.containers).toHaveLength(0);
    expect(w.fake.calls.some((a) => a[0] === 'ps')).toBe(false);
    hook.release!();
    const f = (await p) as PrivatePostgresFailure;
    expect(f.code).toBe('postgres_start_failed');
    expect(f.cleanup.status).toBe('verified-absent');
    const id = w.fake.created[0]!.id;
    expect(w.fake.calls.filter(isRm)).toEqual([['rm', '-f', '-v', id]]);
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('ends a probe runner whose connect settles after the stage was abandoned', async () => {
    const w = world();
    let finish!: (r: SqlRunner) => void;
    const late: Runner = {
      ended: false,
      queries: [],
      unsafe: async (t) => {
        late.queries.push(t);
        return [];
      },
      end: async () => {
        late.ended = true;
      },
    };
    const p = w
      .start({
        limits: { totalMs: 3_000, cleanup: { totalMs: 2_000 } },
        connect: () => new Promise<SqlRunner>((r) => (finish = r)),
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    await flush();
    expect(finish).toBeDefined();
    await vi.advanceTimersByTimeAsync(3_000);
    const f = (await p) as PrivatePostgresFailure;
    expect(f.code).toBe('postgres_deadline');
    expect(late.ended).toBe(false);
    finish(late);
    await flush();
    expect(late.ended).toBe(true);
  });

  it('honours an aborted signal as postgres_deadline and removes what exists', async () => {
    const w = world();
    const ac = new AbortController();
    w.fake.onCall = (args) => {
      if (isPorts(args)) ac.abort();
    };
    const f = await refusal(w, { signal: ac.signal });
    expect(f.code).toBe('postgres_deadline');
    expect(w.fake.isEmpty()).toBe(true);
  });

  it('a hanging rm ends egress_cleanup_unverified within the cleanup limits and still settles', async () => {
    const w = world();
    w.fake.portsOf = () => ({});
    w.fake.hooks.push({ match: isRm, action: 'hang' });
    const p = w.start({ limits: { cleanup: { commandTimeoutMs: 1_000, totalMs: 5_000 } } }).then(
      () => undefined,
      (e: unknown) => e,
    );
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    const f = (await p) as PrivatePostgresFailure;
    expect(f.code).toBe('postgres_binding');
    expect(f.cleanup.status).toBe('egress_cleanup_unverified');
    expect(f.cleanup.unverified).toHaveLength(1);
  });
});

describe('startPrivatePostgres production constants', () => {
  it('pins every measured value in one place', () => {
    expect(POSTGRES_USER).toBe('999:999');
    expect(POSTGRES_MEMORY).toBe('1g');
    expect(POSTGRES_CPUS).toBe('1');
    expect(POSTGRES_PIDS_LIMIT).toBe('256');
    expect(POSTGRES_TMPFS).toEqual([
      '/var/lib/postgresql:rw,nosuid,nodev,noexec,size=384m,uid=999,gid=999,mode=0700',
      '/var/run/postgresql:rw,nosuid,nodev,noexec,size=16m,uid=999,gid=999',
      '/tmp:rw,nosuid,nodev,noexec,size=64m',
    ]);
    expect(POSTGRES_READY_MS).toBe(30_000);
    expect(POSTGRES_POLL_MS).toBe(250);
    expect(OWNED_CALL_COMMAND_TIMEOUT_MS).toBe(30_000);
  });
});
