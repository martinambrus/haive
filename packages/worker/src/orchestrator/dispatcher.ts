import { PromptBudgetExceededError } from '@haive/shared/step';
import type { ClaimContext, ClaimDispatch } from '@haive/shared/task-claims';
import {
  assertMuseCodeDispatchAvailable,
  MuseCodeUnavailableError,
} from './muse-code-availability.js';
import { lspProviderIdentity } from '../lsp/composed-evidence.js';
import {
  composedLspAllowedSet,
  resolvePreferredProvider,
  type SkippedSavedPreference,
} from '@haive/shared/cli-preferred-provider';
export {
  resolvePreferredProvider,
  type PreferredProvider,
  type SkippedSavedPreference,
} from '@haive/shared/cli-preferred-provider';
import { resolveTaskFacets } from '@haive/shared/global-kb';
import { withTaskScratchWorkspace } from '../repo/scratch-workspace.js';
import {
  resolveTaskCommittedSnapshots,
  snapshotToolProfile,
  type SnapshotDispatchCache,
  type ResolvedCommittedSnapshots,
} from '../repo/committed-snapshot.js';
import type { CommittedSnapshotRef } from '@haive/shared';
import type { Database } from '@haive/database';
import {
  CONFIG_KEYS,
  configService,
  getCliProviderMetadata,
  logger,
  orderByDefaultPriority,
  promptNamesAgentPath,
  resolveEffectiveRules,
  type StepCapability,
} from '@haive/shared';
import type { BaseCliAdapter } from '../cli-adapters/base-adapter.js';
import { ensureCodexAppServerVerdict } from '../cli-adapters/codex-app-server-probe.js';
import {
  currentCodexAppServerVerdict,
  loadCodexAppServerVerdicts,
  type CodexAppServerVerdicts,
} from '../cli-adapters/codex-app-server-verdict.js';
import { CliAdapterRegistry, cliAdapterRegistry } from '../cli-adapters/registry.js';
import { PromptTooLargeError, ProviderBuildError } from '../cli-adapters/prompt-delivery.js';
import type {
  AgentRulesStamp,
  CliCommandSpec,
  CliProviderRecord,
  EffortDecision,
  InvokeOpts,
  SubAgentInvocation,
  SubAgentSpec,
} from '../cli-adapters/types.js';
import type { IntegrationBinding } from '@haive/shared/integrations';
import { applyTaskDecisions } from './dispatch-decisions.js';
import { disabledProvider, providerLabel } from './provider-hold.js';
import { splitSubAgentForProvider } from '../sub-agent-emulator/splitter.js';
import { assertPolicyStamped, refuseUnpolicedPath } from '../cli-adapters/transport-policy.js';
import {
  adaptPromptForCliCapabilities,
  agentGuidanceIds,
  declaredForkPointPersonaIds,
  stripAgentGuidanceBlocks,
  templatePersonaIds,
} from '../step-engine/steps/_retrieval-guidance.js';
import { withGlobalKbDigest, type GlobalKbDigest } from '../step-engine/steps/_global-kb-digest.js';
import type { HouseRulesStamp } from '@haive/shared/global-kb';
import { lspDispatchState } from '../lsp/configured-lsp.js';
import { SANDBOX_WORKDIR } from '../sandbox/sandbox-runner.js';
import { resolveInvocationWorkerTree } from '../repo/worktree-git-boundary.js';
import { loadTaskForkBase } from '../repo/task-worktree.js';
import {
  readForkPointPersonas,
  readForkPointTemplatePersonas,
  resolveForkPoint,
} from './fork-point-personas.js';
import {
  MAX_PERSONA_BODY_BYTES,
  instructionsNameAgentPath,
  readPersonaBodies,
  readTemplatePersonas,
  type TemplatePersonas,
  recordOversizedPersonas,
  resolveAgentIsolationEnabled,
  resolvePersonaMaskPolicy,
  templatePersonaFailure,
} from './agent-isolation.js';
import {
  agentRulesHash,
  resolveAgentRulesInjectionEnabled,
  withAgentRules,
} from './agent-rules.js';
import { resolveGlobalKbContext } from './global-kb-context.js';
import {
  JudgeInstructionsError,
  judgedBlockDigest,
  planJudgeInstructions,
  withJudgedInstructions,
  type JudgeInstructionPlan,
} from './judge-instructions.js';
import { recordHouseRulesUnavailable, selectForDispatch } from './house-rules-dispatch.js';
import {
  houseRulesStampOf,
  stripHaivePreamble,
  withHouseRules,
  type HouseRuleSelection,
  type HouseRulesRequest,
} from './house-rules.js';
import {
  resolveInvocationUsesWorktreeGitBoundary,
  withWorktreeGitBoundary,
  taskHasRepository,
} from '../repo/worktree-git-boundary.js';
import { withDdevGeneratedBoundary } from '../repo/ddev-generated-boundary.js';
import {
  emptyMcpSurface,
  resolveMcpSurface,
  withMcpSurface,
  type McpSurface,
} from '../sandbox/mcp-surface.js';
import { resolveDispatchSandboxToolchain } from './sandbox-toolchain.js';
import {
  stripSandboxToolchain,
  sandboxToolchainBlock,
  sandboxToolchainOffset,
  toolchainEnvironmentMatches,
  withSandboxToolchain,
} from '../sandbox/toolchain-prompt.js';
import type { SandboxToolchainFact } from '../sandbox/toolchain-probe.js';
import {
  isReachableApp,
  resolveAppReach,
  withAppReach,
  type AppReach,
} from '../queues/cli-exec/app-reach.js';
import {
  resolveModelLimits,
  visionDisallowedTools,
  withModelCapabilityBoundary,
} from '../cli-adapters/model-capabilities.js';

const log = logger.child({ module: 'dispatcher' });

export type DispatchMode = 'cli' | 'subagent_emulated' | 'skip';

export type DispatchInput =
  | {
      kind: 'prompt';
      prompt: string;
      capabilities: StepCapability[];
    }
  | {
      kind: 'subagent';
      spec: SubAgentSpec;
      capabilities: StepCapability[];
    };

export interface DispatchInvocationCli {
  kind: 'cli';
  spec: CliCommandSpec;
}

export interface DispatchInvocationSubAgent {
  kind: 'subagent';
  spec: SubAgentInvocation;
}

export type DispatchInvocation = DispatchInvocationCli | DispatchInvocationSubAgent;

/** Where a saved per-step preference sits relative to its task: the task's own CLI, which a
 *  skipped saved pick yields to when the composed-LSP set allows it. */
export interface SavedPreferenceSource {
  taskProviderId: string | null;
}

export interface DispatchPlan {
  claimContext?: ClaimContext;
  mode: DispatchMode;
  providerId: string | null;
  providerName: string | null;
  adapter: BaseCliAdapter | null;
  provider: CliProviderRecord | null;
  invocation: DispatchInvocation | null;
  /** The prompt after adapting shared capability-sensitive guidance to the
   *  provider that was actually selected. Present for kind:'prompt' plans. */
  effectivePrompt?: string;
  /** The effort level that will actually reach the CLI, decided HERE — the one place that
   *  holds the adapter, the provider and the resolved invokeOpts at once. Same doctrine as
   *  model_identity: decide it where the evidence is, and let every insert site record the
   *  decision rather than re-derive it. Null on a 'skip' plan, which runs nothing. */
  effort?: EffortDecision | null;
  /** Set on a 'skip' plan whose cause is a prompt step's persona that cannot be pasted, or a judging
   *  step's starting instruction files that cannot be read. It is the step's whole failure text,
   *  which must not read as "no cli provider available". */
  personaFailure?: string;
  /** Set when the composed-LSP lock skipped the user's saved pick and this plan runs another CLI. */
  skippedSavedPreference?: SkippedSavedPreference;
  reason: string;
}

