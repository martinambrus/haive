import { providerPrivateEnvNames } from '../../cli-adapters/private-env.js';
import { withCodexSequence } from '../../sandbox/codex-credentials.js';
import { prepareSandboxToolchainPrompts } from '../../sandbox/toolchain-prompt.js';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { type CliExecJobPayload, type CliProviderName } from '@haive/shared';
import type { DockerVolumeMount } from '../../sandbox/docker-runner.js';
import type { SandboxExtraFile } from '../../sandbox/sandbox-runner.js';
import { cliAdapterRegistry } from '../../cli-adapters/registry.js';
import type { SubAgentInvocation } from '../../cli-adapters/types.js';
import { runSequentialSubAgent, type SubAgentRunResult } from '../../cli-executor/index.js';
import { unobservedToolUsage } from '../../cli-executor/tool-usage.js';
import { assembleNativePrompt } from '../../sub-agent-emulator/native-mode.js';
import { type CliExecDeps, type ExecutionOutcome } from './_shared.js';
import type { InvocationGitBoundary } from './gitfile-mask.js';
import { createSandboxSpawner, executeCliSpec } from './exec-core.js';
import {
  buildOutputTruncationMessage,
  isCliPreemptionFailure,
  isCliTimeoutFailure,
  isOutputTruncationMessage,
} from './failure-class.js';
import { createStreamJsonCollector } from './stream.js';
import { resolveAppReach } from './app-reach.js';
import {
  resolveAuthMounts,
  resolveEffectiveEgressDomains,
  resolveMcpExtraFiles,
  resolveTaskEgressOverride,
} from './resolvers.js';
import { resolveSandboxImageTag } from './images.js';
import { makeUsageSnapshotPersister } from './running-usage.js';

export async function executeSubAgentNative(
  db: Database,
  payload: CliExecJobPayload,
  deps: CliExecDeps,
  secrets: Record<string, string>,
  repoMount: DockerVolumeMount | null,
  sandboxWorkdir: string,
  maskFiles: SandboxExtraFile[],
  /** The read-only `.git` mount for a repository-root invocation, resolved beside the masks in
   *  executeByKind so both sub-agent kinds carry the same boundary as a plain cli run. */
  gitDataMounts: DockerVolumeMount[],
  /** Whether this invocation targets a linked worktree. Threaded through from executeByKind,
   *  which already computes it for the gitfile mask, so the MCP surface and the mask cannot
   *  disagree about whether git is usable here. */
  hasWorktree: boolean,
  hasRepo: boolean,
  gitBoundary?: InvocationGitBoundary,
): Promise<ExecutionOutcome> {
  if (!payload.cliProviderId) {
    throw new Error('subagent_native requires cliProviderId');
  }
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, payload.cliProviderId),
  });
  if (!provider) {
    throw new Error(`cli provider ${payload.cliProviderId} not found`);
  }
  const adapter = cliAdapterRegistry.get(provider.name);

  const invocation = payload.spec as SubAgentInvocation;
  if (invocation.mode !== 'native') {
    throw new Error(`subagent_native expected native invocation, got ${invocation.mode}`);
  }

  const prepared = prepareSandboxToolchainPrompts(
    [...invocation.steps.map((step) => step.prompt), invocation.synthesis.prompt],
    invocation.sandboxToolchainImageId,
  );
  const prompt = assembleNativePrompt({
    ...invocation,
    steps: invocation.steps.map((step, i) => ({ ...step, prompt: prepared.prompts[i]! })),
    synthesis: { ...invocation.synthesis, prompt: prepared.prompts.at(-1)! },
  });
  const spec = adapter.buildCliInvocation(provider, prompt, {
    cwd: sandboxWorkdir,
    extraEnv: secrets,
    effortLevel: payload.effortLevel,
  });
  if (prepared.stamp) spec.sandboxToolchain = prepared.stamp;
  const sandboxImage = await resolveSandboxImageTag(db, payload.taskId, provider);
  // BEFORE resolveMcpExtraFiles: a `cli-merge` provider writes its MCP servers INTO the task
  // auth volume, which resolveAuthMounts is what creates. Reversed, the merge finds no volume
  // and the agent silently runs with no MCP servers at all.
  const authMounts = await resolveAuthMounts(
    db,
    provider,
    payload.taskId,
    sandboxImage,
    payload.invocationId,
  );
  authMounts.push(...gitDataMounts);
  const workspaceKind = gitBoundary?.kind;
  const mcp = await resolveMcpExtraFiles(
    db,
    payload.taskId,
    provider.name as CliProviderName,
    sandboxWorkdir,
    sandboxImage,
    // Honor the step's declared narrowing here too. Both sub-agent kinds used to
    // ignore it and always take the full surface, so `toolProfile` meant one thing
    // on the cli path and another on this one.
    payload.toolProfile ?? 'full',
    hasWorktree,
    hasRepo,
    payload,
    workspaceKind,
    provider,
  );
  // Resolved here as well: the sub-agent kinds do NOT share exec-core's per-invocation
  // composition block, so anything added there (this, the uploads mount) reaches them only
  // if it is added here too.
  const appReach = payload.taskId ? await resolveAppReach(db, payload.taskId) : null;
  return executeCliSpec(
    spec,
    deps,
    payload.timeoutMs,
    secrets,
    provider.wrapperContent,
    sandboxImage,
    repoMount,
    sandboxWorkdir,
    await resolveTaskEgressOverride(db, payload.taskId, provider.networkPolicy, provider.name),
    resolveEffectiveEgressDomains(provider),
    [...mcp.files, ...maskFiles],
    authMounts,
    undefined,
    payload.taskId ?? null,
    payload.invocationId ?? null,
    mcp.extraArgs,
    makeUsageSnapshotPersister(db, payload.invocationId),
    false,
    appReach,
    undefined,
    { geminiServers: mcp.geminiServers, gitBoundary },
  );
}

