import { TEMPLATE_PERSONA_MARKER_PATTERN } from '@haive/shared/modularity';
import { defangPersonaMarker } from '../step-engine/persona-seal.js';
import type { DispatchInput, DispatchRequest } from './dispatcher.js';

/** The decisions a task-aware dispatch reads from the task, one per request field they fill. */
export interface TaskDispatchDecisions {
  lspReady: Record<string, boolean>;
  composedLspProviderIds: readonly string[] | null;
  worktreeGitBoundary: boolean;
  mcpSurface: NonNullable<DispatchRequest['mcpSurface']>;
  globalKbDigest: NonNullable<DispatchRequest['globalKbDigest']>;
  appReach: DispatchRequest['appReach'];
  appServesOtherTree: boolean;
  sandboxToolchain: NonNullable<DispatchRequest['sandboxToolchain']>;
  codexAppServer: DispatchRequest['codexAppServer'];
  hasRepo: boolean;
  /** Already clamped off for a committed-snapshot dispatch. */
  agentIsolation: boolean;
  agentRulesInjection: boolean;
  houseRuleSelection: DispatchRequest['houseRuleSelection'];
}

/** A marker is resolved only when its id is one the prompt step's own template named. Anywhere else
 *  the text is quoted data, so one space after the brackets breaks it, as the shared template
 *  renderer breaks a reserved marker in a value. */
export function neutraliseUnresolvedTemplateMarkers(req: DispatchRequest): DispatchInput {
  if (req.input.kind !== 'prompt') return req.input;
  const allowed = new Set(req.promptStepPersonaIds ?? []);
  return {
    ...req.input,
    prompt: req.input.prompt.replaceAll(TEMPLATE_PERSONA_MARKER_PATTERN, (marker, id: string) =>
      allowed.has(id) ? marker : defangPersonaMarker(marker),
    ),
  };
}

export function applyTaskDecisions(
  req: DispatchRequest,
  d: TaskDispatchDecisions,
): DispatchRequest {
  return {
    ...req,
    input: neutraliseUnresolvedTemplateMarkers(req),
    lspConfigured: Object.values(d.lspReady).some(Boolean),
    lspByProvider: d.lspReady,
    composedLspProviderIds: d.composedLspProviderIds,
    // Production callers cannot accidentally claim a boundary the mount will
    // not apply (or omit one it will): the DB-backed target wins any input.
    worktreeGitBoundary: d.worktreeGitBoundary,
    mcpSurface: d.mcpSurface,
    globalKbDigest: d.globalKbDigest,
    appReach: d.appReach,
    appServesOtherTree: d.appServesOtherTree,
    sandboxToolchain: d.sandboxToolchain,
    codexAppServer: d.codexAppServer,
    hasRepo: d.hasRepo,
    agentIsolation: d.agentIsolation,
    agentRulesInjection: d.agentRulesInjection,
    houseRules: req.input.kind === 'prompt' ? req.houseRules : undefined,
    houseRuleSelection: d.houseRuleSelection,
  };
}