export interface DispatchRequest {
  claimDispatch?: ClaimDispatch;
  /** Let the caller remove notices before sacrificing any instructions or changing providers. */
  hasClaimNotices?: boolean;
  snapshotRef?: CommittedSnapshotRef | null;
  baseSnapshotRef?: CommittedSnapshotRef | null;
  promptBudget?: {
    maxChars: number;
    outputReserveChars: number;
    repack: (maxChars: number) => string;
  };
  providers: CliProviderRecord[];
  preferredProviderId?: string | null;
  /** Set ONLY when `preferredProviderId` is the user's saved per-step preference: the one pick the
   *  composed-LSP lock skips instead of refusing. Omitted means refuse (fail closed). */
  savedPreference?: SavedPreferenceSource;
  input: DispatchInput;
  invokeOpts: InvokeOpts;
  /** When true, a steering-capable adapter builds an interactive stream-json
   *  invocation (mid-run steering). Set ONLY by the single watched cli step's
   *  dispatch when global + per-repo steering are enabled; never by
   *  agent_mining / subagent dispatches. ANDed with adapter.supportsSteering and
   *  applied only to a kind:'prompt' invocation. */
  steeringRequested?: boolean;
  /** Persona ids the caller assigns beyond what the prompt's markers say: a mining dispatch
   *  whose agent IS a persona (03's roster) names it here, since its prompt carries no marker.
   *  Judging ids also select fork-point mode and are the only built-in personas that dispatch
   *  may resolve. Other dispatches union these with `agentGuidanceIds(prompt)` for telemetry. */
  assignedAgentIds?: string[];
  /** Whether this task has at least one configured language server with a
   *  bridge implemented by Haive. Fail-closed when omitted so a provider's
   *  coarse capability alone never advertises tools that are not configured. */
  lspConfigured?: boolean;
  lspByProvider?: Record<string, boolean>;
  /** Set for a contract 2 task: only these providers hold a retained effective composed image and can launch it. */
  composedLspProviderIds?: readonly string[] | null;
  /** Invocation-specific worktree override. Must match the worktreeRel later
   *  placed on CliExecJobPayload so prompt and mount use the same boundary. */
  worktreeRel?: string;
  /** Computed by resolveTaskDispatch from the actual invocation target. Exposed
   *  on the pure resolver only for deterministic unit tests. */
  worktreeGitBoundary?: boolean;
  /** Whether the task has a REPOSITORY. Computed by resolveTaskDispatch; exposed on the pure
   *  resolver only for deterministic unit tests. False makes the MCP surface block say there is
   *  no checkout instead of advising grep over one — the same rule as every other boundary
   *  here: a prompt must not assert a surface the sandbox does not have. */
  hasRepo?: boolean;
  /** The step's declared MCP narrowing, passed straight to resolveMcpSurface so the
   *  advertised surface matches the one cli-exec will wire for the same invocation. */
  toolProfile?: 'rag_only' | 'none';
  /** The custom tools a prompt step's author defined, by name; set by that step's own dispatch only. */
  customTools?: string[];
  /** The accounts a step's declared integrations resolved to; a non-empty list implies `requiresMcp`. */
  integrations?: IntegrationBinding[];
  /** A provider whose CLI cannot host MCP servers is ineligible, as for a dispatch needing sub-agents. */
  requiresMcp?: boolean;
  /** Computed by resolveTaskDispatch. Exposed on the pure resolver only for
   *  deterministic unit tests; null means "advertise nothing". */
  mcpSurface?: McpSurface | null;
  /** Whether the sandbox can issue HTTP requests at the task's running app, and at what
   *  address. Computed by resolveTaskDispatch; exposed on the pure resolver only for
   *  deterministic unit tests. Null means say nothing about the app. */
  appReach?: AppReach | null;
  /** Advisory interpreter facts, keyed by provider and immutable image ID. */
  sandboxToolchain?: Record<string, SandboxToolchainFact | null>;
  /** The invocation runs in a worktree other than the one the task's app runner serves (a DAG
   *  issue coder, a merge fixer), so the app shows none of its changes. Computed with appReach. */
  appServesOtherTree?: boolean;
  /** Stack-matching global KB titles, with their descriptions, to advertise. Computed by
   *  resolveTaskDispatch; exposed on the pure resolver only for deterministic
   *  unit tests. Empty means there is nothing to advertise. */
  globalKbDigest?: GlobalKbDigest;
  /** Order providers with a learned `vision: false` LAST, without excluding any.
   *  The soft counterpart to the `vision` capability, for an input that has both
   *  a visual and a textual form (a PDF beside its extracted text): seeing it is
   *  better, and not seeing it still works, so refusing a blind provider outright
   *  would be wrong. */
  preferVision?: boolean;
  /** The task's codex app-server verdicts, or null when the admin switch is off — the per-task
   *  half of codex's steering capability (steeringTransportReady). Computed by
   *  resolveTaskDispatch, which also takes the verdict on a provider's first steerable dispatch;
   *  exposed on the pure resolver only for deterministic unit tests. Absent means none recorded,
   *  which builds `codex exec`. */
  codexAppServer?: CodexAppServerVerdicts | null;
  /** The step's opt-out from per-call agent isolation (`LlmInvocationSpec.agentPool`), passed by
   *  `resolveLlmPhase`. `'*'` means this dispatch needs the whole agent pool visible. */
  agentPool?: '*';
  /** The step judges the change (`LlmInvocationSpec.judgesChange`, set by a prompt step its task
   *  type marked so): its template personas are read from the commit the task started from, never
   *  from the tree this invocation mounts, and a persona that cannot be read fails the step. */
  judgesChange?: true;
  /** A judging step's instruction files as the commit the task started from holds them. Set by
   *  resolveTaskDispatch. */
  judgeInstructions?: JudgeInstructionPlan;
  /** The global agent-isolation switch, resolved by `resolveTaskDispatch`; exposed on the pure
   *  resolver only for deterministic unit tests, like `codexAppServer`. Absent or false means
   *  today's behaviour for every newly dispatched invocation. */
  agentIsolation?: boolean;
  /** Whether the SELECTED provider's repository instruction chain names an agent directory, or
   *  could not be scanned — either way isolation ends. Resolved by `resolveTaskDispatch` after the
   *  provider is known (the file to read is `adapter.rulesFile`) and fed back into one second
   *  `resolveDispatch` pass; exposed on the pure resolver only for tests. */
  instructionsNameAgentPath?: boolean;
  /** Persona bodies read at dispatch from the selected provider's agents directory, keyed by marker
   *  id. Resolved alongside the verdict above and carried on the same second pass. Scanned VERBATIM
   *  by `agentIsolationApplies`: a body that names an agent path ends isolation, because a replacer's
   *  return value is never rescanned and a marker block inside a body reaches the model as written. */
  agentBodies?: Record<string, string>;
  /** Persona bodies read at dispatch for a prompt step's `{{agent:<id>}}` markers, keyed by id, with
   *  the repository-relative path each came from. Resolved by `resolveTaskDispatch` after the
   *  provider is known; exposed on the pure resolver only for tests. Pasted whatever the isolation
   *  decision, and scanned like the built-in bodies when it is made. */
  templatePersonas?: TemplatePersonas;
  /** Persona bodies read at dispatch from the commit the task branched from, for a prompt that names a
   *  declared judging seat, keyed by marker id with the repository-relative path
   *  each came from. Resolved by `resolveTaskDispatch` after the provider is known; exposed on the
   *  pure resolver only for tests. Pasted whatever the isolation decision, in place of the pointer and
   *  of `agentBodies`, and scanned like them when that decision is made. */
  forkPointPersonas?: Record<string, { body: string; rel: string }>;
  /** Set only by a prompt step's dispatch (a `custom.*` step id): the ids of the
   *  `[[HAIVE_TEMPLATE_PERSONA:<id>]]` markers in its RENDERED TEMPLATE, taken before the attachment
   *  notice, ledger and learned guidance are appended. Only these are resolved. Every other marker,
   *  and every marker when this is absent, is text a prompt quoted from elsewhere: no persona is read
   *  for it and it is neutralised in the prompt. */
  promptStepPersonaIds?: readonly string[];
  /** The global switch for putting the provider's effective agent rules at the top of the prompt,
   *  resolved by `resolveTaskDispatch`; exposed on the pure resolver only for tests, like
   *  `agentIsolation`. Absent or false means no block. */
  agentRulesInjection?: boolean;
  /** Set by a dispatch the rules have no business in: the step recap, `01-env-detect` and the model
   *  health canary, whose prompts carry their whole task and whose replies are parsed as they are. */
  skipAgentRules?: boolean;
  /** Set by a dispatch shown the admin-enforced house rules (`houseRulesFor`). Absent means not opted
   *  in: no block, no stamp, no store read for rules. */
  houseRules?: HouseRulesRequest;
  /** What an opted dispatch is shown, computed by `resolveTaskDispatch`; exposed on the pure resolver
   *  only for tests, like `globalKbDigest`. Absent means nothing was resolved: no block, no stamp. */
  houseRuleSelection?: HouseRuleSelection;
  registry?: CliAdapterRegistry;
}

