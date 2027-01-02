import { announcementsEnabled, announcementTool, canMountClaims } from '@haive/shared/task-claims';
import {
  CLAIMS_MCP_SERVER_JS,
  CLAIMS_MCP_SERVER_PATH,
  CLAIMS_MCP_TOKEN_PATH,
  CLAIMS_MCP_TOOLS_PATH,
} from '../../sandbox/claims-mcp-server.js';
import { appendInvocationStepWarning } from '../../step-engine/step-ownership.js';
import { codexMcpInventory } from '../../sandbox/codex-mcp.js';
import { enqueueClaimParkPoll } from '@haive/shared/task-claims';
import { lspProviderIdentity } from '../../lsp/composed-evidence.js';
import {
  resolveTaskCommittedSnapshots,
  SNAPSHOT_BASE_TARGET,
  type ResolvedCommittedSnapshots,
} from '../../repo/committed-snapshot.js';
import type { CommittedSnapshotRef } from '@haive/shared';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import {
  ensureTaskScratchWorkspace,
  taskMayRunWithoutRepository,
  taskScratchSubpath,
} from '../../repo/scratch-workspace.js';
import { schema, type Database } from '@haive/database';
import {
  CONFIG_KEYS,
  DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS,
  SHARED_VOLUME,
  TASK_JOB_NAMES,
  configService,
  effectiveNetworkPolicy,
  isReadOnlyLocalRepo,
  type CliExecJobPayload,
  type CliNetworkPolicy,
  type CliProviderName,
  type TaskJobPayload,
  volumeName,
} from '@haive/shared';
import {
  defaultDockerRunner,
  type DockerRunner,
  type DockerVolumeMount,
} from '../../sandbox/docker-runner.js';
import { imageCarriesGitMcp } from '../../sandbox/git-mcp-pin.js';
import { resolveSerenaNavigation } from '../../sandbox/serena-navigation.js';
import {
  SANDBOX_WORKDIR,
  SANDBOX_USER_HOME,
  type SandboxExtraFile,
} from '../../sandbox/sandbox-runner.js';
import {
  acceptsMcpServerName,
  buildDefaultMcpServers,
  buildMcpConfigForCli,
  resolveStdioMcpServers,
  emittedDefaultServerNames,
  serversToJsonObject,
} from '../../sandbox/mcp-config.js';
import {
  RAG_MCP_SERVER_JS,
  RAG_MCP_SERVER_PATH,
  RAG_MCP_TOKEN_PATH,
} from '../../sandbox/rag-mcp-server.js';
import {
  CUSTOM_MCP_SERVER_JS,
  CUSTOM_MCP_SERVER_PATH,
  CUSTOM_MCP_TOKEN_PATH,
  CUSTOM_MCP_TOOLS_PATH,
} from '../../sandbox/custom-mcp-server.js';
import {
  INTEGRATIONS_MCP_SERVER_JS,
  INTEGRATIONS_MCP_SERVER_PATH,
  INTEGRATIONS_MCP_TOKEN_PATH,
} from '../../sandbox/integrations-mcp-server.js';
import { CHROME_MCP_PROXY_JS, CHROME_MCP_PROXY_PATH } from '../../sandbox/chrome-mcp-proxy.js';
import { DDEV_MCP_SERVER_JS, DDEV_MCP_SERVER_PATH } from '../../sandbox/ddev-mcp-server.js';
import {
  internalApiUrl,
  resolveMcpSurface,
  type McpProfile,
  type McpSurface,
} from '../../sandbox/mcp-surface.js';
import { runnerBrowserCdpUrl } from '../../sandbox/ddev-runner.js';
import { appRunnerBrowserCdpUrl } from '../../sandbox/app-runner.js';
import { cliAdapterRegistry } from '../../cli-adapters/registry.js';
import type { CliProviderRecord } from '../../cli-adapters/types.js';
import {
  ensureTaskAuthVolumes,
  codexLoginForRun,
  mergeCliMcpIntoTaskVolume,
  mergeGeminiMcpIntoSettings,
  resolveTaskAuthMounts,
  seedRtkInTaskVolume,
  userAuthVolumeExists,
  writeMcpFileIntoTaskVolume,
} from '../../sandbox/task-auth-volume.js';
import {
  keepsVolumeLogin,
  storedLoginRefusal,
  rowLoginDestinations,
} from '../../sandbox/login-destinations.js';
import { getDb } from '../../db.js';
import { getTaskQueue, REDRIVE_RETRY_DELAYS_MS, retrying } from '../task-queue.js';
import { CliLoginRequiredError, log } from './_shared.js';
import { sandboxWorktreePath, splitRepoSubpath } from '../../repo/worktree-paths.js';
import { resolveSandboxImageTag } from './images.js';
import { hasReadyLspBridge } from '../../lsp/configured-lsp.js';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { parseIntegrationBindings } from '@haive/shared/integrations';
import { customToolInputSchema, describeInvalidTools } from '@haive/shared/modularity';
import { resolveCustomToolsEnabled } from '@haive/shared/modularity-server';
import {
  loadPinnedTools,
  pinnedToolsFailure,
} from '../../step-engine/steps/custom/pinned-tools.js';
import { signTaskToken } from '@haive/shared/task-token';
import { ensureSandboxWritableTree } from '../../repo/worktree-permissions.js';
import {
  HOST_REPO_ROOT,
  invocationRepoSubpath,
  invocationUsesWorktreeGitBoundary,
  resolveInvocationWorktreeBranch,
  WORKER_REPO_STORAGE_ROOT,
} from '../../repo/worktree-git-boundary.js';
import { loadRepositoryRoot, resolveTaskWorktree } from '../../repo/task-worktree.js';

export { HOST_REPO_ROOT } from '../../repo/worktree-git-boundary.js';

export async function resolveProviderNameForPayload(
  db: Database,
  payload: CliExecJobPayload,
): Promise<string | null> {
  if (!payload.cliProviderId) return null;
  const row = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, payload.cliProviderId),
    columns: { name: true },
  });
  return row?.name ?? null;
}

interface ProviderRuntimeConfig {
  wrapperContent: string | null;
  sandboxImage: string | null;
  networkPolicy: CliNetworkPolicy | null;
  /** Effective egress allow-set for the CLI's own model/auth servers: the
   *  adapter's declared defaults ∪ the provider's user-added extras. */
  egressDomains: string[];
}

/** Effective egress = adapter-declared model/auth domains ∪ the provider's
 *  user-added extras. Defaults are always re-applied, so a future default
 *  addition auto-applies and clearing the extras can't strand the CLI from its
 *  model. Shared by the cli/agent_mining path and both sub-agent paths. */
export function resolveEffectiveEgressDomains(provider: {
  name: CliProviderName;
  egressDomains?: string[] | null;
}): string[] {
  const defaults = cliAdapterRegistry.has(provider.name)
    ? cliAdapterRegistry.get(provider.name).defaultEgressDomains
    : [];
  return [...new Set([...defaults, ...(provider.egressDomains ?? [])])];
}

export async function loadProviderRuntimeConfig(
  db: Database,
  providerId?: string | null,
  taskId?: string | null,
): Promise<ProviderRuntimeConfig> {
  if (!providerId) {
    return { wrapperContent: null, sandboxImage: null, networkPolicy: null, egressDomains: [] };
  }
  const row = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, providerId),
  });
  if (!row) {
    return { wrapperContent: null, sandboxImage: null, networkPolicy: null, egressDomains: [] };
  }
  const sandboxImage = await resolveSandboxImageTag(db, taskId ?? null, row);
  return {
    wrapperContent: row.wrapperContent ?? null,
    sandboxImage,
    networkPolicy: await resolveTaskEgressOverride(db, taskId, row.networkPolicy),
    egressDomains: resolveEffectiveEgressDomains(row),
  };
}

