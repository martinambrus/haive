import {
  childExecutionRefusal,
  type ChildExecutionRefusal,
  type ChildExecutionCode,
} from './child-execution-refusal.js';
import type { AuthMode, CacheTtl, LivePriceRow } from '@haive/shared';
import type { PackManifest, RunResult, SecretLocation } from '@haive/module-benchmarks/contracts';
import {
  canonicalJson,
  readPackDirectory,
  secretAt,
  sha256,
  type LimitOverrides,
} from '@haive/module-benchmarks/pack-codec';
import {
  BenchmarkStoreError,
  type BenchmarkStore,
  type ExperimentRow,
  type PackRow,
  type RunRow,
} from '@haive/module-benchmarks/store';
import { ArtifactRefusal, type ArtifactStore, type BundleMemberInput } from './artifacts.js';
import {
  buildMutationManifest,
  MutationRefusal,
  mutationManifestJson,
  type CandidateTree,
} from './mutation.js';
import { blobMember, publishRunBundle, RUN_MEMBER } from './run-bundle.js';
import type { JournalEntry, RunJournal } from './run-journal.js';
import {
  settle,
  settleSafely,
  type SettledOutcome,
  type SettlementEvidence,
} from './settlement.js';

type EffortDecision = NonNullable<SettlementEvidence['effortDecision']>;

export type RunHookPoint =
  'after_reserve' | 'after_dispatch' | 'after_execute' | 'after_publish' | 'after_finalize';

export type RunRefusalCode =
  | ChildExecutionCode
  | 'experiment_missing'
  | 'experiment_not_open'
  | 'slot_undeclared'
  | 'admission_missing'
  | 'plan_not_approved'
  | 'account_ref_missing'
  | 'pack_unavailable'
  | 'preflight_refused'
  | 'proof_refused'
  | 'admission_budget_exceeded'
  | 'admission_envelope_unknown'
  | 'finalize_refused'
  | 'conflict'
  | 'recovery_required'
  | 'controller_error';

export type RunStore = Pick<
  BenchmarkStore,
  | 'getExperiment'
  | 'getPack'
  | 'reserveRun'
  | 'markRunDispatched'
  | 'getRunBySlot'
  | 'getRun'
  | 'listUnfinalizedRuns'
  | 'finalizeRun'
  | 'finishExperiment'
>;

export const PROOF_REFUSAL_DETAILS = [
  'network_create_failed',
  'network_not_isolated',
  'host_reachable',
  'member_set_mismatch',
  'egress_mismatch',
  'proxy_env_mismatch',
  'image_mismatch',
  'store_unreachable',
  'lease_unavailable',
  'reservation_exhausted',
  'limits_mismatch',
  'prepare_failed',
] as const;
export type ProofRefusalDetail = (typeof PROOF_REFUSAL_DETAILS)[number];

export interface ObservationProof {
  /** Tears down what prove built and returns its lease; idempotent, and a correct port never rejects. */
  release(): Promise<void>;
}

export interface ObservationRequest {
  experiment: ExperimentRow;
  /** Null during preflight: no run exists before the reservation. */
  run: RunRow | null;
  snapshot: RunRow['snapshot'];
  accountRef: string;
  wallMs: number;
}

export interface ObservationEvidence {
  /** The model's own span, set by a port whose finish step (verification) must not count as model time. */
  durationMs?: number;
  outcome: SettledOutcome | null;
  observedCliVersion: string | null;
  effortDecision: EffortDecision | null;
  prompts: { source: Buffer; final: Buffer } | null;
  delivery: Buffer | null;
  answer: Buffer | null;
  parse: Buffer | null;
  candidate: null | { base: CandidateTree; result: CandidateTree; blobs: Map<string, Buffer> };
  evidenceJson: Record<string, unknown>;
  provider: {
    name: string | null;
    authMode: AuthMode;
    cacheTtl: CacheTtl;
    chosen: LivePriceRow | null;
  };
  postApplyHash: string | null;
  apply: Buffer | null;
  /** The verifier's recorded result and how it was reached, and the measured isolation facts of the
   *  proven scope: published as their own members when present. */
  verifier?: Buffer | null;
  verifierEvidence?: Buffer | null;
  isolation?: Buffer | null;
  /** Names of the members above that were cut short; each is published `complete: false`. */
  incomplete?: readonly string[];
}