/**
 * Is this invocation agent-ISOLATED? Pure, so the rule is one readable predicate and testable
 * without a database.
 *
 * All seven must hold. Each is a case where hiding the agent directories would take away something
 * the invocation needs, rather than a preference:
 *
 * - the kill switch is on;
 * - it is a `kind: 'prompt'` dispatch — the sub-agent kinds rebuild each sub-step's spec worker-side
 *   from `{cwd, extraEnv, effortLevel}` and no step builds one, so they behave exactly as today;
 * - it declares no `file_write` — the mask is a read-only tmpfs, so an invocation that edits the
 *   project's tree could not edit `.claude/agents/x.md`;
 * - it declares no `subagents` — a dispatch that may spawn native sub-agents keeps the catalog it
 *   spawns from;
 * - neither the prompt (with Haive's own marker blocks stripped) nor any persona body it carries nor
 *   the repository's instruction chain names an agent directory or a file inside one;
 * - the step did not declare `agentPool: '*'`;
 * - nothing the dispatcher adds after this decision names one either: the MCP surface's user server
 *   keys, the global-KB digest's titles and descriptions, the house rules block when one is injected,
 *   and `injectedRules`, the provider's rules block. The rules are passed only once the provider is
 *   known, so the async pre-check runs without them and can only be more permissive than the final
 *   pass.
 */
export function agentIsolationApplies(req: DispatchRequest, injectedRules?: string): boolean {
  if (req.agentIsolation !== true) return false;
  if (req.input.kind !== 'prompt') return false;
  if (req.agentPool === '*') return false;
  if (req.input.capabilities.includes('file_write')) return false;
  if (req.input.capabilities.includes('subagents')) return false;
  // A scan that matched OR could not be completed. Both end isolation.
  if (req.instructionsNameAgentPath === true) return false;
  // Haive's own marker pointers name `.claude/agents/<id>.md` by construction, so they are removed
  // before the scan; only blocks carrying the active nonce are read, so marker-shaped text without it
  // is plain text that DOES reach the model and stays scanned. Bodies are scanned as they are,
  // because they DO reach it unrewritten. A re-fed prompt's
  // stored rules blocks go too: `adaptPrompt` drops them, and the current ones are scanned below.
  if (
    promptNamesAgentPath(
      stripAgentGuidanceBlocks(stripHaivePreamble(req.input.prompt)),
      SANDBOX_WORKDIR,
    )
  )
    return false;
  for (const body of Object.values(req.agentBodies ?? {})) {
    if (promptNamesAgentPath(body, SANDBOX_WORKDIR)) return false;
  }
  for (const { body } of Object.values(req.templatePersonas ?? {})) {
    if (promptNamesAgentPath(body, SANDBOX_WORKDIR)) return false;
  }
  for (const { body } of Object.values(req.forkPointPersonas ?? {})) {
    if (promptNamesAgentPath(body, SANDBOX_WORKDIR)) return false;
  }
  // EXTERNAL text the dispatcher appends AFTER this decision, which the prompt argument cannot answer
  // for. `adaptPrompt` splices in the MCP surface and the global-KB digest once this has returned, and
  // both carry strings Haive did not write: a repository's own `mcpServers` keys, taken verbatim from
  // its `.claude/mcp_settings.json` by `loadUserMcpServers`, and author-written KB titles and
  // descriptions. So a repository could name a server `.claude/agents/foo`, or an author title an
  // entry that way, and reach an isolated invocation's final prompt with a path whose directory the
  // mask then hides.
  //
  // Scanned here rather than after the appends because the decision has to be ONE boolean for the
  // prompt and the mounts alike; `resolveTaskDispatch` resolves both fields before `resolveDispatch`,
  // so they are already on the request and this stays pure and IO-free.
  //
  // ALL user server keys, not only the ones this run would render. `reachableUserServerNames` is what
  // knows the difference, and it needs the emitted-server set, which depends on render options a pure
  // rule does not have — duplicating its shadowing logic would put a second copy of that rule in the
  // tree. Shadowing is also run-time state: a name shadowed today renders tomorrow, so isolation keyed
  // on it would flicker between runs of one repository. The superset costs a dispatch its context
  // saving; the alternative is a scan that disagrees with what renders.
  const externalText = [
    ...Object.keys(req.mcpSurface?.userServers ?? {}),
    ...(req.globalKbDigest?.entries ?? []).flatMap((entry) => [
      entry.title,
      entry.category,
      ...(entry.description ? [entry.description] : []),
    ]),
    ...(req.houseRules && req.houseRuleSelection?.block ? [req.houseRuleSelection.block] : []),
    ...(injectedRules ? [injectedRules] : []),
  ].join('\n');
  if (externalText.length > 0 && promptNamesAgentPath(externalText, SANDBOX_WORKDIR)) return false;
  return true;
}

/** Task-aware production entry point. Tests and pure selection callers may use
 *  resolveDispatch directly with an explicit lspConfigured value. */
export async function resolveTaskDispatch(
  db: Database,
  taskId: string,
  req: DispatchRequest,
  cache?: SnapshotDispatchCache,
  personaBudget = MAX_PERSONA_BODY_BYTES,
): Promise<DispatchPlan> {
  const availableProviders: CliProviderRecord[] = [];
  // A saved pick the composed lock skips never runs, so passing it on lets resolveDispatch record
  // the skip and go on with an allowed CLI, whatever its own access or adapter would have said.
  const savedPickSkipped = async (): Promise<boolean> => {
    if (!req.savedPreference) return false;
    const { composedProviderIds } = await lspDispatchState(db, taskId, [], false);
    const preferred = resolvePreferredProvider({
      ...req,
      composedLspProviderIds: composedProviderIds,
    });
    return preferred.kind === 'use' && preferred.skipped !== null;
  };
  for (const provider of req.providers) {
    if (provider.name === 'muse-code') {
      try {
        await assertMuseCodeDispatchAvailable(db, taskId, provider.id);
      } catch (err) {
        if (provider.id === req.preferredProviderId && (await savedPickSkipped())) {
          availableProviders.push(provider);
          continue;
        }
        // With another CLI picked, this row can never run, so a gate read fault only skips it.
        // Without a pick it may be the implicit default, so the fault stays visible and retryable.
        if (req.preferredProviderId && provider.id !== req.preferredProviderId) continue;
        if (!(err instanceof MuseCodeUnavailableError)) throw err;
        if (provider.id !== req.preferredProviderId) continue;
        throw err;
      }
    }
    if (!cliAdapterRegistry.has(provider.name)) {
      if (provider.id === req.preferredProviderId) {
        if (await savedPickSkipped()) {
          availableProviders.push(provider);
          continue;
        }
        return skipPlan(
          `the selected cli provider "${providerLabel(provider)}" has no execution adapter; choose another CLI`,
        );
      }
      continue;
    }
    availableProviders.push(provider);
  }
  req = { ...req, providers: availableProviders };
  const snapshots = await resolveTaskCommittedSnapshots(db, taskId, req, undefined, cache);
  const clamped = snapshots
    ? {
        ...req,
        toolProfile: snapshotToolProfile(true, req.toolProfile),
        customTools: undefined,
        integrations: undefined,
      }
    : req;
  return resolveTaskDispatchOnTree(db, taskId, clamped, snapshots, personaBudget);
}

