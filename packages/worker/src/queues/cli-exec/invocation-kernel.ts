import { providerPrivateEnvNames } from '../../cli-adapters/private-env.js';
import { CODEX_MCP_PRELUDE_FAILED } from '../../sandbox/codex-mcp.js';
import { superviseInvocation } from './invocation-evidence.js';
import { logger } from '@haive/shared/logger';
import type {
  CleanTranscript,
  CompactionEvent,
  InvocationCompaction,
  ModelIdentity,
} from '@haive/shared';
import { withAutoCompactWindow } from '../../cli-adapters/auto-compact-usage.js';
import { codexExecFallbackSpec } from '../../cli-adapters/codex.js';
import {
  createCodexJsonlCollector,
  isCodexOutputLimitMessage,
} from '../../cli-executor/codex-jsonl.js';
import { createMuseCodeCollector } from '../../cli-executor/muse-code-stream.js';
import { createAntigravityStreamCollector } from '../../cli-executor/antigravity-stream.js';
import { extractGeminiJsonOutput } from '../../cli-executor/usage-extract.js';
import type { CliExecutionResult } from '../../cli-executor/runner.js';
import {
  createCodexAppServerSession,
  DOCKER_RUN_FAILED_EXIT,
  isPreTurnFailure,
  spawnFailureDetail,
  type CodexAppServerSession,
} from '../../cli-executor/codex-app-server.js';
import { createToolUsageTally, unobservedToolUsage } from '../../cli-executor/tool-usage.js';
import { unknownRequestUsage } from '../../cli-executor/request-usage.js';
import {
  buildModelIdentity,
  requestedFromSpec,
  parseAntigravityModelLabels,
  type ModelIdentityInput,
} from './model-identity.js';
import { looksLikeJson, proseForClean } from './clean-output.js';
import { createStreamLogBuffer } from './stream-log-buffer.js';
import { createCleanTranscriptBuffer } from './clean-transcript-buffer.js';
import { createStreamJsonCollector } from './stream.js';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import type { ExecutionOutcome, PreparedInvocation } from './invocation-contracts.js';
import type { TransportPolicyRecord } from '../../cli-adapters/transport-policy.js';
import type { SteerForwarder } from './steer-forwarder.js';
import {
  aliasSecretTokens,
  formatCliHeader,
  formatCliErrorMessage,
  tryJsonParse,
} from './invocation-format.js';
import {
  buildOutputTruncationMessage,
  MCP_SERVER_FAILED_HEADLINE,
  CODEX_APP_SERVER_FAILED_HEADLINE,
  isCliPreemptionFailure,
  fatalClassFromStreamErrorCode,
  CLI_TERMINATION_EXIT_CODES,
} from './failure-class.js';

/** Gemini prints this once per process for any MCP error or warning, without naming the server. */
const GEMINI_MCP_ISSUES_HINT = 'MCP issues detected. Run /mcp list for status.';

const log = logger.child({ module: 'cli-exec-queue' });
const streamPublisherLog = logger.child({ module: 'cli-stream-publisher' });
/** Throttle for persisting running token-usage snapshots during a CLI stream.
 *  ~40 writes/min/invocation at most — cheap, safe under the 7-task cap. */
const RUNNING_USAGE_INTERVAL_MS = 1500;

/** How long a codex app-server gets from spawn to an accepted turn before the run gives up on it
 *  and re-runs on `codex exec`. A guard against a binary that starts and never answers, not a
 *  tuning knob: MEASURED on 0.154.0 the zero-token probe reached an accepted turn in ~0.5 s, and a
 *  real run's handshake also boots the task's MCP servers, hence the generous margin. */
const CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS = 5 * 60 * 1000;

/** What the CLI's own stream says about the failure, from its error code or a refusal's
 *  stop_reason; no key when it says nothing. */
function streamFailureFlags(
  collector: ReturnType<typeof createStreamJsonCollector>,
): Pick<ExecutionOutcome, 'streamErrorCode' | 'streamFailureClass'> {
  const streamErrorCode = collector.getAssistantErrorCode();
  const streamFailureClass =
    fatalClassFromStreamErrorCode(streamErrorCode) ??
    (collector.hadRefusal() ? 'content_filter' : null);
  return {
    ...(streamErrorCode !== null ? { streamErrorCode } : {}),
    ...(streamFailureClass ? { streamFailureClass } : {}),
  };
}

/** Shared collector/spawn/outcome path. Every external effect is supplied by the caller. */
export async function executePreparedInvocation(
  input: PreparedInvocation,
): Promise<ExecutionOutcome> {
  if (input.supervision || input.limits.deadline) return superviseInvocation(input, executeKernel);
  return executeKernel(input);
}

interface KernelObservations {
  record?: TransportPolicyRecord;
  resultError?: boolean;
  stdinWritten?: boolean;
}

/** Attaches the verified transport policy record, when the invocation had one, to whichever outcome
 *  the body returns. An unstamped invocation's outcome object is untouched. */
