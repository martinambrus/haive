import {
  childExecutionRefusal,
  type ChildExecutionRefusal,
  type ChildExecutionCode,
} from './child-execution-refusal.js';
import { GRADER_VERSION, type JudgeItem } from '@haive/module-benchmarks/graders';
import {
  assertJudgeEligible,
  buildJudgePrompt,
  FAMILY_MAP,
  type BuiltJudgePrompt,
  type FamilyMap,
  type JudgeOptions,
  type JudgePromptInput,
  type JudgeResult,
  JudgePromptRefusal,
  type JudgePromptRefusalReason,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  BenchmarkStoreError,
  type BenchmarkStore,
  type ExperimentRow,
  type JudgeObservationRow,
  type JudgeStore,
} from '@haive/module-benchmarks/store';
import type { CalibrationReuseCode } from './calibration-source.js';
import { ArtifactRefusal, type ArtifactStore } from './artifacts.js';
import { settleWithin } from './bounded-wait.js';
import {
  buildJudgeSpec,
  checkJudgeProfile,
  JudgeSpecRefusal,
  JUDGE_PROOF_RELEASE_MS,
  type JudgeEligibilityInput,
  type JudgePort,
  type JudgeCleanupCode,
  type JudgeProfile,
  type JudgeProof,
} from './judge-exec.js';
import { settleJudgeLost, settleJudgeSafely, settleJudgeUnsent } from './judge-evidence.js';
import { buildJudgeManifest, JudgeManifestRefusal } from './judge-manifest.js';

/**
 * S5c C3: admission and settlement of ONE judge observation, the judge counterpart of run.ts
 * `runSlot`. It owns the order of effects: every refusal that needs no spend happens before the
 * reservation, the dispatch stamp is the only authority on "sent", the port is called exactly once
 * and only by the stamp's winner, and whatever happens after the stamp ends in exactly one
 * finalized result (a lost or unclear call is `unknown` with its envelope retained, never dropped
 * and never re-dispatched). No second executor, no direct SDK, no provider fallback: the call goes
 * through the `JudgePort` (the S3 observation runtime).
 */

export type JudgeStorePort = Pick<
  JudgeStore,
  | 'reserveObservation'
  | 'markObservationDispatched'
  | 'finalizeObservation'
  | 'getObservationBySlot'
  | 'listUnfinalizedObservations'
>;
export type JudgeRunsPort = Pick<BenchmarkStore, 'getExperiment' | 'getRun'>;

export type JudgeHookPoint =
  'after_reserve' | 'after_dispatch' | 'after_execute' | 'after_publish' | 'after_finalize';

export type JudgeRefusalCode =
  | CalibrationReuseCode
  | ChildExecutionCode
  | 'experiment_missing'
  | 'experiment_not_open'
  | 'slot_undeclared'
  | 'judge_slot_undeclared'
  | 'admission_missing'
  | 'plan_not_approved'
  | 'profile_refused'
  | 'slot_ambiguous'
  | 'target_missing'
  | 'target_not_finalized'
  | 'target_not_succeeded'
  | 'target_mismatch'
  | 'target_unexpected'
  | 'contestant_mismatch'
  | 'request_unbound'
  | 'slot_order_unsupported'
  | 'aborted'
  | 'family_excluded'
  | 'spec_refused'
  | 'manifest_refused'
  | 'prompt_refused'
  | 'preflight_refused'
  | 'proof_refused'
  | 'admission_budget_exceeded'
  | 'admission_envelope_unknown'
  | 'finalize_refused'
  | 'sibling_mismatch'
  | 'conflict';

/** Refusals of prompts that never reached a judge, counted per matrix cell: a cell whose judge
 *  items vanish into refusals must be visible, not silently thinner. */
export class JudgeRefusalTally {
  private readonly cells = new Map<string, Map<string, number>>();
  add(cellId: string, code: string): void {
    const cell = this.cells.get(cellId) ?? new Map<string, number>();
    cell.set(code, (cell.get(code) ?? 0) + 1);
    this.cells.set(cellId, cell);
  }
  /** cellId -> code -> count. */
  counts(): Record<string, Record<string, number>> {
    return Object.fromEntries(
      [...this.cells].map(([cell, codes]) => [cell, Object.fromEntries(codes)]),
    );
  }
}