type SnapshotDispatchRequest = DispatchRequest & {
  snapshotWorkspace?: ResolvedCommittedSnapshots | null;
};
async function resolveTaskDispatchOnTree(
  db: Database,
  taskId: string,
  req: DispatchRequest,
  snapshotWorkspace: ResolvedCommittedSnapshots | null,
  personaBudget: number,
): Promise<DispatchPlan> {
  // Enforcement reads current facets, shared with the advisory only within this dispatch.
  let taskFacets: ReturnType<typeof resolveTaskFacets> | undefined;
  const resolveFacets = () => (taskFacets ??= resolveTaskFacets(db, taskId));
  const houseRules = req.input.kind === 'prompt' ? req.houseRules : undefined;
  const [
    lspState,
    worktreeGitBoundary,
    mcpSurface,
    globalKb,
    appReach,
    codexAppServer,
    hasRepo,
    agentIsolation,
    agentRulesInjection,
    sandboxToolchain,
  ] = await Promise.all([
    lspDispatchState(
      db,
      taskId,
      req.providers.map((p) => ({ id: p.id, hash: lspProviderIdentity(p) })),
      snapshotWorkspace === null,
    ),
    snapshotWorkspace
      ? false
      : resolveInvocationUsesWorktreeGitBoundary(db, taskId, req.worktreeRel),
    req.toolProfile === 'none'
      ? emptyMcpSurface()
      : resolveMcpSurface(
          db,
          taskId,
          req.toolProfile === 'rag_only',
          req.customTools,
          req.integrations,
          req.input.kind === 'prompt' ? req.claimDispatch : undefined,
        ),
    resolveGlobalKbContext(db, taskId, {
      houseRules: houseRules !== undefined,
      resolveFacets,
    }),
    resolveAppReach(db, taskId),
    resolveCodexAppServerVerdicts(db, taskId),
    taskHasRepository(db, taskId),
    resolveAgentIsolationEnabled(),
    resolveAgentRulesInjectionEnabled(),
    resolveDispatchSandboxToolchain(db, taskId, req.providers, {
      extraEnv: req.invokeOpts.extraEnv,
      resolveFacets,
    }),
  ]);
  // Retry with AI may repair a coding step only in its own worktree.
  if (mcpSurface.claims?.seat === 'repair' && !worktreeGitBoundary) delete mcpSurface.claims;
  const appServesOtherTree =
    isReachableApp(appReach) &&
    (snapshotWorkspace !== null ||
      (req.worktreeRel !== undefined &&
        (await resolveInvocationWorkerTree(db, taskId, req.worktreeRel)) !==
          (await resolveInvocationWorkerTree(db, taskId))));
  const houseRuleSelection = houseRules
    ? await selectForDispatch(
        db,
        taskId,
        houseRules,
        req.worktreeRel,
        globalKb,
        snapshotWorkspace
          ? [
              ...new Set([
                ...snapshotWorkspace.target.tracked,
                ...(snapshotWorkspace.base?.tracked ?? []),
              ]),
            ]
          : undefined,
      )
    : undefined;
  if (houseRuleSelection?.status === 'unavailable') {
    await recordHouseRulesUnavailable(db, taskId, houseRuleSelection.errorClass ?? 'other');
  }
  const resolved: SnapshotDispatchRequest = {
    snapshotWorkspace,
    ...applyTaskDecisions(req, {
      lspReady: lspState.ready,
      composedLspProviderIds: lspState.composedProviderIds,
      worktreeGitBoundary,
      mcpSurface,
      globalKbDigest: globalKb.digest,
      appReach,
      appServesOtherTree,
      sandboxToolchain,
      codexAppServer,
      hasRepo,
      agentIsolation,
      agentRulesInjection,
      houseRuleSelection,
    }),
  };
  const plan = resolveDispatch(resolved);
  // A provider's first steerable codex dispatch in a task is where its app-server transport is
  // checked — for onboarding and workflow tasks that is the model-health canary. The plan is
  // resolved first so the provider ordering decides WHICH provider is probed, instead of a second
  // copy of that ordering here. A probe that reaches no verdict leaves this dispatch on
  // `codex exec`, and the next steerable dispatch tries again.
  const { provider, adapter } = plan;
  if (provider === null || adapter === null) return plan;

  const verdict =
    codexAppServer !== null &&
    req.steeringRequested === true &&
    req.input.kind === 'prompt' &&
    provider.name === 'codex' &&
    currentCodexAppServerVerdict(codexAppServer, provider) === null
      ? await ensureCodexAppServerVerdict(db, taskId, provider, adapter)
      : null;

  // Per-call agent isolation resolves against the SELECTED provider: the instruction file to scan
  // is `adapter.rulesFile` and the agents directory to read is that provider's own. Gathered here
  // and fed back into ONE second pass, together with any codex verdict — early-returning on each
  // would skip the others the moment a task needs both.
  // Declared judging seats consume the shared budget FIRST; quoted/template markers cannot
  // displace their bodies. Both sets join the request before the isolation scan.
  const forkPointed = await resolveForkPointPersonas(
    db,
    taskId,
    resolved,
    provider,
    adapter,
    personaBudget,
  );
  const templated = await resolveTemplatePersonas(
    db,
    taskId,
    resolved,
    provider,
    forkPointed?.used ?? 0,
    personaBudget,
  );
  if (templated !== null && 'failure' in templated) {
    return { ...skipPlan(templated.failure), personaFailure: templated.failure };
  }
  const judged = await resolveJudgeInstructions(db, taskId, resolved);
  if (judged !== null && 'failure' in judged) {
    return { ...skipPlan(judged.failure), personaFailure: judged.failure };
  }
  const withForkPoint: SnapshotDispatchRequest = {
    ...resolved,
    ...(templated ? { templatePersonas: templated.personas } : {}),
    ...(forkPointed ? { forkPointPersonas: forkPointed.personas } : {}),
    ...(judged ? { judgeInstructions: judged.plan } : {}),
  };
  const isolation = await resolveAgentIsolation(
    db,
    taskId,
    withForkPoint,
    provider,
    adapter,
    (templated?.used ?? 0) + (forkPointed?.used ?? 0),
    personaBudget,
  );

  if (
    verdict === null &&
    isolation === null &&
    templated === null &&
    forkPointed === null &&
    judged === null
  ) {
    return plan;
  }
  return resolveDispatch({
    ...withForkPoint,
    ...(verdict ? { codexAppServer: { ...codexAppServer!, [provider.id]: verdict } } : {}),
    ...(isolation ?? {}),
    // A starting instruction file that names an agent directory keeps it unmasked, whatever the
    // change made of that file.
    ...(judged?.plan.namesAgentPath ? { instructionsNameAgentPath: true } : {}),
  });
}

/** The starting instruction files of a step that judges the change, a failure naming why they cannot
 *  be had, or null when it does not judge the change. Fails CLOSED. */
async function resolveJudgeInstructions(
  db: Database,
  taskId: string,
  resolved: SnapshotDispatchRequest,
): Promise<{ plan: JudgeInstructionPlan } | { failure: string } | null> {
  if (!resolved.judgesChange) return null;
  try {
    if (resolved.input.kind !== 'prompt' || resolved.snapshotWorkspace) {
      throw new JudgeInstructionsError('this dispatch cannot mount them over the task checkout');
    }
    const workerTree = await resolveInvocationWorkerTree(db, taskId, resolved.worktreeRel);
    if (workerTree === null) {
      throw new JudgeInstructionsError('the task has no repository checkout to read them from');
    }
    const base = await loadTaskForkBase(db, taskId);
    if (base === null) {
      throw new JudgeInstructionsError(
        'no worktree was set up for this task, so that commit is not recorded',
      );
    }
    const commit = await resolveForkPoint(workerTree, base);
    if (commit === null) {
      const branch = typeof base === 'string' ? base : base.branch;
      throw new JudgeInstructionsError(
        `that commit cannot be resolved from the base branch ${branch}`,
      );
    }
    const mask = await resolvePersonaMaskPolicy(db, taskId, workerTree);
    if (mask === null) {
      throw new JudgeInstructionsError('the secret-mask policy could not be evaluated');
    }
    return { plan: await planJudgeInstructions({ workerTree, commit, ...mask }) };
  } catch (err) {
    if (err instanceof JudgeInstructionsError) return { failure: err.message };
    throw err;
  }
}

/** The bodies behind a prompt step's template markers, a failure naming the first persona that
 *  cannot be pasted, or null when the prompt carries no template marker. Reads the tree this
 *  invocation mounts, under the same mask policy as the built-in bodies, and fails CLOSED. A step
 *  that judges the change reads the commit the task started from instead, and fails when there is
 *  none. */
