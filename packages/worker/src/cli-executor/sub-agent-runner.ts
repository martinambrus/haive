import { formatCliErrorMessage } from '../queues/cli-exec/invocation-format.js';
import { withAutoCompactWindow } from '../cli-adapters/auto-compact-usage.js';
import { requestedFromSpec } from '../queues/cli-exec/model-identity.js';
import type { CliTokenUsage } from '@haive/shared';
import type {
  CliCommandSpec,
  SubAgentInvocation,
  SubAgentInvocationStep,
} from '../cli-adapters/types.js';
import type { CliExecutionResult, CliSpawner, SpawnOptions } from './runner.js';
import { extractCodexJsonlOutput, isCodexOutputLimitMessage } from './codex-jsonl.js';
import { extractMuseCodeOutput } from './muse-code-stream.js';
import { extractAntigravityStreamOutput } from './antigravity-stream.js';
import { extractGeminiJsonOutput, sumTokenUsage } from './usage-extract.js';
import {
  aggregateRequestUsage,
  unknownRequestUsage,
  type RequestUsageCapture,
} from './request-usage.js';

export interface SubAgentStepTrace {
  id: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  parsed: unknown;
  error?: string;
  tokenUsage?: CliTokenUsage | null;
  apiDurationMs?: number | null;
  /** The codex turn failure that cut this sub-step at the output limit. */
  outputLimit?: string;
}

export interface SubAgentRunResult {
  collected: Record<string, unknown>;
  synthesis: unknown;
  trace: SubAgentStepTrace[];
  exitCode: number;
  /** Whole-invocation usage: sum of every sub-step (incl. synthesis). */
  tokenUsage: CliTokenUsage | null;
  requestUsage: RequestUsageCapture;
  /** Σ sub-step model time; null when a sub-step with usage reported none, so the tokens it
   *  divides always cover the same sub-steps. */
  apiDurationMs: number | null;
}

function totalApiDurationMs(trace: SubAgentStepTrace[]): number | null {
  let total: number | null = null;
  for (const step of trace) {
    if (!step.tokenUsage) continue;
    if (step.apiDurationMs == null) return null;
    total = (total ?? 0) + step.apiDurationMs;
  }
  return total;
}

export type PromptToCliSpec = (prompt: string) => CliCommandSpec;

/** Unwraps a claude-stream-json sub-step (amp). Injected by the caller because that parser lives
 *  in queues/cli-exec; dependency injection avoids a runtime import of that parser. Null when stdout is not such a stream. */
export type ClaudeStreamExtractor = (stdout: string) => {
  text: string | null;
  tokenUsage: CliTokenUsage | null;
  apiDurationMs: number | null;
  requestUsage?: RequestUsageCapture;
} | null;

export async function runSequentialSubAgent(
  invocation: SubAgentInvocation,
  buildCli: PromptToCliSpec,
  spawner: CliSpawner,
  opts: SpawnOptions = {},
  extractClaudeStream?: ClaudeStreamExtractor,
): Promise<SubAgentRunResult> {
  if (invocation.mode !== 'sequential') {
    throw new Error('runSequentialSubAgent called with non-sequential invocation');
  }

  const collected: Record<string, unknown> = {};
  const trace: SubAgentStepTrace[] = [];
  // Separate from trace: trace is serialized into raw_output, request evidence is not.
  const requestParts: {
    id: string;
    usage: RequestUsageCapture;
    tokenUsage: CliTokenUsage | null;
  }[] = [];
  let tokenUsage: CliTokenUsage | null = null;

  for (const step of invocation.steps) {
    const { requestUsage, ...traceEntry } = await runOneStep(
      step,
      buildCli,
      spawner,
      opts,
      extractClaudeStream,
    );
    requestParts.push({
      id: step.id,
      usage: requestUsage,
      tokenUsage: traceEntry.tokenUsage ?? null,
    });
    trace.push(traceEntry);
    tokenUsage = sumTokenUsage(tokenUsage, traceEntry.tokenUsage ?? null);
    if (traceEntry.exitCode !== 0 || traceEntry.error) {
      return {
        collected,
        synthesis: null,
        trace,
        exitCode: traceEntry.exitCode ?? 1,
        tokenUsage,
        requestUsage: aggregateRequestUsage(requestParts),
        apiDurationMs: totalApiDurationMs(trace),
      };
    }
    if (step.collectInto) {
      collected[step.collectInto] = traceEntry.parsed;
    }
  }

  const synthesisPrompt = appendCollectedContext(invocation.synthesis.prompt, collected);
  const { requestUsage, ...synthesisTrace } = await runOneStep(
    { ...invocation.synthesis, prompt: synthesisPrompt },
    buildCli,
    spawner,
    opts,
    extractClaudeStream,
  );
  requestParts.push({
    id: invocation.synthesis.id,
    usage: requestUsage,
    tokenUsage: synthesisTrace.tokenUsage ?? null,
  });
  trace.push(synthesisTrace);
  tokenUsage = sumTokenUsage(tokenUsage, synthesisTrace.tokenUsage ?? null);

  return {
    collected,
    synthesis: synthesisTrace.parsed,
    trace,
    exitCode: synthesisTrace.exitCode ?? 1,
    tokenUsage,
    requestUsage: aggregateRequestUsage(requestParts),
    apiDurationMs: totalApiDurationMs(trace),
  };
}

