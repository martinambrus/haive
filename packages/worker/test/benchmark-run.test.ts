import { CohortRefusal } from '../src/benchmark/cohort.js';
import { ChildLaunchError } from '../src/benchmark/isolated-runtime.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliTokenUsage, LivePriceRow } from '@haive/shared';
import { runResultSchema, type RunResult } from '@haive/module-benchmarks/contracts';
import { canonicalJson, PACK_LIMITS, sha256 } from '@haive/module-benchmarks/pack-codec';
import { BenchmarkStoreError, type RunRow } from '@haive/module-benchmarks/store';
import { visitCredentials } from '@haive/shared/credential-scan';
import type { InvocationEvidence } from '../src/queues/cli-exec/invocation-evidence.js';
import { ARTIFACT_LIMITS, ArtifactRefusal, ArtifactStore } from '../src/benchmark/artifacts.js';
import { replayRun } from '../src/benchmark/replay.js';
import { buildVerifierEvidence } from '../src/benchmark/verifier-evidence.js';
import { RunJournal } from '../src/benchmark/run-journal.js';
import { openRunBundle, RUN_MEMBER } from '../src/benchmark/run-bundle.js';
import type { SettledOutcome } from '../src/benchmark/settlement.js';
import type { CandidateTree } from '../src/benchmark/mutation.js';
import {
  cancelExperiment,
  finalizeIdempotent,
  recoverExperiment,
  runSlot,
  runSlots,
  type ObservationEvidence,
  type ObservationPort,
  type ObservationProof,
  type ObservationRequest,
  type RunDeps,
  type RunHookPoint,
  type RunStore,
} from '../src/benchmark/run.js';

const MODEL = 'claude-sonnet-5';
const PLAN = sha256('plan');
const NEG = process.env.BENCH_RUN_NEG ?? '';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});
const tempRoot = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'haive-run-'));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
};

class CrashError extends Error {}

const priceRow: LivePriceRow = {
  id: 'row-1',
  provider: 'claude-code',
  modelKey: MODEL,
  source: 'litellm',
  rates: {
    inputRate: 3,
    outputRate: 15,
    cacheReadRate: 0.3,
    cacheWriteRate: 3.75,
    cacheWrite1hRate: 6,
  },
  effectiveFrom: new Date('2026-01-01'),
};
const evidence = (over: Partial<InvocationEvidence> = {}): InvocationEvidence => ({
  raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: true },
  termination: { cause: 'exit', phase: 'after-create' },
  send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
  models: [{ channel: 'served', model: MODEL, source: 'stream-json' }],
  cleanup: { status: 'verified-absent' },
  cleanupChecks: [],
  cleanupFailures: [],
  ...over,
});
const usage = (): CliTokenUsage => ({
  inputTokens: 100,
  outputTokens: 50,
  totalTokens: 150,
  cacheReadTokens: 10,
  cacheCreationTokens: 5,
});
const outcome = (over: Partial<SettledOutcome> = {}): SettledOutcome => ({
  exitCode: 0,
  rawOutput: 'answer',
  errorMessage: null,
  tokenUsage: usage(),
  modelIdentity: {
    requested: MODEL,
    served: MODEL,
    billed: [],
    source: 'stream-json',
    match: 'exact',
  },
  evidence: evidence(),
  ...over,
});
const okEvidence = (over: Partial<ObservationEvidence> = {}): ObservationEvidence => ({
  outcome: outcome(),
  observedCliVersion: '2.1.0',
  effortDecision: { level: 'high', source: 'step' },
  prompts: { source: Buffer.from('source prompt'), final: Buffer.from('final prompt') },
  delivery: Buffer.from('delivery'),
  answer: Buffer.from('the answer'),
  parse: Buffer.from('{"ok":true}'),
  candidate: null,
  evidenceJson: { note: 'x' },
  provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', chosen: priceRow },
  postApplyHash: null,
  apply: null,
  ...over,
});

// ---- fakes ----
class Clock {
  private n = 0;
  private m = 0;
  readonly now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + ++this.n * 1000);
  readonly monotonic = () => (this.m += 7);
}

interface PortOpts {
  preflight?: { ok: true } | { ok: false; code: string };
  execute?: (req: ObservationRequest) => Promise<ObservationEvidence> | ObservationEvidence;
  prove?: ObservationPort['prove'];
}
class FakePort implements ObservationPort {
  executeCalls = 0;
  preflightCalls = 0;
  inflight = 0;
  maxInflight = 0;
  claimLostFor = new Set<string>();
  executeOpts: unknown[] = [];
  prove?: ObservationPort['prove'];
  constructor(public opts: PortOpts = {}) {
    if (opts.prove) this.prove = opts.prove;
  }
  async preflight() {
    this.preflightCalls += 1;
    return this.opts.preflight ?? { ok: true as const };
  }
  async execute(req: ObservationRequest, opts?: unknown) {
    this.executeOpts.push(opts);
    if (req.run && this.claimLostFor.has(req.run.id)) throw new Error('executed after lost claim');
    this.executeCalls += 1;
    this.inflight += 1;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      return this.opts.execute ? await this.opts.execute(req) : okEvidence();
    } finally {
      this.inflight -= 1;
    }
  }
}

