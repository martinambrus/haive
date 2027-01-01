import { z } from 'zod';
import { planEdgeKindSchema } from './plan.js';

/** Optional auxiliary content the renderer can show next to a field/option.
 *  Currently the only `kind` is `'diff'`, used by the upgrade form so each
 *  artifact selection can disclose a baseline-vs-current diff. `editable` is a
 *  forward-looking flag — the renderer ignores it today (read-only diff only),
 *  but workflow tasks will use `editable: true` to let users hand-edit the
 *  proposed content before apply. */
export const diffDetailsSchema = z.object({
  kind: z.literal('diff'),
  baseline: z.string().nullable(),
  current: z.string(),
  editable: z.boolean().optional(),
});

export type DiffDetails = z.infer<typeof diffDetailsSchema>;

const baseField = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  required: z.boolean().optional(),
  details: diffDetailsSchema.optional(),
  /** Conditionally hide this field based on another field's CURRENT value in the
   *  same form. When the predicate fails the field is not rendered. Use for inputs
   *  that only apply to a particular choice (e.g. console/network checks that are
   *  irrelevant once browser testing is skipped). */
  visibleWhen: z
    .object({
      field: z.string().min(1),
      // string | boolean so a field can be gated on a boolean checkbox (e.g. a
      // sub-option shown only when a parent checkbox is ticked). The evaluator
      // compares with ===, which is correct for both.
      equals: z.union([z.string(), z.boolean()]).optional(),
      notEquals: z.union([z.string(), z.boolean()]).optional(),
      // Set form of `equals`, for a field that belongs to SEVERAL choices of one
      // select — the RAG connection string is meaningful for `ddev` and
      // `external` and for neither of the other two.
      in: z.array(z.string()).optional(),
    })
    .optional(),
});

export const textFieldSchema = baseField.extend({
  type: z.literal('text'),
  maxLength: z.number().int().positive().optional(),
  /** Require nonblank text when all these conditions match the current answers. */
  requiredWhen: z.array(baseField.shape.visibleWhen.unwrap()).min(1).optional(),
  default: z.string().optional(),
  placeholder: z.string().optional(),
});

export const textareaFieldSchema = baseField.extend({
  type: z.literal('textarea'),
  maxLength: z.number().int().positive().optional(),
  default: z.string().optional(),
  /** Prefills the editor only. Unlike default, it is never restored for a blank
   *  submission or used by unattended auto-submit. Explicit initialValues win. */
  initialValue: z.string().optional(),
  placeholder: z.string().optional(),
  rows: z.number().int().positive().optional(),
  /** Never shown and never required of the person, but its value is still submitted: for a field another page fills in. */
  hidden: z.boolean().optional(),
});

export const optionSchema = z.object({
  value: z.string(),
  label: z.string(),
  /** Optional short badge text rendered next to the label (e.g. "AI-suggested"). */
  badge: z.string().optional(),
  /** Badge color variant. Defaults to 'default' (neutral). */
  badgeColor: z.enum(['default', 'amber', 'indigo', 'green']).optional(),
  /** Optional gray sub-text rendered under the option label (radio fields), e.g. a
   *  one-line explanation of what the option does. */
  description: z.string().optional(),
  /** Optional hover-tooltip content shown via an info icon after the option label
   *  (radio fields). Rendered as a styled HTML tooltip, not the native title. */
  info: z.string().optional(),
  /** Optional pretty group label. When set on one or more options in a
   *  multi-select, the renderer clusters options by group and shows a
   *  "Select all in <group>" button per distinct group. */
  group: z.string().optional(),
  /** Per-option diff disclosure (e.g. the upgrade form attaches a baseline-vs-
   *  current diff to each artifact option). Field-level `details` is also
   *  supported on baseField for non-multi-select fields like radios. */
  details: diffDetailsSchema.optional(),
});

export const selectFieldSchema = baseField.extend({
  type: z.literal('select'),
  options: z.array(optionSchema),
  default: z.string().optional(),
});

export const multiSelectFieldSchema = baseField.extend({
  type: z.literal('multi-select'),
  options: z.array(optionSchema),
  defaults: z.array(z.string()).optional(),
});

export const checkboxFieldSchema = baseField.extend({
  type: z.literal('checkbox'),
  default: z.boolean().optional(),
});

export const radioFieldSchema = baseField.extend({
  type: z.literal('radio'),
  options: z.array(optionSchema),
  default: z.string().optional(),
});

