import { protectGeminiProjectSettings } from './gemini-project-settings.js';
import { isClaudeFamilySpec, protectClaudeProjectSettings } from './claude-project-settings.js';
import { withAutoCompactWindow } from '../../cli-adapters/auto-compact-usage.js';
import { recheckInvocationToolchain } from './toolchain-audit.js';
import { CommittedSnapshotError, snapshotToolProfile } from '../../repo/committed-snapshot.js';
import { assertSnapshotOwner } from '../../plan/chat-snapshot.js';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  CLI_SOFT_TIMEOUT_WIND_DOWN,
  CONFIG_KEYS,
  STEER_IN_CHANNEL_PREFIX,
  configService,
  parseCommittedSnapshotRefs,
  type CleanTranscript,
  type CliExecInvocationKind,
  type CliExecJobPayload,
  type CliNetworkPolicy,
  type CliProviderName,
  type CliTokenUsage,
  type CompactionEvent,
  type InvocationCompaction,
  type ModelIdentity,
} from '@haive/shared';
import { DEFAULT_RUN_TIMEOUT_MS, type DockerVolumeMount } from '../../sandbox/docker-runner.js';
import {
  NPM_CACHE_ENV,
  NPM_CACHE_SEED_PRELUDE,
  npmCacheMount,
  warmNpmPackage,
} from '../../sandbox/npm-cache.js';
import { resolveMcpSurface } from '../../sandbox/mcp-surface.js';
import { resolveAppReach, type AppReach } from './app-reach.js';
import { SANDBOX_WORKDIR, type SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { loopbackForwardSetup } from '../../sandbox/loopback-forward.js';
import { cliAdapterRegistry } from '../../cli-adapters/registry.js';
import type { CliCommandSpec } from '../../cli-adapters/types.js';
import {
  createCodexJsonlCollector,
  createAntigravityStreamCollector,
  extractGeminiJsonOutput,
  isCodexOutputLimitMessage,
  type CliExecutionResult,
  type CliSpawner,
  type SpawnOptions,
} from '../../cli-executor/index.js';
import {
  createCodexAppServerSession,
  DOCKER_RUN_FAILED_EXIT,
  isPreTurnFailure,
  spawnFailureDetail,
  type CodexAppServerSession,
} from '../../cli-executor/codex-app-server.js';
import { codexExecFallbackSpec } from '../../cli-adapters/codex.js';
import { runInSandbox, finalSandboxEnvironmentNames } from '../../sandbox/sandbox-runner.js';
import { createUnlessSuperseded } from '../../sandbox/cli-sandbox-fence.js';
import { getDb } from '../../db.js';
import {
  publishCliChunk,
  publishCliRetry,
  publishCliRetryResolved,
  publishCliSteerConsumed,
  wrapStreamCallback,
  publishCliSteerable,
} from '../cli-stream-publisher.js';
import { log, type CliExecDeps, type ExecutionOutcome } from './_shared.js';
import { createStreamJsonCollector, type StreamRetryInfo } from './stream.js';
import { createToolUsageTally, unobservedToolUsage } from '../../cli-executor/tool-usage.js';
import {
  buildModelIdentity,
  requestedFromSpec,
  type ModelIdentityInput,
} from './model-identity.js';
import { looksLikeJson, proseForClean } from './clean-output.js';
import { createStreamLogBuffer } from './stream-log-buffer.js';
import { createCleanTranscriptBuffer } from './clean-transcript-buffer.js';
import { createSteerEcho } from './steer-echo.js';
import { createSteerForwarder, type SteerForwarder } from './steer-forwarder.js';
import { createSteerTracker } from './steer-tracker.js';
import { getPatientRedis, getRedis } from '../../redis.js';
import type { Redis } from 'ioredis';
import {
  createStepStatusUpdater,
  ensureRepoMountWritable,
  loadProviderRuntimeConfig,
  resolveAuthMounts,
  resolveMcpExtraFiles,
  resolveInvocationRepoMount,
  tryJsonParse,
  WORKER_REPO_STORAGE_ROOT,
} from './resolvers.js';
import { emittedDefaultServerNames } from '../../sandbox/mcp-config.js';
import { executeSubAgentNative, executeSubAgentSequential } from './sub-agent.js';
import { resolveRepoMirrors } from './repo-mirrors.js';
import { assertPastedPersonasStillAllowed, resolveSecretMasks } from './secret-mask.js';
import { resolveRipgrepConfigEnv } from './ripgrep-config.js';
import { repoGitDataBoundary } from './gitfile-mask.js';
import { haiveDataBoundary } from './haive-data-boundary.js';
import { worktreesBoundary } from './worktrees-boundary.js';
import { consumePreemptionMark } from './preempt-mark.js';
import { SUPERSEDED_RUN_ERROR, watchSupersededRun } from './run-superseded.js';
import { resolveDdevGeneratedMasks } from './ddev-generated-mask.js';
import {
  dropMasksUnderAgentDirs,
  removeAgentMaskStubs,
  resolveAgentDefinitionMasks,
} from './agent-definition-mask.js';
import { makeUsageSnapshotPersister } from './running-usage.js';
import { unknownRequestUsage } from '../../cli-executor/request-usage.js';
import {
  buildOutputTruncationMessage,
  classifyAntigravityDiagnostic,
  classifyModelCapability,
  classifyProviderFatal,
  isOutputTruncationMessage,
  MCP_SERVER_FAILED_HEADLINE,
  CLI_PREEMPTED_HEADLINE,
  CLI_TIMEOUT_HEADLINE,
  CODEX_APP_SERVER_FAILED_HEADLINE,
  isCliPreemptionFailure,
  isCliTimeoutFailure,
  MODEL_CAPABILITY_HEADLINES,
  PROVIDER_FATAL_HEADLINES,
  fatalClassFromStreamErrorCode,
  accountActionHintFromStreamErrorCode,
  type ModelCapabilityClass,
  type ProviderFatalClass,
} from './failure-class.js';

/** Throttle for persisting running token-usage snapshots during a CLI stream.
 *  ~40 writes/min/invocation at most — cheap, safe under the 7-task cap. */
const RUNNING_USAGE_INTERVAL_MS = 1500;

/** How long a codex app-server gets from spawn to an accepted turn before the run gives up on it
 *  and re-runs on `codex exec`. A guard against a binary that starts and never answers, not a
 *  tuning knob: MEASURED on 0.154.0 the zero-token probe reached an accepted turn in ~0.5 s, and a
 *  real run's handshake also boots the task's MCP servers, hence the generous margin. */
const CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS = 5 * 60 * 1000;

const PROVIDER_LOGIN_HINTS: Record<string, string> = {
  'claude-code': 'claude /login',
  codex: 'codex login',
  amp: 'amp login',
  zai: 'zai login',
};

// Providers authenticated by an API-key secret rather than an interactive CLI
// login. On auth failure the hint points at the Haive-stored secret, since
// there is no login command to run. Gemini is BYOK-only after its subscription
// login path was removed.
const PROVIDER_API_KEY_HINTS: Record<string, string> = {
  gemini: 'GEMINI_API_KEY',
};

// Providers whose login happens inside Haive (interactive OAuth on the providers
// page), not via a terminal command. On auth failure, point users there.
const PROVIDER_HAIVE_LOGIN: ReadonlySet<string> = new Set(['antigravity']);

// Auth hints the three maps above cannot express, keyed by provider name.
//
// grok needs one for two compounding reasons. It supports BOTH an XAI_API_KEY
// secret and an in-Haive device login, and this builder only receives a provider
// NAME, so it cannot tell which mode the failing row used — neither the api-key
// map nor the Haive-login set is right on its own. And grok collapses "not logged
// in", "key rejected" and "account out of credits" into a single "Not signed in"
// string: measured on a real failure whose own init line reported
// `apiKeySource: "user"` (the key WAS supplied and used) yet still errored with it.
// That text carries `unauthenticated`, so classifyProviderFatal reaches 'auth'
// before RATE_LIMIT_RE can ever see it — an exhausted account is therefore
// reported as an auth problem, and without this hint the user was told to
// "re-authenticate your CLI in your terminal", which an API-key provider has no
// way to do. The wording covers every case grok conflates, because nothing in its
// output distinguishes them.
const PROVIDER_AUTH_HINT_OVERRIDES: Record<string, string> = {
  grok:
    "check this provider's credentials (the `XAI_API_KEY` secret, or sign in from the Haive " +
    'providers page) and confirm the xAI account still has credits — grok reports an exhausted ' +
    'or rejected key with the same "Not signed in" message it uses for no login',
};

// Exit codes that mean the process was terminated rather than exiting on its
// own: 130 (SIGINT), 137 (SIGKILL — task cancel and step stop-&-retry force-
// remove the container, which surfaces as 137), 143 (SIGTERM). Together with a
// null exit code (the spawn killing the client on timeout/abort) these are the
// "we stopped it" signals. A terminated run is never an auth failure, and its
// partial output — often the model mid-analysis of the repo — must not reach
// the auth heuristic below, which false-matches any codebase that discusses
// login / tokens / 401 / unauthorized.
const TERMINATION_EXIT_CODES: ReadonlySet<number> = new Set([130, 137, 143]);

/** What the CLI's own stream error code says about the failure; no key when it says nothing. */
function streamFailureFlags(
  collector: ReturnType<typeof createStreamJsonCollector>,
): Pick<ExecutionOutcome, 'streamErrorCode' | 'streamFailureClass'> {
  const streamErrorCode = collector.getAssistantErrorCode();
  const streamFailureClass = fatalClassFromStreamErrorCode(streamErrorCode);
  return {
    ...(streamErrorCode !== null ? { streamErrorCode } : {}),
    ...(streamFailureClass ? { streamFailureClass } : {}),
  };
}

export function interpretCliFailure(
  result: ExecutionOutcome,
  providerName: string | null,
): string | null {
  const existing = result.errorMessage ?? null;
  // agy (antigravity) swallows provider-fatal errors to its own log file and ALWAYS
  // exits 0 with empty output, so the exit-code gate below can't see them. Classify
  // from the captured agy diagnostic log — anchored on agy's gRPC error structure and
  // gated on EMPTY output so a transient-429-then-success run (non-empty output whose
  // log still mentions 429) is never misclassified. Above the exit-0/termination
  // returns so it also catches a hypothetical future agy that exits non-zero.
  if (
    providerName === 'antigravity' &&
    result.parsedOutput == null &&
    (result.rawOutput ?? '').trim().length === 0
  ) {
    const agy = classifyAntigravityDiagnostic(result.providerDiagnosticLog ?? null);
    if (agy) {
      return buildProviderFatalMessage(agy.class, providerName, formatAuthDetail(agy.detail));
    }
  }
  if (result.exitCode === 0) return existing;
  if (result.exitCode === null || TERMINATION_EXIT_CODES.has(result.exitCode)) {
    // A kill that already identified ITSELF keeps its headline. Both self-identified kills are
    // the same transient class as the generic sentence below, and both are distinguished from it
    // only by that headline — so collapsing either one back into the generic wording silently
    // disables the behaviour that depends on it:
    //  - a budget kill (createSandboxSpawner stamps the headline + minutes) is the only transient
    //    the step runner re-dispatches at a LARGER budget; lose it and the escalating ladder
    //    stops climbing;
    //  - a preemption is the only transient that must NOT be charged to any retry budget; lose it
    //    and every eviction counts as a worker-restart orphan, so three evictions fail a task
    //    that never failed. Observed exactly that live before this line covered it.
    if (
      isCliTimeoutFailure({ errorMessage: existing }) ||
      isCliPreemptionFailure({ errorMessage: existing })
    ) {
      return existing;
    }
    return 'CLI process was stopped before it finished (cancelled or timed out).';
  }

  // The partial reply in the scan below must not reclassify a truncation.
  if (isOutputTruncationMessage(existing)) return existing;

  // Model-capability failures (no vision, output-token ceiling) come FIRST: they are
  // the most specific classes here, and unlike the fatal ones below they are things
  // Haive itself fixes — the step runner remediates the provider and re-dispatches, so
  // letting a generic classifier claim them would suppress the recovery entirely.
  const capabilityClass = classifyModelCapability(
    result.exitCode,
    existing,
    result.providerErrorScan ?? result.rawOutput,
  );
  if (capabilityClass) {
    return buildModelCapabilityMessage(capabilityClass, formatAuthDetail(existing));
  }

  // Persistent provider failures (rate-limit/quota, bad/expired auth, 5xx outage)
  // will not recover within this run. Headline them with a stable internal prefix
  // so looping consumers (isFatalProviderFailure → DAG escalation, merge-fix retry)
  // fail the task fast instead of re-dispatching agents against a dead provider.
  // The CLI's own stream error class wins over the provider-fatal text rules.
  const fatalClass =
    result.streamFailureClass ??
    classifyProviderFatal(result.exitCode, existing, result.providerErrorScan ?? result.rawOutput);
  if (!fatalClass) return existing;
  return buildProviderFatalMessage(
    fatalClass,
    providerName,
    formatAuthDetail(existing),
    result.streamErrorCode,
  );
}

/** Build the headlined model-capability errorMessage. The headline is what drives the
 *  automatic remediation (capabilityClassFromMessage → step-runner re-dispatch); the hint
 *  is only ever read by a human, and only when the remediation ran out of attempts — so it
 *  names the manual lever for each class rather than restating the provider's error. */
function buildModelCapabilityMessage(cls: ModelCapabilityClass, detail: string): string {
  const hint =
    cls === 'no_image_support'
      ? 'the selected model cannot read images; Haive retried without screenshots. Pick a ' +
        'vision-capable model for this step if the work needs visual verification'
      : cls === 'output_cap_reached'
        ? "the model's reply exceeded the output-token ceiling; Haive raised the ceiling and " +
          'retried. If this keeps happening, the step is asking for more output than the ' +
          'model can emit in one turn — pick a model with a larger output limit'
        : 'the provider rejected the output-token ceiling Haive set as larger than the ' +
          'model allows; the ceiling was rolled back and will not be raised again for this model';
  return `${MODEL_CAPABILITY_HEADLINES[cls]} — ${hint}.${detail}`;
}

/** Build the headlined provider-fatal errorMessage for a class + detail. Shared by the
 *  exit-code path (interpretCliFailure) and the antigravity exit-0 diagnostic-log path.
 *  `detail` is the parenthesized excerpt already formatted by formatAuthDetail. */
function buildProviderFatalMessage(
  fatalClass: ProviderFatalClass,
  providerName: string | null,
  detail: string,
  streamErrorCode?: string,
): string {
  if (fatalClass === 'auth') {
    const override = providerName ? PROVIDER_AUTH_HINT_OVERRIDES[providerName] : null;
    const apiKeyName = providerName ? PROVIDER_API_KEY_HINTS[providerName] : null;
    const loginCmd = providerName ? PROVIDER_LOGIN_HINTS[providerName] : null;
    const accountHint = accountActionHintFromStreamErrorCode(streamErrorCode);
    const hint = accountHint
      ? `${accountHint}, then retry this step`
      : override
        ? `${override}, then retry this step`
        : apiKeyName
          ? `check or replace the \`${apiKeyName}\` secret for this provider in Haive settings and then retry this step`
          : providerName && PROVIDER_HAIVE_LOGIN.has(providerName)
            ? `log in to ${providerName} from the Haive providers page (Test connection then Log in) and then retry this step`
            : loginCmd
              ? `run \`${loginCmd}\` in your terminal and then retry this step`
              : 're-authenticate your CLI in your terminal and then retry this step';
    return `${PROVIDER_FATAL_HEADLINES.auth} — ${hint}.${detail}`;
  }
  const hint =
    fatalClass === 'rate_limit'
      ? "the provider's usage limit or quota is exhausted; retry this task once it resets"
      : fatalClass === 'content_filter'
        ? // A moderation refusal is NOT an outage: the provider declined THIS prompt, so waiting
          // changes nothing and an identical retry is refused identically. Point at the two things
          // that actually move it — a different provider, or the access grant the vendor gates
          // this content behind (e.g. OpenAI's Cyber program). Without this branch content_filter
          // fell through to the server_error hint below and told the user to "retry when it
          // recovers", which is exactly backwards. MEASURED live on codex/gpt-5.6-sol 08d seats.
          'the provider refused this request through its content filter; retrying will not help — ' +
          'run this step on a different CLI provider, or wait until the provider grants access for ' +
          'this kind of content'
        : 'the provider returned a server error (service unavailable); retry this task when it recovers';
  return `${PROVIDER_FATAL_HEADLINES[fatalClass]} — ${hint}.${detail}`;
}

// Keep the auth headline readable: the full CLI output stays on the
// invocation's rawOutput / stream_log for the terminal viewer, so the message
// only needs a short excerpt, not a multi-KB stdout dump.
function formatAuthDetail(existing: string | null): string {
  const trimmed = existing?.trim();
  if (!trimmed) return '';
  const capped = trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
  return ` (${capped})`;
}

/** Ollama inference (especially local, on weak hardware) can take many minutes
 *  per turn. Floor the invocation timeout for Ollama providers so a slow
 *  response isn't SIGKILLed mid-generation; non-Ollama providers keep their
 *  per-step timeout unchanged. */
async function resolveInvocationTimeoutMs(
  requested: number | undefined,
  provider: { name: CliProviderName } | null | undefined,
): Promise<number> {
  if (provider?.name !== 'ollama') return requested ?? DEFAULT_RUN_TIMEOUT_MS;
  const floor = await configService.getNumber(CONFIG_KEYS.OLLAMA_CLI_TIMEOUT_MS, 7_200_000);
  return Math.max(requested ?? DEFAULT_RUN_TIMEOUT_MS, floor);
}

/** A read-only bind of the task's OWN uploads dir into the sandbox, at the path the
 *  attachment prompt points to (`<SANDBOX_WORKDIR>/.haive/task-uploads/<taskId>`). Uploads
 *  live at the repo root under `.haive/` (git-excluded), so the worktree-only mount hides
 *  them — bind just this task's dir back in (never sibling tasks' uploads). Volume-mounted
 *  repos only: a bind (local) repo keeps its repo-root mount so uploads are already visible,
 *  and a repo-less task has none. Returns null when the task has no attachments (matching
 *  augmentPromptWithAttachments' gate) or the dir isn't present (skip rather than fail the
 *  docker mount). */
async function resolveTaskUploadsMount(
  db: Database,
  taskId: string,
  repoMount: DockerVolumeMount | null,
): Promise<DockerVolumeMount | null> {
  if (!repoMount?.subpath) return null;
  const rows = await db.query.taskAttachments.findMany({
    where: eq(schema.taskAttachments.taskId, taskId),
    columns: { id: true },
    limit: 1,
  });
  if (rows.length === 0) return null;
  const repoBase = repoMount.subpath.split('/').slice(0, 2).join('/');
  const uploadsRel = `.haive/task-uploads/${taskId}`;
  const uploadsSubpath = `${repoBase}/${uploadsRel}`;
  // Anchored on the repository root `repoBase` names, never on the uploads dir itself: that dir
  // is under `.haive/`, which the sandbox mounts read-write, so it is walked a component at a
  // time. Lenient — null folds absence and a refusal into the same "skip the mount" answer the
  // `catch` gave, and a LINKED uploads dir is no longer bound into the sandbox.
  const uploads = await lstatNoFollow(join(WORKER_REPO_STORAGE_ROOT, repoBase), uploadsRel);
  if (uploads?.kind !== 'directory') return null;
  return {
    source: repoMount.source,
    target: `${SANDBOX_WORKDIR}/.haive/task-uploads/${taskId}`,
    subpath: uploadsSubpath,
    readOnly: true,
  };
}

export async function executeByKind(
  db: Database,
  payload: CliExecJobPayload,
  deps: CliExecDeps,
  secrets: Record<string, string>,
): Promise<ExecutionOutcome> {
  let refs: ReturnType<typeof parseCommittedSnapshotRefs>;
  try {
    refs = parseCommittedSnapshotRefs(payload);
  } catch {
    throw new CommittedSnapshotError();
  }
  // Resolve and persist the ACTUAL hard budget when this queued job starts. Keeping it on the
  // invocation makes the live terminal truthful across retry escalation and provider-specific
  // floors; reading the step definition later would only reveal the current setting. The other
  // invocation kinds intentionally keep their existing semantics (requested budget or the
  // sandbox default), so the Ollama floor is limited to the two kinds that already applied it.
  const timeoutProvider =
    (payload.kind === 'cli' || payload.kind === 'agent_mining') && payload.cliProviderId
      ? await db.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.id, payload.cliProviderId),
          columns: { name: true },
        })
      : null;
  const timeoutMs = await resolveInvocationTimeoutMs(payload.timeoutMs, timeoutProvider);
  await db
    .update(schema.cliInvocations)
    .set({ timeoutMs })
    .where(eq(schema.cliInvocations.id, payload.invocationId));
  // Pass the resolved value through every execution path so the persisted denominator and the
  // timeout handed to the sandbox can never drift apart.
  payload = { ...payload, timeoutMs };

  // Isolate this invocation to ONE git worktree: mount it ALONE at the workdir root
  // (payload.worktreeSubpath for a DAG/merge sibling, else the task's feature worktree)
  // so the agent cannot reach the repo-root checkout or any sibling worktree. The
  // worktree IS the mount root, so the container workdir is SANDBOX_WORKDIR.
  const { repoMount, hasWorktree, hasRepo, workspaceKind, snapshots, baseMount } =
    await resolveInvocationRepoMount(db, payload.taskId, payload.worktreeRel, refs);
  if (workspaceKind !== 'snapshot') await ensureRepoMountWritable(repoMount);
  payload = {
    ...payload,
    toolProfile: snapshotToolProfile(workspaceKind === 'snapshot', payload.toolProfile),
  };
  const sandboxWorkdir = SANDBOX_WORKDIR;
  // Empty-file masks hiding deny-listed secret files from the agent (Tier 1,
  // untracked-only). Applied to every cli-exec kind; the app runtime mounts the
  // same repo volume WITHOUT these masks, so the running app still sees them.
  // The worktree gitfile mask rides the same mechanism but is an integrity control,
  // not a secrecy one — it is never gated by the secret-mask kill-switch. The
  // `#ddev-generated` masks are the same kind of control: they keep an agent from taking
  // over a file DDEV owns (and thereby freezing it against regeneration), which is how a
  // dropped `/phpstatus` alias made every later `ddev start` time out.
  //
  // ORDER IS PRECEDENCE. Two sources can select the same file — `.ddev/traefik/certs/
  // <project>.key` is both `#ddev-generated` and a `**/*.key` secret — and docker refuses
  // to start a container with two mounts on one target, so sandbox-runner keeps the FIRST
  // entry per path. Secret masks go first deliberately: their empty content hides the
  // bytes AND blocks writes, so it strictly dominates the ddev mask on a collision.
  // A worktree invocation gets the empty-file mask over its gitfile; one mounted at the
  // repository ROOT gets its real `.git` directory mounted back read-only. Same boundary, and the
  // two shapes are mutually exclusive by construction — see repoGitDataBoundary.
  const gitData =
    workspaceKind === 'snapshot'
      ? { mounts: [], masks: [] }
      : await repoGitDataBoundary(repoMount, { hasWorktree, hasRepo });
  const boundaryMounts = [
    ...gitData.mounts,
    ...(workspaceKind === 'snapshot'
      ? baseMount
        ? [baseMount]
        : []
      : await haiveDataBoundary(repoMount, { hasRepo })),
    ...(workspaceKind === 'snapshot'
      ? []
      : await worktreesBoundary(repoMount, { hasWorktree, hasRepo })),
  ];
  const maskFiles = [
    ...(await resolveSecretMasks(db, payload.taskId, repoMount, snapshots?.target.tracked)),
    ...(baseMount
      ? await resolveSecretMasks(db, payload.taskId, baseMount, snapshots?.base?.tracked)
      : []),
    ...gitData.masks,
    ...(await resolveDdevGeneratedMasks(db, payload.taskId, repoMount)),
  ];
  switch (payload.kind) {
    case 'cli':
    case 'agent_mining': {
      const { wrapperContent, sandboxImage, networkPolicy, egressDomains } =
        await loadProviderRuntimeConfig(db, payload.cliProviderId, payload.taskId);
      const providerRow = payload.cliProviderId
        ? await db.query.cliProviders.findFirst({
            where: eq(schema.cliProviders.id, payload.cliProviderId),
          })
        : null;
      let authMounts: DockerVolumeMount[] = [];
      if (providerRow && cliAdapterRegistry.has(providerRow.name)) {
        authMounts = await resolveAuthMounts(
          db,
          providerRow,
          payload.taskId,
          sandboxImage,
          payload.invocationId,
        );
      }
      // The task's own uploads dir (read-only) so the agent can read attachments the
      // prompt references — the worktree-only mount hides the repo-root .haive/ otherwise.
      const uploadsMount =
        workspaceKind === 'snapshot'
          ? null
          : await resolveTaskUploadsMount(db, payload.taskId, repoMount);
      if (uploadsMount) authMounts.push(uploadsMount);
      authMounts.push(...boundaryMounts);
      // A persona body pasted at DISPATCH is rechecked against the CURRENT masking policy before
      // anything starts: a deny rule or the switch can change while the job waits in the queue, and
      // a prompt cannot be unsent. Throws SecretMaskError, which handleCliExecJob already records on
      // the invocation and fails the step with. Placed before executeCliSpec so a refusal starts no
      // container and leaves no mount stub to clean up.
      await assertPastedPersonasStillAllowed(
        db,
        payload.taskId,
        repoMount,
        (payload.spec as CliCommandSpec).pastedPersonaPaths ?? [],
        snapshots?.target.tracked,
      );
      // Per-call agent isolation, decided at DISPATCH and carried on the spec — exec never reads the
      // switch, so a flip between the two cannot split this invocation's prompt from its mounts.
      // Appended to `authMounts` because that array already carries a non-auth entry (the uploads
      // mount) and `assertNoAuthVolumeNesting` checks only `kind: 'auth'` targets, so no new
      // parameter has to be threaded through executeCliSpec.
      const agentMasks =
        workspaceKind === 'snapshot'
          ? { mounts: [], records: [] }
          : await resolveAgentDefinitionMasks(
              db,
              payload.taskId,
              repoMount,
              payload.spec as CliCommandSpec,
            );
      authMounts.push(...agentMasks.mounts);
      // Filtered on a LOCAL binding, never on `maskFiles` itself: that array is built outside this
      // switch and the `subagent_sequential` case below consumes it unchanged, and the sub-agent
      // kinds are deliberately never isolated. A file mask under a masked directory cannot be
      // created — Docker has no mountpoint to make inside a read-only tmpfs — so keeping one would
      // fail the whole invocation, while the tmpfs already hides that subtree.
      const branchMaskFiles = dropMasksUnderAgentDirs(maskFiles, agentMasks.mounts);
      // Re-resolved HERE and not carried on the job: the dispatcher already resolved it at
      // ENQUEUE to write the prompt, but a runner can be recreated (new IP) between the two,
      // and an --add-host pointing at a dead address is worse than none. Same split, and the
      // same reason, as the chrome-devtools browser-url probe.
      const appReach = payload.taskId ? await resolveAppReach(db, payload.taskId) : null;
      // The step-summary pass declares `toolProfile: 'none'`, which is what its PROMPT was
      // built against, and that alone would skip the wiring and the pre-warm below. It is
      // excluded by PURPOSE as well because it must not take the `'none'` branch's other half:
      // that branch CLEARS a volume-backed config, and this invocation is unlinked from the
      // step machine, so by the time it runs the task has moved on and the file it would clear
      // belongs to the step now running. Skipping costs the recap nothing and saves a helper
      // container and an MCP boot per summarised step.
      const toolProfile = payload.toolProfile;
      const mcp =
        providerRow && payload.purpose !== 'step_summary'
          ? await resolveMcpExtraFiles(
              db,
              payload.taskId,
              providerRow.name as CliProviderName,
              sandboxWorkdir,
              sandboxImage,
              // Narrowed only when the STEP said so (report-only steps that cannot act on
              // a browser or a container). Never inferred from `kind`: the fan-out
              // machinery is shared by knowledge mining, the review personas and the
              // adversarial-QA agents, and forcing rag-only on all three gave 08d a live
              // app URL it had no browser to reach.
              toolProfile ?? 'full',
              hasWorktree,
              hasRepo,
              payload,
              workspaceKind,
              providerRow,
            )
          : { files: [], extraArgs: [] };
      // Pre-warm the shared npm cache for the MCP servers that are fetched from npm.
      // chrome-devtools-mcp's cold fetch (MEASURED 111-146s) outran the agent's ~50s
      // wait for its tools, so 08a silently fell back to static analysis while still
      // reporting a pass. Warm is ~4s. Best-effort and never fatal — a failure just
      // restores the old fetch-on-demand behaviour.
      //
      // The probe args are per-package because the warm RUNS the package, which is what
      // makes it detect an unusable cached tree rather than merely a failed download.
      // They are not interchangeable: `--version` is a real flag to chrome-devtools-mcp,
      // but server-filesystem reads its arguments as directories to serve and exits 1 on
      // `--version` even when perfectly healthy (MEASURED: "Cannot access directory
      // /haive/workdir/--version"). Probing it that way would purge a good tree on every
      // warm. `/tmp` is used because it always exists and is readable; the server prints
      // its banner, reads EOF on the absent stdin and exits 0 in ~1s.
      // Nothing to pre-warm when no server is wired.
      if (providerRow && sandboxImage && toolProfile !== 'none') {
        const surface = await resolveMcpSurface(db, payload.taskId, toolProfile === 'rag_only');
        if (surface.chromeDevtools.enabled) {
          await warmNpmPackage(
            sandboxImage,
            `chrome-devtools-mcp@${surface.chromeDevtools.version || 'latest'}`,
          );
        }
        // filesystem ships on every non-rag invocation but was only ever cached by
        // accident, which is how its tree ended up truncated and stayed that way.
        //
        // Gated on the SAME rule that decides what is emitted, not on a second copy of it. A
        // repo-less invocation wires no filesystem server — there is no tree to serve — and
        // warming it there is not merely wasted: with a cold cache and an unreachable registry
        // the helper can sit through two 240s attempts before the agent starts.
        if (
          emittedDefaultServerNames({
            hasRepo,
            // Only filesystem is queried here; git is never warmed from npm.
            hasGitDirectory: false,
            hasWorktree,
            ragOnly: toolProfile === 'rag_only',
          }).has('filesystem')
        ) {
          await warmNpmPackage(sandboxImage, '@modelcontextprotocol/server-filesystem', ['/tmp']);
        }
      }
      const statusUpdater = payload.taskStepId
        ? createStepStatusUpdater(db, payload.taskStepId, payload.invocationId)
        : undefined;
      try {
        // `return await`, not `return`: a bare return would settle the finally BEFORE the
        // invocation completes, and the cleanup would remove a mount stub mid-run.
        return await executeCliSpec(
          payload.spec as CliCommandSpec,
          deps,
          payload.timeoutMs,
          secrets,
          wrapperContent,
          sandboxImage,
          repoMount,
          sandboxWorkdir,
          networkPolicy,
          egressDomains,
          [...mcp.files, ...branchMaskFiles],
          authMounts,
          statusUpdater,
          payload.taskId ?? null,
          payload.invocationId ?? null,
          mcp.extraArgs,
          makeUsageSnapshotPersister(db, payload.invocationId),
          payload.softTimeout === true,
          appReach,
          payload.invocationId ? makeSteerableClearer(db, payload.invocationId) : undefined,
        );
      } finally {
        // Also covers the codex app-server fallback's recursive executeCliSpec, which runs INSIDE
        // the call above. Never throws — it logs and leaves the path — so it cannot mask a real
        // failure on the way out.
        await removeAgentMaskStubs(agentMasks.records);
      }
    }
    case 'subagent_sequential':
      return executeSubAgentSequential(
        db,
        payload,
        secrets,
        repoMount,
        sandboxWorkdir,
        maskFiles,
        boundaryMounts,
        hasWorktree,
        hasRepo,
        workspaceKind,
      );
    case 'subagent_native':
      return executeSubAgentNative(
        db,
        payload,
        deps,
        secrets,
        repoMount,
        sandboxWorkdir,
        maskFiles,
        boundaryMounts,
        hasWorktree,
        hasRepo,
        workspaceKind,
      );
    default:
      throw new Error(
        `unknown cli exec kind: ${(payload as { kind: CliExecInvocationKind }).kind}`,
      );
  }
}

