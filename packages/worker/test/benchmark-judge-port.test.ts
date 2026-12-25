import { ChildExecutionRefusal } from '../src/benchmark/child-execution-refusal.js';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LivePriceRow } from '@haive/shared';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type { Lease } from '../src/benchmark/credential-broker.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import { scratchName } from '../src/benchmark/observation-scope.js';
import { routingHashFor } from '../src/benchmark/credential-registry.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import {
  JUDGE_TRANSPORTS,
  type JudgeExecEvidence,
  type JudgeGatewayNetwork,
  type JudgeIsolationFacts,
} from '../src/benchmark/judge-exec.js';
import { verifyJudgeCleanup, verifyJudgeIsolation } from '../src/benchmark/judge-evidence.js';
import { runJudgeObservation } from '../src/benchmark/judge-admission.js';
import { observedCliVersionOf } from '../src/benchmark/observed-cli-version.js';
import {
  JudgePortRefusal,
  judgeConfigSha256,
  judgeEgressHash,
} from '../src/benchmark/judge-port.js';
import {
  ResourceJournal as ResourceJournalClass,
  type ResourceJournal,
} from '../src/benchmark/resource-owner.js';
import * as fsSafe from '@haive/shared/fs-safe';
import { PROOF_REFUSAL_DETAILS } from '../src/benchmark/run.js';
import { NPM_CACHE_BASE_DIR } from '../src/sandbox/npm-cache.js';
import { removeTempDirs } from './support/benchmark-bench-support.js';
import { isolationFacts } from './support/benchmark-judge-evidence-fixture.js';
import {
  judgeBuilt,
  judgeWorld as admissionWorld,
  removeArtifactDirs,
} from './support/benchmark-judge-admission-fixture.js';
import {
  BrokerRefusal,
  CALL_LIMITS,
  GATEWAY,
  SANDBOX,
  TIMEOUTS,
  bindBacked,
  childOutput,
  createdTargets,
  dockerRecord,
  drive,
  executedFrame,
  hex,
  initLine,
  judgeWorld,
  late,
  leaks,
  never,
  reached,
  removalTargets,
  seedForeign,
  settled,
  type BrokerRefusalCode,
  type ChildMode,
  type JudgeWorldOver,
} from './support/benchmark-judge-port-support.js';

const hooks = vi.hoisted(() => ({
  roles: [] as string[],
  created: [] as Array<[string, string]>,
  onReserve: undefined as undefined | ((role: string) => void),
  /** When set, the proven gateway fact reports this allowlist hash instead of the measured one. */
  allowlistHash: undefined as string | undefined,
  /** Real fs-safe calls started and not yet settled: the port's real file io is invisible to the fake clock. */
  fsInflight: 0,
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  const track = <T>(r: T): T => {
    if (r && typeof (r as { then?: unknown }).then === 'function') {
      hooks.fsInflight += 1;
      return (r as unknown as Promise<unknown>)
        .finally(() => {
          hooks.fsInflight -= 1;
        })
        .then((v) =>
          v && typeof (v as { close?: unknown }).close === 'function' ? handle(v) : v,
        ) as T;
    }
    return r;
  };
  /** A held descriptor: its own calls (read, close) are real io too. */
  const handle = <H extends object>(h: H): H =>
    new Proxy(h, {
      get(target, key) {
        const v = Reflect.get(target, key, target) as unknown;
        return typeof v === 'function'
          ? (...a: unknown[]) => track((v as (...x: unknown[]) => unknown).apply(target, a))
          : v;
      },
    });
  const wrapped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(actual)) {
    const isClass = typeof v === 'function' && /^class\b/.test(Function.prototype.toString.call(v));
    wrapped[k] =
      typeof v === 'function' && !isClass
        ? (...a: unknown[]) => track((v as (...x: unknown[]) => unknown)(...a))
        : v;
  }
  return { ...actual, ...wrapped };
});
vi.mock('../src/benchmark/resource-owner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/benchmark/resource-owner.js')>();
  return {
    ...actual,
    containerReservations: (journal: ResourceJournal) => {
      const real = actual.containerReservations(journal);
      return {
        ...real,
        async reserve(role: string) {
          hooks.roles.push(role);
          hooks.onReserve?.(role);
          return real.reserve(role);
        },
        created(name: string, id: string) {
          hooks.created.push([name, id]);
          real.created(name, id);
        },
      };
    },
  };
});
vi.mock('../src/benchmark/egress-prove.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/benchmark/egress-prove.js')>();
  return {
    ...actual,
    provenEgressScope: async (input: Parameters<typeof actual.provenEgressScope>[0]) => {
      const out = await actual.provenEgressScope(input);
      if (hooks.allowlistHash === undefined) return out;
      return {
        ...out,
        proof: { ...out.proof, fact: { ...out.proof.fact, allowlistHash: hooks.allowlistHash } },
      };
    },
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  hooks.roles = [];
  hooks.created = [];
  hooks.onReserve = undefined;
  hooks.allowlistHash = undefined;
});
afterEach(() => {
  vi.useRealTimers();
  removeTempDirs();
  removeArtifactDirs();
});

/** A world with foreign docker objects seeded and the reserve step on the ordered log. */
function makeWorld(over: JudgeWorldOver = {}) {
  const w = judgeWorld(over);
  hooks.onReserve = (role) => w.events.push(`reserve:${role}`);
  return { ...w, foreign: seedForeign(w.fake) };
}
type World = ReturnType<typeof makeWorld>;

const scopeDirs = (w: World): string[] => {
  try {
    return readdirSync(w.scopes);
  } catch {
    return [];
  }
};
const idx = (w: World, event: string): number => w.events.indexOf(event);
const sorted = (xs: readonly string[]): string[] => [...new Set(xs)].sort();

async function refusalOf(w: World, signal?: AbortSignal): Promise<JudgePortRefusal> {
  const r = await drive(settled(w.execute(signal)));
  if (!('e' in r)) throw new Error('execute did not throw');
  expect(r.e instanceof JudgePortRefusal || r.e instanceof ChildExecutionRefusal).toBe(true);
  return r.e as JudgePortRefusal;
}

/** Nothing was asked of docker, the broker, the child or the disk. */
function expectUntouched(w: World): void {
  expect(w.events).toEqual([]);
  expect(w.fake.calls).toEqual([]);
  expect(w.broker.checkCalls).toEqual([]);
  expect(w.broker.acquireCalls).toEqual([]);
  expect(w.broker.finishCalls).toEqual([]);
  expect(w.child.calls).toEqual([]);
  expect(readdirSync(w.root)).toEqual([]);
}

/**
 * Everything the call created is gone by exact id and nothing else was touched: the removals are the
 * created set, every foreign object is still there, the scratch directory went, the lease finish count is as given.
 */
function expectClean(w: World, opts: { finished: number }): void {
  expect(w.broker.finishCalls).toHaveLength(opts.finished);
  const removed = removalTargets(w.fake);
  const created = createdTargets(w.fake);
  expect(sorted(removed.containers)).toEqual(sorted(created.containers));
  expect(sorted(removed.networks)).toEqual(sorted(created.networks));
  expect(sorted(removed.volumes)).toEqual(sorted(created.volumes));
  expect(w.fake.networks).toEqual([w.foreign.network]);
  expect(w.fake.volumes).toEqual([w.foreign.volume]);
  expect(w.fake.containers).toEqual([w.foreign.container]);
  expect(scopeDirs(w)).toEqual([]);
}

/** The deadlines a hung call is given up at, in the order a teardown meets them. */
const HANG_DEADLINES = [
  CALL_LIMITS.commandTimeoutMs,
  CALL_LIMITS.cleanup.totalMs,
  TIMEOUTS.releaseMs,
  CALL_LIMITS.cleanup.totalMs,
];

it('judge model duration excludes startup before the run frame is sent', async () => {
  let clock = 0;
  const w = makeWorld({ monotonic: () => clock, reportRunFrameSent: false });
  w.child.run = async (frame, ctx) => {
    clock += 300_000;
    ctx.onRunFrameSent();
    clock += 5_000;
    return executedFrame(ctx.scopeDir, frame.names);
  };
  const ev = await drive(w.execute());
  expect(ev.durationMs).toBe(5_000);
  expectClean(w, { finished: 1 });
});

it('refuses judge model evidence without a run-frame-sent notification', async () => {
  const w = makeWorld({ reportRunFrameSent: false });
  expect((await refusalOf(w)).code).toBe('child_run_timing_missing');
  expectClean(w, { finished: 1 });
});

/**
 * Waits until the port is parked on the fake clock and on nothing else: no real fs-safe call (scope directory
 * creation, reads, removals) is in flight on two consecutive real turns, and a fake timer is armed (or `done`).
 * Real file io is the only thing outside the fake clock the port waits on, so with none in flight a microtask
 * flush leaves it blocked on a timer, and a fake-time advance cannot spend a bound on file io.
 */
async function parked(done: () => boolean = () => false): Promise<void> {
  let idle = 0;
  await reached(() => {
    idle = hooks.fsInflight === 0 ? idle + 1 : 0;
    return idle >= 2 && (done() || vi.getTimerCount() > 0);
  });
}

