import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '@haive/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEgressScope, type EgressTeardown } from '../src/benchmark/egress-scope.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import { recoverExperimentResources } from '../src/benchmark/observation-recovery.js';
import {
  JOURNAL_FILE,
  scratchName,
  withObservationScope,
} from '../src/benchmark/observation-scope.js';
import { OWNED_CALL_COMMAND_TIMEOUT_MS } from '../src/benchmark/owned-call.js';
import { privateDatabaseNames } from '../src/benchmark/private-database.js';
import { startPrivatePostgres } from '../src/benchmark/private-postgres.js';
import { RETRIEVAL_ALIAS } from '../src/benchmark/retrieval-config.js';
import {
  RETRIEVAL_SCOPE_CODES,
  RetrievalScopeFailure,
  buildRetrievalScope,
  type RetrievalScope,
} from '../src/benchmark/retrieval-scope.js';
import {
  ResourceJournal,
  cleanupJournalled,
  containerReservations,
  ownershipLabels,
  resolveIdentity,
  type DockerPort,
  type JournalEntry,
} from '../src/benchmark/resource-owner.js';
import {
  OWNED_CLEANUP_TIMEOUT_MS,
  OWNED_LOCAL_DEADLINE_MS,
} from '../src/sandbox/owned-container.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import { FakeEgressDocker, type FakeHook } from './support/benchmark-egress-fake-docker.js';

const realTick = (
  (tick) => () =>
    new Promise<void>((done) => tick(done))
)(setImmediate);

const hex = (n: number) => randomBytes(n).toString('hex');
const LIVE = 'live_a';
const RAG_IMAGE = `sha256:${hex(32)}`;
const PG_IMAGE = `sha256:${hex(32)}`;
const GW_IMAGE = `sha256:${hex(32)}`;
const SETTINGS = { lexicalOnly: true, topK: 5 } as never;

/** The retrieval scope keeps its own detach window private, so the tests set it from an exported limit. */
const DETACH_MS = OWNED_CALL_COMMAND_TIMEOUT_MS;
/** The whole call, the detach wait, one cleanup command, then the cleanup's own total. */
const BUILD_BOUND_MS =
  OWNED_LOCAL_DEADLINE_MS + DETACH_MS + OWNED_CLEANUP_TIMEOUT_MS + OWNED_LOCAL_DEADLINE_MS;
const TEARDOWN_BOUND_MS = DETACH_MS + OWNED_CLEANUP_TIMEOUT_MS + OWNED_LOCAL_DEADLINE_MS;
const STEP_MS = 1_000;

const isNetCreate = (a: string[]) => a[0] === 'network' && a[1] === 'create';
const isNetRm = (a: string[]) => a[0] === 'network' && a[1] === 'rm';
const isConnect = (a: string[]) => a[0] === 'network' && a[1] === 'connect';
const isAliasConnect = (a: string[]) => isConnect(a) && a[2] === '--alias';
const isDisconnect = (a: string[]) => a[0] === 'network' && a[1] === 'disconnect';
const isRm = (a: string[]) => a[0] === 'rm';
const isRagCreate = (a: string[]) => a[0] === 'create' && a[a.length - 1] === RAG_IMAGE;
const isStart = (a: string[]) => a[0] === 'start';
const isReady = (a: string[]) => a[0] === 'exec' && a.includes('--ready');
const isRunning = (a: string[]) =>
  a[0] === 'inspect' && a[1] === '--format' && a[2] === '{{.State.Running}}';
const isRagStore = (a: string[]) => isNetCreate(a) && a[a.length - 1]!.includes('-rag-store-');
const isImage = (a: string[]) => a[0] === 'image' && a[1] === 'inspect' && a[2] === RAG_IMAGE;
const hook = (match: FakeHook['match'], action: FakeHook['action'], nth = 1): FakeHook => ({
  match,
  action,
  nth,
});

// ---------------------------------------------------------------------------------------------
// Output capture and the unhandled-rejection watch: every test runs under both.
// ---------------------------------------------------------------------------------------------

const captured: string[] = [];
const safeJson = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
};
const spies: Array<{ mockRestore(): void }> = [];

function watchUnhandled(source: NodeJS.EventEmitter) {
  const seen: unknown[] = [];
  const on = (reason: unknown) => void seen.push(reason);
  source.on('unhandledRejection', on);
  return { seen, stop: () => void source.off('unhandledRejection', on) };
}
let unhandled: ReturnType<typeof watchUnhandled>;

beforeEach(() => {
  captured.length = 0;
  const sink = (...args: unknown[]) => {
    captured.push(args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' '));
  };
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spies.push(vi.spyOn(console, m).mockImplementation(sink));
  }
  const write = ((chunk: unknown) => {
    captured.push(String(chunk));
    return true;
  }) as never;
  spies.push(vi.spyOn(process.stdout, 'write').mockImplementation(write));
  spies.push(vi.spyOn(process.stderr, 'write').mockImplementation(write));
  // pino writes to its own descriptor, past process.stdout, so the shared logger is spied by level.
  const spyLogger = (l: typeof logger): void => {
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
      spies.push(vi.spyOn(l, level).mockImplementation(sink as never));
    }
    const child = l.child.bind(l);
    spies.push(
      vi.spyOn(l, 'child').mockImplementation(((...a: Parameters<typeof child>) => {
        const made = child(...a);
        spyLogger(made as unknown as typeof logger);
        return made;
      }) as never),
    );
  };
  spyLogger(logger);
  unhandled = watchUnhandled(process);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const s of spies.splice(0)) s.mockRestore();
  await realTick();
  unhandled.stop();
  removeTempDirs();
  expect(unhandled.seen).toEqual([]);
});

// ---------------------------------------------------------------------------------------------
// The world: a real egress scope and a real private PG over one fake daemon.
// ---------------------------------------------------------------------------------------------

