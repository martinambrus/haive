import type { FormSchema } from '@haive/shared';
import {
  parseStepId,
  PROMPT_STEP_DRAFTABLE_KEYS,
  promptStepId,
  rewriteStepTokens,
} from '@haive/shared/modularity';
import type { DataRoleBindingsDraft } from '@haive/shared/step-ports';
import type { FormValues } from '@/components/form-validation';
import { renameBoundSteps, type PromptSteps } from './prompt-step-editing';

/** A draft names a prompt step by its slug alone and cannot carry most of its settings, so these
 *  are the steps loaded drafts dropped and the slugs they brought in, until the editor is told
 *  which replaces which. */
export interface PendingReplacements {
  removed: PromptSteps;
  added: string[];
  /** The preset answers each removed step held, by its slug. */
  presets: Presets;
  /** The text each step read before the loads: its settings belong to that text. */
  texts?: Record<string, string>;
  /** The preset answers each step holds, by its slug. */
  held?: Presets;
  /** The steps whose text each kept slug was seen to take. */
  moved?: Record<string, string[]>;
}

export interface ReplacementQuestion {
  added: string[];
  candidates: { slug: string; settings: string[] }[];
  moved?: { slug: string; own: string[]; sources: { slug: string; settings: string[] }[] }[];
}

/** The editor's input bindings, and the type slug their step ids carry. */
export interface Bound {
  bindings: DataRoleBindingsDraft;
  typeSlug: string;
}

type Step = PromptSteps[string];
type Presets = Record<string, Record<string, unknown>>;
const UNBOUND: Bound = { bindings: [], typeSlug: '' };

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

const hasAnswers = (answers: Record<string, unknown> | undefined): boolean =>
  Object.keys(answers ?? {}).length > 0;

/** The bindings that name the step `slug`, on either side. */
const boundTo = ({ bindings, typeSlug }: Bound, slug: string): DataRoleBindingsDraft => {
  const id = promptStepId(typeSlug, slug);
  return bindings.filter((b) => b.consumerStepId === id || b.producerStepId === id);
};

const settingNames = (
  step: Step,
  answers: Record<string, unknown> | undefined,
  bindings: DataRoleBindingsDraft,
): string[] => [
  ...settingsOf(step).map(([key]) => SETTING_NAMES[key] ?? key),
  ...(hasAnswers(answers) ? ['preset answers'] : []),
  ...(bindings.length > 0 ? ['input bindings'] : []),
];

/** What a slug holds, with its own name taken out of its bindings so that two can compare. */
const fingerprint = (
  step: Step,
  answers: Record<string, unknown> | undefined,
  bound: Bound,
  slug: string,
): string => {
  const self = promptStepId(bound.typeSlug, slug);
  const side = (id: string) => (id === self ? '_' : id);
  return JSON.stringify([
    settingsOf(step).sort(([a], [b]) => a.localeCompare(b)),
    hasAnswers(answers) ? answers : null,
    boundTo(bound, slug)
      .map((b) =>
        JSON.stringify([b.executionPath, b.input, side(b.consumerStepId), side(b.producerStepId)]),
      )
      .sort(),
  ]);
};

/** A step's text without the type slug in its step quotes, which a renamed type rewrites. */
const textOf = (step: Step): string =>
  rewriteStepTokens(step.template.trim(), (id) => {
    const parsed = parseStepId(id);
    return parsed?.kind === 'custom' ? `custom._.${parsed.stepSlug}` : null;
  });

/** What the step named `slug` holds now; a dropped one, what it held when it went, which also fills
 *  in what one that came back lacks. */
