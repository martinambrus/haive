'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import { diffLines } from 'diff';
import type { DiffDetails, FormField, FormSchema, LeafFormField } from '@haive/shared';
import { isFieldRequired } from '@haive/shared/schemas';
import { Button, FormError, Input, Label } from '@/components/ui';
import { DirectoryTreeSelect } from '@/components/directory-tree-select';
import { BundleComposer, type BundleComposerEntry } from '@/components/bundle-composer';
import { GlobalKbStatusPanel } from '@/components/global-kb-status-panel';
import { MarkdownView } from '@/components/markdown/markdown-view';
import { InlineMarkdown, INLINE_MD_CLASS } from '@/components/markdown/inline-markdown';
import { PersistedDetails } from '@/components/persisted-details';
import { PlanImpactSection } from '@/components/plan/plan-impact-section';
import { cn } from '@/lib/cn';
import { validateRequired, type FormValues } from '@/components/form-validation';
import { isFieldVisible } from '@/components/form-visibility';
import { accordionItemTitle } from '@/components/form-accordion-title';
import { HoursMinutesInput } from '@/components/hours-minutes-input';

export type { FormValues };

interface FormRendererProps {
  schema: FormSchema;
  /** Omit for fields that update their parent live through onValuesChange. */
  onSubmit?: (values: FormValues) => void | Promise<void>;
  disabled?: boolean;
  submitting?: boolean;
  initialValues?: FormValues;
  errorMessage?: string | null;
  onValuesChange?: (values: FormValues) => void;
  /** Render extra content (e.g. test buttons) after a specific field. */
  renderAfterField?: (fieldId: string, values: FormValues) => React.ReactNode;
  /** Content rendered right after the form title (before description + fields).
   *  Used by 08a to put the live-browser panel at the top so the user can test
   *  the app before the approve/reject decision, without scrolling. */
  headerSlot?: React.ReactNode;
  /** Content rendered after the status table / infoSections but BEFORE the fields.
   *  Used by Gate 2 to place the live-browser panel below the verification results
   *  table yet above the approve/reject decision. */
  beforeFieldsSlot?: React.ReactNode;
  /** Repository the form is being filled for. Required when the schema
   *  contains a `bundle-composer` field — the composer talks to /api/bundles
   *  on behalf of this repo. */
  repositoryId?: string | null;
  /** When set, renders a Skip button beside Submit for skippable steps. Wired
   *  to the same skip action as the step's action-row Skip, so confirmation and
   *  behaviour are identical — this is purely a more visible placement. */
  onSkip?: () => void;
  skipLabel?: string;
  skipDisabled?: boolean;
  /** Disables the submit button alone, leaving the fields editable. */
  submitDisabled?: boolean;
  /** When set, the status table + infoSections disclosures remember their open/closed
   *  state across reloads, keyed under this prefix (e.g. `task-ui:<taskId>:<stepId>`). */
  persistPrefix?: string;
  /** Hides the title heading, e.g. where the page already shows the same name above the form. */
  hideTitle?: boolean;
}

/** Read-only render of a form's infoSections (the disclosures that show specs /
 *  summaries above the fields). Exported so done steps can re-show the spec for
 *  review after the interactive form is gone. */
export function InfoSections({
  sections,
  persistPrefix,
}: {
  sections: FormSchema['infoSections'];
  /** When set, each section remembers its open/closed state across reloads under
   *  `<persistPrefix>:info:<index>`. Omit for in-memory-only (e.g. no task id yet). */
  persistPrefix?: string;
}) {
  if (!sections || sections.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {sections.map((section, i) => (
        <PersistedDetails
          key={`${section.title}-${i}`}
          persistKey={persistPrefix ? `${persistPrefix}:info:${i}` : null}
          defaultOpen={section.defaultOpen ?? false}
          className="rounded-md border border-neutral-800 bg-neutral-950/60"
          summaryClassName="cursor-pointer select-none px-3 py-2 text-sm text-neutral-200 marker:text-neutral-500 hover:bg-neutral-900"
          summary={
            <>
              <span className="font-medium">{section.title}</span>
              {section.preview && (
                <span className="ml-2 text-xs text-neutral-400 [overflow-wrap:anywhere]">
                  {section.preview}
                </span>
              )}
            </>
          }
        >
          <div className="border-t border-neutral-800">
            {/* A section carrying structured plan impact renders as the plan
                canvas's Impact view rather than as prose — see `planImpact` on
                the form schema. Sections persisted before that existed have no
                such payload and take the markdown path unchanged. */}
            {section.planImpact ? (
              <PlanImpactSection data={section.planImpact} />
            ) : (
              <MarkdownView body={section.body} enhanced title={section.title} toolbar />
            )}
          </div>
        </PersistedDetails>
      ))}
    </div>
  );
}