export interface ObservationPort {
  /** Profile, runtime, auth availability and transport acceptance; never a model call. */
  preflight(req: ObservationRequest): Promise<{ ok: true } | { ok: false; code: string }>;
  /** Builds and measures the scope and takes the credential lease, after the reservation and before
   *  the dispatch stamp, so every fallible step costs nothing. A refusal leaves the run reserved and
   *  unstamped (the slot resumes on the next run; `cancel` settles it). A port without `prove` runs as before. */
  prove?(
    req: ObservationRequest,
    opts: { signal?: AbortSignal },
  ): Promise<{ ok: true; proof: ObservationProof } | { ok: false; code: ProofRefusalDetail }>;
  /** The single send: called only after the dispatch claim was won, never retried. */
  execute(
    req: ObservationRequest,
    opts: { signal?: AbortSignal; proof?: ObservationProof },
  ): Promise<ObservationEvidence>;
}

export interface RunDeps {
  store: RunStore;
  journal: RunJournal;
  artifacts: ArtifactStore;
  port: ObservationPort;
  loadPack?: (pack: PackRow, artifacts: ArtifactStore) => Promise<PackManifest>;
  now(): Date;
  monotonic(): number;
  hooks?: { at(point: RunHookPoint): void | Promise<void> };
  maxInFlight?: number;
  /** Smaller codec bounds for the evidence member in a test; production uses the codec defaults. */
  evidenceLimits?: LimitOverrides;
}

export type RunSlotResult =
  | { status: 'cancelled'; dispatchedAt: null }
  | { status: 'finalized'; runId: string; result: RunResult }
  | { status: 'already_finalized'; runId: string; result: RunResult | null }
  | { status: 'lost_claim'; runId: string }
  | { status: 'in_flight'; runId: string }
  | { status: 'refused'; code: RunRefusalCode; detail?: string; runId?: string; paths?: string[] };

export interface RunSlotInput {
  experimentId: string;
  slotId: string;
  approvedPlanHash: string;
  accountRef: string;
  signal?: AbortSignal;
}

const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const storeCode = (e: unknown): string | null => (e instanceof BenchmarkStoreError ? e.code : null);
const refused = (
  code: RunRefusalCode,
  extra: { detail?: string; runId?: string; paths?: string[] } = {},
) => ({ status: 'refused', code, ...extra }) as const;
const NO_PROVIDER = { name: null, authMode: 'api_key', cacheTtl: '5m', chosen: null } as const;

async function defaultLoadPack(pack: PackRow, artifacts: ArtifactStore): Promise<PackManifest> {
  const loc = artifacts.packLocation(pack.artifactRef);
  return (await readPackDirectory(loc.anchor, loc.rel)).manifest;
}

/** Moves the run's journal entry forward; an entry already further along is left as it is. */
async function advance(
  deps: RunDeps,
  run: Pick<RunRow, 'id' | 'experimentId' | 'slotId'>,
  phase: JournalEntry['phase'],
  extra: { bundleRef?: string | null; intended?: RunResult | null } = {},
): Promise<void> {
  const order = ['reserved', 'dispatched', 'published', 'finalized'];
  const prior = await deps.journal.read(run.id);
  if (prior && order.indexOf(prior.phase) >= order.indexOf(phase) && extra.intended === undefined)
    return;
  await deps.journal.write({
    schemaVersion: 1,
    runId: run.id,
    experimentId: run.experimentId,
    slotId: run.slotId,
    phase: prior && order.indexOf(prior.phase) > order.indexOf(phase) ? prior.phase : phase,
    bundleRef: extra.bundleRef ?? prior?.bundleRef ?? null,
    intended: extra.intended ?? prior?.intended ?? null,
    updatedAt: deps.now().toISOString(),
  });
}