function heldBy(pending: PendingReplacements, steps: PromptSteps, slug: string) {
  const gone = own(pending.removed, slug);
  const now = own(steps, slug);
  const answers = now ? own(pending.held ?? {}, slug) : undefined;
  return {
    step: now && gone ? carrySettings(now, gone) : (now ?? gone),
    answers: answers ?? own(pending.presets, slug),
  };
}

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
  const fresh = Object.keys(after).filter((slug) => !Object.hasOwn(before, slug));
  const added = [...new Set([...(earlier?.added ?? []), ...fresh])].filter((slug) =>
    Object.hasOwn(after, slug),
  );
  const texts = new Map(Object.entries(earlier?.texts ?? {}));
  for (const [slug, step] of Object.entries(before)) {
    if (!texts.has(slug)) texts.set(slug, textOf(step));
  }
  const held = [...Object.keys(before), ...Object.keys(after)].flatMap(
    (slug): [string, Record<string, unknown>][] => {
      const answers = own(taken, slug) ?? own(saved, slug);
      return answers === undefined ? [] : [[slug, answers]];
    },
  );
  const moved = new Map(Object.entries(earlier?.moved ?? {}));
  for (const [slug, step] of Object.entries(after)) {
    const previous = own(before, slug);
    const text = textOf(step);
    if (!previous || textOf(previous) === text || text === '') continue;
    const sources = [...new Set([...texts.keys(), ...removed.keys()])].filter((from) => {
      if (from === slug || !(Object.hasOwn(after, from) || removed.has(from))) return false;
      const known = [own(before, from), removed.get(from)].flatMap((s) => (s ? [textOf(s)] : []));
      return texts.get(from) === text || known.includes(text);
    });
    // A later edit that matches no step keeps what was seen: the move still happened.
    if (sources.length > 0) moved.set(slug, sources);
  }
  // A text a step had is still looked for once it has moved on.
  const rewritten = Object.entries(after).some(
    ([slug, step]) => texts.has(slug) && texts.get(slug) !== textOf(step),
  );
  if (removed.size === 0 && moved.size === 0 && !rewritten) return null;
  return {
    removed: Object.fromEntries(removed),
    added: removed.size > 0 ? added : [],
    presets: Object.fromEntries(presets),
    texts: Object.fromEntries(texts),
    held: Object.fromEntries(held),
    ...(moved.size > 0 ? { moved: Object.fromEntries(moved) } : {}),
  };
}

export function replacementQuestion(
  pending: PendingReplacements,
  steps: PromptSteps,
  bound: Bound = UNBOUND,
): ReplacementQuestion | null {
  const added = pending.added.filter((slug) => Object.hasOwn(steps, slug));
  const candidates = Object.keys(pending.removed).flatMap((slug) => {
    // A step that is back and has been answered for is not offered again.
    if (Object.hasOwn(steps, slug) && !added.includes(slug)) return [];
    const { step, answers } = heldBy(pending, steps, slug);
    const settings = settingNames(step!, answers, boundTo(bound, slug));
    return settings.length > 0 ? [{ slug, settings }] : [];
  });
  const moved = Object.entries(pending.moved ?? {}).flatMap(([slug, from]) => {
    const step = own(steps, slug);
    // With its own text back, its settings are where they belong.
    if (!step || textOf(step) === own(pending.texts ?? {}, slug)) return [];
    const answers = own(pending.held ?? {}, slug);
    const mine = fingerprint(step, answers, bound, slug);
    const sources = from.flatMap((source) => {
      const theirs = heldBy(pending, steps, source);
      return theirs.step && fingerprint(theirs.step, theirs.answers, bound, source) !== mine
        ? [
            {
              slug: source,
              settings: settingNames(theirs.step, theirs.answers, boundTo(bound, source)),
            },
          ]
        : [];
    });
    return sources.length > 0
      ? [{ slug, own: settingNames(step, answers, boundTo(bound, slug)), sources }]
      : [];
  });
  // A slug asked about its text is not asked again as a new step.
  const offered =
    candidates.length > 0 ? added.filter((slug) => !moved.some((m) => m.slug === slug)) : [];
  if (offered.length === 0 && moved.length === 0) return null;
  return { added: offered, candidates, ...(moved.length > 0 ? { moved } : {}) };
}