/** Per-task egress override (plan §5.3). A task may carry `metadata.egress` (a
 *  CliNetworkPolicy) to override its provider's default network policy for THIS
 *  task only — used by kb_author enrichment so the author picks repo-only /
 *  specific-domains / full web access per article. Strictly opt-in: when absent,
 *  the provider policy is returned unchanged, so no other task's behaviour
 *  shifts. The provider's egressDomains (model/auth) are still applied on top, so
 *  the CLI can always reach its own model even under a 'none' override. */
export async function resolveTaskEgressOverride(
  db: Database,
  taskId: string | null | undefined,
  providerPolicy: CliNetworkPolicy | null,
): Promise<CliNetworkPolicy | null> {
  if (!taskId) return providerPolicy;
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { metadata: true },
  });
  return effectiveNetworkPolicy(task?.metadata, providerPolicy);
}

export interface McpResolution {
  files: SandboxExtraFile[];
  /** CLI args the caller must append to spec.args so the binary actually
   *  loads the bind-mounted MCP config (e.g. claude-code's `--mcp-config`). */
  extraArgs: string[];
  /** The spawner adds this to the owned system file after reading the cached image policy. */
  geminiServers?: Record<string, unknown>;
  serenaDeclared?: true;
}

const CDP_PROBE_ATTEMPTS = 3;
const CDP_PROBE_RETRY_MS = 2_000;

/** Resolve the task runner's live headed-browser CDP URL, retrying briefly so a
 *  runner whose desktop is still finishing bring-up (e.g. just recovered after a
 *  worker restart) is connected to rather than prematurely abandoned to the headless
 *  fallback. Returns the first URL that answers, or undefined. Each probe is a single
 *  fast docker-exec curl and only the runner type the task actually has can answer,
 *  so once the desktop is up this returns on the first attempt with no added latency. */
async function resolveRunnerBrowserCdpUrl(taskId: string): Promise<string | undefined> {
  for (let attempt = 0; attempt < CDP_PROBE_ATTEMPTS; attempt += 1) {
    const url = (await runnerBrowserCdpUrl(taskId)) ?? (await appRunnerBrowserCdpUrl(taskId));
    if (url) return url;
    if (attempt < CDP_PROBE_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, CDP_PROBE_RETRY_MS));
    }
  }
  return undefined;
}

/** Clear Haive's volume-backed MCP entries for `toolProfile: 'none'`.
 *
 *  Wiring nothing is not the same as leaving nothing wired. The Claude family and
 *  Antigravity use `bind` delivery, which is self-clearing because its file is written
 *  per invocation. Grok writes into the per-task auth volume, which is destroyed with
 *  the TASK and not with the invocation. So an earlier full-surface dispatch leaves its
 *  servers on disk and the CLI still loads them, while this invocation's prompt states
 *  that nothing is wired. With `00-model-health` at step index 0, that earlier dispatch
 *  is the normal case for Grok. Gemini only needs to retire entries written by older workers.
 *
 *  Each mode clears the way its writer allows. Both merges remove Haive's reserved names
 *  and the marker's names and keep every other entry. `cli-merge` takes an empty server
 *  list. Gemini needs `clear` to say "run even though the map is empty".
 *  Clearing is best-effort throughout, like the writers themselves. */
async function clearVolumeBackedMcp(
  taskId: string,
  providerName: CliProviderName,
  sandboxImage: string | null,
): Promise<void> {
  const config = buildMcpConfigForCli(providerName, [], SANDBOX_USER_HOME, {}, true);
  if (!config) return; // amp wires no MCP at all, so there is nothing to clear
  switch (config.delivery) {
    case 'bind':
      return; // per-invocation file; absent IS cleared
    case 'volume-merge':
      await mergeGeminiMcpIntoSettings(taskId, {}, undefined, { clear: true });
      return;
    case 'cli-merge':
      await mergeCliMcpIntoTaskVolume(taskId, providerName, sandboxImage, []);
      return;
    case 'volume-write':
      await writeMcpFileIntoTaskVolume(taskId, providerName, config.path, config.content);
      return;
  }
}

const RUN_TOKEN_GRACE_SECONDS = 15 * 60;

/** A run's token outlives its timeout by a grace; a run with no timeout keeps the default lifetime of a task token. */
const runTokenLifetime = (timeoutMs: number | undefined): { ttlSeconds?: number } =>
  timeoutMs === undefined
    ? {}
    : { ttlSeconds: Math.ceil(timeoutMs / 1000) + RUN_TOKEN_GRACE_SECONDS };

type CustomRun = Pick<
  CliExecJobPayload,
  'customTools' | 'invocationId' | 'taskStepId' | 'timeoutMs'
>;

export const CUSTOM_TOOLS_UNWIRED_REASON = 'custom-tools-unwired';

const unwired = (cause: string, names: readonly string[]): Error =>
  new Error(
    `${CUSTOM_TOOLS_UNWIRED_REASON}: the tools of this run (${names.join(', ')}) cannot be wired because ${cause}. The CLI was not started; fix that, then retry the step.`,
  );

/** The haive-custom script, tool list and this run's token as sandbox files; throws when the tools the prompt advertises cannot be wired. */
async function resolveCustomFiles(
  db: Database,
  taskId: string,
  run: CustomRun,
  custom: NonNullable<McpSurface['custom']>,
): Promise<SandboxExtraFile[]> {
  const names = custom.tools;
  if (!(await resolveCustomToolsEnabled(configService))) {
    throw unwired('custom tools are switched off on this install', names);
  }
  if (!custom.enabled) {
    throw unwired(
      'CONFIG_ENCRYPTION_KEY is not set on the worker, so their token cannot be signed',
      names,
    );
  }
  if (run.taskStepId === null) throw unwired('the run is not tied to a step', names);
  const step = await db.query.taskSteps.findFirst({
    where: and(eq(schema.taskSteps.id, run.taskStepId), eq(schema.taskSteps.taskId, taskId)),
    columns: { stepId: true },
  });
  if (!step) throw unwired('the step of the run no longer exists', names);
  const { tools: pinnedTools, requiresRepository } = await loadPinnedTools(db, taskId, step.stepId);
  const invalid = pinnedToolsFailure(pinnedTools, requiresRepository);
  if (invalid !== null) throw new Error(invalid);
  const tools = pinnedTools.filter((tool) => names.includes(tool.name));
  if (tools.length === 0) throw unwired('the step has none of them pinned', names);
  const missing = names.filter((name) => !tools.some((tool) => tool.name === name));
  if (missing.length > 0) throw unwired(`the step does not pin ${missing.join(', ')}`, names);
  const token = signTaskToken(
    {
      aud: 'custom-mcp',
      taskId,
      taskStepId: run.taskStepId,
      cliInvocationId: run.invocationId,
      ...runTokenLifetime(run.timeoutMs),
    },
    process.env.CONFIG_ENCRYPTION_KEY as string,
  );
  return [
    { containerPath: CUSTOM_MCP_SERVER_PATH, content: CUSTOM_MCP_SERVER_JS },
    {
      containerPath: CUSTOM_MCP_TOOLS_PATH,
      content: JSON.stringify(
        tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: customToolInputSchema(tool),
        })),
      ),
    },
    { containerPath: CUSTOM_MCP_TOKEN_PATH, content: token },
  ];
}

