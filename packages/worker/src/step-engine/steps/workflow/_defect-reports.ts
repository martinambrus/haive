import { and, desc, eq, ilike } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepContext } from '../../step-definition.js';
import { parsePromptDefects, type GuidanceTaskPin, type PromptDefect } from './_prompt-defect.js';

export interface ReportRef {
  defect: Pick<PromptDefect, 'cause' | 'guidance'>;
  invocationId: string;
  stepId: string;
  createdAt: Date;
}

/** The NEWEST invocation of this task whose output reports each fingerprint. Reads marker-bearing
 *  invocations, superseded ones included, exactly as `collectDefects` does. */
export async function collectReports(
  ctx: StepContext,
  task: GuidanceTaskPin,
): Promise<Map<string, ReportRef>> {
  const rows = await ctx.db
    .select({
      id: schema.cliInvocations.id,
      createdAt: schema.cliInvocations.createdAt,
      stepId: schema.taskSteps.stepId,
      raw: schema.cliInvocations.rawOutput,
    })
    .from(schema.cliInvocations)
    .innerJoin(schema.taskSteps, eq(schema.cliInvocations.taskStepId, schema.taskSteps.id))
    .where(
      and(
        eq(schema.cliInvocations.taskId, ctx.taskId),
        eq(schema.taskSteps.taskId, ctx.taskId),
        // Only a coarse marker filter: the case-insensitive parser still owns validity.
        ilike(schema.cliInvocations.rawOutput, '%PROMPT-DEFECT%'),
      ),
    )
    // Order in SQL: JS Dates truncate microseconds and can choose an older report.
    .orderBy(desc(schema.cliInvocations.createdAt), desc(schema.cliInvocations.id));
  const newest = new Map<string, ReportRef>();
  for (const r of rows) {
    for (const d of parsePromptDefects([{ stepId: r.stepId, raw: r.raw ?? '' }], task)) {
      if (!newest.has(d.fingerprint))
        newest.set(d.fingerprint, {
          defect: { cause: d.cause, guidance: d.guidance },
          invocationId: r.id,
          stepId: r.stepId,
          createdAt: r.createdAt,
        });
    }
  }
  return newest;
}