/**
 * Starts execute, optionally waits for a point, aborts, then lets the named deadlines elapse one by one, each
 * only once the port is parked (a teardown wait starts only after the deadline before it fired), until it settles.
 * The clock never moves while the port still works: a cleanup budget is never spent on real file io.
 */
async function runWith(
  w: World,
  o: { reach?: () => boolean; abort?: AbortController; advance?: number[] } = {},
) {
  const p = settled(w.execute(o.abort?.signal));
  let done = false;
  void p.then(() => (done = true));
  if (o.reach) await reached(o.reach);
  o.abort?.abort();
  for (const ms of o.advance ?? []) {
    await parked(() => done);
    if (done) break;
    await vi.advanceTimersByTimeAsync(ms);
  }
  return drive(p);
}
const refusedWith = (r: Awaited<ReturnType<typeof runWith>>): JudgePortRefusal => {
  if (!('e' in r)) throw new Error('execute did not throw');
  expect(r.e instanceof JudgePortRefusal || r.e instanceof ChildExecutionRefusal).toBe(true);
  return r.e as JudgePortRefusal;
};
const evidenceOf = (r: Awaited<ReturnType<typeof runWith>>): JudgeExecEvidence => {
  if (!('v' in r)) throw new Error(`execute threw ${String((r.e as Error).message)}`);
  return r.v as JudgeExecEvidence;
};
const isProofDetail = (code: string): boolean =>
  (PROOF_REFUSAL_DETAILS as readonly string[]).includes(code);

