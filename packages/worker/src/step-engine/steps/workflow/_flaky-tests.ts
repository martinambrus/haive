import { schema } from '@haive/database';
import { safeErrorDetails } from '@haive/shared/logger';
import { and, desc, eq, gte, inArray, lt, ne } from 'drizzle-orm';
import type { StepContext } from '../../step-definition.js';
import { collapseToLine, fenceSafe, fencedAgentBlock } from '../_untrusted-repo.js';
import type { TestRerun } from './_test-rerun.js';

export const FLAKY_HISTORY_LIMITS = { days: 30, tasks: 25, steps: 50, names: 5, chars: 80 };

// Runner IDs start with the path and end with the case title.
function shortName(name: string, chars: number): string {
  if (name.length <= chars) return name;
  if (chars <= 1) return '…'.slice(0, chars);
  const head = Math.floor(chars / 2);
  return (
    name.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') +
    '…' +
    name.slice(name.length - (chars - head - 1)).replace(/^[\uDC00-\uDFFF]/, '')
  );
}

/** Read only finished checks of earlier tasks. A reset clears the output and
 * therefore also removes the observation from future prompts. */
export async function recentFlakyTests(
  ctx: StepContext,
  iteration: number | undefined,
  limits = FLAKY_HISTORY_LIMITS,
): Promise<string[]> {
  const { tasks, taskSteps: step } = schema;
  try {
    // The runner can omit the iteration during preparation. Its persisted
    // counter tells us whether this prompt will actually use the history.
    const pass =
      iteration ??
      (
        await ctx.db.query.taskSteps.findFirst({
          where: eq(step.id, ctx.taskStepId),
          columns: { iterationCount: true },
        })
      )?.iterationCount;
    if (!pass) return [];
    const current = await ctx.db.query.tasks.findFirst({
      where: eq(tasks.id, ctx.taskId),
      columns: { repositoryId: true, createdAt: true },
    });
    if (!current?.repositoryId) return [];
    const earlier = await ctx.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.repositoryId, current.repositoryId),
          ne(tasks.id, ctx.taskId),
          lt(tasks.createdAt, current.createdAt),
        ),
      )
      .orderBy(desc(tasks.createdAt), desc(tasks.id))
      .limit(limits.tasks);
    if (!earlier.length) return [];
    const cutoff = new Date(Date.now() - limits.days * 86_400_000);
    const rows = await ctx.db
      .select({ output: step.output })
      .from(step)
      .where(
        and(
          inArray(
            step.taskId,
            earlier.map((t) => t.id),
          ),
          inArray(step.stepId, ['08-phase-5-verify', '08b-test-management']),
          eq(step.status, 'done'),
          gte(step.endedAt, cutoff),
        ),
      )
      .orderBy(desc(step.endedAt), desc(step.id))
      .limit(limits.steps);
    const names = new Set<string>();
    for (const { output } of rows) {
      const reruns = (output as { testReruns?: TestRerun[] } | null)?.testReruns;
      for (const result of reruns ?? []) {
        if (result.classification !== 'flaky') continue;
        for (const id of result.ids) {
          const name = shortName(collapseToLine(id), limits.chars);
          if (name) names.add(name);
          if (names.size === limits.names) return [...names];
        }
      }
    }
    return [...names];
  } catch (err) {
    ctx.logger.warn(
      { taskId: ctx.taskId, ...safeErrorDetails(err) },
      'Recent flaky tests unavailable',
    );
    return [];
  }
}

/** Detection is persisted. Reapply the display bounds and fence on every dispatch. */
export function flakyTestsContext(
  names: string[] | undefined,
  limits = FLAKY_HISTORY_LIMITS,
): string {
  if (!Array.isArray(names) || !names.length) return '';
  const line = names
    .slice(0, limits.names)
    .map((name) => shortName(fenceSafe(collapseToLine(name)), limits.chars))
    .join(' | ');
  return [
    'Recently flaky tests in this repository (background only, never grounds to dismiss a failure)',
    fencedAgentBlock(line),
  ].join('\n');
}