const fieldId = (slug: string) => `replaces:${slug}`;

const RENAMED_HELP =
  'A draft names a step by its slug alone and cannot carry these settings. Choose the removed step each new one replaces and they come over. What the new step already holds stays. "None" carries nothing.';
const MOVED_HELP =
  'A draft names a step by its slug alone, so settings it cannot carry stay on the slug when content moves; choose whose settings each such step keeps.';

const listed = (settings: readonly string[]) => settings.join(', ') || 'none';

export function replacementSchema(question: ReplacementQuestion): FormSchema {
  const options = [
    { value: '', label: 'None: it is a new step' },
    ...question.candidates.map(({ slug, settings }) => ({
      value: slug,
      label: `${slug} (${settings.join(', ')})`,
    })),
  ];
  const moved = question.moved ?? [];
  const renamed = question.added.length > 0;
  const kind = moved.length === 0 ? 'rename' : renamed ? 'rename or move' : 'move';
  return {
    title: `Did the draft ${kind} a step?`,
    description: [...(renamed ? [RENAMED_HELP] : []), ...(moved.length ? [MOVED_HELP] : [])].join(
      ' ',
    ),
    fields: [
      ...question.added.map((slug) => ({
        id: fieldId(slug),
        type: 'select' as const,
        label: `"${slug}" replaces`,
        options,
        default: '',
      })),
      ...moved.map(({ slug, own: kept, sources }) => ({
        id: fieldId(slug),
        type: 'select' as const,
        label: `"${slug}" took over the content of ${sources.map((s) => `"${s.slug}"`).join(' or ')}`,
        options: [
          { value: '', label: `Keep its own settings (${listed(kept)})` },
          ...sources.map((source) => ({
            value: source.slug,
            label: `Take those of "${source.slug}" (${listed(source.settings)})`,
          })),
        ],
        default: '',
      })),
    ],
    submitLabel: 'Carry settings over',
  };
}

export function readReplacements(
  values: FormValues,
  added: readonly string[],
  moved: readonly { slug: string }[] = [],
): { replacements: Map<string, string> } | { error: string } {
  const replacements = new Map<string, string>();
  const used = new Set<string>();
  for (const slug of [...added, ...moved.map((m) => m.slug)]) {
    const old = values[fieldId(slug)];
    if (typeof old !== 'string' || old === '') continue;
    if (used.has(old)) return { error: `"${old}" can be replaced by only one step.` };
    used.add(old);
    replacements.set(slug, old);
  }
  return { replacements };
}

/** `target` with the settings a draft cannot carry taken from `source` alone. */
function swapSettings(target: Step, source: Step): Step {
  const drafted = Object.entries(target).filter(([key]) => DRAFTABLE.has(key));
  return {
    ...Object.fromEntries([...drafted, ...settingsOf(source)]),
    tools: source.tools,
  } as Step;
}

/** Whether `slug` is asked about `from` because it took that step's text. */
const movedOnto = (pending: PendingReplacements, slug: string, from: string): boolean =>
  own(pending.moved ?? {}, slug)?.includes(from) ?? false;

/** `replacements` maps each new slug to the removed one it takes over from, and each moved slug to
 *  the step whose content it holds. */
export function applyReplacements(
  { promptSteps, taken }: { promptSteps: PromptSteps; taken: Presets },
  pending: PendingReplacements,
  replacements: ReadonlyMap<string, string>,
): { promptSteps: PromptSteps; taken: Presets } {
  const steps = Object.entries(promptSteps).map(([slug, step]): [string, Step] => {
    const old = replacements.get(slug);
    if (old === undefined) return [slug, step];
    // Read from the steps as they were, so that two swapped slugs swap.
    const theirs = heldBy(pending, promptSteps, old).step;
    if (!theirs) return [slug, step];
    const take = movedOnto(pending, slug, old) ? swapSettings : carrySettings;
    return [slug, take(step, theirs)];
  });
  const answered = [...replacements].flatMap(([slug, old]): [string, Record<string, unknown>][] => {
    const { answers } = heldBy(pending, promptSteps, old);
    if (movedOnto(pending, slug, old)) return [[slug, answers ?? {}]];
    return answers === undefined ? [] : [[slug, answers]];
  });
  return {
    promptSteps: Object.fromEntries(steps),
    taken: Object.fromEntries([...Object.entries(taken), ...answered]),
  };
}