async function resolveTemplatePersonas(
  db: Database,
  taskId: string,
  resolved: SnapshotDispatchRequest,
  provider: CliProviderRecord,
  priorBytes: number,
  personaBudget: number,
): Promise<{ personas: TemplatePersonas; used: number } | { failure: string } | null> {
  if (resolved.input.kind !== 'prompt') return null;
  const ids = templatePersonaIds(stripHaivePreamble(resolved.input.prompt));
  if (ids.length === 0) return null;

  // A judging step reads the object store of the task's own tree, never a pinned snapshot.
  const snapshot = resolved.judgesChange ? null : resolved.snapshotWorkspace;
  const workerTree =
    snapshot?.target.workerRoot ??
    (await resolveInvocationWorkerTree(db, taskId, resolved.worktreeRel));
  if (workerTree === null) {
    return {
      failure: templatePersonaFailure(
        ids[0]!,
        'the task has no repository checkout to read it from',
      ),
    };
  }
  let commit: string | null = null;
  if (resolved.judgesChange) {
    const why =
      'this step judges the change, so its personas are read from the commit the task started from';
    const base = await loadTaskForkBase(db, taskId);
    if (base === null) {
      return {
        failure: templatePersonaFailure(
          ids[0]!,
          `${why}, but no worktree was set up for this task, so none is recorded`,
        ),
      };
    }
    commit = await resolveForkPoint(workerTree, base);
    if (commit === null) {
      const branch = typeof base === 'string' ? base : base.branch;
      return {
        failure: templatePersonaFailure(
          ids[0]!,
          `${why}, but that commit cannot be resolved from the base branch ${branch}`,
        ),
      };
    }
  }
  const mask = await resolvePersonaMaskPolicy(db, taskId, workerTree, snapshot?.target.tracked);
  if (mask === null) {
    return {
      failure: templatePersonaFailure(ids[0]!, 'the secret-mask policy could not be evaluated'),
    };
  }
  const metadata = getCliProviderMetadata(provider.name);
  const common = {
    workerTree,
    budget: personaBudget - priorBytes,
    providerAgentsDir: metadata.agentFileFormat === 'markdown' ? metadata.projectAgentsDir : null,
    ids,
    policy: mask.policy,
    loadTracked: mask.loadTracked,
  };
  const read = () =>
    commit === null
      ? readTemplatePersonas(common)
      : readForkPointTemplatePersonas({ ...common, commit });
  // Only the file read holds scratch; policy queries and provider probes stay outside it.
  const result = snapshot
    ? await withTaskScratchWorkspace(resolved.snapshotRef!.userId, taskId, read)
    : await read();
  return result.ok ? { personas: result.personas, used: result.used } : { failure: result.failure };
}

/** Resolve only the step's declared judging ids, in declaration order, before templates.
 * Unknown fork points, masked/missing bodies and providers outside the gate yield no persona;
 * prompt text never chooses ids or substitutes the working copy. */
async function resolveForkPointPersonas(
  db: Database,
  taskId: string,
  resolved: SnapshotDispatchRequest,
  provider: CliProviderRecord,
  adapter: BaseCliAdapter,
  personaBudget: number,
): Promise<{ personas: Record<string, { body: string; rel: string }>; used: number } | null> {
  if (resolved.input.kind !== 'prompt' || resolved.snapshotWorkspace) return null;
  const ids = declaredForkPointPersonaIds(resolved.assignedAgentIds);
  if (ids.length === 0) return null;
  // The gate a persona survives at all (see `resolveAgentIsolation`): outside it the marker is the
  // embedded line and there is nothing to paste.
  const metadata = getCliProviderMetadata(provider.name);
  if (
    !metadata.projectAgentsDir ||
    metadata.agentFileFormat !== 'markdown' ||
    !adapter.supportsLsp ||
    (resolved.lspByProvider?.[provider.id] ?? resolved.lspConfigured) !== true
  ) {
    return null;
  }
  const workerTree = await resolveInvocationWorkerTree(db, taskId, resolved.worktreeRel);
  const baseBranch = workerTree === null ? null : await loadTaskForkBase(db, taskId);
  if (workerTree === null || baseBranch === null) return null;
  const mask = await resolvePersonaMaskPolicy(db, taskId, workerTree);
  if (mask === null) return null;
  const { personas, oversized, used } = await readForkPointPersonas({
    workerTree,
    baseBranch,
    projectAgentsDir: metadata.projectAgentsDir,
    ids,
    policy: mask.policy,
    loadTracked: mask.loadTracked,
    budget: personaBudget,
  });
  await recordOversizedPersonas(db, taskId, oversized);
  return { personas, used };
}

/** The instruction verdict and the persona bodies, or null when nothing new was learned.
 *
 *  Runs only when the pure rule already holds on everything that does not need IO, so a dispatch
 *  that is not a candidate — a coder, a sub-agent split, a step declaring `agentPool: '*'`, or a
 *  prompt that already names an agent path — costs no query and no read. The instruction scan comes
 *  FIRST because a match ends isolation and leaves no body worth reading. */
async function resolveAgentIsolation(
  db: Database,
  taskId: string,
  resolved: SnapshotDispatchRequest,
  provider: CliProviderRecord,
  adapter: BaseCliAdapter,
  templateBytes: number,
  personaBudget: number,
): Promise<Pick<DispatchRequest, 'instructionsNameAgentPath' | 'agentBodies'> | null> {
  if (!agentIsolationApplies(resolved)) return null;

  const workerTree =
    resolved.snapshotWorkspace?.target.workerRoot ??
    (await resolveInvocationWorkerTree(db, taskId, resolved.worktreeRel));
  // No repository tree: nothing is mounted, so no agent directory can be read or masked, and the
  // instructions that would name one do not exist either.
  if (workerTree === null) return { instructionsNameAgentPath: false };

  const scan = () =>
    instructionsNameAgentPath({
      workerTree,
      rulesFile: adapter.rulesFile,
      rulesFileMode: adapter.rulesFileMode === 'import' ? 'import' : 'native',
    });
  // A pinned tree that vanished mid-scan would read as naming nothing.
  const namesAgentPath = resolved.snapshotWorkspace
    ? await withTaskScratchWorkspace(resolved.snapshotRef!.userId, taskId, scan)
    : await scan();
  if (namesAgentPath) return { instructionsNameAgentPath: true };

  // A judging seat's persona comes from the fork point, so no body is read from this tree for it. An
  // unused body would still count in the scan above, and a change could name an agent path in one to
  // end the isolation of the review that judges it.
  if (declaredForkPointPersonaIds(resolved.assignedAgentIds).length > 0) {
    return { instructionsNameAgentPath: false };
  }

  // The same four-condition gate today's pointer survives (Decision 1): outside it the prompt is
  // unchanged, so there is no body to read and nothing to paste.
  const metadata = getCliProviderMetadata(provider.name);
  const ids =
    resolved.input.kind === 'prompt'
      ? agentGuidanceIds(stripHaivePreamble(resolved.input.prompt)).filter(
          (id) => declaredForkPointPersonaIds([id]).length === 0,
        )
      : [];
  if (
    ids.length === 0 ||
    !metadata.projectAgentsDir ||
    metadata.agentFileFormat !== 'markdown' ||
    !adapter.supportsLsp ||
    (resolved.lspByProvider?.[provider.id] ?? resolved.lspConfigured) !== true
  ) {
    return { instructionsNameAgentPath: false };
  }

  // Fails CLOSED, unlike the rest of isolation: a policy that cannot be evaluated pastes nothing,
  // because a body already in a prompt cannot be retracted.
  const mask = await resolvePersonaMaskPolicy(
    db,
    taskId,
    workerTree,
    resolved.snapshotWorkspace?.target.tracked,
  );
  if (mask === null) return { instructionsNameAgentPath: false };

  const { bodies, oversized } = await readPersonaBodies({
    workerTree,
    projectAgentsDir: metadata.projectAgentsDir,
    ids,
    policy: mask.policy,
    loadTracked: mask.loadTracked,
    budget: personaBudget - templateBytes,
  });
  await recordOversizedPersonas(db, taskId, oversized);
  return { instructionsNameAgentPath: false, agentBodies: bodies };
}

/** The task's codex app-server verdicts, or null when the admin switch is off or unreadable. Null
 *  keeps every codex run on `codex exec`, which is also what a config fault must do. */
async function resolveCodexAppServerVerdicts(
  db: Database,
  taskId: string,
): Promise<CodexAppServerVerdicts | null> {
  let enabled: boolean;
  try {
    enabled = await configService.getBoolean(CONFIG_KEYS.CODEX_APP_SERVER_ENABLED, true);
  } catch {
    enabled = false;
  }
  return enabled ? loadCodexAppServerVerdicts(db, taskId) : null;
}