/** The row stops claiming `steerable` once its run can no longer take a steer — a codex app-server
 *  run that fell back to `codex exec`. The api refuses a steer for such a row, and a viewer that
 *  reconnects is told the same by its `connected` frame. */
function makeSteerableClearer(db: Database, invocationId: string): () => Promise<void> {
  return async () => {
    await db
      .update(schema.cliInvocations)
      .set({ steerable: false })
      .where(eq(schema.cliInvocations.id, invocationId));
  };
}

/** A wrapper's own key stored as a secret, aliased onto the claude binary's token: the adapter's
 *  alias runs before secrets merge. Ollama fills only a missing or placeholder token; `alias` wins. */
export function aliasSecretTokens(
  env: Record<string, string>,
  secrets: Record<string, string>,
  alias?: string,
): void {
  if (env.OLLAMA_API_KEY && (!env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN === 'ollama')) {
    env.ANTHROPIC_AUTH_TOKEN = env.OLLAMA_API_KEY;
    env.ANTHROPIC_API_KEY = env.OLLAMA_API_KEY;
  }
  const token = alias === undefined ? undefined : secrets[alias];
  if (token) {
    env.ANTHROPIC_AUTH_TOKEN = token;
    env.ANTHROPIC_API_KEY = token;
  }
}

export async function executeCliSpec(
  spec: CliCommandSpec,
  deps: CliExecDeps,
  timeoutMs?: number,
  secrets: Record<string, string> = {},
  wrapperContent: string | null = null,
  sandboxImage: string | null = null,
  repoMount: DockerVolumeMount | null = null,
  sandboxWorkdir: string = SANDBOX_WORKDIR,
  networkPolicy: CliNetworkPolicy | null = null,
  egressDomains: string[] = [],
  extraFiles: SandboxExtraFile[] = [],
  authMounts: DockerVolumeMount[] = [],
  statusCallback?: (message: string) => void,
  taskId: string | null = null,
  invocationId: string | null = null,
  mcpExtraArgs: string[] = [],
  onUsageSnapshot?: (usage: CliTokenUsage | null) => void,
  softTimeout = false,
  /** How this sandbox reaches the task's running app. Trailing with a null default so the
   *  callers that never had a runtime in view (the `--version` auth probe, the test
   *  fixtures) keep compiling unchanged. */
  appReach: AppReach | null = null,
  /** Called when a steerable run stops being steerable part-way — a codex app-server run that fell
   *  back to `codex exec` in this invocation — so the caller can stop the row claiming it. Trailing
   *  and optional for the same reason as `appReach`. */
  onSteeringUnavailable?: () => Promise<void>,
): Promise<ExecutionOutcome> {
  // App-server reads its turn BEFORE the spawner runs, so validate its prompt here too.
  const checked = await recheckInvocationToolchain(
    spec,
    sandboxImage,
    invocationId,
    undefined,
    wrapperContent,
    secrets,
  );
  spec = checked.spec;
  sandboxImage = checked.image;
  const mergedSpec: CliCommandSpec = {
    ...spec,
    args: mcpExtraArgs.length > 0 ? [...spec.args, ...mcpExtraArgs] : spec.args,
    env: { ...spec.env, ...secrets },
  };
  aliasSecretTokens(mergedSpec.env, secrets, spec.secretTokenAlias);
  // Global opt-in: when prompt-caching-1h is ON, ask the claude binary to use the
  // 1-hour cache TTL (default 5-min on API-key/Bedrock; subscription is already 1h).
  // Gated on the claude-family stream-json output so codex/gemini are untouched;
  // harmless on non-Anthropic claude-family backends (zai/ollama ignore the flag).
  if (
    mergedSpec.outputFormat === 'claude-stream-json' &&
    (await configService.getBoolean(CONFIG_KEYS.PROMPT_CACHING_1H, false))
  ) {
    mergedSpec.env.ENABLE_PROMPT_CACHING_1H = '1';
  }
  // ripgrep reads a config ONLY from this variable, never from a `.ripgreprc` in the
  // working directory, so without it the file 01_5-ripgrep-config generates is inert and
  // every type-scoped search silently misses the extensions it exists to add. Set only
  // when the file is really there — a path to a missing one makes ripgrep warn on every
  // invocation. See resolveRipgrepConfigEnv.
  Object.assign(mergedSpec.env, await resolveRipgrepConfigEnv(repoMount, sandboxWorkdir));
  const spawner: CliSpawner = createSandboxSpawner(
    wrapperContent,
    sandboxImage,
    repoMount,
    sandboxWorkdir,
    networkPolicy,
    egressDomains,
    extraFiles,
    authMounts,
    taskId,
    invocationId,
    [],
    appReach,
    async (preparedSpec) => {
      const headerText = formatCliHeader(preparedSpec, sandboxWorkdir);
      if (invocationId) await publishCliChunk(invocationId, 'stdout', headerText);
      streamBuf.push(headerText);
    },
  );

  // Capture exactly what the live WS viewer sees (header + every stdout/
  // stderr chunk) into a buffer so we can persist it to cli_invocations.
  // stream_log for historical replay. The spawner's wrapStreamCallback
  // publishes to Redis AND invokes our tees here, so the buffer matches
  // the bytes the user saw.
  // Bounded: a single codex `exec --json` run can inline tens of MB of MCP tool
  // results here. The collectors and the live Redis publish are fed separately, so
  // the bound only trims the persisted replay. See stream-log-buffer.ts.
  const streamBuf = createStreamLogBuffer();
  // The Clean tab's own transcript: the model's prose turns with each steer at the position
  // it was injected. Fed from the same two callbacks that publish the `text` and `steer`
  // frames, so what a viewer watches live and what it replays cannot drift apart.
  const cleanBuf = createCleanTranscriptBuffer();
  // What this run USES, tallied by whichever collector parses its stream and persisted beside
  // tokenUsage and modelIdentity. Keyed on the MOUNT ROOT rather than `sandboxWorkdir`: a
  // worktree run's cwd sits under `.haive/worktrees/`, and an absolute repo-root path the agent
  // opens must still classify as the repository's own file.
  const toolUsage = createToolUsageTally({ workdir: SANDBOX_WORKDIR });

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
  const onProseText = (text: string) => {
    cleanBuf.pushModel(text);
    if (invocationId) void publishCliChunk(invocationId, 'text', text);
  };
  // codex's app-server speaks JSON-RPC on the CLI's own stdin and stdout, so one session both drives
  // the turn and parses its output. Built before the steer forwarder, which delivers steers through
  // it; `steer` is read lazily for the same reason.
  const appServerTurn = outputFormat === 'codex-app-server' ? mergedSpec.codexAppServer : undefined;
  const appServer: CodexAppServerSession | null = appServerTurn
    ? createCodexAppServerSession({
        prompt: appServerTurn.prompt,
        model: appServerTurn.model,
        effort: appServerTurn.effort,
        toolUsage,
        onText: onProseText,
        // The turn is the whole invocation: latch the forwarder, which ends stdin after its grace,
        // and the app-server exits on EOF.
        onTurnCompleted: () => steer?.onResult(),
        onSteerConsumed: (steerId) => {
          cleanBuf.markConsumed(steerId);
          if (invocationId) void publishCliSteerConsumed(invocationId, steerId);
        },
        onSteerRejected: (steerId, detail) =>
          log.warn(
            { invocationId, steerId, detail },
            'codex app-server refused a steer; it stays unapplied',
          ),
      })
    : null;
  // Mid-run steering: for a steerable invocation, subscribe a dedicated Redis
  // connection to this invocation's steer channel and forward each message to
  // the CLI's stdin. The collector's onResult latches the forwarder closed (end
  // stdin so the CLI exits after its turn). See steer-forwarder.ts.
  const steerable = mergedSpec.steerable === true && !!invocationId;
  let steer: SteerForwarder | null = null;
  // Drains the tracker at each tool-call boundary and publishes a consumed frame
  // per steer. Defined only for a steerable invocation; passed to the collector.
  let onSteerBoundary: (() => void) | undefined;
  if (steerable && invocationId) {
    const channel = `${STEER_IN_CHANNEL_PREFIX}${invocationId}`;
    // A subscriber connection is mode-locked — duplicate the shared client
    // rather than reuse it (Hole E). Subscribe BEFORE the spawner starts so an
    // instantly-published steer isn't missed.
    const sub: Redis = getPatientRedis().duplicate();
    // The forwarder records each written steer; the boundary callback (fed to
    // the collector below) reports them consumed when Claude drains the queue.
    const tracker = createSteerTracker();
    const echo = createSteerEcho({ invocationId, clean: cleanBuf, raw: streamBuf });
    steer = createSteerForwarder({
      subscriber: sub,
      steerFlag: mergedSpec.steerFlag === true,
      deliver: appServer ? (s) => appServer.steer(s) : undefined,
      // Tracking stays first and unconditional — a system wind-down must still be reported
      // consumed exactly as it is today. The echo is what filters it out of the transcript.
      onWritten: (s) => {
        tracker.recordWritten(s);
        echo(s);
      },
    });
    onSteerBoundary = () => {
      for (const s of tracker.drainConsumed()) {
        cleanBuf.markConsumed(s.id);
        void publishCliSteerConsumed(invocationId, s.id);
      }
    };
    await sub.subscribe(channel);
  }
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
      ? await scheduleSoftTimeout(invocationId, timeoutMs)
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
  const onRetry = invocationId
    ? (info: StreamRetryInfo) => {
        void publishCliRetry(invocationId, info);
      }
    : undefined;
  const onRetryResolved = invocationId
    ? () => {
        void publishCliRetryResolved(invocationId);
      }
    : undefined;

  const collector = createStreamJsonCollector(
    statusCallback,
    onProseText,
    steer ? steer.onResult : undefined,
    onSteerBoundary,
    onRetry,
    onRetryResolved,
    toolUsage,
    undefined,
    { provider: mergedSpec.streamJsonProvider, onTurnEnd: steer?.onResult },
  );
  // codex and antigravity both speak line-delimited JSON and expose the same
  // collector shape, so they share the branch below. The only per-provider
  // difference is the wording when a stream carries no answer.
  const codexCollector =
    outputFormat === 'codex-jsonl' ? createCodexJsonlCollector(onProseText, toolUsage) : null;
  const jsonlCollector =
    codexCollector ??
    (outputFormat === 'antigravity-stream-json'
      ? createAntigravityStreamCollector(onProseText)
      : null);
  const jsonlCliName = outputFormat === 'antigravity-stream-json' ? 'antigravity' : 'codex';

  // While the CLI streams, persist a running token-usage snapshot on a throttle
  // so the task page + terminal polls show a live, growing count before the
  // invocation completes. getTokenUsage() returns the running total mid-stream;
  // we skip when it hasn't changed. Cleared before returning (incl. on throw);
  // the final authoritative tokenUsage is written on completion (handlers.ts).
  let usageTimer: ReturnType<typeof setInterval> | null = null;
  if (onUsageSnapshot) {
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
      onUsageSnapshot(usage);
    }, RUNNING_USAGE_INTERVAL_MS);
  }

  // An app-server that never reaches an accepted turn is abandoned, so the invocation re-runs on
  // `codex exec` instead of waiting out its whole budget. A no-op once the turn is accepted.
  const handshakeAbort = appServer ? new AbortController() : null;
  const handshakeTimer = appServer
    ? setTimeout(() => {
        if (appServer.isTurnAccepted()) return;
        appServer.abortHandshake(
          'handshake_timeout',
          `no accepted turn within ${Math.round(CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS / 60_000)} min`,
        );
        handshakeAbort?.abort();
      }, CODEX_APP_SERVER_HANDSHAKE_TIMEOUT_MS)
    : null;
  const spawnStartedAt = Date.now();

  let result: CliExecutionResult;
  try {
    result = await spawner(mergedSpec, {
      timeoutMs,
      onStdoutChunk: (chunk: string) => {
        streamBuf.push(chunk);
        if (appServer) appServer.onChunk(chunk);
        else if (jsonlCollector) jsonlCollector.onChunk(chunk);
        else collector.onChunk(chunk);
      },
      onStderrChunk: (chunk: string) => {
        streamBuf.push(chunk);
      },
      onStdinWritable:
        appServer || steer
          ? (writable: NodeJS.WritableStream) => {
              appServer?.attach(writable);
              steer?.captureWritable(writable);
            }
          : undefined,
      ...(handshakeAbort ? { signal: handshakeAbort.signal } : {}),
    });
  } finally {
    if (usageTimer) clearInterval(usageTimer);
    if (softTimeoutTimer) clearTimeout(softTimeoutTimer);
    if (handshakeTimer) clearTimeout(handshakeTimer);
    if (steer) steer.teardown();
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
  void deps;

  // Which model actually answered. Built from whichever channel this CLI speaks and
  // attached to every return branch beside tokenUsage — same parse of the same
  // output, so nothing extra is spawned, prompted or billed to collect it. The
  // spec-derived value is the fallback for CLIs whose output names no model at all
  // (codex names it only in its own argv; amp not at all).
  const specRequestedModel = requestedFromSpec(mergedSpec);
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
        TERMINATION_EXIT_CODES.has(result.exitCode) ||
        isCliPreemptionFailure({ errorMessage: result.error ?? null }));
    // A container Docker never started says nothing about codex either — the probe reads that exit
    // the same way — so a daemon hiccup cannot cost the task its steering.
    const containerNeverStarted = result.exitCode === DOCKER_RUN_FAILED_EXIT;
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
    if (failure && fallbackSpec) {
      const notice = `\r\n\x1b[33m[codex app-server unavailable at ${failure.stage}: ${failure.detail ?? 'no detail'} — re-running on codex exec]\x1b[0m\r\n`;
      log.warn(
        { invocationId, stage: failure.stage, detail: failure.detail },
        'codex app-server could not accept the turn; re-running the invocation on codex exec',
      );
      if (invocationId) await publishCliChunk(invocationId, 'stdout', notice);
      // What follows is `codex exec`, which cannot take a steer. Say so before it starts: the api
      // then refuses one, and an open terminal drops its steer box instead of accepting text that
      // nothing will read.
      if (mergedSpec.steerable === true) {
        try {
          await onSteeringUnavailable?.();
        } catch (err) {
          log.warn({ err, invocationId }, 'could not mark the invocation unsteerable');
        }
        await publishCliSteerable(invocationId, false);
      }
      const remainingMs =
        timeoutMs === undefined
          ? undefined
          : Math.max(timeoutMs - (Date.now() - spawnStartedAt), 60_000);
      const fallback = await executeCliSpec(
        fallbackSpec,
        deps,
        remainingMs,
        secrets,
        wrapperContent,
        sandboxImage,
        repoMount,
        sandboxWorkdir,
        networkPolicy,
        egressDomains,
        extraFiles,
        authMounts,
        statusCallback,
        taskId,
        invocationId,
        mcpExtraArgs,
        onUsageSnapshot,
        false,
        appReach,
      );
      // `toolUsage` rides the spread: the app-server run did no work before it was abandoned,
      // so the exec run's tally is the whole truth about what this invocation used.
      return {
        ...fallback,
        streamLog: `${streamLog}${notice}${fallback.streamLog ?? ''}`,
        codexAppServer: { failure, binaryVersion: appServer.getBinaryVersion() },
      };
    }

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

  if (jsonlCollector && jsonlCollector.isJsonl()) {
    const jsonlText = jsonlCollector.getResult();
    const tokenUsage = withAutoCompactWindow(jsonlCollector.getTokenUsage(), mergedSpec);
    // A failed codex turn is judged by its own event, and only on a failing exit: a run Haive
    // killed has no turn.failed, and an exit 0 keeps the answer it printed.
    const turnFailure = result.exitCode === 0 ? null : (codexCollector?.getTurnFailure() ?? null);
    const outputLimitMessage = isCodexOutputLimitMessage(turnFailure)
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
        requestUsage: codexCollector?.getRequestUsage(specRequestedModel) ?? unknownRequestUsage(),
        // codex names no model on any typed event (verified against a complete
        // successful run), so it carries the argv value only, served null.
        // antigravity's init event names none either; its --log-file is the one
        // place it does. `capturedLog` is set by that adapter alone, so both of
        // these are no-ops on the codex path.
        modelIdentity: modelIdentityFrom({ antigravityLog: result.capturedLog ?? null }),
        // codex: the tally over its completed items; antigravity: `none`, unmeasured for tools.
        toolUsage: jsonlCollector.getToolUsage(),
        ...persisted,
        providerDiagnosticLog: result.capturedLog ?? undefined,
      };
    }
    // JSONL stream without an agent message, or a failed turn: partial usage is still recorded
    // and neither the raw JSONL nor a partial reply (it stays in the Raw stream) is an answer.
    return {
      exitCode: result.exitCode,
      rawOutput: proseForClean('', result.stdout),
      parsedOutput: null,
      errorMessage:
        result.error ??
        outputLimitMessage ??
        formatCliErrorMessage(result.exitCode, result.stderr, result.stdout, undefined) ??
        jsonlCollector.getNoResultReason() ??
        `${jsonlCliName} emitted no agent message`,
      tokenUsage,
      requestUsage: codexCollector?.getRequestUsage(specRequestedModel) ?? unknownRequestUsage(),
      modelIdentity: modelIdentityFrom({ antigravityLog: result.capturedLog ?? null }),
      toolUsage: jsonlCollector.getToolUsage(),
      ...persisted,
      cleanTranscript: withoutModelProse(persisted.cleanTranscript),
      providerErrorScan,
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
    // Gemini JSON mode wraps the answer: {response, stats}. Unwrap so the
    // step parsers see the model's text; extraction failure (older binary,
    // ignored flag, crash output) falls through to the legacy plain return.
    const extracted = extractGeminiJsonOutput(result.stdout);
    if (extracted) {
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
      antigravityLog: result.capturedLog ?? null,
    }),
    // Both stream-json branches returned above, so the collector saw zero events here.
    toolUsage: unobservedToolUsage('stream'),
    ...persisted,
    providerErrorScan,
    providerDiagnosticLog: result.capturedLog ?? undefined,
  };
}