describe('production judge proof', () => {
  it('proves and acquires before execute, consumes once, and does not repeat the stages', async () => {
    const w = makeWorld();
    expect(w.port.prove).toBeTypeOf('function');
    const proven = await drive(w.port.prove!(w.req, {}));
    if (!proven.ok) throw new Error(proven.code);
    expect(w.broker.acquireCalls).toHaveLength(1);
    expect(w.child.calls).toHaveLength(0);
    expect(w.broker.finishCalls).toHaveLength(0);
    const proofCalls = [...w.fake.calls];
    const result = await drive(w.port.execute(w.req, { proof: proven.proof }));
    expect(result.outcome).not.toBeNull();
    expect(w.broker.acquireCalls).toHaveLength(1);
    expect(w.fake.calls.filter((a) => a[0] === 'image' && a[1] === 'inspect')).toEqual(
      proofCalls.filter((a) => a[0] === 'image' && a[1] === 'inspect'),
    );
    expect(w.child.calls).toHaveLength(1);
    await expect(w.port.execute(w.req, { proof: proven.proof })).rejects.toMatchObject({
      code: 'proof_consumed',
    });
    await drive(proven.proof.release());
    await drive(proven.proof.release());
    expectClean(w, { finished: 1 });
  });

  it('releases an unused proof once without a child call', async () => {
    const w = makeWorld();
    expect(w.port.prove).toBeTypeOf('function');
    const proven = await drive(w.port.prove!(w.req, {}));
    if (!proven.ok) throw new Error(proven.code);
    await drive(Promise.all([proven.proof.release(), proven.proof.release()]));
    expect(w.child.calls).toHaveLength(0);
    await expect(w.port.execute(w.req, { proof: proven.proof })).rejects.toMatchObject({
      code: 'proof_released',
    });
    expectClean(w, { finished: 1 });
  });

  it('refuses foreign, forged and changed-request proofs without sending', async () => {
    const w = makeWorld();
    const other = makeWorld();
    const proven = await drive(w.port.prove!(w.req, {}));
    if (!proven.ok) throw new Error(proven.code);
    await expect(other.port.execute(other.req, { proof: proven.proof })).rejects.toMatchObject({
      code: 'proof_unknown',
    });
    await expect(
      w.port.execute(w.req, { proof: { release: async () => undefined } }),
    ).rejects.toMatchObject({ code: 'proof_unknown' });
    await expect(
      w.port.execute({ ...w.req, observationId: other.req.observationId }, { proof: proven.proof }),
    ).rejects.toMatchObject({ code: 'proof_mismatch' });
    expect(w.child.calls).toHaveLength(0);
    expect(other.child.calls).toHaveLength(0);
    await drive(proven.proof.release());
    expectClean(w, { finished: 1 });
    expectClean(other, { finished: 0 });
  });

  it('bounds an unused proof hold and cleans it without sending', async () => {
    const w = makeWorld();
    const proven = await drive(w.port.prove!(w.req, {}));
    if (!proven.ok) throw new Error(proven.code);
    await parked();
    await vi.advanceTimersByTimeAsync(TIMEOUTS.holdMs - 1);
    expect(w.broker.finishCalls).toHaveLength(0);
    expect(scopeDirs(w)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await reached(() => w.broker.finishCalls.length === 1 && scopeDirs(w).length === 0);
    await drive(proven.proof.release());
    await drive(proven.proof.release());
    expect(w.child.calls).toHaveLength(0);
    expectClean(w, { finished: 1 });
  });

  it.each([
    ['slow stamp', TIMEOUTS.releaseMs + 1, false],
    ['stamp after hold expiry', TIMEOUTS.holdMs, true],
  ] as const)(
    '%s preserves the send boundary and finishes the lease once',
    async (_name, delay, expired) => {
      const built = judgeBuilt();
      const w = makeWorld({ prompt: built.prompt });
      const admission = await admissionWorld(built, { deps: { port: w.port } });
      const stamp = late<void>();
      let stamping = false;
      const mark = admission.store.markObservationDispatched.bind(admission.store);
      admission.store.markObservationDispatched = async (id) => {
        stamping = true;
        await stamp.promise;
        return mark(id);
      };
      const done = runJudgeObservation(admission.deps, admission.input({ profile: w.profile }));
      await reached(() => stamping);
      expect([...admission.store.rows.values()][0]!.dispatchedAt).toBeNull();
      await parked();
      await vi.advanceTimersByTimeAsync(delay);
      expect(w.child.calls).toHaveLength(0);
      if (expired)
        await reached(() => w.broker.finishCalls.length === 1 && scopeDirs(w).length === 0);
      else expect(w.broker.finishCalls).toHaveLength(0);
      stamp.settle();
      const result = await drive(done);
      expect(result.status).toBe('finalized');
      const row = [...admission.store.rows.values()][0]!;
      expect(row.dispatchedAt).not.toBeNull();
      expect(row.outcome === 'unknown').toBe(expired);
      expect(w.child.calls).toHaveLength(expired ? 0 : 1);
      expect(
        await drive(runJudgeObservation(admission.deps, admission.input({ profile: w.profile }))),
      ).toMatchObject({ status: 'already_finalized' });
      expect(w.child.calls).toHaveLength(expired ? 0 : 1);
      expectClean(w, { finished: 1 });
    },
  );

  it.each(['image', 'egress', 'lease', 'limits', 'unwired', 'arbitrary'] as const)(
    'returns only a closed proof refusal for %s',
    async (failure) => {
      const w = makeWorld({
        ...(failure === 'unwired' ? { withoutRunChild: true } : {}),
        ...(failure === 'lease'
          ? {
              acquireImpl: async () => {
                throw new Error('/private/value');
              },
            }
          : {}),
      });
      if (failure === 'image') w.fake.images.delete(SANDBOX);
      if (failure === 'egress') hooks.allowlistHash = hex(32);
      if (failure === 'limits') w.req.limits = { ...w.req.limits, timeoutMs: 1 };
      if (failure === 'arbitrary') w.req.spec.args = [];
      expect(w.port.prove).toBeTypeOf('function');
      const proven = await drive(w.port.prove!(w.req, {}));
      expect(proven.ok).toBe(false);
      if (proven.ok) {
        await drive(proven.proof.release());
        throw new Error('proof accepted');
      }
      expect(isProofDetail(proven.code)).toBe(true);
      expect(JSON.stringify(proven)).not.toContain('/private/value');
      expect(w.child.calls).toHaveLength(0);
      expect(w.broker.acquireCalls).toHaveLength(failure === 'lease' ? 1 : 0);
      expectClean(w, { finished: 0 });
    },
  );
});

const gatewayFact = (allowlistHash: string): JudgeGatewayNetwork => ({
  mode: 'gateway',
  network: 'sandbox-net',
  internal: true,
  hostAddress: 'inhibited',
  gatewayContainerId: hex(32),
  allowlistHash,
  proxyEnv: {},
});
const isolationCtx = (w: World, usedScratch: ReadonlySet<string> = new Set()) => ({
  profile: w.profile,
  usedScratch,
  sharedReadOnlyVolumes: [] as string[],
  promptSha256: w.promptSha256,
});

describe('C1 the egress hash', () => {
  it.each(JUDGE_TRANSPORTS)(
    'judgeEgressHash(%s) is the allowlist identity of that transport profile and gateway',
    (transport) => {
      expect(judgeEgressHash(transport, GATEWAY)).toBe(
        allowlistIdentity(egressProfile(transport), GATEWAY).hash,
      );
      expect(judgeEgressHash(transport, `sha256:${hex(32)}`)).not.toBe(
        judgeEgressHash(transport, GATEWAY),
      );
    },
  );

  it('the two transports have different hashes', () => {
    expect(judgeEgressHash('claude-code', GATEWAY)).not.toBe(
      judgeEgressHash('ollama-claude', GATEWAY),
    );
  });

  it('a gateway fact whose allowlist hash is not the profile pin refuses egress_mismatch before any lease', async () => {
    const w = makeWorld();
    hooks.allowlistHash = hex(32);
    expect(hooks.allowlistHash).not.toBe(w.profile.egressHash);
    const refusal = await refusalOf(w);
    expect(refusal.code).toBe('egress_mismatch');
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
    // The pin is compared right after the proof, not left to a later stage: no sandbox resource was built.
    expect(w.fake.calls.filter((a) => a[0] === 'volume' && a[1] === 'create')).toEqual([]);
    expectClean(w, { finished: 0 });
  });

  it('the same run with the measured hash acquires a lease (positive control)', async () => {
    const w = makeWorld();
    await drive(w.execute());
    expect(w.broker.acquireCalls).toHaveLength(1);
  });

  it.each([
    ['no egress hash', undefined],
    ['another egress hash', hex(32)],
  ])('a profile with %s is egress_pin_mismatch and touches nothing', async (_name, hash) => {
    const w = makeWorld();
    w.req.profile = { ...w.profile, egressHash: hash };
    expect(await drive(w.port.preflight({ ...w.preflightReq(), profile: w.req.profile }))).toEqual({
      ok: false,
      code: 'egress_pin_mismatch',
    });
    const refusal = await refusalOf(w);
    expect(refusal.code).toBe('egress_pin_mismatch');
    expectUntouched(w);
  });

  it('verifyJudgeIsolation flags egress_mismatch for a gateway fact with another hash', () => {
    const w = makeWorld();
    const facts = isolationFacts({ network: gatewayFact(hex(32)) });
    expect(verifyJudgeIsolation(facts, isolationCtx(w))).toContain('egress_mismatch');
    const matching = isolationFacts({ network: gatewayFact(w.profile.egressHash!) });
    expect(verifyJudgeIsolation(matching, isolationCtx(w))).not.toContain('egress_mismatch');
  });

  it('verifyJudgeIsolation flags egress_mismatch for a profile without a pin', () => {
    const w = makeWorld();
    const facts = isolationFacts({ network: gatewayFact(w.profile.egressHash!) });
    const unpinned = { ...isolationCtx(w), profile: { ...w.profile, egressHash: undefined } };
    expect(verifyJudgeIsolation(facts, unpinned)).toContain('egress_mismatch');
  });
});

describe('C2 the frame and the fake docker contract', () => {
  async function happy(over: JudgeWorldOver = {}) {
    const w = makeWorld(over);
    const evidence = await drive(w.execute());
    return { w, evidence };
  }

  it('a file login names the file and a container for the read after the run', async () => {
    const w = makeWorld();
    Object.assign(w.lease, { sealFile: 'auth.json' });
    await drive(w.execute());
    const { frame } = w.child.calls[0]!;
    expect(frame.leaseSealRead).toEqual({ file: 'auth.json', name: expect.any(String) });
    expect(frame.leaseSealRead!.name).not.toBe(frame.names.cli);
  });

  it('no docker argv or env carries the lease secret, and the scan finds it when planted', async () => {
    const { w } = await happy();
    expect(w.fake.calls.length).toBeGreaterThan(5);
    const record = dockerRecord(w.fake);
    expect(leaks(record, w.secret)).toBe(false);
    // The secret really is in flight: it is the lease env the child received.
    expect(leaks(w.child.calls[0]!.frame.leaseEnv, w.secret)).toBe(true);
    // The scan sees it when it sits in an argv or in an env of a copy of the recorded calls.
    const inArgv = { ...record, argv: [...record.argv, ['run', '-e', w.secret]] };
    expect(leaks(inArgv, w.secret)).toBe(true);
    const inEnv = { ...record, env: [...record.env, { PLANTED: w.secret }] };
    expect(leaks(inEnv, w.secret)).toBe(true);
  });

  it('the frame has no repo, only the proven sandbox network and no repos bind root', async () => {
    const { w } = await happy();
    expect(w.child.calls).toHaveLength(1);
    const { frame } = w.child.calls[0]!;
    expect(frame.projectSettingsPolicy).toBe('benchmark-managed');
    expect(frame.repo).toBeUndefined();
    expect(frame.names.helpers).toEqual([]);
    const network = frame.resources.networks.sandbox;
    expect(network).toBeTruthy();
    expect(Object.keys(frame.resources.networks)).toEqual(['sandbox']);
    expect(frame.resources.owned.networks).toEqual([network]);
    expect(frame.resources.egress?.network).toBe(network);
    expect(createdTargets(w.fake).networks.length).toBeGreaterThan(0);
    expect(w.fake.created.some((c) => c.kind === 'network' && c.name === network)).toBe(true);
    expect(frame.resources.owned.bindRoots).toEqual([frame.resources.wrappers.workerPath]);
    expect(frame.resources.owned.bindRoots.some((r) => /(^|\/)repos$/.test(r))).toBe(false);
  });

  it('no volume is bind-backed and no public wrappers directory was made', async () => {
    const { w } = await happy();
    const creates = w.fake.calls.filter((a) => a[0] === 'volume' && a[1] === 'create');
    expect(creates.length).toBeGreaterThanOrEqual(2);
    for (const argv of creates) expect(bindBacked(argv)).toBe(false);
    expect(w.child.calls[0]!.wrappersDirExisted).toBe(false);
    // The detector sees a bind volume (control).
    const bound = [
      'volume',
      'create',
      '--driver',
      'local',
      '--opt',
      'o=bind',
      '--opt',
      'device=/x',
    ];
    expect(bindBacked(bound)).toBe(true);
    expect(bindBacked(['volume', 'create', '--opt', 'device=/x', 'n'])).toBe(true);
    expect(bindBacked(['volume', 'create', 'n'])).toBe(false);
  });

  it('the frame spec keeps tools off and an empty MCP inventory from the real spec builder', async () => {
    const { w } = await happy();
    const { frame } = w.child.calls[0]!;
    expect(frame.spec).toEqual(w.spec);
    const args = (frame.spec as unknown as CliCommandSpec).args;
    const at = args.indexOf('--tools');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(args[at + 1]).toBe('');
    expect(args).toContain('--strict-mcp-config');
    expect(args).not.toContain('--mcp-config');
    const { verifyDeliveredPolicy } =
      await import('../src/queues/cli-exec/transport-policy-verify.js');
    const spec = frame.spec as unknown as CliCommandSpec;
    const record = verifyDeliveredPolicy(spec.transportPolicy!, {
      command: spec.command,
      args: spec.args,
      env: spec.env,
      files: [],
    });
    expect(record.mcpInventory).toEqual([]);
    expect(record.toolsOff).toBe(true);
  });

  it('the frame carries the lease only in leaseEnv, auth mounts and owned volumes', async () => {
    const { w } = await happy();
    const { frame, ctx } = w.child.calls[0]!;
    const lease = w.lease;
    expect({ ...frame.leaseEnv }).toEqual({ [`TOK${'EN'}_VALUE`]: w.secret });
    expect(leaks({ ...frame, leaseEnv: undefined }, w.secret)).toBe(false);
    expect(frame.authMounts).toEqual(
      lease.mounts.map((m) => ({ source: m.source, target: m.target })),
    );
    expect(frame.leaseSeal).toEqual(lease.sealValues());
    expect(frame.leaseSeal).toHaveLength(1);
    expect(frame.leaseSealRead).toBeNull();
    for (const v of lease.ownedVolumes) expect(frame.resources.owned.volumes).toContain(v);
    expect(frame.resources.owned.volumes).toContain(frame.resources.npmCacheVolume);
    expect(frame.image).toBe(SANDBOX);
    expect(frame.limits).toEqual({
      timeoutMs: w.profile.limits.timeoutMs,
      maxRawBytes: w.profile.limits.maxOutputBytes,
    });
    expect(ctx.deadlineMs).toBe(w.deadlineMs);
    expect(ctx.scopeDir.startsWith(w.scopes)).toBe(true);
  });

  it('reserves the cli container only, and the frame names it', async () => {
    const { w } = await happy();
    // The egress scope reserves its own gateway name through the same reservations; the port adds only the cli.
    expect(hooks.roles.filter((r) => r === 'cli')).toEqual(['cli']);
    expect(hooks.roles).not.toContain('helper');
    expect(w.child.calls[0]!.frame.names.cli).toMatch(/\S/);
    expect(w.child.calls[0]!.frame.names.helpers).toEqual([]);
  });

  it('asks the broker for exactly this observation, cli, auth mode and routing hash', async () => {
    const { w } = await happy();
    expect(w.broker.acquireCalls).toEqual([
      {
        credentialRef: w.profile.credentialRef,
        observationId: w.req.observationId,
        cli: 'claude-code',
        authMode: 'subscription',
        routingHash: routingHashFor('claude-code'),
      },
    ]);
  });

  it('refuses a lease whose mount is not one of its owned volumes, after the lease, without a child call', async () => {
    const w = makeWorld({
      lease: (base) =>
        ({
          ...base,
          mounts: [
            {
              source: `haive-auth-${hex(6)}`,
              target: '/home/node/.claude',
              readOnly: false,
              kind: 'auth',
            },
          ],
        }) as unknown as Lease,
    });
    expect((await refusalOf(w)).code).toBe('frame_invalid');
    expect(w.child.calls).toEqual([]);
    expectClean(w, { finished: 1 });
  });

  it('refuses a lease with no mounts, after the lease, without a child call', async () => {
    const w = makeWorld({ lease: (base) => ({ ...base, mounts: [] }) as unknown as Lease });
    expect((await refusalOf(w)).code).toBe('frame_invalid');
    expect(w.child.calls).toEqual([]);
    expectClean(w, { finished: 1 });
  });
});

describe('C3 order', () => {
  it('every docker stage precedes the lease, nothing runs between the lease and the child, the finish follows the child and precedes every removal', async () => {
    const w = makeWorld();
    await drive(w.execute());
    const acquire = idx(w, 'acquire');
    expect(acquire).toBeGreaterThan(-1);
    const before = (e: string) => {
      const at = w.events.findIndex((x) => x.startsWith(e));
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(acquire);
    };
    before('reserve:cli');
    before('docker:network create');
    before('docker:create');
    before('docker:start');
    before('docker:volume create');
    before(`docker:image inspect ${SANDBOX}`);
    expect(w.events.indexOf('reserve:cli')).toBeLessThan(
      w.events.findIndex((x) => x.startsWith('docker:network create')),
    );
    expect(w.events.findIndex((x) => x.startsWith('docker:network create'))).toBeLessThan(
      w.events.findIndex((x) => x.startsWith('docker:volume create')),
    );
    expect(w.events.findIndex((x) => x.startsWith('docker:volume create'))).toBeLessThan(
      w.events.findIndex((x) => x.startsWith(`docker:image inspect ${SANDBOX}`)),
    );
    expect(w.events.slice(acquire + 1, idx(w, 'runChild'))).toEqual([]);
    expect(idx(w, 'runChild')).toBeGreaterThan(acquire);
    expect(idx(w, 'runChild.settled')).toBeGreaterThan(idx(w, 'runChild'));
    expect(idx(w, 'finish')).toBeGreaterThan(idx(w, 'runChild.settled'));
    const removals = w.events
      .map((e, i) => [e, i] as const)
      .filter(([e]) => /^docker:(rm|network rm|volume rm)/.test(e));
    expect(removals.length).toBeGreaterThan(0);
    for (const [, i] of removals) expect(i).toBeGreaterThan(idx(w, 'finish'));
    expect(w.events.filter((e) => e === 'acquire')).toHaveLength(1);
    expect(w.events.filter((e) => e === 'finish')).toHaveLength(1);
    expect(w.events.filter((e) => e === 'runChild')).toHaveLength(1);
    expect(w.events.filter((e) => e === 'check')).toHaveLength(0);
  });

  it('a happy run finishes the lease once and removes exactly what it created', async () => {
    const w = makeWorld();
    await drive(w.execute());
    expectClean(w, { finished: 1 });
    expect(w.broker.finishCalls[0]).toBe(w.lease);
    expect(removalTargets(w.fake).networks.length).toBeGreaterThan(0);
    expect(removalTargets(w.fake).volumes.length).toBeGreaterThan(0);
  });
});

describe('C3 exit paths: the lease is finished once when taken and never otherwise', () => {
  const docker = (verb: string, second: string) => (a: string[]) =>
    a[0] === verb && a[1] === second;
  const hasCall = (w: World, verb: string, second: string) =>
    w.fake.calls.some((a) => a[0] === verb && a[1] === second);

  it('proof fails: no lease', async () => {
    const w = makeWorld();
    w.fake.hooks.push({ match: docker('network', 'create'), action: 'fail' });
    const refusal = refusedWith(await runWith(w));
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expectClean(w, { finished: 0 });
  });

  it('proof hangs: ends by the prove deadline, no lease', async () => {
    const w = makeWorld();
    w.fake.hooks.push({ match: docker('network', 'create'), action: 'hang' });
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => hasCall(w, 'network', 'create'),
        advance: [...HANG_DEADLINES, TIMEOUTS.proveMs],
      }),
    );
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
  });

  it('an abort during the proof refuses and takes no lease', async () => {
    const w = makeWorld();
    w.fake.hooks.push({ match: docker('network', 'create'), action: 'hang' });
    const abort = new AbortController();
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => hasCall(w, 'network', 'create'),
        abort,
        advance: HANG_DEADLINES,
      }),
    );
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
  });

  it('volume create hangs: ends by the prove deadline, no lease, no child', async () => {
    const w = makeWorld();
    w.fake.hooks.push({ match: docker('volume', 'create'), action: 'hang' });
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => hasCall(w, 'volume', 'create'),
        advance: [...HANG_DEADLINES, TIMEOUTS.proveMs],
      }),
    );
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
  });

  it('an abort during a hung volume create refuses at once, no lease', async () => {
    const w = makeWorld();
    w.fake.hooks.push({ match: docker('volume', 'create'), action: 'hang' });
    const abort = new AbortController();
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => hasCall(w, 'volume', 'create'),
        abort,
        // Only the cleanup budget: the work given up on is not waited for a whole release grace.
        advance: [CALL_LIMITS.cleanup.totalMs],
      }),
    );
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
  });

  it('resources fail: no lease', async () => {
    const w = makeWorld();
    w.fake.hooks.push({ match: docker('volume', 'create'), action: 'fail' });
    const refusal = refusedWith(await runWith(w));
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expectClean(w, { finished: 0 });
  });

  it('the sandbox image reporting another id is image_mismatch: no lease', async () => {
    const w = makeWorld();
    w.fake.addImage(SANDBOX, `sha256:${hex(32)}`);
    const refusal = refusedWith(await runWith(w));
    expect(refusal.code).toBe('image_mismatch');
    expect(w.broker.acquireCalls).toEqual([]);
    expectClean(w, { finished: 0 });
  });

  it('the sandbox image inspect failing refuses: no lease', async () => {
    const w = makeWorld();
    w.fake.hooks.push({
      match: (a) => a[0] === 'image' && a[1] === 'inspect' && a[2] === SANDBOX,
      action: 'fail',
    });
    const refusal = refusedWith(await runWith(w));
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expectClean(w, { finished: 0 });
  });

  it('the sandbox image inspect hanging ends by the prove deadline: no lease', async () => {
    const w = makeWorld();
    w.fake.hooks.push({
      match: (a) => a[0] === 'image' && a[1] === 'inspect' && a[2] === SANDBOX,
      action: 'hang',
    });
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => w.fake.calls.some((a) => a[0] === 'image' && a[2] === SANDBOX),
        advance: [TIMEOUTS.proveMs, TIMEOUTS.releaseMs, CALL_LIMITS.cleanup.totalMs],
      }),
    );
    expect(isProofDetail(refusal.code)).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
  });

  it('an acquire that throws is lease_unavailable: nothing to finish', async () => {
    const w = makeWorld({
      acquireImpl: async () => {
        throw new BrokerRefusal('blocked');
      },
    });
    const refusal = refusedWith(await runWith(w));
    expect(refusal.code).toBe('lease_unavailable');
    expect(w.child.calls).toEqual([]);
    expectClean(w, { finished: 0 });
  });

  it('an acquire that never settles ends at the lease deadline, and a late lease is finished once', async () => {
    const pending = late<Lease>();
    const w = makeWorld({ acquireImpl: () => pending.promise });
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => w.broker.acquireCalls.length === 1,
        advance: [TIMEOUTS.leaseMs, TIMEOUTS.releaseMs],
      }),
    );
    expect(refusal.code).toBe('lease_unavailable');
    expect(w.child.calls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    pending.settle(w.lease);
    await reached(() => w.broker.finishCalls.length === 1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    await reached(
      () =>
        createdTargets(w.fake).containers.length > 0 &&
        removalTargets(w.fake).containers.length === createdTargets(w.fake).containers.length &&
        scopeDirs(w).length === 0,
    );
    expect(w.broker.finishCalls).toEqual([w.lease]);
    expect(w.child.calls).toEqual([]);
    expectClean(w, { finished: 1 });
  });

  it('a scope that cannot be made leaves no prove timer and no listener on the caller signal', async () => {
    const w = makeWorld();
    const identity = observationIdentity(
      { experiment: w.options.experimentId, observation: w.req.observationId },
      w.options.liveInstallId,
    );
    mkdirSync(path.join(w.scopes, scratchName(identity)), { recursive: true, mode: 0o700 });
    const abort = new AbortController();
    expect(vi.getTimerCount()).toBe(0);
    const refusal = await refusalOf(w, abort.signal);
    expect(refusal.code).toBe('store_unreachable');
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
    expect(w.fake.calls).toEqual([]);
    expect(w.broker.acquireCalls).toEqual([]);
  });

  it('an abort while the lease is pending refuses at once, and the late lease is finished once', async () => {
    const pending = late<Lease>();
    const w = makeWorld({ acquireImpl: () => pending.promise });
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => w.broker.acquireCalls.length === 1,
        abort: new AbortController(),
      }),
    );
    expect(refusal.code).toBe('lease_unavailable');
    expect(w.child.calls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    pending.settle(w.lease);
    await reached(() => w.broker.finishCalls.length === 1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    expect(w.broker.finishCalls).toEqual([w.lease]);
    expectClean(w, { finished: 1 });
  });

  it('a child that rejects: child_error, the lease finished once, text of the throw never echoed', async () => {
    const w = makeWorld({ childMode: 'reject' });
    const refusal = refusedWith(await runWith(w));
    expect(refusal.code).toBe('child_error');
    expect(leaks(refusal.message, w.secret)).toBe(false);
    expect(refusal.message).not.toMatch(/exploded/);
    expect(idx(w, 'finish')).toBeGreaterThan(idx(w, 'runChild.settled'));
    expectClean(w, { finished: 1 });
  });

  it('a child that hangs: child_deadline at the deadline, then one release grace, then the lease is finished once', async () => {
    const w = makeWorld({ childMode: 'hang' });
    const p = settled(w.execute());
    await reached(() => w.child.calls.length === 1);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(w.spanMs - 1);
    expect(done).toBe(false);
    expect(w.broker.finishCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // The child may still hold the lease's volumes: its finish waits one release grace for the call.
    await parked();
    expect(w.broker.finishCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs - 1);
    expect(w.broker.finishCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await reached(() => w.broker.finishCalls.length === 1);
    expect(w.broker.finishCalls).toEqual([w.lease]);
    const refusal = refusedWith(await drive(p));
    expect(refusal.code).toBe('child_deadline');
    expect(w.events).not.toContain('runChild.settled');
    expect(w.child.calls).toHaveLength(1);
    expectClean(w, { finished: 1 });
  });

  it('an abort while the child runs: child_aborted, the lease finished once', async () => {
    const w = makeWorld({ childMode: 'hang' });
    const abort = new AbortController();
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => w.child.calls.length === 1,
        abort,
        advance: [TIMEOUTS.releaseMs],
      }),
    );
    expect(refusal.code).toBe('child_aborted');
    expectClean(w, { finished: 1 });
  });

  it('the child signal is not aborted after a successful run', async () => {
    const w = makeWorld();
    await drive(w.execute());
    expect(w.child.calls[0]!.ctx.signal.aborted).toBe(false);
  });

  it('the child signal is aborted after child_deadline', async () => {
    const w = makeWorld({ childMode: 'hang' });
    const p = settled(w.execute());
    await reached(() => w.child.calls.length === 1);
    expect(w.child.calls[0]!.ctx.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(w.spanMs);
    expect(w.child.calls[0]!.ctx.signal.aborted).toBe(true);
    await parked();
    await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
    expect(refusedWith(await drive(p)).code).toBe('child_deadline');
  });

  it('the child signal is aborted after a caller abort during the child', async () => {
    const w = makeWorld({ childMode: 'hang' });
    const abort = new AbortController();
    const refusal = refusedWith(
      await runWith(w, {
        reach: () => w.child.calls.length === 1,
        abort,
        advance: [TIMEOUTS.releaseMs],
      }),
    );
    expect(refusal.code).toBe('child_aborted');
    expect(w.child.calls[0]!.ctx.signal.aborted).toBe(true);
  });

  it('a finish that reports not ok with nothing retained leaves the lease volume unremoved', async () => {
    const w = makeWorld({
      finishImpl: async () => ({ ok: false, reason: 'cleanup_unverified', retained: [] }),
    });
    const ev = evidenceOf(await runWith(w));
    const [volume] = w.lease.ownedVolumes;
    expect(ev.isolation!.created.volumes).toContain(volume);
    expect(ev.isolation!.removed.volumes).not.toContain(volume);
  });

  it('a child result with a second created container is child_result_invalid', async () => {
    const w = makeWorld();
    w.child.run = async (frame, ctx) => {
      const ok = await executedFrame(ctx.scopeDir, frame.names);
      return { ...ok, created: [...ok.created, { name: `haive-extra-${hex(4)}`, id: hex(32) }] };
    };
    expect(refusedWith(await runWith(w)).code).toBe('child_result_invalid');
    expectClean(w, { finished: 1 });
  });

  it('a missing out file: out_unreadable, the lease finished once', async () => {
    const w = makeWorld({ childMode: 'missing-file' });
    expect(refusedWith(await runWith(w)).code).toBe('out_unreadable');
    expectClean(w, { finished: 1 });
  });

  it('an out file that differs from its digest: out_digest_mismatch, the lease finished once', async () => {
    const w = makeWorld({ childMode: 'bad-digest' });
    expect(refusedWith(await runWith(w)).code).toBe('out_digest_mismatch');
    expectClean(w, { finished: 1 });
  });

  it('a lease finish that never settles ends at the release deadline and the run still returns', async () => {
    const w = makeWorld({ finishImpl: () => never() });
    const r = await runWith(w, {
      reach: () => w.broker.finishCalls.length === 1,
      advance: [TIMEOUTS.releaseMs],
    });
    const ev = evidenceOf(r);
    expect(w.broker.finishCalls).toHaveLength(1);
    // The finish was not verified: the lease volume is created and not removed.
    const [volume] = w.lease.ownedVolumes;
    expect(ev.isolation!.created.volumes).toContain(volume);
    expect(ev.isolation!.removed.volumes).not.toContain(volume);
  });

  it('a lease finish that throws leaves the lease volume unremoved', async () => {
    const w = makeWorld({
      finishImpl: async () => {
        throw new Error('finish exploded');
      },
    });
    const ev = evidenceOf(await runWith(w));
    expect(w.broker.finishCalls).toHaveLength(1);
    const [volume] = w.lease.ownedVolumes;
    expect(ev.isolation!.created.volumes).toContain(volume);
    expect(ev.isolation!.removed.volumes).not.toContain(volume);
  });

  it('a lease finish that retains a volume leaves exactly that volume unremoved', async () => {
    const [volume] = [`haive-auth-${hex(6)}`];
    const w = makeWorld({
      finishImpl: async () => ({ ok: false, reason: 'cleanup_unverified', retained: [volume] }),
      lease: (base) =>
        ({
          ...base,
          ownedVolumes: [volume],
          mounts: [{ source: volume, target: '/home/node/.claude', readOnly: false, kind: 'auth' }],
        }) as unknown as Lease,
    });
    const ev = evidenceOf(await runWith(w));
    expect(ev.isolation!.created.volumes).toContain(volume);
    expect(ev.isolation!.removed.volumes).not.toContain(volume);
  });

  it('a verified finish lists the lease volume as created and removed', async () => {
    const w = makeWorld();
    const ev = evidenceOf(await runWith(w));
    const [volume] = w.lease.ownedVolumes;
    expect(ev.isolation!.created.volumes).toContain(volume);
    expect(ev.isolation!.removed.volumes).toContain(volume);
  });

  it('every refusal of a child that stopped still feeds the scope its created containers', async () => {
    for (const mode of ['failed', 'refused'] as ChildMode[]) {
      hooks.created = [];
      const w = makeWorld({ childMode: mode });
      const refusal = refusedWith(await runWith(w));
      expect(refusal.code).toMatch(
        mode === 'failed' ? /^child_failed:invocation_failed$/ : /^child_refused$/,
      );
      const fed = w.child.results[0]!.created.map((c) => [c.name, c.id]);
      expect(fed).toEqual([[w.child.calls[0]!.frame.names.cli, expect.any(String)]]);
      expect(hooks.created).toEqual(expect.arrayContaining(fed));
      expectClean(w, { finished: 1 });
    }
  });

  it('a result that is not a frame is child_result_invalid', async () => {
    const w = makeWorld({ childMode: 'bad-frame' });
    expect(refusedWith(await runWith(w)).code).toBe('child_result_invalid');
    expectClean(w, { finished: 1 });
  });

  it('the out files are read against the digest, the cap and the outcome parse', async () => {
    const tooLarge = makeWorld({ outcomeMaxBytes: 64 });
    expect(refusedWith(await runWith(tooLarge)).code).toBe('out_too_large');
    expectClean(tooLarge, { finished: 1 });

    const bigRaw = makeWorld({ profile: { limits: { timeoutMs: 600_000, maxOutputBytes: 64 } } });
    bigRaw.child.run = (frame, ctx) =>
      executedFrame(ctx.scopeDir, frame.names, { raw: Buffer.alloc(65, 1) });
    expect(refusedWith(await runWith(bigRaw)).code).toBe('out_too_large');
    expectClean(bigRaw, { finished: 1 });

    const invalid = makeWorld();
    invalid.child.run = (frame, ctx) => executedFrame(ctx.scopeDir, frame.names, { doc: '{}' });
    expect(refusedWith(await runWith(invalid)).code).toBe('outcome_invalid');
    expectClean(invalid, { finished: 1 });
  });

  it('a cleanup docker call that never settles ends by the cleanup deadline and the evidence excludes the call', async () => {
    const w = makeWorld();
    w.fake.hooks.push({
      match: (a) => a[0] === 'rm' && a[1] === '-f' && a[2] === '-v',
      action: 'hang',
    });
    const r = await runWith(w, {
      reach: () => w.fake.calls.some((a) => a[0] === 'rm' && a[1] === '-f'),
      advance: [CALL_LIMITS.cleanup.totalMs],
    });
    const ev = evidenceOf(r);
    expect(w.broker.finishCalls).toHaveLength(1);
    expect(verifyJudgeIsolation(ev.isolation, isolationCtx(w))).toEqual([]);
    expect(verifyJudgeCleanup(ev.outcome, ev.isolation)).toContain('cleanup_unverified');
    expect(w.fake.containers).toContain(w.foreign.container);
  });
});

