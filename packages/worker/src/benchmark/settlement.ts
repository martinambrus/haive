import {
  canonicalModelKey,
  resolveServedModel,
  type AuthMode,
  type CacheTtl,
  type InvocationCost,
  type LivePriceRow,
} from '@haive/shared';
import { normalizeTokens } from '@haive/shared/stats';
import {
  effortDecisionSchema,
  runResultSchema,
  type RunResult,
  type SecretLocation,
} from '@haive/module-benchmarks/contracts';
import { assertSafeData, SecretRefusal } from '@haive/module-benchmarks/pack-codec';
import type { EffortDecision } from '../cli-adapters/types.js';
import type { ExecutionOutcome } from '../queues/cli-exec/invocation-contracts.js';
import { calculateInvocationCost } from '../queues/cli-exec/invocation-completion.js';
import { benchmarkModelKey, benchmarkPrice } from './pricing.js';

/** The part of one supervised invocation's outcome that settlement reads. */
export type SettledOutcome = Pick<
  ExecutionOutcome,
  | 'exitCode'
  | 'rawOutput'
  | 'errorMessage'
  | 'tokenUsage'
  | 'requestUsage'
  | 'modelIdentity'
  | 'toolUsage'
  | 'codexAppServer'
  | 'transportPolicy'
  | 'transportPolicyRefusal'
  | 'streamErrorCode'
  | 'streamFailureClass'
  | 'evidence'
>;

export interface SettlementEvidence {
  /** The store's dispatch stamp is the only authority on "sent". */
  dispatchedAt: string | null;
  /** Supplied by the controller at terminal evidence or recovery; never regenerated here. */
  endedAt: string;
  durationMs: number | null;
  controllerLost: boolean;
  cancelRequested: boolean;
  outcome: SettledOutcome | null;
  provider: {
    name: string | null;
    authMode: AuthMode;
    cacheTtl: CacheTtl;
    chosen: LivePriceRow | null;
  };
  requested: { model: string; version: string | null; effort: string | null };
  /** Judge reroute checks use the served binding; pricing still uses the dispatch request. */
  pricingRequestedModel?: string;
  effortDecision: EffortDecision | null;
  observedCliVersion: string | null;
  secretRefused: boolean;
  /** Which rule refused and where; kept only on a refused result. */
  secretRefusal?: SecretLocation;
  /** The run's output exceeded what an artifact can hold: the same drop as a secret, other exclusion. */
  outputRefused?: boolean;
  artifact: { ref: string | null; preApplyHash: string | null; postApplyHash: string | null };
  touchedTests: string[];
  postModelFailure: 'apply' | 'verifier' | null;
}

export const EXCLUSION_CODES = Object.freeze([
  'secret_refused',
  'version_mismatch',
  'reroute',
  'mixed_model',
  'effort_dropped',
  'web_used',
  'environment_unverifiable',
  'transport_refused',
  'output_overflow',
  'apply_failed',
  'verifier_failed',
] as const);
export type ExclusionCode = (typeof EXCLUSION_CODES)[number];

/** Native web tools by the names the CLIs report: claude WebSearch/WebFetch, codex web_search, gemini google_web_search/web_fetch. */
const WEB_TOOLS = new Set([
  'WebSearch',
  'WebFetch',
  'web_search',
  'google_web_search',
  'web_fetch',
]);

type Outcome = RunResult['outcome'];
type Admission = NonNullable<RunResult['admissionUsage']>;

type Data = NonNullable<RunResult['usage']>;
const json = (value: unknown): Data => JSON.parse(JSON.stringify(value)) as Data;
const positiveOrNull = (n: number | null): number | null =>
  n !== null && Number.isFinite(n) && n > 0 ? n : null;

function verifiedDeath(o: SettledOutcome): boolean {
  const ev = o.evidence;
  return ev?.cleanup?.status === 'verified-absent' && ev.cleanupFailures.length === 0;
}

