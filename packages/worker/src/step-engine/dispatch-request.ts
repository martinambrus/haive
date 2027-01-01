import type {
  AgentMiningDispatch,
  AgentMiningSpec,
  LlmBuildArgs,
  LlmInvocationSpec,
} from '@haive/shared/step';
import type { DispatchRequest } from '../orchestrator/dispatcher.js';
import { snapshotToolProfile } from '../repo/committed-snapshot.js';

/** Onboarding mining/analysis steps whose agents must NOT spawn their own Claude
 *  Code sub-agents (the `Agent` tool). Haive already fans these out
 *  deterministically (09_5's agentMining batch + skill-gen loop; the rest are
 *  single agents), so letting each agent recursively spawn more sub-agents just
 *  multiplies token spend with no orchestration control. Covers the KB/skills
 *  mining steps (08, 09-qa, 09_5, 09_5b) AND the agent-discovery + QA-resolve
 *  flow (06_5, 09_1, 09_2), which also read the codebase via the CLI. Only
 *  claude-family honors this arg; codex/gemini/amp are disabled globally at the
 *  adapter/image layer, Muse Code refuses these requests pending a measured child-tool
 *  constraint, and antigravity relies on the prompt-level block.
 *  Workflow steps that rely on native Task()/Agent sub-agent emulation are
 *  intentionally NOT listed here. */
export const SUBAGENT_DISALLOWED_STEP_IDS = new Set<string>([
  '06_5-agent-discovery',
  '08-knowledge-acquisition',
  '09-qa',
  '09_1-qa-suggestions',
  '09_2-qa-resolve',
  '09_5-skill-generation',
  '09_5b-skill-repair',
  '11d-skill-sync',
]);

/** `['Agent']` for a mining step (blocks native sub-agent spawning), else undefined. */
export function miningDisallowedTools(stepId: string): string[] | undefined {
  return SUBAGENT_DISALLOWED_STEP_IDS.has(stepId) ? ['Agent'] : undefined;
}

interface RequestCommon {
  stepId: string;
  /** The text sent to the agent, after every dispatch addition. */
  text: string;
  steeringRequested: boolean;
  workspacePath: string;
  effortLevel: string | null | undefined;
}

/** The request fields a singleton llm phase derives from its spec; the caller adds the rest. */
export function llmRequestFields(
  spec: LlmInvocationSpec,
  args: RequestCommon & {
    buildArgs: LlmBuildArgs;
    iteration: number;
    worktreeRel: string | undefined;
  },
): Pick<
  DispatchRequest,
  | 'steeringRequested'
  | 'worktreeRel'
  | 'input'
  | 'toolProfile'
  | 'agentPool'
  | 'judgesChange'
  | 'assignedAgentIds'
  | 'skipAgentRules'
  | 'invokeOpts'
> {
  return {
    steeringRequested: args.steeringRequested,
    worktreeRel: args.worktreeRel,
    input: {
      kind: 'prompt',
      prompt: args.text,
      capabilities: spec.requiredCapabilities,
    },
    toolProfile: spec.toolProfile,
    agentPool: spec.agentPool,
    ...(spec.judgesChange ? { judgesChange: spec.judgesChange } : {}),
    assignedAgentIds: spec.personaIds?.({ ...args.buildArgs, iteration: args.iteration }),
    skipAgentRules: spec.skipAgentRules,
    invokeOpts: {
      cwd: args.workspacePath,
      effortLevel: args.effortLevel ?? undefined,
      disallowedTools: miningDisallowedTools(args.stepId),
      disableTools: spec.disableTools,
    },
  };
}

/** The tool profile of one mining dispatch: none for a classifier, else the step's, narrowed by a snapshot pin. */
export function miningToolProfile(
  spec: AgentMiningSpec,
  dispatch: AgentMiningDispatch,
  classified: boolean,
) {
  return classified ? 'none' : snapshotToolProfile(dispatch.snapshotRef != null, spec.toolProfile);
}

/** The request fields one mining dispatch derives from its spec; the caller adds the rest. */
export function miningRequestFields(
  spec: AgentMiningSpec,
  dispatch: AgentMiningDispatch,
  args: RequestCommon & { classified: boolean },
): Pick<
  DispatchRequest,
  'steeringRequested' | 'input' | 'preferVision' | 'assignedAgentIds' | 'toolProfile' | 'invokeOpts'
> {
  return {
    steeringRequested: args.steeringRequested,
    input: {
      kind: 'prompt',
      prompt: args.text,
      // Per-agent when the dispatch says so: a capability that depends on the
      // task's inputs (the plan builder's `vision`, when a wireframe was
      // attached) cannot live on the step's static list.
      capabilities: dispatch.capabilities ?? spec.requiredCapabilities,
    },
    preferVision: dispatch.preferVision === true,
    // A mining agent that IS a persona (03's roster) is an assignment its prompt never
    // marks; the dispatch names it and the dispatcher unions it with the marker ids.
    assignedAgentIds: dispatch.personaIds ?? spec.personaIds?.(dispatch.agentId),
    toolProfile: miningToolProfile(spec, dispatch, args.classified),
    invokeOpts: {
      cwd: args.workspacePath,
      effortLevel: args.effortLevel ?? undefined,
      disallowedTools: miningDisallowedTools(args.stepId),
      ...(args.classified ? { disableTools: true, requireToolsOff: true } : {}),
    },
  };
}