describe('C3 deadlines of the read-only calls', () => {
  const imageCall = (ref: string) => (a: string[]) =>
    a[0] === 'image' && a[1] === 'inspect' && a[2] === ref;

  it('a broker check that never settles ends preflight at the check deadline; a late failure is absorbed', async () => {
    const pending = late<void>();
    const w = makeWorld({ checkImpl: () => pending.promise });
    const p = w.port.preflight(w.preflightReq());
    await reached(() => w.broker.checkCalls.length === 1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.checkMs);
    expect(await drive(p)).toEqual({ ok: false, code: 'credentials_unavailable' });
    pending.fail(new Error('late failure'));
    for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.broker.acquireCalls).toEqual([]);
  });

  it.each([
    ['the sandbox image', SANDBOX],
    ['the gateway image', GATEWAY],
  ])(
    'a docker inspect of %s that never settles ends preflight at the check deadline',
    async (_n, ref) => {
      const w = makeWorld();
      w.fake.hooks.push({ match: imageCall(ref), action: 'hang' });
      const p = w.port.preflight(w.preflightReq());
      await reached(() => w.fake.calls.some((a) => imageCall(ref)(a)));
      await vi.advanceTimersByTimeAsync(TIMEOUTS.checkMs);
      expect(await drive(p)).toEqual({ ok: false, code: 'image_unavailable' });
      expect(w.broker.checkCalls).toEqual([]);
    },
  );
});