/** Everything structural a known CLI success needs; no message text is read. */
function knownSuccess(o: SettledOutcome): boolean {
  const ev = o.evidence;
  return (
    ev !== undefined &&
    ev.termination.cause === 'exit' &&
    o.exitCode === 0 &&
    o.errorMessage === null &&
    o.transportPolicyRefusal === undefined &&
    o.streamErrorCode === undefined &&
    o.streamFailureClass === undefined &&
    (o.codexAppServer?.failure ?? null) === null &&
    ev.raw.complete &&
    verifiedDeath(o) &&
    o.tokenUsage != null &&
    o.tokenUsage.outputTokens !== null &&
    (o.rawOutput ?? '').trim() !== ''
  );
}

function servedModels(o: SettledOutcome, provider: string | null): string[] {
  return [
    ...new Set(
      [
        ...(o.evidence?.models ?? []),
        ...(provider === 'antigravity'
          ? (o.modelIdentity?.rawLabels ?? []).map((model) => ({ channel: 'label', model }))
          : []),
      ]
        .filter(
          (m) => m.channel === 'served' || (provider === 'antigravity' && m.channel === 'label'),
        )
        .map((m) => resolveServedModel(provider, m.model)!),
    ),
  ];
}

function derivedExclusions(e: SettlementEvidence, o: SettledOutcome): Set<ExclusionCode> {
  const out = new Set<ExclusionCode>();
  const wanted = e.requested.version;
  if (wanted !== null) {
    const seen = [e.observedCliVersion, o.codexAppServer?.binaryVersion ?? null];
    if (seen.some((v) => v !== null && v !== wanted)) out.add('version_mismatch');
    if (seen.every((v) => v === null)) out.add('environment_unverifiable');
  }
  const want = canonicalModelKey(resolveServedModel(e.provider.name, e.requested.model));
  const served = servedModels(o, e.provider.name);
  const identityServed = resolveServedModel(e.provider.name, o.modelIdentity?.served);
  if (e.provider.name === 'antigravity' && identityServed !== null) served.push(identityServed);
  if (
    (e.provider.name === 'antigravity' &&
      o.modelIdentity?.source === 'antigravity-log' &&
      identityServed !== null &&
      identityServed === o.modelIdentity.served &&
      o.modelIdentity.match === 'unknown' &&
      (o.modelIdentity.requested !== null ||
        (o.modelIdentity.rawLabels ?? []).some(
          (label) => resolveServedModel(e.provider.name, label) === label,
        ))) ||
    (e.provider.name === 'antigravity' &&
      (o.evidence?.models ?? []).some(
        (m) => m.channel === 'label' && resolveServedModel(e.provider.name, m.model) === m.model,
      )) ||
    served.some((m) => canonicalModelKey(m) !== want) ||
    (identityServed !== null && canonicalModelKey(identityServed) !== want) ||
    o.modelIdentity?.match === 'differs'
  )
    out.add('reroute');
  if (new Set(served.map((m) => canonicalModelKey(m))).size > 1) out.add('mixed_model');
  if (e.effortDecision?.source === 'dropped') out.add('effort_dropped');
  const policyEffort = o.transportPolicy?.effort ?? null;
  if (policyEffort !== null && e.requested.effort !== null && policyEffort !== e.requested.effort)
    out.add('effort_dropped');
  if (Object.keys(o.toolUsage?.tools ?? {}).some((t) => WEB_TOOLS.has(t))) out.add('web_used');
  const coverage = o.toolUsage?.coverage ?? null;
  if (
    o.transportPolicy?.enforcement === 'unverifiable' ||
    cleanupFailed(o) ||
    (o.transportPolicy?.enforcement !== 'verified' && coverage !== 'full')
  )
    out.add('environment_unverifiable');
  return out;
}

function cleanupFailed(o: SettledOutcome): boolean {
  const ev = o.evidence;
  return ev?.cleanup?.status === 'failed' || (ev?.cleanupFailures.length ?? 0) > 0;
}