export type FinalizeOutcome =
  { ok: true; row: RunRow } | { ok: false; code: 'conflict' | 'finalize_refused' };

/** finalizeRun is not idempotent; a redelivery is an exact duplicate or a conflict. */
export async function finalizeIdempotent(
  store: RunStore,
  runId: string,
  intended: RunResult,
): Promise<FinalizeOutcome> {
  try {
    return { ok: true, row: await store.finalizeRun(runId, intended) };
  } catch (e) {
    const code = storeCode(e);
    if (code === null) throw e;
    if (code !== 'run_already_finalized') return { ok: false, code: 'finalize_refused' };
    const row = await store.getRun(runId);
    if (row?.result && sameJson(row.result, intended)) return { ok: true, row };
    return { ok: false, code: 'conflict' };
  }
}

const effortOf = (run: RunRow): string | null =>
  run.snapshot.effort === 'none' ? null : run.snapshot.effort;

function baseEvidence(run: RunRow) {
  return {
    controllerLost: false,
    provider: { ...NO_PROVIDER },
    requested: {
      model: run.snapshot.requestedModel,
      version: run.snapshot.cliVersion,
      effort: effortOf(run),
    },
    effortDecision: null,
    observedCliVersion: null,
    secretRefused: false,
    artifact: { ref: null, preApplyHash: null, postApplyHash: null },
    touchedTests: [] as string[],
    postModelFailure: null,
  };
}

/** An unsent run settled cancelled {0,0}; the reservation is released by the ledger. It has no
 *  journal entry: only the dispatch claim winner writes one. */
async function cancelUnsent(deps: RunDeps, run: RunRow): Promise<FinalizeOutcome> {
  const result = settle({
    ...baseEvidence(run),
    dispatchedAt: null,
    endedAt: deps.now().toISOString(),
    durationMs: null,
    cancelRequested: true,
    outcome: null,
  });
  const fin = await finalizeIdempotent(deps.store, run.id, result);
  return fin;
}

const member = (
  name: string,
  bytes: Buffer,
  mediaType = 'application/octet-stream',
  complete = true,
) => ({ name, bytes, mediaType, complete }) satisfies BundleMemberInput;

export function bundleMembers(
  ev: ObservationEvidence,
  evidenceLimits?: LimitOverrides,
): {
  members: BundleMemberInput[];
  postModelFailure: 'apply' | null;
  preApplyHash: string | null;
} {
  const members: BundleMemberInput[] = [];
  const whole = (name: string) => !ev.incomplete?.includes(name);
  if (ev.prompts) {
    members.push(
      member(
        RUN_MEMBER.promptSource,
        ev.prompts.source,
        'text/plain',
        whole(RUN_MEMBER.promptSource),
      ),
      member(RUN_MEMBER.promptFinal, ev.prompts.final, 'text/plain', whole(RUN_MEMBER.promptFinal)),
    );
  }
  if (ev.delivery)
    members.push(
      member(
        RUN_MEMBER.delivery,
        ev.delivery,
        'application/octet-stream',
        whole(RUN_MEMBER.delivery),
      ),
    );
  if (ev.answer)
    members.push(member(RUN_MEMBER.answer, ev.answer, 'text/plain', whole(RUN_MEMBER.answer)));
  if (ev.parse)
    members.push(member(RUN_MEMBER.parse, ev.parse, 'application/json', whole(RUN_MEMBER.parse)));
  if (ev.apply)
    members.push(
      member(RUN_MEMBER.apply, ev.apply, 'application/octet-stream', whole(RUN_MEMBER.apply)),
    );
  if (ev.verifier)
    members.push(
      member(RUN_MEMBER.verifier, ev.verifier, 'application/json', whole(RUN_MEMBER.verifier)),
    );
  if (ev.verifierEvidence)
    members.push(
      member(
        RUN_MEMBER.verifierEvidence,
        ev.verifierEvidence,
        'application/json',
        whole(RUN_MEMBER.verifierEvidence),
      ),
    );
  if (ev.isolation)
    members.push(
      member(RUN_MEMBER.isolation, ev.isolation, 'application/json', whole(RUN_MEMBER.isolation)),
    );
  let evidenceBytes: Buffer;
  try {
    evidenceBytes = Buffer.from(canonicalJson(ev.evidenceJson, evidenceLimits));
  } catch {
    // The codec throws plain errors with no code: any failure to encode is a bounds refusal.
    throw new ArtifactRefusal('too_large');
  }
  members.push(
    member(RUN_MEMBER.evidence, evidenceBytes, 'application/json', whole(RUN_MEMBER.evidence)),
  );
  let postModelFailure: 'apply' | null = null;
  let preApplyHash: string | null = null;
  if (ev.candidate) {
    try {
      const manifest = buildMutationManifest(ev.candidate.base, ev.candidate.result);
      const extra: BundleMemberInput[] = [
        member(
          RUN_MEMBER.mutationManifest,
          Buffer.from(mutationManifestJson(manifest)),
          'application/json',
        ),
      ];
      const seen = new Set<string>();
      for (const entry of manifest.entries) {
        if (entry.kind !== 'file' || entry.op === 'delete' || seen.has(entry.after.sha256))
          continue;
        const blob = ev.candidate.blobs.get(entry.after.sha256);
        if (!blob || sha256(blob) !== entry.after.sha256)
          throw new MutationRefusal('blob_mismatch');
        seen.add(entry.after.sha256);
        extra.push(member(blobMember(entry.after.sha256), blob));
      }
      members.push(...extra);
      preApplyHash = ev.candidate.result.hash;
    } catch (e) {
      if (!(e instanceof MutationRefusal)) throw e;
      postModelFailure = 'apply';
    }
  }
  return { members, postModelFailure, preApplyHash };
}

