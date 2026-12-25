// Frozen copy of production at 58ac1825a: the DispatchRequest caller literals, the sub-agent denial
// set, the task-aware `resolved` layer and the template-marker neutraliser, as plain functions of
// explicit parameters. Independent ruler for the benchmark request-parity controls: it imports NONE
// of the code under test (types only), so a refactor of production cannot move it. Precedent:
// dispatch-baseline.ts. Do not "tidy" it toward the current source.
import { TEMPLATE_PERSONA_MARKER_PATTERN } from '@haive/shared/modularity';
import type { DispatchInput, DispatchRequest } from '../../src/orchestrator/dispatcher.js';
import type { McpSurface } from '../../src/sandbox/mcp-surface.js';

type Req = DispatchRequest;

/** step-runner.ts:248-257 at 58ac1825a (SUBAGENT_DISALLOWED_STEP_IDS). */
export const BASELINE_SUBAGENT_DISALLOWED_STEP_IDS = new Set<string>([
  '06_5-agent-discovery',
  '08-knowledge-acquisition',
  '09-qa',
  '09_1-qa-suggestions',
  '09_2-qa-resolve',
  '09_5-skill-generation',
  '09_5b-skill-repair',
  '11d-skill-sync',
]);

/** step-runner.ts:260-262 at 58ac1825a. */
export function baselineMiningDisallowedTools(stepId: string): string[] | undefined {
  return BASELINE_SUBAGENT_DISALLOWED_STEP_IDS.has(stepId) ? ['Agent'] : undefined;
}

/** committed-snapshot.ts:121-126 at 58ac1825a (snapshotToolProfile). */
export function baselineSnapshotToolProfile(
  snapshot: boolean,
  requested: 'full' | 'rag_only' | 'none' | undefined,
): 'full' | 'rag_only' | 'none' | undefined {
  return snapshot && requested !== 'none' ? 'rag_only' : requested;
}

export interface BaselineLlmSpec {
  requiredCapabilities: string[];
  toolProfile?: 'rag_only' | 'none';
  agentPool?: '*';
  skipAgentRules?: boolean;
  disableTools?: boolean;
  personaIds?: (args: never) => string[] | undefined;
  worktreeRel?: (args: never) => string | undefined;
  promptBudget?: { maxChars: number; outputReserveChars: number };
}

/** step-runner.ts:1238-1287 at 58ac1825a (resolveLlmPhase), minus providers, preferredProviderId,
 *  savedPreference and houseRules, which the caller adds. */
export function baselineSingletonRequest(p: {
  stepId: string;
  llmSpec: BaselineLlmSpec;
  prompt: string;
  basePrompt: string;
  steeringRequested: boolean;
  workspacePath: string;
  preferredEffort: string | null;
  worktreeRel?: string;
  assignedAgentIds?: string[];
  custom?: { names: string[] };
  integrations?: Req['integrations'];
  promptStepPersonaIds?: string[];
  repackWith?: (maxChars: number, additions: number) => string;
}): Partial<Req> {
  const { llmSpec, prompt, basePrompt } = p;
  return {
    steeringRequested: p.steeringRequested,
    worktreeRel: p.worktreeRel,
    ...(llmSpec.promptBudget
      ? {
          promptBudget: {
            maxChars: llmSpec.promptBudget.maxChars,
            outputReserveChars: llmSpec.promptBudget.outputReserveChars,
            repack: (maxChars: number) => {
              const at = prompt.indexOf(basePrompt);
              if (at < 0)
                throw new Error(
                  'Cannot locate the plan chat prompt within its dispatch additions.',
                );
              const additions = prompt.length - basePrompt.length;
              const packed = p.repackWith!(maxChars, additions);
              return prompt.slice(0, at) + packed + prompt.slice(at + basePrompt.length);
            },
          },
        }
      : {}),
    input: {
      kind: 'prompt',
      prompt,
      capabilities: llmSpec.requiredCapabilities as never,
    },
    toolProfile: llmSpec.toolProfile,
    ...(p.custom ? { customTools: p.custom.names, requiresMcp: true } : {}),
    ...(p.integrations && p.integrations.length > 0 ? { integrations: p.integrations } : {}),
    agentPool: llmSpec.agentPool,
    assignedAgentIds: p.assignedAgentIds,
    ...(p.promptStepPersonaIds ? { promptStepPersonaIds: p.promptStepPersonaIds } : {}),
    skipAgentRules: llmSpec.skipAgentRules,
    invokeOpts: {
      cwd: p.workspacePath,
      effortLevel: p.preferredEffort ?? undefined,
      disallowedTools: baselineMiningDisallowedTools(p.stepId),
      disableTools: llmSpec.disableTools,
    },
  };
}

export interface BaselineMiningDispatch {
  prompt: string;
  agentId: string;
  roleKey?: string;
  capabilities?: string[];
  preferVision?: boolean;
  personaIds?: string[];
  snapshotRef?: unknown;
  baseSnapshotRef?: unknown;
}