interface Measured {
  usage: RunResult['usage'];
  cost: RunResult['cost'];
  /** Admission dimensions, only meaningful when the measurement is complete and verified. */
  admission: Admission | null;
}

function measure(
  e: SettlementEvidence,
  o: SettledOutcome,
  verifiedExit: boolean,
  exclusions: Set<ExclusionCode>,
): Measured {
  const tu = o.tokenUsage;
  if (!tu) return { usage: null, cost: null, admission: null };
  const normalized = normalizeTokens({
    provider: e.provider.name,
    inputTokens: tu.inputTokens,
    outputTokens: tu.outputTokens,
    cacheReadTokens: tu.cacheReadTokens ?? 0,
    cacheCreationTokens: tu.cacheCreationTokens ?? 0,
  });
  const complete = verifiedExit && tu.outputTokens !== null;
  // There is no per-model token split: one approved rate cannot price a mixed
  // or rerouted Antigravity run. Keep usage but record its total as unpriced.
  const unpriced =
    e.provider.name === 'antigravity' &&
    (exclusions.has('mixed_model') || exclusions.has('reroute'));
  const cost: InvocationCost | null = calculateInvocationCost({
    providerName: e.provider.name,
    authMode: e.provider.authMode,
    modelKey: benchmarkModelKey(
      o.modelIdentity?.served,
      e.pricingRequestedModel ?? e.requested.model,
      null,
      e.provider.name,
    ),
    tokenUsage: tu,
    requestUsage: o.requestUsage,
    cacheTtl: e.provider.cacheTtl,
    chosen: unpriced ? null : benchmarkPrice(e.provider.chosen),
  });
  const billable = cost !== null && cost.source !== 'none' && cost.billable;
  const notional = cost !== null && cost.source !== 'none' && !cost.billable;
  const rq = o.requestUsage;
  return {
    usage: json({
      tokenUsage: tu,
      normalized: { ...normalized, provider: e.provider.name },
      complete,
      requestUsage: rq
        ? {
            coverage: rq.coverage,
            inputConvention: rq.inputConvention,
            requestCount: rq.requestCount,
            modelCoverage: rq.modelCoverage,
            reasons: rq.reasons,
          }
        : null,
    }),
    cost: cost
      ? json({
          cost,
          billableUsd: billable ? cost.costUsd : null,
          notionalUsd: notional ? cost.costUsd : null,
        })
      : null,
    admission: {
      tokens: complete ? positiveOrNull(normalized.totalTokens) : null,
      usd: complete && billable ? positiveOrNull(cost.costUsd) : null,
    },
  };
}

function effortOf(d: EffortDecision | null): RunResult['effortDecision'] {
  if (!d) return null;
  const parsed = effortDecisionSchema.safeParse(d);
  return parsed.success ? parsed.data : null;
}

