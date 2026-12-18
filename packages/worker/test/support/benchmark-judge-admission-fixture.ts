import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GRADER_VERSION, type JudgeItem } from '@haive/module-benchmarks/graders';
import { experimentPolicySchema } from '@haive/module-benchmarks/contracts';
import {
  buildJudgePrompt,
  judgeResultSchema,
  makeJudgeReplySchema,
  reserveJudgeObservationSchema,
  type BuiltJudgePrompt,
  type JudgeResult,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  BenchmarkStoreError,
  type BenchmarkStoreErrorCode,
  type ExperimentRow,
  type JudgeObservationRow,
  type RunRow,
} from '@haive/module-benchmarks/store';
import { assertJudgeSpec } from '../../src/benchmark/judge-exec.js';
import {
  runJudgeObservation,
  type CandidateBindingPort,
  type JudgeAdmissionDeps,
  type JudgeHookPoint,
  type JudgeObservationInput,
  type JudgeRunsPort,
  type JudgeStorePort,
} from '../../src/benchmark/judge-admission.js';
import { ArtifactStore } from '../../src/benchmark/artifacts.js';
import type {
  JudgeExecEvidence,
  JudgeExecRequest,
  JudgePort,
  JudgePreflightRequest,
} from '../../src/benchmark/judge-exec.js';
import {
  CONTESTANT,
  cleanOutcome,
  execEvidence,
  familyMap,
  invocationEvidence,
  isolationFacts,
  judgeProfile,
  replyFor,
} from './benchmark-judge-evidence-fixture.js';
import { judgeSlot, storePolicy } from './benchmark-judge-fixture.js';

export { familyMap, judgeProfile };

/** Deterministic clock shared by the controller and the fake store. */
export class Clock {
  private n = 0;
  private m = 0;
  readonly now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + ++this.n * 1000);
  readonly monotonic = () => (this.m += 7);
}

export const TARGET_SLOT = 'contestant-1';
export const SLOTS = { c0: 'judge-c0', c1: 'judge-c1', cal: 'judge-cal' } as const;

/** A real policy: one cell, contestant slot `contestant-1`, candidate judge slots for repeats 0
 *  and 1 and one calibration slot. `slots` replaces the judge slots (to build an ambiguous plan). */
type JudgeSlots = NonNullable<ExperimentRow['policy']['admission']>['judgeSlots'];
export function judgeExperimentPolicy(slots?: JudgeSlots) {
  const defaults = [
    judgeSlot(SLOTS.c0, 'candidate'),
    { ...judgeSlot(SLOTS.c1, 'candidate'), repeatIndex: 1 as const },
    judgeSlot(SLOTS.cal, 'calibration'),
  ];
  return experimentPolicySchema.parse(storePolicy((slots ?? defaults) as never));
}
export const PLAN_HASH = judgeExperimentPolicy().admission!.planHash;

function item(id: string, fact: string, excerpt: string): JudgeItem {
  const bytes = Buffer.byteLength(excerpt);
  const sourceSha256 = sha256(`source of ${id}`);
  return {
    criterionId: id,
    fact,
    penalty: false,
    grounding: { paths: [], identifiers: [`ident-${id}`] },
    excerpt,
    truncated: false,
    originalChars: excerpt.length,
    sourceSha256,
    fields: [
      {
        field: '$.excerpt',
        sourceSha256,
        originalChars: excerpt.length,
        originalBytes: bytes,
        sourceStartByte: 0,
        sourceEndByte: bytes,
        excerptStartByte: 0,
        excerptEndByte: bytes,
      },
    ],
  };
}
/** Retained S5a items; `extra` adds items of 12000 characters (6 of them pass 65536 bytes). */
export function judgeItems(extra = 0): JudgeItem[] {
  return [
    item('crit-a', 'The summary names the tokenizer step', 'The tokenizer step splits input.'),
    item('crit-b', 'The summary mentions a retry limit', 'Retries stop after three attempts.'),
    ...Array.from({ length: extra }, (_, i) =>
      item(`crit-big-${i}`, `The summary covers section ${i}`, 'word '.repeat(2400)),
    ),
  ];
}
export function judgeBuilt(items: readonly JudgeItem[] = judgeItems(), seed = 'seed-1') {
  return buildJudgePrompt(
    {
      context: 'synthetic context',
      seed,
      identityEvidence: {
        contestant: { servedModel: CONTESTANT, family: 'anthropic' },
        packAuthorFamily: 'openai',
        runLabels: [],
      },
      items,
    },
    {},
    familyMap,
  );
}
export const eligibility = {
  contestant: { servedModel: CONTESTANT, cli: 'claude', observedModels: [CONTESTANT] },
  packAuthorFamily: 'openai' as const,
};