const INTEGRATIONS_UNWIRED_REASON = 'integrations-unwired';

const integrationsUnwired = (cause: string): Error =>
  new Error(
    `${INTEGRATIONS_UNWIRED_REASON}: the integrations of this run cannot be wired because ${cause}. The CLI was not started; fix that, then retry the step.`,
  );

/** The haive-integrations script and this run's token as sandbox files; null for a run whose invocation carries no stamp, and throws when a stamped one cannot be wired. */
function resolveIntegrationsFiles(
  integrations: unknown,
  taskId: string,
  run: Pick<CustomRun, 'invocationId' | 'taskStepId' | 'timeoutMs'>,
): SandboxExtraFile[] | null {
  if (parseIntegrationBindings(integrations).length === 0) return null;
  const secret = process.env.CONFIG_ENCRYPTION_KEY;
  if (!secret) {
    throw integrationsUnwired(
      "CONFIG_ENCRYPTION_KEY is not set on the worker, so the run's token cannot be signed",
    );
  }
  if (run.taskStepId === null) throw integrationsUnwired('the run is not tied to a step');
  const token = signTaskToken(
    {
      aud: 'integrations',
      taskId,
      taskStepId: run.taskStepId,
      cliInvocationId: run.invocationId,
      ...runTokenLifetime(run.timeoutMs),
    },
    secret,
  );
  return [
    { containerPath: INTEGRATIONS_MCP_SERVER_PATH, content: INTEGRATIONS_MCP_SERVER_JS },
    { containerPath: INTEGRATIONS_MCP_TOKEN_PATH, content: token },
  ];
}