const STATUS_PILL: Record<string, string> = {
  pass: 'border-green-700/50 bg-green-900/60 text-green-300',
  fail: 'border-red-700/50 bg-red-900/60 text-red-300',
  warn: 'border-amber-700/50 bg-amber-900/60 text-amber-300',
  info: 'border-neutral-700 bg-neutral-800 text-neutral-300',
};
const STATUS_TEXT: Record<string, string> = {
  pass: 'PASS',
  fail: 'FAIL',
  warn: 'WARN',
  info: 'INFO',
};

type StatusItem = NonNullable<FormSchema['statusSummary']>[number];

function StatusRowHead({ item, expandable }: { item: StatusItem; expandable: boolean }) {
  return (
    <div className="flex items-center gap-2 px-3 py-2">
      {expandable && (
        <svg
          viewBox="0 0 20 20"
          className="caret h-3.5 w-3.5 shrink-0 text-neutral-500 transition-transform"
          fill="currentColor"
          aria-hidden
        >
          <path d="M7 5l6 5-6 5z" />
        </svg>
      )}
      <span className="min-w-0 flex-1 text-sm text-neutral-100">
        <span className="font-medium">{item.label}</span>
        {item.detail && (
          <span className="ml-2 text-xs text-neutral-400 [overflow-wrap:anywhere]">
            {item.detail}
          </span>
        )}
      </span>
      <span
        className={cn(
          'shrink-0 rounded border px-2 py-0.5 text-[11px] font-semibold leading-none',
          STATUS_PILL[item.status] ?? STATUS_PILL.info,
        )}
      >
        {item.statusLabel ?? STATUS_TEXT[item.status]}
      </span>
    </div>
  );
}

/** Coloured two-column status roll-up: label (+ optional detail) on the left, a
 *  coloured PASS/FAIL/WARN/INFO pill on the right. A row carrying a `body` becomes a
 *  disclosure that reveals its evidence in place, so each result sits with its detail
 *  instead of in a separate section list. Exported so done/skipped step cards can
 *  re-show the summary read-only, mirroring InfoSections. */
export function StatusSummary({
  items,
  persistPrefix,
}: {
  items?: FormSchema['statusSummary'];
  /** When set, each expandable row remembers its open/closed state across reloads
   *  under `<persistPrefix>:status:<index>`. */
  persistPrefix?: string;
}) {
  if (!items || items.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-md border border-neutral-800 bg-neutral-950/60">
      {items.map((item, i) => {
        const rowCls = 'border-b border-neutral-800 last:border-b-0';
        if (!item.body) {
          return (
            <div key={`${item.label}-${i}`} className={rowCls}>
              <StatusRowHead item={item} expandable={false} />
            </div>
          );
        }
        return (
          <PersistedDetails
            key={`${item.label}-${i}`}
            persistKey={persistPrefix ? `${persistPrefix}:status:${i}` : null}
            defaultOpen={item.defaultOpen ?? false}
            className={cn(rowCls, '[&[open]_.caret]:rotate-90')}
            summaryClassName="cursor-pointer select-none list-none hover:bg-neutral-900 [&::-webkit-details-marker]:hidden"
            summary={<StatusRowHead item={item} expandable />}
          >
            <div className="border-t border-neutral-800">
              <MarkdownView body={item.body} enhanced title={item.label} toolbar />
            </div>
          </PersistedDetails>
        );
      })}
    </div>
  );
}