/** Production bound on controller-supplied identity labels (runLabels plus hiddenLabels). */
export const JUDGE_LABEL_LIMIT = 64;

export type BlindPromptResult =
  | { ok: true; built: BuiltJudgePrompt }
  | { ok: false; code: 'prompt_refused'; reason: JudgePromptRefusalReason }
  | { ok: false; code: 'labels_unbounded' };

/** C1's buildJudgePrompt behind the controller's own bounds. Any C1 refusal (including the
 *  unblinded one) is counted for the cell and returned as `prompt_refused` with its reason; never
 *  thrown to the caller. */
export function buildBlindJudgePrompt(
  input: JudgePromptInput,
  ctx: {
    cellId: string;
    tally: JudgeRefusalTally;
    map?: FamilyMap;
    options?: JudgeOptions;
    maxLabels?: number;
  },
): BlindPromptResult {
  const labels = input.identityEvidence.runLabels.length + (input.hiddenLabels?.length ?? 0);
  if (labels > (ctx.maxLabels ?? JUDGE_LABEL_LIMIT)) {
    ctx.tally.add(ctx.cellId, 'labels_unbounded');
    return { ok: false, code: 'labels_unbounded' };
  }
  try {
    return { ok: true, built: buildJudgePrompt(input, ctx.options, ctx.map) };
  } catch (e) {
    // Programming faults are not refusals; every other Error (ZodError included) is one.
    if (
      !(e instanceof Error) ||
      e instanceof TypeError ||
      e instanceof RangeError ||
      e instanceof ReferenceError
    )
      throw e;
    ctx.tally.add(ctx.cellId, 'prompt_refused');
    return {
      ok: false,
      code: 'prompt_refused',
      reason: e instanceof JudgePromptRefusal ? e.reason : 'invalid',
    };
  }
}

/** Ids of declared judge slots that share their position with another: candidate slots key
 *  (targetSlotId, repeatIndex, order), calibration slots (calibrationIdentity, unitId, controlId,
 *  repeatIndex, order): the identity is the qualification key, so two judge configurations may
 *  calibrate one unit in one experiment. The policy schema checks ids and targets but not this, and
 *  two such slots would let one target be judged twice in the same position. Empty means unambiguous. */
export function ambiguousJudgeSlots(policy: ExperimentRow['policy']): string[] {
  const groups = new Map<string, string[]>();
  for (const s of policy.admission?.judgeSlots ?? []) {
    const key = JSON.stringify(
      s.kind === 'candidate'
        ? ['candidate', s.targetSlotId, s.repeatIndex, s.order]
        : ['calibration', s.calibrationIdentity, s.unitId, s.controlId, s.repeatIndex, s.order],
    );
    groups.set(key, [...(groups.get(key) ?? []), s.id]);
  }
  return [...groups.values()].filter((ids) => ids.length > 1).flat();
}

/** What a candidate request must equal: derived from the stored run and its pack, see
 *  judge-request.ts. Declared here so this file takes no new import. */
export interface CandidateBindingPort {
  bind(input: { experimentId: string; targetRunId: string }): Promise<
    | {
        ok: true;
        binding: {
          packAuthorFamily: JudgeEligibilityInput['packAuthorFamily'];
          items: readonly JudgeItem[];
        };
      }
    | { ok: false; code: string }
  >;
}

