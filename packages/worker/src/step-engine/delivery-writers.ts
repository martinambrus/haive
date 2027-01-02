import { INVOCATION_PURPOSE_EVENT } from '@haive/shared/constants';
import { createHash } from 'node:crypto';
import {
  invocationPurposeSchema,
  type InvocationPurpose,
  type DeliveredWriter,
} from '@haive/shared/delivered-size';
import { safeErrorDetails } from '@haive/shared/logger';
import { schema, type Database } from '@haive/database';
import type { StepContext } from './step-definition.js';

export function writingPurpose(
  writing: boolean,
  role: string,
  repair = false,
): InvocationPurpose['role'] {
  if (!writing || role === 'validator' || role === 'tester') return 'read_only';
  if (role === 'simplifier') return 'simplifier';
  if (role === 'fixup') return 'simplifier_fixup';
  return repair || role === 'fixer' ? 'repair' : 'implementation';
}

/** Before enqueue. Missing evidence is unclassified, so an unavailable observation cannot
 * turn an author into a reviewer or stop the workflow. No prompt or provider configuration. */
export async function recordInvocationPurpose(
  db: Database,
  taskId: string,
  purpose: InvocationPurpose,
  logger: Pick<StepContext['logger'], 'warn'>,
): Promise<void> {
  try {
    // Separate namespace from repair-consumption events, which use the invocation's own UUID.
    const hex = createHash('sha256')
      .update(`invocation.purpose:${purpose.invocationId}`)
      .digest('hex');
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    await db
      .insert(schema.taskEvents)
      .values({
        id,
        taskId,
        taskStepId: purpose.taskStepId,
        eventType: INVOCATION_PURPOSE_EVENT,
        payload: purpose,
      })
      .onConflictDoNothing();
  } catch (err) {
    logger.warn(safeErrorDetails(err), 'Invocation writing purpose unavailable');
  }
}

type WriterRow = {
  invocationId: string;
  taskStepId: string;
  stepId: string;
  generation: number;
  round: number;
  summaryForStepId?: string | null;
  identity: {
    served?: string | null;
    source?: string | null;
    match?: string | null;
    requested?: string | null;
    billed?: string[];
  } | null;
  purpose: unknown;
  exitCode?: number;
  supersededAt?: Date | null;
};

/** All started passes, including failed/superseded ones: their edits can survive retries. */
export function snapshotWriters(rows: WriterRow[]) {
  const writers: DeliveredWriter[] = [];
  for (const row of rows) {
    if (row.summaryForStepId) continue;
    const parsed = invocationPurposeSchema.safeParse(row.purpose);
    const known =
      parsed.success &&
      parsed.data.invocationId === row.invocationId &&
      parsed.data.taskStepId === row.taskStepId;
    if (known && ['read_only', 'base_sync_fixer'].includes(parsed.data.role)) continue;
    const purpose: Omit<InvocationPurpose, 'generation'> & { generation: number | null } = known
      ? parsed.data
      : {
          invocationId: row.invocationId,
          taskStepId: row.taskStepId,
          stepId: row.stepId,
          generation: null,
          round: row.round,
          issueId: null,
          role: 'unclassified',
          providerId: null,
          cliName: null,
        };
    writers.push({
      ...purpose,
      served: row.identity?.served ?? null,
      identitySource: row.identity?.source ?? null,
      identityMatch: row.identity?.match ?? null,
    });
  }
  const pairs = new Set(writers.map((w) => JSON.stringify([w.cliName, w.served])));
  const attribution =
    writers.length === 0 || writers.some((w) => w.role === 'unclassified')
      ? 'unclassified'
      : writers.some((w) => !w.served || !w.cliName)
        ? 'not_recorded'
        : pairs.size > 1
          ? 'mixed'
          : 'pure';
  return { writers, attribution } as const;
}
