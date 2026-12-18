import type { Pack } from '@haive/module-benchmarks/contracts';
import { judgeSlotSchema } from '@haive/module-benchmarks/contracts';
import {
  GRADER_VERSION,
  readGradingKey,
  type GraderOptions,
  type GradingKey,
} from '@haive/module-benchmarks/graders';
import {
  CalibrationCorpusError,
  CalibrationGateInputError,
  FAMILY_MAP,
  calibrationUnit,
  familyOf,
  judgeConfigIdentitySchema,
  planCalibrationUnit,
  qualificationKey,
  qualify,
  readControlCorpus,
  unitDigest,
  type CalibrationPlanEntry,
  type CalibrationUnit,
  type CalibrationPlanEvidence,
  type CorpusOptions,
  type FactOrder,
  type FamilyMap,
  type JudgeConfigIdentity,
  type JudgeOptions,
  type PlanCalibrationInput,
  type UnitDigest,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { JudgeObservationRow } from '@haive/module-benchmarks/store';
import {
  judgeScratchHistory,
  runJudgeObservation,
  type CandidateBindingPort,
  type JudgeAdmissionDeps,
  type JudgeObservationResult,
  type JudgeStorePort,
} from './judge-admission.js';
import {
  checkJudgeProfile,
  judgeDispatchManifest,
  type JudgeEligibilityInput,
  type JudgeProfile,
} from './judge-exec.js';

/**
 * S5c C4: the calibration run of one judge profile on one unit of one pack. It plans the controls
 * (pure), declares their slots, sends each one through `runJudgeObservation` (never the port or the
 * store directly) and decides qualification by recomputing the gate over the finalized rows every
 * time: there is no cached pass and no table. The expectations live in the plan evidence only; the
 * judge sees the same blind request as for a candidate.
 */

export interface CalibrationTarget {
  pack: Pack;
  unitId: string;
  /** Untrusted until `checkJudgeProfile` has parsed it. */
  profile: unknown;
  eligibility: JudgeEligibilityInput;
  map?: FamilyMap;
  judgeOptions?: JudgeOptions;
  graderOptions?: GraderOptions;
  corpusOptions?: CorpusOptions;
}

export interface CalibrationPlan {
  unitId: string;
  profile: JudgeProfile;
  config: JudgeConfigIdentity;
  digest: UnitDigest;
  key: string;
  /** The full key hash of the pack the plan was made from: provenance, never part of `key`. */
  provenance: { keyHash: string };
  /** Controller-only: holds the expectations. */
  evidence: CalibrationPlanEvidence;
  entries: CalibrationPlanEntry[];
  mapVersion: string;
  /** What the module's `qualify` re-derives its own plan from. */
  basis: {
    key: GradingKey;
    unit: CalibrationUnit;
    identityEvidence: PlanCalibrationInput['identityEvidence'];
  };
}

export type CalibrationPlanCode =
  | 'profile_refused'
  | 'key_invalid'
  | 'not_calibratable'
  | 'corpus_invalid'
  | 'contestant_unknown'
  | 'prompt_refused';
export type PlanResult =
  { ok: true; plan: CalibrationPlan } | { ok: false; code: CalibrationPlanCode; detail?: string };

const fail = (code: CalibrationPlanCode, detail?: string): PlanResult => ({
  ok: false,
  code,
  ...(detail === undefined ? {} : { detail }),
});

/** Pure: no store, no IO, never throws for a pack or profile that cannot be calibrated. */
export function planJudgeCalibration(target: CalibrationTarget): PlanResult {
  const map = target.map ?? FAMILY_MAP;
  const checked = checkJudgeProfile(target.profile, map);
  if (!checked.ok) return fail('profile_refused', checked.code);
  const profile = checked.profile;

  let key;
  try {
    key = readGradingKey(target.pack);
  } catch {
    return fail('key_invalid');
  }
  try {
    const corpus = readControlCorpus(target.pack, target.corpusOptions);
    if (!corpus || !Object.hasOwn(corpus.units, target.unitId)) return fail('not_calibratable');
    if (!Object.hasOwn(key.units, target.unitId))
      return fail('not_calibratable', 'unit_not_in_key');
    const unit = calibrationUnit(corpus, target.unitId);

    let contestantFamily;
    try {
      contestantFamily = familyOf(target.eligibility.contestant.servedModel, map);
    } catch {
      return fail('contestant_unknown');
    }
    const config = judgeConfigIdentitySchema.safeParse({
      servedModel: profile.servedModel,
      ...judgeDispatchManifest(profile, map),
    });
    if (!config.success) return fail('profile_refused', 'config_invalid');

    const identityEvidence: CalibrationPlan['basis']['identityEvidence'] = {
      contestant: {
        servedModel: target.eligibility.contestant.servedModel,
        family: contestantFamily,
      },
      packAuthorFamily: target.eligibility.packAuthorFamily,
      runLabels: [],
    };
    const { evidence, entries } = planCalibrationUnit({
      key,
      unitId: target.unitId,
      unit,
      identityEvidence,
      ...(target.judgeOptions ? { judgeOptions: target.judgeOptions } : {}),
      ...(target.graderOptions ? { graderOptions: target.graderOptions } : {}),
      map,
    });
    const digest = unitDigest(key, target.unitId, unit, {
      ...(target.graderOptions ? { graderOptions: target.graderOptions } : {}),
      ...(target.judgeOptions ? { judgeOptions: target.judgeOptions } : {}),
    });
    return {
      ok: true,
      plan: {
        unitId: target.unitId,
        profile,
        config: config.data,
        digest,
        key: qualificationKey({ config: config.data, digest }),
        provenance: { keyHash: key.keyHash },
        evidence,
        entries,
        mapVersion: map.version,
        basis: { key, unit, identityEvidence },
      },
    };
  } catch (e) {
    if (e instanceof CalibrationCorpusError) return fail('corpus_invalid', e.code);
    // Same split as admission: a programming fault is not a refusal, any other Error is.
    if (
      !(e instanceof Error) ||
      e instanceof TypeError ||
      e instanceof RangeError ||
      e instanceof ReferenceError
    )
      throw e;
    return fail('prompt_refused');
  }
}

/** Deterministic, unique per (key, control, order), and independent of the expected vectors. */
export function calibrationSlotId(key: string, controlId: string, order: FactOrder): string {
  return `cal:${key.slice(0, 24)}:${sha256(canonicalJson([controlId, order])).slice(0, 24)}`;
}

/** The slots to declare in the experiment policy; the policy hash and envelope are the caller's. */
export function declareCalibrationSlots(
  plan: CalibrationPlan,
  caller: { judgePolicyHash: string; envelope: { tokens: number | null; usd: number | null } },
) {
  return plan.entries.map((e) =>
    judgeSlotSchema.parse({
      id: calibrationSlotId(plan.key, e.controlId, e.order),
      kind: 'calibration',
      unitId: plan.unitId,
      targetSlotId: null,
      controlId: e.controlId,
      repeatIndex: 0,
      order: e.order,
      judgePolicyHash: caller.judgePolicyHash,
      calibrationIdentity: plan.key,
      envelope: caller.envelope,
    }),
  );
}

/** A calibration slot judges no contestant run, so no candidate request is ever bound. */
export const CALIBRATION_BINDINGS: CandidateBindingPort = {
  bind: async () => ({ ok: false, code: 'calibration_has_no_candidate' }),
};

export type CalibrationDeps = Omit<JudgeAdmissionDeps, 'bindings'>;
export interface CalibrationRunInput {
  experimentId: string;
  approvedPlanHash: string;
  plan: CalibrationPlan;
  eligibility: JudgeEligibilityInput;
  signal?: AbortSignal;
  /** Default false: the run stops at the first attempt that is not a clean observation. */
  continueAfterFailure?: boolean;
}
export interface CalibrationAttempt {
  controlId: string;
  order: FactOrder;
  slotId: string;
  result: JudgeObservationResult;
}
export interface CalibrationRunReport {
  attempts: CalibrationAttempt[];
  stoppedAt: string | null;
  /** Set when nothing was dispatched because the plan was made under another family map. */
  refused: 'map_mismatch' | null;
}

const isClean = (r: JudgeObservationResult) =>
  (r.status === 'finalized' || r.status === 'already_finalized') &&
  r.result !== null &&
  r.result.outcome === 'completed' &&
  r.result.exclusions.length === 0;

/** One entry at a time, in plan order. A finalized slot is never re-sent: admission answers
 *  `already_finalized`, so running a finished unit again dispatches nothing. */
export async function runCalibrationUnit(
  deps: CalibrationDeps,
  input: CalibrationRunInput,
): Promise<CalibrationRunReport> {
  const map = deps.familyMap ?? FAMILY_MAP;
  const { plan } = input;
  if (
    plan.mapVersion !== map.version ||
    plan.config.familyMapVersion !== map.version ||
    plan.config.familyMapSha256 !== map.sha256
  )
    return { attempts: [], stoppedAt: null, refused: 'map_mismatch' };
  const attempts: CalibrationAttempt[] = [];
  let stoppedAt: string | null = null;
  // One deps object for every entry, so the scratch history is shared across entries and, through
  // the caller's deps, across calls.
  const admission = {
    ...deps,
    bindings: CALIBRATION_BINDINGS,
    usedScratch: deps.usedScratch ?? judgeScratchHistory(deps),
  };
  for (const entry of plan.entries) {
    const slotId = calibrationSlotId(plan.key, entry.controlId, entry.order);
    const result = await runJudgeObservation(admission, {
      experimentId: input.experimentId,
      slotId,
      approvedPlanHash: input.approvedPlanHash,
      profile: plan.profile,
      built: entry.built,
      items: entry.items,
      rubricVersion: GRADER_VERSION,
      eligibility: input.eligibility,
      targetRunId: null,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    attempts.push({ controlId: entry.controlId, order: entry.order, slotId, result });
    if (!isClean(result) && !input.continueAfterFailure) {
      stoppedAt = slotId;
      break;
    }
  }
  return { attempts, stoppedAt, refused: null };
}

export type QualificationCheck =
  | ({ reason?: undefined } & ReturnType<typeof qualify>)
  | { qualified: false; reason: CalibrationPlanCode | 'gate_input_invalid'; detail?: string };

/** Rows the gate cannot read are not a qualification: the answer is `gate_input_invalid`, with the
 *  gate's own code as the detail, never a throw. */
const qualifyPlan = (
  plan: CalibrationPlan,
  target: CalibrationTarget,
  rows: readonly JudgeObservationRow[],
  expectedKey: string | undefined,
): QualificationCheck => {
  try {
    return qualify({
      ...plan.basis,
      unitId: plan.unitId,
      config: plan.config,
      observations: rows,
      ...(expectedKey === undefined ? {} : { expectedKey }),
      ...(target.map ? { map: target.map } : {}),
      ...(target.judgeOptions ? { judgeOptions: target.judgeOptions } : {}),
      ...(target.graderOptions ? { graderOptions: target.graderOptions } : {}),
    });
  } catch (e) {
    if (e instanceof CalibrationGateInputError)
      return { qualified: false, reason: 'gate_input_invalid', detail: e.code };
    throw e;
  }
};

/** Pure over already loaded rows (a pass recorded in an earlier experiment). The verdict is
 *  recomputed from the finalized observations on every call. */
export function qualifyJudgeCalibration(
  target: CalibrationTarget,
  rows: readonly JudgeObservationRow[],
  expectedKey?: string,
): QualificationCheck {
  const planned = planJudgeCalibration(target);
  if (!planned.ok) return { qualified: false, reason: planned.code };
  return qualifyPlan(planned.plan, target, rows, expectedKey);
}

/** Reads the row of every planned slot (a missing row is absent) and qualifies. */
export async function checkQualification(
  judges: Pick<JudgeStorePort, 'getObservationBySlot'>,
  input: { experimentId: string; target: CalibrationTarget; expectedKey?: string },
): Promise<QualificationCheck> {
  const planned = planJudgeCalibration(input.target);
  if (!planned.ok) return { qualified: false, reason: planned.code };
  const rows: JudgeObservationRow[] = [];
  for (const e of planned.plan.entries) {
    const row = await judges.getObservationBySlot(
      input.experimentId,
      calibrationSlotId(planned.plan.key, e.controlId, e.order),
    );
    if (row) rows.push(row);
  }
  return qualifyPlan(planned.plan, input.target, rows, input.expectedKey);
}