function defaultValueFor(field: FormField): unknown {
  switch (field.type) {
    case 'textarea':
      return field.initialValue ?? field.default ?? '';
    case 'text':
    case 'select-with-text':
    case 'radio-with-textarea':
      return field.default ?? '';
    case 'select':
    case 'radio':
      return field.default;
    case 'multi-select':
      return field.defaults ?? [];
    case 'directory-tree':
      return field.defaults ?? [];
    case 'checkbox':
      return field.default ?? false;
    case 'number':
      return field.default;
    case 'directory-picker':
    case 'file-upload':
      return '';
    case 'accordion':
      return undefined;
    case 'bundle-composer':
      return field.initialBundles.map((b) => ({
        id: b.id,
        name: b.name,
        sourceType: b.sourceType,
        status: b.status,
        itemCount: b.itemCount,
      }));
  }
}

function addFieldDefaults(field: FormField, base: FormValues, overrides?: FormValues): void {
  if (field.type === 'accordion') {
    for (const item of field.items) {
      for (const leaf of item.fields) {
        addFieldDefaults(leaf, base, overrides);
      }
    }
    return;
  }
  const value = overrides?.[field.id] ?? defaultValueFor(field);
  if (value !== undefined && !(field.type === 'number' && value === '')) base[field.id] = value;
}

function buildInitial(schema: FormSchema, overrides?: FormValues): FormValues {
  const base: FormValues = {};
  for (const field of schema.fields) {
    addFieldDefaults(field, base, overrides);
  }
  return base;
}

export function isSubmitBlocked(state: {
  disabled: boolean;
  submitting: boolean;
  submitDisabled: boolean;
}): boolean {
  return state.disabled || state.submitting || state.submitDisabled;
}

export function FormRenderer({
  schema,
  onSubmit,
  disabled = false,
  submitting = false,
  initialValues,
  errorMessage,
  onValuesChange,
  renderAfterField,
  headerSlot,
  beforeFieldsSlot,
  repositoryId,
  onSkip,
  skipLabel,
  skipDisabled = false,
  submitDisabled = false,
  persistPrefix,
  hideTitle = false,
}: FormRendererProps) {
  const initial = useMemo(() => buildInitial(schema, initialValues), [schema, initialValues]);
  const [values, setValues] = useState<FormValues>(initial);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    onValuesChange?.(values);
  }, [values]); // eslint-disable-line react-hooks/exhaustive-deps

  function update(id: string, value: unknown) {
    setValues((prev) => {
      const next = { ...prev };
      if (value === undefined) delete next[id];
      else next[id] = value;
      return next;
    });
    if (localError) setLocalError(null);
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!onSubmit || isSubmitBlocked({ disabled, submitting, submitDisabled })) return;
    const required = validateRequired(schema, values);
    if (required) {
      setLocalError(required);
      return;
    }
    setLocalError(null);
    await onSubmit(values);
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-5">
      <div>
        {!hideTitle && <h3 className="text-lg font-semibold text-neutral-50">{schema.title}</h3>}
        {schema.description && (
          <InlineMarkdown body={schema.description} className="mt-1 text-sm text-neutral-400" />
        )}
      </div>
      {headerSlot}
      <StatusSummary items={schema.statusSummary} persistPrefix={persistPrefix} />
      <InfoSections sections={schema.infoSections} persistPrefix={persistPrefix} />
      {beforeFieldsSlot}
      <div className="flex flex-col gap-4">
        {schema.fields.map((field) =>
          isFieldVisible(field, values) ? (
            <div key={field.id}>
              {field.type === 'accordion' ? (
                <AccordionField
                  field={field}
                  values={values}
                  onChange={update}
                  disabled={disabled || submitting}
                />
              ) : (
                <FieldRow
                  field={field}
                  required={isFieldRequired(field, values)}
                  value={values[field.id]}
                  onChange={(value) => update(field.id, value)}
                  disabled={disabled || submitting}
                  repositoryId={repositoryId ?? null}
                />
              )}
              {renderAfterField?.(field.id, values)}
            </div>
          ) : null,
        )}
      </div>
      <FormError message={localError ?? errorMessage ?? null} />
      <div className="flex items-center gap-3">
        {onSubmit && (
          <Button
            type="submit"
            disabled={isSubmitBlocked({ disabled, submitting, submitDisabled })}
          >
            {submitting ? 'Submitting...' : (schema.submitLabel ?? 'Submit')}
          </Button>
        )}
        {onSkip && (
          <Button
            type="button"
            variant="primary"
            disabled={submitting || skipDisabled}
            onClick={onSkip}
            title="Skip this optional step and continue to the next one."
          >
            {skipLabel ?? 'Skip step'}
          </Button>
        )}
      </div>
    </form>
  );
}