export async function resolveMcpExtraFiles(
  db: Database,
  taskId: string,
  providerName: CliProviderName,
  sandboxWorkdir: string,
  /** The task's resolved sandbox image. Needed only by `cli-merge` providers, whose config is
   *  written by running the CLI's own `mcp add` — the generic helper image has no such binary.
   *  Callers already resolve it for the invocation itself; pass that value rather than a second
   *  lookup, so the merge and the run can never target different images. */
  sandboxImage: string | null,
  /** How much surface this invocation gets. `'rag_only'` restricts it to the haive-rag
   *  server — no chrome-devtools and no user servers — for knowledge-mining invocations,
   *  which are read-only analysis. `'none'` wires nothing at all, for a step that answers
   *  from its prompt alone; handled HERE rather than at each caller so the cli path and
   *  both sub-agent kinds cannot diverge on it again. */
  profile: McpProfile = 'full',
  /** Whether this invocation targets a linked worktree rather than the repo root. Decides
   *  whether the git MCP server is offered at all — see the `includeGit` note below.
   *
   *  Deliberately REQUIRED (no default): the caller already computes it for the gitfile mask,
   *  and a default would let a new call site silently re-advertise a server that cannot work. */
  hasWorktree: boolean,
  /** Whether this task has a REPOSITORY at all. Distinct from `repoMount != null`, which is no
   *  longer the same question: a repo-less task is given an empty scratch workspace, so it has
   *  a mount and nothing to serve from it.
   *
   *  Required for the same reason as `hasWorktree` — a default would let a new call site
   *  silently re-advertise a server that cannot work. */
  hasRepo: boolean,
  /** The run these files are for; only a prompt step's own run names custom tools, and its invocation row may carry integrations. */
  run?: CustomRun,
  workspaceKind?: 'snapshot' | 'scratch' | 'repository' | 'worktree' | 'none',
  selectedProvider?: CliProviderRecord,
  runner: DockerRunner = defaultDockerRunner,
): Promise<McpResolution> {
  // Grok reads a shared task config. A sibling can register the server even after
  // this run clears its entries. Only a granted run gets the tool and private token.
  // A Grok step summary does not come through here (exec-core.ts) and mounts no managed
  // script, haive-rag included; that older gap is accepted, not widened by this server.
  const claimsScript = { containerPath: CLAIMS_MCP_SERVER_PATH, content: CLAIMS_MCP_SERVER_JS };
  const sharedScript = async () =>
    providerName === 'grok' &&
    (await announcementsEnabled({
      taskId,
      taskStepId: run?.taskStepId ?? undefined,
      cliInvocationId: run?.invocationId,
    }))
      ? [claimsScript]
      : [];
  const empty: McpResolution = {
    files: [],
    extraArgs: [],
    ...(providerName === 'gemini' ? { geminiServers: {} } : {}),
  };
  if (profile === 'none') {
    if (providerName === 'codex') return { files: [codexMcpInventory([])], extraArgs: [] };
    await clearVolumeBackedMcp(taskId, providerName, sandboxImage);
    return { ...empty, files: await sharedScript() };
  }
  const ragOnly = profile === 'rag_only' || workspaceKind === 'snapshot';

  // THE decision — shared with the dispatcher, which renders the same object into the
  // prompt. Materialization below must read it rather than re-deriving any part, or a
  // prompt can advertise a server this mount does not wire.
  const surface = await resolveMcpSurface(
    db,
    taskId,
    ragOnly,
    workspaceKind === 'snapshot' ? undefined : run?.customTools,
  );
  const customFiles =
    run && surface.custom ? await resolveCustomFiles(db, taskId, run, surface.custom) : null;
  const invocation =
    run && !ragOnly
      ? await db.query.cliInvocations.findFirst({
          where: eq(schema.cliInvocations.id, run.invocationId),
          columns: { integrations: true, claimContext: true },
        })
      : undefined;
  const integrationsFiles =
    run && !ragOnly ? resolveIntegrationsFiles(invocation?.integrations, taskId, run) : null;
  const secret = process.env.CONFIG_ENCRYPTION_KEY;
  const caller = run?.taskStepId
    ? { taskId, taskStepId: run.taskStepId, cliInvocationId: run.invocationId }
    : null;
  const claimsFiles: SandboxExtraFile[] = [];
  if (
    invocation?.claimContext &&
    caller &&
    secret &&
    hasRepo &&
    (workspaceKind === 'worktree' || workspaceKind === 'repository') &&
    cliAdapterRegistry.has(providerName) &&
    cliAdapterRegistry.get(providerName).supportsMcp &&
    (await canMountClaims(db, caller, invocation.claimContext, hasWorktree))
  ) {
    // Sign only at launch. A file inventory can be serialized without carrying the bearer.
    claimsFiles.push(
      claimsScript,
      { containerPath: CLAIMS_MCP_TOOLS_PATH, content: JSON.stringify(announcementTool) },
      {
        containerPath: CLAIMS_MCP_TOKEN_PATH,
        content: '',
        private: true,
        stdinToken: () =>
          signTaskToken(
            { aud: 'claims-mcp', ...caller, ...runTokenLifetime(run?.timeoutMs) },
            secret,
          ),
      },
    );
  } else if (invocation?.claimContext?.canSend) {
    log.warn(
      { taskId, taskStepId: run?.taskStepId, cliInvocationId: run?.invocationId },
      'claims MCP mount refused',
    );
  }

  const serenaDeclared = await resolveSerenaNavigation(db, {
    taskId,
    providerName,
    sandboxImage,
    ragOnly,
    hasWorktree,
    runner,
  });
  const serena = serenaDeclared ? { serenaDeclared: true as const } : {};

  const ragLspAvailable =
    serenaDeclared ||
    (workspaceKind !== 'snapshot' &&
      cliAdapterRegistry.has(providerName) &&
      cliAdapterRegistry.get(providerName).supportsLsp &&
      (await hasReadyLspBridge(
        db,
        taskId,
        selectedProvider
          ? {
              providerId: selectedProvider.id,
              providerHash: lspProviderIdentity(selectedProvider),
              imageId: sandboxImage,
            }
          : undefined,
      )));

  // When chrome-devtools is on AND the task's runner has a live headed browser
  // (interactive/mcp testing), connect the agent to THAT visible browser instead
  // of self-launching an isolated headless one — so it co-drives what the user
  // watches in the VNC panel. Deliberately NOT part of resolveMcpSurface: this probe
  // costs up to 3 x 2s and only picks browser-url vs headless, never presence, so the
  // dispatcher must not pay for it on every enqueue.
  const chromeDevtoolsBrowserUrl = surface.chromeDevtools.enabled
    ? await resolveRunnerBrowserCdpUrl(taskId)
    : undefined;

  // Which defaults this invocation gets. The rule itself is `emittedDefaultServerNames`, so the
  // surface prompt can answer the same question; the reasoning for each gate stays below.
  const emittedDefaults = emittedDefaultServerNames({
    hasRepo,
    hasGitDirectory: surface.hasGitDirectory,
    hasWorktree,
    ragOnly,
  });

  const gitDeclared =
    emittedDefaults.has('git') && (await imageCarriesGitMcp(sandboxImage, runner));
  if (emittedDefaults.has('git') && !gitDeclared)
    log.warn(
      { image: sandboxImage },
      'sandbox image carries no baked git MCP server, so it is not declared',
    );
  const servers = buildDefaultMcpServers({
    repoPath: sandboxWorkdir,
    // No git server on a worktree, where git cannot work for two independent reasons.
    //
    // worktreeGitfileMask bind-mounts a read-only empty file over the worktree's `.git` as an
    // integrity control, so git answers `fatal: invalid gitfile format` and does not fall back
    // to the parent repo. And even unmasked the gitfile names a HOST path
    // (`gitdir: /var/lib/haive/repos/...`) while the tree is mounted at SANDBOX_WORKDIR, so the
    // gitdir does not exist in any container.
    //
    // MEASURED before this: `"git":"failed"` in the init event of every worktree invocation,
    // with the server reporting `is not a valid Git repository`. The server itself started
    // fine. The cost was a permanently failing entry every agent sees.
    //
    // Keyed on the SAME predicate as the mask, which is the point: gitfile-mask.ts already
    // requires that a prompt cannot claim this boundary for the repo root while a masked
    // worktree omits it, and the MCP surface is the third thing that has to agree.
    //
    // Do NOT "fix" this by pointing the server at the repo root instead. The root is unmasked
    // only because `.git` is a real directory there; a git MCP aimed at it would hand agents a
    // working git behind the commit gate that 10-gate-3-commit and completeMergeHostSide rely
    // on -- exactly what the mask exists to prevent, reached through a different door.
    //
    // Nor on a rag-only invocation, where git WOULD work (those run at the root) and is still
    // dead weight: `ragOnly` is the step declaring read-only analysis that "should reach nothing
    // but rag_search", and a report-only agent has nothing to commit. It is not free — every
    // announced tool is one the CLI carries, and MEASURED on claude-code 2.1.261 the 11 tools it
    // loads eagerly are fixed, so the 11 this server adds land in the DEFERRED set an agent has
    // to spend a `ToolSearch` call to reach past. MEASURED on one plan-build fan-out: 13 agents,
    // zero `mcp__git__*` calls and zero `mcp__filesystem__*` calls, against 6 `rag_search`.
    // `filesystem` is deliberately left alone — its tools duplicate file reads the CLIs have
    // natively, but "GROUND on disk" is the one thing every one of these agents must still do.
    // ...and never without a repository: `hasWorktree` is false for a repo-less task too, so
    // this alone would point `mcp-server-git` at the empty scratch workspace and reproduce
    // exactly the `"git":"failed"` / `is not a valid Git repository` entry the gate above
    // exists to prevent.
    // At a repository root, an fs-safe lookup anchored at its storage root must also prove
    // `.git` is a real directory: an absent entry, gitfile or link cannot start the server.
    includeGit: gitDeclared,
    includeSerena: serenaDeclared,
    // `filesystem` survives a rag-only run because grounding on disk is still the job. A
    // REPO-LESS run is the one case where that argument runs out: its workspace is an empty
    // scratch directory, so the server would announce eleven tools over nothing. Declaring it
    // is not free either — the CLI reports a server that failed to start, and exec-core then
    // refuses to trust the whole run (MEASURED: three kb_author invocations returned a correct
    // article and were discarded as `filesystem: failed`).
    includeFilesystem: emittedDefaults.has('filesystem'),
    includeChromeDevtools: surface.chromeDevtools.enabled,
    chromeDevtoolsBrowserUrl,
    chromeDevtoolsMcpVersion: surface.chromeDevtools.version,
    chromeDevtoolsBodyProxyPath: CHROME_MCP_PROXY_PATH,
    chromeDevtoolsToolTimeoutMs: await configService.getNumber(
      CONFIG_KEYS.CHROME_MCP_TOOL_TIMEOUT_MS,
      DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS,
    ),
    includeRagSearch: surface.rag.enabled,
    ragServerPath: RAG_MCP_SERVER_PATH,
    ragApiUrl: surface.rag.apiUrl,
    ragToken: surface.rag.token,
    ragLspAvailable,
    includeDdevControl: surface.ddevControl.enabled,
    ddevControlServerPath: DDEV_MCP_SERVER_PATH,
    ddevApiUrl: surface.ddevControl.apiUrl,
    ddevToken: surface.ddevControl.token,
    includeCustomTools: customFiles !== null,
    customServerPath: CUSTOM_MCP_SERVER_PATH,
    customApiUrl: surface.custom?.apiUrl,
    // Grok reads ONE MCP config per task, and every run rewrites its managed entries. A run
    // without a grant must still write the claims entry while announcements are on, or it
    // removes the entry from under a granted sibling (a DAG reviewer beside a fix coder)
    // before that coder starts. The entry is inert without the run's private token.
    claimsApiUrl:
      claimsFiles.length || (await sharedScript()).length ? internalApiUrl() : undefined,
    includeIntegrations: integrationsFiles !== null,
    integrationsServerPath: INTEGRATIONS_MCP_SERVER_PATH,
    integrationsApiUrl: internalApiUrl(),
  });

  // User's custom MCP servers (.claude/mcp_settings.json) merged additively so
  // the generated --strict-mcp-config bundle doesn't shadow them. Haive's
  // reserved servers win on name collision (see serversToJsonObject). Empty for
  // rag-only invocations so they reach nothing but RAG.
  let userServers = surface.userServers;
  if (providerName === 'gemini') {
    // Count rejected keys before serversToJsonObject assigns them to a plain object.
    const entries = Object.entries(userServers);
    const accepted = entries.filter(([name]) => acceptsMcpServerName(providerName, name));
    const count = entries.length - accepted.length;
    if (count) {
      log.warn({ taskId, count }, 'Skipped unsafe Gemini MCP server names');
      userServers = Object.fromEntries(accepted);
    }
  }

  if (servers.length === 0 && Object.keys(userServers).length === 0) {
    if (providerName === 'codex') return { files: [codexMcpInventory([])], extraArgs: [] };
    await clearVolumeBackedMcp(taskId, providerName, sandboxImage);
    return { ...empty, files: await sharedScript() };
  }

  // The haive-rag proxy is a bind-mounted script run via `node`; ship it
  // whenever rag is enabled so the MCP server command resolves.
  const ragFiles: SandboxExtraFile[] = surface.rag.enabled
    ? [
        { containerPath: RAG_MCP_SERVER_PATH, content: RAG_MCP_SERVER_JS },
        {
          containerPath: RAG_MCP_TOKEN_PATH,
          content:
            run?.taskStepId && process.env.CONFIG_ENCRYPTION_KEY
              ? signTaskToken(
                  {
                    aud: 'rag',
                    taskId,
                    taskStepId: run.taskStepId,
                    cliInvocationId: run.invocationId,
                  },
                  process.env.CONFIG_ENCRYPTION_KEY,
                )
              : surface.rag.token,
        },
      ]
    : [];
  const ddevFiles: SandboxExtraFile[] = surface.ddevControl.enabled
    ? [{ containerPath: DDEV_MCP_SERVER_PATH, content: DDEV_MCP_SERVER_JS }]
    : [];
  // Same deal for the chrome-devtools body proxy: the server's command is `node <path>`,
  // so the file has to exist or the MCP server would not start at all.
  const chromeFiles: SandboxExtraFile[] = surface.chromeDevtools.enabled
    ? [{ containerPath: CHROME_MCP_PROXY_PATH, content: CHROME_MCP_PROXY_JS }]
    : [];

  // ONE list, spread at every return below. Each delivery mode returns its own `files`, so
  // three separate arrays combined per-site is where a newly added server quietly misses a
  // branch -- and a missing script file means its MCP server does not start at all.
  const serverFiles: SandboxExtraFile[] = [
    ...ragFiles,
    ...ddevFiles,
    ...chromeFiles,
    ...(customFiles ?? []),
    ...(claimsFiles.length ? claimsFiles : await sharedScript()),
    ...(integrationsFiles ?? []),
  ];

  const config = buildMcpConfigForCli(providerName, servers, SANDBOX_USER_HOME, userServers);

  // Best-effort for every run but one naming custom tools or carrying a stamp, which cannot start without its entry.
  const writeFailure = "the CLI's MCP configuration could not be written to its task volume";
  const requireWritten = (written: boolean, cause = writeFailure): void => {
    if (written) return;
    if (surface.custom) throw unwired(cause, surface.custom.tools);
    if (integrationsFiles !== null) throw integrationsUnwired(cause);
  };

  if (!config) {
    requireWritten(false, `${providerName} has no MCP configuration; use another CLI`);
    return empty;
  }

  // Codex gets an exact inventory AFTER its private home is copied. Never prepare MCP in
  // the shared task volume: inherited terminal entries lack our marker, and siblings race.
  if (providerName === 'codex') {
    return {
      files: [
        codexMcpInventory(resolveStdioMcpServers(servers, userServers), {
          ...(surface.custom
            ? {
                'haive-custom': unwired('codex MCP configuration failed', surface.custom.tools)
                  .message,
              }
            : {}),
          ...(integrationsFiles !== null
            ? {
                'haive-integrations': integrationsUnwired('codex MCP configuration failed').message,
              }
            : {}),
        }),
        ...serverFiles,
      ],
      extraArgs: [],
      ...serena,
    };
  }

  // A config nested in an auth volume must never be shadowed with an MCP-only bind mount.
  switch (config.delivery) {
    case 'volume-merge':
      // Earlier workers wrote reserved and marker-owned names here. The cleanup is
      // identical for every sibling and never receives a run's servers.
      requireWritten(
        await mergeGeminiMcpIntoSettings(taskId, {}, undefined, { clear: true }),
        'legacy Gemini MCP entries could not be cleared from the task volume',
      );
      return {
        files: serverFiles,
        extraArgs: [],
        ...serena,
        geminiServers: serversToJsonObject(servers, userServers),
      };
    case 'cli-merge': {
      const diagnostics = { failedNames: [] as readonly string[] };
      const merged = await mergeCliMcpIntoTaskVolume(
        taskId,
        providerName,
        sandboxImage,
        resolveStdioMcpServers(servers, userServers),
        undefined,
        diagnostics,
      );
      const failed = diagnostics.failedNames;
      if (!failed.length) {
        // A missing volume or interrupted helper cannot confirm any required registration.
        requireWritten(merged);
      } else if (!merged) {
        const required = failed.filter(
          (name) =>
            (name === 'haive-custom' && surface.custom) ||
            (name === 'haive-integrations' && integrationsFiles !== null),
        );
        if (required.length) {
          const cause = `${writeFailure} (the \`mcp add\` of ${describeInvalidTools(required)} failed)`;
          if (surface.custom && required.includes('haive-custom'))
            throw unwired(cause, surface.custom.tools);
          throw integrationsUnwired(cause);
        }
        // The prompt was built at dispatch. Attribute a shared merge failure to each affected run.
        if (run?.invocationId) {
          const { invocationId, taskStepId } = run;
          log.warn(
            { taskId, invocationId, failedNames: failed },
            'Grok optional MCP registration failed',
          );
          if (taskStepId) {
            const note = `Grok could not register ${describeInvalidTools(failed)}. This run continued without the associated MCP tools.`;
            await appendInvocationStepWarning(db, invocationId, taskStepId, note).catch((err) => {
              log.warn({ err, invocationId }, 'could not add the MCP step warning');
            });
          }
        }
      }
      return { files: serverFiles, extraArgs: [], ...serena };
    }
    case 'volume-write':
      requireWritten(
        await writeMcpFileIntoTaskVolume(taskId, providerName, config.path, config.content),
      );
      return { files: serverFiles, extraArgs: [], ...serena };
    case 'bind':
      return {
        files: [{ containerPath: config.path, content: config.content }, ...serverFiles],
        extraArgs: config.cliArgs ?? [],
        ...serena,
      };
  }
}