/** A file blob is named by its hash; the manifest says which repository path held it. */
function withChangedPath(location: SecretLocation, ev: ObservationEvidence): SecretLocation {
  const member = location.member;
  if (!ev.candidate || !member?.startsWith('blob.')) return location;
  const entry = buildMutationManifest(ev.candidate.base, ev.candidate.result).entries.find(
    (e) => e.kind === 'file' && e.op !== 'delete' && blobMember(e.after.sha256) === member,
  );
  return entry ? secretAt(location, { path: entry.path }) : location;
}

type Existing = RunSlotResult | { resume: RunRow };
function classifyExisting(existing: RunRow, entry: JournalEntry | null): Existing {
  if (existing.outcome !== null)
    return { status: 'already_finalized', runId: existing.id, result: existing.result };
  if (existing.dispatchedAt === null) return { resume: existing };
  if (entry?.phase === 'published' && entry.intended)
    return refused('recovery_required', { runId: existing.id });
  return { status: 'in_flight', runId: existing.id };
}

export async function runSlot(deps: RunDeps, input: RunSlotInput): Promise<RunSlotResult> {
  const { store, port } = deps;
  const exp = await store.getExperiment(input.experimentId);
  if (!exp) return refused('experiment_missing');
  const slot = exp.policy.slots.find((s) => s.id === input.slotId);
  if (!slot) return refused('slot_undeclared');
  let existing = await store.getRunBySlot(input.experimentId, input.slotId);
  if (existing && existing.outcome !== null)
    return { status: 'already_finalized', runId: existing.id, result: existing.result };
  if (exp.status !== 'open') return refused('experiment_not_open');
  if (!exp.policy.admission) return refused('admission_missing');
  if (exp.policy.admission.planHash !== input.approvedPlanHash) return refused('plan_not_approved');
  if (input.accountRef.trim() === '') return refused('account_ref_missing');

  let run: RunRow | null = null;
  if (existing) {
    const verdict = classifyExisting(existing, await deps.journal.read(existing.id));
    if (!('resume' in verdict)) return verdict;
    run = verdict.resume;
  }

  const pack = await store.getPack(exp.packId, exp.inputHash, exp.keyHash);
  if (!pack) return refused('pack_unavailable');
  try {
    const manifest = await (deps.loadPack ?? defaultLoadPack)(pack, deps.artifacts);
    if (!sameJson(manifest, pack.manifest)) return refused('pack_unavailable');
  } catch {
    return refused('pack_unavailable');
  }

  const req = (r: RunRow | null): ObservationRequest => ({
    experiment: exp,
    run: r,
    snapshot: r?.snapshot ?? exp.policy.cells.find((c) => c.id === slot.cellId)!.snapshot,
    accountRef: input.accountRef,
    wallMs: exp.policy.limits.wallMs,
  });
  const abortedResult = async (): Promise<RunSlotResult | null> => {
    if (!input.signal?.aborted) return null;
    if (!run) return { status: 'cancelled', dispatchedAt: null };
    const fin = await cancelUnsent(deps, run);
    if (!fin.ok) return refused(fin.code, { runId: run.id });
    return { status: 'finalized', runId: run.id, result: fin.row.result! };
  };
  const pre = await port.preflight(req(run));
  if (input.signal?.aborted) return (await abortedResult())!;
  if (!pre.ok) return refused('preflight_refused', { detail: pre.code });

  if (!run) {
    try {
      run = await store.reserveRun(input.experimentId, input.slotId);
    } catch (e) {
      const code = storeCode(e);
      if (code === 'slot_taken') {
        existing = await store.getRunBySlot(input.experimentId, input.slotId);
        if (!existing) throw e;
        const verdict = classifyExisting(existing, await deps.journal.read(existing.id));
        if (!('resume' in verdict)) return verdict;
        run = verdict.resume;
      } else if (
        code === 'admission_budget_exceeded' ||
        code === 'admission_envelope_unknown' ||
        code === 'experiment_not_open' ||
        code === 'experiment_missing' ||
        code === 'slot_undeclared'
      )
        return refused(code);
      else throw e;
    }
  }
  const reserved: RunRow = run;
  await deps.hooks?.at('after_reserve');

  const aborted = await abortedResult();
  if (aborted) return aborted;

  let proof: ObservationProof | null = null;
  if (port.prove) {
    const proven = await port.prove(req(reserved), { signal: input.signal });
    if (!proven.ok) return refused('proof_refused', { detail: proven.code, runId: reserved.id });
    proof = proven.proof;
  }
  const release = async () => {
    try {
      await proof?.release();
    } catch {
      // A correct port never rejects; a rejection must not change the run's result.
    }
  };

  let stamped: RunRow;
  let ev: ObservationEvidence | null;
  let childRefusal: ChildExecutionRefusal | null = null;
  let t0: number;
  let durationMs: number;
  let endedAt: string;
  try {
    if (proof) {
      const lateAbort = await abortedResult();
      if (lateAbort) return lateAbort;
    }
    try {
      stamped = await store.markRunDispatched(reserved.id);
    } catch (e) {
      const code = storeCode(e);
      if (code === 'run_already_dispatched') return { status: 'lost_claim', runId: reserved.id };
      if (code === 'run_already_finalized') {
        const row = await store.getRun(reserved.id);
        return { status: 'already_finalized', runId: reserved.id, result: row?.result ?? null };
      }
      if (code === 'experiment_not_open')
        return refused('experiment_not_open', { runId: reserved.id });
      throw e;
    }
    await advance(deps, stamped, 'dispatched');
    await deps.hooks?.at('after_dispatch');

    t0 = deps.monotonic();
    try {
      ev = await port.execute(
        req(stamped),
        proof ? { signal: input.signal, proof } : { signal: input.signal },
      );
    } catch (error) {
      childRefusal = childExecutionRefusal(error);
      ev = null;
    }
    const measured = ev?.durationMs;
    durationMs =
      typeof measured === 'number' && Number.isFinite(measured) && measured >= 0
        ? measured
        : Math.max(0, deps.monotonic() - t0);
    endedAt = deps.now().toISOString();
  } finally {
    await release();
  }
  await deps.hooks?.at('after_execute');

  let ref: string | null = null;
  let secretRefused = false;
  let secretRefusal: SecretLocation | undefined;
  let outputRefused = false;
  let postModelFailure: 'apply' | null = null;
  let preApplyHash: string | null = null;
  if (ev) {
    try {
      const built = bundleMembers(ev, deps.evidenceLimits);
      postModelFailure = built.postModelFailure;
      preApplyHash = built.preApplyHash;
      ref = await publishRunBundle(deps.artifacts, { runId: stamped.id, members: built.members });
    } catch (e) {
      if (e instanceof ArtifactRefusal && e.code === 'secret') {
        secretRefused = true;
        secretRefusal = e.secretRefusal && withChangedPath(e.secretRefusal, ev);
      } else if (e instanceof ArtifactRefusal && e.code === 'too_large') outputRefused = true;
      else throw e;
    }
  }
  const result = settleSafely({
    ...baseEvidence(stamped),
    dispatchedAt: stamped.dispatchedAt,
    endedAt,
    durationMs,
    cancelRequested: input.signal?.aborted ?? false,
    outcome: ev?.outcome ?? null,
    provider: ev?.provider ?? { ...NO_PROVIDER },
    effortDecision: ev?.effortDecision ?? null,
    observedCliVersion: ev?.observedCliVersion ?? null,
    secretRefused,
    secretRefusal,
    outputRefused,
    artifact: {
      ref: secretRefused || outputRefused ? null : ref,
      preApplyHash,
      postApplyHash: ev?.postApplyHash ?? null,
    },
    postModelFailure,
  });
  if (childRefusal)
    result.exclusions = [
      ...new Set([...result.exclusions, childRefusal.code, ...childRefusal.paths]),
    ].sort();
  await advance(deps, stamped, 'published', { bundleRef: result.artifactRef, intended: result });
  await deps.hooks?.at('after_publish');

  const fin = await finalizeIdempotent(store, stamped.id, result);
  if (!fin.ok) return refused(fin.code, { runId: stamped.id });
  await advance(deps, stamped, 'finalized');
  await deps.hooks?.at('after_finalize');
  if (childRefusal)
    return refused(childRefusal.code, {
      runId: stamped.id,
      ...(childRefusal.paths.length ? { paths: childRefusal.paths } : {}),
    });
  return { status: 'finalized', runId: stamped.id, result: fin.row.result! };
}

