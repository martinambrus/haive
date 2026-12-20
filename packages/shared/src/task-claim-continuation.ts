import { z } from 'zod';
import { boundClaimPaths, normalizeClaimPaths, MAX_TASK_CLAIM_FILES } from './task-claim-paths.js';
import { fencedAgentBlock } from './utils/fenced-agent-text.js';

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const paths = z.array(z.string()).transform((files) => boundClaimPaths(files).files);
export const claimDeferredUnitSchema = z
  .object({
    kind: z.enum(['dag_issue', 'single']),
    key: z.string().min(1),
    description: z.string(),
    estimatedFiles: paths,
  })
  .strict();
export type ClaimDeferredUnit = z.infer<typeof claimDeferredUnitSchema>;

export const replannerRevisitOutputSchema = z
  .object({
    reasoning: z.string().default(''),
    decisions: z.array(
      z.discriminatedUnion('action', [
        z.object({ unitKey: z.string().min(1), action: z.literal('keep') }).strict(),
        z
          .object({
            unitKey: z.string().min(1),
            action: z.literal('adjust'),
            description: z.string().trim().min(1),
            estimatedFiles: paths,
          })
          .strict(),
        z
          .object({
            unitKey: z.string().min(1),
            action: z.literal('drop'),
            reason: z.string().trim().min(1),
            disposition: z.enum(['supplied_by_holder', 'undelivered']),
          })
          .strict(),
      ]),
    ),
  })
  .strict();
export type ClaimRevisitDecision = z.infer<typeof replannerRevisitOutputSchema>;

export function validateRevisitDecision(
  value: unknown,
  units: readonly ClaimDeferredUnit[],
): ClaimRevisitDecision {
  const parsed = replannerRevisitOutputSchema.parse(value);
  const keys = new Set(units.map((unit) => unit.key));
  const got = parsed.decisions.map((decision) => decision.unitKey);
  if (
    keys.size !== units.length ||
    got.length !== keys.size ||
    new Set(got).size !== got.length ||
    got.some((key) => !keys.has(key))
  )
    throw new Error('Revisit requires exactly one decision per deferred unit');
  return parsed;
}

export const claimReleaseEvidenceSchema = z
  .object({
    repositoryId: z.string().uuid(),
    holderTaskId: z.string().uuid(),
    // Keep the database's microseconds; never round holder tenures through Date.
    claimedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/),
    outcome: z.enum(['landed', 'ended_without_landing']),
    landedCommit: sha.nullable(),
    landedBase: z.string().nullable(),
  })
  .strict();
export type ClaimReleaseEvidence = z.infer<typeof claimReleaseEvidenceSchema>;
export function releaseSetIdentity(releases: readonly ClaimReleaseEvidence[]): string {
  return JSON.stringify(
    releases
      .map((release) => ({
        repositoryId: release.repositoryId.toLowerCase(),
        holderTaskId: release.holderTaskId.toLowerCase(),
        claimedAt: release.claimedAt
          .replace('T', ' ')
          .replace(/(?:\.(\d+))?$/, (_, f: string | undefined) => `.${(f ?? '').padEnd(6, '0')}`),
        outcome: release.outcome,
        landedCommit: release.landedCommit,
        landedBase: release.landedBase,
      }))
      .sort((a, b) => {
        const left = JSON.stringify(a),
          right = JSON.stringify(b);
        return left < right ? -1 : left > right ? 1 : 0;
      }),
  );
}

