import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliTokenUsage, LivePriceRow } from '@haive/shared';
import {
  experimentInputSchema,
  gradeInputSchema,
  runResultSchema,
  type Pack,
} from '@haive/module-benchmarks/contracts';
import { canonicalJson, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  BenchmarkStoreError,
  type AdmissionLedgerRow,
  type ExperimentRow,
  type GradeRow,
  type RunRow,
} from '@haive/module-benchmarks/store';
import type { BenchStore, BenchStoreHandle } from '../../src/benchmark/bench-commands.js';
import type { InvocationEvidence } from '../../src/queues/cli-exec/invocation-evidence.js';
import type {
  ObservationEvidence,
  ObservationPort,
  ObservationRequest,
} from '../../src/benchmark/run.js';
import type { SettledOutcome } from '../../src/benchmark/settlement.js';
import { fixture } from './benchmark-fixture.js';

export const MODEL = 'claude-sonnet-5';
export const ACCOUNT = 'acct-1';
const dirs: string[] = [];
export const tempDir = (prefix = 'haive-bench-'): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
};
export const removeTempDirs = (): void => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
};

/** A sealed synthetic pack with two llm units. */
export function makePack(
  mutate?: (manifest: ReturnType<typeof fixture>['manifest']) => void,
): Pack {
  const base = fixture();
  const first = base.manifest.inputs.fixtures[0]!;
  base.manifest.inputs.fixtures.push({ ...first, unitId: 'triage-b' });
  mutate?.(base.manifest);
  return { manifest: sealManifest(base.manifest), objects: base.objects };
}

const h = (label: string) => sha256(label);
export function makeCohort(pack: Pack, build = `commit:${'a'.repeat(40)}`) {
  const m = pack.manifest;
  // the cohort pins ONE manifest fixture and the prompt hashes that fixture carries
  const f = m.inputs.fixtures[0]!;
  return {
    schemaVersion: 1,
    pack: { packId: m.packId, inputHash: m.inputHash, keyHash: m.keyHash },
    fixture: {
      unitId: f.unitId,
      stepId: f.stepId,
      shape: f.shape,
      agentId: f.agentId,
      seat: f.seat,
      fixtureHash: sha256(canonicalJson(f)),
    },
    portable: {
      treeHash: h('tree'),
      stateHash: h('state'),
      readSetHash: h('read'),
      sourcePromptHash: f.sourcePrompt.sha256,
      finalPromptHash: f.finalPrompt.sha256,
    },
    producer: {
      build,
      sourceHash: h('src'),
      dependencyHash: h('dep'),
      libraryHash: h('lib'),
      moduleHash: h('mod'),
      adapterHash: h('adp'),
    },
    process: { node: '26.0.0', platform: 'linux', arch: 'x64' },
    images: { agent: `sha256:${h('agent')}`, verifier: null },
    frozen: {
      configHash: h('cfg'),
      rulesHash: h('rules'),
      approvalsHash: h('appr'),
      personasHash: h('pers'),
      instructionScanHash: h('scan'),
    },
    retrieval: { snapshotHash: null, chunkerHash: null, indexHash: null, textConfig: null },
    implementation: {
      applyHash: h('apply'),
      parserHash: h('parser'),
      graderHash: h('grader'),
      verifierHash: null,
      limitsHash: h('limits'),
    },
    transport: { toolPolicyHash: h('tool'), egressHash: h('egress'), acceptanceHash: h('accept') },
    judge: { policyHash: null, calibrationHash: null, familyMapHash: null, bindingHash: null },
  };
}

export function makeInput(pack: Pack, over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    cohort: makeCohort(pack),
    providerRef: ACCOUNT,
    requestedModel: MODEL,
    effort: 'high',
    effortSource: 'step',
    cliVersion: '2.1.0',
    imageIdentity: null,
    providerSnapshot: { name: 'claude-code' },
    k: 2,
    limits: { maxCalls: 8, wallMs: 60_000 },
    admission: {
      aggregate: { calls: 8, tokens: 100_000, usd: 10 },
      judge: { calls: 0, tokens: 0, usd: 0 },
      contestantEnvelope: { tokens: 5000, usd: 1 },
    },
    ...over,
  };
}