const BADGE_COLORS: Record<string, string> = {
  default: 'bg-neutral-800 text-neutral-300',
  amber: 'bg-amber-900/60 text-amber-300',
  indigo: 'bg-indigo-900/60 text-indigo-300',
  green: 'bg-green-900/60 text-green-300',
};

interface DiffDisclosureProps {
  details: DiffDetails;
}

/** Expandable per-line diff. baseline=null is treated as an empty file
 *  (renders the full `current` body as additions). The `editable` flag is
 *  carried through the schema for forward compatibility but ignored here —
 *  the upgrade form ships read-only diffs today. Workflow tasks will later
 *  honor `editable: true` to allow inline corrections before apply. */
function DiffDisclosure({ details }: DiffDisclosureProps) {
  const { baseline, current } = details;
  const { lines, added, removed } = useMemo(() => {
    const parts = diffLines(baseline ?? '', current);
    let addedCount = 0;
    let removedCount = 0;
    const out: Array<{ kind: 'add' | 'remove' | 'context'; text: string }> = [];
    for (const part of parts) {
      const partLines = part.value.split('\n');
      // diffLines emits a trailing '' when the segment ends with \n; drop it
      // so we don't render a blank diff row.
      if (partLines.length > 0 && partLines[partLines.length - 1] === '') partLines.pop();
      const kind: 'add' | 'remove' | 'context' = part.added
        ? 'add'
        : part.removed
          ? 'remove'
          : 'context';
      for (const line of partLines) {
        out.push({ kind, text: line });
        if (kind === 'add') addedCount += 1;
        else if (kind === 'remove') removedCount += 1;
      }
    }
    return { lines: out, added: addedCount, removed: removedCount };
  }, [baseline, current]);

  const summary =
    baseline === null
      ? `View new content (${added} line${added === 1 ? '' : 's'})`
      : `View diff (+${added} / -${removed})`;

  return (
    <details className="ml-6 mt-1 rounded border border-neutral-800 bg-neutral-950 text-xs">
      <summary className="cursor-pointer select-none px-2 py-1 text-neutral-400 hover:text-neutral-200">
        {summary}
      </summary>
      <div className="max-h-96 overflow-auto [scrollbar-gutter:stable] border-t border-neutral-800 font-mono text-[11px] leading-tight">
        {lines.length === 0 ? (
          <div className="px-2 py-1 text-neutral-500">No content changes.</div>
        ) : (
          // w-max sizes this block to the widest line so each line's background
          // spans the whole horizontal scroll extent (min-w-full keeps it at
          // least the visible width); otherwise the add/remove tint clips at the
          // right edge when a line overflows. pb-3 keeps the last line clear of
          // the overlay horizontal scrollbar. Mirrors CommitDiffViewer.InlineDiff.
          <div className="w-max min-w-full pb-3">
            {lines.map((line, i) => {
              const cls =
                line.kind === 'add'
                  ? 'bg-green-950/60 text-green-200'
                  : line.kind === 'remove'
                    ? 'bg-red-950/60 text-red-200'
                    : 'text-neutral-500';
              const prefix = line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  ';
              return (
                <div key={i} className={cn('min-w-full whitespace-pre px-2', cls)}>
                  {prefix}
                  {line.text}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </details>
  );
}

function OptionBadge({ text, color }: { text: string; color?: string }) {
  const cls = BADGE_COLORS[color ?? 'default'] ?? BADGE_COLORS.default;
  return (
    <span
      className={cn(
        'ml-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-medium leading-none',
        cls,
      )}
    >
      {text}
    </span>
  );
}

/** A small "i" info icon with a styled HTML hover/focus tooltip (not the native
 *  title attribute). Used for per-option explanations on radio fields. */
function InfoTooltip({ content }: { content: string }) {
  return (
    <span className="group/tip relative inline-flex align-middle">
      <button
        type="button"
        aria-label="More information"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className="inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-neutral-600 text-[10px] font-semibold leading-none text-neutral-400 transition-colors hover:border-neutral-400 hover:text-neutral-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500"
      >
        i
      </button>
      <span
        role="tooltip"
        className="pointer-events-none absolute left-1/2 top-full z-30 mt-2 w-72 -translate-x-1/2 whitespace-pre-line rounded-md border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs font-normal leading-relaxed text-neutral-200 opacity-0 shadow-xl transition-opacity duration-150 group-hover/tip:opacity-100 group-focus-within/tip:opacity-100"
      >
        {content}
      </span>
    </span>
  );
}

type AccordionFormField = Extract<FormField, { type: 'accordion' }>;

interface AccordionFieldProps {
  field: AccordionFormField;
  values: FormValues;
  onChange: (id: string, value: unknown) => void;
  disabled: boolean;
}

function AccordionField({ field, values, onChange, disabled }: AccordionFieldProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={field.id}>{field.label}</Label>
      {field.description && (
        <InlineMarkdown body={field.description} className="text-xs text-neutral-200" />
      )}
      <div className="flex flex-col overflow-hidden rounded-md border border-neutral-800 bg-neutral-950">
        {field.items.map((item, idx) => (
          <details
            key={`${field.id}-item-${idx}`}
            open={item.defaultOpen ?? false}
            className="border-b border-neutral-800 last:border-b-0"
          >
            <summary className="cursor-pointer select-none px-3 py-2 text-sm text-neutral-100 hover:bg-neutral-900">
              {accordionItemTitle(item, values)}
            </summary>
            <div className="flex flex-col gap-3 border-t border-neutral-800 bg-neutral-950 px-3 py-3">
              {item.description && (
                <InlineMarkdown body={item.description} className="text-xs text-neutral-200" />
              )}
              {item.fields.map((leaf) =>
                isFieldVisible(leaf, values) ? (
                  <FieldRow
                    key={leaf.id}
                    field={leaf}
                    required={isFieldRequired(leaf, values)}
                    value={values[leaf.id]}
                    onChange={(value) => onChange(leaf.id, value)}
                    disabled={disabled}
                  />
                ) : null,
              )}
            </div>
          </details>
        ))}
      </div>
    </div>
  );
}

interface FieldRowProps {
  field: LeafFormField;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled: boolean;
  repositoryId?: string | null;
}

function FieldRow({
  field,
  value,
  onChange,
  disabled,
  repositoryId,
  required,
}: FieldRowProps & { required: boolean }) {
  // Generated, since two forms on one page can hold the same field id.
  const labelId = useId();
  if (field.type === 'note') {
    const warning = field.variant === 'warning';
    return (
      <div
        className={
          warning
            ? 'rounded-md border border-amber-700/60 bg-amber-950/30 px-3 py-2 text-sm text-amber-200'
            : 'text-sm text-neutral-400'
        }
      >
        <h4
          className={cn(
            'mb-1 text-sm font-semibold',
            warning ? 'text-amber-100' : 'text-neutral-200',
          )}
        >
          {field.label}
        </h4>
        <MarkdownView body={field.body} enhanced className={INLINE_MD_CLASS} />
      </div>
    );
  }
  if (field.type === 'checkbox') {
    return (
      <div className="flex flex-col gap-1">
        <label className="flex items-center gap-2 text-sm text-neutral-200">
          <input
            id={field.id}
            type="checkbox"
            checked={Boolean(value)}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked)}
          />
          <span>
            {field.label}
            {required && <span className="ml-1 text-red-400">*</span>}
          </span>
        </label>
        {field.description && (
          <InlineMarkdown body={field.description} className="pl-6 text-xs text-neutral-200" />
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <Label
        id={labelId}
        htmlFor={field.type === 'select-with-text' ? `${labelId}-control` : field.id}
      >
        {field.label}
        {required && <span className="ml-1 text-red-400">*</span>}
      </Label>
      {field.description && (
        <InlineMarkdown body={field.description} className="text-xs text-neutral-200" />
      )}
      {field.type !== 'multi-select' && field.details?.kind === 'diff' && (
        <DiffDisclosure details={field.details} />
      )}
      <FieldControl
        field={field}
        labelId={labelId}
        value={value}
        onChange={onChange}
        disabled={disabled}
        repositoryId={repositoryId ?? null}
      />
    </div>
  );
}

function FieldControl({
  field,
  labelId,
  value,
  onChange,
  disabled,
  repositoryId,
}: FieldRowProps & { labelId: string }) {
  const selectClass = cn(
    'h-10 w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500',
  );
  const textareaClass = cn(
    'w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500',
  );

  switch (field.type) {
    case 'note':
      // Read-only notes are rendered by FieldRow; they never reach FieldControl.
      return null;
    case 'text':
      return (
        <Input
          id={field.id}
          type="text"
          maxLength={field.maxLength}
          value={(value as string) ?? ''}
          placeholder={field.placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case 'textarea':
      return (
        <textarea
          id={field.id}
          rows={field.rows ?? 4}
          maxLength={field.maxLength}
          value={(value as string) ?? ''}
          placeholder={field.placeholder}
          disabled={disabled}
          className={textareaClass}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case 'number':
      // Forms are persisted. Older estimate gates predate the explicit unit,
      // so recognise their existing field id while preserving the numeric payload.
      if (field.unit === 'hours' || field.id === 'estimatedHours') {
        return (
          <HoursMinutesInput
            id={field.id}
            label={field.label}
            value={typeof value === 'number' ? value : ''}
            onChange={(next) => onChange(next === '' ? undefined : next)}
            min={field.min}
            max={field.max}
            required={field.required}
            disabled={disabled}
          />
        );
      }
      return (
        <Input
          id={field.id}
          type="number"
          value={value === undefined || value === null || value === '' ? '' : String(value)}
          min={field.min}
          max={field.max}
          step={field.step}
          disabled={disabled}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === '') return onChange(undefined);
            const parsed = Number(raw);
            onChange(Number.isNaN(parsed) ? raw : parsed);
          }}
        />
      );
    case 'select': {
      // A placeholder must not collide with a real option, including an empty-string choice.
      let unanswered = '__haive_unanswered__';
      while (field.options.some((option) => option.value === unanswered)) unanswered += '_';
      return (
        <select
          id={field.id}
          value={typeof value === 'string' ? value : unanswered}
          disabled={disabled}
          className={selectClass}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value={unanswered} disabled hidden>
            Select an option
          </option>
          {field.options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      );
    }
    case 'multi-select': {
      const current = Array.isArray(value) ? (value as string[]) : [];
      const options = field.options;
      const hasGroups = options.some((o) => typeof o.group === 'string' && o.group.length > 0);
      const quickBtn =
        'rounded border border-neutral-800 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-300 hover:border-indigo-700 hover:bg-indigo-950 disabled:opacity-50';

      const renderCheckbox = (opt: (typeof options)[number]) => {
        const checked = current.includes(opt.value);
        return (
          <div key={opt.value} className="flex flex-col">
            {/* Option labels are markdown, like their descriptions: several steps
                already write inline code into them to set an identifier apart from
                the prose around it. The two native <select> renderers below keep
                theirs plain — an <option> can hold text and nothing else — so a
                label written for a dropdown must stay readable unrendered. */}
            <label className="flex items-center gap-2 text-sm text-neutral-200">
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={(e) => {
                  if (e.target.checked) {
                    onChange([...current, opt.value]);
                  } else {
                    onChange(current.filter((v) => v !== opt.value));
                  }
                }}
              />
              <InlineMarkdown body={opt.label} />
              {opt.badge && <OptionBadge text={opt.badge} color={opt.badgeColor} />}
            </label>
            {/* Sub-text under the box, as the radio renderers already do. 06_5 puts the
                model's reason here for an agent it declined — an option that unticks
                itself with no visible reason is a decision the user cannot audit. The
                indent clears the checkbox so the text lines up with the label. */}
            {opt.description && (
              <InlineMarkdown
                body={opt.description}
                className="ml-6 mt-0.5 text-xs text-neutral-400"
              />
            )}
            {opt.details?.kind === 'diff' && <DiffDisclosure details={opt.details} />}
          </div>
        );
      };

      const distinctGroups: string[] = [];
      const grouped = new Map<string, typeof options>();
      if (hasGroups) {
        for (const opt of options) {
          const g = opt.group ?? '';
          let bucket = grouped.get(g);
          if (!bucket) {
            bucket = [];
            grouped.set(g, bucket);
            distinctGroups.push(g);
          }
          bucket.push(opt);
        }
      }

      const toggleGroup = (groupValues: string[]) => {
        const allSelected = groupValues.every((v) => current.includes(v));
        if (allSelected) {
          onChange(current.filter((v) => !groupValues.includes(v)));
        } else {
          onChange(Array.from(new Set([...current, ...groupValues])));
        }
      };

      return (
        <div role="group" aria-labelledby={labelId} className="flex flex-col gap-2">
          {options.length > 1 && (
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange(options.map((o) => o.value))}
                className={quickBtn}
              >
                Select all ({options.length})
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange([])}
                className={quickBtn}
              >
                Deselect all
              </button>
            </div>
          )}
          {hasGroups ? (
            <div className="flex flex-col gap-2.5">
              {distinctGroups.map((g) => {
                const groupOpts = grouped.get(g) ?? [];
                const groupValues = groupOpts.map((o) => o.value);
                const allInGroup = groupValues.every((v) => current.includes(v));
                return (
                  <div key={g || '__ungrouped__'} className="flex flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-neutral-300">{g || 'Other'}</span>
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => toggleGroup(groupValues)}
                        className={quickBtn}
                      >
                        {allInGroup ? `Deselect ${groupOpts.length}` : `Select ${groupOpts.length}`}
                      </button>
                    </div>
                    <div className="flex flex-col gap-1 pl-3">{groupOpts.map(renderCheckbox)}</div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">{options.map(renderCheckbox)}</div>
          )}
        </div>
      );
    }
    case 'radio':
      return (
        <div role="radiogroup" aria-labelledby={labelId} className="flex flex-col gap-2">
          {field.options.map((opt) => (
            <label key={opt.value} className="flex flex-col gap-0.5 text-sm text-neutral-200">
              <span className="flex items-center gap-2">
                <input
                  type="radio"
                  name={field.id}
                  value={opt.value}
                  checked={value === opt.value}
                  disabled={disabled}
                  onChange={(e) => onChange(e.target.value)}
                />
                <InlineMarkdown body={opt.label} />
                {opt.badge && <OptionBadge text={opt.badge} color={opt.badgeColor} />}
                {opt.info && <InfoTooltip content={opt.info} />}
              </span>
              {opt.description && (
                <InlineMarkdown body={opt.description} className="pl-6 text-xs text-neutral-400" />
              )}
            </label>
          ))}
        </div>
      );
    case 'checkbox':
      return (
        <label className="flex items-center gap-2 text-sm text-neutral-200">
          <input
            id={field.id}
            type="checkbox"
            checked={Boolean(value)}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked)}
          />
          <span>{field.label}</span>
        </label>
      );
    case 'select-with-text': {
      const current = typeof value === 'string' ? value : '';
      const matchesPredefined = field.predefined.some((opt) => opt.value === current);
      const mode = matchesPredefined ? 'predefined' : 'custom';
      return (
        <div className="flex flex-col gap-2">
          <select
            id={`${labelId}-control`}
            value={mode === 'predefined' ? current : '__custom__'}
            disabled={disabled}
            className={selectClass}
            onChange={(e) => {
              if (e.target.value === '__custom__') {
                onChange('');
              } else {
                onChange(e.target.value);
              }
            }}
          >
            {field.predefined.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
            <option value="__custom__">Custom...</option>
          </select>
          {mode === 'custom' && (
            <Input
              type="text"
              aria-labelledby={labelId}
              value={current}
              placeholder={field.placeholder}
              disabled={disabled}
              onChange={(e) => onChange(e.target.value)}
            />
          )}
        </div>
      );
    }
    case 'radio-with-textarea':
      return (
        <RadioWithTextareaControl
          field={field}
          labelId={labelId}
          value={value}
          onChange={onChange}
          disabled={disabled}
          textareaClass={textareaClass}
        />
      );
    case 'directory-picker':
      return (
        <Input
          id={field.id}
          type="text"
          value={(value as string) ?? ''}
          placeholder={field.rootPath ?? '/path/to/dir'}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      );
    case 'file-upload':
      return (
        <p className="text-sm text-neutral-500">File upload not wired to this renderer yet.</p>
      );
    case 'directory-tree': {
      const current = Array.isArray(value) ? (value as string[]) : [];
      return (
        <div role="group" aria-labelledby={labelId}>
          <DirectoryTreeSelect
            tree={field.tree}
            value={current}
            onChange={(paths) => onChange(paths)}
            disabled={disabled}
          />
        </div>
      );
    }
    case 'bundle-composer': {
      const current = Array.isArray(value) ? (value as BundleComposerEntry[]) : [];
      if (!repositoryId) {
        return (
          <p className="text-sm text-amber-300">
            Bundle composer requires a repository — none associated with this task.
          </p>
        );
      }
      return (
        <div role="group" aria-labelledby={labelId}>
          <BundleComposer
            initialBundles={field.initialBundles}
            allowAddZip={field.allowAddZip}
            allowAddGit={field.allowAddGit}
            credentialOptions={field.credentialOptions}
            repositoryId={repositoryId}
            value={current}
            onChange={(next) => onChange(next)}
            disabled={disabled}
          />
        </div>
      );
    }
    case 'global-kb-status':
      return (
        <GlobalKbStatusPanel
          repositoryId={field.repositoryId ?? null}
          cliProviderId={field.cliProviderId ?? null}
        />
      );
  }
}

type RadioWithTextareaField = Extract<LeafFormField, { type: 'radio-with-textarea' }>;

interface RadioWithTextareaControlProps {
  field: RadioWithTextareaField;
  labelId: string;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled: boolean;
  textareaClass: string;
}

/** Visible radios + a "Custom answer" radio that reveals a textarea. The
 *  custom-mode flag lives in local state so clicking the custom radio shows
 *  the textarea even before the user types anything (an empty submitted value
 *  alone can't distinguish "nothing picked" from "custom selected, blank"). */
function RadioWithTextareaControl({
  field,
  labelId,
  value,
  onChange,
  disabled,
  textareaClass,
}: RadioWithTextareaControlProps) {
  const current = typeof value === 'string' ? value : '';
  const matchesPredefined = field.predefined.some((opt) => opt.value === current);
  const [customMode, setCustomMode] = useState<boolean>(
    () => current.length > 0 && !matchesPredefined,
  );

  useEffect(() => {
    if (matchesPredefined && customMode) setCustomMode(false);
    if (!matchesPredefined && current.length > 0 && !customMode) setCustomMode(true);
  }, [matchesPredefined, current, customMode]);

  const mode: 'predefined' | 'custom' | 'unset' = matchesPredefined
    ? 'predefined'
    : customMode
      ? 'custom'
      : 'unset';
  const customLabel = field.customLabel ?? 'Custom answer';

  return (
    <div role="radiogroup" aria-labelledby={labelId} className="flex flex-col gap-1.5">
      {field.predefined.map((opt) => (
        <label key={opt.value} className="flex items-center gap-2 text-sm text-neutral-200">
          <input
            type="radio"
            name={field.id}
            value={opt.value}
            checked={mode === 'predefined' && current === opt.value}
            disabled={disabled}
            onChange={() => {
              setCustomMode(false);
              onChange(opt.value);
            }}
          />
          <InlineMarkdown body={opt.label} />
          {opt.badge && <OptionBadge text={opt.badge} color={opt.badgeColor} />}
        </label>
      ))}
      <label className="flex items-center gap-2 text-sm text-neutral-200">
        <input
          type="radio"
          name={field.id}
          value="__custom__"
          checked={mode === 'custom'}
          disabled={disabled}
          onChange={() => {
            setCustomMode(true);
            if (matchesPredefined) onChange('');
          }}
        />
        <span>{customLabel}</span>
      </label>
      {mode === 'custom' && (
        <textarea
          aria-label={customLabel}
          rows={field.rows ?? 4}
          value={current}
          placeholder={field.placeholder}
          disabled={disabled}
          className={textareaClass}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  );
}
