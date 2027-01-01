import type { CliTokenUsage } from '@haive/shared';
import {
  record,
  tokenCount,
  unknownRequestUsage,
  type RequestUsageCapture,
} from './request-usage.js';

/** Pure token-usage extraction helpers shared by the cli-exec stream
 *  collectors (queues/cli-exec) and the sequential sub-agent runner. Token
 *  semantics are provider-native — see the CliTokenUsage doc in @haive/shared. */

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function sumTokenUsage(
  a: CliTokenUsage | null,
  b: CliTokenUsage | null,
): CliTokenUsage | null {
  if (!a) return b;
  if (!b) return a;
  const out: CliTokenUsage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens:
      a.outputTokens === null || b.outputTokens === null ? null : a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
  const cacheRead = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  if (cacheRead > 0) out.cacheReadTokens = cacheRead;
  const cacheCreation = (a.cacheCreationTokens ?? 0) + (b.cacheCreationTokens ?? 0);
  if (cacheCreation > 0) out.cacheCreationTokens = cacheCreation;
  const cost = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  if (cost > 0) out.costUsd = cost;
  const peak = Math.max(a.peakPromptTokens ?? 0, b.peakPromptTokens ?? 0);
  if (peak > 0) out.peakPromptTokens = peak;
  const windows = [a.contextWindow, b.contextWindow].filter((w): w is number => (w ?? 0) > 0);
  if (windows.length > 0) out.contextWindow = Math.min(...windows);
  const compactWindows = [a.autoCompactWindow, b.autoCompactWindow].filter(
    (w): w is number => (w ?? 0) > 0,
  );
  if (compactWindows.length > 0) out.autoCompactWindow = Math.min(...compactWindows);
  const compactPercents = [a.autoCompactPercent, b.autoCompactPercent].filter(
    (p): p is number => p !== undefined && Number.isInteger(p) && p >= 1 && p <= 100,
  );
  if (compactPercents.length > 0) out.autoCompactPercent = Math.min(...compactPercents);
  return out;
}

/** Anthropic-style usage object (claude-code / zai result + assistant events,
 *  amp assistant events): { input_tokens, output_tokens,
 *  cache_read_input_tokens?, cache_creation_input_tokens? }. inputTokens
 *  excludes the cache fields (raw API semantics); totalTokens adds all four. */
export function normalizeClaudeUsage(raw: unknown): CliTokenUsage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const u = raw as Record<string, unknown>;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === null && output === null) return null;
  const cacheRead = num(u.cache_read_input_tokens) ?? 0;
  const cacheCreation = num(u.cache_creation_input_tokens) ?? 0;
  const usage: CliTokenUsage = {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    totalTokens: (input ?? 0) + (output ?? 0) + cacheRead + cacheCreation,
  };
  if (cacheRead > 0) usage.cacheReadTokens = cacheRead;
  if (cacheCreation > 0) usage.cacheCreationTokens = cacheCreation;
  return usage;
}

/** Codex turn.completed usage: { input_tokens, cached_input_tokens?,
 *  output_tokens }. input_tokens INCLUDES cached (OpenAI semantics);
 *  cacheReadTokens mirrors cached_input_tokens for observability. */
export function tokenUsageFromCodexUsage(raw: unknown): CliTokenUsage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const u = raw as Record<string, unknown>;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === null && output === null) return null;
  const usage: CliTokenUsage = {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    totalTokens: (input ?? 0) + (output ?? 0),
  };
  const cached = num(u.cached_input_tokens) ?? 0;
  if (cached > 0) usage.cacheReadTokens = cached;
  return usage;
}

export interface ExtractedGeminiOutput {
  responseText: string;
  tokenUsage: CliTokenUsage | null;
  /** The `stats.models` keys, in document order. gemini names the models it used
   *  only as the keys of that map — there is no dedicated model field — so this is
   *  the sole identity channel for this CLI. Usually one entry; two when the run
   *  fell back (e.g. pro plus flash). Empty when stats are absent. */
  models: string[];
  /** Σ `stats.models.*.api.totalLatencyMs`: the summed duration of every API response (gemini-cli
   *  `uiTelemetry`), i.e. model time. Null when no model reported one. */
  apiDurationMs: number | null;
  requestUsage: RequestUsageCapture;
}

/** Parse `gemini --output-format json` stdout: one JSON document
 *  { response: string, stats?: { models: { <model>: { tokens: { prompt,
 *  candidates, total, cached, thoughts, tool } } } } }. Returns null when
 *  stdout is not that envelope so the caller can fall back to today's
 *  plain-text behavior (older binary, ignored flag, crash output).
 *  thoughts count toward outputTokens — they are billed model output, which
 *  keeps gemini comparable with claude (whose output includes thinking). */