export function admissionInput(
  experimentId: string,
  over: Partial<JudgeObservationInput> & { built?: BuiltJudgePrompt } = {},
): JudgeObservationInput {
  return {
    experimentId,
    slotId: SLOTS.c0,
    approvedPlanHash: PLAN_HASH,
    profile: judgeProfile(),
    built: judgeBuilt(),
    items: judgeItems(),
    rubricVersion: GRADER_VERSION,
    eligibility,
    targetRunId: null,
    ...over,
  };
}

/** A candidate binding port that answers what the last request built by `mirror` carries, so a
 *  test that is not about the binding passes the admission check with the items and pack-author
 *  family it chose. The binding itself is covered by benchmark-judge-admission-binding. */
export function mirroredCandidates() {
  let bound: {
    items: readonly JudgeItem[];
    packAuthorFamily: JudgeObservationInput['eligibility']['packAuthorFamily'];
  } = { items: judgeItems(), packAuthorFamily: eligibility.packAuthorFamily };
  const port: CandidateBindingPort = {
    bind: async () => ({ ok: true, binding: bound }),
  };
  const mirror = (input: JudgeObservationInput): JudgeObservationInput => {
    bound = { items: input.items, packAuthorFamily: input.eligibility.packAuthorFamily };
    return input;
  };
  return { port, mirror };
}

export type Scenario = (ctx: {
  clean: JudgeExecEvidence;
  req: JudgeExecRequest;
  call: number;
  signal?: AbortSignal;
}) => JudgeExecEvidence | Promise<JudgeExecEvidence>;

/** Fake runtime. On every execute it asserts the final spec, extracts the prompt bytes the spec
 *  delivers and builds a clean tools-off evidence (fresh scratch ids, one created and removed
 *  container, delivered hash of the bytes it extracted); `scenario` may alter or replace it. */
export class FakeJudgePort implements JudgePort {
  preflightCalls = 0;
  executeCalls = 0;
  preflights: JudgePreflightRequest[] = [];
  requests: JudgeExecRequest[] = [];
  signals: (AbortSignal | undefined)[] = [];
  delivered: Buffer[] = [];
  scratchIds: string[][] = [];
  facts: NonNullable<JudgeExecEvidence['isolation']>[] = [];
  preflightResult: { ok: true } | { ok: false; code: string } = { ok: true };
  private readonly builts = new Map<string, BuiltJudgePrompt>();
  constructor(
    built: BuiltJudgePrompt,
    readonly opts: { log?: string[]; scenario?: Scenario } = {},
  ) {
    this.know(built);
  }
  know(built: BuiltJudgePrompt): void {
    this.builts.set(built.promptSha256, built);
  }
  async preflight(req: JudgePreflightRequest) {
    this.preflightCalls += 1;
    this.preflights.push(req);
    this.opts.log?.push('preflight');
    return this.preflightResult;
  }
  async execute(req: JudgeExecRequest, opts: { signal?: AbortSignal }) {
    this.opts.log?.push('execute');
    const call = (this.executeCalls += 1);
    this.requests.push(req);
    this.signals.push(opts.signal);
    const built = this.builts.get(req.promptSha256);
    if (!built) throw new Error('fake port: unknown prompt');
    assertJudgeSpec(req.spec, built, req.profile);
    const delivered =
      req.spec.stdinPrompt !== undefined
        ? Buffer.from(req.spec.stdinPrompt)
        : Buffer.from(req.spec.args.find((a) => a === built.prompt)!);
    this.delivered.push(delivered);
    const id = randomUUID();
    const container = `ctr-${id}`;
    const clean = execEvidence({
      outcome: cleanOutcome({
        rawOutput: replyFor(built),
        evidence: invocationEvidence({ cleanup: { status: 'verified-absent', id: container } }),
      }),
      isolation: isolationFacts({
        delivered: { promptSha256: sha256(delivered) },
        created: { containers: [container], volumes: [`vol-${id}`] },
        removed: { containers: [container], volumes: [`vol-${id}`] },
        mounts: [
          { kind: 'tmpfs', source: null, target: '/tmp', readOnly: false },
          { kind: 'volume', source: `vol-${id}`, target: '/home/judge', readOnly: false },
        ],
      }),
    });
    const s = clean.isolation!.scratch;
    this.scratchIds.push([s.cwd, s.home, s.session]);
    this.facts.push(clean.isolation!);
    return this.opts.scenario
      ? this.opts.scenario({ clean, req, call, signal: opts.signal })
      : clean;
  }
}

