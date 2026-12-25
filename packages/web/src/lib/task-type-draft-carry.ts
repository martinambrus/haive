import type { FormSchema } from '@haive/shared';
import { parseStepId, PROMPT_STEP_DRAFTABLE_KEYS } from '@haive/shared/modularity';
import type { FormValues } from '@/components/form-validation';
import type { PromptSteps } from './prompt-step-editing';

/** A draft names a prompt step by its slug alone and cannot carry most of its settings, so these
 *  are the steps loaded drafts dropped and the slugs they brought in, until the editor is told
 *  which replaces which. */
export interface PendingReplacements {
  removed: PromptSteps;
  added: string[];
  /** The preset answers each removed step held, by its slug. */
  presets: Presets;
}

export interface ReplacementQuestion {
  added: string[];
  candidates: { slug: string; settings: string[] }[];
}

type Step = PromptSteps[string];
type Presets = Record<string, Record<string, unknown>>;

const DRAFTABLE: ReadonlySet<string> = new Set(PROMPT_STEP_DRAFTABLE_KEYS);
const SETTING_NAMES: Record<string, string> = {
  tools: 'custom tools',
  integrations: 'integrations',
  description: 'description',
  paramFormSchema: 'parameter form',
  agentPool: 'agent pool',
  judgesChange: 'Judges the change',
};

const holds = (value: unknown): boolean =>
  value !== undefined &&
  value !== false &&
  value !== '' &&
  !(Array.isArray(value) && value.length === 0);

const settingsOf = (step: Step): [string, unknown][] =>
  Object.entries(step).filter(([key, value]) => !DRAFTABLE.has(key) && holds(value));

/** `target` with every setting of `source` a draft cannot carry; what it already holds stays. */
export function carrySettings(target: Step, source: Step): Step {
  const held = target as Record<string, unknown>;
  const carried = settingsOf(source).filter(([key]) => !holds(held[key]));
  return { ...target, ...Object.fromEntries(carried) } as Step;
}

/** The preset answers of prompt steps, keyed by step slug instead of step id. */
export function presetsBySlug(presets: Presets): Presets {
  return Object.fromEntries(
    Object.entries(presets).flatMap(([id, values]) => {
      const parsed = parseStepId(id);
      return parsed?.kind === 'custom' ? [[parsed.stepSlug, values]] : [];
    }),
  );
}

const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** `taken` holds the answers a step took over from another, `saved` those of the stored type. */
export function pendingReplacements(
  before: PromptSteps,
  after: PromptSteps,
  taken: Presets,
  saved: Presets,
  earlier: PendingReplacements | null = null,
): PendingReplacements | null {
  const removed = new Map(Object.entries(earlier?.removed ?? {}));
  const presets = new Map(Object.entries(earlier?.presets ?? {}));
  for (const [slug, step] of Object.entries(before)) {
    if (Object.hasOwn(after, slug)) continue;
    const kept = removed.get(slug);
    removed.set(slug, kept ? carrySettings(step, kept) : step);
    const answers = own(taken, slug) ?? presets.get(slug) ?? own(saved, slug);
    if (answers !== undefined) presets.set(slug, answers);
  }
  if (removed.size === 0) return null;
  const fresh = Object.keys(after).filter((slug) => !Object.hasOwn(before, slug));
  const added = [...new Set([...(earlier?.added ?? []), ...fresh])].filter((slug) =>
    Object.hasOwn(after, slug),
  );
  return {
    removed: Object.fromEntries(removed),
    added,
    presets: Object.fromEntries(presets),
  };
}

