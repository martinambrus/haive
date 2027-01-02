import { geminiSummaryArgs } from '../../sandbox/gemini-mcp.js';
import { GEMINI_USER_HOME } from '../../sandbox/gemini-settings.js';
import { codexMcpInventory } from '../../sandbox/codex-mcp.js';
import type { ProjectSettingsPolicy } from './project-settings.js';
import type { PreparedInvocation, PreparedInvocationSpawner } from './invocation-contracts.js';
import { executePreparedInvocation } from './invocation-kernel.js';
export {
  aliasSecretTokens,
  formatCliErrorMessage,
  formatCliHeader,
  quoteArg,
} from './invocation-format.js';
import type { McpResolution } from './resolvers.js';
import { recordNavigationEvent, serenaOffFiles } from '../../sandbox/serena-navigation.js';
import { runWithGrokHookView } from './grok-hook-view.js';
import { isGrokFamilySpec, protectGrokProjectSettings } from './grok-project-settings.js';
import { protectGeminiProjectSettings } from './gemini-project-settings.js';
import { isClaudeFamilySpec, protectClaudeProjectSettings } from './claude-project-settings.js';
import { recheckInvocationToolchain } from './toolchain-audit.js';
import { addSerenaGuidance } from './serena-guidance.js';
import {
  createPrepareBound,
  PreparationStopped,
  stoppedResult,
  type PrepareBound,
} from './prepare-bound.js';
import { verifyDeliveredPolicy } from './transport-policy-verify.js';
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
  getCliProviderMetadata,
  parseCommittedSnapshotRefs,
  type CliExecInvocationKind,
  type CliExecJobPayload,
  type CliNetworkPolicy,
  type CliProviderName,
  type CliTokenUsage,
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
import { ownedHelperRunner } from '../../sandbox/owned-helper-runner.js';
import type { OwnedSandboxResources } from '../../sandbox/owned-resources.js';
import { loopbackForwardSetup } from '../../sandbox/loopback-forward.js';
import { cliAdapterRegistry } from '../../cli-adapters/registry.js';
import { apiKeyHint } from '../../cli-adapters/api-key-hint.js';
import type { CliAuthMode, CliCommandSpec, CliProviderRecord } from '../../cli-adapters/types.js';
import {
  type CliExecutionResult,
  type CliSpawner,
  type SpawnOptions,
} from '../../cli-executor/index.js';
import { runInSandbox, finalSandboxEnvironmentNames } from '../../sandbox/sandbox-runner.js';
import { assertMounts } from '../../benchmark/resource-guards.js';
import { createUnlessSuperseded } from '../../sandbox/cli-sandbox-fence.js';
import { appendInvocationStepWarning } from '../../step-engine/step-ownership.js';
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
  WORKER_REPO_STORAGE_ROOT,
} from './resolvers.js';
import { buildMcpConfigForCli, emittedDefaultServerNames } from '../../sandbox/mcp-config.js';
import { executeSubAgentNative, executeSubAgentSequential } from './sub-agent.js';
import { resolveRepoMirrors } from './repo-mirrors.js';
import { assertPastedPersonasStillAllowed, resolveSecretMasks } from './secret-mask.js';
import { resolveRipgrepConfigEnv } from './ripgrep-config.js';
import { repoGitDataBoundary, type InvocationGitBoundary } from './gitfile-mask.js';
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
import { resolveJudgeInstructionMounts } from '../../orchestrator/judge-instructions.js';
import { makeUsageSnapshotPersister } from './running-usage.js';
import {
  classifyAntigravityDiagnostic,
  classifyModelCapability,
  classifyProviderFatal,
  isOutputTruncationMessage,
  CLI_PREEMPTED_HEADLINE,
  CLI_TIMEOUT_HEADLINE,
  CLI_TERMINATION_EXIT_CODES,
  isCliPreemptionFailure,
  isCliTimeoutFailure,
  MODEL_CAPABILITY_HEADLINES,
  PROVIDER_FATAL_HEADLINES,
  accountActionHintFromStreamErrorCode,
  type ModelCapabilityClass,
  type ProviderFatalClass,
} from './failure-class.js';