const REPO_VOLUME_NAME = volumeName(SHARED_VOLUME.repos);
const REPO_MOUNT_TARGET = SANDBOX_WORKDIR;
const HOST_REPO_ROOT_REAL = process.env.HOST_REPO_ROOT_REAL ?? process.env.HOME ?? '/';

export async function resolveTaskRepoMount(
  db: Database,
  taskId: string,
): Promise<DockerVolumeMount | null> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { userId: true, repositoryId: true, type: true, metadata: true },
  });
  if (!task) return null;
  if (!task.repositoryId) {
    // A task type allowed to run with no repository still gets a working directory — see
    // ensureTaskScratchWorkspace. Anything else keeps the old `null`.
    //
    // CREATED here, not merely named. Docker REFUSES a volume-subpath that does not exist
    // (MEASURED: `cannot access path ... no such file or directory`), and this resolver has a
    // caller that runs before `resolveTaskContext` ever does — the human Terminal, which is
    // worktree-gated only for `workflow`/`run_app`, so a repo-less kb_author shell can be
    // opened while the task is still `created`. Ensuring is idempotent, so the task path pays
    // a mkdir it would have done anyway.
    // The TYPE is only half of it: an anchored task whose repository was deleted arrives with the
    // same null column, and giving it a fresh empty workspace presents a recovery shell that was
    // never its workspace. The Terminal reaches this resolver without going through
    // `resolveTaskContext`, so its guard does not cover this route.
    if (!taskMayRunWithoutRepository(task)) return null;
    await ensureTaskScratchWorkspace(task.userId, taskId);
    return {
      source: REPO_VOLUME_NAME,
      target: REPO_MOUNT_TARGET,
      subpath: taskScratchSubpath(task.userId, taskId),
    };
  }

  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId),
    columns: { source: true, storagePath: true, localPath: true },
  });
  if (!repo) return null;

  const storagePath = repo.storagePath ?? repo.localPath;

  // Local-path repos: storagePath starts with HOST_REPO_ROOT (e.g. /host-fs/...).
  // For Docker-in-Docker the sandbox needs a bind mount from the real host path.
  if (storagePath && storagePath.startsWith(HOST_REPO_ROOT + '/')) {
    const relativePart = storagePath.slice(HOST_REPO_ROOT.length);
    const hostPath = HOST_REPO_ROOT_REAL + relativePart;
    return {
      source: hostPath,
      target: REPO_MOUNT_TARGET,
      readOnly: true,
    };
  }

  // Volume-based repos (uploaded / cloned): use named volume with subpath
  return {
    source: REPO_VOLUME_NAME,
    target: REPO_MOUNT_TARGET,
    subpath: `${task.userId}/${task.repositoryId}`,
  };
}