describe('C4 preflight is read-only', () => {
  it('a passing preflight asks docker only to inspect the two images and the broker only to check', async () => {
    const w = makeWorld();
    expect(await drive(w.port.preflight(w.preflightReq()))).toEqual({ ok: true });
    expect(w.fake.calls).toHaveLength(2);
    for (const a of w.fake.calls) {
      expect(a.slice(0, 2)).toEqual(['image', 'inspect']);
      expect(a).toContain('--format');
    }
    expect(w.fake.calls.map((a) => a[2]).sort()).toEqual([GATEWAY, SANDBOX].sort());
    expect(w.broker.checkCalls).toEqual([w.profile.credentialRef]);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
    expect(readdirSync(w.root)).toEqual([]);
    expect(w.fake.created).toEqual([]);
  });

  type Case = [string, (w: World) => void, string, number];
  const cases: Case[] = [
    [
      'an unknown transport',
      (w) => (w.req.profile = { ...w.profile, transport: 'nope' as never }),
      'transport_unknown',
      0,
    ],
    [
      'an adapter with no broker spec',
      (w) => (w.req.profile = { ...w.profile, adapter: 'nope' }),
      'adapter_unsupported',
      0,
    ],
    [
      'an adapter whose lease is file based',
      (w) => (w.req.profile = { ...w.profile, adapter: 'codex' }),
      'adapter_unsupported',
      0,
    ],
    [
      'an adapter that is not the transport adapter',
      (w) => (w.req.profile = { ...w.profile, transport: 'claude-code', adapter: 'ollama' }),
      'adapter_unsupported',
      0,
    ],
    [
      'no egress pin',
      (w) => (w.req.profile = { ...w.profile, egressHash: undefined }),
      'egress_pin_mismatch',
      0,
    ],
    [
      'another egress pin',
      (w) => (w.req.profile = { ...w.profile, egressHash: hex(32) }),
      'egress_pin_mismatch',
      0,
    ],
    [
      'an unknown sandbox image',
      (w) => (w.req.profile = { ...w.profile, imageIdentity: `sha256:${hex(32)}` }),
      'image_unavailable',
      1,
    ],
    [
      'a sandbox image that reports another id',
      (w) => w.fake.addImage(SANDBOX, `sha256:${hex(32)}`),
      'image_unavailable',
      1,
    ],
    [
      'a failing sandbox image inspect',
      (w) =>
        w.fake.hooks.push({
          match: (a) => a[0] === 'image' && a[2] === SANDBOX,
          action: 'fail',
        }),
      'image_unavailable',
      1,
    ],
    ['an unknown gateway image', (w) => w.fake.images.delete(GATEWAY), 'image_unavailable', 2],
    [
      'a broker that refuses the reference',
      (w) => (w.broker.check = async () => Promise.reject(new BrokerRefusal('ref_unknown'))),
      'ref_unknown',
      2,
    ],
    [
      'a broker that throws',
      (w) => (w.broker.check = async () => Promise.reject(new Error('check exploded'))),
      'credentials_unavailable',
      2,
    ],
  ];
  it.each(cases)('%s is %s without a write or a send', async (_n, arrange, code, expected) => {
    const w = makeWorld();
    arrange(w);
    const out = await drive(w.port.preflight(w.preflightReq()));
    expect(out).toEqual({ ok: false, code });
    if (expected === 0) expect(w.fake.calls).toHaveLength(0);
    else expect(w.fake.calls.length).toBeGreaterThanOrEqual(expected);
    expect(w.fake.calls.length).toBeLessThanOrEqual(2);
    for (const a of w.fake.calls) expect(a.slice(0, 2)).toEqual(['image', 'inspect']);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.broker.finishCalls).toEqual([]);
    expect(w.child.calls).toEqual([]);
    expect(readdirSync(w.root)).toEqual([]);
    expect(w.fake.created).toEqual([]);
  });

  it('a broker refusal code passes through exactly, whatever the code', async () => {
    const codes: BrokerRefusalCode[] = ['blocked', 'lock_held'];
    for (const code of codes) {
      const w = makeWorld({ checkImpl: () => Promise.reject(new BrokerRefusal(code)) });
      expect(await drive(w.port.preflight(w.preflightReq()))).toEqual({ ok: false, code });
    }
  });
});