async function executeKernel(input: PreparedInvocation): Promise<ExecutionOutcome> {
  const holder: KernelObservations = {};
  // The token prelude can write stdin even for argv delivery. Classify by the actual
  // prompt transport, including the recursive Codex exec fallback.
  const argv =
    !input.spec.codexAppServer && !input.spec.stdinInitial && input.spec.stdinPrompt === undefined;
  let observed = false;
  const handoff = input.promptHandoff;
  if (handoff)
    input = {
      ...input,
      promptHandoff: (kind) => {
        if (observed) return;
        observed = true;
        handoff(kind);
      },
    };
  const outcome = await executeKernelBody(input, holder);
  // Gemini reports its response only during final parsing. Wait for that before
  // returning a failed run's reservation or falling back to local delivery evidence.
  if (!input.spec.codexAppServer && !observed && outcome.exitCode !== null) {
    // Local evidence counts only for a run that answered. Antigravity reports provider
    // failures with exit 0 and no answer, Claude can exit 0 with is_error, and a superseded
    // attach exits 0 too: each returns the reservation, since a bounded replay is better
    // than a notice lost on a run that never answered.
    const answered =
      outcome.exitCode === 0 &&
      !outcome.errorMessage &&
      !holder.resultError &&
      !!outcome.rawOutput?.trim();
    if (!answered) input.promptNotSent?.();
    else if (holder.stdinWritten) input.promptHandoff?.('stdin-written');
    else if (argv) input.promptHandoff?.('completed');
  }
  return holder.record ? { ...outcome, transportPolicy: holder.record } : outcome;
}