/**
 * Build a user-facing error message for a CLI invocation.
 *
 * Surfaces content in priority order: spawn error (timeout, crash) → stderr tail
 * → stdout tail. Stdout fallback catches cases where CLIs like Claude Code or
 * Z.AI emit the API error on stdout (e.g. "API Error: {...code:500}") and exit
 * non-zero with empty stderr.
 */
export function formatCliErrorMessage(
  exitCode: number | null,
  stderr: string,
  stdout: string,
  spawnError: string | undefined,
): string | null {
  if (spawnError) return spawnError;
  if (exitCode === 0) return null;
  const stderrTail = stripBenignCliNoise(stderr);
  if (stderrTail.length > 0) return stderrTail.slice(-2000);
  const stdoutTail = stripBenignCliNoise(stdout);
  if (stdoutTail.length > 0) return stdoutTail.slice(-2000);
  return `cli exited with code ${exitCode ?? 'unknown'}`;
}

// CLIs print benign advisories that are NOT failure causes but were becoming the
// surfaced error (each was the stderr/stdout tail and masked the real message):
//  - claude-code, when its `.claude.json` seed is absent ("Claude configuration
//    file not found … A backup file exists … restore by running: cp …"); it then
//    continues with a fallback.
//  - codex, "Reading additional input from stdin..." — printed while it keeps
//    stdin open for steering; the real error (e.g. "You've hit your usage limit")
//    lands on the other stream / later in the same one.
// Strip these lines so the genuine error — or the stdout fallback — surfaces. The
// full text stays in rawOutput/streamLog. The advisory strings are volatile
// upstream wording: if reworded we simply stop stripping (show it), never crash.
const BENIGN_CLI_NOISE_LINE =
  /^(Claude configuration file not found at:|A backup file exists at:|You can manually restore it by running:|Reading additional input from stdin)/;