// ---- fake observation port ----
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
const evidence = (): InvocationEvidence => ({
  raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: true },
  termination: { cause: 'exit', phase: 'after-create' },
  send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
  models: [{ channel: 'served', model: MODEL, source: 'stream-json' }],
  cleanup: { status: 'verified-absent' },
  cleanupChecks: [],
  cleanupFailures: [],
});
const usage = (): CliTokenUsage => ({
  inputTokens: 100,
  outputTokens: 50,
  totalTokens: 150,
  cacheReadTokens: 10,
  cacheCreationTokens: 5,
});
const outcome = (): SettledOutcome => ({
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
});
export const okEvidence = (): ObservationEvidence => ({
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
});

export class FakePort implements ObservationPort {
  executeCalls = 0;
  preflightCalls = 0;
  constructor(public preflightResult: { ok: true } | { ok: false; code: string } = { ok: true }) {}
  async preflight(_req: ObservationRequest) {
    this.preflightCalls += 1;
    return this.preflightResult;
  }
  async execute() {
    this.executeCalls += 1;
    return okEvidence();
  }
}

// ---- in-memory store ----
export class FakeStore {
  packs = new Map<string, { manifest: Pack['manifest']; artifactRef: string }>();
  experiments = new Map<string, ExperimentRow>();
  runs = new Map<string, RunRow>();
  grades = new Map<string, GradeRow>();
  ledger: AdmissionLedgerRow[] = [];
  insertCalls = 0;
  createCalls = 0;
  private tick = 0;
  private readonly stamp = () => new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString();
  private packKey = (p: string, i: string, k: string) => `${p}|${i}|${k}`;