export const selectWithTextFieldSchema = baseField.extend({
  type: z.literal('select-with-text'),
  predefined: z.array(optionSchema),
  default: z.string().optional(),
  placeholder: z.string().optional(),
});

export const radioWithTextareaFieldSchema = baseField.extend({
  type: z.literal('radio-with-textarea'),
  predefined: z.array(optionSchema),
  customLabel: z.string().optional(),
  default: z.string().optional(),
  placeholder: z.string().optional(),
  rows: z.number().int().positive().optional(),
});

export const directoryPickerFieldSchema = baseField.extend({
  type: z.literal('directory-picker'),
  rootPath: z.string().optional(),
  mustContainGit: z.boolean().optional(),
});

export const fileUploadFieldSchema = baseField.extend({
  type: z.literal('file-upload'),
  accept: z.string().optional(),
  maxSizeBytes: z.number().int().positive().optional(),
});

export const numberFieldSchema = baseField.extend({
  type: z.literal('number'),
  /** An hours quantity is edited as hours + minutes, but submitted as decimal hours. */
  unit: z.literal('hours').optional(),
  default: z.number().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  /** Passed straight to the DOM input. A numeric step makes the browser enforce a
   *  ladder anchored at `min` (the HTML step base), so any value off `min + step*k`
   *  is rejected client-side — including whole numbers when `min` is fractional.
   *  Use 'any' for a free decimal quantity whose only real bounds are min/max. */
  step: z.union([z.number(), z.literal('any')]).optional(),
});

/** Read-only note rendered inline among the fields (no input value). `body` is
 *  shown as markdown when it looks like markdown (links open in a new tab),
 *  else as plain text. Use for a short contextual line — e.g. a link to a
 *  related settings page — positioned by its place in the fields array. */
export const noteFieldSchema = baseField.extend({
  type: z.literal('note'),
  body: z.string(),
  /** Visual emphasis. 'warning' renders an amber callout — use for an action the
   *  user should take before continuing (e.g. fill in a hands-free config). Omitted
   *  or 'info' renders the plain neutral line. */
  variant: z.enum(['info', 'warning']).optional(),
});

export const treeNodeSchema: z.ZodType<TreeNode> = z.lazy(() =>
  z.object({
    path: z.string(),
    label: z.string(),
    fileCount: z.number().int().nonnegative().optional(),
    badge: z.string().optional(),
    badgeColor: z.enum(['default', 'amber', 'indigo', 'green']).optional(),
    kind: z.enum(['repo-root', 'root-files']).optional(),
    children: z.array(treeNodeSchema).optional(),
  }),
);

export interface TreeNode {
  path: string;
  label: string;
  fileCount?: number;
  badge?: string;
  badgeColor?: 'default' | 'amber' | 'indigo' | 'green';
  /** Synthetic scope-tree nodes: 'repo-root' is the transparent container the
   *  sub-dirs hang under; 'root-files' is the leaf for the repo's own top-level
   *  files (deny token ROOT_FILES_SCOPE). Absent on real directory nodes. */
  kind?: 'repo-root' | 'root-files';
  children?: TreeNode[];
}

export const directoryTreeFieldSchema = baseField.extend({
  type: z.literal('directory-tree'),
  tree: z.array(treeNodeSchema),
  defaults: z.array(z.string()).optional(),
});

/** Pre-existing bundle row surfaced by the form so the composer can render
 *  edit/remove controls. `itemCount` is the live count from
 *  `custom_bundle_items` so the user sees what's already ingested without
 *  having to click into the row. */
export const bundleComposerInitialSchema = z.object({
  id: z.string(),
  name: z.string(),
  sourceType: z.enum(['zip', 'git']),
  gitUrl: z.string().optional(),
  gitBranch: z.string().optional(),
  archiveFilename: z.string().optional(),
  enabledKinds: z.array(z.enum(['agent', 'skill'])),
  itemCount: z.number().int().nonnegative(),
  status: z.enum(['active', 'syncing', 'failed']),
  lastSyncError: z.string().nullable().optional(),
  lastReplacementNote: z.string().nullable().optional(),
});

export type BundleComposerInitial = z.infer<typeof bundleComposerInitialSchema>;

export const bundleComposerCredentialOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
});

export type BundleComposerCredentialOption = z.infer<typeof bundleComposerCredentialOptionSchema>;