// The claude binary also logs STRUCTURED diagnostics to stderr for its own internal
// side queries — conversation titling, and similar background calls:
//
//   [claude-code:unrecognized_model] {"model":"…","query_source":"generate_session_title"}
//
// These are NOT the run's outcome. The binary emits them and carries on: the line
// above appears BEFORE the session `init` event, and the session then starts fine.
// But stderr outranks stdout in formatCliErrorMessage, so one of these would become
// the surfaced error and bury the real failure sitting in the stream-json result —
// observed exactly that on an OpenRouter task, where the step reported
// `unrecognized_model … generate_session_title` while the actual cause was a 400 on
// the main request. The wrong sentence sent the diagnosis in the wrong direction.
//
// Keyed on the STRUCTURE, not the wording: a bracketed `[tag:class]` prefix followed
// by a JSON object carrying `query_source`, which is what marks the line as being
// about an internal sub-query rather than the invocation. If the binary reworks this
// format we simply stop stripping (the line shows again) — never a crash, and the
// full text always remains in rawOutput/streamLog either way.
const CLI_SIDE_QUERY_DIAGNOSTIC_LINE = /^\[[a-z0-9-]+:[a-z0-9_]+\]\s*\{.*"query_source"\s*:/i;

function stripBenignCliNoise(text: string): string {
  return text
    .split('\n')
    .filter(
      (line) =>
        !BENIGN_CLI_NOISE_LINE.test(line.trim()) &&
        !CLI_SIDE_QUERY_DIAGNOSTIC_LINE.test(line.trim()),
    )
    .join('\n')
    .trim();
}

export function quoteArg(arg: string): string {
  // Pretty-print quoting for the terminal viewer. Output stays a valid
  // shell-quoted token (copy-paste works) but prefers whichever quote style
  // keeps the body readable:
  //   - no special chars     -> bare
  //   - has `'` only         -> double-quoted (apostrophe doesn't need escape)
  //   - everything else      -> single-quoted (no inner escaping needed at all)
  // The previous version always used POSIX `'\''` close-reopen escapes which
  // are technically correct but visually noisy when the prompt body has
  // English contractions ("don't", "it's").
  if (arg === '' || /[\s"'`$\\!<>|&;()[\]*?#~]/.test(arg)) {
    if (arg.includes("'") && !/[`$\\]/.test(arg)) {
      // Safe to use double quotes: only `"`, `\`, `$`, backtick require
      // escaping inside `"..."`, and we just confirmed none of `$ \\ \``
      // appear. Escape any literal `"` so the wrapping quotes stay matched.
      return `"${arg.replace(/"/g, '\\"')}"`;
    }
    // Single-quoted form. If the arg ALSO contains `'`, fall back to the
    // POSIX close-escape-reopen idiom — uglier but still copy-pasteable.
    return `'${arg.replace(/'/g, `'\\''`)}'`;
  }
  return arg;
}

export function formatCliHeader(spec: CliCommandSpec, workdir: string): string {
  // Echo the full untruncated invocation. Long prompts (a couple of KB
  // including system-prompt payloads) wrap in xterm but stay in scrollback,
  // which is the observability win — being able to copy-paste the exact
  // command is more valuable than keeping the header to a single line.
  const parts = [spec.command, ...spec.args.map(quoteArg)];
  const cmdLine = parts.join(' ');
  // ANSI: dim grey for metadata, cyan `$` prompt, default for the command.
  // \r\n keeps xterm aligned across line endings.
  let header = `\x1b[2m# workdir: ${workdir}\x1b[0m\r\n` + `\x1b[36m$\x1b[0m ${cmdLine}\r\n`;
  // Steering mode feeds the prompt on stdin (NDJSON), so the command line above
  // omits it — surface it on its own line so the viewer still shows what was
  // asked.
  if (spec.stdinInitial) {
    const promptText = extractStdinPromptText(spec.stdinInitial);
    if (promptText) header += `\x1b[2m# stdin prompt: ${promptText}\x1b[0m\r\n`;
  }
  // codex's app-server takes its prompt in a JSON-RPC request, so the command line omits it too.
  if (spec.codexAppServer) {
    header += `\x1b[2m# turn prompt: ${spec.codexAppServer.prompt}\x1b[0m\r\n`;
  }
  return header;
}

/** Pull the human prompt text out of a steering stdinInitial NDJSON line for the
 *  terminal header. Returns '' if it isn't the expected user-message shape. */
function extractStdinPromptText(stdinInitial: string): string {
  try {
    const obj = JSON.parse(stdinInitial.trim()) as {
      message?: { content?: Array<{ type?: string; text?: string }> };
    };
    const blocks = obj.message?.content ?? [];
    return blocks.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('');
  } catch {
    return '';
  }
}

/** Delay before the wind-down fires, or null when it must not fire at all.
 *
 *  Null at percent <= 0 (the wind-down would land before the CLI has read anything)
 *  and at percent >= 100 (it would land after the SIGKILL). A non-integer or NaN
 *  percent cannot reach here: configService.getNumber parses with parseInt and falls
 *  back to the default. A zero or negative budget has no room for a wind-down. */
export function softTimeoutDelayMs(timeoutMs: number, percent: number): number | null {
  if (percent <= 0 || percent >= 100 || timeoutMs <= 0) return null;
  const delay = Math.floor((timeoutMs * percent) / 100);
  return delay > 0 ? delay : null;
}

/** Arm the wind-down for a steerable invocation. Returns the timer so the caller can
 *  clear it once the CLI exits, or null when the soft timeout is off / mistuned.
 *  Best-effort: a config or publish failure must never fail the invocation. */
async function scheduleSoftTimeout(
  invocationId: string,
  timeoutMs: number | undefined,
): Promise<ReturnType<typeof setTimeout> | null> {
  let enabled: boolean;
  let percent: number;
  try {
    enabled = await configService.getBoolean(CONFIG_KEYS.CLI_SOFT_TIMEOUT_ENABLED, true);
    percent = await configService.getNumber(CONFIG_KEYS.CLI_SOFT_TIMEOUT_PERCENT, 80);
  } catch {
    return null;
  }
  if (!enabled) return null;
  // An invocation that named no timeout still gets one: the runner's default, which it
  // will SIGKILL on. Wind down against that, not against a step's absent number.
  const budgetMs = timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const delayMs = softTimeoutDelayMs(budgetMs, percent);
  if (delayMs === null) {
    log.warn({ invocationId, percent, budgetMs }, 'soft timeout skipped: percent out of range');
    return null;
  }
  return setTimeout(() => {
    // Whole body guarded: getRedis() THROWS when redis is uninitialized, and it throws
    // synchronously, before .publish() can attach a .catch(). An uncaught throw inside
    // a timer callback takes down the worker process, and a missed wind-down is a lost
    // review, not a lost worker.
    try {
      // id '' marks it as not a user steer. publishCliSteerConsumed drops an empty
      // steerId, so the wind-down never ticks a row in the user's steer list.
      const payload = JSON.stringify({ id: '', system: true, text: CLI_SOFT_TIMEOUT_WIND_DOWN });
      void getRedis()
        .publish(`${STEER_IN_CHANNEL_PREFIX}${invocationId}`, payload)
        .then(() => log.info({ invocationId, delayMs, percent }, 'soft timeout: wind-down sent'))
        .catch((err: unknown) => log.warn({ err, invocationId }, 'soft timeout publish failed'));
    } catch (err) {
      log.warn({ err, invocationId }, 'soft timeout publish failed');
    }
  }, delayMs);
}

export function createSandboxSpawner(
  wrapperContent: string | null | undefined,
  sandboxImage: string | null = null,
  repoMount: DockerVolumeMount | null = null,
  sandboxWorkdir: string = SANDBOX_WORKDIR,
  networkPolicy: CliNetworkPolicy | null = null,
  egressDomains: string[] = [],
  extraFiles: SandboxExtraFile[] = [],
  authMounts: DockerVolumeMount[] = [],
  taskId: string | null = null,
  invocationId: string | null = null,
  mcpExtraArgs: string[] = [],
  /** How this sandbox reaches the task's running app: contributes the DDEV CA mount, the
   *  `--add-host` entries the app's hostname needs, and the proxy bypass for it. */
  appReach: AppReach | null = null,
  /** Emit the actual argv after all last-spawn policies, before any CLI output. */
  onPreparedSpec?: (spec: CliCommandSpec) => Promise<void>,
): CliSpawner {
  return async (spec, opts: SpawnOptions = {}): Promise<CliExecutionResult> => {
    // The actual image can have changed while queued. Recheck at the last spawn seam,
    // then use its immutable ID for this launch, never the mutable tag just inspected.
    const checked = await recheckInvocationToolchain(
      spec,
      sandboxImage,
      invocationId,
      undefined,
      wrapperContent,
    );
    spec = checked.spec;
    const executionImage = checked.image;
    if (spec.planSnapshot) {
      if (!taskId || !invocationId) throw new Error('Plan snapshot requires an owned invocation.');
      const db = getDb();
      const [invocation] = await db
        .select({ taskId: schema.cliInvocations.taskId })
        .from(schema.cliInvocations)
        .where(eq(schema.cliInvocations.id, invocationId))
        .limit(1);
      if (!invocation || invocation.taskId !== taskId)
        throw new Error('Plan snapshot invocation owner is unavailable.');
      const [task] = await db
        .select({ userId: schema.tasks.userId, repositoryId: schema.tasks.repositoryId })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId))
        .limit(1);
      if (!task) throw new Error('Plan snapshot task owner is unavailable.');
      const owner = { ...task, taskId, invocationId };
      assertSnapshotOwner(spec.planSnapshot, owner);
    }
    const allMounts: DockerVolumeMount[] = [...authMounts];
    if (repoMount) allMounts.push(repoMount);
    if (appReach) allMounts.push(...appReach.mounts);
    // Shared npm cache: the sandbox is --rm, so without this every `npx`-launched MCP
    // server re-downloads on every invocation. See sandbox/npm-cache.ts for what that
    // silently cost browser verification.
    // The mount is read-only; the prelude seeds this invocation's private copy.
    allMounts.push(npmCacheMount());
    // Repo customizations a CLI reads only from its home (agy), from this invocation's own tree.
    // `maskAgentDefinitions` drops the AGENT mirror for an isolated run and keeps the skills one —
    // the rule lives in resolveRepoMirrors so it is tested against the same fixtures as the mirrors
    // themselves rather than only at this call site.
    const mirrors = await resolveRepoMirrors(spec.repoMirrors, repoMount, undefined, {
      maskAgentDefinitions: spec.maskAgentDefinitions === true,
    });
    allMounts.push(...mirrors.mounts);
    const runnerOptions: Parameters<typeof runInSandbox>[1] = { workdir: sandboxWorkdir };
    if (executionImage) runnerOptions.image = executionImage;
    if (allMounts.length > 0) runnerOptions.extraMounts = allMounts;
    if (networkPolicy) runnerOptions.networkPolicy = networkPolicy;
    if (egressDomains.length > 0) runnerOptions.egressDomains = egressDomains;
    if (taskId) runnerOptions.taskId = taskId;
    // Lets the preemption sweeper kill exactly this run instead of the task's whole fan-out.
    if (invocationId) runnerOptions.invocationId = invocationId;
    if (appReach && appReach.addHosts.length > 0) runnerOptions.addHosts = appReach.addHosts;
    if (appReach && appReach.noProxyHosts.length > 0) {
      runnerOptions.noProxyHosts = appReach.noProxyHosts;
    }
    const policy = await protectClaudeProjectSettings(
      getDb,
      taskId,
      repoMount,
      sandboxWorkdir,
      isClaudeFamilySpec(spec),
      mcpExtraArgs.length > 0 ? [...spec.args, ...mcpExtraArgs] : spec.args,
      executionImage,
      {
        finalEnv: finalSandboxEnvironmentNames({
          ...NPM_CACHE_ENV,
          ...(appReach?.env ?? {}),
          ...spec.env,
        }),
        invocationId,
        snapshot: Boolean(spec.planSnapshot),
      },
    );
    const geminiPolicy = await protectGeminiProjectSettings(
      getDb,
      taskId,
      repoMount,
      sandboxWorkdir,
      spec,
      executionImage,
      authMounts,
      invocationId,
      {
        finalEnv: finalSandboxEnvironmentNames({
          ...NPM_CACHE_ENV,
          ...(appReach?.env ?? {}),
          ...spec.env,
        }),
        snapshot: Boolean(spec.planSnapshot),
      },
    );
    if (geminiPolicy.image) runnerOptions.image = geminiPolicy.image;
    if (policy.image) runnerOptions.image = policy.image;
    const finalArgs = policy.args;
    // Header observers receive the queued environment, never ephemeral repository endpoint values.
    await onPreparedSpec?.({ ...spec, args: finalArgs });
    const forward = appReach?.loopbackForward
      ? loopbackForwardSetup(appReach.loopbackForward)
      : null;
    // A Retry or a Stop kills the task's sandboxes once, and this one may not exist yet then. It is
    // read again right before the container starts, and once it first speaks, when it surely runs.
    const superseded = invocationId ? watchSupersededRun(invocationId) : null;
    const signal =
      superseded && opts.signal
        ? AbortSignal.any([opts.signal, superseded.signal])
        : (superseded?.signal ?? opts.signal);
    let spoke = false;
    const firstSpeech =
      (onChunk?: (chunk: string) => void) =>
      (chunk: string): void => {
        if (!spoke) {
          spoke = true;
          void superseded?.poll();
        }
        onChunk?.(chunk);
      };
    const result = await runInSandbox(
      {
        command: spec.command,
        planSnapshot: spec.planSnapshot,
        args: finalArgs,
        // appReach's CA vars go BEFORE spec.env so a provider that sets its own bundle wins.
        env: { ...NPM_CACHE_ENV, ...(appReach?.env ?? {}), ...geminiPolicy.env },
        ...(geminiPolicy.privateEnvNames ? { privateEnvNames: geminiPolicy.privateEnvNames } : {}),
        wrapperContent: wrapperContent ?? undefined,
        prelude: NPM_CACHE_SEED_PRELUDE + (forward ? forward.prefix : ''),
        // The adapter's config files and a prompt too large for argv (both grok), and
        // its mirrored agent files (agy), are appended to whatever masking already
        // contributed rather than replacing it — the mask list is a security control
        // and must not be displaced by an unrelated feature, and the runner keeps the
        // FIRST claim on a container path.
        extraFiles: (() => {
          const all = [
            ...policy.files,
            ...geminiPolicy.files,
            ...extraFiles,
            ...(forward ? [forward.file] : []),
            ...(spec.configFiles ?? []),
            ...mirrors.files,
            ...(spec.promptFile ? [spec.promptFile] : []),
          ];
          return all.length > 0 ? all : undefined;
        })(),
        timeoutMs: opts.timeoutMs,
        onStdoutChunk: wrapStreamCallback(invocationId, 'stdout', firstSpeech(opts.onStdoutChunk)),
        onStderrChunk: wrapStreamCallback(invocationId, 'stderr', firstSpeech(opts.onStderrChunk)),
        signal,
        ...(superseded ? { beforeRun: async () => !(await superseded.poll()) } : {}),
        ...(taskId && invocationId
          ? {
              createFence: async (create) => {
                const created = await createUnlessSuperseded(
                  getDb(),
                  { taskId, invocationId },
                  create,
                );
                if (!created) await superseded?.poll();
                return created;
              },
            }
          : {}),
        interactive: spec.steerable === true,
        stdinInitial: spec.stdinInitial,
        stdinPrompt: spec.stdinPrompt,
        onStdinWritable: opts.onStdinWritable,
        // Set only by the antigravity adapter — recover agy's own log file (where it
        // reports provider-fatal errors while exiting 0) out of the --rm sandbox.
        captureDir: spec.captureFile,
      },
      runnerOptions,
    ).finally(() => superseded?.stop());
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      // A budget SIGKILL leaves exitCode null / 137 and NO spawn error, which reads
      // downstream exactly like a cancel or a worker-restart orphan — yet only this case
      // must come back with a bigger budget. Stamp the headline here, the one place where
      // "we killed it because time ran out" is authoritative and the budget is in scope;
      // formatCliErrorMessage prefers a spawn error, so it reaches every return site of
      // executeCliSpec without touching any of them. A real spawn error still wins: it
      // says why the process never ran, which outranks how long we waited.
      // A preemption kill lands here identically to a budget kill (137/null, no spawn error), so
      // it is stamped the same way and for the same reason — this is the one place that knows WHY
      // the process died. Ordered AFTER timedOut deliberately: if the run's own timer fired, the
      // timeout is the real cause and must win, or a preemption racing a genuine timeout would
      // hide it and the escalating budget ladder would never climb.
      error:
        result.error ??
        (result.timedOut
          ? `${CLI_TIMEOUT_HEADLINE} (${Math.round((opts.timeoutMs ?? 0) / 60_000)}m).`
          : superseded?.signal.aborted
            ? SUPERSEDED_RUN_ERROR
            : invocationId && (await consumePreemptionMark(invocationId))
              ? `${CLI_PREEMPTED_HEADLINE}. The step re-runs automatically; nothing is lost but this round's work.`
              : undefined),
      capturedLog: result.capturedLog,
    };
  };
}