describe('C5 the single send', () => {
  it.each([
    'ok',
    'reject',
    'failed',
    'refused',
    'bad-frame',
    'missing-file',
    'hang',
  ] as ChildMode[])(
    'runChild is called exactly once when the child %s, even after a long wait',
    async (mode) => {
      const w = makeWorld({ childMode: mode });
      const p = settled(w.execute());
      await reached(() => w.child.calls.length === 1);
      if (mode === 'hang') {
        await vi.advanceTimersByTimeAsync(w.spanMs);
        await parked();
        await vi.advanceTimersByTimeAsync(TIMEOUTS.releaseMs);
        await drive(p);
      } else await drive(p);
      expect(w.child.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(w.deadlineMs * 2);
      expect(w.child.calls).toHaveLength(1);
      expect(w.events.filter((e) => e === 'runChild')).toHaveLength(1);
    },
  );
});

describe('refusals before any effect', () => {
  const guard = (mutate: (s: CliCommandSpec, w: World) => void) => (w: World) => {
    const spec = structuredClone(w.spec);
    mutate(spec, w);
    w.req.spec = spec;
  };
  const cases: Array<[string, (w: World) => void, string]> = [
    [
      'an unknown transport',
      (w) => (w.req.profile = { ...w.profile, transport: 'nope' as never }),
      'transport_unknown',
    ],
    [
      'an adapter with no broker spec',
      (w) => (w.req.profile = { ...w.profile, adapter: 'nope' }),
      'adapter_unsupported',
    ],
    [
      'a file based adapter',
      (w) => (w.req.profile = { ...w.profile, adapter: 'codex' }),
      'adapter_unsupported',
    ],
    [
      'an adapter that is not the transport adapter',
      (w) => (w.req.profile = { ...w.profile, transport: 'claude-code', adapter: 'ollama' }),
      'adapter_unsupported',
    ],
    [
      'no egress pin',
      (w) => (w.req.profile = { ...w.profile, egressHash: undefined }),
      'egress_pin_mismatch',
    ],
    [
      'another egress pin',
      (w) => (w.req.profile = { ...w.profile, egressHash: hex(32) }),
      'egress_pin_mismatch',
    ],
    [
      'limits that are not the profile limits',
      (w) => (w.req.limits = { ...w.req.limits, timeoutMs: w.req.limits.timeoutMs + 1 }),
      'limits_mismatch',
    ],
    [
      'an observation id that is not a uuid',
      (w) => (w.req.observationId = 'not-a-uuid'),
      'identity_invalid',
    ],
    [
      'a prompt hash no argument carries',
      (w) => (w.req.promptSha256 = hex(32)),
      'prompt_not_delivered',
    ],
    ['the prompt twice in argv', guard((s, w) => s.args.push(w.prompt)), 'prompt_not_delivered'],
    [
      'the prompt in argv and on stdin',
      guard((s, w) => (s.stdinPrompt = w.prompt)),
      'prompt_not_delivered',
    ],
    ['a spec with no policy stamp', guard((s) => delete s.transportPolicy), 'policy_unstamped'],
    ['a steerable spec', guard((s) => (s.steerable = true)), 'steering_present'],
    ['an extra mcp config', guard((s) => s.args.push('--mcp-config', 'x')), 'mcp_not_empty'],
    [
      'the tools-off pair removed',
      guard((s) => s.args.splice(s.args.indexOf('--tools'), 2)),
      'tools_not_off',
    ],
    [
      'a credential shaped env value',
      guard((s) => (s.env[['CUSTOM', 'API', 'KEY'].join('_')] = randomBytes(24).toString('hex'))),
      'secret_in_spec',
    ],
  ];
  it.each(cases)(
    '%s throws %s before any docker, broker or file operation',
    async (_n, arrange, code) => {
      const w = makeWorld();
      arrange(w);
      const refusal = await refusalOf(w);
      expect(refusal.code).toBe(code);
      expectUntouched(w);
    },
  );

  it('a port with no runChild throws execute_unwired before any operation', async () => {
    const w = makeWorld({ withoutRunChild: true });
    expect((await refusalOf(w)).code).toBe('execute_unwired');
    expectUntouched(w);
  });

  it('an already aborted signal throws aborted before any operation', async () => {
    const w = makeWorld();
    const abort = new AbortController();
    abort.abort();
    expect((await refusalOf(w, abort.signal)).code).toBe('aborted');
    expectUntouched(w);
  });

  it('the unmodified request passes every guard (positive control)', async () => {
    const w = makeWorld();
    await drive(w.execute());
    expect(w.child.calls).toHaveLength(1);
  });
});

describe('default judge Docker probe', () => {
  it('omits probe and runs the default with the same command and cleanup limits', async () => {
    const w = makeWorld();
    delete w.options.probe;
    const calls: Array<[string, number | undefined]> = [];
    let probeId: string | undefined;
    const docker = w.options.docker;
    w.options.docker = async (args, opts) => {
      const probe = args[0] === 'create' && args.some((a) => a.startsWith('HAIVE_PROBE_CHECKS='));
      if (probe || (probeId !== undefined && args.includes(probeId)))
        calls.push([args[0]!, opts?.timeoutMs]);
      const r = await docker(args, opts);
      if (probe) probeId = r.stdout.trim();
      return r;
    };
    w.fake.attach = (c) => {
      const checks = c.flags.env.find((e) => e.startsWith('HAIVE_PROBE_CHECKS='))!.slice(19);
      const outcome = (id: string, kind: string) =>
        id.startsWith('pos-')
          ? { tcp: 'open', dns: 'resolved', connect: 'http-200', get: 'http-200' }[kind]
          : { tcp: 'closed', dns: 'unresolved', connect: 'http-403', get: 'http-403' }[kind];
      return {
        stdout:
          checks
            .split('\n')
            .map((line) => {
              const [id, kind] = line.split(' ');
              return id + '\t' + outcome(id!, kind!);
            })
            .join('\n') + '\n',
      };
    };
    const proof = await drive(w.port.prove!(w.req, {}));
    expect(proof.ok).toBe(true);
    if (proof.ok) await drive(proof.proof.release());
    expect(calls).toContainEqual(['create', CALL_LIMITS.commandTimeoutMs]);
    expect(calls).toContainEqual(['start', CALL_LIMITS.commandTimeoutMs]);
    expect(calls).toContainEqual(['rm', CALL_LIMITS.cleanup.commandTimeoutMs]);
    expect(w.child.calls).toEqual([]);
  });
});

describe('C7 the evidence', () => {
  it.each([
    ['interleaved stderr', 'between', '2.1.0'],
    ['a stderr init before the stdout init', 'before', '2.1.0'],
    ['a stderr-only init', 'only', null],
  ] as const)('stdout-only version evidence ignores %s', async (_name, placement, expected) => {
    const w = makeWorld();
    const output = childOutput('synthetic-cli');
    const stdout =
      placement === 'only' ? output.raw.subarray(Buffer.byteLength(initLine('2.1.0'))) : output.raw;
    const frames = [
      { stream: 'stdout', bytes: stdout.subarray(0, 17) },
      { stream: 'stdout', bytes: stdout.subarray(17) },
    ];
    frames.splice(placement === 'between' ? 1 : 0, 0, {
      stream: 'stderr',
      bytes: Buffer.from(placement === 'between' ? 'a warning\n' : initLine('9.9.9')),
    });
    const raw = Buffer.concat(frames.map((f) => f.bytes));
    const doc = JSON.parse(output.doc);
    doc.evidence.raw = {
      frames: frames.map((f) => ({ stream: f.stream, length: f.bytes.length })),
      retainedBytes: raw.length,
      observedBytes: raw.length,
      complete: true,
    };
    w.child.outOpts = { raw, doc: JSON.stringify(doc) };
    const ev = await drive(w.execute());
    expect(ev.observedCliVersion).toBe(expected);
    expectClean(w, { finished: 1 });
  });

  it('T871-G judge live gate treats a zero price as missing', async () => {
    const w = makeWorld();
    const row: LivePriceRow = {
      id: 'zero-price',
      provider: 'claude-code',
      modelKey: w.profile.servedModel,
      source: 'manual',
      effectiveFrom: new Date(0),
      rates: {
        inputRate: 0,
        outputRate: 0,
        cacheReadRate: 0,
        cacheWriteRate: 0,
        cacheWrite1hRate: 0,
      },
    };
    w.options.priceLookup = async () => row;
    expect((await drive(w.execute())).provider.chosen).toBeNull();
  });

  it('T871-G judge live pricing uses the profile requested model when served is absent', async () => {
    const w = makeWorld();
    const lookup = vi.fn(async () => null);
    w.options.priceLookup = lookup;
    const doc = JSON.parse(childOutput('synthetic-cli').doc);
    doc.modelIdentity.served = null;
    doc.modelIdentity.requested = 'cli-default';
    w.child.outOpts = { doc: JSON.stringify(doc) };
    await drive(w.execute());
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      w.profile.adapter,
      w.profile.requestedModel,
      w.req,
    );
  });

  const frameOf = (w: World) => w.child.calls[0]!.frame;

  it('returns evidence whose isolation facts pass the judge verifiers for a matching profile', async () => {
    const w = makeWorld();
    const ev = await drive(w.execute());
    const frame = frameOf(w);
    const iso = ev.isolation as JudgeIsolationFacts;
    expect(iso).not.toBeNull();
    const ctx = {
      ...isolationCtx(w),
      sharedReadOnlyVolumes: [frame.resources.npmCacheVolume],
    };
    expect(verifyJudgeIsolation(iso, ctx)).toEqual([]);
    expect(verifyJudgeCleanup(ev.outcome, iso)).toEqual([]);
    expect(leaks(ev, w.secret)).toBe(false);

    expect(ev.outcome).not.toBeNull();
    expect(ev.observedCliVersion).toBe('2.1.0');
    expect(ev.effortDecision).toBeNull();
    expect(ev.provider).toEqual({
      name: 'claude-code',
      authMode: 'subscription',
      cacheTtl: '5m',
      chosen: null,
    });

    const cliId = w.child.results[0]!.created[0]!.id;
    expect(iso.created.containers).toEqual([cliId]);
    expect(iso.removed.containers).toEqual([cliId]);
    expect(iso.image).toEqual({
      id: SANDBOX,
      configSha256: judgeConfigSha256(w.spec, w.promptSha256),
    });
    expect(iso.delivered.promptSha256).toBe(w.promptSha256);
    expect(iso.network).toMatchObject({
      mode: 'gateway',
      network: frame.resources.networks.sandbox,
      internal: true,
      hostAddress: 'inhibited',
      allowlistHash: w.profile.egressHash,
    });
    expect(iso.steering).toEqual({ steerable: false, stdinInitial: false, interactive: false });
    expect(iso.mcp.configured).toEqual([]);
    const [home] = w.lease.ownedVolumes;
    expect(iso.scratch).toEqual({
      cwd: `${cliId}:cwd`,
      home,
      session: `${cliId}:session`,
      empty: true,
    });
    expect(iso.mounts).toEqual(
      expect.arrayContaining([
        { kind: 'volume', source: home, target: '/home/node/.claude', readOnly: false },
        {
          kind: 'volume',
          source: frame.resources.npmCacheVolume,
          target: NPM_CACHE_BASE_DIR,
          readOnly: true,
        },
      ]),
    );
    expect(iso.mounts.some((m) => m.kind === 'bind')).toBe(false);
    // The gateway is not an excluded second container once it was removed.
    expect(iso.created.containers).toHaveLength(1);
  });

  it('the facts are measured: another profile image or config digest is flagged', async () => {
    const w = makeWorld();
    const ev = await drive(w.execute());
    const other = {
      ...isolationCtx(w),
      profile: {
        ...w.profile,
        imageIdentity: `sha256:${hex(32)}`,
        configSha256: sha256('another config'),
      },
    };
    const found = verifyJudgeIsolation(ev.isolation, other);
    expect(found).toContain('image_mismatch');
    expect(found).toContain('config_mismatch');
  });

  it('a prompt delivered on stdin reports the hash of the delivered bytes', async () => {
    const prompt = 'é'.repeat(33_000);
    const w = makeWorld({ prompt });
    expect(w.spec.stdinPrompt).toBe(prompt);
    expect(w.spec.args).not.toContain(prompt);
    const ev = await drive(w.execute());
    const iso = ev.isolation!;
    expect(iso.delivered.promptSha256).toBe(sha256(prompt));
    expect(iso.image.configSha256).toBe(w.profile.configSha256);
    const ctx = {
      ...isolationCtx(w),
      sharedReadOnlyVolumes: [frameOf(w).resources.npmCacheVolume],
    };
    expect(verifyJudgeIsolation(iso, ctx)).toEqual([]);
  });
});

