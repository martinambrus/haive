import {
  CLI_PROVIDER_CATALOG,
  canonicalModelKey,
  resolveServedModel,
  computeInvocationCost,
  inputIncludesCache,
  resolveCostDecision,
  type AuthMode,
  type CacheTtl,
  type CliProviderName,
  type CliTokenUsage,
  type InvocationCost,
  type LivePriceRow,
  type RequestUsageCapture,
} from '@haive/shared';
import type { ExecutionOutcome } from './invocation-contracts.js';
import {
  applyProviderObservability,
  unobservedToolUsage,
  withAssignedAgents,
} from '../../cli-executor/tool-usage.js';
import { fatalClassFromMessage } from './failure-class.js';

/** Price one completion from supplied billing inputs, never a live store or feed. */
export function calculateInvocationCost(input: {
  providerName: string | null;
  authMode: AuthMode;
  modelKey: string | null;
  tokenUsage: CliTokenUsage | null;
  requestUsage?: RequestUsageCapture;
  cacheTtl: CacheTtl;
  chosen: LivePriceRow | null;
}): InvocationCost | null {
  const { tokenUsage, authMode, cacheTtl } = input;
  const providerName =
    input.providerName && input.providerName in CLI_PROVIDER_CATALOG
      ? (input.providerName as CliProviderName)
      : null;
  if (!tokenUsage || !providerName) return null;
  const modelKey = canonicalModelKey(resolveServedModel(providerName, input.modelKey));
  // Benchmark approvals may name the requested model; they cannot price a different served model.
  const chosen =
    providerName === 'antigravity' &&
    input.chosen &&
    (canonicalModelKey(input.chosen.modelKey) !== modelKey ||
      (input.chosen.provider !== null && input.chosen.provider !== providerName))
      ? null
      : input.chosen;
  const reportedCostUsd =
    typeof tokenUsage.costUsd === 'number' && Number.isFinite(tokenUsage.costUsd)
      ? tokenUsage.costUsd
      : null;

  const decision = resolveCostDecision({
    provider: providerName,
    authMode,
    // Ollama's basis is per-MODEL, not per-CLI: one catalog entry covers the local
    // daemon and Ollama Cloud, and only the model id says which ran.
    modelKey,
    hasManualRate: chosen?.source === 'manual',
    hasFeedRate: chosen !== null && chosen.source !== 'manual',
    hasReportedCost: reportedCostUsd !== null,
  });

  if (decision.source === 'reported' && reportedCostUsd !== null) {
    return {
      costUsd: reportedCostUsd,
      currency: 'USD',
      source: 'reported',
      billable: decision.billable,
      modelKey,
      priceRowId: null,
      rates: null,
      cacheTtl,
      unpricedBuckets: [],
    };
  }

  if ((decision.source === 'computed' || decision.source === 'manual') && chosen) {
    const computed = computeInvocationCost(tokenUsage, chosen.rates, {
      cacheTtl,
      inputIncludesCache: inputIncludesCache(providerName),
      requestUsage: input.requestUsage,
      modelKey,
    });
    // A partial total is worse than no total: it looks like a cost and is not one. Such
    // a row is recorded unpriced, keeping the rates and the offending buckets so the
    // admin page can say WHICH rate is missing rather than just "unknown".
    if (computed.unpricedBuckets.length > 0 || computed.tier?.state === 'unknown') {
      return {
        costUsd: 0,
        currency: 'USD',
        source: 'none',
        billable: false,
        modelKey,
        priceRowId: chosen.id,
        rates: structuredClone(chosen.rates),
        cacheTtl,
        unpricedBuckets: computed.unpricedBuckets,
        ...(computed.tier ? { tier: computed.tier } : {}),
      };
    }
    return {
      ...(computed.tier ? { tier: computed.tier } : {}),
      costUsd: computed.costUsd,
      currency: 'USD',
      source: decision.source,
      billable: decision.billable,
      modelKey,
      priceRowId: chosen.id,
      rates: structuredClone(chosen.rates),
      cacheTtl,
      unpricedBuckets: [],
    };
  }

  return {
    costUsd: 0,
    currency: 'USD',
    source: 'none',
    billable: false,
    modelKey,
    priceRowId: null,
    rates: null,
    cacheTtl,
    unpricedBuckets: [],
  };
}

/** The deterministic completion write, with timestamps and persistence owned by the caller. */
export function calculateInvocationCompletion(input: {
  result: ExecutionOutcome;
  providerName: string | null;
  assignedAgentIds: string[];
  cost: InvocationCost | null;
  durationMs: number;
  finalErrorMessage: string | null;
}) {
  const { result, providerName, assignedAgentIds, cost, durationMs, finalErrorMessage } = input;
  return {
    exitCode: result.exitCode,
    rawOutput: result.rawOutput,
    streamLog: result.streamLog ?? null,
    cleanTranscript: result.cleanTranscript ?? null,
    parsedOutput: result.parsedOutput as unknown,
    tokenUsage: result.tokenUsage ?? null,
    modelIdentity: result.modelIdentity ?? null,
    compaction: result.compaction ?? null,
    apiDurationMs: result.apiDurationMs ?? null,
    toolUsage: applyProviderObservability(
      withAssignedAgents(result.toolUsage ?? unobservedToolUsage('stream'), assignedAgentIds),
      providerName,
    ),
    cost,
    durationMs,
    errorMessage: finalErrorMessage,
    providerFatalClass: fatalClassFromMessage(finalErrorMessage),
  };
}