async function world() {
  const identity = resolveIdentity(
    { owner: 't867p6-harness', experiment: randomUUID(), observation: randomUUID() },
    LIVE,
  );
  const state: {
    gate?: (entries: readonly JournalEntry[]) => Promise<void> | undefined;
    persisted: JournalEntry[][];
  } = { persisted: [] };
  const journal = new ResourceJournal(identity, async (entries) => {
    state.persisted.push(entries.map((e) => ({ ...e })));
    await state.gate?.(entries);
  });
  const fake = new FakeEgressDocker();
  for (const image of [RAG_IMAGE, PG_IMAGE, GW_IMAGE]) fake.addImage(image);
  const egress = await buildEgressScope({
    docker: fake.port,
    journal,
    containers: containerReservations(journal),
    gatewayImageId: GW_IMAGE,
    config: 'http_port 3128\n',
    extraNoProxy: [RETRIEVAL_ALIAS],
  });
  const pg = await startPrivatePostgres({
    docker: fake.port,
    journal,
    image: PG_IMAGE,
    connect: async () => ({ unsafe: async () => [{ x: 1 }], end: async () => undefined }),
  });
  // The PG sits on a network of its own as well, so "still attached to its own networks" is not vacuous.
  const own = `${identity.installId}-pgnet-${hex(8)}`;
  await fake.port(['network', 'create', '--internal', own]);
  await fake.port(['network', 'connect', own, pg.id]);
  const password = hex(12);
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
        password,
        storeUrl: (a: { host: string; port: number }) =>
          `postgres://reader@${a.host}:${a.port}/bench`,
      }),
      repositoryId,
      settings: SETTINGS,
      taskId,
      random,
      ...extra,
    } as never);
  const pgContainer = () => fake.containers.find((c) => c.id === pg.id);
  return {
    identity,
    journal,
    fake,
    egress,
    pg,
    state,
    password,
    generated,
    build,
    pgContainer,
    pgNetworksBefore: [...pgContainer()!.networks],
    base: fake.calls.length,
    createdBase: fake.created.length,
    knownNames: new Set(journal.entries().map((e) => e.name)),
    signingKey: () => generated.find((v) => v.length === 64) ?? '',
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** The objects this build created (since the world was set up) that the fake still lists. */
function leftover(w: World): Array<{ kind: string; id: string; name: string }> {
  return w.fake.created
    .slice(w.createdBase)
    .filter((c) =>
      c.kind === 'container'
        ? w.fake.containers.some((x) => x.id === c.id)
        : c.kind === 'network'
          ? w.fake.networks.some((x) => x.id === c.id)
          : false,
    );
}

function baseline(w: World): string[] {
  const v: string[] = [];
  const containers = new Set(w.fake.containers.map((c) => c.id));
  const networks = new Set(w.fake.networks.map((n) => n.id));
  if (!containers.has(w.pg.id)) v.push('pg-missing');
  if (!containers.has(w.egress.gateway.id)) v.push('gateway-missing');
  if (!networks.has(w.egress.network.id)) v.push('n-missing');
  if (!networks.has(w.egress.upstream.id)) v.push('upstream-missing');
  const now = w.pgContainer()?.networks;
  if (now !== undefined && JSON.stringify(now) !== JSON.stringify(w.pgNetworksBefore)) {
    v.push('pg-networks-changed');
  }
  return v;
}

/** What the result says about the objects: gone ones are removed, held ones are named unverified. */
function honesty(w: World, cleanup: EgressTeardown): string[] {
  const v: string[] = [];
  const present = new Set(leftover(w).map((o) => o.name));
  for (const c of w.fake.created.slice(w.createdBase)) {
    if (c.kind === 'volume') continue;
    if (present.has(c.name)) {
      if (!cleanup.unverified.includes(c.name) || cleanup.removed.includes(c.name)) {
        v.push(`dishonest-held:${c.kind}`);
      }
    } else if (cleanup.unverified.includes(c.name)) {
      v.push(`dishonest-gone:${c.kind}`);
    }
  }
  return v;
}

function leaks(w: World, error: unknown, more: Array<[string, string]> = []): string[] {
  const secrets: Array<[string, string]> = [
    ['password', w.password],
    ['signingKey', w.signingKey()],
    ...more,
  ];
  const stack = error instanceof Error ? (error.stack ?? '') : '';
  const places: Array<[string, string]> = [
    ['String(error)', String(error)],
    ['JSON.stringify(error)', safeJson(error)],
    ['error.stack', stack],
    ['output', captured.join('\n')],
    ['journal', safeJson(w.state.persisted) + safeJson(w.journal.entries())],
    ['argv', safeJson(w.fake.calls)],
  ];
  const found: string[] = [];
  for (const [where, text] of places) {
    for (const [what, secret] of secrets) {
      if (secret !== '' && text.includes(secret)) found.push(`leak:${what} in ${where}`);
    }
  }
  return found;
}

interface Tracked<T> {
  done: boolean;
  result?: { ok: true; value: T } | { ok: false; error: unknown };
  promise: Promise<unknown>;
}
function track<T>(p: Promise<T>): Tracked<T> {
  const t = { done: false } as Tracked<T>;
  t.promise = p.then(
    (value) => {
      t.done = true;
      t.result = { ok: true, value };
    },
    (error: unknown) => {
      t.done = true;
      t.result = { ok: false, error };
    },
  );
  return t;
}
/** Advances the fake clock until `t` settles or the bound passes; returns the fake time spent. */
async function advanceUntil(t: Tracked<unknown>, boundMs: number): Promise<number> {
  const t0 = Date.now();
  while (!t.done && Date.now() - t0 <= boundMs + STEP_MS) {
    await vi.advanceTimersByTimeAsync(STEP_MS);
  }
  return Date.now() - t0;
}
const reachedAfter = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !cond(); i += 1) await vi.advanceTimersByTimeAsync(0);
  expect(cond()).toBe(true);
};
const heldAfter = (w: World, match: (a: string[]) => boolean, nth = 1) =>
  w.fake.calls.slice(w.base).filter(match).length >= nth;

// ---------------------------------------------------------------------------------------------
// A. The never-settling matrix.
// ---------------------------------------------------------------------------------------------

interface Point {
  name: string;
  arm(w: World): Record<string, unknown> | void;
  reached(w: World): boolean;
}
const dockerPoint = (
  name: string,
  match: (w: World) => (a: string[]) => boolean,
  nth = 1,
): Point => ({
  name,
  arm: (w) => void w.fake.hooks.push(hook(match(w), 'hang', nth)),
  reached: (w) => heldAfter(w, match(w), nth),
});
const journalPoint = (name: string, status: JournalEntry['status']): Point => ({
  name,
  arm: (w) =>
    void (w.state.gate = (entries) => {
      const r = entries.find((e) => e.kind === 'container' && e.name.includes('-retrieval-'));
      if (r?.status !== status) return undefined;
      flags.set(w, true);
      return new Promise<void>(() => undefined);
    }),
  reached: (w) => flags.get(w) === true,
});
const flags = new WeakMap<World, boolean>();
const ragNetworkId = (w: World) => w.fake.networks.find((n) => n.name.includes('-rag-store-'))?.id;

const POINTS: Point[] = [
  dockerPoint('image inspect', () => isImage),
  {
    name: 'provision()',
    arm: (w) => ({
      provision: () => {
        flags.set(w, true);
        return new Promise<never>(() => undefined);
      },
    }),
    reached: (w) => flags.get(w) === true,
  },
  dockerPoint('S network create', () => isRagStore),
  journalPoint('journal intend of the container', 'intended'),
  dockerPoint('create', () => isRagCreate),
  journalPoint('journal created', 'created'),
  dockerPoint('network connect (retrieval to S)', () => isConnect, 1),
  dockerPoint('network connect --alias (PG to S)', () => isConnect, 2),
  dockerPoint('start', () => isStart),
  dockerPoint('readiness exec', () => isReady),
  dockerPoint('readiness inspect', () => isRunning),
  dockerPoint(
    'final network inspect',
    (w) => (a) => a[0] === 'network' && a[1] === 'inspect' && a[2] === ragNetworkId(w),
  ),
  dockerPoint(
    'final container inspect',
    (w) => (a) => a[0] === 'inspect' && a[1] === '--type' && a[3] !== w.pg.id,
  ),
  dockerPoint(
    'final PG inspect',
    (w) => (a) => a[0] === 'inspect' && a[1] === '--type' && a[3] === w.pg.id,
  ),
];

/** A hang after which this build's objects can exist: the cleanup waits for the call, so it is honest and recoverable. */
const RECOVERABLE = new Set([
  'create',
  'network connect (retrieval to S)',
  'network connect --alias (PG to S)',
  'start',
  'readiness exec',
  'readiness inspect',
  'final network inspect',
  'final container inspect',
  'final PG inspect',
]);

/** Honest: unverified, nothing claimed removed is present, and every held entry of this build is named. */
function heldContract(w: World, c: EgressTeardown): string[] {
  const v: string[] = [];
  if (c.status !== 'egress_cleanup_unverified') v.push('status-not-unverified');
  const present = new Set([...w.fake.containers, ...w.fake.networks].map((x) => x.name));
  if (c.removed.some((n) => present.has(n))) v.push('removed-but-present');
  const want = w.journal
    .entries()
    .filter((e) => !w.knownNames.has(e.name) && e.status !== 'removed')
    .map((e) => e.name)
    .sort();
  if (JSON.stringify([...c.unverified].sort()) !== JSON.stringify(want)) {
    v.push('unverified-set-mismatch');
  }
  return v;
}

