// Freeze b433c88a4's augmentation order so parity controls work in shallow CI checkouts.
export const DISPATCH_BASELINE_COMMIT = 'b433c88a43da897dac4ab836faaa992e937cd57c';
type Augment = (db: unknown, taskId: string | undefined, prompt: string) => Promise<string>;

export async function baselineSingleton(
  prompt: string,
  stepDef: { attachmentContext?: string; metadata: { id: string } },
  params: { taskId?: string },
  current: { id?: string; round?: number; rerunGeneration?: number },
  db: unknown,
  ensureArchivesExpanded: (db: unknown, taskId: string | undefined) => Promise<unknown>,
  augmentPromptWithAttachments: Augment,
  augmentPromptWithLedger: Augment,
  augmentPromptWithLearnedGuidance: (
    db: unknown,
    taskId: string | undefined,
    stepId: string,
    prompt: string,
    dispatch: unknown,
  ) => Promise<string>,
  augmentPromptWithTerseness: (prompt: string) => Promise<string>,
  breakAugmentationMarkers: (
    template: string,
    augmented: string,
    side: 'before' | 'after',
  ) => string,
): Promise<string> {
  const promptStepPersonaIds: string[] | undefined = undefined;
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
  if (stepDef.attachmentContext !== 'none') {
    await ensureArchivesExpanded(db, params.taskId);
    // Make every CLI adapter aware of user-attached task files (the prompt flows
    // through the dispatcher unchanged). No-op when the task has no attachments.
    prompt = await augmentWithin(prompt, 'before', (p) =>
      augmentPromptWithAttachments(db, params.taskId, p),
    );
  }
  // Carry what earlier steps established (sandbox/tooling/runtime facts) into this
  // agent's fresh CLI process. No-op (byte-identical prompt) while the ledger is empty,
  // so every pre-implementation step pays nothing.
  prompt = await augmentWithin(prompt, 'before', (p) =>
    augmentPromptWithLedger(db, params.taskId, p),
  );
  // Append human-approved guidance learned from earlier runs of THIS step. Append
  // only — a stored row never replaces the built prompt, so the result still flows
  // through resolveTaskDispatch and its per-CLI capability adaptation below. No-op
  // (byte-identical prompt) when the feature is off or nothing matches.
  prompt = await augmentWithin(prompt, 'after', (p) =>
    augmentPromptWithLearnedGuidance(db, params.taskId, stepDef.metadata.id, p, {
      taskStepId: current.id,
      round: current.round,
      rerunGeneration: current.rerunGeneration ?? 0,
    }),
  );
  // Append the global, admin-configured terseness directive (prose only; structured
  // output and reasoning are carved out / untouched). Default level is 'full'.
  prompt = await augmentWithin(prompt, 'after', (p) => augmentPromptWithTerseness(p));
  return prompt;
}

export async function baselineMining(
  dispatch: { prompt: string; replayVerbatim?: boolean },
  attachmentsNotice: string,
  db: unknown,
  params: { taskId?: string },
  augmentPromptWithLedger: Augment,
  augmentPromptWithTerseness: (prompt: string) => Promise<string>,
): Promise<string> {
  const augmented = dispatch.replayVerbatim
    ? dispatch.prompt
    : await augmentPromptWithTerseness(
        await augmentPromptWithLedger(db, params.taskId, attachmentsNotice + dispatch.prompt),
      );
  return augmented;
}