/** Repo mount for ONE cli-exec invocation, isolated to a single git worktree.
 *
 *  Unlike resolveTaskRepoMount (which mounts the whole repo root and is what the
 *  human terminal uses), this mounts ONLY the invocation's target worktree at
 *  REPO_MOUNT_TARGET, so the agent cannot see the repo-root checkout, sibling
 *  worktrees, or the repo's real .git. `worktreeSubpath` names the worktree
 *  (a DAG issue / merge integration / --base worktree); when unset it defaults to
 *  the task's FEATURE worktree, computed directly from tasks.worktreeBranch — the
 *  same value resolveTaskSandboxWorkdir already trusts, so it survives a Retry that
 *  nulls the 01-worktree-setup step output (no dependency on that output).
 *
 *  Falls back to the repo root (hasWorktree=false) when the task has no worktree
 *  (onboarding) and for read-only local-path repos (bound :ro end to end, so no
 *  worktree work happens there). The caller sets `-w` to REPO_MOUNT_TARGET and drives
 *  the gitfile mask off hasWorktree. */
export async function resolveInvocationRepoMount(
  db: Database,
  taskId: string,
  worktreeRel?: string,
  refs: {
    snapshotRef?: CommittedSnapshotRef | null;
    baseSnapshotRef?: CommittedSnapshotRef | null;
  } = {},
): Promise<{
  repoMount: DockerVolumeMount | null;
  hasWorktree: boolean;
  hasRepo: boolean;
  workspaceKind: 'snapshot' | 'scratch' | 'repository' | 'worktree' | 'none';
  snapshots?: ResolvedCommittedSnapshots;
  baseMount?: DockerVolumeMount | null;
}> {
  const snapshots = await resolveTaskCommittedSnapshots(db, taskId, refs);
  if (snapshots)
    return {
      repoMount: {
        source: REPO_VOLUME_NAME,
        target: REPO_MOUNT_TARGET,
        subpath: snapshots.target.subpath,
        readOnly: true,
      },
      baseMount: snapshots.base
        ? {
            source: REPO_VOLUME_NAME,
            target: SNAPSHOT_BASE_TARGET,
            subpath: snapshots.base.subpath,
            readOnly: true,
          }
        : null,
      hasWorktree: false,
      hasRepo: true,
      workspaceKind: 'snapshot',
      snapshots,
    };
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: {
      userId: true,
      repositoryId: true,
      worktreeBranch: true,
      worktreePath: true,
      type: true,
      metadata: true,
    },
  });
  if (!task) return { repoMount: null, hasWorktree: false, hasRepo: false, workspaceKind: 'none' };
  if (!task.repositoryId) {
    // `hasRepo` is separate from "there is a mount" precisely because of this branch: a
    // repo-less task DOES get a mount (an empty scratch workspace), so a null check on
    // repoMount can no longer answer "is there a repository here".
    if (!taskMayRunWithoutRepository(task)) {
      return { repoMount: null, hasWorktree: false, hasRepo: false, workspaceKind: 'none' };
    }
    // Same reason as resolveTaskRepoMount: the directory has to EXIST before docker will
    // mount the subpath, and ensuring is idempotent.
    await ensureTaskScratchWorkspace(task.userId, taskId);
    return {
      repoMount: {
        source: REPO_VOLUME_NAME,
        target: REPO_MOUNT_TARGET,
        subpath: taskScratchSubpath(task.userId, taskId),
      },
      hasWorktree: false,
      hasRepo: false,
      workspaceKind: 'scratch',
    };
  }

  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, task.repositoryId),
    columns: { source: true, storagePath: true, localPath: true },
  });
  if (!repo) return { repoMount: null, hasWorktree: false, hasRepo: false, workspaceKind: 'none' };

  const storagePath = repo.storagePath ?? repo.localPath;

  // Local-path repos are mounted read-only into the sandbox (the worker's own `/host-fs`
  // mount is read-write), so no agent edits a worktree there — mount the repo root
  // read-only, same as resolveTaskRepoMount. Nothing to isolate.
  if (storagePath && storagePath.startsWith(HOST_REPO_ROOT + '/')) {
    const relativePart = storagePath.slice(HOST_REPO_ROOT.length);
    const hostPath = HOST_REPO_ROOT_REAL + relativePart;
    return {
      repoMount: { source: hostPath, target: REPO_MOUNT_TARGET, readOnly: true },
      hasWorktree: false,
      hasRepo: true,
      workspaceKind: 'repository',
    };
  }

  // Volume repo: mount ONLY the worktree subpath at the workdir root. Override wins
  // (DAG sibling / merge integration); otherwise the feature worktree from the branch;
  // otherwise the bare repo-root subpath (a task with no worktree — onboarding).
  // The rule itself lives in invocationRepoSubpath (repo/worktree-git-boundary.ts): the
  // dispatcher needs the same answer and cannot import this file.
  const worktreeBranch = await resolveInvocationWorktreeBranch(
    db,
    taskId,
    { ...task, repositoryId: task.repositoryId },
    worktreeRel,
  );
  const subpath = invocationRepoSubpath({
    storagePath: repo.storagePath,
    localPath: repo.localPath,
    userId: task.userId,
    repositoryId: task.repositoryId,
    worktreeBranch,
    worktreeRel,
  });
  // A local-path repo is the only case it declines, and that branch returned above. Narrowed
  // rather than asserted, so a change to either side surfaces as no mount instead of a wrong one.
  if (subpath === undefined)
    return { repoMount: null, hasWorktree: false, hasRepo: true, workspaceKind: 'repository' };
  // A linked worktree lives under WORKTREE_SUBDIR and its `.git` is a gitfile (mask it);
  // the repo root — onboarding, or a 12-cleanup merge that runs at the parent checkout —
  // has a `.git` DIRECTORY and must NOT be masked. Key the signal on the mounted path so a
  // repo-root override (worktreeSubpath = "<userId>/<repoId>") is correctly hasWorktree=false.
  const hasWorktree = invocationUsesWorktreeGitBoundary({
    storagePath: repo.storagePath,
    localPath: repo.localPath,
    worktreeBranch,
    worktreeRel,
  });

  return {
    repoMount: { source: REPO_VOLUME_NAME, target: REPO_MOUNT_TARGET, subpath },
    hasWorktree,
    hasRepo: true,
    workspaceKind: hasWorktree ? 'worktree' : 'repository',
  };
}