export const claimResumeSchema = z
  .object({
    version: z.literal(1),
    source: z
      .object({
        plannerStepId: z.string().uuid(),
        plannerGeneration: z.number().int().nonnegative(),
        stepGeneration: z.number().int().nonnegative(),
      })
      .strict(),
    releaseSet: z.array(claimReleaseEvidenceSchema).min(1),
    releaseSetId: z.string(),
    units: z.array(claimDeferredUnitSchema).min(1),
    baseBranch: z.string().nullable(),
    baseCommit: sha.nullable(),
    merge: z
      .object({
        status: z.enum(['intent', 'merged', 'conflicted', 'refused', 'skipped']),
        detail: z.string().optional(),
      })
      .strict(),
    revisit: z
      .object({
        invocationId: z.string().uuid().nullable(),
        // Only the envelope is durable. Rebuild the CLI spec (including provider env)
        // in memory and require the effective prompt to match before enqueueing.
        payload: z
          .object({
            invocationId: z.string().uuid(),
            taskId: z.string().uuid(),
            taskStepId: z.string().uuid(),
            userId: z.string().uuid(),
            cliProviderId: z.string().uuid(),
            kind: z.literal('cli'),
            promptHash: z.string().regex(/^[a-f0-9]{64}$/),
            timeoutMs: z.number().int().positive(),
          })
          .strict()
          .nullable(),
        retries: z.number().int().nonnegative().optional(),
        enqueued: z.boolean(),
        decision: replannerRevisitOutputSchema.nullable(),
        failure: z.string().nullable(),
        holdReason: z.string().optional(),
      })
      .strict(),
    applied: z.boolean(),
  })
  .strict()
  .superRefine((journal, context) => {
    const invalid = (message: string) => context.addIssue({ code: 'custom', message });
    if (releaseSetIdentity(journal.releaseSet) !== journal.releaseSetId)
      invalid('Release set identity mismatch');
    if (journal.merge.status !== 'skipped' && (!journal.baseCommit || !journal.baseBranch))
      invalid('Sync requires a pinned base');
    if (
      journal.merge.status === 'skipped' &&
      journal.releaseSet.some((r) => r.outcome === 'landed')
    )
      invalid('Landed releases cannot skip sync');
    if (
      journal.revisit.invocationId === null &&
      (journal.revisit.payload !== null ||
        journal.revisit.decision !== null ||
        journal.revisit.enqueued)
    )
      invalid('Revisit has no invocation');
    if (journal.revisit.decision) {
      try {
        validateRevisitDecision(journal.revisit.decision, journal.units);
      } catch {
        invalid('Invalid persisted revisit decision');
      }
      if (!['merged', 'skipped'].includes(journal.merge.status))
        invalid('Revisit precedes sync settlement');
      if (
        journal.merge.status !== 'merged' &&
        journal.revisit.decision.decisions.some(
          (d) => d.action === 'drop' && d.disposition === 'supplied_by_holder',
        )
      )
        invalid('Supplied work requires incorporated landing evidence');
    }
    if (journal.applied && !journal.revisit.decision)
      invalid('Applied continuation has no decision');
  });
export type ClaimResume = z.infer<typeof claimResumeSchema>;

export interface ClaimRevisitHolder {
  userId?: string;
  changedPaths: string[];
  components: string[];
  summary?: string | null;
  commitMessage?: string | null;
}
/** Project BEFORE serialising. Extra fields on a task row cannot cross this boundary. */
export function buildClaimRevisitPrompt(
  units: readonly ClaimDeferredUnit[],
  holders: readonly ClaimRevisitHolder[],
  viewerUserId: string,
  holderWorkMerged: boolean,
): string {
  const projected = holders.map((holder) => ({
    changedPaths: normalizeClaimPaths(holder.changedPaths).slice(0, MAX_TASK_CLAIM_FILES),
    components: holder.components
      .filter((name) => typeof name === 'string')
      .slice(0, MAX_TASK_CLAIM_FILES),
    ...(holder.userId === viewerUserId
      ? {
          summary: holder.summary?.slice(0, 8000),
          commitMessage: holder.commitMessage?.slice(0, 4000),
        }
      : {}),
  }));
  return [
    'You are the replanner revisiting deferred work after external claim holders released.',
    'The following data describes the deferred units and released work.',
    fencedAgentBlock(JSON.stringify({ units, holders: projected })),
    'Return exactly one decision for every deferred unit key, with no duplicate or unknown key.',
    'Keep existing scope, adjust its description and estimatedFiles, or drop it with a nonempty reason.',
    "Use supplied_by_holder only when the holder's work was merged and supplies that unit; otherwise use undelivered.",
    holderWorkMerged
      ? 'Holder work was merged into this task.'
      : 'No holder work was merged; use undelivered for any drop.',
    'Do not edit files. Return one JSON object, optionally inside one json code fence:',
    '{"decisions":[{"unitKey":"<key>","action":"keep"}]}',
    'adjust: {"unitKey":"<key>","action":"adjust","description":"...","estimatedFiles":["path"]}',
    'drop: {"unitKey":"<key>","action":"drop","reason":"...","disposition":"supplied_by_holder|undelivered"}',
  ].join('\n');
}