export async function executeSubAgentSequential(
  db: Database,
  payload: CliExecJobPayload,
  secrets: Record<string, string>,
  repoMount: DockerVolumeMount | null,
  sandboxWorkdir: string,
  maskFiles: SandboxExtraFile[],
  /** The read-only `.git` mount for a repository-root invocation, resolved beside the masks in
   *  executeByKind so both sub-agent kinds carry the same boundary as a plain cli run. */
  gitDataMounts: DockerVolumeMount[],
  /** Whether this invocation targets a linked worktree. Threaded through from executeByKind,
   *  which already computes it for the gitfile mask, so the MCP surface and the mask cannot
   *  disagree about whether git is usable here. */
  hasWorktree: boolean,
  hasRepo: boolean,
  gitBoundary?: InvocationGitBoundary,
): Promise<ExecutionOutcome> {
  if (!payload.cliProviderId) {
    throw new Error('subagent_sequential requires cliProviderId');
  }
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, payload.cliProviderId),
  });
  if (!provider) {
    throw new Error(`cli provider ${payload.cliProviderId} not found`);
  }
  const adapter = cliAdapterRegistry.get(provider.name);

  const invocation = payload.spec as SubAgentInvocation;
  if (invocation.mode !== 'sequential') {
    throw new Error(`subagent_sequential expected sequential invocation, got ${invocation.mode}`);
  }

  const sandboxImage = await resolveSandboxImageTag(db, payload.taskId, provider);
  // BEFORE resolveMcpExtraFiles: a `cli-merge` provider writes its MCP servers INTO the task
  // auth volume, which resolveAuthMounts is what creates. Reversed, the merge finds no volume
  // and the agent silently runs with no MCP servers at all.
  const authMounts = await resolveAuthMounts(
    db,
    provider,
    payload.taskId,
    sandboxImage,
    payload.invocationId,
  );
  authMounts.push(...gitDataMounts);
  const workspaceKind = gitBoundary?.kind;
  const mcp = await resolveMcpExtraFiles(
    db,
    payload.taskId,
    provider.name as CliProviderName,
    sandboxWorkdir,
    sandboxImage,
    // Honor the step's declared narrowing here too. Both sub-agent kinds used to
    // ignore it and always take the full surface, so `toolProfile` meant one thing
    // on the cli path and another on this one.
    payload.toolProfile ?? 'full',
    hasWorktree,
    hasRepo,
    payload,
    workspaceKind,
    provider,
  );
  const appReach = payload.taskId ? await resolveAppReach(db, payload.taskId) : null;
  const spawner = createSandboxSpawner(
    provider.wrapperContent,
    sandboxImage,
    repoMount,
    sandboxWorkdir,
    await resolveTaskEgressOverride(db, payload.taskId, provider.networkPolicy, provider.name),
    resolveEffectiveEgressDomains(provider),
    [...mcp.files, ...maskFiles],
    authMounts,
    payload.taskId ?? null,
    payload.invocationId ?? null,
    mcp.extraArgs,
    appReach,
    undefined,
    true,
    undefined,
    undefined,
    mcp.geminiServers,
    gitBoundary,
  );
  const result: SubAgentRunResult = await withCodexSequence(
    authMounts,
    invocation.steps.length + 1,
    payload.timeoutMs,
    () =>
      runSequentialSubAgent(
        invocation,
        (prompt) => {
          const prepared = prepareSandboxToolchainPrompts(
            [prompt],
            invocation.sandboxToolchainImageId,
          );
          const spec = adapter.buildCliInvocation(provider, prepared.prompts[0]!, {
            cwd: sandboxWorkdir,
            extraEnv: secrets,
            effortLevel: payload.effortLevel,
          });
          spec.privateEnvNames = providerPrivateEnvNames(spec.env, secrets, spec.privateEnvNames);
          if (prepared.stamp) spec.sandboxToolchain = prepared.stamp;
          return spec;
        },
        spawner,
        { timeoutMs: payload.timeoutMs },
        extractClaudeStreamSubStep,
      ),
  );

  const last = result.trace.at(-1);
  // As for a plain CLI run, a spawner-stamped kill is a failure even on exit 0.
  const killed = isSubAgentKill(last?.error);
  const failed = result.exitCode !== 0 || killed;
  return {
    // The script maps a null exit to 1. Restore the kill signal so partial output cannot
    // override the spawner's diagnosis in interpretCliFailure's provider error scan.
    exitCode: last?.exitCode === null && killed ? null : result.exitCode,
    rawOutput: JSON.stringify(result.trace),
    parsedOutput: { collected: result.collected, synthesis: result.synthesis },
    errorMessage: failed ? describeFailedSubAgent(result) : null,
    tokenUsage: result.tokenUsage,
    requestUsage: result.requestUsage,
    apiDurationMs: result.apiDurationMs,
    // N processes under one row and no stream: what each sub-step used is not observable here.
    toolUsage: unobservedToolUsage('stream'),
  };
}