export const bundleComposerFieldSchema = baseField.extend({
  type: z.literal('bundle-composer'),
  initialBundles: z.array(bundleComposerInitialSchema),
  allowAddZip: z.boolean(),
  allowAddGit: z.boolean(),
  credentialOptions: z.array(bundleComposerCredentialOptionSchema),
});

/** Display-only panel: the renderer live-validates the instance-level global KB
 *  (enabled / DB / Ollama) and shows status + an Add/Fix action button. Carries
 *  the task's repo + CLI so the "Add a house rule" link can pre-fill them. */
export const globalKbStatusFieldSchema = baseField.extend({
  type: z.literal('global-kb-status'),
  repositoryId: z.string().nullable().optional(),
  cliProviderId: z.string().nullable().optional(),
});

export const leafFormFieldSchema = z.discriminatedUnion('type', [
  textFieldSchema,
  textareaFieldSchema,
  selectFieldSchema,
  multiSelectFieldSchema,
  checkboxFieldSchema,
  radioFieldSchema,
  selectWithTextFieldSchema,
  radioWithTextareaFieldSchema,
  directoryPickerFieldSchema,
  fileUploadFieldSchema,
  numberFieldSchema,
  noteFieldSchema,
  directoryTreeFieldSchema,
  bundleComposerFieldSchema,
  globalKbStatusFieldSchema,
]);

export type LeafFormField = z.infer<typeof leafFormFieldSchema>;

export const accordionItemSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  fields: z.array(leafFormFieldSchema),
  /** When true the item renders expanded on first paint instead of collapsed.
   *  Use when the user should see the item's content up front (e.g. the Q&A
   *  review gate shows each answer by default). Defaults to collapsed. */
  defaultOpen: z.boolean().optional(),
  /** Id of a `multi-select` field in this item whose LIVE selection is appended to
   *  the summary as `(n of m)`. The count has to be rendered rather than written
   *  into `title`, because `task_steps.form_schema` is stored and never rebuilt
   *  while the form is parked — a baked count states the selection at build time
   *  and then contradicts the boxes the user is ticking underneath it. Omitted, or
   *  naming anything but a multi-select here, renders `title` verbatim, so items
   *  persisted before this existed are unchanged. */
  titleCountFieldId: z.string().optional(),
});

export type AccordionItem = z.infer<typeof accordionItemSchema>;

export const accordionFieldSchema = baseField.extend({
  type: z.literal('accordion'),
  items: z.array(accordionItemSchema),
});

export const formFieldSchema = z.discriminatedUnion('type', [
  textFieldSchema,
  textareaFieldSchema,
  selectFieldSchema,
  multiSelectFieldSchema,
  checkboxFieldSchema,
  radioFieldSchema,
  selectWithTextFieldSchema,
  radioWithTextareaFieldSchema,
  directoryPickerFieldSchema,
  fileUploadFieldSchema,
  numberFieldSchema,
  noteFieldSchema,
  directoryTreeFieldSchema,
  accordionFieldSchema,
  bundleComposerFieldSchema,
  globalKbStatusFieldSchema,
]);

export type FormField = z.infer<typeof formFieldSchema>;

/**
 * The blast radius of a change, as structure rather than prose.
 *
 * Gate 1 used to render this as one markdown list: MEASURED on a real task, 363
 * bullets — 161 components the spec named plus 202 the plan's edges reach — flat
 * and unsorted inside a scroller holding 10,459px of content, with the hop count
 * as a `(2 hops)` suffix on each row. The plan canvas already answers the same
 * question well (the detail panel's Impact tab), so this carries the data in the
 * shape that view groups it by instead of a pre-rendered wall.
 *
 * Structured on the SECTION, not as a field: nothing here is an input.
 */