/** Recoverable: the journal cleanup over this build's entries empties the daemon by exact id; a second run is a no-op. */
async function recoverBuild(w: World, docker: DockerPort): Promise<string[]> {
  const v: string[] = [];
  const mine = w.journal.entries().filter((e) => !w.knownNames.has(e.name));
  const ids = new Set(w.fake.created.slice(w.createdBase).map((c) => c.id));
  const mark = w.fake.calls.length;
  const first = await cleanupJournalled(ResourceJournal.restore(w.identity, mine), docker);
  if (first.unverified.length > 0 || first.refused.length > 0) v.push('recovery-unverified');
  for (const a of w.fake.calls.slice(mark)) {
    if (isRm(a) && !(a.length === 4 && a[1] === '-f' && a[2] === '-v' && ids.has(a[3]!))) {
      v.push('rm-not-exact-id');
    }
    if (isNetRm(a) && !(a.length === 3 && ids.has(a[2]!))) v.push('network-rm-not-exact-id');
  }
  if (leftover(w).length > 0) v.push('recovery-left-objects');
  v.push(...baseline(w));
  const again = w.fake.calls.length;
  await cleanupJournalled(ResourceJournal.restore(w.identity, mine), docker);
  if (w.fake.calls.slice(again).some((a) => isRm(a) || isNetRm(a))) v.push('second-run-not-noop');
  return v;
}

interface Driven {
  violations: string[];
  error: unknown;
  elapsed: number;
  w: World;
}
/** Hangs one point, drives the fake clock to the bound, and lists every contract the run broke. */
async function drive(
  w: World,
  point: Point,
  opts: {
    limits?: Record<string, unknown>;
    wrap?: (p: Promise<RetrievalScope>) => Promise<RetrievalScope>;
    docker?: DockerPort;
    recoveryDocker?: DockerPort;
  } = {},
): Promise<Driven> {
  const armed = point.arm(w) ?? {};
  const extra: Record<string, unknown> = {
    ...armed,
    limits: { detachMs: DETACH_MS, ...opts.limits },
  };
  if (opts.docker) extra.docker = opts.docker;
  const t0 = Date.now();
  const built = w.build(extra);
  const t = track(opts.wrap ? opts.wrap(built) : built);
  await reachedAfter(() => point.reached(w));
  await advanceUntil(t, BUILD_BOUND_MS);
  const violations: string[] = [];
  const elapsed = Date.now() - t0;
  if (!t.done) return { violations: ['unbounded'], error: undefined, elapsed, w };
  if (elapsed > BUILD_BOUND_MS + STEP_MS) violations.push('unbounded');
  const r = t.result!;
  if (r.ok)
    return { violations: [...violations, 'built-despite-hang'], error: undefined, elapsed, w };
  const e = r.error;
  if (!(e instanceof RetrievalScopeFailure)) {
    violations.push('not-a-failure');
  } else {
    if (!RETRIEVAL_SCOPE_CODES.includes(e.code)) violations.push('code-not-listed');
    if (!RECOVERABLE.has(point.name)) violations.push(...honesty(w, e.cleanup));
    else violations.push(...heldContract(w, e.cleanup));
  }
  if (RECOVERABLE.has(point.name)) {
    violations.push(...(await recoverBuild(w, opts.recoveryDocker ?? w.fake.port)));
  } else {
    for (const o of leftover(w)) violations.push(`leftover:${o.kind}`);
    violations.push(...baseline(w));
  }
  violations.push(...leaks(w, e));
  return { violations, error: e, elapsed, w };
}