/** An amp sub-step speaks the claude-compatible stream; read it with the collector every other
 *  run of that format uses, so its answer, tokens and model time are what a plain run records. */
export function extractClaudeStreamSubStep(stdout: string) {
  const collector = createStreamJsonCollector();
  collector.onChunk(`${stdout}\n`);
  if (!collector.isStreamJson()) return null;
  return {
    text: collector.getResult(),
    tokenUsage: collector.getTokenUsage(),
    requestUsage: collector.getRequestUsage(),
    apiDurationMs: collector.getApiDurationMs(),
  };
}

function isSubAgentKill(errorMessage: string | undefined): boolean {
  return isCliTimeoutFailure({ errorMessage }) || isCliPreemptionFailure({ errorMessage });
}

export function describeFailedSubAgent(result: SubAgentRunResult): string {
  const failedEntry = result.trace.find((t) => (t.exitCode ?? 0) !== 0 || t.error);
  if (!failedEntry) return 'sub-agent script exited non-zero';
  // Only the spawner can identify a kill. Keep its headline first for the retry counters.
  if (isSubAgentKill(failedEntry.error)) {
    return `${failedEntry.error} [sub-agent step ${failedEntry.id}]`;
  }
  if (failedEntry.outputLimit !== undefined) {
    return buildOutputTruncationMessage(
      `sub-agent step ${failedEntry.id}, codex turn failed: ${failedEntry.outputLimit}`,
    );
  }
  // A Claude-compatible sub-step (amp, grok) reports a cut reply in its result event; only that
  // event can produce the truncation message, so another format's stdout never matches.
  const collector = createStreamJsonCollector();
  collector.onChunk(`${failedEntry.stdout}\n`);
  const streamReason = collector.getNoResultReason();
  if (isOutputTruncationMessage(streamReason)) {
    return `${streamReason} [sub-agent step ${failedEntry.id}]`;
  }
  return `sub-agent step ${failedEntry.id} failed: ${failedEntry.error ?? failedEntry.stderr.slice(0, 500)}`;
}