  async insertPack(pack: Pack, artifactRef: string) {
    this.insertCalls += 1;
    const m = pack.manifest;
    const key = this.packKey(m.packId, m.inputHash, m.keyHash);
    if (this.packs.has(key)) throw new Error('duplicate pack');
    this.packs.set(key, { manifest: m, artifactRef });
  }
  async getPack(packId: string, inputHash: string, keyHash: string) {
    const row = this.packs.get(this.packKey(packId, inputHash, keyHash));
    return row ? ({ packId, inputHash, keyHash, ...row } as never) : null;
  }
  async createExperiment(value: unknown) {
    this.createCalls += 1;
    const input = experimentInputSchema.parse(value);
    const row = {
      id: randomUUID(),
      packId: input.packId,
      inputHash: input.inputHash,
      keyHash: input.keyHash,
      cohort: input.cohort,
      cohortHash: sha256(canonicalJson(input.cohort)),
      policy: input.policy,
      status: 'open',
      createdAt: this.stamp(),
      endedAt: null,
    } as ExperimentRow;
    this.experiments.set(row.id, row);
    return row;
  }
  async getExperiment(id: string) {
    const row = this.experiments.get(id);
    return row ? { ...row } : null;
  }
  async reserveRun(experimentId: string, slotId: string) {
    const exp = this.experiments.get(experimentId);
    if (!exp) throw new BenchmarkStoreError('experiment_missing');
    if (exp.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    const slot = exp.policy.slots.find((s) => s.id === slotId);
    if (!slot) throw new BenchmarkStoreError('slot_undeclared');
    if ([...this.runs.values()].some((r) => r.experimentId === experimentId && r.slotId === slotId))
      throw new BenchmarkStoreError('slot_taken');
    const cell = exp.policy.cells.find((c) => c.id === slot.cellId)!;
    const row = {
      id: randomUUID(),
      experimentId,
      slotId,
      phase: slot.phase,
      runIndex: slot.runIndex,
      packId: exp.packId,
      inputHash: exp.inputHash,
      keyHash: exp.keyHash,
      cohortHash: exp.cohortHash,
      snapshot: cell.snapshot,
      dispatchedAt: null,
      outcome: null,
      result: null,
      createdAt: this.stamp(),
      endedAt: null,
    } as RunRow;
    this.runs.set(row.id, row);
    return { ...row };
  }
  async markRunDispatched(id: string) {
    const row = this.runs.get(id);
    if (!row) throw new BenchmarkStoreError('run_missing');
    if (row.outcome !== null) throw new BenchmarkStoreError('run_already_finalized');
    if (row.dispatchedAt !== null) throw new BenchmarkStoreError('run_already_dispatched');
    row.dispatchedAt = this.stamp();
    return { ...row };
  }
  async getRunBySlot(experimentId: string, slotId: string) {
    const row = [...this.runs.values()].find(
      (r) => r.experimentId === experimentId && r.slotId === slotId,
    );
    return row ? { ...row } : null;
  }
  async getRun(id: string) {
    const row = this.runs.get(id);
    return row ? { ...row } : null;
  }
  async listUnfinalizedRuns(experimentId: string) {
    return [...this.runs.values()]
      .filter((r) => r.experimentId === experimentId && r.outcome === null)
      .map((r) => ({ ...r }));
  }
  async finalizeRun(id: string, value: unknown) {
    const result = runResultSchema.parse(value);
    const row = this.runs.get(id);
    if (!row) throw new BenchmarkStoreError('run_missing');
    if (row.outcome !== null) throw new BenchmarkStoreError('run_already_finalized');
    row.outcome = result.outcome;
    row.result = result;
    row.endedAt = result.endedAt;
    return { ...row };
  }
  async finishExperiment(id: string, status: 'completed' | 'cancelled') {
    const exp = this.experiments.get(id);
    if (!exp || exp.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    exp.status = status;
  }
  async listRuns(experimentId: string, query: { limit: number; cursor?: string }) {
    const all = [...this.runs.values()]
      .filter((r) => r.experimentId === experimentId)
      .sort((a, b) => a.runIndex - b.runIndex || a.slotId.localeCompare(b.slotId));
    const from = query.cursor ? Number(query.cursor) : 0;
    const items = all.slice(from, from + Math.min(query.limit, 2)).map((r) => {
      const { snapshot: _s, result: _r, ...rest } = r;
      return rest;
    });
    const next = from + items.length;
    return { items, nextCursor: next < all.length ? String(next) : null };
  }
  async getGrade(runId: string, graderVersion: string, keyHash: string, replayIdentity: string) {
    return this.grades.get([runId, graderVersion, keyHash, replayIdentity].join('|')) ?? null;
  }
  async listGrades(runId: string, query: { limit: number; cursor?: string }) {
    const all = [...this.grades.values()].filter((g) => g.runId === runId);
    const from = query.cursor ? Number(query.cursor) : 0;
    return {
      items: all.slice(from, from + query.limit),
      nextCursor: from + query.limit < all.length ? String(from + query.limit) : null,
    };
  }
  async appendGrade(value: unknown) {
    const g = gradeInputSchema.parse(value);
    const key = [g.runId, g.graderVersion, g.keyHash, g.replayIdentity].join('|');
    if (this.grades.has(key)) throw new BenchmarkStoreError('grade_exists');
    this.grades.set(key, {
      runId: g.runId,
      graderVersion: g.graderVersion,
      keyHash: g.keyHash,
      replayIdentity: g.replayIdentity,
      status: g.grade.status,
      score: g.grade.score,
      breakdown: g.grade,
      applyBuild: g.applyBuild,
      graderBuild: g.graderBuild,
      supersededGraderVersion: g.supersedes?.graderVersion ?? null,
      supersededKeyHash: g.supersedes?.keyHash ?? null,
      supersededReplayIdentity: g.supersedes?.replayIdentity ?? null,
      artifactRef: g.artifactRef,
      createdAt: this.stamp(),
    });
  }
  handle(): BenchStoreHandle {
    return {
      store: this as unknown as BenchStore,
      getAdmissionLedger: async () => this.ledger,
      close: async () => {
        this.closeCalls += 1;
      },
    };
  }
  closeCalls = 0;
}