export interface JudgeAdmissionDeps {
  judges: JudgeStorePort;
  runs: JudgeRunsPort;
  bindings: CandidateBindingPort;
  /** Only `putBlob`: the request prompt and the raw reply are published as content-addressed blobs. */
  artifacts: Pick<ArtifactStore, 'putBlob'>;
  port: JudgePort;
  /** Required for a stored reuse policy; re-reads, qualifies and authenticates its pinned source
   *  and answers its refusal code, or null while the source still holds. */
  validateCalibrationSource?: (
    experiment: ExperimentRow,
    eligibility: JudgeEligibilityInput,
  ) => Promise<CalibrationReuseCode | null>;
  /** Default: the shipped C1 FAMILY_MAP. */
  familyMap?: FamilyMap;
  now(): Date;
  monotonic(): number;
  hooks?: { at(point: JudgeHookPoint): void | Promise<void> };
  /** Scratch ids used by earlier calls in this process; default: a fresh set per deps object. */
  usedScratch?: Set<string>;
  /** Cache volumes the runtime may mount read-only without having created them. Default: none. */
  sharedReadOnlyVolumes?: readonly string[];
  /** Smaller reply bounds for a test; production uses the C1 defaults. */
  replyLimits?: JudgeOptions;
  releaseMs?: number;
}

export interface JudgeObservationInput {
  experimentId: string;
  /** A declared judge slot of the approved plan. */
  slotId: string;
  approvedPlanHash: string;
  /** Untrusted until `checkJudgeProfile` has parsed it. */
  profile: unknown;
  /** The blind C1 prompt, and the retained S5a items it was built from. */
  built: BuiltJudgePrompt;
  items: readonly JudgeItem[];
  rubricVersion: string;
  eligibility: JudgeEligibilityInput;
  /** The finalized contestant run a candidate slot judges; null for a calibration slot. */
  targetRunId: string | null;
  signal?: AbortSignal;
}

export type JudgeObservationResult =
  | { status: 'finalized'; observationId: string; result: JudgeResult }
  | { status: 'already_finalized'; observationId: string; result: JudgeResult | null }
  | { status: 'lost_claim'; observationId: string }
  | { status: 'in_flight'; observationId: string }
  | {
      status: 'refused';
      code: JudgeRefusalCode;
      detail?: string;
      observationId?: string;
      cleanupCode?: JudgeCleanupCode;
    };

const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
export const byCriterion = (items: readonly JudgeItem[]): JudgeItem[] =>
  [...items].sort((a, b) =>
    a.criterionId < b.criterionId ? -1 : a.criterionId > b.criterionId ? 1 : 0,
  );
const storeCode = (e: unknown): string | null => (e instanceof BenchmarkStoreError ? e.code : null);
const refused = (
  code: JudgeRefusalCode,
  extra: { detail?: string; observationId?: string; cleanupCode?: JudgeCleanupCode } = {},
): JudgeObservationResult => ({ status: 'refused', code, ...extra });

/** One scratch-id set per deps object, so two runs through the same deps cannot share an id. */
const defaultScratch = new WeakMap<object, Set<string>>();
/** The fallback scratch history of one deps object (created on first use). */
export function judgeScratchHistory(deps: object): Set<string> {
  let used = defaultScratch.get(deps);
  if (!used) {
    used = new Set<string>();
    defaultScratch.set(deps, used);
  }
  return used;
}

type Existing = JudgeObservationResult | { resume: JudgeObservationRow };
function classifyExisting(row: JudgeObservationRow): Existing {
  if (row.outcome !== null)
    return { status: 'already_finalized', observationId: row.id, result: row.result };
  if (row.dispatchedAt !== null) return { status: 'in_flight', observationId: row.id };
  return { resume: row };
}

/** finalizeObservation: an identical redelivery returns the row, a different stored result is a
 *  conflict, and a refused binding or usage leaves the row stamped for recovery. */
async function finalize(
  deps: Pick<JudgeAdmissionDeps, 'judges'>,
  id: string,
  result: JudgeResult,
): Promise<
  { ok: true; row: JudgeObservationRow } | { ok: false; refusal: JudgeObservationResult }
> {
  try {
    return { ok: true, row: await deps.judges.finalizeObservation(id, result) };
  } catch (e) {
    const code = storeCode(e);
    if (code === 'judge_already_finalized')
      return { ok: false, refusal: refused('conflict', { observationId: id }) };
    if (
      code === 'judge_binding_mismatch' ||
      code === 'admission_usage_zero' ||
      code === 'judge_missing'
    )
      return {
        ok: false,
        refusal: refused('finalize_refused', { detail: code, observationId: id }),
      };
    throw e;
  }
}