describe('A. never-settling matrix', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it.each(POINTS)(
    'a hang at $name fails closed, in bounded time, with an honest result',
    async (point) => {
      const w = await world();
      const run = await drive(w, point);
      expect(run.violations, `elapsed ${run.elapsed} ms`).toEqual([]);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// B. Late completion.
// ---------------------------------------------------------------------------------------------

describe('B. late completion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  const ledger = (w: World) => w.fake.created.slice(w.createdBase);
  const failureOf = (t: Tracked<unknown>) =>
    (t.result as { ok: false; error: RetrievalScopeFailure }).error;

  /** A create the daemon answers late: while the teardown still waits for it, or after it gave up. */
  async function lateCreate(when: 'during' | 'after') {
    const w = await world();
    const late = hook(isRagCreate, 'late');
    w.fake.hooks.push(late);
    const limits =
      when === 'during'
        ? { totalMs: 1_000, detachMs: DETACH_MS }
        : { totalMs: 1_000, detachMs: 500, cleanup: { totalMs: 2_000 } };
    const t = track(w.build({ limits }));
    await reachedAfter(() => heldAfter(w, isRagCreate));
    if (when === 'during') {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(t.done).toBe(false);
      expect(w.fake.containers.some((c) => c.name.includes('-retrieval-'))).toBe(false);
      late.release!();
      await t.promise;
    } else {
      await advanceUntil(t, 10_000);
      expect(t.done).toBe(true);
      late.release!();
    }
    const error = failureOf(t);
    expect(error).toBeInstanceOf(RetrievalScopeFailure);
    return { w, error, made: ledger(w).find((c) => c.kind === 'container') };
  }

  /** The PG's connect to S answered late: while the teardown waits for it, or after it gave up. */
  async function lateConnect(when: 'during' | 'after') {
    const w = await world();
    const late = hook(isAliasConnect, 'late');
    w.fake.hooks.push(late);
    const limits =
      when === 'during'
        ? { commandTimeoutMs: 1_000, detachMs: 10_000 }
        : { commandTimeoutMs: 1_000, detachMs: 500, cleanup: { totalMs: 2_000 } };
    const t = track(w.build({ limits }));
    await reachedAfter(() => heldAfter(w, isAliasConnect));
    if (when === 'during') {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.done).toBe(false);
      expect(w.fake.calls.slice(w.base).some(isDisconnect)).toBe(false);
      late.release!();
      await t.promise;
    } else {
      await advanceUntil(t, 10_000);
      expect(t.done).toBe(true);
      late.release!();
    }
    const error = failureOf(t);
    expect(error).toBeInstanceOf(RetrievalScopeFailure);
    return { w, error, s: ledger(w).find((c) => c.kind === 'network')! };
  }

  it('a create that answers after the build gave up is removed by id by the teardown', async () => {
    const { w, error, made } = await lateCreate('during');
    expect(error.code).toBe('retrieval_deadline');
    expect(made).toBeDefined();
    expect(w.fake.calls.filter(isRm)).toContainEqual(['rm', '-f', '-v', made!.id]);
    expect(leftover(w)).toEqual([]);
    expect(baseline(w)).toEqual([]);
    expect(error.cleanup.status).toBe('verified-absent');
    expect(error.cleanup.removed).toContain(made!.name);
  });

  it('a create that answers after the teardown gave up is removed by journal name by the recovery', async () => {
    const { w, error, made: orphan } = await lateCreate('after');
    expect(error.cleanup.status).toBe('egress_cleanup_unverified');
    expect(orphan, 'the late create landed after the teardown').toBeDefined();
    expect(w.fake.containers.some((c) => c.id === orphan!.id)).toBe(true);
    const entry = w.journal.entries().find((x) => x.name === orphan!.name);
    expect(entry?.status).not.toBe('removed');
    const mine = w.journal
      .entries()
      .filter((x) => x.role === 'retrieval' || x.role === 'rag-store');
    const mark = w.fake.calls.length;
    const report = await cleanupJournalled(ResourceJournal.restore(w.identity, mine), w.fake.port);
    expect(report.unverified).toEqual([]);
    expect(report.refused).toEqual([]);
    expect(w.fake.calls.slice(mark).filter(isRm)).toContainEqual(['rm', '-f', '-v', orphan!.id]);
    expect(leftover(w)).toEqual([]);
    expect(baseline(w)).toEqual([]);
  });

  it('a late connect of the PG to S is undone by the detach before S is removed', async () => {
    const { w, error, s } = await lateConnect('during');
    expect(error.code).toBe('retrieval_connect_failed');
    const calls = w.fake.calls.slice(w.base);
    const attach = calls.findIndex(isAliasConnect);
    const detach = calls.findIndex(isDisconnect);
    const removal = calls.findIndex((a) => isNetRm(a) && a[2] === s.id);
    expect(attach).toBeGreaterThanOrEqual(0);
    expect(detach).toBeGreaterThan(attach);
    expect(removal).toBeGreaterThan(detach);
    expect(calls[detach]).toEqual(['network', 'disconnect', '--force', s.id, w.pg.id]);
    expect(leftover(w)).toEqual([]);
    expect(baseline(w)).toEqual([]);
    expect(error.cleanup.status).toBe('verified-absent');
  });

  it('control: a create that lands after the teardown gave up is seen as a leftover by the same checks', async () => {
    const { w, error } = await lateCreate('after');
    expect(leftover(w).map((o) => o.kind)).toContain('container');
    expect(error.cleanup.status).not.toBe('verified-absent');
  });

  it('control: a connect that lands after the teardown gave up is seen as a PG attachment and a leftover S', async () => {
    const { w, s } = await lateConnect('after');
    expect(baseline(w)).toContain('pg-networks-changed');
    expect(leftover(w).map((o) => o.id)).toContain(s.id);
  });
});

// ---------------------------------------------------------------------------------------------
// C. The teardown contract.
// ---------------------------------------------------------------------------------------------

interface Ids {
  container: string;
  s: string;
  pg: string;
  foreign: string[];
}
const idsOf = (w: World, scope: RetrievalScope): Ids => ({
  container: scope.container.id,
  s: scope.network.id,
  pg: w.pg.id,
  foreign: [
    w.egress.network.id,
    w.egress.upstream.id,
    w.egress.gateway.id,
    w.egress.network.name,
    w.egress.upstream.name,
    w.egress.gateway.name,
    w.pg.name,
  ],
});

/** Every call of a teardown, held to the contract: order, exact ids, nothing foreign. */
function teardownViolations(calls: string[][], ids: Ids): string[] {
  const v: string[] = [];
  for (const a of calls) {
    const text = a.join(' ');
    if (a[0] === 'ps' || (a[0] === 'network' && a[1] === 'ls')) {
      const filter = a[a.indexOf('--filter') + 1];
      if (filter !== `id=${ids.container}` && filter !== `id=${ids.s}`) v.push(`listing:${filter}`);
    } else if (isRm(a)) {
      if (JSON.stringify(a) !== JSON.stringify(['rm', '-f', '-v', ids.container])) v.push('rm-arg');
    } else if (isNetRm(a)) {
      if (a.length !== 3 || a[2] !== ids.s) v.push('network-rm-arg');
    } else if (isDisconnect(a)) {
      const want = ['network', 'disconnect', '--force', ids.s, ids.pg];
      if (JSON.stringify(a) !== JSON.stringify(want)) v.push('disconnect-arg');
    } else {
      v.push(`unexpected-call:${a[0]}`);
    }
    if (!isDisconnect(a) && text.includes(ids.pg)) v.push('pg-touched');
    if (ids.foreign.some((f) => text.includes(f))) v.push('foreign-touched');
    if (text.includes('label=')) v.push('label-filter');
  }
  const at = (m: (a: string[]) => boolean) => calls.findIndex(m);
  const d = at(isDisconnect);
  const r = at(isRm);
  const n = at(isNetRm);
  if (!(d >= 0 && r >= 0 && n >= 0 && d < r && r < n)) v.push('order');
  return v;
}

interface Stuck {
  name: string;
  hang: (w: World) => FakeHook | undefined;
  held: (scope: RetrievalScope) => string[];
}
const STUCK: Stuck[] = [
  {
    name: 'the network disconnect',
    hang: () => hook(isDisconnect, 'hang'),
    held: (s) => [s.network.name],
  },
  {
    name: 'a container rm',
    hang: () => hook(isRm, 'hang'),
    held: (s) => [s.container.name, s.network.name],
  },
  {
    name: 'a network rm',
    hang: () => hook(isNetRm, 'hang'),
    held: (s) => [s.network.name],
  },
  {
    name: 'the settled-wait',
    hang: () => undefined,
    held: (s) => [s.container.name, s.network.name],
  },
];

async function stuckTeardown(
  w: World,
  scope: RetrievalScope,
  stuck: { hang: Stuck['hang']; name: string },
  limits: { bound: number },
): Promise<{ violations: string[]; result?: EgressTeardown; elapsed: number }> {
  const h = stuck.hang(w);
  if (h) w.fake.hooks.push(h);
  const t0 = Date.now();
  const t = track(scope.teardown());
  const elapsed = await advanceUntil(t, limits.bound).then(() => Date.now() - t0);
  const violations: string[] = [];
  if (!t.done) return { violations: ['unbounded'], elapsed };
  const result = (t.result as { ok: true; value: EgressTeardown }).value;
  if (result.status !== 'egress_cleanup_unverified') violations.push('hang-had-no-effect');
  violations.push(...honesty(w, result));
  if (elapsed > limits.bound + STEP_MS) violations.push('unbounded');
  return { violations, result, elapsed };
}

describe('C. teardown contract', () => {
  it('detaches, removes the container, then S, by exact id only, and leaves the PG alone', async () => {
    const w = await world();
    expect(w.pgNetworksBefore.length).toBeGreaterThan(0);
    const scope = await w.build();
    const mark = w.fake.calls.length;
    const result = await scope.teardown();
    expect(result.status).toBe('verified-absent');
    expect(teardownViolations(w.fake.calls.slice(mark), idsOf(w, scope))).toEqual([]);
    expect(leftover(w)).toEqual([]);
    expect(baseline(w)).toEqual([]);
    expect(w.pgContainer()!.networks).toEqual(w.pgNetworksBefore);
    expect(w.pgContainer()!.aliases[scope.network.name]).toBeUndefined();
  });

  it('answers a second teardown with the very same promise, before and after it settles', async () => {
    const w = await world();
    const scope = await w.build();
    const first = scope.teardown();
    expect(scope.teardown()).toBe(first);
    await first;
    const n = w.fake.calls.length;
    expect(scope.teardown()).toBe(first);
    expect(w.fake.calls.length).toBe(n);
  });

  it('still removes S, by id, when the PG was removed first', async () => {
    const w = await world();
    const scope = await w.build();
    w.fake.containers = w.fake.containers.filter((c) => c.id !== w.pg.id);
    const mark = w.fake.calls.length;
    const result = await scope.teardown();
    expect(result.status).toBe('verified-absent');
    expect(w.fake.networks.some((n) => n.id === scope.network.id)).toBe(false);
    expect(w.fake.containers.some((c) => c.id === scope.container.id)).toBe(false);
    const after = w.fake.calls.slice(mark);
    expect(after.filter(isNetRm)).toEqual([['network', 'rm', scope.network.id]]);
    expect(after.filter(isRm)).toEqual([['rm', '-f', '-v', scope.container.id]]);
    expect(after.some((a) => isRm(a) && a.includes(w.pg.id))).toBe(false);
  });

  it.each([
    ['image inspect', isImage, 'fail'],
    ['S network create', isRagStore, 'fail'],
    ['the container create', isRagCreate, 'fail'],
  ] as const)(
    'after a build that failed at %s the teardown touches only what was created',
    async (_name, match, action) => {
      const w = await world();
      w.fake.hooks.push(hook(match, action));
      const mark = w.fake.calls.length;
      const e = await w.build().then(
        () => undefined,
        (x: unknown) => x as RetrievalScopeFailure,
      );
      expect(e).toBeInstanceOf(RetrievalScopeFailure);
      const after = w.fake.calls.slice(mark);
      const made = new Set(w.fake.created.slice(w.createdBase).map((c) => c.id));
      const sId = w.fake.created.slice(w.createdBase).find((c) => c.kind === 'network')?.id;
      expect(after.some(isRm)).toBe(false);
      expect(after.some(isDisconnect)).toBe(sId !== undefined);
      for (const a of after.filter((x) => isNetRm(x) || isDisconnect(x))) {
        expect(a.some((arg) => made.has(arg))).toBe(true);
      }
      expect(after.filter(isNetRm).length).toBe(sId === undefined ? 0 : 1);
      expect(leftover(w)).toEqual([]);
      expect(baseline(w)).toEqual([]);
      expect(e!.cleanup.status).toBe('verified-absent');
    },
  );

  describe('a step of the teardown that never settles', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it.each(STUCK.slice(0, 3))(
      'cannot hold teardown() past its deadline when $name hangs',
      async (stuck) => {
        const w = await world();
        const scope = await w.build();
        const out = await stuckTeardown(w, scope, stuck, { bound: TEARDOWN_BOUND_MS });
        expect(out.violations).toEqual([]);
        for (const name of stuck.held(scope)) expect(out.result!.unverified).toContain(name);
      },
    );

    it('cannot hold teardown() past its deadline when the settled-wait never ends', async () => {
      const w = await world();
      w.fake.hooks.push(hook(isReady, 'hang'));
      const limits = {
        commandTimeoutMs: 1_000,
        detachMs: 500,
        sleep: async () => undefined,
        cleanup: { totalMs: 3_000 },
      };
      const building = track(w.build({ limits }));
      await reachedAfter(() => heldAfter(w, isReady));
      await advanceUntil(building, 5_000);
      expect(building.done).toBe(true);
      const scope = (building.result as { ok: true; value: RetrievalScope }).value;
      const out = await stuckTeardown(
        w,
        scope,
        { name: 'settled-wait', hang: () => undefined },
        { bound: limits.detachMs + limits.cleanup.totalMs },
      );
      expect(out.violations).toEqual([]);
      expect(out.result!.unverified).toContain(scope.container.name);
      expect(out.result!.unverified).toContain(scope.network.name);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// D. Crash at each create point, recovered by the production recovery.
// ---------------------------------------------------------------------------------------------

const ids = () => {
  const experiment = randomUUID();
  const run = randomUUID();
  return { experiment, run, identity: observationIdentity({ experiment, observation: run }, LIVE) };
};

async function composeRag(
  docker: DockerPort,
  parent: string,
  identity: ReturnType<typeof ids>['identity'],
) {
  return withObservationScope(
    { parent, identity, docker, cleanup: { commandTimeoutMs: 1000, totalMs: 5000 } },
    async (scope) => {
      const egress = await buildEgressScope({
        docker,
        journal: scope.journal,
        containers: scope.containers,
        gatewayImageId: GW_IMAGE,
        config: 'http_port 3128\n',
        extraNoProxy: [RETRIEVAL_ALIAS],
      });
      const pg = await startPrivatePostgres({
        docker,
        journal: scope.journal,
        image: PG_IMAGE,
        connect: async () => ({ unsafe: async () => [], end: async () => undefined }),
      });
      return buildRetrievalScope({
        docker,
        journal: scope.journal,
        image: RAG_IMAGE,
        network: egress.network,
        proxyEnv: egress.proxyEnv,
        postgres: { id: pg.id, name: pg.name },
        provision: async () => ({
          password: hex(12),
          storeUrl: (a: { host: string; port: number }) => `postgres://r@${a.host}:${a.port}/b`,
        }),
        repositoryId: randomUUID(),
        settings: SETTINGS,
        taskId: randomUUID(),
      });
    },
  );
}

function newFake() {
  const fake = new FakeEgressDocker();
  for (const image of [RAG_IMAGE, PG_IMAGE, GW_IMAGE]) fake.addImage(image);
  return fake;
}

/** A "process" whose docker calls all fail once it is severed; the fake itself is the daemon. */
function process_(
  fake: FakeEgressDocker,
  at?: { match: (a: string[]) => boolean; when: 'before' | 'after' },
): DockerPort {
  let severed = false;
  return async (args, opts) => {
    if (severed) throw new Error('process is gone');
    if (at?.match(args)) {
      severed = true;
      if (at.when === 'after') await fake.port(args, opts);
      throw new Error('process is gone');
    }
    return fake.port(args, opts);
  };
}

/** A container and a network carrying every label and name shape of this install, in no journal. */
async function plantDecoys(fake: FakeEgressDocker, identity: ReturnType<typeof ids>['identity']) {
  const labels = Object.entries(ownershipLabels(identity, 'decoy')).flatMap(([k, v]) => [
    '--label',
    `${k}=${v}`,
  ]);
  const network = `${identity.installId}-rag-store-${hex(16)}`;
  const container = `${identity.installId}-retrieval-${hex(16)}`;
  const made = await fake.port(['network', 'create', '--internal', ...labels, network]);
  const net = made.stdout.trim();
  const c = await fake.port([
    'create',
    '--name',
    container,
    '--network',
    network,
    ...labels,
    'decoy',
  ]);
  return {
    network: { id: net, name: network },
    container: { id: c.stdout.trim(), name: container },
  };
}

interface Crash {
  name: string;
  match: (a: string[]) => boolean;
  when: 'before' | 'after';
  /** What the daemon must hold when the process died, as a precondition of the scenario. */
  held: (fake: FakeEgressDocker) => boolean;
}
const sNet = (f: FakeEgressDocker) => f.networks.find((n) => n.name.includes('-rag-store-'));
const ragBox = (f: FakeEgressDocker) => f.containers.find((c) => c.name.includes('-retrieval-'));
const CRASHES: Crash[] = [
  { name: 'S network create', match: isRagStore, when: 'before', held: (f) => !sNet(f) },
  {
    name: 'S network create',
    match: isRagStore,
    when: 'after',
    held: (f) => !!sNet(f) && !ragBox(f),
  },
  {
    name: 'retrieval create',
    match: isRagCreate,
    when: 'before',
    held: (f) => !!sNet(f) && !ragBox(f),
  },
  { name: 'retrieval create', match: isRagCreate, when: 'after', held: (f) => !!ragBox(f) },
  {
    name: 'PG alias connect',
    match: isAliasConnect,
    when: 'after',
    held: (f) => f.containers.some((c) => c.networks.includes(sNet(f)?.name ?? '')) && !!ragBox(f),
  },
];

interface Recovered {
  violations: string[];
  report: Awaited<ReturnType<typeof recoverExperimentResources>>;
}

async function crashAndRecover(
  crash: Crash,
  over: { recoveryDocker?: (fake: FakeEgressDocker) => DockerPort; recover?: never } = {},
): Promise<Recovered> {
  const w = ids();
  const parent = tempDir('bench-rag-recover-');
  const fake = newFake();
  const died = await composeRag(process_(fake, crash), parent, w.identity);
  const v: string[] = [];
  if (died.ok) return { violations: ['process-survived'], report: undefined as never };
  if (!crash.held(fake)) v.push('precondition-not-held');
  if (fake.containers.length + fake.networks.length < 2) v.push('nothing-was-created');
  const dir = path.join(parent, scratchName(w.identity));
  if (!existsSync(path.join(dir, JOURNAL_FILE))) v.push('journal-missing');
  const journalNames = new Set<string>(
    (JSON.parse(readFileSync(path.join(dir, JOURNAL_FILE), 'utf8')) as JournalEntry[]).map(
      (e) => e.name,
    ),
  );
  const decoys = await plantDecoys(fake, w.identity);
  const mark = fake.calls.length;
  const docker = over.recoveryDocker?.(fake) ?? fake.port;
  const report = await recoverExperimentResources({
    experimentId: w.experiment,
    runIds: [w.run],
    scopesParent: parent,
    docker,
    liveInstallId: LIVE,
  });
  if (
    JSON.stringify(report) !==
    JSON.stringify({
      complete: true,
      checked: 1,
      absent: 0,
      recovered: 1,
      problems: [],
      credential: null,
    })
  ) {
    v.push('report-not-clean');
  }
  const heldIds = [decoys.container.id, decoys.network.id].sort();
  if (JSON.stringify(fake.containers.map((c) => c.id)) !== JSON.stringify([decoys.container.id])) {
    v.push('containers-not-emptied-to-decoy');
  }
  if (JSON.stringify(fake.networks.map((n) => n.id)) !== JSON.stringify([decoys.network.id])) {
    v.push('networks-not-emptied-to-decoy');
  }
  const after = fake.calls.slice(mark);
  const ledger = fake.created.filter(
    (c) => c.id !== decoys.container.id && c.id !== decoys.network.id,
  );
  const mine = new Map(ledger.map((c) => [c.id, c.name]));
  for (const a of after) {
    if (isRm(a)) {
      const ok =
        a.length === 4 &&
        a[1] === '-f' &&
        a[2] === '-v' &&
        mine.has(a[3]!) &&
        journalNames.has(mine.get(a[3]!)!);
      if (!ok) v.push(`rm-not-journalled-id:${a[3]}`);
    } else if (isNetRm(a)) {
      const ok = a.length === 3 && mine.has(a[2]!) && journalNames.has(mine.get(a[2]!)!);
      if (!ok) v.push(`network-rm-not-journalled-id:${a[2]}`);
    }
    const text = a.join(' ');
    if (text.includes('label=')) v.push('label-filter');
    if (heldIds.some((id) => text.includes(id))) v.push('decoy-id-in-argv');
    if (text.includes(decoys.container.name) || text.includes(decoys.network.name)) {
      v.push('decoy-name-in-argv');
    }
    const filter = a.includes('--filter') ? a[a.indexOf('--filter') + 1]! : undefined;
    if (filter !== undefined) {
      const named = [...journalNames].some(
        (n) => filter === `name=^/${n}$` || filter === `name=^${n}$`,
      );
      const byId = /^id=[0-9a-f]{64}$/.test(filter) && mine.has(filter.slice(3));
      if (!named && !byId) v.push(`listing-not-journalled:${filter}`);
    }
  }
  if (existsSync(dir)) v.push('scratch-kept');
  const second = await recoverExperimentResources({
    experimentId: w.experiment,
    runIds: [w.run],
    scopesParent: parent,
    docker: fake.port,
    liveInstallId: LIVE,
  });
  if (second.absent !== 1 || second.recovered !== 0 || !second.complete)
    v.push('second-not-absent');
  if (!fake.containers.some((c) => c.id === decoys.container.id)) v.push('decoy-container-gone');
  if (!fake.networks.some((n) => n.id === decoys.network.id)) v.push('decoy-network-gone');
  return { violations: v, report };
}

describe('D. crash at each create point and recovery', () => {
  it('builds clean when nothing dies, and the scope cleanup empties a PG attached to S', async () => {
    const w = ids();
    const fake = newFake();
    const done = await composeRag(fake.port, tempDir('bench-rag-recover-'), w.identity);
    expect(done.ok).toBe(true);
    expect(done.cleanup.scratch).toBe('removed');
    expect(fake.isEmpty()).toBe(true);
  });

  it.each(CRASHES)('recovers a process that died $when $name', async (crash) => {
    const out = await crashAndRecover(crash);
    expect(out.violations).toEqual([]);
  });

  describe('a journal that names the rag database or role', () => {
    const scratchWith = (entries: unknown[]) => {
      const w = ids();
      const parent = tempDir('bench-rag-journal-');
      const dir = path.join(parent, scratchName(w.identity));
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(path.join(dir, JOURNAL_FILE), JSON.stringify(entries));
      return { w, parent, dir };
    };
    const ragNames = [
      ['database', `bench_rag_${hex(10)}`],
      ['role', `bench_rag_ro_${hex(10)}`],
    ] as const;

    it.each(ragNames)('refuses a %s entry and makes no docker call', async (kind, name) => {
      const { w, parent, dir } = scratchWith([
        { kind, name, role: 'rag', status: 'created', nonce: hex(8) },
      ]);
      const fake = newFake();
      const report = await recoverExperimentResources({
        experimentId: w.experiment,
        runIds: [w.run],
        scopesParent: parent,
        docker: fake.port,
        liveInstallId: LIVE,
      });
      expect(report.complete).toBe(false);
      expect(report.recovered).toBe(0);
      expect(report.problems).toEqual([{ run: w.run, status: 'failed', code: 'journal_invalid' }]);
      expect(fake.calls).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });

    it('refuses the whole journal, and removes nothing, when one rag entry sits beside owned ones', async () => {
      const w = ids();
      const parent = tempDir('bench-rag-journal-');
      const dir = path.join(parent, scratchName(w.identity));
      mkdirSync(dir, { mode: 0o700 });
      const fake = newFake();
      const prefix = `${w.identity.installId}-`;
      const own: JournalEntry = {
        kind: 'container',
        name: `${prefix}retrieval-${hex(16)}`,
        role: 'retrieval',
        status: 'intended',
      };
      writeFileSync(
        path.join(dir, JOURNAL_FILE),
        JSON.stringify([
          own,
          {
            kind: 'database',
            name: `bench_rag_${hex(10)}`,
            role: 'rag',
            status: 'created',
            nonce: hex(8),
          },
        ]),
      );
      const report = await recoverExperimentResources({
        experimentId: w.experiment,
        runIds: [w.run],
        scopesParent: parent,
        docker: fake.port,
        liveInstallId: LIVE,
      });
      expect(report.problems).toEqual([{ run: w.run, status: 'failed', code: 'journal_invalid' }]);
      expect(fake.calls).toEqual([]);
    });

    it('accepts the core database name by contrast, so the refusal above is about the rag name', async () => {
      const w = ids();
      const { database } = privateDatabaseNames(w.identity);
      const { parent } = scratchWith([]);
      const dir = path.join(parent, scratchName(w.identity));
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(
        path.join(dir, JOURNAL_FILE),
        JSON.stringify([
          { kind: 'database', name: database, role: 'core', status: 'created', nonce: hex(8) },
        ]),
      );
      const report = await recoverExperimentResources({
        experimentId: w.experiment,
        runIds: [w.run],
        scopesParent: parent,
        docker: newFake().port,
        liveInstallId: LIVE,
      });
      expect(report.problems[0]?.code).not.toBe('journal_invalid');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// E. Secrets in failures.
// ---------------------------------------------------------------------------------------------

describe('E. secrets in failures', () => {
  /** A docker error whose text carries the seeded secrets, thrown by the hooked call itself. */
  const poisoned = (w: World) => () => {
    throw new Error(`docker said ${w.password} ${w.signingKey()}`);
  };
  const nthCall = (match: (a: string[]) => boolean, n: number, fire: () => never) => {
    let seen = 0;
    return (a: string[]) => {
      if (match(a) && (seen += 1) === n) fire();
    };
  };
  const rewriteWith = (
    w: World,
    kind: 'network' | 'container',
    mutate: (d: Record<string, any>) => void,
  ) => {
    w.fake.rewrite = (args, r) => {
      const net = args[0] === 'network' && args[1] === 'inspect' && args[2] === ragNetworkId(w);
      const ctr = args[0] === 'inspect' && args[1] === '--type' && args[3] !== w.pg.id;
      if (!((kind === 'network' && net) || (kind === 'container' && ctr))) return r;
      const doc = JSON.parse(r.stdout) as Array<Record<string, any>>;
      mutate(doc[0]!);
      return { ...r, stdout: JSON.stringify(doc) };
    };
  };

  interface Case {
    code: (typeof RETRIEVAL_SCOPE_CODES)[number];
    setup: (w: World) => Record<string, unknown> | void;
  }
  const CASES: Case[] = [
    {
      code: 'retrieval_image_missing',
      setup: (w) => void (w.fake.onCall = nthCall(isImage, 1, poisoned(w))),
    },
    {
      code: 'retrieval_image_unpinned',
      setup: (w) => void w.fake.images.set(RAG_IMAGE, `sha256:${hex(32)}`),
    },
    {
      code: 'retrieval_proxy_env',
      setup: () => ({ proxyEnv: { NO_PROXY: 'localhost', no_proxy: 'localhost' } }),
    },
    {
      code: 'retrieval_store_failed',
      setup: (w) => ({
        provision: async () => {
          throw new Error(`boom ${w.password} ${w.signingKey()}`);
        },
      }),
    },
    {
      code: 'retrieval_network_failed',
      setup: (w) => void (w.fake.onCall = nthCall(isRagStore, 1, poisoned(w))),
    },
    {
      code: 'retrieval_create_failed',
      setup: (w) => void (w.fake.onCall = nthCall(isRagCreate, 1, poisoned(w))),
    },
    {
      code: 'retrieval_connect_failed',
      setup: (w) => void (w.fake.onCall = nthCall(isAliasConnect, 1, poisoned(w))),
    },
    {
      code: 'retrieval_start_failed',
      setup: (w) => void (w.fake.onCall = nthCall(isStart, 1, poisoned(w))),
    },
    {
      code: 'retrieval_unready',
      setup: (w) => void ((w.fake.exitOnStart = true), (w.fake.onCall = undefined)),
    },
    {
      code: 'retrieval_not_isolated',
      setup: (w) =>
        rewriteWith(w, 'container', (d) => {
          d.Config.Labels = { x: `${w.password}${w.signingKey()}` };
          d.HostConfig.ReadonlyRootfs = false;
        }),
    },
    {
      code: 'retrieval_member_set',
      setup: (w) =>
        rewriteWith(w, 'network', (d) => {
          d.Containers[hex(32)] = { Name: `${w.password}${w.signingKey()}` };
        }),
    },
  ];

  it.each(CASES.map((c) => [c.code, c] as const))(
    '%s carries no secret anywhere',
    async (_code, c) => {
      const w = await world();
      const extra = c.setup(w) ?? {};
      const error = await w.build(extra).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(RetrievalScopeFailure);
      expect((error as RetrievalScopeFailure).code).toBe(c.code);
      expect(leaks(w, error)).toEqual([]);
    },
  );

  it('the deadline code carries no secret either (a hung start, fake clock)', async () => {
    vi.useFakeTimers();
    const w = await world();
    const run = await drive(
      w,
      POINTS.find((p) => p.name === 'provision()')!,
    );
    expect((run.error as RetrievalScopeFailure).code).toBe('retrieval_deadline');
    expect(run.violations.filter((v) => v.startsWith('leak:'))).toEqual([]);
  });

  it('a token, the key and the password stay out of the teardown result, the journal and the output', async () => {
    const w = await world();
    const scope = await w.build();
    const { token } = scope.delivery(60);
    const result = await scope.teardown();
    console.warn(`teardown ${result.status}`);
    expect(leaks(w, result, [['token', token]])).toEqual([]);
    expect(safeJson(scope)).not.toContain(token);
  });
});

// ---------------------------------------------------------------------------------------------
// Negative controls: each weakened variant must make its check go red, or the check proves nothing.
// ---------------------------------------------------------------------------------------------

describe('negative controls', () => {
  const GATE = POINTS.find((p) => p.name === 'journal intend of the container')!;
  const START = POINTS.find((p) => p.name === 'start')!;

  describe('A (fake clock)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('control: the honest run of a point that leaves nothing behind has no violation', async () => {
      const w = await world();
      const run = await drive(w, GATE);
      expect(run.violations).toEqual([]);
    });

    it('control: removals that do nothing are caught as leftover objects', async () => {
      const w = await world();
      const noop: DockerPort = async (args, opts) =>
        isRm(args) || isNetRm(args)
          ? { exitCode: 0, stdout: '', stderr: '', timedOut: false }
          : w.fake.port(args, opts);
      const run = await drive(w, GATE, { docker: noop });
      expect(run.violations.some((v) => v.startsWith('leftover:'))).toBe(true);
    });

    it('control: limits ten times the default are caught as an unbounded run', async () => {
      const w = await world();
      const run = await drive(w, GATE, {
        limits: {
          totalMs: 10 * OWNED_LOCAL_DEADLINE_MS,
          cleanup: { totalMs: 10 * OWNED_LOCAL_DEADLINE_MS },
        },
      });
      expect(run.violations).toContain('unbounded');
    });

    it('control: a result that reports a present object as removed is caught', async () => {
      const w = await world();
      const wrap = (p: Promise<RetrievalScope>) =>
        p.catch((e: RetrievalScopeFailure) => {
          e.cleanup.removed.push(...e.cleanup.unverified);
          throw e;
        });
      const run = await drive(w, START, { wrap });
      expect(run.violations).toContain('removed-but-present');
    });

    it('control: a result that leaves a held object out of unverified is caught', async () => {
      const w = await world();
      const wrap = (p: Promise<RetrievalScope>) =>
        p.catch((e: RetrievalScopeFailure) => {
          e.cleanup.unverified.pop();
          throw e;
        });
      const run = await drive(w, START, { wrap });
      expect(run.violations).toContain('unverified-set-mismatch');
    });

    it('control: a recovery whose removals do nothing is caught as leaving objects', async () => {
      const w = await world();
      const noop: DockerPort = async (args, opts) =>
        isRm(args) || isNetRm(args)
          ? { exitCode: 0, stdout: '', stderr: '', timedOut: false }
          : w.fake.port(args, opts);
      const run = await drive(w, START, { recoveryDocker: noop });
      expect(run.violations).toContain('recovery-left-objects');
    });

    it('control: a plain Error in place of the failure is caught', async () => {
      const w = await world();
      const wrap = (p: Promise<RetrievalScope>) =>
        p.catch(() => {
          throw new Error('plain');
        });
      const run = await drive(w, GATE, { wrap });
      expect(run.violations).toContain('not-a-failure');
    });

    it('control: a failure that rethrows with the password in it is caught as a leak', async () => {
      const w = await world();
      const wrap = (p: Promise<RetrievalScope>) =>
        p.catch((e: unknown) => {
          throw new Error(`${String(e)} ${w.password}`);
        });
      const run = await drive(w, GATE, { wrap });
      expect(run.violations.some((v) => v.startsWith('leak:password'))).toBe(true);
    });

    it('control: a token written to the shared logger is caught as a leak in the output', async () => {
      const w = await world();
      const scope = await w.build();
      const { token } = scope.delivery(60);
      logger.info({ token }, 'minted');
      const result = await scope.teardown();
      expect(leaks(w, result, [['token', token]])).toContain('leak:token in output');
    });

    it('control: a failure that logs the signing key is caught as a leak in the output', async () => {
      const w = await world();
      const wrap = (p: Promise<RetrievalScope>) =>
        p.catch((e: unknown) => {
          console.error(w.signingKey());
          throw e;
        });
      const run = await drive(w, GATE, { wrap });
      expect(run.violations).toContain('leak:signingKey in output');
    });

    it('control: a teardown whose step never hung is caught as a hang with no effect', async () => {
      const w = await world();
      const scope = await w.build();
      const none = { name: 'nothing', hang: () => undefined };
      const out = await stuckTeardown(w, scope, none, { bound: TEARDOWN_BOUND_MS });
      expect(out.violations).toContain('hang-had-no-effect');
    });

    it('control: a bound shorter than the hung step is caught as unbounded', async () => {
      const w = await world();
      const scope = await w.build();
      const out = await stuckTeardown(w, scope, STUCK[1]!, { bound: 1_000 });
      expect(out.violations).toContain('unbounded');
    });
  });

  describe('B and D (checkers)', () => {
    it('control: the baseline check flags a removed PG and a changed PG attachment', async () => {
      const w = await world();
      expect(baseline(w)).toEqual([]);
      w.pgContainer()!.networks = [];
      expect(baseline(w)).toContain('pg-networks-changed');
      w.fake.containers = w.fake.containers.filter((c) => c.id !== w.pg.id);
      expect(baseline(w)).toContain('pg-missing');
    });

    it('control: the leftover check sees a container the teardown never removed', async () => {
      const w = await world();
      const scope = await w.build();
      expect(leftover(w).map((o) => o.id)).toContain(scope.container.id);
      await scope.teardown();
      expect(leftover(w)).toEqual([]);
    });

    it('control: a recovery that sweeps by label is caught (decoys die, argv is not journalled ids)', async () => {
      const weak = (fake: FakeEgressDocker): DockerPort => {
        let swept = false;
        return async (args, opts) => {
          if (!swept) {
            swept = true;
            for (const c of [...fake.containers]) await fake.port(['rm', '-f', '-v', c.id]);
            for (const n of [...fake.networks]) await fake.port(['network', 'rm', n.id]);
          }
          return fake.port(args, opts);
        };
      };
      const out = await crashAndRecover(CRASHES[3]!, { recoveryDocker: weak });
      expect(out.violations).toContain('decoy-container-gone');
      expect(out.violations).toContain('decoy-network-gone');
    });

    it('control: a recovery whose removals do nothing is caught as not emptying the daemon', async () => {
      const weak =
        (fake: FakeEgressDocker): DockerPort =>
        async (args, opts) =>
          isRm(args) || isNetRm(args)
            ? { exitCode: 0, stdout: '', stderr: '', timedOut: false }
            : fake.port(args, opts);
      const out = await crashAndRecover(CRASHES[4]!, { recoveryDocker: weak });
      expect(out.violations).toContain('containers-not-emptied-to-decoy');
      expect(out.violations).toContain('report-not-clean');
    });

    it('control: a process that is never severed is caught by the crash scenario itself', async () => {
      const never: Crash = { ...CRASHES[3]!, match: () => false };
      const out = await crashAndRecover(never);
      expect(out.violations).toContain('process-survived');
    });
  });

  describe('C (checkers)', () => {
    async function logOf(steps: (w: World, scope: RetrievalScope) => Promise<void>) {
      const w = await world();
      const scope = await w.build();
      const mark = w.fake.calls.length;
      await steps(w, scope);
      return teardownViolations(w.fake.calls.slice(mark), idsOf(w, scope));
    }
    const run = (w: World, ...argv: string[][]) =>
      argv.reduce((p, a) => p.then(() => w.fake.port(a).then(() => undefined)), Promise.resolve());

    it('control: the honest teardown is clean', async () => {
      expect(await logOf((_w, s) => s.teardown().then(() => undefined))).toEqual([]);
    });

    it('control: removing the container before the detach is caught as an order violation', async () => {
      const v = await logOf((w, s) =>
        run(
          w,
          ['rm', '-f', '-v', s.container.id],
          ['network', 'disconnect', '--force', s.network.id, w.pg.id],
          ['network', 'rm', s.network.id],
        ),
      );
      expect(v).toContain('order');
    });

    it('control: removing by name is caught', async () => {
      const v = await logOf((w, s) =>
        run(
          w,
          ['network', 'disconnect', '--force', s.network.id, w.pg.id],
          ['rm', '-f', '-v', s.container.name],
          ['network', 'rm', s.network.name],
        ),
      );
      expect(v).toContain('rm-arg');
      expect(v).toContain('network-rm-arg');
    });

    it('control: removing the PG, or N, is caught', async () => {
      const v = await logOf((w, s) =>
        run(
          w,
          ['network', 'disconnect', '--force', s.network.id, w.pg.id],
          ['rm', '-f', '-v', w.pg.id],
          ['network', 'rm', w.egress.network.id],
        ),
      );
      expect(v).toContain('pg-touched');
      expect(v).toContain('foreign-touched');
    });

    it('control: a label-filtered listing is caught', async () => {
      const v = await logOf((w, s) =>
        run(
          w,
          [
            'ps',
            '-a',
            '--filter',
            `label=${ownershipLabels(w.identity, 'retrieval')['x'] ?? 'k=v'}`,
          ],
          ['network', 'disconnect', '--force', s.network.id, w.pg.id],
          ['rm', '-f', '-v', s.container.id],
          ['network', 'rm', s.network.id],
        ),
      );
      expect(v.some((x) => x.startsWith('listing:'))).toBe(true);
      expect(v).toContain('label-filter');
    });

    it('control: a teardown that is a new promise each call is caught', async () => {
      const w = await world();
      const scope = await w.build();
      const weak = { teardown: () => scope.teardown().then((r) => r) };
      expect(weak.teardown()).not.toBe(weak.teardown());
      expect(scope.teardown()).toBe(scope.teardown());
    });
  });

  describe('the unhandled-rejection watch', () => {
    it('control: the watch records a rejection emitted on its source', () => {
      const source = new EventEmitter();
      const watch = watchUnhandled(source);
      source.emit('unhandledRejection', new Error('nobody caught this'));
      expect(watch.seen).toHaveLength(1);
      watch.stop();
      source.emit('unhandledRejection', new Error('after stop'));
      expect(watch.seen).toHaveLength(1);
    });
  });
});