/** The providers a dispatch tries, in the order it tries them, after every check that needs no
 *  plan: enabled, the preferred one first then the rest oldest first, an adapter that runs under
 *  CLI auth, and never a model known to be blind for an input that needs vision. */
export function* dispatchCandidates(
  providers: CliProviderRecord[],
  preferredProviderId: string | null,
  opts: { needsVision: boolean; preferVision?: boolean; registry?: CliAdapterRegistry },
): Generator<{ provider: CliProviderRecord; adapter: BaseCliAdapter }> {
  if (disabledProvider(providers, preferredProviderId)) return;
  const registry = opts.registry ?? cliAdapterRegistry;
  const enabled = providers.filter((p) => p.enabled);
  for (const provider of orderProviders(enabled, preferredProviderId, opts.preferVision === true)) {
    if (!registry.has(provider.name)) continue;
    const adapter = registry.get(provider.name);
    if (!adapter.supportsCliAuth) continue;
    // A hard exclusion, not a warning. The remedy for a blind model
    // (NO_VISION_BOUNDARY_PROMPT) tells the agent not to open images at all, so
    // handing it work that DEPENDS on one produces a confident answer that ignored
    // the input — the one failure mode declaring this capability exists to stop.
    if (opts.needsVision && isKnownBlind(provider)) continue;
    yield { provider, adapter };
  }
}

export function resolveDispatch(req: DispatchRequest): DispatchPlan {
  const preferred = resolvePreferredProvider(req);
  if (preferred.kind === 'disabled')
    return skipPlan(
      `the selected cli provider "${providerLabel(preferred.provider)}" is disabled; enable it again or choose another CLI for this step`,
    );
  if (preferred.kind === 'locked') return skipPlan(composedLspLockReason(preferred.label));
  const selected = req.providers.find((p) => p.id === preferred.providerId);
  if (selected && !(req.registry ?? cliAdapterRegistry).has(selected.name))
    return skipPlan(
      `the selected cli provider "${providerLabel(selected)}" has no execution adapter; choose another CLI`,
    );
  const { providerId: preferredId, skipped } = preferred;
  const composedSet = composedLspAllowedSet(req.providers, req.composedLspProviderIds);
  const allowed = req.providers.filter((p) => !composedSet || composedSet.has(p.id));
  const enabled = allowed.filter((p) => p.enabled);

  if (enabled.length === 0) {
    return skipPlan(
      composedSet
        ? composedLspLockReason(null, allowed.map(providerLabel))
        : 'no enabled cli providers',
    );
  }

  const needsSubagents = req.input.capabilities.includes('subagents');
  const needsVision = req.input.capabilities.includes('vision');

  const requiresMcp = req.requiresMcp === true || (req.integrations?.length ?? 0) > 0;
  let sawWithoutMcp = false;
  let sawWithMcp = false;
  let policyTried = false;
  let firstBuildError: ProviderBuildError | null = null;
  for (const { provider, adapter } of dispatchCandidates(enabled, preferredId, {
    needsVision,
    preferVision: req.preferVision,
    registry: req.registry,
  })) {
    // A policy is tried against ONE provider: the one the caller named, else the first candidate.
    // Another provider would run an exact model, effort and denial set it was never checked against,
    // so a provider-dependent skip or build error ends the dispatch instead of passing the policy on.
    if (req.invokeOpts.transportPolicy !== undefined) {
      if (preferredId === null ? policyTried : provider.id !== preferredId) continue;
      policyTried = true;
    }
    if (requiresMcp) {
      if (!adapter.supportsMcp) {
        sawWithoutMcp = true;
        continue;
      }
      sawWithMcp = true;
    }
    let plan: DispatchPlan | null;
    try {
      plan = buildCliSidePlan(
        adapter,
        provider,
        skipped ? { ...req, invokeOpts: { ...req.invokeOpts, effortLevel: undefined } } : req,
        needsSubagents,
      );
    } catch (err) {
      // An explicit pick keeps its failure visible; a plain error is a bug and stays fatal;
      // the first cause is rethrown when nothing builds.
      if (
        !(err instanceof ProviderBuildError) ||
        (req.hasClaimNotices && err instanceof PromptTooLargeError)
      )
        throw err;
      // Task setup may have skipped plugins for Muse; silently running another CLI would
      // contradict that context. Its bounded requests must refuse even for an implicit pick.
      if (provider.id === preferredId || provider.name === 'muse-code') throw err;
      firstBuildError ??= err;
      log.warn(
        { err, providerId: provider.id, providerName: provider.name },
        'provider could not build a command; trying the next candidate',
      );
      continue;
    }
    if (plan) return skipped ? { ...plan, skippedSavedPreference: skipped } : plan;
  }

  if (firstBuildError) throw firstBuildError;

  // Name the capability that went unmet. The runner turns this straight into the
  // step's failure message, and "no provider matched required capabilities" tells
  // the reader nothing about what to change.
  if (sawWithoutMcp && !sawWithMcp) {
    return skipPlan('this step needs MCP servers and no enabled CLI provider can host them');
  }
  return skipPlan(
    needsVision
      ? 'this task has attachments that can only be read by LOOKING at them (an image, or a document no text could be extracted from) and no enabled CLI provider can see images — configure a vision-capable model, or remove those files'
      : 'no provider matched required capabilities',
  );
}

/** Known-blind: a provider whose CURRENT model has already rejected image input.
 *  `resolveModelLimits` returns null once the model is changed, so switching to a
 *  vision model clears the verdict with no separate invalidation step. */
function isKnownBlind(provider: CliProviderRecord): boolean {
  return resolveModelLimits(provider)?.vision === false;
}

function orderProviders(
  providers: CliProviderRecord[],
  preferredId: string | null,
  preferVision: boolean,
): CliProviderRecord[] {
  const ranked = orderByDefaultPriority(providers);
  const preferredFirst =
    preferredId && ranked.some((p) => p.id === preferredId)
      ? [ranked.find((p) => p.id === preferredId)!, ...ranked.filter((p) => p.id !== preferredId)]
      : ranked;
  if (!preferVision) return preferredFirst;
  // A stable partition, so the explicit preference still wins WITHIN each half:
  // the user's chosen provider stays first unless it is the blind one, in which
  // case a sighted provider gets the work and the choice is honoured as far as it
  // can be.
  return [
    ...preferredFirst.filter((p) => !isKnownBlind(p)),
    ...preferredFirst.filter(isKnownBlind),
  ];
}

/** Built-in tools are off for this invocation: the step asked (`disableTools`) or a transport policy
 *  did (`toolsOff`). ANDed with the adapter, which delivers neither if it ignores `disableTools`. */
function builtInToolsDisabled(opts: InvokeOpts | undefined, adapter: BaseCliAdapter): boolean {
  return (
    (opts?.disableTools === true || opts?.transportPolicy?.toolsOff === true) &&
    adapter.supportsDisableTools === true
  );
}