type StoreMethod = 'reserve' | 'dispatch' | 'finalize';
/** In-memory JudgeStorePort + JudgeRunsPort with the semantics of judge-store.ts. */
export class FakeJudgeStore implements JudgeStorePort, JudgeRunsPort {
  readonly experimentId = randomUUID();
  status: ExperimentRow['status'] = 'open';
  rows = new Map<string, JudgeObservationRow>();
  runs = new Map<string, RunRow>();
  log: string[];
  private failures: { method: StoreMethod; code: BenchmarkStoreErrorCode }[] = [];
  constructor(
    private readonly clock: Clock,
    readonly policy: ExperimentRow['policy'] = judgeExperimentPolicy(),
    log: string[] = [],
  ) {
    this.log = log;
  }
  /** The next call of `method` throws a BenchmarkStoreError with `code` once. */
  failNext(method: StoreMethod, code: BenchmarkStoreErrorCode): void {
    this.failures.push({ method, code });
  }
  private maybeFail(method: StoreMethod): void {
    const i = this.failures.findIndex((f) => f.method === method);
    if (i >= 0) throw new BenchmarkStoreError(this.failures.splice(i, 1)[0]!.code);
  }
  /** A finalized contestant run of `slotId` (the default target) usable as a judge target. */
  addRun(over: Partial<RunRow> = {}): RunRow {
    const run = {
      id: randomUUID(),
      experimentId: this.experimentId,
      slotId: TARGET_SLOT,
      outcome: 'succeeded',
      result: { servedModel: CONTESTANT },
      ...over,
    } as RunRow;
    this.runs.set(run.id, run);
    return run;
  }
  async getExperiment(id: string) {
    return id === this.experimentId
      ? ({ id, status: this.status, policy: this.policy } as ExperimentRow)
      : null;
  }
  async getRun(id: string) {
    return this.runs.get(id) ?? null;
  }
  async getObservationBySlot(experimentId: string, slotId: string) {
    const row = [...this.rows.values()].find(
      (r) => r.experimentId === experimentId && r.slotId === slotId,
    );
    return row ? structuredClone(row) : null;
  }
  async listUnfinalizedObservations(experimentId: string) {
    return [...this.rows.values()]
      .filter((r) => r.experimentId === experimentId && r.outcome === null)
      .map((r) => structuredClone(r));
  }
  async reserveObservation(value: unknown) {
    this.log.push('reserve');
    this.maybeFail('reserve');
    const input = reserveJudgeObservationSchema.parse(value);
    if (this.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    const slot = this.policy.admission?.judgeSlots.find((s) => s.id === input.slotId);
    if (!slot) throw new BenchmarkStoreError('judge_slot_undeclared');
    if ([...this.rows.values()].some((r) => r.slotId === slot.id))
      throw new BenchmarkStoreError('judge_slot_taken');
    // Mirrors JudgeStore.reserveObservation: a sibling repeat holding other request bytes refuses.
    const siblings = (this.policy.admission?.judgeSlots ?? []).filter(
      (s) =>
        s.id !== slot.id &&
        s.kind === slot.kind &&
        s.order === slot.order &&
        s.targetSlotId === slot.targetSlotId &&
        s.unitId === slot.unitId &&
        s.controlId === slot.controlId &&
        s.repeatIndex !== slot.repeatIndex,
    );
    if (
      [...this.rows.values()].some(
        (r) =>
          siblings.some((s) => s.id === r.slotId) &&
          canonicalJson(r.request) !== canonicalJson(input.request),
      )
    )
      throw new BenchmarkStoreError('judge_sibling_mismatch');
    const row: JudgeObservationRow = {
      id: randomUUID(),
      experimentId: this.experimentId,
      slotId: slot.id,
      kind: slot.kind,
      targetRunId: input.targetRunId,
      unitId: slot.unitId,
      packId: 'pack',
      inputHash: '0'.repeat(64),
      keyHash: '0'.repeat(64),
      cohortHash: '0'.repeat(64),
      controlId: slot.controlId,
      repeatIndex: slot.repeatIndex,
      factOrder: slot.order,
      judgePolicyHash: slot.judgePolicyHash,
      calibrationIdentity: slot.calibrationIdentity,
      request: structuredClone(input.request),
      outcome: null,
      result: null,
      createdAt: this.clock.now().toISOString(),
      dispatchedAt: null,
      endedAt: null,
    };
    this.rows.set(row.id, row);
    return structuredClone(row);
  }
  async markObservationDispatched(id: string) {
    this.log.push('dispatch');
    this.maybeFail('dispatch');
    const row = this.rows.get(id);
    if (!row) throw new BenchmarkStoreError('judge_missing');
    if (row.outcome !== null) throw new BenchmarkStoreError('judge_already_finalized');
    if (this.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    if (row.dispatchedAt !== null) throw new BenchmarkStoreError('judge_already_dispatched');
    row.dispatchedAt = this.clock.now().toISOString();
    return structuredClone(row);
  }
  async finalizeObservation(id: string, value: unknown) {
    this.log.push('finalize');
    this.maybeFail('finalize');
    const result: JudgeResult = judgeResultSchema.parse(value);
    const row = this.rows.get(id);
    if (!row) throw new BenchmarkStoreError('judge_missing');
    if (row.outcome !== null) {
      if (canonicalJson(row.result) === canonicalJson(result)) return structuredClone(row);
      throw new BenchmarkStoreError('judge_already_finalized');
    }
    if (row.dispatchedAt === null && result.outcome !== 'cancelled')
      throw new BenchmarkStoreError('judge_not_dispatched');
    if (result.votes !== null)
      makeJudgeReplySchema(row.request.permutation.map((p) => p.requestId)).parse({
        verdicts: result.votes,
      });
    const i = result.identity;
    const d = row.request.dispatch;
    if (
      i &&
      (i.promptSha256 !== row.request.finalPromptSha256 ||
        i.rubricVersion !== row.request.rubricVersion ||
        i.repeatIndex !== row.repeatIndex ||
        i.cli !== d.cli ||
        i.adapter !== d.adapter ||
        i.familyMapVersion !== d.familyMapVersion ||
        i.familyMapSha256 !== d.familyMapSha256)
    )
      throw new BenchmarkStoreError('judge_binding_mismatch');
    if (
      row.dispatchedAt !== null &&
      (result.admissionUsage.tokens === 0 || result.admissionUsage.usd === 0)
    )
      throw new BenchmarkStoreError('admission_usage_zero');
    row.outcome = result.outcome;
    row.result = structuredClone(result);
    row.endedAt = result.endedAt;
    return structuredClone(row);
  }
}

/** The raw envelope C1's reduceObservations takes, built from a stored observation. */
export function envelopeOf(row: JudgeObservationRow, replyText: string) {
  const r = row.result!;
  return {
    identity: r.identity,
    observedModels: r.observedModels,
    reply: JSON.parse(replyText) as unknown,
  };
}

export interface ConformanceCase {
  name: string;
  scenario: Scenario | null;
  /** Throws from execute instead of returning evidence. */
  throws?: boolean;
  /** The caller's signal is aborted while the call is in flight. */
  abortsDuring?: boolean;
  /** Scratch ids the controller already saw (a reused id). */
  usedScratch?: () => string[];
  outcome: JudgeResult['outcome'];
  exclusions: string[];
  counted: boolean;
}
const ending = (cause: 'deadline' | 'cancel' | 'overflow') =>
  cleanOutcome({
    exitCode: cause === 'deadline' ? null : 143,
    evidence: invocationEvidence({ termination: { cause, phase: 'after-create' } }),
  });
const withFacts =
  (over: (f: NonNullable<JudgeExecEvidence['isolation']>) => object): Scenario =>
  ({ clean }) => ({ ...clean, isolation: { ...clean.isolation!, ...over(clean.isolation!) } });

/** The controller's treatment of each fault a port (or the runtime behind it) can produce. */
export const CONFORMANCE_CASES: ConformanceCase[] = [
  { name: 'clean', scenario: null, outcome: 'completed', exclusions: [], counted: true },
  {
    name: 'throws',
    scenario: null,
    throws: true,
    outcome: 'unknown',
    exclusions: [],
    counted: false,
  },
  {
    name: 'returns after abort',
    abortsDuring: true,
    scenario: ({ clean }) => ({ ...clean, outcome: ending('cancel') }),
    outcome: 'cancelled',
    exclusions: [],
    counted: false,
  },
  {
    name: 'tool_use',
    scenario: ({ clean }) => ({
      ...clean,
      outcome: {
        ...clean.outcome!,
        toolUsage: { ...clean.outcome!.toolUsage!, tools: { Bash: 1 } },
      },
    }),
    outcome: 'failed',
    exclusions: ['tools_used'],
    counted: false,
  },
  {
    name: 'mcp',
    scenario: withFacts(() => ({ mcp: { configured: ['x'] } })),
    outcome: 'failed',
    exclusions: ['mcp_not_empty'],
    counted: false,
  },
  {
    name: 'bind mount',
    scenario: withFacts(() => ({
      mounts: [{ kind: 'bind', source: '/etc', target: '/mnt', readOnly: true }],
    })),
    outcome: 'failed',
    exclusions: ['mount_forbidden'],
    counted: false,
  },
  {
    name: 'reused scratch',
    scenario: ({ clean }) => ({
      ...clean,
      isolation: {
        ...clean.isolation!,
        scratch: { ...clean.isolation!.scratch, cwd: 'cwd-reused' },
      },
    }),
    usedScratch: () => ['cwd-reused'],
    outcome: 'failed',
    exclusions: ['scratch_reused'],
    counted: false,
  },
  {
    name: 'two containers',
    scenario: withFacts((f) => ({
      created: { ...f.created, containers: [...f.created.containers, 'ctr-extra'] },
      removed: { ...f.removed, containers: [...f.removed.containers, 'ctr-extra'] },
    })),
    outcome: 'failed',
    exclusions: ['not_single_call'],
    counted: false,
  },
  {
    name: 'wrong delivered hash',
    scenario: withFacts(() => ({ delivered: { promptSha256: sha256('other') } })),
    outcome: 'failed',
    exclusions: ['prompt_mismatch'],
    counted: false,
  },
  {
    name: 'foreign removal',
    scenario: withFacts((f) => ({
      removed: { ...f.removed, containers: [...f.removed.containers, 'ctr-foreign'] },
    })),
    outcome: 'failed',
    exclusions: ['cleanup_foreign'],
    counted: false,
  },
  {
    name: 'unverified cleanup',
    scenario: ({ clean }) => ({
      ...clean,
      outcome: {
        ...clean.outcome!,
        evidence: invocationEvidence({ cleanup: { status: 'unknown', id: 'ctr-1' } }),
      },
    }),
    outcome: 'unknown',
    exclusions: ['cleanup_unverified'],
    counted: false,
  },
  {
    name: 'null isolation',
    scenario: ({ clean }) => ({ ...clean, isolation: null }),
    outcome: 'failed',
    exclusions: ['isolation_missing'],
    counted: false,
  },
  {
    name: 'output overflow',
    scenario: ({ clean }) => ({ ...clean, outcome: ending('overflow') }),
    outcome: 'failed',
    exclusions: ['output_overflow'],
    counted: false,
  },
  {
    name: 'timeout',
    scenario: ({ clean }) => ({ ...clean, outcome: ending('deadline') }),
    outcome: 'timed_out',
    exclusions: [],
    counted: false,
  },
  {
    name: 'image id mismatch',
    scenario: withFacts((f) => ({ image: { ...f.image, id: `sha256:${'f'.repeat(64)}` } })),
    outcome: 'failed',
    exclusions: ['image_mismatch'],
    counted: false,
  },
  {
    name: 'image id not measured',
    scenario: withFacts((f) => ({ image: { ...f.image, id: null } })),
    outcome: 'failed',
    exclusions: ['image_mismatch'],
    counted: false,
  },
  {
    name: 'config digest mismatch',
    scenario: withFacts((f) => ({ image: { ...f.image, configSha256: 'f'.repeat(64) } })),
    outcome: 'failed',
    exclusions: ['config_mismatch'],
    counted: false,
  },
  {
    name: 'config digest not measured',
    scenario: withFacts((f) => ({ image: { ...f.image, configSha256: null } })),
    outcome: 'failed',
    exclusions: ['config_mismatch'],
    counted: false,
  },
];

export class CrashError extends Error {}

const dirs: string[] = [];
export function removeArtifactDirs(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
/** A real content-addressed ArtifactStore over a private temp directory. */
export async function openArtifacts(limits?: { blobBytes: number }): Promise<ArtifactStore> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'haive-judge-'));
  dirs.push(dir);
  return ArtifactStore.open(dir, limits ? { limits } : {});
}