/** One judge observation: refuse what needs no spend, reserve, optionally prove, win the dispatch claim, send once
 *  through the port, publish the reply, settle and finalize. Redelivery is safe at every point. */
export async function runJudgeObservation(
  deps: JudgeAdmissionDeps,
  input: JudgeObservationInput,
): Promise<JudgeObservationResult> {
  const map = deps.familyMap ?? FAMILY_MAP;
  const exp = await deps.runs.getExperiment(input.experimentId);
  if (!exp) return refused('experiment_missing');
  const admission = exp.policy.admission;
  if (!admission) return refused('admission_missing');
  const slot = admission.judgeSlots.find((s) => s.id === input.slotId);
  if (!slot) return refused('slot_undeclared');

  let reserved: JudgeObservationRow | null = null;
  const existing = await deps.judges.getObservationBySlot(input.experimentId, input.slotId);
  if (existing) {
    const verdict = classifyExisting(existing);
    if (!('resume' in verdict)) return verdict;
    reserved = verdict.resume;
  }
  if (exp.status !== 'open') return refused('experiment_not_open');
  if (admission.planHash !== input.approvedPlanHash) return refused('plan_not_approved');

  const checked = checkJudgeProfile(input.profile, map);
  if (!checked.ok) return refused('profile_refused', { detail: checked.code });
  const profile: JudgeProfile = checked.profile;
  const { built } = input;
  if (input.rubricVersion !== GRADER_VERSION)
    return refused('manifest_refused', { detail: 'rubric_version' });

  if (slot.kind === 'candidate') {
    // Only calibration is judged in the reversed order: reduceObservations re-derives the seeded
    // mapping, so a reversed candidate observation could be paid for but never used.
    if (slot.order !== 'seeded') return refused('slot_order_unsupported');
    if (input.targetRunId === null) return refused('target_missing');
    const run = await deps.runs.getRun(input.targetRunId);
    if (!run) return refused('target_missing');
    if (run.experimentId !== input.experimentId || run.slotId !== slot.targetSlotId)
      return refused('target_mismatch');
    if (run.outcome === null) return refused('target_not_finalized');
    if (run.outcome !== 'succeeded') return refused('target_not_succeeded');
    // The contestant is caller intent: the run itself says which model served it.
    const served = run.result?.servedModel;
    if (typeof served !== 'string' || served !== input.eligibility.contestant.servedModel)
      return refused('contestant_mismatch');
    const bound = await deps.bindings.bind({
      experimentId: input.experimentId,
      targetRunId: input.targetRunId,
    });
    if (!bound.ok) return refused('request_unbound', { detail: bound.code });
    if (input.eligibility.packAuthorFamily !== bound.binding.packAuthorFamily)
      return refused('request_unbound', { detail: 'author_family' });
    let sameItems = false;
    try {
      sameItems = sameJson(byCriterion(input.items), byCriterion(bound.binding.items));
    } catch (e) {
      // A value canonical JSON cannot encode is not the bound items; a programming fault is not a refusal.
      if (
        !(e instanceof Error) ||
        e instanceof TypeError ||
        e instanceof RangeError ||
        e instanceof ReferenceError
      )
        throw e;
    }
    if (!sameItems) return refused('request_unbound', { detail: 'items' });
  } else if (input.targetRunId !== null) return refused('target_unexpected');

  if (ambiguousJudgeSlots(exp.policy).includes(slot.id)) return refused('slot_ambiguous');

  try {
    assertJudgeEligible(
      {
        judge: {
          servedModel: profile.servedModel,
          cli: profile.cli,
          observedModels: [profile.servedModel],
        },
        contestant: input.eligibility.contestant,
        packAuthorFamily: input.eligibility.packAuthorFamily,
      },
      map,
    );
  } catch {
    return refused('family_excluded');
  }

  let spec;
  try {
    spec = buildJudgeSpec({ built, profile });
  } catch (e) {
    if (e instanceof JudgeSpecRefusal) return refused('spec_refused', { detail: e.code });
    throw e;
  }
  let artifactRef: string;
  try {
    artifactRef = await deps.artifacts.putBlob(Buffer.from(built.prompt, 'utf8'));
  } catch (e) {
    // The prompt is stored nowhere, so this detail is all that names a secret scan's rule.
    if (e instanceof ArtifactRefusal)
      return refused('prompt_refused', {
        detail: e.secretRefusal
          ? `secret_${e.secretRefusal.rule.replaceAll(' ', '_').toLowerCase()}`
          : e.code,
      });
    throw e;
  }
  let manifest;
  try {
    manifest = buildJudgeManifest({
      built,
      items: input.items,
      profile,
      map,
      rubricVersion: input.rubricVersion,
      artifactRef,
      order: slot.order,
    });
  } catch (e) {
    if (e instanceof JudgeManifestRefusal) return refused('manifest_refused', { detail: e.code });
    throw e;
  }

  /** A resumed reservation must hold this manifest and this target. */
  const sameReservation = (r: JudgeObservationRow) =>
    sameJson(r.request, manifest) && r.targetRunId === input.targetRunId;

  // Both repeats of one position must have been sent the same bytes.
  for (const other of admission.judgeSlots) {
    if (
      other.id === slot.id ||
      other.kind !== slot.kind ||
      other.repeatIndex === slot.repeatIndex ||
      other.order !== slot.order ||
      other.targetSlotId !== slot.targetSlotId ||
      other.unitId !== slot.unitId ||
      other.controlId !== slot.controlId
    )
      continue;
    const sibling = await deps.judges.getObservationBySlot(input.experimentId, other.id);
    if (sibling && !sameJson(sibling.request, manifest)) return refused('sibling_mismatch');
  }
  if (reserved && !sameReservation(reserved)) return refused('conflict');

  const checkSource = async (): Promise<JudgeObservationResult | null> => {
    if (!exp.policy.calibrationSource || slot.kind !== 'candidate') return null;
    if (!deps.validateCalibrationSource) return refused('calibration_store_unavailable');
    const code = await deps.validateCalibrationSource(exp, input.eligibility);
    return code === null ? null : refused(code);
  };
  const sourceRefusal = await checkSource();
  if (sourceRefusal) return sourceRefusal;
  if (input.signal?.aborted) return refused('aborted');
  const pre = await deps.port.preflight({
    profile,
    repeatIndex: slot.repeatIndex,
    observationId: null,
  });
  if (input.signal?.aborted && !reserved) return refused('aborted');
  if (!pre.ok && !input.signal?.aborted) return refused('preflight_refused', { detail: pre.code });

  const lateSourceRefusal = await checkSource();
  if (lateSourceRefusal) return lateSourceRefusal;
  if (!reserved) {
    try {
      reserved = await deps.judges.reserveObservation({
        experimentId: input.experimentId,
        slotId: slot.id,
        targetRunId: input.targetRunId,
        request: manifest,
      });
    } catch (e) {
      const code = storeCode(e);
      if (code === 'judge_slot_taken') {
        const row = await deps.judges.getObservationBySlot(input.experimentId, slot.id);
        if (!row) throw e;
        const verdict = classifyExisting(row);
        if (!('resume' in verdict)) return verdict;
        if (!sameReservation(verdict.resume)) return refused('conflict');
        reserved = verdict.resume;
      } else if (code === 'judge_sibling_mismatch') return refused('sibling_mismatch');
      else if (
        code === 'admission_budget_exceeded' ||
        code === 'admission_envelope_unknown' ||
        code === 'experiment_not_open' ||
        code === 'experiment_missing' ||
        code === 'judge_slot_undeclared'
      )
        return refused(code);
      else throw e;
    }
  }
  const row: JudgeObservationRow = reserved;
  await deps.hooks?.at('after_reserve');

  const abortedResult = async (): Promise<JudgeObservationResult | null> => {
    if (!input.signal?.aborted) return null;
    const fin = await finalize(
      deps,
      row.id,
      settleJudgeUnsent({ endedAt: deps.now().toISOString() }),
    );
    if (!fin.ok) return fin.refusal;
    return { status: 'finalized', observationId: row.id, result: fin.row.result! };
  };
  const aborted = await abortedResult();
  if (aborted) return aborted;

  const request = {
    observationId: row.id,
    slotId: slot.id,
    repeatIndex: slot.repeatIndex,
    profile,
    spec,
    promptSha256: built.promptSha256,
    limits: profile.limits,
  };
  let proof: JudgeProof | undefined;
  if (deps.port.prove) {
    const proven = await deps.port.prove(request, { signal: input.signal });
    if (!proven.ok)
      return refused('proof_refused', {
        detail: proven.code,
        observationId: row.id,
        ...(proven.cleanupCode === undefined ? {} : { cleanupCode: proven.cleanupCode }),
      });
    proof = proven.proof;
  }

  let stamped: JudgeObservationRow;
  let evidence: Awaited<ReturnType<JudgePort['execute']>> | null;
  let childRefusal: ChildExecutionRefusal | null = null;
  let durationMs: number;
  let endedAt: string;
  try {
    if (proof) {
      const lateAbort = await abortedResult();
      if (lateAbort) return lateAbort;
    }
    try {
      stamped = await deps.judges.markObservationDispatched(row.id);
    } catch (e) {
      const code = storeCode(e);
      if (code === 'judge_already_dispatched')
        return { status: 'lost_claim', observationId: row.id };
      if (code === 'judge_already_finalized') {
        const done = await deps.judges.getObservationBySlot(input.experimentId, slot.id);
        return { status: 'already_finalized', observationId: row.id, result: done?.result ?? null };
      }
      if (code === 'experiment_not_open')
        return refused('experiment_not_open', { observationId: row.id });
      throw e;
    }
    await deps.hooks?.at('after_dispatch');
    const t0 = deps.monotonic();
    try {
      evidence = await deps.port.execute(
        request,
        proof ? { signal: input.signal, proof } : { signal: input.signal },
      );
    } catch (error) {
      childRefusal = childExecutionRefusal(error);
      // The call may have been sent: it settles unknown and is never retried.
      evidence = null;
    }
    const measured = evidence?.durationMs;
    durationMs =
      typeof measured === 'number' && Number.isFinite(measured) && measured >= 0
        ? measured
        : Math.max(0, deps.monotonic() - t0);
    endedAt = deps.now().toISOString();
  } finally {
    if (proof)
      await settleWithin(
        Promise.resolve().then(() => proof.release()),
        deps.releaseMs ?? JUDGE_PROOF_RELEASE_MS,
      );
  }
  await deps.hooks?.at('after_execute');

  let response: { artifactRef: string; sha256: string } | null = null;
  let secretRefused = false;
  let secretRefusal: JudgeResult['secretRefusal'];
  let outputRefused = false;
  const raw = evidence?.outcome?.rawOutput;
  if (typeof raw === 'string' && raw.length > 0) {
    const bytes = Buffer.from(raw);
    try {
      response = { artifactRef: await deps.artifacts.putBlob(bytes), sha256: sha256(bytes) };
    } catch (e) {
      // The call is paid and stamped: whatever else the store raised, the reply is recorded as
      // refused output and the observation settles.
      if (e instanceof ArtifactRefusal && e.code === 'secret') {
        secretRefused = true;
        secretRefusal = e.secretRefusal;
      } else outputRefused = true;
    }
  }
  await deps.hooks?.at('after_publish');

  const used = deps.usedScratch ?? judgeScratchHistory(deps);
  const result = settleJudgeSafely(
    {
      dispatchedAt: stamped.dispatchedAt,
      endedAt,
      durationMs,
      controllerLost: false,
      cancelRequested: input.signal?.aborted ?? false,
      evidence,
      profile,
      built,
      repeatIndex: slot.repeatIndex,
      rubricVersion: input.rubricVersion,
      eligibility: input.eligibility,
      familyMap: map,
      response,
      secretRefused,
      secretRefusal,
      outputRefused,
      usedScratch: used,
      sharedReadOnlyVolumes: deps.sharedReadOnlyVolumes ?? [],
    },
    { reply: deps.replyLimits },
  );
  if (childRefusal)
    result.exclusions = [
      ...new Set([...result.exclusions, childRefusal.code, ...childRefusal.paths]),
    ].sort();
  const scratch = evidence?.isolation?.scratch;
  if (scratch) for (const id of [scratch.cwd, scratch.home, scratch.session]) used.add(id);

  const fin = await finalize(deps, stamped.id, result);
  if (!fin.ok) return fin.refusal;
  await deps.hooks?.at('after_finalize');
  if (childRefusal)
    return refused(childRefusal.code, {
      observationId: stamped.id,
      ...(childRefusal.cleanupCode ? { cleanupCode: childRefusal.cleanupCode } : {}),
    });
  return { status: 'finalized', observationId: stamped.id, result: fin.row.result! };
}