/** The bindings once `replacements` are taken. What a step consumes goes to the step taking over
 *  from it, and stays with it too when it stays and takes from none; a slug that takes those of a
 *  moved step gives up its own. A producer is renamed only when its step leaves. Where two would
 *  fill one input, what the step already held stays. */
export function carryBindings(
  { bindings, promptSteps, typeSlug }: Bound & { promptSteps: PromptSteps },
  pending: PendingReplacements,
  replacements: ReadonlyMap<string, string>,
): DataRoleBindingsDraft {
  const id = (slug: string) => promptStepId(typeSlug, slug);
  const takers = new Map([...replacements].map(([slug, old]) => [id(old), id(slug)]));
  const stays = new Set(
    [...replacements.values()]
      .filter((old) => Object.hasOwn(promptSteps, old) && !replacements.has(old))
      .map(id),
  );
  const givingUp = new Set(
    [...replacements]
      .filter(([slug, old]) => movedOnto(pending, slug, old))
      .map(([slug]) => id(slug)),
  );
  const leaves = (step: string) => takers.has(step) && !stays.has(step);
  const producer = (step: string) => (leaves(step) ? takers.get(step)! : step);
  const kept = renameBoundSteps(
    bindings.filter((b) => !leaves(b.consumerStepId) && !givingUp.has(b.consumerStepId)),
    (step) => step,
    producer,
  );
  const carried = renameBoundSteps(
    bindings.filter((b) => takers.has(b.consumerStepId)),
    (step) => takers.get(step)!,
    producer,
  );
  const inputOf = (b: DataRoleBindingsDraft[number]) =>
    JSON.stringify([b.executionPath, b.consumerStepId, b.input]);
  const filled = new Set(kept.map(inputOf));
  return [...kept, ...carried.filter((b) => !filled.has(inputOf(b)))];
}

export function answeredReplacements(
  pending: PendingReplacements,
  asked: readonly string[],
  replacements: ReadonlyMap<string, string>,
  taken: Presets,
): PendingReplacements | null {
  const used = new Set(replacements.values());
  const removed = Object.entries(pending.removed).filter(([slug]) => !used.has(slug));
  const moved = Object.entries(pending.moved ?? {}).filter(([slug]) => !asked.includes(slug));
  if (removed.length === 0 && moved.length === 0) return null;
  return {
    removed: Object.fromEntries(removed),
    added: removed.length > 0 ? pending.added.filter((slug) => !asked.includes(slug)) : [],
    presets: Object.fromEntries(
      Object.entries(pending.presets).filter(([slug]) => !used.has(slug)),
    ),
    // What an answered step holds now is its own, so the next load reads it afresh.
    texts: Object.fromEntries(
      Object.entries(pending.texts ?? {}).filter(([slug]) => !asked.includes(slug)),
    ),
    // A later question copies what each step holds after this answer.
    held: { ...pending.held, ...taken },
    ...(moved.length > 0 ? { moved: Object.fromEntries(moved) } : {}),
  };
}

/** The preset answers a save must send because a step took another's, or null when it need not. */
export function takenPresetChange(
  saved: Presets,
  taken: Presets,
  stepIds: readonly string[],
): Presets | null {
  const carried = carriedPresets(saved, taken, stepIds);
  return JSON.stringify(carried) === JSON.stringify(carriedPresets(saved, {}, stepIds))
    ? null
    : carried;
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
      // A step that took an empty set holds none.
      return answers === undefined || Object.keys(answers).length === 0 ? [] : [[id, answers]];
    }),
  );
}