/** Resolve the workdir mount for a standalone (taskless) repository terminal.
 *  Mirrors resolveTaskRepoMount but keyed on a repositoryId and mounted
 *  WRITABLE so the user can edit/commit/push. Returns null when the repo is not
 *  owned by the user, isn't ready, or is a read-only local-path repo — those
 *  are bound read-only end to end (host fs is `:ro` in the worker) so they
 *  cannot support a write/commit terminal. Writable-local repos live in the
 *  volume and DO get a mount. The caller rejects on null. */
export async function resolveRepoMount(
  db: Database,
  repositoryId: string,
  userId: string,
): Promise<DockerVolumeMount | null> {
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: {
      userId: true,
      source: true,
      status: true,
      storagePath: true,
      localPath: true,
      writable: true,
    },
  });
  if (!repo) return null;
  if (repo.userId !== userId) return null;
  if (repo.status !== 'ready') return null;
  if (isReadOnlyLocalRepo(repo)) return null;

  // Defensive: a non-local repo whose storage still resolves under the host
  // bind root would also be read-only — treat it as unsupported.
  const storagePath = repo.storagePath ?? repo.localPath;
  if (storagePath && storagePath.startsWith(HOST_REPO_ROOT + '/')) return null;

  return {
    source: REPO_VOLUME_NAME,
    target: REPO_MOUNT_TARGET,
    subpath: `${userId}/${repositoryId}`,
    readOnly: false,
  };
}

/** Re-exported from `repo/worktree-git-boundary.ts`, where they moved so the dispatcher can
 *  reach them: this file reaches the dispatcher back through `task-queue.ts` ->
 *  `step-engine/index.ts` -> `step-runner.ts`, so importing it there would close a cycle.
 *  Kept re-exported here because every mask that scans what the sandbox mounts imports them
 *  from this module. */
export {
  WORKER_REPO_STORAGE_ROOT,
  invocationRepoSubpath,
  resolveInvocationWorkerRoot,
} from '../../repo/worktree-git-boundary.js';

/** Make the repo-volume subpath writable by 1000:1000 (the `node` user the
 *  sandbox CLI runs as). Named volumes default to root-owned content,
 *  and the sandbox runs CLIs as `node` (sandbox-runner.ts), so any LLM that
 *  tries to write into `.claude/`, `.gemini/`, `.codex/`, etc. inside the
 *  workdir fails with EACCES and may pivot to writing under `/tmp/` instead,
 *  losing the artifacts. Idempotence is determined from the actual tree-root
 *  ownership, never an in-repository marker: that marker can be committed and
 *  then copied into a fresh root-owned worktree. Bind-mounted local-path repos
 *  are skipped — they're mounted read-only and chowning would mutate the
 *  user's host filesystem. Failure is fatal so an unwritable agent run cannot
 *  be misreported later as completed implementation debt. */
export async function ensureRepoMountWritable(repoMount: DockerVolumeMount | null): Promise<void> {
  if (!repoMount || repoMount.readOnly) return;
  if (repoMount.source !== REPO_VOLUME_NAME) return;
  if (!repoMount.subpath) return;

  // The repository root is the anchor; a worktree tail in the subpath is walked, never joined.
  const { anchor, rel } = splitRepoSubpath(WORKER_REPO_STORAGE_ROOT, repoMount.subpath);
  const workerVolumePath = join(WORKER_REPO_STORAGE_ROOT, repoMount.subpath);
  try {
    const before = await lstatNoFollow(anchor, rel, { strict: true });
    await ensureSandboxWritableTree(anchor, rel);
    const after = await lstatNoFollow(anchor, rel, { strict: true });
    if (
      before !== null &&
      after !== null &&
      (before.stats.uid !== after.stats.uid ||
        before.stats.gid !== after.stats.gid ||
        (before.stats.mode & 0o777) !== (after.stats.mode & 0o777))
    ) {
      log.info({ workerVolumePath }, 'repaired repo volume access for node user (1000:1000)');
    }
  } catch (err) {
    log.error({ err, workerVolumePath }, 'repo volume is not writable by sandbox user');
    throw err;
  }
}

export async function resolveTaskSandboxWorkdir(db: Database, taskId: string): Promise<string> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { userId: true, repositoryId: true, worktreeBranch: true, worktreePath: true },
  });
  if (task?.repositoryId) {
    const worktree = await resolveTaskWorktree(
      db,
      { taskId, columnBranch: task.worktreeBranch, columnPath: task.worktreePath },
      await loadRepositoryRoot(db, task.repositoryId),
    );
    return worktree.kind === 'worktree'
      ? sandboxWorktreePath(SANDBOX_WORKDIR, worktree.branch)
      : SANDBOX_WORKDIR;
  }

  const row = await db.query.taskSteps.findFirst({
    where: and(
      eq(schema.taskSteps.taskId, taskId),
      eq(schema.taskSteps.stepId, '01-worktree-setup'),
    ),
    columns: { output: true },
  });
  const output = row?.output as { sandboxWorktreePath?: string } | null;
  if (output?.sandboxWorktreePath) return output.sandboxWorktreePath;

  // A Retry cascade nulls that step output (_step-reset) while the worktree stays on
  // disk. Falling straight through to SANDBOX_WORKDIR would run the agent in the
  // PARENT checkout instead of its worktree, and would silently drop the worktree
  // gitfile mask. The task row survives a reset; rebuild the path from the branch.
  if (task?.worktreeBranch) return sandboxWorktreePath(SANDBOX_WORKDIR, task.worktreeBranch);
  return SANDBOX_WORKDIR;
}

const STATUS_THROTTLE_MS = 2_000;
const STATUS_STALE_MS = 30_000;
export const STATUS_DEFAULT_MESSAGE = 'Waiting for AI analysis...';

export function createStepStatusUpdater(
  db: Database,
  taskStepId: string,
  invocationId?: string | null,
): (message: string) => void {
  let lastFlush = 0;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let staleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastMessage = '';

  const writeStatus = (message: string): void => {
    const truncated = message.length > 200 ? message.slice(0, 200) + '...' : message;
    lastFlush = Date.now();
    db.update(schema.taskSteps)
      .set({ statusMessage: truncated, updatedAt: new Date() })
      .where(eq(schema.taskSteps.id, taskStepId))
      .catch((err: unknown) => {
        log.warn({ err, taskStepId }, 'failed to update step status');
      });
    // Also stamp THIS invocation's own status so each terminal shows what its own
    // agent is doing — the step status is shared/last-writer-wins (fine for the
    // step header, useless per-terminal when agents mine in parallel).
    if (invocationId) {
      db.update(schema.cliInvocations)
        .set({ statusMessage: truncated })
        .where(eq(schema.cliInvocations.id, invocationId))
        .catch((err: unknown) => {
          log.warn({ err, invocationId }, 'failed to update invocation status');
        });
    }
  };

  const flush = (): void => {
    if (!lastMessage) return;
    writeStatus(lastMessage);
  };

  const resetStaleTimer = (): void => {
    if (staleTimer) clearTimeout(staleTimer);
    staleTimer = setTimeout(() => {
      staleTimer = null;
      writeStatus(STATUS_DEFAULT_MESSAGE);
    }, STATUS_STALE_MS);
  };

  return (message: string): void => {
    lastMessage = message;
    resetStaleTimer();
    const now = Date.now();
    if (now - lastFlush >= STATUS_THROTTLE_MS) {
      if (pending) clearTimeout(pending);
      pending = null;
      flush();
    } else if (!pending) {
      pending = setTimeout(
        () => {
          pending = null;
          flush();
        },
        STATUS_THROTTLE_MS - (now - lastFlush),
      );
    }
  };
}