/** `recoverJudgeObservations` was given a `stampedBefore` that is not a date. */
export class JudgeRecoveryInputError extends Error {
  constructor() {
    super('stampedBefore is not a valid date');
    this.name = 'JudgeRecoveryInputError';
  }
}

export interface JudgeRecoveryReport {
  finalized: string[];
  unknown: string[];
  skipped: string[];
  /** Stamped at or after `stampedBefore`: its runner may still be awaiting execute; left alone. */
  live: string[];
}

/** Settles every stamped-but-unfinalized observation of the experiment as `unknown` with its
 *  envelope retained (never re-dispatching); an unstamped one is skipped. With `stampedBefore`
 *  (ISO) a row stamped at or after it is left alone and listed `live`, so a recovery run beside a
 *  live runner cannot pre-empt its paid vote. Without it every stamped row is settled: only use
 *  that form when no runner of the experiment is alive (worker boot). */
export async function recoverJudgeObservations(
  deps: Pick<JudgeAdmissionDeps, 'judges' | 'now'>,
  input: { experimentId: string; stampedBefore?: string },
): Promise<JudgeRecoveryReport> {
  const report: JudgeRecoveryReport = { finalized: [], unknown: [], skipped: [], live: [] };
  const cutoff = input.stampedBefore === undefined ? null : Date.parse(input.stampedBefore);
  // NaN makes every `>=` false and would silently turn the cutoff off.
  if (cutoff !== null && Number.isNaN(cutoff)) throw new JudgeRecoveryInputError();
  for (const row of await deps.judges.listUnfinalizedObservations(input.experimentId)) {
    if (row.dispatchedAt === null) {
      report.skipped.push(row.id);
      continue;
    }
    if (cutoff !== null && Date.parse(row.dispatchedAt) >= cutoff) {
      report.live.push(row.id);
      continue;
    }
    const ended = Math.max(deps.now().getTime(), Date.parse(row.dispatchedAt));
    try {
      await deps.judges.finalizeObservation(
        row.id,
        settleJudgeLost({
          dispatchedAt: row.dispatchedAt,
          endedAt: new Date(ended).toISOString(),
        }),
      );
      report.unknown.push(row.id);
    } catch (e) {
      // A racing writer finalized it first: whatever it stored stands.
      if (storeCode(e) !== 'judge_already_finalized') throw e;
      report.finalized.push(row.id);
    }
  }
  return report;
}

/** Finalizes every UNSENT observation of the experiment as cancelled {0,0}; a stamped one is left
 *  for recovery. Does not touch the experiment's own status. */
export async function cancelJudgeObservations(
  deps: Pick<JudgeAdmissionDeps, 'judges' | 'now'>,
  input: { experimentId: string },
): Promise<{ cancelled: number }> {
  let cancelled = 0;
  for (const row of await deps.judges.listUnfinalizedObservations(input.experimentId)) {
    if (row.dispatchedAt !== null) continue;
    try {
      await deps.judges.finalizeObservation(
        row.id,
        settleJudgeUnsent({ endedAt: deps.now().toISOString() }),
      );
      cancelled += 1;
    } catch (e) {
      // Finalized or stamped since the list was read: not an unsent row any more.
      const code = storeCode(e);
      if (code !== 'judge_already_finalized' && code !== 'admission_usage_zero') throw e;
    }
  }
  return { cancelled };
}