export interface RecoveryReport {
  finalized: string[];
  unknown: string[];
  skipped: string[];
  reconciled: string[];
  live?: string[];
}

/** Journal entries whose run is already finalized are brought to phase finalized. */
async function reconcileJournal(deps: RunDeps, experimentId: string, out: string[]) {
  // Only this experiment's runs are read: an unrelated entry in the shared journal is not ours.
  const exp = await deps.store.getExperiment(experimentId);
  if (!exp) return;
  for (const slot of exp.policy.slots) {
    const row = await deps.store.getRunBySlot(experimentId, slot.id);
    if (!row || row.outcome === null || !row.result) continue;
    const entry = await deps.journal.read(row.id);
    if (!entry || entry.experimentId !== experimentId || entry.phase === 'finalized') continue;
    if (entry.intended !== null && !sameJson(entry.intended, row.result)) continue;
    await advance(deps, row, 'finalized', { intended: row.result });
    out.push(row.id);
  }
}

export async function recoverExperiment(
  deps: RunDeps,
  input: { experimentId: string; stampedBefore?: string },
): Promise<RecoveryReport> {
  const cutoff = input.stampedBefore === undefined ? null : Date.parse(input.stampedBefore);
  if (cutoff !== null && !Number.isFinite(cutoff)) throw new Error('cutoff_invalid');
  const report: RecoveryReport = {
    finalized: [],
    unknown: [],
    skipped: [],
    reconciled: [],
    ...(cutoff === null ? {} : { live: [] }),
  };
  await reconcileJournal(deps, input.experimentId, report.reconciled);
  for (const run of await deps.store.listUnfinalizedRuns(input.experimentId)) {
    if (run.dispatchedAt === null) {
      report.skipped.push(run.id);
      continue;
    }
    if (cutoff !== null && Date.parse(run.dispatchedAt) >= cutoff) {
      report.live!.push(run.id);
      continue;
    }
    const entry = await deps.journal.read(run.id);
    let intended: RunResult | null = null;
    let journalFresh = true;
    if (entry?.phase === 'published' && entry.intended) {
      journalFresh = false;
      if (entry.bundleRef === null) intended = entry.intended;
      else {
        try {
          await deps.artifacts.getBundle(entry.bundleRef);
          intended = entry.intended;
        } catch (e) {
          if (!(e instanceof ArtifactRefusal)) throw e;
        }
      }
    }
    if (!intended) {
      const ended = Math.max(deps.now().getTime(), Date.parse(run.dispatchedAt));
      intended = settle({
        ...baseEvidence(run),
        dispatchedAt: run.dispatchedAt,
        endedAt: new Date(ended).toISOString(),
        durationMs: null,
        controllerLost: true,
        cancelRequested: false,
        outcome: null,
      });
      if (journalFresh) await advance(deps, run, 'published', { bundleRef: null, intended });
    }
    const fin = await finalizeIdempotent(deps.store, run.id, intended);
    if (!fin.ok) {
      report.skipped.push(run.id);
      continue;
    }
    await advance(deps, run, 'finalized');
    (intended.outcome === 'unknown' ? report.unknown : report.finalized).push(run.id);
  }
  return report;
}