export async function resolveAuthMounts(
  db: Database,
  provider: CliProviderRecord,
  taskId: string,
  sandboxImage: string | null,
  invocationId?: string,
): Promise<DockerVolumeMount[]> {
  const providerName = provider.name as CliProviderName;
  await assertUserAuthReady(db, provider);
  await ensureTaskAuthVolumes(
    {
      userId: provider.userId,
      providerId: provider.id,
      providerName,
      authMode: provider.authMode,
      isolateAuth: provider.isolateAuth,
      ...(keepsVolumeLogin(providerName)
        ? { destinations: await rowLoginDestinations(db, provider) }
        : {}),
    },
    taskId,
    undefined,
    db,
    invocationId,
  );

  // RTK seeding: when this task's repo opted into the token-saving proxy,
  // run rtk's own init flow inside the per-task auth volume so its hook
  // entries land in /home/node/.<cli>/settings.json (and the matching
  // RTK.md / @-ref artifacts). Best-effort — failures are logged inside
  // the seeder and don't block CLI execution. Project-level files written
  // by step 07 cover the case where the user's CLI ignores home settings.
  // `sandboxImage` is the image the CLI runs in: the seed writes only hooks
  // that image's rtk runs.
  const taskRow = await db
    .select({ repositoryId: schema.tasks.repositoryId })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .limit(1);
  const repoId = taskRow[0]?.repositoryId ?? null;
  if (repoId) {
    const repoRow = await db
      .select({ rtkEnabled: schema.repositories.rtkEnabled })
      .from(schema.repositories)
      .where(eq(schema.repositories.id, repoId))
      .limit(1);
    if (repoRow[0]?.rtkEnabled) {
      await seedRtkInTaskVolume(taskId, providerName, sandboxImage);
    }
  }

  const mounts = resolveTaskAuthMounts(providerName, taskId);
  if (providerName === 'codex' && invocationId)
    mounts[0]!.codexLogin = codexLoginForRun(db, provider, taskId, invocationId);
  return mounts;
}

/**
 * Block CLI execution when a subscription-mode provider has no populated user
 * auth volume, or the login stored there was not made for where it now connects.
 * Since the host `~/.<cli>` is no longer mounted into sandboxes, an absent user
 * volume means no credentials — the CLI would silently 401.
 *
 * When blocking, also flip a stale `auth_status=ok` row to `unknown` so the UI
 * prompts the user to run the Haive CLI login flow instead of silently failing
 * future runs.
 */
async function assertUserAuthReady(db: Database, provider: CliProviderRecord): Promise<void> {
  if (provider.authMode !== 'subscription') return;
  const providerName = provider.name as CliProviderName;
  const hasVolume = await userAuthVolumeExists({
    userId: provider.userId,
    providerId: provider.id,
    providerName,
    authMode: provider.authMode,
    isolateAuth: provider.isolateAuth,
  });
  const refusal = hasVolume ? await storedLoginRefusal(db, provider) : null;
  if (hasVolume && !refusal) return;

  if (provider.authStatus === 'ok') {
    await db
      .update(schema.cliProviders)
      .set({
        authStatus: refusal ? 'auth_expired' : 'unknown',
        authMessage:
          refusal ?? 'User auth volume missing — log in to this CLI from the Haive providers page.',
        authLastCheckedAt: new Date(),
      })
      .where(eq(schema.cliProviders.id, provider.id));
  }

  throw new CliLoginRequiredError(
    refusal ??
      `${provider.name}: not logged in — click "Log in to ${provider.name}" to populate the auth volume and retry.`,
    {
      type: 'cli_login_required',
      providerId: provider.id,
      providerName,
    },
  );
}

export { tryJsonParse } from './invocation-format.js';

export async function resumeStepIfLinked(
  payload: Pick<CliExecJobPayload, 'invocationId' | 'taskId' | 'taskStepId' | 'userId'>,
  _success: boolean,
  _errorMessage: string | null,
): Promise<void> {
  if (!payload.taskStepId) return;
  const db = getDb();
  // If this cli_invocation was superseded (retry-cascade reset the step
  // mid-CLI), do NOT enqueue an advance — the step has already been reset
  // and is being driven by the retry's own enqueue. Spurious advances here
  // re-run detect/form on the freshly-reset step, leaving it in
  // `waiting_form` alongside the retried-from step (visual "two active
  // steps" glitch).
  const inv = await db.query.cliInvocations.findFirst({
    where: eq(schema.cliInvocations.id, payload.invocationId),
    columns: { supersededAt: true },
  });
  if (inv?.supersededAt) {
    log.info(
      { invocationId: payload.invocationId, taskStepId: payload.taskStepId },
      'cli invocation superseded, skipping resumeStepIfLinked',
    );
    return;
  }
  const stepRow = await db.query.taskSteps.findFirst({
    where: eq(schema.taskSteps.id, payload.taskStepId),
    columns: { stepId: true, round: true, claimWaitId: true },
  });
  // Stamp the orchestration epoch this work belongs to. Without it the job is EXEMPT from
  // handleAdvanceStep's epoch guard, which deliberately allows an un-stamped payload so a
  // pre-deploy enqueue is never falsely skipped — and that exemption is what let a job
  // enqueued here outlive a retry. MEASURED on task 681f0f99: this site enqueued job 3984 at
  // 02:10:54; a worker restart orphaned it mid-apply, the step was retried at 02:27:13 (epoch
  // bumped), and BullMQ's stalled recovery re-delivered 3984 at 02:41:43 — running a second
  // apply() concurrently with the retry's own, so two playwright runs fought over one app.
  // The same-id stalled re-delivery is exempt from the duplicate guard by design, so the
  // epoch is the only thing that can tell this job apart from live work.
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, payload.taskId),
    columns: { orchestrationEpoch: true },
  });
  const taskPayload: TaskJobPayload = {
    taskId: payload.taskId,
    userId: payload.userId,
    stepId: stepRow?.stepId,
    epoch: task?.orchestrationEpoch,
    // Carry the step's round so the resume advances the SAME round. Without it the
    // advance defaults to round 0 (handleAdvanceStep: `payload.round ?? 0`), so a
    // fix-loop step (round > 0) that finishes its CLI never gets resumed: its
    // round-0 sibling is re-processed (→ waiting_form) while the real round stays
    // stuck in waiting_cli, unconsumed.
    round: stepRow?.round,
  };
  const queue = getTaskQueue();
  // Asked again in the process when the queue refuses it, as every recovery enqueue is: the run is
  // recorded as ended by now, so a failure left to the caller waits for the stalled sweep's cutoff.
  await retrying(async () => {
    if (stepRow?.claimWaitId) {
      await enqueueClaimParkPoll(queue, stepRow.claimWaitId, {
        ...taskPayload,
        stepId: stepRow.stepId,
        round: stepRow.round,
      });
      return;
    }
    await queue.add(TASK_JOB_NAMES.ADVANCE_STEP, taskPayload, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    });
  }, REDRIVE_RETRY_DELAYS_MS);
}