export const planImpactSectionSchema = z.object({
  /** Which repository's plan these ids belong to — the renderer links each row
   *  to `/repos/<id>/plan?node=<uuid>`. */
  repositoryId: z.string(),
  /** The components the spec itself named, with their plan parent so the list
   *  can be grouped the way the tree the reader browses is. `parentTitle` is
   *  null for the plan root. */
  named: z.array(
    z.object({ id: z.string(), title: z.string(), parentTitle: z.string().nullable() }),
  ),
  /** Everything the edge walk reached, in `groupImpactHops`' shape — `reversed`
   *  is what tells "depends on" from "depended on by", and a hop missing it
   *  would silently fall out of every relation group. */
  hops: z.array(
    z.object({
      nodeId: z.string(),
      title: z.string(),
      depth: z.number().int().positive(),
      viaKind: planEdgeKindSchema,
      reversed: z.boolean(),
    }),
  ),
  /** Non-null when a cap stopped the WALK. Must be shown: a short list read as
   *  "nothing else is affected" is the failure this whole view exists to
   *  prevent. */
  truncated: z.object({ reason: z.enum(['depth', 'nodes']), limit: z.number().int() }).nullable(),
  /** One bounded picture per radius, nearest first, so the reach buttons switch
   *  between server-rendered diagrams instead of the browser re-deriving a walk
   *  — which it could not do anyway, since a hop above carries no `viaNodeId`.
   *  `omitted` is the hops that radius reaches and the picture does not draw. */
  diagrams: z.array(
    z.object({
      depth: z.number().int().positive(),
      mermaid: z.string(),
      omitted: z.number().int().nonnegative(),
    }),
  ),
  /** Named components the diagram could not take as origins, which `named`
   *  still carries. The picture's budget goes to origins first and to their
   *  neighbours with what is left, so on a wide set this is the number that
   *  matters. */
  namedOmitted: z.number().int().nonnegative().optional(),
});

export type PlanImpactSection = z.infer<typeof planImpactSectionSchema>;

/** Read-only expandable info card shown above the form fields. Use for
 *  context the renderer should preview compactly (preview line) but make
 *  available in full when the user opts in (body). Body is auto-rendered
 *  as markdown (HTML) when it contains headings or fenced blocks; otherwise
 *  it falls back to a pre-wrapped text block. */
export const infoSectionSchema = z.object({
  /** Heading shown next to the disclosure triangle. */
  title: z.string().min(1),
  /** Optional one-line preview shown next to the title (e.g. counts, sizes). */
  preview: z.string().optional(),
  /** Full content shown when expanded. Empty when `planImpact` carries the
   *  content instead. */
  body: z.string(),
  /** When set, the renderer draws the structured plan-impact view in place of
   *  `body`. A section persisted before this existed has neither and renders as
   *  markdown exactly as it did — `task_steps.form_schema` is stored, so old
   *  gates keep replaying their old shape. */
  planImpact: planImpactSectionSchema.optional(),
  /** When true, the disclosure renders open on first paint. Use for the
   *  primary section users should see immediately (e.g. spec summary on
   *  the gate-1 form). Defaults to closed so secondary context stays out
   *  of the way. */
  defaultOpen: z.boolean().optional(),
});

export type InfoSection = z.infer<typeof infoSectionSchema>;

/** One row of a form's status summary — a clean two-column "item | status" grid
 *  with a coloured pill, rendered above the fields. Use for an at-a-glance pass/fail
 *  roll-up (e.g. gate-2's verification results) instead of a plain-text prelude.
 *  Producers should OMIT rows that don't apply (e.g. a skipped check) rather than
 *  emit a misleading status. */
export const statusSummaryItemSchema = z.object({
  /** Left-column label, e.g. "Tests", "Code review". */
  label: z.string().min(1),
  /** Pill colour: pass=green, fail=red, warn=amber, info=neutral. */
  status: z.enum(['pass', 'fail', 'warn', 'info']),
  /** Pill text. Defaults to the uppercased status (PASS/FAIL/WARN/INFO) when
   *  omitted; set it to surface a domain word (VALID, BLOCKING, ADVISORY, …). */
  statusLabel: z.string().optional(),
  /** Optional muted sub-line shown next to the label (e.g. "peer REQUEST_CHANGES"). */
  detail: z.string().optional(),
  /** Optional expandable content for this row (markdown, same rendering as an
   *  infoSection body). When present the row becomes a disclosure: the label/pill
   *  stay visible and the body reveals on click — co-locating each result with its
   *  evidence instead of a separate section list. */
  body: z.string().optional(),
  /** When true (and `body` is set) the row's disclosure renders open on first paint
   *  (use for failures the user must see). Defaults to closed. */
  defaultOpen: z.boolean().optional(),
});

export type StatusSummaryItem = z.infer<typeof statusSummaryItemSchema>;

