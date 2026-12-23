'use client';

import { useEffect, useId, useState } from 'react';
import { taskBudgetLimitsSchema } from '@haive/shared/schemas';
import { api, type TaskBudget, type TaskBudgetBand, type TaskBudgetLimits } from '@/lib/api-client';
import { budgetUsdText, isBudgetHeld } from '@/lib/task-state';
import { Button, Card, CardHeader, CardTitle, FormError, Input, Label } from '@/components/ui';
import { Dialog, DialogContent, DialogTitle } from '@/components/dialog';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';

export interface BudgetDraft {
  tokenLimit: string;
  costLimitUsd: string;
}
export const budgetDraft = (limits: TaskBudgetLimits): BudgetDraft => ({
  tokenLimit: limits.tokenLimit === null ? '' : String(limits.tokenLimit),
  costLimitUsd: limits.costLimitUsd ?? '',
});
export function parseBudgetDraft(draft: BudgetDraft): TaskBudgetLimits {
  const result = taskBudgetLimitsSchema.safeParse({
    tokenLimit: draft.tokenLimit.trim() === '' ? null : Number(draft.tokenLimit),
    costLimitUsd: draft.costLimitUsd.trim() || null,
  });
  if (!result.success)
    throw new Error(
      'Use a positive whole token limit and a positive USD amount with up to four decimal places (maximum 99999999.9999), or leave blank to turn a limit off.',
    );
  return result.data;
}
export function TaskBudgetFields({
  value,
  onChange,
  disabled = false,
}: {
  value: BudgetDraft;
  onChange: (value: BudgetDraft, field: keyof BudgetDraft) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-tokens`}>Token limit</Label>
          <Input
            id={`${id}-tokens`}
            // Keep incomplete numbers such as "-" or "1e" for inline schema validation.
            // A number input sanitizes them to empty, which would clear the limit.
            type="text"
            inputMode="numeric"
            value={value.tokenLimit}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, tokenLimit: e.target.value }, 'tokenLimit')}
            placeholder="Off"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-usd`}>Cost limit (USD)</Label>
          <Input
            id={`${id}-usd`}
            inputMode="decimal"
            value={value.costLimitUsd}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, costLimitUsd: e.target.value }, 'costLimitUsd')}
            placeholder="Off"
          />
        </div>
      </div>
      <InlineMarkdown
        body="Empty means off. USD includes real and notional spend. A reached limit holds new work; calls already running finish and can exceed it."
        className="text-xs text-neutral-400"
      />
    </div>
  );
}
const BAND_TONE: Record<TaskBudgetBand, string> = {
  0: 'text-neutral-300',
  50: 'text-amber-300',
  75: 'text-amber-200',
  90: 'text-orange-300',
  100: 'text-red-300',
};
function BudgetMeter({
  label,
  used,
  usedValue,
  limit,
  band,
}: {
  label: string;
  used: string;
  usedValue: number | null;
  limit: number;
  band: TaskBudgetBand | null;
}) {
  // Display arithmetic only; warning tones and enforcement use the server's band.
  const ratio = usedValue === null ? NaN : (usedValue / limit) * 100;
  const percentage = Number.isFinite(ratio) ? ratio : null;
  const barPercent = percentage === null ? undefined : Math.max(0, Math.min(100, percentage));
  // Round away float error (29 / 100 * 100 = 28.999…) before flooring to two decimals, so an
  // exact value is never shown 0.01 low; below the limit the text never reaches 100%.
  const floored = percentage === null ? null : Math.floor(Math.round(percentage * 1e6) / 1e4) / 100;
  const percent =
    floored === null
      ? 'Percentage unknown'
      : `${usedValue !== null && usedValue < limit && floored >= 100 ? 99.99 : floored}%`;
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={barPercent}
      aria-valuetext={percent}
      className={band === null ? BAND_TONE[0] : BAND_TONE[band]}
    >
      <div className="flex flex-wrap justify-between gap-x-4 text-xs">
        <span>{used}</span>
        <span>{percent}</span>
      </div>
      <div className="mt-1 h-1 rounded bg-neutral-800" aria-hidden="true">
        <div className="h-1 rounded bg-current" style={{ width: `${barPercent ?? 0}%` }} />
      </div>
    </div>
  );
}
function BudgetHoldBanner() {
  return (
    <div
      role="status"
      className="mt-3 rounded border border-amber-500/50 bg-amber-500/10 px-3 py-2"
    >
      <InlineMarkdown
        body="This task is held at its budget. Raise or clear a limit, then choose Resume. Calls already running can finish. A manual or administrator pause still applies."
        className="text-sm text-amber-200"
      />
    </div>
  );
}
export function TaskBudgetPanel({
  taskId,
  status,
  budgetParkedAt,
  deadAt,
  budget,
  onSaved,
}: {
  taskId: string;
  status: string;
  budgetParkedAt?: string | null;
  deadAt?: string | null;
  budget: TaskBudget | null | undefined;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<BudgetDraft>({ tokenLimit: '', costLimitUsd: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editable = !!budget && !deadAt && !['completed', 'cancelled', 'failed'].includes(status);
  useEffect(() => {
    if (!editable) setOpen(false);
  }, [editable]);
  const held = isBudgetHeld({ status, budgetParkedAt, deadAt });
  if (!budget) return held ? <BudgetHoldBanner /> : null;
  const enabled = budget.tokenLimit !== null || budget.costLimitUsd !== null;
  // A finished task with no limits has nothing to show or edit: no empty card.
  if (!enabled && !editable && !held) return null;
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      // One read/write API operation: never PATCH each dimension separately.
      await api.patch<TaskBudgetLimits>(`/tasks/${taskId}/budget`, parseBudgetDraft(draft));
      setOpen(false);
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section aria-label="Task budget" className="rounded-md border border-neutral-800 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-neutral-200">Task budget</h2>
        {editable && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setDraft(budgetDraft(budget));
              setError(null);
              setOpen(true);
            }}
          >
            Edit limits
          </Button>
        )}
      </div>
      {enabled && (
        <div className="mt-2 flex flex-col gap-2">
          {budget.tokenLimit !== null && (
            <BudgetMeter
              label="Token budget"
              used={`${budget.totalTokens ?? 'Unknown'} / ${budget.tokenLimit} tokens`}
              usedValue={budget.totalTokens}
              limit={budget.tokenLimit}
              band={budget.tokenBand}
            />
          )}
          {budget.costLimitUsd !== null && (
            <BudgetMeter
              label="USD budget"
              used={`$${budgetUsdText(budget.costUsd)} / $${budget.costLimitUsd} USD`}
              usedValue={Number(budget.costUsd)}
              limit={Number(budget.costLimitUsd)}
              band={budget.costBand}
            />
          )}
          {budget.inFlightCount > 0 && (
            <InlineMarkdown
              body="Live cost coverage is partial: a running call's recorded tokens count now; its cost is included after it finishes."
              className="text-xs text-neutral-400"
            />
          )}
          {budget.partial && (
            <InlineMarkdown
              body="Usage coverage is partial: some recorded usage or prices are unknown. Totals show known usage only."
              className="text-xs text-amber-300"
            />
          )}
        </div>
      )}
      {held && <BudgetHoldBanner />}
      <Dialog open={open && editable} onOpenChange={setOpen} aria-label="Edit task budget">
        <DialogContent>
          <DialogTitle>Edit task budget</DialogTitle>
          <form noValidate onSubmit={save} className="mt-4 flex flex-col gap-4">
            <TaskBudgetFields value={draft} onChange={setDraft} disabled={saving} />
            <InlineMarkdown
              body="Saving limits keeps any budget hold in place. Choose Resume after raising or clearing the reached limit."
              className="text-xs text-neutral-400"
            />
            <FormError message={error} />
            <div className="flex gap-2">
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving…' : 'Save limits'}
              </Button>
              <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
export function TaskBudgetSettings() {
  const [draft, setDraft] = useState<BudgetDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError(null);
    api
      .get<TaskBudgetLimits>('/user-settings/task-budget')
      .then((limits) => {
        if (active) setDraft(budgetDraft(limits));
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [attempt]);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const limits = await api.put<TaskBudgetLimits>(
        '/user-settings/task-budget',
        parseBudgetDraft(draft),
      );
      setDraft(budgetDraft(limits));
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Task budget</CardTitle>
      </CardHeader>
      <InlineMarkdown
        body="Defaults apply to tasks created afterwards. Existing tasks keep their limits. You can override both limits when creating a task or edit them on its page."
        className="mb-4 text-sm text-neutral-400"
      />
      {draft ? (
        <form noValidate onSubmit={save} className="flex flex-col gap-4">
          <TaskBudgetFields
            value={draft}
            onChange={(value) => {
              setDraft(value);
              setSaved(false);
            }}
            disabled={saving}
          />
          <FormError message={error} />
          {saved && (
            <InlineMarkdown body="Budget defaults saved." className="text-sm text-emerald-300" />
          )}
          <div>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save defaults'}
            </Button>
          </div>
        </form>
      ) : error ? (
        <>
          <FormError message={error} />
          <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </Button>
        </>
      ) : (
        <InlineMarkdown body="Loading budget defaults…" className="text-sm text-neutral-400" />
      )}
    </Card>
  );
}