async function runOneStep(
  step: SubAgentInvocationStep,
  buildCli: PromptToCliSpec,
  spawner: CliSpawner,
  opts: SpawnOptions,
  extractClaudeStream: ClaudeStreamExtractor | undefined,
): Promise<SubAgentStepTrace & { requestUsage: RequestUsageCapture }> {
  const spec = buildCli(step.prompt);
  const result: CliExecutionResult = await spawner(spec, opts);
  // Structured-output CLIs wrap the answer (codex: JSONL events; gemini: a
  // {response, stats} doc). Unwrap to the model's text BEFORE fence parsing
  // and capture token usage. Zero events / non-envelope output falls back to
  // raw stdout — exactly the legacy behavior for older binaries.
  let text = result.stdout;
  let tokenUsage: CliTokenUsage | null = null;
  let requestUsage = unknownRequestUsage();
  let apiDurationMs: number | null = null;
  let outputLimit: string | undefined;
  let structuredError: string | null = null;
  if (spec.outputFormat === 'muse-code-jsonl') {
    const extracted = extractMuseCodeOutput(result.stdout);
    text = extracted.text ?? '';
    tokenUsage = extracted.tokenUsage;
    requestUsage = extracted.requestUsage;
    structuredError =
      result.error ??
      extracted.terminalFailure ??
      (result.exitCode !== 0
        ? formatCliErrorMessage(result.exitCode, result.stderr, '', undefined)
        : null) ??
      extracted.incompleteReason;
  } else if (spec.outputFormat === 'codex-jsonl') {
    const extracted = extractCodexJsonlOutput(result.stdout, requestedFromSpec(spec));
    requestUsage = extracted.requestUsage;
    if (extracted.eventCount > 0 && extracted.text !== null) text = extracted.text;
    tokenUsage = extracted.tokenUsage;
    if (
      result.exitCode !== 0 &&
      extracted.turnFailure !== null &&
      isCodexOutputLimitMessage(extracted.turnFailure)
    ) {
      outputLimit = extracted.turnFailure;
    }
  } else if (spec.outputFormat === 'antigravity-stream-json') {
    const extracted = extractAntigravityStreamOutput(result.stdout);
    if (extracted.eventCount > 0 && extracted.text !== null) text = extracted.text;
    tokenUsage = extracted.tokenUsage;
  } else if (spec.outputFormat === 'claude-stream-json' && extractClaudeStream) {
    const extracted = extractClaudeStream(result.stdout);
    if (extracted) {
      if (extracted.text !== null) text = extracted.text;
      tokenUsage = extracted.tokenUsage;
      apiDurationMs = extracted.apiDurationMs;
      requestUsage = extracted.requestUsage ?? unknownRequestUsage();
    }
  } else if (spec.outputFormat === 'gemini-json') {
    const extracted = extractGeminiJsonOutput(result.stdout);
    if (extracted) {
      text = extracted.responseText;
      tokenUsage = extracted.tokenUsage;
      apiDurationMs = extracted.apiDurationMs;
      requestUsage = extracted.requestUsage;
    }
  }
  tokenUsage = withAutoCompactWindow(tokenUsage, spec);
  const parsed =
    outputLimit === undefined && structuredError === null
      ? safeParse(step.expectJsonOutput, text)
      : null;
  return {
    id: step.id,
    exitCode: structuredError && result.exitCode === 0 ? 1 : result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: result.durationMs,
    parsed,
    tokenUsage,
    requestUsage,
    apiDurationMs,
    ...(structuredError || result.error ? { error: structuredError ?? result.error } : {}),
    ...(outputLimit === undefined ? {} : { outputLimit }),
  };
}

function safeParse(expectJson: boolean, raw: string): unknown {
  if (!expectJson) return raw;
  const fenced = extractFromJsonFence(raw);
  if (fenced !== null) return fenced;
  try {
    return JSON.parse(raw.trim());
  } catch {
    return { __rawOutput: raw };
  }
}

function extractFromJsonFence(raw: string): unknown | null {
  const customFenceMatch = raw.match(/<<<JSON>>>([\s\S]*?)<<<ENDJSON>>>/);
  if (customFenceMatch) {
    try {
      return JSON.parse(customFenceMatch[1]!.trim());
    } catch {
      return { __rawFence: customFenceMatch[1] };
    }
  }
  const codeFenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (codeFenceMatch) {
    try {
      return JSON.parse(codeFenceMatch[1]!.trim());
    } catch {
      return { __rawFence: codeFenceMatch[1] };
    }
  }
  return null;
}

function appendCollectedContext(basePrompt: string, collected: Record<string, unknown>): string {
  const serialized = Object.entries(collected)
    .map(([key, value]) => `- ${key}: ${JSON.stringify(value)}`)
    .join('\n');
  if (!serialized) return basePrompt;
  return [basePrompt, '', 'Collected sub-agent outputs:', serialized].join('\n');
}