describe('C7 judgeConfigSha256', () => {
  const clean = (o: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

  it('is the digest of the spec without the delivered prompt, equal for argv and stdin delivery', () => {
    const w = judgeWorld();
    const viaArgv = w.spec;
    expect(viaArgv.args).toContain(w.prompt);
    const viaStdin: CliCommandSpec = {
      ...structuredClone(viaArgv),
      args: viaArgv.args.filter((a) => a !== w.prompt),
      stdinPrompt: w.prompt,
    };
    expect(viaStdin.args).not.toContain(w.prompt);
    expect(judgeConfigSha256(viaStdin, w.promptSha256)).toBe(
      judgeConfigSha256(viaArgv, w.promptSha256),
    );
    expect(judgeConfigSha256(viaArgv, w.promptSha256)).toBe(
      sha256(
        canonicalJson(
          clean({
            command: viaArgv.command,
            args: viaArgv.args.filter((a) => a !== w.prompt),
            env: viaArgv.env,
            outputFormat: viaArgv.outputFormat,
            autoCompactLever: viaArgv.autoCompactLever,
            claudeFamily: viaArgv.claudeFamily,
            transportPolicy: viaArgv.transportPolicy,
          }),
        ),
      ),
    );
  });

  it('does not depend on which prompt was delivered, and changes with the configuration', () => {
    const a = judgeWorld();
    const b = judgeWorld({ prompt: 'Another synthetic judge prompt, other bytes.' });
    expect(b.profile.configSha256).toBe(a.profile.configSha256);
    const changed: CliCommandSpec = { ...structuredClone(a.spec), args: [...a.spec.args, '--x'] };
    expect(judgeConfigSha256(changed, a.promptSha256)).not.toBe(
      judgeConfigSha256(a.spec, a.promptSha256),
    );
    const otherModel = judgeWorld({ profile: { requestedModel: 'judge-requested-b' } });
    expect(otherModel.profile.configSha256).not.toBe(a.profile.configSha256);
  });
});

describe('C7 observedCliVersionOf', () => {
  const raw = (...lines: string[]): Buffer => Buffer.from(lines.join('\n'));
  const init = (v: unknown) => initLine(v).trimEnd();
  const other = JSON.stringify({ type: 'assistant', text: 'claude_code_version 9.9.9' });

  it('reads the version of the first init line, ignoring other lines and garbage', () => {
    expect(observedCliVersionOf(raw(init('2.1.0')))).toBe('2.1.0');
    expect(
      observedCliVersionOf(
        raw(
          'not json',
          '',
          other,
          JSON.stringify({ type: 'system', subtype: 'other' }),
          init('3.0.1-rc+b_2'),
          init('4.0.0'),
        ),
      ),
    ).toBe('3.0.1-rc+b_2');
  });

  it('the first init line wins even when its version is unusable', () => {
    expect(observedCliVersionOf(raw(init(7), init('2.1.0')))).toBeNull();
  });

  it.each([
    ['no init line', raw(other, 'garbage')],
    ['an empty stream', Buffer.alloc(0)],
    ['a non string version', raw(init(210))],
    ['a missing version', raw(JSON.stringify({ type: 'system', subtype: 'init' }))],
    ['an empty version', raw(init(''))],
    ['a version of 65 characters', raw(init('1'.repeat(65)))],
    ['a version with a space', raw(init('2.1.0 beta'))],
    ['a version with a slash', raw(init('2.1/0'))],
    ['a version with a non ascii character', raw(init('2.1.é'))],
    ['a version with a control character', raw(init('2.1.0\n'))],
  ])('is null for %s', (_n, bytes) => {
    expect(observedCliVersionOf(bytes)).toBeNull();
  });

  it('accepts a version of 64 characters and never throws on binary garbage', () => {
    const longest = '1'.repeat(64);
    expect(observedCliVersionOf(raw(init(longest)))).toBe(longest);
    expect(() => observedCliVersionOf(randomBytes(512))).not.toThrow();
    expect(observedCliVersionOf(randomBytes(512))).toBeNull();
  });
});

describe('T871 refusal cleanup controls', () => {
  it('T871-3 carries a failed lease finish on a child refusal', async () => {
    const w = makeWorld({
      childMode: 'bad-frame',
      finishImpl: async () => ({ ok: false, reason: 'cleanup_unverified', retained: [] }),
    });
    expect(await refusalOf(w)).toMatchObject({
      code: 'child_result_invalid',
      cleanupCode: 'lease_finish_unverified',
    });
    expect(w.broker.finishCalls).toHaveLength(1);
  });
  it('T871-3 preserves a failed finish through the proof refusal', async () => {
    const w = makeWorld({
      lease: (base) => {
        Object.defineProperty(base, 'mounts', { value: [] });
        return base;
      },
      finishImpl: async () => ({ ok: false, reason: 'cleanup_unverified', retained: [] }),
    });
    expect(await drive(w.port.prove!(w.req, {}))).toMatchObject({
      ok: false,
      code: 'prepare_failed',
      cleanupCode: 'lease_finish_unverified',
    });
  });
  it('T871-4 directs an unverified scratch cleanup to recovery using a fixed code', async () => {
    const w = makeWorld();
    const ensure = fsSafe.ensureDirNoFollow;
    const create = vi.spyOn(fsSafe, 'ensureDirNoFollow').mockImplementation(async (...args) => {
      if (args[1] === 'home') throw new Error('scratch setup');
      return ensure(...args);
    });
    const remove = vi
      .spyOn(fsSafe, 'removeNoFollow')
      .mockRejectedValueOnce(new Error('private scratch'));
    try {
      expect(await refusalOf(w)).toMatchObject({
        code: 'store_unreachable',
        cleanupCode: 'recover_required',
      });
    } finally {
      remove.mockRestore();
      create.mockRestore();
    }
    expect(w.broker.finishCalls).toHaveLength(0);
  });
  it('T871-5 still finishes the lease and closes stores if the snapshot epilogue throws', async () => {
    const w = makeWorld();
    const original = w.options.startStores!;
    w.options.startStores = async (input) => {
      const stores = await original(input);
      return {
        ...stores,
        close: async () => {
          w.events.push('stores.close');
          await stores.close();
        },
      };
    };
    const entries = vi.spyOn(ResourceJournalClass.prototype, 'entries');
    const read = fsSafe.readFileNoFollow;
    const out = vi.spyOn(fsSafe, 'readFileNoFollow').mockImplementation(async (...args) => {
      const result = await read(...args);
      if (String(args[1]).endsWith('outcome.json'))
        entries.mockImplementationOnce(() => {
          throw new Error('epilogue');
        });
      return result;
    });
    try {
      expect(await refusalOf(w)).toMatchObject({ code: 'store_unreachable' });
    } finally {
      entries.mockRestore();
      out.mockRestore();
    }
    expect(w.broker.finishCalls).toHaveLength(1);
    expect(w.events.indexOf('finish')).toBeLessThan(w.events.indexOf('stores.close'));
    expect(w.events.indexOf('stores.close')).toBeLessThan(
      w.events.findIndex((e) => e.startsWith('docker:rm')),
    );
  });
  it('T871-5 closes stores when inspecting a malformed finish result throws', async () => {
    const w = makeWorld({
      childMode: 'bad-frame',
      finishImpl: async () =>
        Object.defineProperty({}, 'ok', {
          get() {
            throw new Error('finish result');
          },
        }),
    });
    const start = w.options.startStores!;
    w.options.startStores = async (input) => ({
      ...(await start(input)),
      close: async () => {
        w.events.push('stores.close');
      },
    });
    expect(await refusalOf(w)).toMatchObject({
      code: 'child_result_invalid',
      cleanupCode: 'lease_finish_unverified',
    });
    expect(w.events.indexOf('finish')).toBeLessThan(w.events.indexOf('stores.close'));
    expect(w.events.indexOf('stores.close')).toBeLessThan(
      w.events.findIndex((e) => e.startsWith('docker:rm')),
    );
  });
});