/** Map one invocation's evidence to the single RunResult it finalizes (first matching row wins). */
export function settle(e: SettlementEvidence): RunResult {
  const sent = e.dispatchedAt !== null;
  const o = e.outcome;
  // The stamp is the database clock, endedAt the controller's: never end before the start.
  const endedAt =
    sent && Date.parse(e.endedAt) < Date.parse(e.dispatchedAt!) ? e.dispatchedAt! : e.endedAt;
  const head = { endedAt, touchedTests: [] as string[] };
  const bare = {
    effortDecision: null,
    servedModel: null,
    usage: null,
    cost: null,
    tools: null,
    artifactRef: null,
    preApplyHash: null,
    postApplyHash: null,
  };

  // Rows 1-2: nothing was sent, so nothing was measured.
  if (!sent) {
    const cancelled = e.cancelRequested;
    return runResultSchema.parse({
      ...head,
      ...bare,
      outcome: cancelled ? 'cancelled' : 'failed',
      exclusions: [],
      startedAt: null,
      durationMs: null,
      ...(cancelled ? { admissionUsage: { tokens: 0, usd: 0 } } : {}),
    });
  }

  let outcome: Outcome;
  const exclusions = new Set<ExclusionCode>();
  let measuredAdmission = false;
  const refusal = o?.transportPolicyRefusal;
  const ev = o?.evidence;
  const cause = ev?.termination.cause ?? null;
  const dead = o ? verifiedDeath(o) : false;

  if (e.controllerLost || !o || (!refusal && (!ev || cause === null || !dead))) {
    // Row 3.
    outcome = 'unknown';
    if (o && cleanupFailed(o)) exclusions.add('environment_unverifiable');
  } else if (refusal) {
    // Row 8: refused before any spawn; the stamp already won, so never a zero.
    outcome = 'failed';
    exclusions.add('transport_refused');
  } else if (cause === 'cancel') {
    outcome = ev!.raw.complete ? 'cancelled' : 'unknown';
  } else if (cause === 'deadline') {
    outcome = 'timed_out';
  } else if (cause === 'overflow') {
    outcome = 'failed';
    exclusions.add('output_overflow');
  } else {
    // Rows 9-10: the CLI exited on its own.
    const ok = knownSuccess(o);
    outcome = ok ? 'succeeded' : 'failed';
    measuredAdmission = true;
    if (!ok && o.exitCode === 0) exclusions.add('environment_unverifiable');
    // Row 11: a later apply or verifier failure leaves outcome and usage as they are.
    if (e.postModelFailure === 'apply') exclusions.add('apply_failed');
    if (e.postModelFailure === 'verifier') exclusions.add('verifier_failed');
  }

  if (o && !refusal) for (const c of derivedExclusions(e, o)) exclusions.add(c);

  const measured = o
    ? measure(e, o, cause === 'exit' && !!ev?.raw.complete && dead && !refusal, exclusions)
    : { usage: null, cost: null, admission: null };
  const tokens = measuredAdmission ? (measured.admission?.tokens ?? null) : null;
  const usd = measuredAdmission ? (measured.admission?.usd ?? null) : null;
  const admissionUsage: Admission | undefined =
    tokens !== null || usd !== null ? { tokens, usd } : undefined;

  if (e.secretRefused || e.outputRefused) {
    // Row 7: keep the structural outcome, drop every measurement and artifact.
    if (e.secretRefused) exclusions.add('secret_refused');
    if (e.outputRefused) exclusions.add('output_overflow');
    return runResultSchema.parse({
      ...head,
      ...bare,
      outcome,
      exclusions: [...exclusions].sort(),
      startedAt: e.dispatchedAt,
      durationMs: e.durationMs,
      ...(e.secretRefused && e.secretRefusal ? { secretRefusal: e.secretRefusal } : {}),
    });
  }

  return runResultSchema.parse({
    ...head,
    outcome,
    exclusions: [...exclusions].sort(),
    startedAt: e.dispatchedAt,
    durationMs: e.durationMs,
    effortDecision: effortOf(e.effortDecision),
    servedModel: resolveServedModel(e.provider.name, o?.modelIdentity?.served),
    usage: measured.usage,
    cost: measured.cost,
    tools: o?.toolUsage ? json(o.toolUsage) : null,
    touchedTests: e.touchedTests,
    artifactRef: e.artifact.ref,
    preApplyHash: e.artifact.preApplyHash,
    postApplyHash: e.artifact.postApplyHash,
    ...(admissionUsage ? { admissionUsage } : {}),
  });
}

/** settle(), degrading to the structural secret-refused result when the data is refused. */
export function settleSafely(e: SettlementEvidence): RunResult {
  const result = settle(e);
  try {
    assertSafeData(result);
    return result;
  } catch (error) {
    const secretRefusal =
      e.secretRefusal ?? (error instanceof SecretRefusal ? error.secretRefusal : undefined);
    return settle({ ...e, secretRefused: true, secretRefusal });
  }
}