export interface World {
  clock: Clock;
  log: string[];
  store: FakeJudgeStore;
  port: FakeJudgePort;
  deps: JudgeAdmissionDeps;
  crashAt: JudgeHookPoint | null;
  /** A finalized contestant run, the default target of a candidate slot. */
  target: string;
  input(over?: Partial<JudgeObservationInput>): JudgeObservationInput;
  /** A new controller over the same store, port and artifacts (a restarted process). */
  restart(over?: Partial<JudgeAdmissionDeps>): JudgeAdmissionDeps;
}
/** One experiment, one fake store and port wired through a controller. */
export async function judgeWorld(
  built: BuiltJudgePrompt,
  opts: {
    scenario?: Scenario;
    policy?: ExperimentRow['policy'];
    artifacts?: ArtifactStore;
    deps?: Partial<JudgeAdmissionDeps>;
  } = {},
): Promise<World> {
  const clock = new Clock();
  const log: string[] = [];
  const store = new FakeJudgeStore(clock, opts.policy, log);
  const port = new FakeJudgePort(built, { log, scenario: opts.scenario });
  const artifacts = opts.artifacts ?? (await openArtifacts());
  const w = { clock, log, store, port, crashAt: null } as unknown as World;
  const candidates = mirroredCandidates();
  const make = (over: Partial<JudgeAdmissionDeps> = {}): JudgeAdmissionDeps => ({
    judges: store,
    runs: store,
    bindings: candidates.port,
    artifacts,
    port,
    familyMap,
    now: clock.now,
    monotonic: clock.monotonic,
    hooks: {
      at: (p) => {
        if (w.crashAt === p) throw new CrashError(p);
      },
    },
    sharedReadOnlyVolumes: [],
    ...opts.deps,
    ...over,
  });
  w.deps = make();
  w.restart = make;
  w.target = store.addRun().id;
  w.input = (over = {}) => {
    const slotId = over.slotId ?? SLOTS.c0;
    const targetRunId = slotId === SLOTS.cal ? null : w.target;
    return candidates.mirror(
      admissionInput(store.experimentId, { built, slotId, targetRunId, ...over }),
    );
  };
  return w;
}