export function extractGeminiJsonOutput(stdout: string): ExtractedGeminiOutput | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const doc = parsed as Record<string, unknown>;
  if (typeof doc.response !== 'string') return null;

  let tokenUsage: CliTokenUsage | null = null;
  let apiDurationMs: number | null = null;
  const modelNames: string[] = [];
  let requestCount: number | null = 0;
  let aggregateComplete = true;
  const stats = doc.stats as Record<string, unknown> | undefined;
  const models =
    stats && typeof stats === 'object' ? (stats.models as Record<string, unknown>) : undefined;
  if (models && typeof models === 'object') {
    for (const name of Object.keys(models)) {
      if (name.trim()) modelNames.push(name.trim());
    }
    if (Array.isArray(models) || modelNames.length !== Object.keys(models).length)
      aggregateComplete = false;
    for (const entry of Object.values(models)) {
      const api = (entry as Record<string, unknown> | null)?.api as
        Record<string, unknown> | undefined;
      const latency = num(api?.totalLatencyMs);
      const count = tokenCount(record(api)?.totalRequests);
      requestCount =
        requestCount !== null && count !== null && Number.isSafeInteger(requestCount + count)
          ? requestCount + count
          : null;
      if (latency !== null) apiDurationMs = (apiDurationMs ?? 0) + latency;
      const tokens = (entry as Record<string, unknown> | null)?.tokens as
        Record<string, unknown> | undefined;
      if (!tokens || typeof tokens !== 'object') {
        aggregateComplete = false;
        continue;
      }
      const strictPrompt = tokenCount(tokens.prompt);
      const strictCandidates = tokenCount(tokens.candidates);
      const strictThoughts = tokenCount(tokens.thoughts === undefined ? 0 : tokens.thoughts);
      const strictCached = tokenCount(tokens.cached === undefined ? 0 : tokens.cached);
      if (
        strictPrompt === null ||
        strictCandidates === null ||
        strictThoughts === null ||
        strictCached === null ||
        strictCached > strictPrompt ||
        (tokens.total !== undefined &&
          tokenCount(tokens.total) !== strictPrompt + strictCandidates + strictThoughts)
      )
        aggregateComplete = false;
      const prompt = num(tokens.prompt) ?? 0;
      const candidates = num(tokens.candidates) ?? 0;
      const thoughts = num(tokens.thoughts) ?? 0;
      const cached = num(tokens.cached) ?? 0;
      const total = num(tokens.total) ?? prompt + candidates + thoughts;
      const modelUsage: CliTokenUsage = {
        inputTokens: prompt,
        outputTokens: candidates + thoughts,
        totalTokens: total,
      };
      if (cached > 0) modelUsage.cacheReadTokens = cached;
      tokenUsage = sumTokenUsage(tokenUsage, modelUsage);
    }
  }
  aggregateComplete =
    aggregateComplete &&
    tokenUsage !== null &&
    modelNames.length === 1 &&
    requestCount !== null &&
    requestCount > 0;
  return {
    responseText: doc.response,
    tokenUsage,
    models: modelNames,
    apiDurationMs,
    requestUsage: {
      ...unknownRequestUsage('aggregate-only'),
      ...(aggregateComplete
        ? {
            coverage: 'complete' as const,
            reasons: [],
            aggregateModel: modelNames[0]!,
            wholeRun: {
              requestCount,
              usage: {
                model: modelNames[0]!,
                inputTokens: tokenUsage!.inputTokens,
                outputTokens: tokenUsage!.outputTokens,
                cacheReadTokens: tokenUsage!.cacheReadTokens ?? 0,
                cacheCreationTokens: 0,
                cacheCreation5mTokens: 0,
                cacheCreation1hTokens: 0,
              },
            },
          }
        : {}),
      inputConvention: 'inclusive',
      requestCount: modelNames.length > 0 ? requestCount : null,
      modelCoverage:
        modelNames.length > 1 ? 'mixed' : modelNames.length === 1 ? 'single' : 'unknown',
    },
  };
}

export interface MuseCodeModelUsage {
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  calls: number | null;
}

/** MEASURED on echo: models is a run snapshot, not per-request evidence. Neither cache
 * inclusion nor reasoning inclusion can be inferred from its zero counters. */
export function museCodeUsageModels(raw: unknown): MuseCodeModelUsage[] | null {
  const models = record(raw)?.models;
  if (!Array.isArray(models) || !models.length) return null;
  return models.map((value) => {
    const m = record(value);
    return {
      model: typeof m?.model === 'string' ? m.model : null,
      inputTokens: tokenCount(m?.input_tokens),
      outputTokens: tokenCount(m?.output_tokens),
      cachedTokens: tokenCount(m?.cached_tokens),
      reasoningTokens: tokenCount(m?.reasoning_tokens),
      calls: tokenCount(m?.calls),
    };
  });
}

export function museCodeTokenUsage(models: MuseCodeModelUsage[] | null): CliTokenUsage | null {
  // The legacy total has no unknown representation. With nonzero or absent cache/reasoning
  // we cannot derive it without inventing their inclusion convention. Preserve native fields.
  if (
    !models?.length ||
    models.some(
      (m) =>
        m.inputTokens === null ||
        m.outputTokens === null ||
        m.cachedTokens !== 0 ||
        m.reasoningTokens !== 0,
    )
  )
    return null;
  const inputTokens = models.reduce((sum, m) => sum + m.inputTokens!, 0);
  const outputTokens = models.reduce((sum, m) => sum + m.outputTokens!, 0);
  if (!Number.isSafeInteger(inputTokens + outputTokens)) return null;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cacheReadTokens: 0 };
}
