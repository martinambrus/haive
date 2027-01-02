import type {
  ExecutionSupervision,
  MonotonicDeadline,
  OwnedCleanupEvidence,
} from '../../cli-executor/execution-control.js';
import type { InvocationEvidence, ObservedModel } from './invocation-evidence.js';
import type {
  CleanTranscript,
  CliTokenUsage,
  InvocationCompaction,
  InvocationToolUsage,
  ModelIdentity,
} from '@haive/shared';
import type { RequestUsageCapture } from '../../cli-executor/request-usage.js';
import type { CliSpawner, SpawnOptions, CliExecutionResult } from '../../cli-executor/runner.js';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import type {
  CodexAppServerFailure,
  CodexAppServerSession,
} from '../../cli-executor/codex-app-server.js';
import type { ProviderFatalClass } from './failure-class.js';
import type {
  PolicyCapability,
  TransportPolicyRecord,
  TransportPolicyRefusalCode,
} from '../../cli-adapters/transport-policy.js';
import type { CleanTranscriptBuffer } from './clean-transcript-buffer.js';
import type { StreamLogBuffer } from './stream-log-buffer.js';
import type { SteerForwarder } from './steer-forwarder.js';
import type { StreamRetryInfo } from './stream.js';

export interface CliExecDeps {
  spawner: CliSpawner;
}

export interface ExecutionOutcome {
  /** Opt-in, complete bounded supervisor evidence; never a persisted display transcript. */
  evidence?: InvocationEvidence;
  exitCode: number | null;
  rawOutput: string | null;
  parsedOutput: unknown;
  errorMessage: string | null;
  /** Token usage extracted from the CLI's structured output (see
   *  CliTokenUsage in @haive/shared). Undefined/null when the CLI reported
   *  nothing (plain-text output, legacy payloads, antigravity). */
  tokenUsage?: CliTokenUsage | null;
  /** In-memory evidence only; never persisted in token_usage or used for pricing in PR 2. */
  requestUsage?: RequestUsageCapture;
  /** Which model actually answered, parsed from the same output as tokenUsage.
   *  Persisted to cli_invocations.model_identity. Null when this execution path
   *  captures no stream, and for CLIs that name no model at all (codex, amp). */
  modelIdentity?: ModelIdentity | null;
  /** What the CLI's own context compaction did to this run, parsed from the same
   *  stream as tokenUsage. Persisted to cli_invocations.compaction. Null when this
   *  execution path captures no stream-json, and for every CLI that emits no
   *  compact_boundary event — which is all of them except the claude family. */
  compaction?: InvocationCompaction | null;
  /** Model time the CLI reported, parsed from the same stream as tokenUsage. Persisted to
   *  cli_invocations.api_duration_ms; null for every CLI that reports none. */
  apiDurationMs?: number | null;
  /** What the run USED — tool, MCP and sub-agent calls, the skill and agent files it opened —
   *  tallied from the same stream as tokenUsage. Persisted to cli_invocations.tool_usage.
   *  Undefined/null means "not examined" and leaves the column NULL; a path that captures no
   *  tool events writes a `coverage: 'none'` record instead, so the backfill can tell the two
   *  apart. */
  toolUsage?: InvocationToolUsage | null;
  /** Full live-stream transcript (header + every stdout/stderr chunk) the
   *  same bytes published to the cli-stream Redis channel. Persisted to
   *  cli_invocations.stream_log for historical replay. Null when the
   *  execution path doesn't capture a stream (e.g. agent-mining trace
   *  serialized post-hoc). */
  streamLog?: string | null;
  /** The Clean tab's ordered transcript — the model's prose turns with each mid-run steer at
   *  the position it was injected. Persisted to cli_invocations.clean_transcript.
   *
   *  Null when this execution path captures no stream, AND whenever the run produced no model
   *  prose: a transcript is the only thing the viewer renders once present, so one holding
   *  user turns alone would hide an answer that only rawOutput carries. */
  cleanTranscript?: CleanTranscript | null;
  /** CLI failure text+stderr tail (NO header/prompt) used ONLY to classify
   *  provider-fatal failures (rate-limit/auth/5xx). rawOutput is sanitized for
   *  the Clean tab and may be prose or empty, so it can no longer carry the API
   *  error the classifier needs; this carries it. Excludes the header/prompt
   *  (which streamLog includes) so a task spec mentioning "rate limit"/"401"
   *  cannot false-positive. Stream-json uses only the latest top-level reply and its result
   *  reason, excluding raw protocol, tool payloads and earlier replies. */
  providerErrorScan?: string;
  /** Exact top-level assistant error code, used for account-action guidance. */
  streamErrorCode?: string;
  /** The fatal class the CLI's own stream error code names; read before any text rule. */
  streamFailureClass?: ProviderFatalClass;
  /** antigravity only: the tail of agy's own `--log-file`, captured out of the
   *  sandbox. agy writes provider-fatal errors (quota/auth/5xx) ONLY here and exits
   *  0 with empty stdout, so this is the sole signal interpretCliFailure can classify
   *  (via classifyAntigravityDiagnostic). Kept SEPARATE from providerErrorScan so the
   *  model's answer text never enters the fatal scan. */
  providerDiagnosticLog?: string;
  /** codex app-server only: what this run learned about the transport. A `failure` means the
   *  app-server misbehaved in a way that is not the model's doing, and cli-exec records the task's
   *  verdict for this provider as `unsupported`, so no later dispatch builds app-server again.
   *  Null when it behaved, and when Haive stopped the run itself (timeout, cancel, preemption).
   *  `binaryVersion` is the codex version the app-server reported, null when it never said. */
  codexAppServer?: { failure: CodexAppServerFailure | null; binaryVersion: string | null };
  /** Present only for a spec built under a transport policy: what the final delivery was verified to
   *  carry (the spawner's record where it ran, else the kernel's). Never set otherwise. */
  transportPolicy?: TransportPolicyRecord;
  /** Set only when a transport policy refused the invocation before any spawn; callers key on it,
   *  never on `errorMessage`. */
  transportPolicyRefusal?: {
    code: TransportPolicyRefusalCode;
    capability: PolicyCapability | null;
  };
}

