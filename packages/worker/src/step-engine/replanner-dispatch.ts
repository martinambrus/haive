import { resolveTaskDispatch } from '../orchestrator/dispatcher.js';
import { houseRulesOptOut } from '../orchestrator/house-rules.js';
import { resolvePreferredCli, type AdvanceStepParams } from './step-runner.js';

/** Failure replanning and claim revisits share a seat/provider policy, never a cursor. */
export async function prepareReplannerDispatch(params: AdvanceStepParams, prompt: string) {
  const { cliProviderId, effortLevel, savedPreference } = await resolvePreferredCli(
    params.db,
    params.userId,
    params.stepDef.metadata.id,
    params.cliProviderId,
    params.providers!,
    'replanner',
    params.taskId,
    params.ignoreSavedStepClis ?? false,
  );
  return resolveTaskDispatch(params.db, params.taskId, {
    providers: params.providers!,
    preferredProviderId: cliProviderId,
    savedPreference,
    input: { kind: 'prompt', prompt, capabilities: ['tool_use'] },
    houseRules: houseRulesOptOut('the replanner reorders the remaining issues and writes no code'),
    invokeOpts: { cwd: params.workspacePath, effortLevel: effortLevel ?? undefined },
  });
}