export const formSchemaSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  /** Optional coloured status table rendered between the description and the
   *  infoSections. Omit non-applicable rows; an empty/absent array renders nothing. */
  statusSummary: z.array(statusSummaryItemSchema).optional(),
  /** Optional disclosures rendered between description and fields. */
  infoSections: z.array(infoSectionSchema).optional(),
  fields: z.array(formFieldSchema),
  submitLabel: z.string().optional(),
  /** How the form's primary CTA should behave when clicked:
   *   - 'submit' (default): submit the form values to the step (POST form).
   *   - 'retry': trigger a step retry instead — the renderer skips the form
   *     entirely and shows a single Retry button. Use when `detect` finds
   *     a precondition unmet (e.g. no git repo) and the only useful next
   *     action is for the user to fix the precondition and re-run detect.
   *   - 'clarify': POST the answer to the step's /clarify route — a mid-step
   *     clarification (e.g. the merge-resolver asking how to resolve a conflict)
   *     whose answer must NOT overwrite the step's form values. */
  submitAction: z.enum(['submit', 'retry', 'clarify']).optional(),
  /** Auto-submit this form (posting its field defaults / `{}`) WITHOUT pausing for
   *  the user, even when the task's auto-continue is off. Use for an info-only form
   *  that has nothing to decide (e.g. 06b's single-agent decision) — its
   *  infoSections still render on the done card for review. Forms with a real
   *  decision leave this unset so they gate. */
  autoSubmit: z.boolean().optional(),
});

export type FormSchema = z.infer<typeof formSchemaSchema>;

export const formSubmissionSchema = z.object({
  values: z.record(z.string(), z.unknown()),
});

export type FormSubmission = z.infer<typeof formSubmissionSchema>;

/** Evaluate a field's optional `visibleWhen` predicate against the current form values.
 *  A field whose predicate fails is neither rendered nor required. A value the
 *  form still submits for it must respect the field's limits.
 *
 *  Shared deliberately: the renderer decides what to SHOW and `validateFormValues`
 *  decides what to ENFORCE, and the two disagreeing is exactly the bug this fixes
 *  (11a-gate-4-push marked `remoteUrl` required behind an unticked `push` box, so
 *  declining the push — an input its own apply() handles — failed the whole task).
 *
 *  Works for accordion-nested fields too, since `values` is the whole form's map. */
export function isFieldVisible(
  field: {
    hidden?: boolean;
    visibleWhen?: {
      field: string;
      equals?: string | boolean;
      notEquals?: string | boolean;
      in?: string[];
    };
  },
  values: Record<string, unknown>,
): boolean {
  if (field.hidden === true) return false;
  const vw = field.visibleWhen;
  if (!vw) return true;
  const current = values[vw.field];
  if (vw.equals !== undefined) return current === vw.equals;
  if (vw.notEquals !== undefined) return current !== vw.notEquals;
  if (vw.in !== undefined) return typeof current === 'string' && vw.in.includes(current);
  return true;
}

/* The DOM counts UTF-16 code units, just like string.length. Both validators
 * check the untrimmed answer, including a default restored for a blank field. */
export function fieldLengthIssue(field: FormField, value: unknown): string | null {
  if ((field.type !== 'text' && field.type !== 'textarea') || field.maxLength === undefined)
    return null;
  const answer = value == null || value === '' ? field.default : value;
  if (typeof answer !== 'string' || answer.length <= field.maxLength) return null;
  return `${field.label} must be at most ${field.maxLength} ${field.maxLength === 1 ? 'character' : 'characters'}`;
}

/* Callers determine visibility and requiredness first. The server handles opaque
 * file uploads separately, while the browser expects a nonblank string. */
export function requiredValueIssue(field: FormField, value: unknown): string | null {
  const missing = `${field.label} is required`;
  switch (field.type) {
    case 'checkbox':
      return value === true ? null : 'Tick the box to continue';
    case 'multi-select':
    case 'directory-tree':
    case 'bundle-composer':
      return Array.isArray(value) && value.length > 0 ? null : missing;
    case 'number':
      return Number.isFinite(value) ? null : missing;
    case 'note':
    case 'global-kb-status':
    case 'accordion':
      return null;
    default:
      return typeof value === 'string' && value.trim() ? null : missing;
  }
}

/** The required marker and both submit validators use the same live choices. */
export function isFieldRequired(field: FormField, values: Record<string, unknown>): boolean {
  return (
    field.required === true ||
    (field.type === 'text' &&
      field.requiredWhen?.every((condition) =>
        isFieldVisible({ visibleWhen: condition }, values),
      ) === true)
  );
}