export function replacementQuestion(
  pending: PendingReplacements,
  steps: PromptSteps,
): ReplacementQuestion | null {
  const added = pending.added.filter((slug) => Object.hasOwn(steps, slug));
  const candidates = Object.entries(pending.removed).flatMap(([slug, step]) => {
    // A step that is back and has been answered for is not offered again.
    if (Object.hasOwn(steps, slug) && !added.includes(slug)) return [];
    const settings = [
      ...settingsOf(step).map(([key]) => SETTING_NAMES[key] ?? key),
      ...(Object.keys(own(pending.presets, slug) ?? {}).length > 0 ? ['preset answers'] : []),
    ];
    return settings.length > 0 ? [{ slug, settings }] : [];
  });
  return added.length > 0 && candidates.length > 0 ? { added, candidates } : null;
}

const fieldId = (slug: string) => `replaces:${slug}`;

export function replacementSchema(question: ReplacementQuestion): FormSchema {
  const options = [
    { value: '', label: 'None: it is a new step' },
    ...question.candidates.map(({ slug, settings }) => ({
      value: slug,
      label: `${slug} (${settings.join(', ')})`,
    })),
  ];
  return {
    title: 'Did the draft rename a step?',
    description:
      'A draft names a step by its slug alone and cannot carry these settings. Choose the removed step each new one replaces and they come over. What the new step already holds stays. "None" carries nothing.',
    fields: question.added.map((slug) => ({
      id: fieldId(slug),
      type: 'select' as const,
      label: `"${slug}" replaces`,
      options,
      default: '',
    })),
    submitLabel: 'Carry settings over',
  };
}

export function readReplacements(
  values: FormValues,
  added: readonly string[],
): { replacements: Map<string, string> } | { error: string } {
  const replacements = new Map<string, string>();
  const used = new Set<string>();
  for (const slug of added) {
    const old = values[fieldId(slug)];
    if (typeof old !== 'string' || old === '') continue;
    if (used.has(old)) return { error: `"${old}" can be replaced by only one step.` };
    used.add(old);
    replacements.set(slug, old);
  }
  return { replacements };
}

/** `replacements` maps each new slug to the removed one it takes over from. */
export function applyReplacements(
  { promptSteps, taken }: { promptSteps: PromptSteps; taken: Presets },
  pending: PendingReplacements,
  replacements: ReadonlyMap<string, string>,
): { promptSteps: PromptSteps; taken: Presets } {
  const steps = Object.entries(promptSteps).map(([slug, step]): [string, Step] => {
    const old = replacements.get(slug);
    const source = old === undefined ? undefined : own(pending.removed, old);
    return [slug, source ? carrySettings(step, source) : step];
  });
  const moved = [...replacements].flatMap(([slug, old]): [string, Record<string, unknown>][] => {
    const answers = own(pending.presets, old);
    return answers === undefined ? [] : [[slug, answers]];
  });
  return {
    promptSteps: Object.fromEntries(steps),
    taken: Object.fromEntries([...Object.entries(taken), ...moved]),
  };
}

export function answeredReplacements(
  pending: PendingReplacements,
  asked: readonly string[],
  replacements: ReadonlyMap<string, string>,
): PendingReplacements | null {
  const used = new Set(replacements.values());
  const removed = Object.entries(pending.removed).filter(([slug]) => !used.has(slug));
  if (removed.length === 0) return null;
  return {
    removed: Object.fromEntries(removed),
    added: pending.added.filter((slug) => !asked.includes(slug)),
    presets: Object.fromEntries(
      Object.entries(pending.presets).filter(([slug]) => !used.has(slug)),
    ),
  };
}

/** The preset answers to store: a listed step keeps its own saved ones unless it took another's.
 *  `saved` is keyed by step id, `taken` by step slug. */
export function carriedPresets(
  saved: Presets,
  taken: Presets,
  stepIds: readonly string[],
): Presets {
  return Object.fromEntries(
    stepIds.flatMap((id): [string, Record<string, unknown>][] => {
      const parsed = parseStepId(id);
      const answers =
        (parsed?.kind === 'custom' ? own(taken, parsed.stepSlug) : undefined) ?? own(saved, id);
      return answers === undefined ? [] : [[id, answers]];
    }),
  );
}