export async function cancelExperiment(
  deps: RunDeps,
  input: { experimentId: string; stampedBefore?: string },
): Promise<{ cancelled: number; finalized: number; unknown: number; live?: string[] }> {
  if (input.stampedBefore !== undefined && !Number.isFinite(Date.parse(input.stampedBefore)))
    throw new Error('cutoff_invalid');
  try {
    await deps.store.finishExperiment(input.experimentId, 'cancelled');
  } catch (e) {
    if (storeCode(e) !== 'experiment_not_open') throw e;
  }
  let cancelled = 0;
  for (const run of await deps.store.listUnfinalizedRuns(input.experimentId)) {
    if (run.dispatchedAt !== null) continue;
    if ((await cancelUnsent(deps, run)).ok) cancelled += 1;
  }
  const rec = await recoverExperiment(deps, input);
  return {
    cancelled,
    finalized: rec.finalized.length,
    unknown: rec.unknown.length,
    ...(rec.live === undefined ? {} : { live: rec.live }),
  };
}

const STOPPING = new Set<RunRefusalCode>([
  'runtime_mismatch',
  'child_refused',
  'admission_budget_exceeded',
  'admission_envelope_unknown',
  'experiment_not_open',
  'proof_refused',
]);

/** The error's string code, else its class name; never the message. */
function errorDetail(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return (e as object | null)?.constructor?.name ?? typeof e;
}