function buildCliSidePlan(
  adapter: BaseCliAdapter,
  provider: CliProviderRecord,
  req: DispatchRequest,
  needsSubagents: boolean,
): DispatchPlan | null {
  const providerMetadata = getCliProviderMetadata(provider.name);
  // Invariant across every invocation this plan builds, and read by TWO consumers below:
  // the retrieval protocol's rag arm and the global KB digest. One const so they cannot
  // disagree — a prompt that says "discover with rag_search" while the digest is withheld
  // describes a surface neither half is looking at.
  const ragWired = adapter.supportsMcp && req.mcpSurface?.rag.enabled === true;
  let toolchainFact = builtInToolsDisabled(req.invokeOpts, adapter)
    ? null
    : toolchainEnvironmentMatches(provider.wrapperContent, {
          ...provider.envVars,
          ...req.invokeOpts.extraEnv,
        })
      ? req.sandboxToolchain?.[provider.id]
      : null;
  const rules = agentRulesFor(req, provider);
  const house = houseRulesInjection(req);
  // One decision for this plan, so the prompt and the mounts cannot disagree: the same boolean
  // chooses whether a persona body replaces the pointer and whether exec masks the directories.
  const isolated = agentIsolationApplies(req, rules.text ?? undefined);
  const adaptPrompt = (
    prompt: string,
    rulesText: string | null = rules.text,
    houseBlock: string | null = house.block,
  ): string => {
    // A stored prompt dispatched again opens with its old rules blocks; every adapter below prepends,
    // so one that newly applies would bury them where the replacement at the end cannot see them.
    const capabilityAdapted = adaptPromptForCliCapabilities(
      stripSandboxToolchain(stripHaivePreamble(prompt)),
      {
        supportsLsp:
          adapter.supportsLsp && (req.lspByProvider?.[provider.id] ?? req.lspConfigured) === true,
        ragWired,
        projectAgentsDir: providerMetadata.projectAgentsDir,
        agentFileFormat: providerMetadata.agentFileFormat,
        isolated,
        agentBodies: req.agentBodies,
        templatePersonas: req.templatePersonas,
        forkPointPersonas: req.forkPointPersonas,
        assignedAgentIds: req.assignedAgentIds,
      },
    );
    // Both boundaries ride the same predicate: an invocation isolated to a worktree is
    // exactly the one that gets the read-only `.git` and `#ddev-generated` masks, so a
    // prompt can never claim a boundary the mount does not enforce (or omit one it does).
    const gitBounded = withWorktreeGitBoundary(capabilityAdapted, req.worktreeGitBoundary === true);
    const ddevBounded = withDdevGeneratedBoundary(gitBounded, req.worktreeGitBoundary === true);
    const judgeBounded = withJudgedInstructions(ddevBounded, req.judgeInstructions, isolated);
    // What the agent CAN reach, stated rather than left to be inferred — the same
    // surface object cli-exec materializes into the sandbox's MCP config. `null` for an
    // adapter that gets no MCP config at all (amp), which now renders the absences
    // rather than nothing: a prompt body that names `rag_search` needs contradicting
    // most exactly where no surface was resolved.
    const mcpBounded = withMcpSurface(
      judgeBounded,
      adapter.supportsMcp ? (req.mcpSurface ?? null) : null,
      // ANDed with the adapter, like `supportsMcp` above and for the same reason: codex,
      // gemini, amp and antigravity ignore `disableTools` outright, so claiming "no search, no
      // file reading, no shell" to one of them tells an agent that still has all three — and
      // amp and antigravity keep their blanket permission flags besides — that it cannot touch
      // a worktree it can.
      {
        noBuiltInTools: builtInToolsDisabled(req.invokeOpts, adapter),
        noRepo: req.hasRepo === false,
        providerName: provider.name,
        // Same predicate as the boundary above, so the prompt cannot claim a user's own `git`
        // server is shadowed by one the worktree gate stops us from wiring.
        hasWorktree: req.worktreeGitBoundary === true,
      },
    );
    // Whether the app can actually be reached, and how. Same reason as the boundaries above:
    // handing an agent a URL without saying what can dial it asserts a capability the sandbox
    // may not have, and a measured run showed agents burning their budget on curl and then
    // falling back to their provider's own web tool, which can never reach a private host.
    // Applied at this choke point so it reaches sub-agent and synthesis prompts too.
    const reachBounded = withAppReach(
      mcpBounded,
      req.appReach ?? null,
      req.appServesOtherTree === true,
    );
    // House standards from other projects, as titles. They live behind rag_search and
    // nowhere else — grep cannot reach them — so they are worth prompt tokens exactly
    // when that tool is actually wired for this invocation. Gated on the resolved
    // surface rather than on prompt wording, so a step that gets no rag server never
    // advertises a door it does not have. Applied at the same choke point as the
    // boundaries above, which is what puts it in front of a model like muse that
    // never picks the tool on its own.
    const toolchainBounded = withSandboxToolchain(reachBounded, toolchainFact);
    const digested =
      ragWired && req.globalKbDigest
        ? withGlobalKbDigest(toolchainBounded, req.globalKbDigest)
        : toolchainBounded;
    // Learned model limitations. Applied here, after the provider is resolved, so it
    // reaches the prompt, every sub-agent prompt and the synthesis prompt alike — and
    // pairs with the tool deny merged into invokeOpts below.
    const bounded = withModelCapabilityBoundary(digested, provider);
    // LAST, so the operator's own rules sit outermost and no rewrite above ever touches them, and the
    // admin's house rules directly under them: both are text a person approved, neither is fenced.
    return withAgentRules(withHouseRules(bounded, houseBlock), rulesText).prompt;
  };

  // A model that cannot read images must not be handed the screenshot tool: the prompt
  // boundary above asks, this enforces. Merged once, before both the prompt and the
  // sub-agent branches, so neither path can drift from the other.
  const visionDenied = visionDisallowedTools(provider);
  const invokeOpts: InvokeOpts =
    visionDenied.length === 0
      ? req.invokeOpts
      : {
          ...req.invokeOpts,
          disallowedTools: [...(req.invokeOpts.disallowedTools ?? []), ...visionDenied],
        };

  // A sub-agent dispatch builds its specs worker-side and cannot carry a transport policy: refuse it
  // rather than run it without one. Deliberately not a ProviderBuildError, so no candidate is skipped.
  if (req.invokeOpts.transportPolicy !== undefined && req.input.kind !== 'prompt')
    refuseUnpolicedPath(provider.name, 'sub-agent dispatch');

  if (req.input.kind === 'prompt') {
    if (needsSubagents && !adapter.supportsSubagents) {
      return null;
    }
    // Steering applies only to a kind:'prompt' dispatch that asked for it, on an adapter that
    // supports it AND whose steering transport is ready for this provider in this task — for codex
    // that is its app-server, verified per task. Sub-agent paths never set steeringRequested.
    const steeringMode =
      (req.steeringRequested ?? false) &&
      adapter.supportsSteering &&
      adapter.steeringTransportReady(provider, { codexAppServer: req.codexAppServer ?? null });
    // Read off the ORIGINAL prompt: adaptPrompt rewrites every marker away, and the stored
    // prompt is the rewritten one.
    const assignedAgentIds = assignedPersonaIds(req, [stripHaivePreamble(req.input.prompt)]);
    let rulesText = rules.text;
    let houseBlock = house.block;
    let sourcePrompt = req.input.prompt;
    let effectivePrompt = adaptPrompt(sourcePrompt, rulesText, houseBlock);
    if (req.promptBudget) {
      const limit = req.promptBudget.maxChars - req.promptBudget.outputReserveChars;
      const overhead = effectivePrompt.length - sourcePrompt.length;
      sourcePrompt = req.promptBudget.repack(limit - overhead);
      effectivePrompt = adaptPrompt(sourcePrompt, rulesText, houseBlock);
      if (effectivePrompt.length > limit) {
        const Refusal = req.hasClaimNotices ? PromptBudgetExceededError : Error;
        throw new Refusal(
          `The prompt exceeds its input budget after reserving output and dispatch instructions (${effectivePrompt.length} > ${limit}; source ${sourcePrompt.length}, overhead ${overhead}).`,
        );
      }
    }
    let agentRules = rules.stamp;
    let houseRules = house.stamp;
    let spec: CliCommandSpec | undefined;
    let toolchainBlock: string | null = null;
    while (spec === undefined) {
      toolchainBlock = toolchainFact ? sandboxToolchainBlock(effectivePrompt) : null;
      if (toolchainFact && !toolchainBlock) {
        toolchainFact = null;
        effectivePrompt = adaptPrompt(sourcePrompt, rulesText, houseBlock);
        continue;
      }
      try {
        spec = adapter.buildCliInvocation(provider, effectivePrompt, {
          ...invokeOpts,
          steeringMode,
        });
      } catch (err) {
        // An argv-only adapter must never fail just because rules push a prompt
        // that fits past that limit: drop the advisory, house rules, then agent rules.
        // This pre-budget contract applies to required steps too; input that still cannot fit fails.
        if (req.hasClaimNotices || !(err instanceof PromptTooLargeError)) throw err;
        if (toolchainFact) {
          toolchainFact = null;
        } else if (houseBlock !== null) {
          houseBlock = null;
          houseRules = house.droppedStamp;
        } else if (agentRules.injected) {
          rulesText = null;
          agentRules = { ...agentRules, injected: false, reason: 'prompt-too-large' };
        } else {
          throw err;
        }
        effectivePrompt = adaptPrompt(sourcePrompt, rulesText, houseBlock);
      }
    }
    assertPolicyStamped(invokeOpts.transportPolicy, spec, provider.name);
    if (toolchainFact && toolchainBlock)
      spec.sandboxToolchain = {
        imageId: toolchainFact.imageId,
        block: toolchainBlock,
        offset: sandboxToolchainOffset(effectivePrompt),
      };
    spec.agentRules = agentRules;
    if (houseRules) spec.houseRules = houseRules;
    if (assignedAgentIds.length > 0) spec.assignedAgentIds = assignedAgentIds;
    if (isolated) spec.maskAgentDefinitions = true;
    if (req.judgeInstructions) {
      spec.judgeInstructions = {
        commit: req.judgeInstructions.commit,
        blockDigest: judgedBlockDigest(req.judgeInstructions),
      };
    }
    // Recorded from the bodies actually pasted: exec rechecks whatever paths are recorded. A built-in
    // body is pasted only when isolated, and only the ids the rewrite could paste are listed, so a
    // marker that fell back to its inline protocol contributes nothing to recheck. A template body
    // is pasted whatever the decision. Every key of `agentBodies` came from this prompt's own marker
    // ids — the reader was handed `agentGuidanceIds(prompt)` and returns only ids it could read — so
    // the keys ARE the pasted set and need no re-filtering.
    // A judging seat's prompt never pastes `agentBodies`; its fork-point bodies are pasted whatever the
    // isolation decision, and exec rechecks their paths like any other.
    const builtInPaths =
      isolated &&
      providerMetadata.projectAgentsDir &&
      req.agentBodies &&
      declaredForkPointPersonaIds(req.assignedAgentIds).length === 0
        ? Object.keys(req.agentBodies).map((id) => `${providerMetadata.projectAgentsDir}/${id}.md`)
        : [];
    const templatePaths = Object.values(req.templatePersonas ?? {}).map((p) => p.rel);
    const forkPointPaths = Object.values(req.forkPointPersonas ?? {}).map((p) => p.rel);
    const pasted = [...new Set([...builtInPaths, ...templatePaths, ...forkPointPaths])];
    if (pasted.length > 0) spec.pastedPersonaPaths = pasted;
    return {
      mode: 'cli',
      providerId: provider.id,
      providerName: provider.name,
      adapter,
      provider,
      invocation: { kind: 'cli', spec },
      ...(adapter.supportsMcp && req.mcpSurface?.claims && !req.mcpSurface.ragOnly
        ? { claimContext: req.mcpSurface.claims }
        : {}),
      effectivePrompt,
      // Same invokeOpts the spec was built from, so the recorded level is the one the CLI got.
      effort: adapter.effortDecision(provider, { ...invokeOpts, steeringMode }),
      reason: 'cli',
    };
  }

  // Splitters can prepend prose (sequential roles and synthesis instructions). Apply the
  // advisory after splitting so each executable prompt still owns a leading block.
  const subAgentFact = toolchainFact;
  toolchainFact = null;
  const subAgentSpec = {
    ...req.input.spec,
    subAgents: req.input.spec.subAgents.map((subAgent) => ({
      ...subAgent,
      prompt: adaptPrompt(subAgent.prompt, null, null),
    })),
    synthesisPrompt: adaptPrompt(req.input.spec.synthesisPrompt, null, null),
  };
  toolchainFact = subAgentFact;
  const assignedAgentIds = assignedPersonaIds(req, [
    ...req.input.spec.subAgents.map((subAgent) => subAgent.prompt),
    req.input.spec.synthesisPrompt,
  ]);
  const split = splitSubAgentForProvider(adapter, provider, subAgentSpec, invokeOpts);
  const cleanInvocation = split.invocation;
  if (toolchainFact) {
    split.invocation = {
      ...cleanInvocation,
      steps: cleanInvocation.steps.map((step) => ({
        ...step,
        prompt: withSandboxToolchain(step.prompt, toolchainFact),
      })),
      synthesis: {
        ...cleanInvocation.synthesis,
        prompt: withSandboxToolchain(cleanInvocation.synthesis.prompt, toolchainFact),
      },
    };
    if (
      [...split.invocation.steps, split.invocation.synthesis].some(
        (step) => !sandboxToolchainBlock(step.prompt),
      )
    ) {
      toolchainFact = null;
      split.invocation = cleanInvocation;
    } else {
      split.invocation.sandboxToolchainImageId = toolchainFact.imageId;
    }
  }
  const invocation =
    assignedAgentIds.length > 0 ? { ...split.invocation, assignedAgentIds } : split.invocation;
  return {
    mode: split.mode === 'native' ? 'cli' : 'subagent_emulated',
    providerId: provider.id,
    providerName: provider.name,
    adapter,
    provider,
    invocation: { kind: 'subagent', spec: invocation },
    effort: adapter.effortDecision(provider, invokeOpts),
    reason: split.reason,
  };
}

