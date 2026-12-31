import { classifyDagIssue } from '@haive/shared/step';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';

export {
  DAG_NO_CHANGE_MARKER,
  DAG_BLOCKED_BY_MARKER,
  DAG_FINAL_FAILURE_MARKER,
  DAG_DISPATCH_REFUSED_MARKER,
  issueNoChange,
  issueBlocked,
  issueFinalFailure,
  issueDispatchRefused,
  classifyDagIssue,
} from '@haive/shared/step';

export function stripDagHostMarkers(text: string): string {
  return text.replace(/DAG_HOST_[A-Z_]+/g, '[reserved host marker]');
}

export async function loadDagOutcomeCounts(db: Database, taskId: string) {
  const plan = await db.query.taskDagPlans.findFirst({
    where: eq(schema.taskDagPlans.taskId, taskId),
    columns: { id: true },
  });
  const issues = plan
    ? await db
        .select()
        .from(schema.taskDagIssues)
        .where(eq(schema.taskDagIssues.dagPlanId, plan.id))
    : [];
  const counts = {
    total: issues.length,
    split: 0,
    merged: 0,
    failed: 0,
    refused: 0,
    dispatchRefused: 0,
    blocked: 0,
    noChange: 0,
    skipped: 0,
    unconfirmed: 0,
  };
  for (const i of issues) counts[classifyDagIssue(i)]++;
  return counts;
}