const SLOT_COUNT = 4;
class FakeStore implements RunStore {
  runs = new Map<string, RunRow>();
  reserveCalls = 0;
  reserveFail: (n: number, slotId: string) => string | null = () => null;
  status: 'open' | 'completed' | 'cancelled' = 'open';
  readonly experimentId = randomUUID();
  constructor(
    private readonly clock: Clock,
    private readonly flaw = NEG,
  ) {}
  policy() {
    const snapshot = {
      stepId: 'step-1',
      fixtureId: 'fixture-1',
      unitId: 'unit-1',
      agentId: null,
      seat: null,
      build: 'build-1',
      sourceHash: sha256('s'),
      sourcePromptHash: sha256('sp'),
      finalPromptHash: sha256('fp'),
      fixtureHash: sha256('fx'),
      providerSnapshot: {},
      requestedModel: MODEL,
      effort: 'high',
      effortSource: 'step',
      cliVersion: '2.1.0',
      imageIdentity: null,
    };
    return {
      cells: [{ id: 'cell-1', snapshot }],
      slots: Array.from({ length: SLOT_COUNT }, (_, i) => ({
        id: `slot-${i + 1}`,
        cellId: 'cell-1',
        phase: 'main',
        runIndex: i,
      })),
      limits: { maxCalls: SLOT_COUNT, wallMs: 60_000 },
      graderVersion: 'g1',
      admission: {
        schemaVersion: 1,
        planHash: PLAN,
        aggregate: { calls: SLOT_COUNT, tokens: null, usd: null },
        judge: { calls: 0, tokens: null, usd: null },
        contestantEnvelope: { tokens: 1000, usd: 1 },
        judgeSlots: [],
      },
    };
  }
  experiment: Record<string, unknown> | null = null;
  packRow: Record<string, unknown> | null = {
    packId: 'pack-1',
    inputHash: sha256('in'),
    keyHash: sha256('key'),
    manifest: { packId: 'pack-1', marker: 1 },
    artifactRef: `artifact:pack:sha256:${sha256('pack')}`,
  };
  async getExperiment(id: string) {
    if (id !== this.experimentId) return null;
    this.experiment ??= {
      id: this.experimentId,
      packId: 'pack-1',
      inputHash: sha256('in'),
      keyHash: sha256('key'),
      cohort: {},
      cohortHash: sha256('c'),
      policy: this.policy(),
      status: this.status,
      createdAt: this.clock.now().toISOString(),
      endedAt: null,
    };
    return { ...this.experiment, status: this.status } as never;
  }
  async getPack() {
    return this.packRow as never;
  }
  async reserveRun(experimentId: string, slotId: string) {
    this.reserveCalls += 1;
    const fail = this.reserveFail(this.reserveCalls, slotId);
    if (this.flaw === 'leaky' && fail) this.insert(slotId);
    if (fail) throw new BenchmarkStoreError(fail as never);
    if (this.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    if (!this.policy().slots.some((s) => s.id === slotId))
      throw new BenchmarkStoreError('slot_undeclared');
    if ([...this.runs.values()].some((r) => r.slotId === slotId))
      throw new BenchmarkStoreError('slot_taken');
    void experimentId;
    return this.insert(slotId);
  }
  private insert(slotId: string): RunRow {
    const slot = this.policy().slots.find((s) => s.id === slotId)!;
    const row = {
      id: randomUUID(),
      experimentId: this.experimentId,
      slotId,
      phase: slot.phase,
      runIndex: slot.runIndex,
      packId: 'pack-1',
      inputHash: sha256('in'),
      keyHash: sha256('key'),
      cohortHash: sha256('c'),
      snapshot: this.policy().cells[0]!.snapshot,
      dispatchedAt: null,
      outcome: null,
      result: null,
      createdAt: this.clock.now().toISOString(),
      endedAt: null,
    } as unknown as RunRow;
    this.runs.set(row.id, row);
    return { ...row };
  }
  async markRunDispatched(id: string) {
    const row = this.runs.get(id);
    if (!row) throw new BenchmarkStoreError('run_missing');
    if (row.outcome !== null) throw new BenchmarkStoreError('run_already_finalized');
    if (this.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    if (row.dispatchedAt !== null && this.flaw !== 'noncas')
      throw new BenchmarkStoreError('run_already_dispatched');
    row.dispatchedAt = this.clock.now().toISOString();
    return { ...row };
  }
  async getRunBySlot(_e: string, slotId: string) {
    const row = [...this.runs.values()].find((r) => r.slotId === slotId);
    return row ? { ...row } : null;
  }
  async getRun(id: string) {
    const row = this.runs.get(id);
    return row ? { ...row } : null;
  }
  async listUnfinalizedRuns() {
    return [...this.runs.values()].filter((r) => r.outcome === null).map((r) => ({ ...r }));
  }
  async finalizeRun(id: string, value: unknown) {
    const result = runResultSchema.parse(value);
    const row = this.runs.get(id);
    if (!row) throw new BenchmarkStoreError('run_missing');
    if (row.outcome !== null && this.flaw !== 'overwrite')
      throw new BenchmarkStoreError('run_already_finalized');
    const zero = result.admissionUsage?.tokens === 0 || result.admissionUsage?.usd === 0;
    if (row.dispatchedAt !== null && zero) throw new BenchmarkStoreError('admission_usage_zero');
    row.outcome = result.outcome;
    row.result = result;
    row.endedAt = result.endedAt;
    return { ...row };
  }
  async finishExperiment(_id: string, status: 'completed' | 'cancelled') {
    if (this.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    this.status = status;
  }
}

interface World {
  root: string;
  clock: Clock;
  store: FakeStore;
  port: FakePort;
  hooks: { at(p: RunHookPoint): void };
  crashAt: RunHookPoint | null;
}
function world(port = new FakePort(), store?: FakeStore): World {
  const clock = new Clock();
  return {
    root: tempRoot(),
    clock,
    store: store ?? new FakeStore(clock),
    port,
    hooks: { at() {} },
    crashAt: null,
  };
}
/** A fresh controller over the same store, journal and artifact directories. */
async function deps(w: World, over: Partial<RunDeps> = {}): Promise<RunDeps> {
  return {
    store: w.store,
    journal: new RunJournal(w.root),
    artifacts: await ArtifactStore.open(w.root),
    port: w.port,
    loadPack: async () => w.store.packRow!.manifest as never,
    now: w.clock.now,
    monotonic: w.clock.monotonic,
    hooks: {
      at: (p) => {
        if (w.crashAt === p) throw new CrashError(p);
      },
    },
    maxInFlight: 4,
    ...over,
  };
}
const input = (w: World, slot = 'slot-1', over: Record<string, unknown> = {}) => ({
  experimentId: w.store.experimentId,
  slotId: slot,
  approvedPlanHash: PLAN,
  accountRef: 'account-1',
  ...over,
});
const only = (w: World) => [...w.store.runs.values()];
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(path.join(dir, d.name)) : [path.join(dir, d.name)],
  );
const flagged = (text: string) => {
  let hit = false;
  visitCredentials(text, () => {
    hit = true;
  });
  return hit;
};
const finalizedResult = (r: Awaited<ReturnType<typeof runSlot>>): RunResult => {
  if (r.status !== 'finalized') throw new Error(`not finalized: ${r.status}`);
  return r.result;
};

// ---- controls ----
describe('(a) one slot, two concurrent runSlot', () => {
  it('sends exactly once and finalizes one row', async () => {
    const w = world();
    const [a, b] = await Promise.all([
      runSlot(await deps(w), input(w)),
      runSlot(await deps(w), input(w)),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(w.port.executeCalls).toBe(1);
    expect(statuses.filter((s) => s === 'finalized')).toHaveLength(1);
    const other = [a, b].find((r) => r.status !== 'finalized')!;
    expect(['lost_claim', 'already_finalized', 'in_flight']).toContain(other.status);
    expect(only(w)).toHaveLength(1);
    expect(only(w)[0]!.outcome).not.toBeNull();
  });
});

describe('(a2) only the claim winner writes the journal', () => {
  it('a contender that loses the claim returns lost_claim and never writes', async () => {
    const w = world();
    const d = await deps(w);
    const writes: string[] = [];
    const realWrite = d.journal.write.bind(d.journal);
    d.journal.write = async (entry) => {
      writes.push(entry.runId);
      return realWrite(entry);
    };
    // The winner stamps the run between this contender's reservation and its claim.
    d.hooks = {
      at: (p) => void (p === 'after_reserve' && w.store.markRunDispatched(only(w)[0]!.id)),
    };
    const r = await runSlot(d, input(w));
    expect(r.status).toBe('lost_claim');
    expect(writes).toEqual([]);
    expect(w.port.executeCalls).toBe(0);
    expect(await d.journal.read(only(w)[0]!.id)).toBeNull();
  });
});

describe('(b) crash at each hook point, fresh controller recovers', () => {
  const points: RunHookPoint[] = [
    'after_reserve',
    'after_dispatch',
    'after_execute',
    'after_publish',
    'after_finalize',
  ];
  it.each(points)('%s', async (point) => {
    const w = world();
    w.crashAt = point;
    await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    const run = only(w)[0]!;
    const crashedExecutes = w.port.executeCalls;
    expect(crashedExecutes).toBe(point === 'after_reserve' || point === 'after_dispatch' ? 0 : 1);
    // Only the claim winner writes: a crash before the claim leaves no entry at all.
    if (point === 'after_reserve') expect(await new RunJournal(w.root).read(run.id)).toBeNull();

    const fresh = await deps(w);
    const intended = (await fresh.journal.read(run.id))?.intended ?? null;
    const recovered = await recoverExperiment(fresh, { experimentId: w.store.experimentId });
    const again = await runSlot(await deps(w), input(w));

    if (point === 'after_reserve') {
      expect(recovered.skipped).toEqual([run.id]);
      expect(finalizedResult(again).outcome).toBe('succeeded');
      expect(w.port.executeCalls).toBe(1);
    } else {
      expect(again.status).toBe('already_finalized');
      expect(w.port.executeCalls).toBe(crashedExecutes);
    }
    expect(only(w)).toHaveLength(1);
    const row = only(w)[0]!;
    if (point === 'after_dispatch' || point === 'after_execute') {
      expect(recovered.unknown).toEqual([run.id]);
      expect(row.result!.outcome).toBe('unknown');
      expect(row.result!.admissionUsage).toBeUndefined();
      expect(row.result!.artifactRef).toBeNull();
    }
    if (point === 'after_publish') {
      expect(recovered.finalized).toEqual([run.id]);
      expect(intended).not.toBeNull();
      expect(canonicalJson(row.result)).toBe(canonicalJson(intended));
      expect(row.result!.artifactRef).not.toBeNull();
    }
    if (point === 'after_finalize') expect(recovered).toMatchObject({ finalized: [], unknown: [] });
    const entry = await fresh.journal.read(run.id);
    expect(entry?.phase).toBe('finalized');
    if (point === 'after_publish' || point === 'after_finalize') {
      const bundle = await fresh.artifacts.getBundle(entry!.bundleRef!);
      expect(await bundle.member(RUN_MEMBER.answer)).toEqual(Buffer.from('the answer'));
      expect(row.result!.artifactRef).toBe(entry!.bundleRef);
    }
  });

  it('reconciles a journal left behind a finalized row', async () => {
    const w = world();
    w.crashAt = 'after_publish';
    await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    const run = only(w)[0]!;
    const d = await deps(w);
    await w.store.finalizeRun(run.id, (await d.journal.read(run.id))!.intended);
    const recovered = await recoverExperiment(d, { experimentId: w.store.experimentId });
    expect(recovered.reconciled).toEqual([run.id]);
    expect((await d.journal.read(run.id))?.phase).toBe('finalized');
  });

  it('a crash between the unknown journal write and its finalization reuses the journalled result', async () => {
    const w = world();
    w.crashAt = 'after_dispatch';
    await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    const run = only(w)[0]!;
    const d = await deps(w);
    const failing = { ...w.store, finalizeRun: () => Promise.reject(new CrashError('x')) };
    await expect(
      recoverExperiment(
        { ...d, store: Object.assign(Object.create(w.store), failing) },
        { experimentId: w.store.experimentId },
      ),
    ).rejects.toBeInstanceOf(CrashError);
    const journalled = (await d.journal.read(run.id))!.intended!;
    expect(journalled.outcome).toBe('unknown');
    const clockAdvance = w.clock.now();
    expect(clockAdvance.getTime()).toBeGreaterThan(Date.parse(journalled.endedAt));
    await recoverExperiment(await deps(w), { experimentId: w.store.experimentId });
    expect(canonicalJson(only(w)[0]!.result)).toBe(canonicalJson(journalled));
  });
});

describe('(c) finalizeIdempotent', () => {
  const intended = (over: Record<string, unknown> = {}) =>
    runResultSchema.parse({
      outcome: 'cancelled',
      exclusions: [],
      startedAt: null,
      endedAt: '2026-01-01T00:00:00.000Z',
      durationMs: null,
      effortDecision: null,
      servedModel: null,
      usage: null,
      cost: null,
      tools: null,
      touchedTests: [],
      artifactRef: null,
      preApplyHash: null,
      postApplyHash: null,
      admissionUsage: { tokens: 0, usd: 0 },
      ...over,
    });
  it('exact duplicate returns the row, a conflicting one is refused and changes nothing', async () => {
    const w = world();
    const run = await w.store.reserveRun(w.store.experimentId, 'slot-1');
    const first = await finalizeIdempotent(w.store, run.id, intended());
    expect(first).toMatchObject({ ok: true });
    const dup = await finalizeIdempotent(w.store, run.id, intended());
    expect(dup).toMatchObject({ ok: true });
    const before = canonicalJson(only(w)[0]!.result);
    const conflict = await finalizeIdempotent(
      w.store,
      run.id,
      intended({ endedAt: '2026-01-01T00:00:01.000Z' }),
    );
    expect(conflict).toEqual({ ok: false, code: 'conflict' });
    expect(canonicalJson(only(w)[0]!.result)).toBe(before);
  });
  it('any other store code is finalize_refused', async () => {
    const w = world();
    const r = await finalizeIdempotent(w.store, randomUUID(), intended());
    expect(r).toEqual({ ok: false, code: 'finalize_refused' });
  });
  /** A run listed unfinalized and finalized by another writer before this controller finalizes it. */
  const racing = (w: World, result: (journalled: RunResult) => unknown) =>
    Object.assign(Object.create(w.store), {
      listUnfinalizedRuns: async (id: string) => {
        const rows = await w.store.listUnfinalizedRuns();
        const journal = new RunJournal(w.root);
        for (const r of rows)
          await w.store.finalizeRun(r.id, result((await journal.read(r.id))!.intended!));
        void id;
        return rows;
      },
    }) as RunStore;
  const published = async () => {
    const w = world();
    w.crashAt = 'after_publish';
    await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    return w;
  };
  it('recovery accepts a row another writer finalized with the identical result', async () => {
    const w = await published();
    const run = only(w)[0]!;
    const d = await deps(w, { store: racing(w, (journalled) => journalled) });
    const recovered = await recoverExperiment(d, { experimentId: w.store.experimentId });
    expect(recovered.finalized).toEqual([run.id]);
    expect(recovered.skipped).toEqual([]);
  });
  it('recovery never overwrites a differing finalized row', async () => {
    const w = await published();
    const run = only(w)[0]!;
    const other = (journalled: RunResult) => ({
      ...journalled,
      endedAt: '2026-01-01T00:00:09.000Z',
    });
    const d = await deps(w, { store: racing(w, other) });
    const recovered = await recoverExperiment(d, { experimentId: w.store.experimentId });
    expect(recovered.finalized).toEqual([]);
    expect(recovered.skipped).toEqual([run.id]);
    expect(only(w)[0]!.result!.endedAt).toBe('2026-01-01T00:00:09.000Z');
  });
});

describe('(d) settlement hookup', () => {
  it.each([true, false])(
    'T871-review-2 cancels before reserving after preflight (ready=%s)',
    async (ok) => {
      const w = world();
      const ac = new AbortController();
      w.port.preflight = async () => {
        ac.abort();
        return ok ? { ok: true } : { ok: false, code: 'blocked' };
      };
      expect(await runSlot(await deps(w), input(w, 'slot-1', { signal: ac.signal }))).toEqual({
        status: 'cancelled',
        dispatchedAt: null,
      });
      expect(w.store.reserveCalls).toBe(0);
      expect(only(w)).toEqual([]);
      expect(w.port.executeCalls).toBe(0);
    },
  );

  it('T871-review-2 still settles an existing unsent reservation after preflight abort', async () => {
    const w = world();
    const ac = new AbortController();
    const row = await w.store.reserveRun(w.store.experimentId, 'slot-1');
    w.port.preflight = async () => {
      ac.abort();
      return { ok: false, code: 'blocked' };
    };
    const r = await runSlot(await deps(w), input(w, 'slot-1', { signal: ac.signal }));
    expect(finalizedResult(r).outcome).toBe('cancelled');
    expect(only(w)).toHaveLength(1);
    expect(only(w)[0]!.id).toBe(row.id);
    expect(only(w)[0]!.dispatchedAt).toBeNull();
    expect(w.store.reserveCalls).toBe(1);
    expect(w.port.executeCalls).toBe(0);
  });

  it('unsent cancellation finalizes {0,0} without a send or a stamp', async () => {
    const w = world();
    const ac = new AbortController();
    const d = await deps(w, {
      hooks: {
        at: (p) => {
          if (p === 'after_reserve') ac.abort();
        },
      },
    });
    const r = await runSlot(d, input(w, 'slot-1', { signal: ac.signal }));
    const result = finalizedResult(r);
    expect(result.outcome).toBe('cancelled');
    expect(result.admissionUsage).toEqual({ tokens: 0, usd: 0 });
    expect(w.port.executeCalls).toBe(0);
    expect(only(w)[0]!.dispatchedAt).toBeNull();
    expect(await d.journal.read(only(w)[0]!.id)).toBeNull();
  });
  it('a thrown execute is unknown and never zero', async () => {
    const w = world(
      new FakePort({
        execute: () => {
          throw new Error('boom');
        },
      }),
    );
    const result = finalizedResult(await runSlot(await deps(w), input(w)));
    expect(result.outcome).toBe('unknown');
    expect(result.admissionUsage).toBeUndefined();
    expect(result.startedAt).not.toBeNull();
    expect(w.port.executeCalls).toBe(1);
  });
  it('success carries measured admission usage and durations from the clocks', async () => {
    const w = world();
    const result = finalizedResult(await runSlot(await deps(w), input(w)));
    expect(result.outcome).toBe('succeeded');
    expect(result.admissionUsage?.tokens).toBeGreaterThan(0);
    expect(result.durationMs).toBe(7);
    expect(Date.parse(result.endedAt)).toBeGreaterThanOrEqual(Date.parse(result.startedAt!));
  });
  it('stores the duration the port measured, and falls back to the clock when it gave none', async () => {
    for (const [durationMs, expected] of [
      [5000, 5000],
      [0, 0],
      [undefined, 7],
      [-1, 7],
      [Number.NaN, 7],
    ] as const) {
      const w = world(new FakePort({ execute: () => okEvidence({ durationMs }) }));
      const result = finalizedResult(await runSlot(await deps(w), input(w)));
      expect(result.durationMs).toBe(expected);
    }
  });
  it('deadline and cancel evidence map through settleSafely', async () => {
    for (const [cause, expected] of [
      ['deadline', 'timed_out'],
      ['cancel', 'cancelled'],
    ] as const) {
      const w = world(
        new FakePort({
          execute: () =>
            okEvidence({
              outcome: outcome({
                exitCode: null,
                evidence: evidence({ termination: { cause, phase: 'after-create' } }),
              }),
            }),
        }),
      );
      const result = finalizedResult(await runSlot(await deps(w), input(w)));
      expect(result.outcome).toBe(expected);
      expect(result.admissionUsage).toBeUndefined();
    }
  });
});

describe('(e) a secret in the answer', () => {
  it('is refused structurally and never reaches disk or the result', async () => {
    const secret = ['sk', '-', randomBytes(24).toString('hex')].join('');
    expect(flagged(secret)).toBe(true);
    const w = world(
      new FakePort({ execute: () => okEvidence({ answer: Buffer.from(`answer ${secret}`) }) }),
    );
    const r = await runSlot(await deps(w), input(w));
    const result = finalizedResult(r);
    expect(result.exclusions).toContain('secret_refused');
    expect(result).toMatchObject({
      secretRefusal: { rule: 'provider key', member: 'answer', line: 1 },
    });
    expect(result.artifactRef).toBeNull();
    expect(result.usage).toBeNull();
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(JSON.stringify(only(w)[0])).not.toContain(secret);
    for (const f of files(w.root)) expect(readFileSync(f, 'latin1')).not.toContain(secret);
    const entry = await (await deps(w)).journal.read(only(w)[0]!.id);
    expect(entry?.bundleRef).toBeNull();
    expect(entry?.phase).toBe('finalized');
    const blobs = path.join((await ArtifactStore.open(w.root)).root, 'blobs');
    expect(files(blobs)).toEqual([]);
  });
});

describe('(e2) a truncated answer', () => {
  it('publishes an incomplete evidence member incomplete', async () => {
    const w = world(
      new FakePort({ execute: () => okEvidence({ incomplete: [RUN_MEMBER.evidence] }) }),
    );
    const d = await deps(w);
    const r = await runSlot(d, input(w));
    const view = openRunBundle(await d.artifacts.getBundle(finalizedResult(r).artifactRef!));
    expect(view.isComplete(RUN_MEMBER.evidence)).toBe(false);
    expect(view.isComplete(RUN_MEMBER.answer)).toBe(true);
  });

  it('publishes the answer member incomplete and replay refuses artifact_incomplete', async () => {
    const w = world(
      new FakePort({
        execute: () => okEvidence({ incomplete: [RUN_MEMBER.answer] }),
      }),
    );
    const d = await deps(w);
    const r = await runSlot(d, input(w));
    const ref = finalizedResult(r).artifactRef!;
    const view = openRunBundle(await d.artifacts.getBundle(ref));
    expect(view.isComplete(RUN_MEMBER.answer)).toBe(false);
    expect(view.isComplete(RUN_MEMBER.evidence)).toBe(true);
    const row = w.store.packRow!;
    const manifest = { inputs: { fixtures: [{ unitId: 'unit-1', applyMode: 'none' }] } };
    const store = {
      getRun: (id: string) => w.store.getRun(id),
      getPack: async () => ({ ...row, manifest }) as never,
      getGrade: async () => null,
      listGrades: async () => ({ items: [], nextCursor: null }),
      appendGrade: async () => {
        throw new Error('graded a truncated answer');
      },
    };
    await expect(
      replayRun(
        {
          store: store as never,
          artifacts: d.artifacts,
          loadPack: async () => ({ manifest }) as never,
          restoreBase: async () => {
            throw new Error('unreachable');
          },
          parseAnswer: () => ({}),
          scratchParent: w.root,
          builds: { apply: null, parser: 'p', grader: 'g' },
        },
        { runId: only(w)[0]!.id, graderVersion: 'g1' },
      ),
    ).rejects.toMatchObject({ code: 'artifact_incomplete' });
  });
});

describe('(f) readiness refusals never reserve or send', () => {
  const cases: [string, (w: World) => Record<string, unknown>, string][] = [
    ['unregistered pack', (w) => ((w.store.packRow = null), {}), 'pack_unavailable'],
    ['plan hash mismatch', () => ({ approvedPlanHash: sha256('other') }), 'plan_not_approved'],
    ['empty account ref', () => ({ accountRef: '' }), 'account_ref_missing'],
    ['unknown slot', () => ({ slotId: 'slot-99' }), 'slot_undeclared'],
    ['unknown experiment', () => ({ experimentId: randomUUID() }), 'experiment_missing'],
  ];
  it.each(cases)('%s', async (_n, mutate, code) => {
    const w = world();
    const over = mutate(w);
    const r = await runSlot(await deps(w), input(w, 'slot-1', over));
    expect(r).toMatchObject({ status: 'refused', code });
    expect(w.store.reserveCalls).toBe(0);
    expect(w.port.executeCalls).toBe(0);
    expect(only(w)).toHaveLength(0);
  });
  it('pack manifest differing from the artifact copy', async () => {
    const w = world();
    const d = await deps(w, { loadPack: async () => ({ other: 1 }) as never });
    expect(await runSlot(d, input(w))).toMatchObject({
      status: 'refused',
      code: 'pack_unavailable',
    });
    expect(w.store.reserveCalls).toBe(0);
  });
  it('port preflight refusal carries the port code as detail', async () => {
    const w = world(new FakePort({ preflight: { ok: false, code: 'no_profile' } }));
    const r = await runSlot(await deps(w), input(w));
    expect(r).toMatchObject({ status: 'refused', code: 'preflight_refused', detail: 'no_profile' });
    expect(w.store.reserveCalls).toBe(0);
    expect(w.port.executeCalls).toBe(0);
  });
  it('experiment without admission and a closed experiment', async () => {
    const w = world();
    (w.store as unknown as { policy: () => unknown }).policy = () => ({
      ...FakeStore.prototype.policy.call(w.store),
      admission: undefined,
    });
    expect(await runSlot(await deps(w), input(w))).toMatchObject({ code: 'admission_missing' });
    const w2 = world();
    w2.store.status = 'cancelled';
    expect(await runSlot(await deps(w2), input(w2))).toMatchObject({ code: 'experiment_not_open' });
    expect(w2.store.reserveCalls).toBe(0);
  });
});

describe('(g) admission refusal leaves nothing behind', () => {
  it.each(['admission_budget_exceeded', 'admission_envelope_unknown'])('%s', async (code) => {
    const w = world();
    w.store.reserveFail = () => code;
    const r = await runSlot(await deps(w), input(w));
    expect(r).toMatchObject({ status: 'refused', code });
    expect(only(w)).toHaveLength(0);
    expect(await (await deps(w)).journal.list()).toHaveLength(0);
    expect(w.port.executeCalls).toBe(0);
  });
});

describe('(h) recovery and cancellation', () => {
  it('T871-2 leaves contestants stamped at the cutoff live and untouched', async () => {
    const w = world();
    w.crashAt = 'after_dispatch';
    await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
    const row = only(w)[0]!;
    const d = await deps(w);
    const before = await d.journal.read(row.id);
    const report = await recoverExperiment(d, {
      experimentId: w.store.experimentId,
      stampedBefore: row.dispatchedAt!,
    });
    expect(report).toMatchObject({ live: [row.id], unknown: [] });
    expect(only(w)[0]!.outcome).toBeNull();
    expect(await d.journal.read(row.id)).toEqual(before);
  });
  it('recoverExperiment is idempotent and never touches the port', async () => {
    const w = world();
    w.crashAt = 'after_dispatch';
    await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    const preflights = w.port.preflightCalls;
    const first = await recoverExperiment(await deps(w), { experimentId: w.store.experimentId });
    const snapshot = canonicalJson(only(w).map((r) => r.result));
    const second = await recoverExperiment(await deps(w), { experimentId: w.store.experimentId });
    expect(first.unknown).toHaveLength(1);
    expect(second).toEqual({ finalized: [], unknown: [], skipped: [], reconciled: [] });
    expect(canonicalJson(only(w).map((r) => r.result))).toBe(snapshot);
    expect(w.port.executeCalls).toBe(0);
    expect(w.port.preflightCalls).toBe(preflights);
  });
  it('cancelExperiment stops claims first, settles unsent {0,0} and stamped unknown', async () => {
    const w = world();
    const store = w.store;
    const unsent = await store.reserveRun(store.experimentId, 'slot-1');
    const stamped = await store.reserveRun(store.experimentId, 'slot-2');
    await store.markRunDispatched(stamped.id);
    const counts = await cancelExperiment(await deps(w), { experimentId: store.experimentId });
    expect(store.status).toBe('cancelled');
    expect(counts).toEqual({ cancelled: 1, finalized: 0, unknown: 1 });
    const a = store.runs.get(unsent.id)!.result!;
    const b = store.runs.get(stamped.id)!.result!;
    expect(await new RunJournal(w.root).read(unsent.id)).toBeNull();
    expect(a.outcome).toBe('cancelled');
    expect(a.admissionUsage).toEqual({ tokens: 0, usd: 0 });
    expect(b.outcome).toBe('unknown');
    expect(b.admissionUsage).toBeUndefined();
    expect(w.port.executeCalls).toBe(0);
    const again = await cancelExperiment(await deps(w), { experimentId: store.experimentId });
    expect(again).toEqual({ cancelled: 0, finalized: 0, unknown: 0 });
  });
  it('a stamped unfinalized run is never redispatched by runSlot', async () => {
    const w = world();
    w.crashAt = 'after_dispatch';
    await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
    w.crashAt = null;
    const r = await runSlot(await deps(w), input(w));
    expect(r.status).toBe('in_flight');
    expect(w.port.executeCalls).toBe(0);
    w.crashAt = 'after_publish';
    const w2 = world();
    w2.crashAt = 'after_publish';
    await expect(runSlot(await deps(w2), input(w2))).rejects.toBeInstanceOf(CrashError);
    w2.crashAt = null;
    expect(await runSlot(await deps(w2), input(w2))).toMatchObject({
      status: 'refused',
      code: 'recovery_required',
    });
    expect(w2.port.executeCalls).toBe(1);
  });
  it('a lost claim never sends', async () => {
    const w = world();
    const run = await w.store.reserveRun(w.store.experimentId, 'slot-1');
    await w.store.markRunDispatched(run.id);
    w.port.claimLostFor.add(run.id);
    const real = w.store.getRunBySlot.bind(w.store);
    let calls = 0;
    w.store.getRunBySlot = async (e, s) => {
      calls += 1;
      const row = await real(e, s);
      return calls === 1 && row ? { ...row, dispatchedAt: null } : row;
    };
    const r = await runSlot(await deps(w), input(w));
    expect(r.status).toBe('lost_claim');
    expect(w.port.executeCalls).toBe(0);
  });
});

describe('(i) runSlots', () => {
  it('never has more than min(concurrency, maxInFlight) executes in flight', async () => {
    const gates: (() => void)[] = [];
    const arrivals: (() => void)[] = [];
    const port = new FakePort({
      execute: () =>
        new Promise<ObservationEvidence>((resolve) => {
          gates.push(() => resolve(okEvidence()));
          arrivals.splice(0).forEach((f) => f());
        }),
    });
    const arrived = (n: number): Promise<void> =>
      gates.length >= n
        ? Promise.resolve()
        : new Promise<void>((r) => arrivals.push(r)).then(() => arrived(n));
    const w = world(port);
    const done = runSlots(await deps(w, { maxInFlight: 4 }), {
      ...input(w),
      slotIds: ['slot-1', 'slot-2', 'slot-3', 'slot-4'],
      concurrency: 2,
    });
    // A slot that ends without reaching execute stops later ones: without this the wait never ends.
    const endedEarly = done.then((o) => {
      throw new Error(
        `runSlots ended after ${gates.length} executes: ${JSON.stringify(o.results.map((r) => r.result))}`,
      );
    });
    endedEarly.catch(() => {});
    const reachedExecute = (n: number) => Promise.race([arrived(n), endedEarly]);
    await reachedExecute(2);
    expect(port.inflight).toBe(2);
    expect(port.executeCalls).toBe(2);
    for (let released = 0; released < 4; released += 1) {
      await reachedExecute(released + 1);
      gates[released]!();
    }
    const out = await done;
    expect(port.executeCalls).toBe(4);
    expect(port.maxInflight).toBe(2);
    expect(out.results.map((r) => r.result.status)).toEqual(Array(4).fill('finalized'));
    // No timer here: each wait is for the next execute, so a loaded runner only makes it slow.
    // It overran the 20 s default twice on CI and passed on rerun.
  }, 60_000);
  it('maxInFlight caps a larger concurrency', async () => {
    const w = world(new FakePort());
    const out = await runSlots(await deps(w, { maxInFlight: 1 }), {
      ...input(w),
      slotIds: ['slot-1', 'slot-2', 'slot-3'],
      concurrency: 3,
    });
    expect(w.port.maxInflight).toBe(1);
    expect(out.results).toHaveLength(3);
  });
  it('stops starting new slots after a budget refusal', async () => {
    const w = world();
    w.store.reserveFail = (n) => (n === 2 ? 'admission_budget_exceeded' : null);
    const out = await runSlots(await deps(w), {
      ...input(w),
      slotIds: ['slot-1', 'slot-2', 'slot-3', 'slot-4'],
      concurrency: 1,
    });
    expect(out.results.map((r) => r.result.status)).toEqual(['finalized', 'refused']);
    expect(out.notStarted).toEqual(['slot-3', 'slot-4']);
    expect(w.port.executeCalls).toBe(1);
  });
});

describe('candidate trees', () => {
  const file = (p: string, text: string) => ({
    path: p,
    mode: '100644' as const,
    sha256: sha256(Buffer.from(text)),
    bytes: Buffer.byteLength(text),
  });
  const tree = (fl: ReturnType<typeof file>[], dirs: string[] = []): CandidateTree => ({
    files: fl,
    directories: dirs,
    directoryModes: dirs.map((p) => ({ path: p, mode: '0755' })),
    hash: sha256(JSON.stringify([fl, dirs])),
    excluded: [],
    violations: [],
  });
  it('publishes the manifest and the added or modified blobs', async () => {
    const base = tree([file('a.txt', 'one')]);
    const result = tree([file('a.txt', 'two'), file('b.txt', 'new')]);
    const blobs = new Map([
      [sha256(Buffer.from('two')), Buffer.from('two')],
      [sha256(Buffer.from('new')), Buffer.from('new')],
    ]);
    const w = world(
      new FakePort({
        execute: () =>
          okEvidence({ candidate: { base, result, blobs }, postApplyHash: sha256('post') }),
      }),
    );
    const r = finalizedResult(await runSlot(await deps(w), input(w)));
    expect(r.preApplyHash).toBe(result.hash);
    expect(r.postApplyHash).toBe(sha256('post'));
    const bundle = await (await ArtifactStore.open(w.root)).getBundle(r.artifactRef!);
    const names = bundle.manifest.members.map((m) => m.name);
    expect(names).toContain(RUN_MEMBER.mutationManifest);
    expect(names).toContain(`blob.${sha256(Buffer.from('two'))}`);
    expect(names).toContain(`blob.${sha256(Buffer.from('new'))}`);
  });
  it('names the repository path of a changed file that holds a secret', async () => {
    const secret = ['ghp', '_', randomBytes(18).toString('hex')].join('');
    const text = `line one\n${secret}\n`;
    const base = tree([file('src/a.txt', 'one')]);
    const result = tree([file('src/a.txt', text)]);
    const blobs = new Map([[sha256(Buffer.from(text)), Buffer.from(text)]]);
    const w = world(
      new FakePort({ execute: () => okEvidence({ candidate: { base, result, blobs } }) }),
    );
    const r = finalizedResult(await runSlot(await deps(w), input(w)));
    expect(r).toMatchObject({
      secretRefusal: {
        rule: 'provider key',
        member: `blob.${sha256(Buffer.from(text))}`,
        path: 'src/a.txt',
        line: 2,
      },
    });
    expect(JSON.stringify(r)).not.toContain(secret);
  });
  it('a refused manifest is published without it and settles apply_failed', async () => {
    const base = tree([file('a', 'x')]);
    const result = tree([file('a/x', 'y')], ['a']);
    const w = world(
      new FakePort({
        execute: () => okEvidence({ candidate: { base, result, blobs: new Map() } }),
      }),
    );
    const r = finalizedResult(await runSlot(await deps(w), input(w)));
    expect(r.outcome).toBe('succeeded');
    expect(r.exclusions).toContain('apply_failed');
    expect(r.admissionUsage?.tokens).toBeGreaterThan(0);
    const bundle = await (await ArtifactStore.open(w.root)).getBundle(r.artifactRef!);
    expect(bundle.manifest.members.map((m) => m.name)).not.toContain(RUN_MEMBER.mutationManifest);
  });
});

it('a controller clock behind the database stamp still finalizes, with the stamp as endedAt', async () => {
  const w = world();
  const behind = () => new Date(Date.UTC(2025, 11, 31, 0, 0, 0));
  const r = finalizedResult(await runSlot(await deps(w, { now: behind }), input(w)));
  expect(r.startedAt).not.toBeNull();
  expect(r.endedAt).toBe(r.startedAt);
});

describe('fix round 2', () => {
  const journalDir = async (w: World) =>
    path.join((await ArtifactStore.open(w.root)).root, 'journal');

  describe('A1 an output no artifact can hold still finalizes', () => {
    // small injected bounds reach the refusal branches; the production values are pinned apart
    const SMALL = 1024;
    it('pins the production bounds the injected ones stand in for', () => {
      expect(ARTIFACT_LIMITS.blobBytes).toBe(16 * 1024 * 1024);
      expect(PACK_LIMITS.jsonBytes).toBe(512 * 1024);
    });
    const settled = async (over: Partial<ObservationEvidence>, small: 'blob' | 'evidence') => {
      const w = world(new FakePort({ execute: () => okEvidence(over) }));
      const r = await runSlot(
        await deps(
          w,
          small === 'blob'
            ? { artifacts: await ArtifactStore.open(w.root, { limits: { blobBytes: SMALL } }) }
            : { evidenceLimits: { jsonBytes: SMALL } },
        ),
        input(w),
      );
      return { w, r };
    };
    const refusedShape = async (w: World, r: Awaited<ReturnType<typeof runSlot>>) => {
      const result = finalizedResult(r);
      expect(result.outcome).toBe('succeeded');
      expect(result.exclusions).toContain('output_overflow');
      expect(result.artifactRef).toBeNull();
      expect(result.usage).toBeNull();
      expect(result.admissionUsage).toBeUndefined();
      const entry = await (await deps(w)).journal.read(only(w)[0]!.id);
      expect(entry?.bundleRef).toBeNull();
      expect(entry?.phase).toBe('finalized');
    };
    it('an answer over the blob bound', async () => {
      const { w, r } = await settled({ answer: Buffer.alloc(SMALL + 1, 'a') }, 'blob');
      await refusedShape(w, r);
      expect(w.port.executeCalls).toBe(1);
    });
    it('an evidence object over the codec bound', async () => {
      const { w, r } = await settled({ evidenceJson: { big: 'x'.repeat(SMALL + 1) } }, 'evidence');
      await refusedShape(w, r);
    });
    it('any other artifact refusal is an infrastructure failure: it throws and recovery settles unknown', async () => {
      const w = world();
      const d = await deps(w);
      d.artifacts.putBundle = async () => {
        throw new ArtifactRefusal('corrupt');
      };
      await expect(runSlot(d, input(w))).rejects.toMatchObject({ code: 'corrupt' });
      const rec = await recoverExperiment(await deps(w), { experimentId: w.store.experimentId });
      expect(rec.unknown).toEqual([only(w)[0]!.id]);
      expect(only(w)[0]!.result!.outcome).toBe('unknown');
    });
  });

  describe('A2 runSlots', () => {
    const slots = ['slot-1', 'slot-2', 'slot-3', 'slot-4'];
    it('an abort before the start reserves nothing and starts nothing', async () => {
      const w = world();
      const ac = new AbortController();
      ac.abort();
      const out = await runSlots(await deps(w), {
        ...input(w),
        slotIds: slots,
        concurrency: 2,
        signal: ac.signal,
      });
      expect(w.store.reserveCalls).toBe(0);
      expect(w.port.executeCalls).toBe(0);
      expect(out.results).toEqual([]);
      expect(out.notStarted).toEqual(slots);
    });
    it('an abort after the first slot leaves the rest not started', async () => {
      const w = world();
      const ac = new AbortController();
      const d = await deps(w, {
        hooks: {
          at: (p) => {
            if (p === 'after_finalize') ac.abort();
          },
        },
      });
      const out = await runSlots(d, {
        ...input(w),
        slotIds: slots,
        concurrency: 1,
        signal: ac.signal,
      });
      expect(out.results.map((r) => r.slotId)).toEqual(['slot-1']);
      expect(out.notStarted).toEqual(['slot-2', 'slot-3', 'slot-4']);
      expect(w.store.reserveCalls).toBe(1);
    });
    it.each([
      ['its string code', Object.assign(new Error('secret words'), { code: 'EBOOM' }), 'EBOOM'],
      ['its class name', new CrashError('secret words'), 'CrashError'],
    ])(
      'a throwing lane records controller_error with %s and the other lane finishes',
      async (_n, err, detail) => {
        const gates: (() => void)[] = [];
        const arrivals: (() => void)[] = [];
        const port = new FakePort({
          execute: () =>
            new Promise<ObservationEvidence>((resolve) => {
              gates.push(() => resolve(okEvidence()));
              arrivals.splice(0).forEach((f) => f());
            }),
        });
        const realPreflight = port.preflight.bind(port);
        port.preflight = async () => {
          if (port.preflightCalls === 0) {
            port.preflightCalls += 1;
            throw err;
          }
          return realPreflight();
        };
        const w = world(port);
        let settledAs = '';
        const done = runSlots(await deps(w), { ...input(w), slotIds: slots, concurrency: 2 });
        done.then(
          () => (settledAs = 'resolved'),
          () => (settledAs = 'rejected'),
        );
        await new Promise<void>((r) => (gates.length > 0 ? r() : arrivals.push(r)));
        await new Promise<void>((r) => setImmediate(r));
        // The other lane is still inside its send: the call must not have settled yet.
        expect(settledAs).toBe('');
        gates[0]!();
        const out = await done;
        const sent = port.executeCalls;
        await new Promise<void>((r) => setImmediate(r));
        expect(port.executeCalls).toBe(sent);
        expect(out.results.find((r) => r.slotId === 'slot-1')!.result).toEqual({
          status: 'refused',
          code: 'controller_error',
          detail,
        });
        expect(out.results.find((r) => r.slotId === 'slot-2')!.result.status).toBe('finalized');
        expect(out.notStarted).toEqual(['slot-3', 'slot-4']);
        expect(JSON.stringify(out)).not.toContain('secret words');
      },
    );
  });

  describe('A3 recovery reads only its own experiment', () => {
    it('a junk entry of an unrelated run stops neither recover nor cancel', async () => {
      const w = world();
      w.crashAt = 'after_dispatch';
      await expect(runSlot(await deps(w), input(w))).rejects.toBeInstanceOf(CrashError);
      w.crashAt = null;
      await runSlot(await deps(w), input(w, 'slot-2'));
      writeFileSync(path.join(await journalDir(w), `${randomUUID()}.json`), '{junk');
      const rec = await recoverExperiment(await deps(w), { experimentId: w.store.experimentId });
      expect(rec.unknown).toHaveLength(1);
      const w2 = world();
      w2.crashAt = 'after_dispatch';
      await expect(runSlot(await deps(w2), input(w2))).rejects.toBeInstanceOf(CrashError);
      writeFileSync(path.join(await journalDir(w2), `${randomUUID()}.json`), '{junk');
      expect(
        await cancelExperiment(await deps(w2), { experimentId: w2.store.experimentId }),
      ).toEqual({ cancelled: 0, finalized: 0, unknown: 1 });
    });
    it('a corrupt entry of an own run still fails loud', async () => {
      const w = world();
      finalizedResult(await runSlot(await deps(w), input(w)));
      const run = only(w)[0]!;
      writeFileSync(path.join(await journalDir(w), `${run.id}.json`), '{junk');
      await expect(
        recoverExperiment(await deps(w), { experimentId: w.store.experimentId }),
      ).rejects.toMatchObject({ code: 'corrupt' });
      await expect(
        cancelExperiment(await deps(w), { experimentId: w.store.experimentId }),
      ).rejects.toMatchObject({ code: 'corrupt' });
    });
  });

  describe('A4 the experiment finished between reserve and claim', () => {
    it('refuses with the run id, leaves an unstamped reservation, and cancel settles it {0,0}', async () => {
      const w = world();
      const d = await deps(w, {
        hooks: {
          at: (p) => {
            if (p === 'after_reserve')
              void w.store.finishExperiment(w.store.experimentId, 'completed');
          },
        },
      });
      const r = await runSlot(d, input(w));
      const run = only(w)[0]!;
      expect(r).toEqual({ status: 'refused', code: 'experiment_not_open', runId: run.id });
      expect(run.dispatchedAt).toBeNull();
      expect(run.outcome).toBeNull();
      expect(w.port.executeCalls).toBe(0);
      const counts = await cancelExperiment(await deps(w), { experimentId: w.store.experimentId });
      expect(counts).toEqual({ cancelled: 1, finalized: 0, unknown: 0 });
      expect(only(w)[0]!.result!.outcome).toBe('cancelled');
      expect(only(w)[0]!.result!.admissionUsage).toEqual({ tokens: 0, usd: 0 });
    });
  });
});

describe('T867 prove seam', () => {
  const makeProof = (over: { rejects?: boolean } = {}) => {
    const proof = {
      released: 0,
      release: async () => {
        proof.released += 1;
        if (over.rejects) throw new Error('release failed');
      },
    };
    return proof satisfies ObservationProof & { released: number };
  };
  const passing = (proof: ObservationProof) => async () => ({ ok: true as const, proof });

  it('stops duration and end time at execute, before the proof release', async () => {
    let mono = 0;
    let wall = Date.UTC(2026, 0, 1);
    let afterExecute = 0;
    const proof = {
      release: async () => {
        mono += 1_000_000;
        wall += 3_600_000;
      },
    };
    const w = world(
      new FakePort({
        prove: passing(proof),
        execute: () => {
          mono += 40;
          wall += 5_000;
          afterExecute = wall;
          return okEvidence();
        },
      }),
    );
    const d = await deps(w, {
      now: () => new Date((wall += 1_000)),
      monotonic: () => (mono += 7),
    });
    const result = finalizedResult(await runSlot(d, input(w)));
    expect(result.durationMs).toBe(47);
    expect(result.endedAt).toBe(new Date(afterExecute + 1_000).toISOString());
  });

  describe('C3 a refused proof leaves the run reserved', () => {
    it('refuses, stays unstamped, resumes on a passing port and stops runSlots', async () => {
      const w = world(
        new FakePort({
          prove: async () => ({ ok: false as const, code: 'network_not_isolated' as const }),
        }),
      );
      let stamps = 0;
      const realStamp = w.store.markRunDispatched.bind(w.store);
      w.store.markRunDispatched = async (id: string) => {
        stamps += 1;
        return realStamp(id);
      };
      const r = await runSlot(await deps(w), input(w));
      const run = only(w)[0]!;
      expect(r).toEqual({
        status: 'refused',
        code: 'proof_refused',
        detail: 'network_not_isolated',
        runId: run.id,
      });
      expect(run.dispatchedAt).toBeNull();
      expect(run.outcome).toBeNull();
      expect(w.port.executeCalls).toBe(0);
      expect(stamps).toBe(0);

      const proof = makeProof();
      w.port.prove = passing(proof);
      const again = await runSlot(await deps(w), input(w));
      expect(finalizedResult(again)).toBeTruthy();
      expect(only(w)).toHaveLength(1);
      expect(only(w)[0]!.id).toBe(run.id);
      expect(w.store.reserveCalls).toBe(1);
      expect(proof.released).toBe(1);
    });

    it('runSlots stops after the refusal', async () => {
      const w = world(
        new FakePort({
          prove: async () => ({ ok: false as const, code: 'host_reachable' as const }),
        }),
      );
      const out = await runSlots(await deps(w), {
        experimentId: w.store.experimentId,
        slotIds: ['slot-1', 'slot-2'],
        approvedPlanHash: PLAN,
        accountRef: 'account-1',
        concurrency: 1,
      });
      expect(out.results.map((x) => x.result.status)).toEqual(['refused']);
      expect(out.notStarted).toEqual(['slot-2']);
    });

    it('cancelExperiment settles the reserved run cancelled {0,0}', async () => {
      const w = world(
        new FakePort({
          prove: async () => ({ ok: false as const, code: 'lease_unavailable' as const }),
        }),
      );
      await runSlot(await deps(w), input(w));
      const counts = await cancelExperiment(await deps(w), { experimentId: w.store.experimentId });
      expect(counts).toEqual({ cancelled: 1, finalized: 0, unknown: 0 });
      expect(only(w)[0]!.result!.outcome).toBe('cancelled');
      expect(only(w)[0]!.result!.admissionUsage).toEqual({ tokens: 0, usd: 0 });
    });
  });

  describe('C4 the proof is released on every exit', () => {
    it('lost claim', async () => {
      const proof = makeProof();
      const w = world(new FakePort({ prove: passing(proof) }));
      const d = await deps(w);
      d.hooks = {
        at: (p) => void (p === 'after_reserve' && w.store.markRunDispatched(only(w)[0]!.id)),
      };
      const r = await runSlot(d, input(w));
      expect(r.status).toBe('lost_claim');
      expect(proof.released).toBe(1);
      expect(w.port.executeCalls).toBe(0);
    });

    it('abort', async () => {
      const proof = makeProof();
      const ac = new AbortController();
      const w = world(
        new FakePort({
          prove: async () => {
            ac.abort();
            return { ok: true as const, proof };
          },
        }),
      );
      const r = await runSlot(await deps(w), input(w, 'slot-1', { signal: ac.signal }));
      expect(finalizedResult(r).outcome).toBe('cancelled');
      expect(proof.released).toBe(1);
      expect(w.port.executeCalls).toBe(0);
    });

    it('closed experiment', async () => {
      const proof = makeProof();
      const w = world(new FakePort({ prove: passing(proof) }));
      const d = await deps(w, {
        hooks: {
          at: (p) => {
            if (p === 'after_reserve')
              void w.store.finishExperiment(w.store.experimentId, 'completed');
          },
        },
      });
      const r = await runSlot(d, input(w));
      expect(r).toMatchObject({ status: 'refused', code: 'experiment_not_open' });
      expect(proof.released).toBe(1);
      expect(w.port.executeCalls).toBe(0);
    });

    it('normal path hands execute the same proof and releases once after it', async () => {
      const proof = makeProof();
      const order: string[] = [];
      const real = proof.release;
      proof.release = async () => {
        order.push('release');
        return real();
      };
      const w = world(
        new FakePort({
          prove: passing(proof),
          execute: () => {
            order.push('execute');
            return okEvidence();
          },
        }),
      );
      finalizedResult(await runSlot(await deps(w), input(w)));
      expect((w.port.executeOpts[0] as { proof?: unknown }).proof).toBe(proof);
      expect(order).toEqual(['execute', 'release']);
      expect(proof.released).toBe(1);
    });

    it('a throwing execute still releases', async () => {
      const proof = makeProof();
      const w = world(
        new FakePort({
          prove: passing(proof),
          execute: () => {
            throw new Error('boom');
          },
        }),
      );
      const r = await runSlot(await deps(w), input(w));
      expect(r.status).toBe('finalized');
      expect(proof.released).toBe(1);
    });

    it('a release that rejects does not change the result', async () => {
      const proof = makeProof({ rejects: true });
      const w = world(new FakePort({ prove: passing(proof) }));
      const r = await runSlot(await deps(w), input(w));
      expect(finalizedResult(r).outcome).not.toBe('cancelled');
      expect(proof.released).toBe(1);
    });
  });

  describe('C0 a port without prove', () => {
    it('sees exactly the signal opts', async () => {
      const w = world();
      const ac = new AbortController();
      finalizedResult(await runSlot(await deps(w), input(w, 'slot-1', { signal: ac.signal })));
      const opts = w.port.executeOpts[0] as Record<string, unknown>;
      expect('proof' in opts).toBe(false);
      expect(opts).toEqual({ signal: ac.signal });
    });
  });

  describe('C6 verifier and isolation members', () => {
    const members = {
      verifier: Buffer.from('{"verdict":"ok"}'),
      verifierEvidence: Buffer.from('{"ev":1}'),
      isolation: Buffer.from('{"network":"isolated"}'),
    };
    it('publishes the three members with exact bytes', async () => {
      const w = world(new FakePort({ execute: () => okEvidence(members) }));
      const d = await deps(w);
      const r = await runSlot(d, input(w));
      const view = openRunBundle(await d.artifacts.getBundle(finalizedResult(r).artifactRef!));
      expect(await view.verifier()).toEqual(members.verifier);
      expect(await view.verifierEvidence()).toEqual(members.verifierEvidence);
      const bundle = await d.artifacts.getBundle(finalizedResult(r).artifactRef!);
      const wanted = new Set<string>([
        RUN_MEMBER.verifier,
        RUN_MEMBER.verifierEvidence,
        RUN_MEMBER.isolation,
      ]);
      const named = bundle.manifest.members.filter((m) => wanted.has(m.name));
      expect(named).toHaveLength(3);
      for (const m of named) expect(m.mediaType).toBe('application/json');
      expect(view.isComplete(RUN_MEMBER.verifier)).toBe(true);
    });

    const replayWith = async (w: World, d: RunDeps) => {
      const row = w.store.packRow!;
      const manifest = { inputs: { fixtures: [{ unitId: 'unit-1', applyMode: 'none' }] } };
      const store = {
        getRun: (id: string) => w.store.getRun(id),
        getPack: async () => ({ ...row, manifest }) as never,
        getGrade: async () => null,
        listGrades: async () => ({ items: [], nextCursor: null }),
        appendGrade: async () => {
          throw new Error('graded');
        },
      };
      return replayRun(
        {
          store: store as never,
          artifacts: d.artifacts,
          loadPack: async () => ({ manifest }) as never,
          restoreBase: async () => {
            throw new Error('unreachable');
          },
          parseAnswer: () => ({}),
          scratchParent: w.root,
          builds: { apply: null, parser: 'p', grader: 'g' },
        },
        { runId: only(w)[0]!.id, graderVersion: 'g1' },
      );
    };

    it('replay refuses evidence that does not describe the verifier bytes', async () => {
      const verifier = Buffer.from('{"verdict":"ok"}');
      const w = world(
        new FakePort({
          execute: () =>
            okEvidence({
              verifier,
              verifierEvidence: buildVerifierEvidence({
                verdict: 'ok',
                record: Buffer.from('{"verdict":"other"}'),
              }),
            }),
        }),
      );
      const d = await deps(w);
      finalizedResult(await runSlot(d, input(w)));
      await expect(replayWith(w, d)).rejects.toMatchObject({ code: 'artifact_corrupt' });
    });

    it('incomplete marks only the named member and replay refuses artifact_incomplete', async () => {
      const w = world(
        new FakePort({
          execute: () => okEvidence({ ...members, incomplete: [RUN_MEMBER.verifier] }),
        }),
      );
      const d = await deps(w);
      const r = await runSlot(d, input(w));
      const view = openRunBundle(await d.artifacts.getBundle(finalizedResult(r).artifactRef!));
      expect(view.isComplete(RUN_MEMBER.verifier)).toBe(false);
      expect(view.isComplete(RUN_MEMBER.verifierEvidence)).toBe(true);
      expect(view.isComplete(RUN_MEMBER.isolation)).toBe(true);
      await expect(replayWith(w, d)).rejects.toMatchObject({ code: 'artifact_incomplete' });
    });
  });
});

it.each(['runtime_mismatch', 'child_refused', 'child_ready_timeout'] as const)(
  'persists %s from execute and halts systematic child refusals',
  async (code) => {
    const port = new FakePort({
      execute: async () => {
        throw code === 'runtime_mismatch'
          ? new CohortRefusal(code, ['process.node'])
          : new ChildLaunchError(code, 'private child text must not escape');
      },
    });
    const w = world(port);
    const result = await runSlots(await deps(w), {
      ...input(w),
      slotIds: ['slot-1', 'slot-2'],
      concurrency: 1,
    });
    expect(result.results[0]!.result).toMatchObject({ status: 'refused', code });
    if (code !== 'child_ready_timeout') {
      expect(result.notStarted).toEqual(['slot-2']);
      expect(port.executeCalls).toBe(1);
    }
    const saved = only(w)[0]!;
    expect(saved.result!.exclusions).toContain(code);
    expect(JSON.stringify(result)).not.toContain('private child text');
    if (code === 'runtime_mismatch')
      expect(result.results[0]!.result).toHaveProperty('paths', ['process.node']);
  },
);