const PROVIDER_LOGIN_HINTS: Record<string, string> = {
  codex: 'codex login',
  amp: 'amp login',
};

// Providers authenticated by an API-key secret rather than an interactive CLI
// login. On auth failure the hint points at the Haive-stored secret, since
// there is no login command to run. Gemini is BYOK-only after its subscription
// login path was removed.
const PROVIDER_API_KEY_HINTS: Record<string, string> = {
  gemini: 'GEMINI_API_KEY',
};

// Providers whose login happens inside Haive (interactive OAuth on the providers
// page), not via a terminal command. A `claude /login` typed in a task or repository terminal
// would not persist. On auth failure, point users there.
const PROVIDER_HAIVE_LOGIN: ReadonlySet<string> = new Set(['antigravity', 'claude-code']);

// Auth hints the three maps above cannot express, keyed by provider name.
//
// Keep both routes for subscription rows and callers without an auth mode.
// Grok supports an XAI_API_KEY secret and an in-Haive device login. It collapses "not logged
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
export function interpretCliFailure(
  result: ExecutionOutcome,
  providerName: string | null,
  authMode?: CliAuthMode,
  envVars?: CliProviderRecord['envVars'],
  cliArgs?: CliProviderRecord['cliArgs'],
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
      return buildProviderFatalMessage(
        agy.class,
        providerName,
        agy.detail,
        apiKeyHint(providerName, authMode, envVars, cliArgs),
      );
    }
  }
  // A refusal is a 200 reply the CLI can exit 0 on, so it alone is classified there.
  if (result.exitCode === 0 && result.streamFailureClass !== 'content_filter') return existing;
  if (result.exitCode === null || CLI_TERMINATION_EXIT_CODES.has(result.exitCode)) {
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

  // Native Muse has no captured provider-error codes. Its text can include tool output.
  if (providerName === 'muse-code') {
    return result.exitCode === 2
      ? ['Muse Code rejected an invalid invocation (exit 2).', existing].filter(Boolean).join('\n')
      : existing;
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
    existing,
    apiKeyHint(providerName, authMode, envVars, cliArgs),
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
 *  exit-code path (interpretCliFailure) and the antigravity exit-0 diagnostic-log path. */
function buildProviderFatalMessage(
  fatalClass: ProviderFatalClass,
  providerName: string | null,
  message: string | null,
  keyHint: string | null,
  streamErrorCode?: string,
): string {
  // Keep the provider's diagnosis (a 403 can name a model or region restriction).
  // Strip the CLI's conflicting login instruction before capping the excerpt.
  const detail = formatAuthDetail(
    fatalClass === 'auth' && keyHint && message
      ? message.replace(
          /(?:·\s*)?\b(?:please\s+)?run\s+(?:claude\s+)?\/login\b(?: first| to authenticate)?\.?/gi,
          '',
        )
      : message,
  );
  if (fatalClass === 'auth') {
    const accountHint = accountActionHintFromStreamErrorCode(streamErrorCode);
    const apiKeyName = providerName ? PROVIDER_API_KEY_HINTS[providerName] : null;
    // Keep the named secret for key-only providers. Ollama also uses key mode
    // for local daemons with no key.
    const override =
      keyHint && !apiKeyName && providerName !== 'ollama'
        ? keyHint
        : providerName && PROVIDER_AUTH_HINT_OVERRIDES[providerName];
    const loginCmd = providerName ? PROVIDER_LOGIN_HINTS[providerName] : null;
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
              : "check this provider's credentials on the Haive providers page and then retry this step";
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
  // A worktree invocation gets a read-only mask over its gitfile; one mounted at the
  // repository ROOT gets its real `.git` directory mounted back read-only. Same boundary, and the
  // two shapes are mutually exclusive by construction — see repoGitDataBoundary.
  const gitData =
    workspaceKind === 'snapshot'
      ? { mounts: [], masks: [] }
      : await repoGitDataBoundary(repoMount, { hasWorktree, hasRepo });
  const gitBoundary = { kind: workspaceKind, gitData };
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
      const agentMasks = await resolveAgentDefinitionMasks(
        db,
        payload.taskId,
        repoMount,
        payload.spec as CliCommandSpec,
      );
      authMounts.push(...agentMasks.mounts);
      // A step that judges the change loads the starting commit's instruction files, not the
      // change's: planned again here, from the tree this run mounts. Throws, like a refused persona.
      const judged = await resolveJudgeInstructionMounts(
        db,
        payload.taskId,
        repoMount,
        workspaceKind,
        payload.spec as CliCommandSpec,
      );
      authMounts.push(...judged.mounts);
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
      if (payload.purpose === 'step_summary' && providerRow?.name === 'gemini') {
        const home = authMounts.find((m) => m.target === GEMINI_USER_HOME);
        if (!home?.privateCopy) throw new Error('Gemini summary needs a private settings copy');
        home.emptyGeminiMcp = true;
      }
      // Grok (T994 item 29) still shares its task copy. Reconciling an empty inventory
      // there would remove a sibling run's servers. Leave Grok summaries untouched.
      const toolProfile = payload.toolProfile;
      const mcp: McpResolution =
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
          : {
              files:
                payload.purpose === 'step_summary' && providerRow
                  ? [
                      ...serenaOffFiles(providerRow.name as CliProviderName),
                      ...(providerRow.name === 'codex' ? [codexMcpInventory([])] : []),
                    ]
                  : [],
              extraArgs: [],
              ...(providerRow?.name === 'gemini' ? { geminiServers: {} } : {}),
            };
      // Disabling built-in tools alone leaves Claude's user and project servers enabled.
      if (payload.purpose === 'step_summary' && isClaudeFamilySpec(judged.spec)) {
        const config = buildMcpConfigForCli('claude-code', [], undefined, {}, true)!;
        mcp.files.push({ containerPath: config.path, content: config.content });
        mcp.extraArgs = config.cliArgs!;
      }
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
        const spec = mcp.serenaDeclared
          ? await addSerenaGuidance(db, judged.spec, payload.invocationId)
          : judged.spec;
        // `return await`, not `return`: a bare return would settle the finally BEFORE the
        // invocation completes, and the cleanup would remove a mount stub mid-run.
        return await executeCliSpec(
          spec,
          deps,
          payload.timeoutMs,
          secrets,
          wrapperContent,
          sandboxImage,
          repoMount,
          sandboxWorkdir,
          networkPolicy,
          egressDomains,
          [...mcp.files, ...branchMaskFiles, ...judged.files],
          authMounts,
          statusUpdater,
          payload.taskId ?? null,
          payload.invocationId ?? null,
          mcp.extraArgs,
          makeUsageSnapshotPersister(db, payload.invocationId),
          payload.softTimeout === true,
          appReach,
          payload.invocationId ? makeSteerableClearer(db, payload.invocationId) : undefined,
          {
            geminiServers: mcp.geminiServers,
            gitBoundary,
            onMcpStartFailed: providerRow
              ? (server) => {
                  if (server === 'haive-serena') {
                    if (!mcp.serenaDeclared) return;
                    void recordNavigationEvent(db, payload.taskId, 'navigation.start_failed', {
                      provider: providerRow.name as CliProviderName,
                    });
                    return;
                  }
                  const { taskStepId, invocationId } = payload;
                  if (!taskStepId || !invocationId) return;
                  const label = getCliProviderMetadata(
                    providerRow.name as CliProviderName,
                  ).displayName;
                  // The name comes from a repository's MCP config, so it is bounded.
                  const note =
                    server === null
                      ? `${label} reported MCP issues in a run of this step; one of its MCP servers may not have started.`
                      : `The MCP server "${server.slice(0, 80)}" did not start for ${label} in a run of this step, so that run did not have its tools.`;
                  appendInvocationStepWarning(db, invocationId, taskStepId, note).catch((err) => {
                    log.warn({ err, invocationId }, 'could not add the MCP step warning');
                  });
                }
              : undefined,
          },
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
        gitBoundary,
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
        gitBoundary,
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

async function recordSteeringNudge(
  taskId: string,
  invocationId: string,
  text: string,
): Promise<void> {
  const db = getDb();
  const active = await db.query.cliInvocations.findFirst({
    where: eq(schema.cliInvocations.id, invocationId),
    columns: { taskStepId: true },
  });
  if (!active) return;
  // Round correlates the steer to the fix/revision round in the mining digest.
  let round = 0;
  if (active.taskStepId) {
    const step = await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, active.taskStepId),
      columns: { round: true },
    });
    round = step?.round ?? 0;
  }

  // Persist as a mineable friction signal (the learning step grounds in these).
  await db.insert(schema.taskEvents).values({
    taskId,
    taskStepId: active.taskStepId,
    eventType: 'steering.nudge',
    payload: {
      text,
      targetStepId: active.taskStepId,
      // WHICH run was steered, not just which step. A step can hold many invocations (a
      // retry, a multi-agent fan-out), and without this the terminal can only filter by step
      // — so every panel replayed every panel's steers and misattributed what each agent was
      // actually told.
      invocationId,
      round,
      source: 'ui',
    },
  });
}

export async function executeCliSpec(
  spec: CliCommandSpec,
  _deps: CliExecDeps,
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
  options: Pick<PreparedInvocation, 'fallbackPolicy' | 'signal'> & {
    geminiServers?: McpResolution['geminiServers'];
    gitBoundary?: InvocationGitBoundary;
    onMcpStartFailed?: (server: string | null) => void;
  } = {},
): Promise<ExecutionOutcome> {
  const { onMcpStartFailed, geminiServers, gitBoundary, ...prepared } = options;
  return executePreparedInvocation({
    ...prepared,
    spec,
    invocationId,
    limits: { timeoutMs, softTimeout },
    runtime: {
      image: sandboxImage,
      workdir: sandboxWorkdir,
      mountRoot: SANDBOX_WORKDIR,
      secrets,
      mcpExtraArgs,
      validate: (prepared, image, env) =>
        recheckInvocationToolchain(prepared, image, invocationId, undefined, wrapperContent, env),
      materializeEnvironment: () => resolveRipgrepConfigEnv(repoMount, sandboxWorkdir),
      config: {
        promptCaching1h: () => configService.getBoolean(CONFIG_KEYS.PROMPT_CACHING_1H, false),
      },
      spawner: createSandboxSpawner(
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
        undefined,
        false,
        undefined,
        undefined,
        geminiServers,
        gitBoundary,
      ),
      input: {},
      steering: {
        open: async ({ spec: mergedSpec, appServer, clean: cleanBuf, raw: streamBuf }) => {
          let steer: SteerForwarder | null = null;
          let onSteerBoundary: (() => void) | undefined;
          if (mergedSpec.steerable === true && invocationId) {
            const channel = `${STEER_IN_CHANNEL_PREFIX}${invocationId}`;
            // A subscriber connection is mode-locked; never subscribe the shared client.
            // Duplicate (Hole E), and subscribe BEFORE spawn so an instant steer isn't missed.
            const sub: Redis = getPatientRedis().duplicate();
            const tracker = createSteerTracker();
            const echo = createSteerEcho({ invocationId, clean: cleanBuf, raw: streamBuf });
            steer = createSteerForwarder({
              subscriber: sub,
              steerFlag: mergedSpec.steerFlag === true,
              deliver: appServer ? (s) => appServer.steer(s) : undefined,
              onDropped: (s) => echo(s, false),
              onWritten: (s) => {
                // Tracking stays first and unconditional, including system steers;
                // the echo is what filters them out of human-facing transcripts.
                tracker.recordWritten(s);
                echo(s);
                if (taskId && !s.system) {
                  void recordSteeringNudge(taskId, invocationId, s.text).catch((err) => {
                    log.warn({ err, taskId, invocationId }, 'could not record steering nudge');
                  });
                }
              },
            });
            onSteerBoundary = () => {
              for (const s of tracker.drainConsumed()) {
                cleanBuf.markConsumed(s.id);
                void publishCliSteerConsumed(invocationId, s.id);
              }
            };
            try {
              await sub.subscribe(channel);
            } catch (err) {
              // open() has not returned the forwarder to the kernel yet.
              steer.teardown();
              throw err;
            }
          }
          return { steer, onSteerBoundary };
        },
        scheduleSoftTimeout,
      },
    },
    sinks: {
      chunk: async (stream, data) => {
        if (invocationId) await publishCliChunk(invocationId, stream, data);
      },
      raw: invocationId
        ? (stream, data) => {
            void publishCliChunk(invocationId, stream, data);
          }
        : undefined,
      status: statusCallback,
      usage: onUsageSnapshot,
      retry: invocationId
        ? (info) => {
            void publishCliRetry(invocationId, info);
          }
        : undefined,
      retryResolved: invocationId
        ? () => {
            void publishCliRetryResolved(invocationId);
          }
        : undefined,
      steerConsumed: (id) => {
        if (invocationId) void publishCliSteerConsumed(invocationId, id);
      },
      steerable: (value) => publishCliSteerable(invocationId, value),
      steeringUnavailable: onSteeringUnavailable,
      mcpStartFailed: onMcpStartFailed,
    },
  });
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
  /** The shared kernel supplies the raw-output sink; standalone callers keep the publisher. */
  publishOutput = true,
  /** Opt-in owned sandbox resources (benchmark observations); absent, nothing changes. */
  resources?: OwnedSandboxResources,
  projectSettingsPolicy?: ProjectSettingsPolicy,
  geminiServers?: McpResolution['geminiServers'],
  gitBoundary?: InvocationGitBoundary,
  probeIdentity?: { id: string; scope: string },
): CliSpawner & PreparedInvocationSpawner & { readonly publishesRawOutput: boolean } {
  const spawnBounded = async (
    spec: CliCommandSpec,
    opts: SpawnOptions,
    context: Parameters<PreparedInvocationSpawner>[2] | undefined,
    bound: PrepareBound,
  ): Promise<CliExecutionResult> => {
    // An owned run refuses a mount it does not own before any preparation helper can touch it.
    if (resources) {
      assertMounts([...authMounts, ...(repoMount ? [repoMount] : [])], {
        ownedVolumes: new Set(resources.owned.volumes),
        bindRoots: resources.owned.bindRoots,
      });
    }
    // An unsupervised owned run refuses at the helper itself, after the mount check above.
    const helper = resources
      ? ownedHelperRunner(resources, {
          supervision: opts.supervision,
          deadline: opts.deadline,
          signal: opts.signal,
        })
      : undefined;
    // The actual image can have changed while queued. Recheck at the last spawn seam,
    // then use its immutable ID for this launch, never the mutable tag just inspected.
    const checked = await bound(() =>
      recheckInvocationToolchain(
        spec,
        context ? context.image : sandboxImage,
        invocationId,
        helper,
        wrapperContent,
      ),
    );
    spec = checked.spec;
    const executionImage = checked.image;
    const planSnapshot = spec.planSnapshot;
    if (planSnapshot) {
      await bound(async () => {
        if (!taskId || !invocationId)
          throw new Error('Plan snapshot requires an owned invocation.');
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
        assertSnapshotOwner(planSnapshot, owner);
      });
    }
    const allMounts: DockerVolumeMount[] = [...authMounts];
    // Only summaries clear the user's servers. An empty run inventory still inherits them.
    let emptyGeminiMcp = false;
    if (geminiServers) {
      const index = allMounts.findIndex((m) => m.target === GEMINI_USER_HOME);
      const home = allMounts[index];
      if (!home?.privateCopy) throw new Error('Gemini MCP needs a private settings copy');
      emptyGeminiMcp = home.emptyGeminiMcp === true;
      allMounts[index] = { ...home, geminiMcpNames: Object.keys(geminiServers) };
    }
    if (repoMount) allMounts.push(repoMount);
    if (appReach) allMounts.push(...appReach.mounts);
    // Shared npm cache: the sandbox is --rm, so without this every `npx`-launched MCP
    // server re-downloads on every invocation. See sandbox/npm-cache.ts for what that
    // silently cost browser verification.
    // The mount is read-only; the prelude seeds this invocation's private copy.
    allMounts.push(npmCacheMount(resources?.npmCacheVolume));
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
    const grokFamily = isGrokFamilySpec(spec);
    const grokPolicy = await bound(() =>
      protectGrokProjectSettings(
        getDb,
        taskId,
        repoMount,
        sandboxWorkdir,
        grokFamily,
        invocationId,
        projectSettingsPolicy,
        {},
        grokFamily && gitBoundary && !resources
          ? {
              // The stamped transports have no Grok verifier. A legacy or custom
              // executable still gets the masks but cannot borrow a hook grant.
              replay:
                spec.grokFamily === true &&
                spec.command === 'grok' &&
                wrapperContent == null &&
                !spec.planSnapshot &&
                !spec.transportPolicy &&
                !isClaudeFamilySpec(spec) &&
                !spec.geminiFamily &&
                spec.outputFormat !== 'gemini-json',
              boundary: gitBoundary,
              files: [
                ...extraFiles,
                ...(spec.configFiles ?? []),
                ...mirrors.files,
                ...(spec.promptFile ? [spec.promptFile] : []),
              ],
              mounts: allMounts,
            }
          : undefined,
      ),
    );
    allMounts.push(...grokPolicy.mounts);
    if (allMounts.length > 0) runnerOptions.extraMounts = allMounts;
    // The empty plugin directory already hides any secret files beneath it.
    const maskedFiles = [
      ...grokPolicy.files,
      ...dropMasksUnderAgentDirs(extraFiles, grokPolicy.mounts).filter(
        (file) => file !== grokPolicy.replaced,
      ),
    ];
    if (networkPolicy) runnerOptions.networkPolicy = networkPolicy;
    if (egressDomains.length > 0) runnerOptions.egressDomains = egressDomains;
    if (resources) runnerOptions.resources = resources;
    if (probeIdentity) runnerOptions.probeIdentity = probeIdentity;
    if (taskId) runnerOptions.taskId = taskId;
    // Lets the preemption sweeper kill exactly this run instead of the task's whole fan-out.
    if (invocationId) runnerOptions.invocationId = invocationId;
    if (appReach && appReach.addHosts.length > 0) runnerOptions.addHosts = appReach.addHosts;
    if (appReach && appReach.noProxyHosts.length > 0) {
      runnerOptions.noProxyHosts = appReach.noProxyHosts;
    }
    const policy = await bound(() =>
      protectClaudeProjectSettings(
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
          projectSettingsPolicy,
        },
        ...(helper ? [helper] : []),
      ),
    );
    const geminiPolicy = await bound(() =>
      protectGeminiProjectSettings(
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
          projectSettingsPolicy,
          geminiServers,
          signal: opts.signal,
        },
        ...(helper ? [helper] : []),
      ),
    );
    if (geminiPolicy.image) runnerOptions.image = geminiPolicy.image;
    if (policy.image) runnerOptions.image = policy.image;
    const finalArgs = emptyGeminiMcp ? geminiSummaryArgs(policy.args) : policy.args;
    // Last verification, on what is really delivered (argv after the settings protection, env, the
    // files of every source, the wrapper). Refuses before the header, the sandbox or any spawn.
    const transportPolicy = spec.transportPolicy
      ? verifyDeliveredPolicy(spec.transportPolicy, {
          command: spec.command,
          args: finalArgs,
          geminiServers,
          emptyGeminiMcp,
          env: { ...NPM_CACHE_ENV, ...(appReach?.env ?? {}), ...geminiPolicy.env },
          files: [
            ...policy.files,
            ...geminiPolicy.files,
            ...maskedFiles,
            ...(grokPolicy.view?.files ?? []),
            ...(spec.configFiles ?? []),
            ...mirrors.files,
          ],
          wrapper: wrapperContent != null,
          appServer: spec.codexAppServer
            ? { model: spec.codexAppServer.model, effort: spec.codexAppServer.effort }
            : undefined,
        })
      : undefined;
    // Header observers receive the queued environment, never ephemeral repository endpoint values.
    await (context?.onPreparedSpec ?? onPreparedSpec)?.({ ...spec, args: finalArgs });
    const forward = appReach?.loopbackForward
      ? loopbackForwardSetup(appReach.loopbackForward)
      : null;
    // A Retry or a Stop kills the task's sandboxes once, and this one may not exist yet then. It is
    // read again right before the container starts, and once it first speaks, when it surely runs.
    const superseded = invocationId && !resources ? watchSupersededRun(invocationId) : null;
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
    const result = await runWithGrokHookView(
      grokPolicy.view,
      {
        command: spec.command,
        planSnapshot: spec.planSnapshot,
        args: finalArgs,
        // appReach's CA vars go BEFORE spec.env so a provider that sets its own bundle wins.
        env: { ...NPM_CACHE_ENV, ...(appReach?.env ?? {}), ...geminiPolicy.env },
        privateEnvNames: [...(spec.privateEnvNames ?? []), ...(geminiPolicy.privateEnvNames ?? [])],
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
            ...maskedFiles,
            ...(forward ? [forward.file] : []),
            ...(spec.configFiles ?? []),
            ...mirrors.files,
            ...(spec.promptFile ? [spec.promptFile] : []),
          ];
          return all.length > 0 ? all : undefined;
        })(),
        timeoutMs: opts.timeoutMs,
        ...(opts.onOutputBytes ? { onOutputBytes: opts.onOutputBytes } : {}),
        ...(opts.onLifecycle ? { onLifecycle: opts.onLifecycle } : {}),
        ...(opts.deadline ? { deadline: opts.deadline } : {}),
        ...(opts.supervision ? { supervision: opts.supervision } : {}),
        onStdoutChunk: publishOutput
          ? wrapStreamCallback(invocationId, 'stdout', firstSpeech(opts.onStdoutChunk))
          : firstSpeech(opts.onStdoutChunk),
        onStderrChunk: publishOutput
          ? wrapStreamCallback(invocationId, 'stderr', firstSpeech(opts.onStderrChunk))
          : firstSpeech(opts.onStderrChunk),
        signal,
        ...(superseded ? { beforeRun: async () => !(await superseded.poll()) } : {}),
        ...((taskId && invocationId && !resources) || opts.startRefusal
          ? {
              createFence: async (create) => {
                const created =
                  taskId && invocationId && !resources
                    ? await createUnlessSuperseded(getDb(), { taskId, invocationId }, create)
                    : await create();
                if (!created) {
                  await superseded?.poll();
                  return created;
                }
                const refused = created.exitCode === 0 ? await opts.startRefusal?.() : null;
                // Reported as a failed create, so the runner removes the container unstarted.
                return refused ? { ...created, exitCode: 1, stderr: refused } : created;
              },
            }
          : {}),
        interactive:
          spec.steerable === true ||
          (context?.interactiveInput === true && spec.stdinPrompt === undefined),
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
      ...(result.containerRemoval ? { containerRemoval: result.containerRemoval } : {}),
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
      ...(result.capturedModelLog !== undefined
        ? { capturedModelLog: result.capturedModelLog }
        : {}),
      ...(result.cleanup ? { cleanup: result.cleanup } : {}),
      ...(result.clientClosed !== undefined ? { clientClosed: result.clientClosed } : {}),
      ...(transportPolicy ? { transportPolicy } : {}),
    };
  };
  const spawner = async (
    spec: CliCommandSpec,
    opts: SpawnOptions = {},
    context?: Parameters<PreparedInvocationSpawner>[2],
  ): Promise<CliExecutionResult> => {
    if (!opts.supervision) return spawnBounded(spec, opts, context, (step) => step());
    const { bound, release } = createPrepareBound(opts);
    try {
      return await spawnBounded(spec, opts, context, bound);
    } catch (err) {
      if (err instanceof PreparationStopped) return stoppedResult(err);
      throw err;
    } finally {
      release();
    }
  };
  return Object.assign(spawner, { publishesRawOutput: publishOutput, capturesRawBytes: true });
}
