import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { pinnedTaskStepIds } from '@haive/shared/modularity';
import {
  assertInsightTaskSteps,
  InsightRunListError,
} from '../../../queues/insight-continuation.js';
import { stepRegistry } from '../../registry.js';
import type { StepContext } from '../../step-definition.js';
import type { StatusSummaryItem } from '@haive/shared';
import { collapseToLine } from '../_untrusted-repo.js';
import type { Insight, LoadedInsight } from '@haive/shared/step';
export { loadUnactedInsights } from './_insight-loader.js';
import { code } from './_plan-ops.js';
import { asPlainText } from './_similar-sites.js';

export { INSIGHTS_AT_GATE } from '@haive/shared';
const INSIGHT_FIELD_CHARS = 200;

/** Persist only the legacy gate shape: bounded display fields, with the pre-filter parser id. */
export function gateInsights(
  insights: readonly (Insight & Pick<LoadedInsight, 'legacyId'>)[],
): Insight[] {
  const clip = (text: string): string => collapseToLine(text).slice(0, INSIGHT_FIELD_CHARS);
  return insights.map((i) => ({
    id: clip(i.legacyId ?? i.id),
    sourceStep: clip(i.sourceStep),
    title: clip(i.title),
    location: clip(i.location),
    description: clip(i.description),
  }));
}

/** The gate row listing them, or null when there are none. `nextStep` says what this gate lets
 *  the person do about them. */
export function insightsRow(
  insights: readonly Insight[],
  omitted: number,
  nextStep: string,
): StatusSummaryItem | null {
  if (insights.length === 0) return null;
  const total = insights.length + omitted;
  const clip = (text: string): string => collapseToLine(text).slice(0, INSIGHT_FIELD_CHARS);
  const display = insights.map((i) => ({
    ...i,
    title: clip(i.title),
    location: clip(i.location),
    description: clip(i.description),
  }));
  const body = [
    `Agents noted ${total === 1 ? 'this improvement' : 'these improvements'} outside the task's scope and did not make ${total === 1 ? 'it' : 'them'}. ${nextStep}`,
    '',
    ...display.map(
      (i) =>
        `- ${asPlainText(i.title)}${i.location ? ` (${code(i.location)})` : ''}${i.description && i.description !== i.location ? ` — ${asPlainText(i.description)}` : ''} (from ${i.sourceStep})`,
    ),
    ...(omitted > 0 ? ['', `${omitted} more not shown.`] : []),
  ].join('\n');
  return {
    label: 'Out-of-scope findings — not acted on',
    status: 'info',
    statusLabel: `${total} FOUND`,
    detail: `${total} ${total === 1 ? 'improvement' : 'improvements'} noted outside the task's scope`,
    body,
    defaultOpen: false,
  };
}

/** Honor stored lists before today's built-in paths. Old pins must remain commit-capable. */
export async function gate3InsightPicksAvailable(ctx: StepContext): Promise<boolean> {
  const task = await ctx.db.query.tasks.findFirst({
    where: eq(schema.tasks.id, ctx.taskId),
    columns: { type: true, runListSnapshot: true, derivedRunPlan: true, executionPath: true },
  });
  ctx.throwIfCancelled();
  if (!task) return false;
  // Before triage the union of derived candidates is not a runnable path.
  if (task.derivedRunPlan != null && task.executionPath == null) return false;
  const pinned = pinnedTaskStepIds(task);
  // Boot checks every live workflow path. A stored list must pass the same check as a submit.
  if (pinned === null && task.type === 'workflow') return true;
  if (pinned === null && !task.type) return false;
  const ids = pinned ?? stepRegistry.listByWorkflow(task.type).map((s) => s.metadata.id);
  if (!ids.includes('08e-insights-triage')) return false;
  try {
    assertInsightTaskSteps({ ...task, runListSnapshot: ids }, ids, true);
    return true;
  } catch (error) {
    if (error instanceof InsightRunListError) return false;
    throw error;
  }
}