/** step-runner.ts:3177-3225 at 58ac1825a (dispatchMiningAgents), minus providers,
 *  preferredProviderId, savedPreference and houseRules. `toolProfile` is the loop's own value
 *  (:3141-3145: 'none' for a classifier, else snapshotToolProfile(...)). */
export function baselineMiningRequest(p: {
  stepId: string;
  dispatch: BaselineMiningDispatch;
  spec: {
    requiredCapabilities: string[];
    toolProfile?: 'rag_only' | 'none';
    personaIds?: (agentId: string) => string[] | undefined;
  };
  prompt: string;
  steeringRequested: boolean;
  workspacePath: string;
  preferredEffort: string | null;
  classifier?: { inputChars: number } | null;
  integrations?: Req['integrations'];
}): Partial<Req> {
  const { dispatch, spec, classifier } = p;
  const toolProfile = classifier
    ? 'none'
    : baselineSnapshotToolProfile(dispatch.snapshotRef != null, spec.toolProfile);
  return {
    steeringRequested: p.steeringRequested,
    ...(classifier
      ? {
          promptBudget: {
            maxChars: classifier.inputChars,
            outputReserveChars: 0,
            repack: () => p.prompt,
          },
        }
      : {}),
    input: {
      kind: 'prompt',
      prompt: p.prompt,
      capabilities: (dispatch.capabilities ?? spec.requiredCapabilities) as never,
    },
    snapshotRef: (dispatch.snapshotRef ?? undefined) as never,
    baseSnapshotRef: (dispatch.baseSnapshotRef ?? undefined) as never,
    preferVision: dispatch.preferVision === true,
    assignedAgentIds: dispatch.personaIds ?? spec.personaIds?.(dispatch.agentId),
    toolProfile: toolProfile as never,
    ...(dispatch.snapshotRef == null && p.integrations && p.integrations.length > 0
      ? { integrations: p.integrations }
      : {}),
    invokeOpts: {
      cwd: p.workspacePath,
      effortLevel: p.preferredEffort ?? undefined,
      disallowedTools: baselineMiningDisallowedTools(p.stepId),
      ...(classifier ? { disableTools: true } : {}),
    },
  };
}

/** dispatcher.ts:584-593 at 58ac1825a (neutraliseUnresolvedTemplateMarkers). */
export function baselineNeutralise(
  req: Pick<Req, 'input' | 'promptStepPersonaIds'>,
): DispatchInput {
  if (req.input.kind !== 'prompt') return req.input;
  const allowed = new Set(req.promptStepPersonaIds ?? []);
  return {
    ...req.input,
    prompt: req.input.prompt.replaceAll(TEMPLATE_PERSONA_MARKER_PATTERN, (marker, id: string) =>
      allowed.has(id) ? marker : marker.replace(/#[0-9a-f]{32}(?=\]\]$)/, '').replace('[[', '[[ '),
    ),
  };
}

export interface BaselineDecisions {
  snapshotWorkspace: null;
  lspState: { ready: Record<string, boolean>; composedProviderIds: readonly string[] | null };
  worktreeGitBoundary: boolean;
  mcpSurface: McpSurface;
  globalKb: { digest: NonNullable<Req['globalKbDigest']> };
  appReach: Req['appReach'];
  appServesOtherTree: boolean;
  sandboxToolchain: NonNullable<Req['sandboxToolchain']>;
  codexAppServer: Req['codexAppServer'];
  hasRepo: boolean;
  agentIsolation: boolean;
  agentRulesInjection: boolean;
  houseRuleSelection: Req['houseRuleSelection'];
}

/** dispatcher.ts:500-521 at 58ac1825a (the `resolved` object of resolveTaskDispatchOnTree). The
 *  `houseRules` variable there is `req.input.kind === 'prompt' ? req.houseRules : undefined`;
 *  `houseRuleSelection` is the caller's frozen decision (here always passed in, never selected). */
export function baselineResolved(req: Req, d: BaselineDecisions): Req {
  const houseRules = req.input.kind === 'prompt' ? req.houseRules : undefined;
  return {
    snapshotWorkspace: d.snapshotWorkspace,
    ...req,
    input: baselineNeutralise(req),
    lspConfigured: Object.values(d.lspState.ready).some(Boolean),
    lspByProvider: d.lspState.ready,
    composedLspProviderIds: d.lspState.composedProviderIds,
    worktreeGitBoundary: d.worktreeGitBoundary,
    mcpSurface: d.mcpSurface,
    globalKbDigest: d.globalKb.digest,
    appReach: d.appReach,
    appServesOtherTree: d.appServesOtherTree,
    sandboxToolchain: d.sandboxToolchain,
    codexAppServer: d.codexAppServer,
    hasRepo: d.hasRepo,
    agentIsolation: d.snapshotWorkspace ? false : d.agentIsolation,
    agentRulesInjection: d.agentRulesInjection,
    houseRules,
    houseRuleSelection: d.houseRuleSelection,
  } as Req;
}