/** The provider's effective rules for this dispatch, or null when none go in, and the stamp that
 *  records which it was. The hash is recorded either way, so a run can be matched to the rules its
 *  provider had even when they were not injected. */
function agentRulesFor(
  req: DispatchRequest,
  provider: CliProviderRecord,
): { text: string | null; stamp: AgentRulesStamp } {
  const effective = resolveEffectiveRules(provider.rulesContent ?? '');
  const hash = agentRulesHash(effective);
  if (req.agentRulesInjection !== true) {
    return { text: null, stamp: { hash, injected: false, reason: 'disabled' } };
  }
  if (req.skipAgentRules === true) {
    return { text: null, stamp: { hash, injected: false, reason: 'opt-out' } };
  }
  return { text: effective, stamp: { hash, injected: true } };
}

/** The block this dispatch carries and the stamp that records it, or the stamp for when the CLI
 *  cannot take the block. A dispatch that did not ask records none, one that asked records even an empty one. */
function houseRulesInjection(req: DispatchRequest): {
  block: string | null;
  stamp: HouseRulesStamp | null;
  droppedStamp: HouseRulesStamp | null;
} {
  const { houseRules, houseRuleSelection } = req;
  if (!houseRules || !houseRuleSelection) return { block: null, stamp: null, droppedStamp: null };
  return {
    block: houseRuleSelection.block,
    stamp: houseRulesStampOf(houseRules.mode, houseRuleSelection),
    droppedStamp: houseRulesStampOf(houseRules.mode, houseRuleSelection, true),
  };
}

/** The caller's explicit ids plus every marker id in the given prompts, unique and in code-unit
 *  order. The marker half must come from the prompts BEFORE `adaptPrompt`: the rewrite turns each
 *  marker into the pointer sentence or its fallback line, and the stored prompt is the rewritten
 *  one, so this is the only moment the assignment can be read. */
function assignedPersonaIds(req: DispatchRequest, prompts: string[]): string[] {
  const ids = new Set([
    ...(req.assignedAgentIds ?? []),
    ...Object.keys(req.templatePersonas ?? {}),
  ]);
  if (declaredForkPointPersonaIds(req.assignedAgentIds).length === 0) {
    for (const prompt of prompts) {
      for (const id of agentGuidanceIds(prompt)) {
        if (declaredForkPointPersonaIds([id]).length === 0) ids.add(id);
      }
    }
  }
  return [...ids].sort();
}

/** Display copy for a contract 2 task refused a provider that holds no verified composed image. */
const MAX_DISABLED_PROVIDER_LABELS = 5;

function composedLspLockReason(
  label: string | null,
  disabledLabels: readonly string[] = [],
  labelLimit = MAX_DISABLED_PROVIDER_LABELS,
): string {
  if (label === null && disabledLabels.length > 0) {
    const names = disabledLabels
      .slice(0, labelLimit)
      .map((name) => `"${name}"`)
      .join(', ');
    const more =
      disabledLabels.length > labelLimit ? ` and ${disabledLabels.length - labelLimit} more` : '';
    return `the CLI providers allowed by this task's composed language-server image exist but are disabled: ${names}${more}; re-enable one of them in CLI providers, then Retry this step`;
  }
  const remedy =
    'choose that provider, or start a new task that keeps the language servers in the environment image';
  return label
    ? `the selected cli provider "${label}" cannot launch this task: its language servers live in a composed image only a provider with a verified image for this task can launch; ${remedy}`
    : `no enabled cli provider holds a verified composed image for this task's language servers; ${remedy}`;
}

function skipPlan(reason: string): DispatchPlan {
  return {
    mode: 'skip',
    providerId: null,
    providerName: null,
    adapter: null,
    provider: null,
    invocation: null,
    reason,
  };
}