export async function runSlots(
  deps: RunDeps,
  input: Omit<RunSlotInput, 'slotId'> & { slotIds: readonly string[]; concurrency: number },
): Promise<{ results: { slotId: string; result: RunSlotResult }[]; notStarted: string[] }> {
  const limit = Math.max(1, Math.min(Math.floor(input.concurrency), deps.maxInFlight ?? 1));
  const done = new Map<string, RunSlotResult>();
  let next = 0;
  let stop = false;
  const lane = async () => {
    while (!stop && next < input.slotIds.length) {
      if (input.signal?.aborted) {
        stop = true;
        return;
      }
      const slotId = input.slotIds[next++]!;
      let result: RunSlotResult;
      try {
        result = await runSlot(deps, { ...input, slotId });
      } catch (e) {
        stop = true;
        result = refused('controller_error', { detail: errorDetail(e) });
      }
      done.set(slotId, result);
      if (result.status === 'refused' && STOPPING.has(result.code)) stop = true;
    }
  };
  await Promise.all(Array.from({ length: limit }, lane));
  return {
    results: input.slotIds
      .filter((s) => done.has(s))
      .map((slotId) => ({ slotId, result: done.get(slotId)! })),
    notStarted: input.slotIds.filter((s) => !done.has(s)),
  };
}