async function executeKernelBody(
  input: PreparedInvocation,
  holder: KernelObservations,
): Promise<ExecutionOutcome> {
  const { runtime, sinks, signal } = input;
  if (sinks.raw && runtime.spawner.publishesRawOutput) {
    throw new Error('Raw output publication has two owners: the kernel sink and the spawner.');
  }
  let { spec } = input;
  let sandboxImage = runtime.image;
  const sandboxWorkdir = runtime.workdir;
  const { secrets, mcpExtraArgs } = runtime;
  const { timeoutMs, softTimeout = false } = input.limits;
  const invocationId = input.invocationId ?? null;
  const wrapRaw = (stream: 'stdout' | 'stderr', original: (chunk: string) => void) => {
    if (!sinks.raw) return original;
    return (chunk: string) => {
      try {
        original(chunk);
      } catch (err) {
        streamPublisherLog.warn({ err, invocationId, stream }, 'inner chunk callback threw');
      }
      sinks.raw?.(stream, chunk);
    };
  };
  // App-server reads its turn BEFORE the spawner runs, so validate its prompt here too.
  const checked = await runtime.validate(spec, sandboxImage, secrets);
  spec = checked.spec;
  sandboxImage = checked.image;
  const mergedSpec: CliCommandSpec = {
    ...spec,
    args: mcpExtraArgs.length > 0 ? [...spec.args, ...mcpExtraArgs] : spec.args,
    env: { ...spec.env, ...secrets },
    privateEnvNames: providerPrivateEnvNames(spec.env, secrets, spec.privateEnvNames),
  };
  aliasSecretTokens(mergedSpec.env, secrets, spec.secretTokenAlias);
  // Global opt-in: when prompt-caching-1h is ON, ask the claude binary to use the
  // 1-hour cache TTL (default 5-min on API-key/Bedrock; subscription is already 1h).
  // Gated on the claude-family stream-json output so codex/gemini are untouched;
  // harmless on non-Anthropic claude-family backends (zai/ollama ignore the flag).
  if (
    mergedSpec.outputFormat === 'claude-stream-json' &&
    (await runtime.config.promptCaching1h())
  ) {
    mergedSpec.env.ENABLE_PROMPT_CACHING_1H = '1';
  }
  // ripgrep reads a config ONLY from this variable, never from a `.ripgreprc` in the
  // working directory, so without it the file 01_5-ripgrep-config generates is inert and
  // every type-scoped search silently misses the extensions it exists to add. Set only
  // when the file is really there — a path to a missing one makes ripgrep warn on every
  // invocation. See resolveRipgrepConfigEnv.
  Object.assign(mergedSpec.env, await runtime.materializeEnvironment());
  // Final merged argv and env, before any session or spawn. The sandbox spawner verifies again with
  // the delivered files; a refusal here propagates like any throw before the spawner (no catch).
  const stamp = mergedSpec.transportPolicy;
  if (stamp) {
    const turn =
      mergedSpec.outputFormat === 'codex-app-server' ? mergedSpec.codexAppServer : undefined;
    // Loaded only for a stamped spec: the verifier pulls the settings modules, and an unstamped run
    // must not load them (kernel-level tests mock node:child_process with spawn alone).
    const { verifyDeliveredPolicy } = await import('./transport-policy-verify.js');
    holder.record = verifyDeliveredPolicy(stamp, {
      command: mergedSpec.command,
      args: mergedSpec.args,
      env: mergedSpec.env,
      appServer: turn ? { model: turn.model, effort: turn.effort } : undefined,
    });
  }
  // Capture exactly what the live WS viewer sees (header + every stdout/
  // stderr chunk) into a buffer so we can persist it to cli_invocations.
  // stream_log for historical replay. The production raw sink publishes after
  // these collector callbacks, matching wrapStreamCallback's original ordering
  // so the buffer matches the bytes the user saw.
  // Bounded: a single codex `exec --json` run can inline tens of MB of MCP tool
  // results here. The collectors and the live Redis publish are fed separately, so
  // the bound only trims the persisted replay. See stream-log-buffer.ts.
  const streamBuf = createStreamLogBuffer(input.limits.streamLog);
  // The Clean tab's own transcript: the model's prose turns with each steer at the position
  // it was injected. Fed from the same two callbacks that publish the `text` and `steer`
  // frames, so what a viewer watches live and what it replays cannot drift apart.
  const cleanBuf = createCleanTranscriptBuffer();
  // What this run USES, tallied by whichever collector parses its stream and persisted beside
  // tokenUsage and modelIdentity. Keyed on the MOUNT ROOT rather than `sandboxWorkdir`: a
  // worktree run's cwd sits under `.haive/worktrees/`, and an absolute repo-root path the agent
  // opens must still classify as the repository's own file.
  const toolUsage = createToolUsageTally({ workdir: runtime.mountRoot });

  // Hook stdout for structured-output parsing. Codex's JSONL events carry
  // string `type` fields that would satisfy the claude collector's event
  // heuristic while never producing a result event — so the codex collector
  // REPLACES the claude collector (mutually exclusive), it does not run
  // alongside it.
  const outputFormat = mergedSpec.outputFormat;
  // Publish the model's prose text (assistant text blocks / codex agent_message)
  // as a dedicated `text` frame so the terminal viewer's Clean tab can render
  // readable output instead of the raw NDJSON. Live runs only (needs an
  // invocation stream); replay reuses the persisted rawOutput.
  const onProviderResponse =
    !mergedSpec.codexAppServer && input.promptHandoff
      ? () => input.promptHandoff?.('provider-response')
      : undefined;
  const onProseText = (text: string) => {
    cleanBuf.pushModel(text);
    void sinks.chunk('text', text);
  };
  const onReplyText = (text: string) => {
    if (text) onProviderResponse?.();
    onProseText(text);
  };
  // codex's app-server speaks JSON-RPC on the CLI's own stdin and stdout, so one session both drives
  // the turn and parses its output. Built before the steer forwarder, which delivers steers through
  // it; `steer` is read lazily for the same reason.
  const appServerTurn = outputFormat === 'codex-app-server' ? mergedSpec.codexAppServer : undefined;
  let steer: SteerForwarder | null = null;
  let inputFinished = false;
  const finishInput = () => {
    if (inputFinished) return;
    inputFinished = true;
    runtime.input.onResult?.();
    if (steer) steer.onResult();
    else if (input.supervision || input.limits.deadline || runtime.input.onResult)
      appServer?.endInput();
  };
  const appServer: CodexAppServerSession | null = appServerTurn
    ? createCodexAppServerSession({
        prompt: appServerTurn.prompt,
        model: appServerTurn.model,
        effort: appServerTurn.effort,
        toolUsage,
        onText: onProseText,
        // The turn is the whole invocation: latch the forwarder, which ends stdin after its grace,
        // and the app-server exits on EOF.
        onTurnCompleted: finishInput,
        onTurnSent: sinks.turnSent,
        onTurnAccepted: () => {
          sinks.turnAccepted?.();
          input.promptHandoff?.('turn-accepted');
        },
        onMcpStartupFailed: sinks.mcpStartFailed,
        onModel: sinks.model,
        onSteerConsumed: (steerId) => {
          cleanBuf.markConsumed(steerId);
          sinks.steerConsumed?.(steerId);
        },
        onSteerRejected: (steerId, reason) =>
          log.warn(
            { invocationId, steerId, reason },
            'codex app-server refused a steer; it stays unapplied',
          ),
      })
    : null;
  // Mid-run steering: for a steerable invocation, subscribe a dedicated Redis
  // connection to this invocation's steer channel and forward each message to
  // the CLI's stdin. The collector's onResult latches the forwarder closed (end
  // stdin so the CLI exits after its turn). See steer-forwarder.ts.
  const steerable = mergedSpec.steerable === true && !!invocationId;
  const steering =
    runtime.steering ??
    (runtime.input?.open
      ? { open: runtime.input.open, scheduleSoftTimeout: runtime.input.scheduleSoftTimeout }
      : undefined);
  const opened = (await steering?.open({
    spec: mergedSpec,
    appServer,
    clean: cleanBuf,
    raw: streamBuf,
  })) ?? { steer: null, onSteerBoundary: undefined };
  steer = opened.steer;
  const { onSteerBoundary } = opened;
  // Soft timeout: the hard one is a zero-grace SIGKILL, so a reviewer that runs its full
  // budget loses every finding it made. Well before that, ask it to bank the verified
  // ones. Opt-in per invocation, because for a step that WRITES (code, files, skills) an
  // early "emit now" turns a loud timeout into a silent partial success — strictly worse
  // than the kill. Published to the SAME steer channel rather than written straight to
  // the captured stdin: that reuses the forwarder's sawResult latch, its
  // writable.writable guard and its EPIPE swallow. It also stays out of the api's steer
  // route, which would write a `steering.nudge` task_event — _task-history-digest reads
  // those as a human-friction signal, and an automated wind-down is not friction.
  const softTimeoutTimer =
    steerable && invocationId && softTimeout
      ? ((await steering?.scheduleSoftTimeout?.(invocationId, timeoutMs)) ?? null)
      : null;
  // The wind-down travels as a steer, so it only exists for a steerable CLI — the claude family,
  // amp, and codex once its app-server is verified for the task. On gemini, antigravity and a codex
  // run still on `codex exec`, a step that asked for softTimeout silently gets none: the run is
  // SIGKILLed at its budget with zero grace and every unbanked finding dies with it. That is exactly
  // how 08c lost three reviewers in one round on codex while its own comment promised they would be
  // asked to bank first. Log it, because the step's mitigation is not merely weaker here — it is
  // absent.
  if (softTimeout && invocationId && !steerable) {
    log.warn(
      { invocationId, timeoutMs },
      'soft timeout requested but this provider is not steerable — the run will be SIGKILLed with no wind-down',
    );
  }

  // Stream health for the viewer: forward the binary's own api_retry events, and the first
  // event of any other kind after one, as dedicated frames. Live runs only, like onProseText —
  // a replay has nothing to be retrying.
  const onRetry = sinks.retry;
  const onRetryResolved = sinks.retryResolved;

  const collector = createStreamJsonCollector(
    sinks.status,
    onProseText,
    runtime.input.onResult || steer ? finishInput : undefined,
    onSteerBoundary,
    onRetry,
    onRetryResolved,
    toolUsage,
    undefined,
    {
      provider: mergedSpec.streamJsonProvider,
      onResponse: onProviderResponse,
      onTurnEnd: runtime.input.onResult || steer ? finishInput : undefined,
      onModel: sinks.model,
    },
  );
  // JSONL collectors share live prose and usage plumbing; each owns its terminal contract.
  const codexCollector =
    outputFormat === 'codex-jsonl'
      ? createCodexJsonlCollector(onReplyText, toolUsage, onProviderResponse)
      : null;
  const museCollector =
    outputFormat === 'muse-code-jsonl' ? createMuseCodeCollector(onReplyText) : null;
  const antigravityCollector =
    outputFormat === 'antigravity-stream-json'
      ? createAntigravityStreamCollector(onProseText, toolUsage, onProviderResponse)
      : null;
  const jsonlCollector = museCollector ?? codexCollector ?? antigravityCollector;
  const jsonlCliName = museCollector
    ? 'muse-code'
    : outputFormat === 'antigravity-stream-json'
      ? 'antigravity'
      : 'codex';

  // While the CLI streams, persist a running token-usage snapshot on a throttle
  // so the task page + terminal polls show a live, growing count before the
  // invocation completes. getTokenUsage() returns the running total mid-stream;
  // we skip when it hasn't changed. Cleared before returning (incl. on throw);
  // the final authoritative tokenUsage is written on completion (handlers.ts).
  let usageTimer: ReturnType<typeof setInterval> | null = null;
  if (sinks.usage) {
    let lastUsageJson = '';
    usageTimer = setInterval(() => {
      const usage = withAutoCompactWindow(
        (appServer ?? jsonlCollector ?? collector).getTokenUsage(),
        mergedSpec,
      );
      if (!usage) return;
      const json = JSON.stringify(usage);
      if (json === lastUsageJson) return;
      lastUsageJson = json;
      sinks.usage?.(usage);
    }, RUNNING_USAGE_INTERVAL_MS);
  }

  // An app-server that never reaches an accepted turn is abandoned, so the invocation re-runs on
  // `codex exec` instead of waiting out its whole budget. A no-op once the turn is accepted.
  const handshakeAbort = appServer ? new AbortController() : null;
  const armHandshake = () =>
    appServer
      ? setTimeout(() => {
          if (appServer.isTurnAccepted()) return;
          sinks.phaseDeadline?.();
          appServer.abortHandshake(
            'handshake_timeout',
            `no accepted turn within ${Math.round(CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS / 60_000)} min`,
          );
          handshakeAbort?.abort();
        }, CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS)
      : null;
  // Production may still be preparing credentials. Docker hands us stdin
  // on attach. Supervised spawners keep their existing whole-attempt deadline.
  let handshakeTimer = input.supervision ? armHandshake() : null;
  let spawnStartedAt = Date.now();

  const stopInput = () => {
    runtime.input?.stop?.();
    steer?.teardown();
    appServer?.stop();
  };
  if (input.supervision || input.limits.deadline)
    signal?.addEventListener('abort', stopInput, { once: true });
  // Docker can accept bytes into its local pipe before the container or its CLI starts.
  let result: CliExecutionResult;
  try {
    result = await runtime.spawner(
      mergedSpec,
      {
        timeoutMs,
        ...(input.beforePromptStart ? { beforePromptStart: input.beforePromptStart } : {}),
        ...(input.promptHandoff &&
        !appServer &&
        (mergedSpec.stdinInitial || mergedSpec.stdinPrompt !== undefined)
          ? {
              onLifecycle(event) {
                if (event.type === 'stdin-written') holder.stdinWritten = true;
              },
            }
          : {}),
        onStdoutChunk: wrapRaw('stdout', (chunk: string) => {
          streamBuf.push(chunk);
          if (appServer) appServer.onChunk(chunk);
          else if (jsonlCollector) jsonlCollector.onChunk(chunk);
          else collector.onChunk(chunk);
        }),
        onStderrChunk: wrapRaw('stderr', (chunk: string) => {
          streamBuf.push(chunk);
        }),
        onStdinWritable:
          appServer || steer || runtime.input?.onWritable
            ? (writable: NodeJS.WritableStream) => {
                if (appServer && !handshakeTimer) {
                  spawnStartedAt = Date.now();
                  handshakeTimer = armHandshake();
                }
                appServer?.attach(writable);
                steer?.captureWritable(writable);
                runtime.input?.onWritable?.(writable);
              }
            : undefined,
        ...(handshakeAbort || signal
          ? {
              signal:
                handshakeAbort && signal
                  ? AbortSignal.any([handshakeAbort.signal, signal])
                  : (handshakeAbort?.signal ?? signal),
            }
          : {}),
      },
      {
        image: sandboxImage,
        onPreparedSpec: async (preparedSpec) => {
          const headerText = formatCliHeader(preparedSpec, sandboxWorkdir);
          await sinks.chunk('stdout', headerText);
          streamBuf.push(headerText);
        },
        ...(runtime.input?.onWritable ? { interactiveInput: true } : {}),
      },
    );
  } finally {
    if (usageTimer) clearInterval(usageTimer);
    if (softTimeoutTimer) clearTimeout(softTimeoutTimer);
    if (handshakeTimer) clearTimeout(handshakeTimer);
    if (steer) steer.teardown();
    signal?.removeEventListener('abort', stopInput);
    if (!input.supervision && !input.limits.deadline && runtime.input.teardown) {
      try {
        await runtime.input.teardown();
      } catch {
        /* Supervised callers retain cleanup failures in their evidence. */
      }
    }
  }
  if (result.transportPolicy) holder.record = result.transportPolicy;
  // Explicit null means whole-log extraction was incomplete: do not fall back to a partial tail.
  const identityLog =
    result.capturedModelLog === undefined ? result.capturedLog : result.capturedModelLog;
  const antigravityLabels = parseAntigravityModelLabels(identityLog ?? '');
  if (outputFormat === 'antigravity-stream-json' && antigravityLabels.length === 0) {
    log.warn(
      { invocationId },
      result.capturedLog == null
        ? 'Antigravity run captured no diagnostic log, so no model label was examined'
        : 'Antigravity diagnostic has no complete model evidence; extraction limits were exceeded or the VOLATILE label pattern may no longer match',
    );
  }
  if (sinks.model) {
    for (const model of antigravityLabels)
      sinks.model({ channel: 'label', model, source: 'antigravity-log' });
  }
  const streamLog = streamBuf.toString();
  // Both persisted transcripts travel together through every return branch below — one token
  // to copy instead of two, so a branch added later cannot pick up the Raw tab and forget the
  // Clean one.
  const persisted = { streamLog, cleanTranscript: cleanBuf.toTranscript() } as const;
  // A failed turn's partial reply is not an answer; the Raw stream keeps it, the Clean tab does not.
  const withoutModelProse = (transcript: CleanTranscript | null): CleanTranscript | null => {
    const segments = transcript?.segments.filter((seg) => seg.kind !== 'model') ?? [];
    return segments.length > 0 ? { segments } : null;
  };
  // Raw CLI stdout+stderr tail for provider-fatal classification. rawOutput is
  // now sanitized for the Clean tab (prose or empty), so it can no longer carry
  // an API error the classifier needs. Excludes the header/prompt (which
  // streamLog includes) so a task spec mentioning "rate limit"/"401" cannot
  // false-positive. See interpretCliFailure / classifyProviderFatal.
  const providerErrorScan = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.slice(-4000);

  // Which model actually answered. Built from whichever channel this CLI speaks and
  // attached to every return branch beside tokenUsage — same parse of the same
  // output, so nothing extra is spawned, prompted or billed to collect it. The
  // spec-derived value is the fallback for CLIs whose output names no model at all
  // (codex names it only in its own argv; amp not at all).
  const specRequestedModel = requestedFromSpec(mergedSpec);
  const antigravityLog = identityLog ?? (outputFormat === 'antigravity-stream-json' ? '' : null);
  const modelIdentityFrom = (
    extra: Omit<ModelIdentityInput, 'specRequested'> = {},
  ): ModelIdentity | null => buildModelIdentity({ specRequested: specRequestedModel, ...extra });
  // Null rather than `{ events: [] }` for a run that did not compact: null is also what
  // every path capturing no stream writes, and "did not compact" is not a fact those paths
  // are entitled to assert. Only a stream we actually parsed can say either way.
  const compactionFrom = (events: CompactionEvent[]): InvocationCompaction | null =>
    events.length > 0 ? { events } : null;

  if (appServer) {
    appServer.close();
    // Haive stopped this run itself — its budget, a cancel, a preemption. Those keep today's
    // handling and say nothing about the transport, so they never become a verdict. The handshake
    // deadline is the one abort that IS evidence about it.
    const handshakeTimedOut = handshakeAbort?.signal.aborted === true;
    const stoppedByHaive =
      !handshakeTimedOut &&
      (result.timedOut ||
        result.exitCode === null ||
        CLI_TERMINATION_EXIT_CODES.has(result.exitCode) ||
        isCliPreemptionFailure({ errorMessage: result.error ?? null }));
    // A container Docker never started says nothing about codex either — the probe reads that exit
    // the same way — so a daemon hiccup cannot cost the task its steering.
    const containerNeverStarted = [DOCKER_RUN_FAILED_EXIT, 97, CODEX_MCP_PRELUDE_FAILED].includes(
      result.exitCode!,
    );
    const reported =
      stoppedByHaive || containerNeverStarted ? null : appServer.getTransportFailure();
    // A binary that exits before answering `initialize` says why only on stderr.
    const failure =
      reported?.stage === 'spawn'
        ? { ...reported, detail: spawnFailureDetail(result.stderr ?? '', result.exitCode) }
        : reported;

    // No turn was accepted, so the model did no work: re-run this same invocation on `codex exec`
    // instead of failing it. The failure still rides the outcome, so cli-exec records the verdict
    // and every later dispatch in the task builds exec from the start.
    const fallbackSpec = failure && isPreTurnFailure(failure) ? codexExecFallbackSpec(spec) : null;
    if (
      failure &&
      fallbackSpec &&
      input.fallbackPolicy !== 'forbid' &&
      !mergedSpec.transportPolicy
    ) {
      const notice = `\r\n\x1b[33m[codex app-server unavailable at ${failure.stage}: ${failure.detail ?? 'no detail'} — re-running on codex exec]\x1b[0m\r\n`;
      log.warn(
        { invocationId, stage: failure.stage, exitCode: result.exitCode },
        'codex app-server could not accept the turn; re-running the invocation on codex exec',
      );
      await sinks.chunk('stdout', notice);
      // What follows is `codex exec`, which cannot take a steer. Say so before it starts: the api
      // then refuses one, and an open terminal drops its steer box instead of accepting text that
      // nothing will read.
      if (mergedSpec.steerable === true) {
        try {
          await sinks.steeringUnavailable?.();
        } catch (err) {
          log.warn({ err, invocationId }, 'could not mark the invocation unsteerable');
        }
        await sinks.steerable?.(false);
      }
      const remainingMs =
        timeoutMs === undefined
          ? undefined
          : input.limits.deadline
            ? Math.max(
                0,
                Math.min(timeoutMs, input.limits.deadline.atMs - input.limits.deadline.now()),
              )
            : Math.max(timeoutMs - (Date.now() - spawnStartedAt), 60_000);
      const fallback = await executeKernel({
        ...input,
        spec: fallbackSpec,
        runtime: { ...runtime, image: sandboxImage },
        limits: { ...input.limits, timeoutMs: remainingMs, softTimeout: false },
      });
      // `toolUsage` rides the spread: the app-server run did no work before it was abandoned,
      // so the exec run's tally is the whole truth about what this invocation used.
      return {
        ...fallback,
        streamLog: `${streamLog}${notice}${fallback.streamLog ?? ''}`,
        codexAppServer: { failure, binaryVersion: appServer.getBinaryVersion() },
      };
    }

    if (containerNeverStarted || isPreTurnFailure(failure)) input.promptNotSent?.();
    const text = appServer.getResult();
    const turnStatus = appServer.getTurnStatus();
    const turnError = appServer.getTurnError();
    const transportMessage = failure
      ? `${CODEX_APP_SERVER_FAILED_HEADLINE} (${failure.stage}): ${failure.detail ?? 'no detail'}`
      : null;
    // The app-server exits 0 whenever its stdin closes, whatever became of the turn, so the exit
    // code cannot say a turn failed; its status can. The wording matches codex-jsonl's
    // `codex turn failed: ...`, so provider-fatal classification reads it identically.
    const turnMessage =
      turnStatus !== null && turnStatus !== 'completed'
        ? isCodexOutputLimitMessage(turnError)
          ? buildOutputTruncationMessage(`codex turn ${turnStatus}: ${turnError}`)
          : `codex turn ${turnStatus}${turnError ? `: ${turnError}` : ''}`
        : null;
    const codexAppServer = { failure, binaryVersion: appServer.getBinaryVersion() };
    const modelIdentity = modelIdentityFrom({ codexAppServer: appServer.getModelReport() });
    if (text !== null && transportMessage === null && turnMessage === null) {
      return {
        exitCode: result.exitCode,
        rawOutput: text,
        parsedOutput: tryJsonParse(text),
        errorMessage: formatCliErrorMessage(result.exitCode, result.stderr, text, result.error),
        tokenUsage: withAutoCompactWindow(appServer.getTokenUsage(), mergedSpec),
        requestUsage: appServer.getRequestUsage(),
        modelIdentity,
        toolUsage: appServer.getToolUsage(),
        ...persisted,
        codexAppServer,
      };
    }
    return {
      exitCode: result.exitCode,
      rawOutput: proseForClean(turnStatus === 'failed' ? '' : (text ?? ''), result.stdout),
      parsedOutput: null,
      errorMessage:
        result.error ??
        transportMessage ??
        turnMessage ??
        formatCliErrorMessage(result.exitCode, result.stderr, result.stdout, undefined) ??
        'codex emitted no agent message',
      tokenUsage: withAutoCompactWindow(appServer.getTokenUsage(), mergedSpec),
      requestUsage: appServer.getRequestUsage(),
      modelIdentity,
      toolUsage: appServer.getToolUsage(),
      ...persisted,
      ...(turnStatus === 'failed'
        ? { cleanTranscript: withoutModelProse(persisted.cleanTranscript) }
        : {}),
      providerErrorScan,
      codexAppServer,
    };
  }

  museCollector?.finish();
  if (museCollector && sinks.model) {
    for (const model of museCollector.getModelReport().billed)
      sinks.model({ channel: 'billed', model, source: 'muse-code-jsonl' });
  }
  if (jsonlCollector && (museCollector || jsonlCollector.isJsonl())) {
    holder.resultError = antigravityCollector?.hadResultError();
    const jsonlText = jsonlCollector.getResult();
    const tokenUsage = withAutoCompactWindow(jsonlCollector.getTokenUsage(), mergedSpec);
    // A failed codex turn is judged by its own event, and only on a failing exit: a run Haive
    // killed has no turn.failed, and an exit 0 keeps the answer it printed.
    const turnFailure =
      museCollector?.getTerminalFailure() ??
      (result.exitCode === 0 ? null : (codexCollector?.getTurnFailure() ?? null));
    const outputLimitMessage =
      codexCollector && isCodexOutputLimitMessage(turnFailure)
        ? buildOutputTruncationMessage(`codex turn failed: ${turnFailure}`)
        : null;
    if (jsonlText !== null && turnFailure === null) {
      // rawOutput = the model's answer text — the step parsers' fenced-JSON
      // contract (parsedOutput ?? rawOutput) is preserved.
      return {
        exitCode: result.exitCode,
        rawOutput: jsonlText,
        parsedOutput: tryJsonParse(jsonlText),
        errorMessage: formatCliErrorMessage(
          result.exitCode,
          result.stderr,
          jsonlText,
          result.error,
        ),
        tokenUsage,
        requestUsage:
          museCollector?.getRequestUsage() ??
          codexCollector?.getRequestUsage(specRequestedModel) ??
          unknownRequestUsage(),
        // codex names no model on any typed event (verified against a complete
        // successful run), so it carries the argv value only, served null.
        // antigravity's init event names none either; its --log-file is the one
        // place it does. `capturedLog` is set by that adapter alone, so both of
        // these are no-ops on the codex path.
        modelIdentity: modelIdentityFrom({
          museCode: museCollector?.getModelReport(),
          antigravityLog,
        }),
        // The tally over codex's completed items or antigravity's tool steps.
        toolUsage: jsonlCollector.getToolUsage(),
        ...persisted,
        providerDiagnosticLog: result.capturedLog ?? undefined,
      };
    }
    // JSONL stream without an agent message, or a failed turn: partial usage is still recorded
    // and neither the raw JSONL nor a partial reply (it stays in the Raw stream) is an answer.
    return {
      exitCode: result.exitCode,
      rawOutput: museCollector ? '' : proseForClean('', result.stdout),
      parsedOutput: null,
      errorMessage:
        result.error ??
        museCollector?.getTerminalFailure() ??
        (museCollector
          ? result.exitCode !== 0
            ? formatCliErrorMessage(result.exitCode, result.stderr, '', undefined)
            : null
          : (outputLimitMessage ??
            formatCliErrorMessage(result.exitCode, result.stderr, result.stdout, undefined))) ??
        museCollector?.getNoResultReason() ??
        jsonlCollector.getNoResultReason() ??
        `${jsonlCliName} emitted no agent message`,
      tokenUsage,
      requestUsage:
        museCollector?.getRequestUsage() ??
        codexCollector?.getRequestUsage(specRequestedModel) ??
        unknownRequestUsage(),
      modelIdentity: modelIdentityFrom({
        museCode: museCollector?.getModelReport(),
        antigravityLog,
      }),
      toolUsage: jsonlCollector.getToolUsage(),
      ...persisted,
      cleanTranscript: withoutModelProse(persisted.cleanTranscript),
      providerErrorScan: museCollector ? result.stderr : providerErrorScan,
      providerDiagnosticLog: result.capturedLog ?? undefined,
    };
  }
  // jsonlCollector with zero events: old binary ignored --json — fall through
  // to the plain path below, byte-for-byte legacy behavior (usage null).

  const streamResult = collector.getResult();
  const streamFailureScan =
    `${collector.getFailureText()}\n${collector.getNoResultReason() ?? ''}\n${result.stderr ?? ''}`.slice(
      -4000,
    );
  if (collector.isStreamJson() && streamResult !== null) {
    const malformedLines = collector.getMalformedLineCount();
    const assistantText = collector.getAssistantText();
    // Cross-check: does the result event's payload match the concatenation of
    // assistant text deltas? Divergence implies claude-code's result-event
    // synthesis is dropping/duplicating content (a binary bug). Identical
    // payloads mean the model itself produced what we got.
    if (assistantText.length > 0 && assistantText !== streamResult) {
      const sameLength = streamResult.length === assistantText.length;
      let firstDivergeIdx = -1;
      const minLen = Math.min(streamResult.length, assistantText.length);
      for (let i = 0; i < minLen; i++) {
        if (streamResult[i] !== assistantText[i]) {
          firstDivergeIdx = i;
          break;
        }
      }
      if (firstDivergeIdx === -1) firstDivergeIdx = minLen;
      log.warn(
        {
          command: spec.command,
          resultLen: streamResult.length,
          assistantTextLen: assistantText.length,
          sameLength,
          firstDivergeIdx,
          malformedLines,
          resultSnippet: streamResult.slice(
            Math.max(0, firstDivergeIdx - 40),
            firstDivergeIdx + 40,
          ),
          assistantSnippet: assistantText.slice(
            Math.max(0, firstDivergeIdx - 40),
            firstDivergeIdx + 40,
          ),
        },
        'stream-json result event diverges from concatenated assistant deltas',
      );
    } else if (malformedLines > 0) {
      log.warn({ command: spec.command, malformedLines }, 'stream-json had malformed lines');
    }
    // A run that started without a capability it was configured with is not a usable run,
    // however confident its answer reads. The CLI exits 0 and reports success, so nothing
    // downstream would notice on its own — see MCP_SERVER_FAILED_HEADLINE. Reported through
    // errorMessage rather than a synthetic exit code, because the step runner already treats
    // a non-empty errorMessage on an exit-0 invocation as failed (`contentBad`), and the
    // headline classifies transient so the existing re-dispatch path re-runs it.
    //
    // Never overwrites a real error: only consulted when formatCliErrorMessage found none.
    const failedMcp = collector.getFailedMcpServers();
    const cliError = formatCliErrorMessage(
      result.exitCode,
      result.stderr,
      collector.getFailureText(),
      result.error,
    );
    if (!cliError && failedMcp.length > 0) {
      log.warn(
        { command: spec.command, servers: failedMcp },
        'declared MCP servers did not start; re-dispatching the invocation',
      );
    }
    return {
      exitCode: result.exitCode,
      rawOutput: streamResult,
      parsedOutput: tryJsonParse(streamResult),
      errorMessage:
        cliError ??
        (failedMcp.length > 0
          ? `${MCP_SERVER_FAILED_HEADLINE}: ${failedMcp.join(', ')}. The run had no access to ` +
            `${failedMcp.length === 1 ? 'that server' : 'those servers'}, so its result cannot be trusted.`
          : null),
      tokenUsage: withAutoCompactWindow(collector.getTokenUsage(), mergedSpec),
      requestUsage: collector.getRequestUsage(),
      modelIdentity: modelIdentityFrom({ stream: collector.getModelIdentity() }),
      compaction: compactionFrom(collector.getCompactions()),
      apiDurationMs: collector.getApiDurationMs(),
      toolUsage: collector.getToolUsage(),
      ...persisted,
      providerErrorScan: streamFailureScan,
      ...streamFailureFlags(collector),
    };
  }

  if (collector.isStreamJson() && streamResult === null) {
    const reason = collector.getNoResultReason() ?? 'LLM emitted no result event';
    // No `result` event (run killed/timed-out/aborted, e.g. exit 137). Store the
    // assistant prose that DID stream — NOT result.stdout, which is the full raw
    // NDJSON: it becomes the Clean tab's replay source (raw_output ->
    // staticCleanOutput) and would render as raw protocol, ballooning Clean to MBs.
    // The full raw stream stays in streamLog (the Raw tab). Falls back to
    // result.stdout only when no prose streamed at all. Classification uses the scoped
    // failure text below, never this raw protocol fallback.
    const partialProse = proseForClean(collector.getAssistantText(), result.stdout);
    // A run-level `is_error` result carries the binary's own error text ("API Error:
    // The response stopped arriving."), along with its terminal reason or result subtype.
    // Prefer that structured diagnosis over the generic tail formatter.
    // Still below result.error, so a Haive-inflicted kill keeps its headline (the
    // timeout ladder reads it).
    const apiErrorReason = collector.hadResultError() ? reason : null;
    return {
      exitCode: result.exitCode,
      rawOutput: partialProse,
      parsedOutput: null,
      errorMessage:
        result.error ??
        apiErrorReason ??
        formatCliErrorMessage(
          result.exitCode,
          result.stderr,
          collector.getFailureText(),
          undefined,
        ) ??
        reason,
      // Tokens were burned even without a result event (e.g. error_max_turns).
      tokenUsage: withAutoCompactWindow(collector.getTokenUsage(), mergedSpec),
      requestUsage: collector.getRequestUsage(),
      // Worth keeping on a failed run: the init event still names what was asked
      // for, which is how a task that died on "unrecognized model" shows which
      // model it tried. served stays null unless a turn came back before the fault.
      modelIdentity: modelIdentityFrom({ stream: collector.getModelIdentity() }),
      // A run that died mid-stream is the one most likely to have compacted first, so this
      // is recorded on the failure branch too — the compaction is a fact about the run
      // whether or not it produced a result event.
      compaction: compactionFrom(collector.getCompactions()),
      apiDurationMs: collector.getApiDurationMs(),
      // Same stance as compaction: a run that died mid-stream still used what it used.
      toolUsage: collector.getToolUsage(),
      ...persisted,
      providerErrorScan: streamFailureScan,
      ...streamFailureFlags(collector),
    };
  }

  if (outputFormat === 'gemini-json') {
    if (result.stderr.includes(GEMINI_MCP_ISSUES_HINT)) sinks.mcpStartFailed?.(null);
    // Gemini JSON mode wraps the answer: {response, stats}. Unwrap so the
    // step parsers see the model's text; extraction failure (older binary,
    // ignored flag, crash output) falls through to the legacy plain return.
    const extracted = extractGeminiJsonOutput(result.stdout);
    if (extracted) {
      if (extracted.responseText) onProviderResponse?.();
      for (const model of extracted.models)
        sinks.model?.({ channel: 'used', model, source: 'gemini-stats' });
      return {
        exitCode: result.exitCode,
        rawOutput: extracted.responseText,
        parsedOutput: tryJsonParse(extracted.responseText),
        errorMessage: formatCliErrorMessage(
          result.exitCode,
          result.stderr,
          extracted.responseText,
          result.error,
        ),
        tokenUsage: withAutoCompactWindow(extracted.tokenUsage, mergedSpec),
        requestUsage: extracted.requestUsage,
        apiDurationMs: extracted.apiDurationMs,
        // gemini names its models only as the keys of stats.models.
        modelIdentity: modelIdentityFrom({ geminiModels: extracted.models }),
        // gemini's JSON envelope carries no tool events; `none` is the honest record.
        toolUsage: unobservedToolUsage('stream'),
        ...persisted,
      };
    }
    // Extraction failed. A JSON envelope here (the wrapper we could not unwrap,
    // or crash output) must not reach Clean — empty raw_output instead of raw
    // JSON. Plain text (an older binary that ignored --output-format json) is
    // genuine prose and falls through to the plain return below.
    if (looksLikeJson(result.stdout)) {
      return {
        exitCode: result.exitCode,
        rawOutput: '',
        parsedOutput: null,
        errorMessage: formatCliErrorMessage(
          result.exitCode,
          result.stderr,
          result.stdout,
          result.error,
        ),
        tokenUsage: null,
        requestUsage: unknownRequestUsage(),
        modelIdentity: modelIdentityFrom(),
        toolUsage: unobservedToolUsage('stream'),
        ...persisted,
        providerErrorScan,
      };
    }
  }

  // Plain/last-resort path (no structured format, or a collector that saw zero
  // events). Keep stdout as prose unless it is actually machine protocol. antigravity
  // lands here (no outputFormat); its captured agy log rides providerDiagnosticLog for
  // the exit-0 fatal classification in interpretCliFailure.
  return {
    exitCode: result.exitCode,
    rawOutput: proseForClean('', result.stdout),
    parsedOutput: tryJsonParse(result.stdout),
    errorMessage: formatCliErrorMessage(
      result.exitCode,
      result.stderr,
      result.stdout,
      result.error,
    ),
    tokenUsage: withAutoCompactWindow(collector.getTokenUsage(), mergedSpec),
    requestUsage: unknownRequestUsage(),
    // antigravity lands here. Its captured --log-file is the only place it names a
    // model, and then only as a human label ("Gemini 3.7 Flash (High)").
    modelIdentity: modelIdentityFrom({
      stream: collector.getModelIdentity(),
      antigravityLog,
    }),
    // Both stream-json branches returned above, so the collector saw zero events here.
    toolUsage: unobservedToolUsage('stream'),
    ...persisted,
    providerErrorScan,
    providerDiagnosticLog: result.capturedLog ?? undefined,
  };
}