/** What a runtime port must satisfy, as a table: every fault in CONFORMANCE_CASES is driven
 *  through runJudgeObservation and the stored result is asserted (outcome, exclusions, vote
 *  counted only when clean, no zero admission usage on a sent call, exactly one execute).
 *  `makePort(built, scenario)` returns the port under test. The expectations are about the
 *  controller's treatment of the evidence, so a real runtime port is run through the same table by
 *  having its harness produce the same fault in the evidence it returns for the scenario request. */
export function describeJudgeControllerConformance(
  h: Harness,
  label: string,
  makePort: (built: BuiltJudgePrompt, scenario: Scenario | undefined) => ConformancePort,
): void {
  h.describe(label, () => {
    for (const c of CONFORMANCE_CASES) {
      h.it(c.name, async () => {
        const built = judgeBuilt();
        const ac = new AbortController();
        const scenario: Scenario | undefined =
          c.scenario || c.throws || c.abortsDuring
            ? (ctx) => {
                if (c.abortsDuring) ac.abort();
                if (c.throws) throw new Error('port down');
                return c.scenario ? c.scenario(ctx) : ctx.clean;
              }
            : undefined;
        const port = makePort(built, scenario);
        const w = await judgeWorld(built, {
          deps: { port, usedScratch: new Set(c.usedScratch?.() ?? []) },
        });
        const res = await runJudgeObservation(w.deps, w.input({ signal: ac.signal }));
        h.expect(res.status).toBe('finalized');
        h.expect(port.executeCalls).toBe(1);
        const stored = [...w.store.rows.values()];
        h.expect(stored.length).toBe(1);
        const r = stored[0]!.result!;
        h.expect(r.outcome).toBe(c.outcome);
        for (const e of c.exclusions) h.expect(r.exclusions).toContain(e);
        h.expect(r.votes !== null && r.identity !== null).toBe(c.counted);
        h.expect(r.admissionUsage.tokens === 0 || r.admissionUsage.usd === 0).toBe(false);
      });
    }
  });
}
export type ConformancePort = JudgePort & { executeCalls: number };
export interface Harness {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void>) => void;
  expect: (value: unknown) => {
    toBe(v: unknown): void;
    toContain(v: unknown): void;
  };
}
