import { TEMPLATE_PERSONA_MARKER_PATTERN } from '@haive/shared/modularity';
import { defangPersonaMarker } from './persona-seal.js';

const breakTemplatePersonaMarkers = (text: string): string =>
  text.replaceAll(TEMPLATE_PERSONA_MARKER_PATTERN, defangPersonaMarker);

/** What an augmentation put around the rendered template, with its template persona markers broken
 *  so only the template's own resolve. Attachments and the ledger go in front of the template, the
 *  learned guidance and the terseness directive behind it; the template stays verbatim. A result
 *  that does not hold the template where its side says is broken whole, never left intact. */
export function breakAugmentationMarkers(
  template: string,
  augmented: string,
  side: 'before' | 'after',
): string {
  if (side === 'before' && augmented.endsWith(template)) {
    const at = augmented.length - template.length;
    return breakTemplatePersonaMarkers(augmented.slice(0, at)) + template;
  }
  if (side === 'after' && augmented.startsWith(template)) {
    return template + breakTemplatePersonaMarkers(augmented.slice(template.length));
  }
  return breakTemplatePersonaMarkers(augmented);
}

export interface PromptAugmentations {
  attachments: boolean;
  expand(): Promise<unknown>;
  attach(prompt: string): Promise<string>;
  ledger(prompt: string): Promise<string>;
  guidance(prompt: string): Promise<string>;
  terseness(prompt: string): Promise<string>;
}

/** Shared order from resolveLlmPhase; dependencies are frozen by the benchmark harness. */
export async function augmentSingletonPrompt(
  prompt: string,
  ops: PromptAugmentations,
  promptStepPersonaIds?: string[],
): Promise<string> {
  const augmentWithin = async (
    template: string,
    side: 'before' | 'after',
    augment: (template: string) => Promise<string>,
  ): Promise<string> => {
    const augmented = await augment(template);
    return promptStepPersonaIds ? breakAugmentationMarkers(template, augmented, side) : augmented;
  };
  // An uploaded archive becomes the tree it contains before anything describes
  // the attachments — otherwise the notice below names a `.zip` no agent can
  // open. Idempotent, never throws, and three indexed queries plus one directory
  // read when the task has no attachments, which is the usual case.
  if (ops.attachments) {
    await ops.expand();
    // Make every CLI adapter aware of user-attached task files (the prompt flows
    // through the dispatcher unchanged). No-op when the task has no attachments.
    prompt = await augmentWithin(prompt, 'before', (p) => ops.attach(p));
  }
  // Carry what earlier steps established (sandbox/tooling/runtime facts) into this
  // agent's fresh CLI process. No-op (byte-identical prompt) while the ledger is empty,
  // so every pre-implementation step pays nothing.
  prompt = await augmentWithin(prompt, 'before', (p) => ops.ledger(p));
  // Append human-approved guidance learned from earlier runs of THIS step. Append
  // only — a stored row never replaces the built prompt, so the result still flows
  // through resolveTaskDispatch and its per-CLI capability adaptation below. No-op
  // (byte-identical prompt) when the feature is off or nothing matches.
  prompt = await augmentWithin(prompt, 'after', (p) => ops.guidance(p));
  // Append the global, admin-configured terseness directive (prose only; structured
  // output and reasoning are carved out / untouched). Default level is 'full'.
  prompt = await augmentWithin(prompt, 'after', (p) => ops.terseness(p));
  return prompt;
}

/** Mining's attachment notice is resolved once per fan-out, before its per-agent loop. */
export async function augmentMiningPrompt(
  dispatch: { prompt: string; replayVerbatim?: boolean },
  attachmentsNotice: string,
  ledger: (prompt: string) => Promise<string>,
  guidance: (prompt: string) => Promise<string>,
  terseness: (prompt: string) => Promise<string>,
): Promise<string> {
  return dispatch.replayVerbatim
    ? dispatch.prompt
    : await terseness(await guidance(await ledger(attachmentsNotice + dispatch.prompt)));
}

export interface PreparedDispatchObservation {
  stepId: string;
  shape: 'llm' | 'mining';
  agentId: string | null;
  seat: string | null;
  sourcePrompt: string;
  adaptedPrompt: string;
}
export type PreparedDispatchObserver = (dispatch: PreparedDispatchObservation) => Promise<void>;