/** Execution-only contracts: importing these never constructs a queue or opens a store. */
export interface PreparedInvocationRuntime {
  image: string | null;
  workdir: string;
  mountRoot: string;
  secrets: Record<string, string>;
  mcpExtraArgs: string[];
  /** Final policy/toolchain audit before the app-server can read its prompt. */
  validate(
    spec: CliCommandSpec,
    image: string | null,
    secrets: Record<string, string>,
  ): Promise<{ spec: CliCommandSpec; image: string | null }>;
  /** Repository environment materialization; mounts/masks/MCP belong to the supplied spawner. */
  materializeEnvironment(): Promise<Record<string, string>>;
  /** Lazy snapshot read preserves the production read order and failure semantics. */
  config: { promptCaching1h(): Promise<boolean> };
  /** Owns the final spawn policy, image, mount/mask/MCP materialization and ownership fence. */
  spawner: PreparedInvocationSpawner;
  /** Input lifecycle works without any external steering subscriber. */
  input: {
    onWritable?(writable: NodeJS.WritableStream): void;
    onResult?(): void;
    stop?(): void;
    teardown?(signal?: AbortSignal): void | Promise<void>;
    /** B1 compatibility only. New callers use the separate steering seam. */
    open?: InvocationSteering['open'];
    scheduleSoftTimeout?: InvocationSteering['scheduleSoftTimeout'];
  };
  steering?: InvocationSteering;
  /** Awaited after input teardown; errors become cleanup evidence, never model errors. */
  cleanup?(signal?: AbortSignal): Promise<OwnedCleanupEvidence>;
}

export interface InvocationSteering {
  open(options: {
    spec: CliCommandSpec;
    /** Supervised callers must stop acquisition when this signal aborts. */
    signal?: AbortSignal;
    appServer: CodexAppServerSession | null;
    clean: CleanTranscriptBuffer;
    raw: StreamLogBuffer;
  }): Promise<{ steer: SteerForwarder | null; onSteerBoundary?: () => void }>;
  scheduleSoftTimeout(
    invocationId: string,
    timeoutMs: number | undefined,
  ): Promise<ReturnType<typeof setTimeout> | null>;
}

export interface PreparedInvocationSpawner {
  (
    spec: CliCommandSpec,
    options: SpawnOptions,
    context: {
      image: string | null;
      onPreparedSpec(spec: CliCommandSpec): Promise<void>;
      /** An independent input owner (`runtime.input.onWritable`) needs stdin even when the spec is not steerable. */
      interactiveInput?: boolean;
    },
  ): Promise<CliExecutionResult>;
  /** A sandbox spawner declares its publisher so the kernel can refuse two raw sinks. */
  readonly publishesRawOutput?: boolean;
  /** Required for complete evidence: decoded strings cannot reconstruct original bytes. */
  readonly capturesRawBytes?: boolean;
}

export type PromptEvidence = 'turn-accepted' | 'stdin-written' | 'provider-response' | 'completed';
export interface PromptDeliveryHooks {
  beforePromptStart?(): Promise<void>;
  promptHandoff?(evidence: PromptEvidence): void;
  promptNotSent?(): void;
}

export interface InvocationSinks {
  /** Header and parsed prose, in the same order as the live stream. */
  chunk(stream: 'stdout' | 'text', data: string): Promise<void>;
  /** Raw stdout/stderr after collector delivery, matching wrapStreamCallback. */
  raw?(stream: 'stdout' | 'stderr', data: string): void;
  status?(message: string): void;
  usage?(usage: CliTokenUsage | null): void;
  retry?(info: StreamRetryInfo): void;
  retryResolved?(): void;
  steerConsumed?(steerId: string): void;
  steerable?(value: boolean): Promise<void>;
  steeringUnavailable?(): Promise<void>;
  /** Structured identity channel, supplied only by the evidence supervisor. */
  model?(model: ObservedModel): void;
  turnSent?(): void;
  turnAccepted?(): void;
  /** Null when the CLI reported MCP trouble without naming a server. */
  mcpStartFailed?(server: string | null): void;
  /** A kernel-owned phase deadline, distinct from an external cancellation. */
  phaseDeadline?(): void;
}

export interface PreparedInvocation extends PromptDeliveryHooks {
  spec: CliCommandSpec;
  runtime: PreparedInvocationRuntime;
  limits: {
    timeoutMs?: number;
    softTimeout?: boolean;
    deadline?: MonotonicDeadline;
    streamLog?: { headChars?: number; tailChars?: number };
  };
  supervision?: ExecutionSupervision;
  invocationId?: string | null;
  signal?: AbortSignal;
  sinks: InvocationSinks;
  fallbackPolicy?: 'allow' | 'forbid';
}
