/** Delivery event wire contract. Safe to import without the parser or Node builtins. */
import { z } from 'zod';

const oid = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const unit = z.object({
  added: z.number().nonnegative(),
  deleted: z.number().nonnegative(),
  net: z.number(),
  churn: z.number().nonnegative(),
  structuralChurn: z.number().nonnegative(),
  approximate: z.boolean(),
});
export const deliveryOutcomeSchema = z.enum([
  'committed',
  'accepted_clean_tree',
  'declined',
  'nothing_to_commit',
  'approval_required',
  'insight_continuation',
  'unknown',
  'invalidated',
]);
export type DeliveryOutcome = z.infer<typeof deliveryOutcomeSchema>;
export const deliveryMeasurementSchema = z
  .object({
    state: z.enum(['measured', 'unknown']),
    reason: z.string().optional(),
    baseCommit: oid.optional(),
    baseTree: oid.optional(),
    headTree: oid.optional(),
    diffHash: z.string().optional(),
    // Gap-only deliveries retain their manifest without publishing a numeric total.
    files: z.array(z.object({ path: z.string(), size: unit.nullable() })).optional(),
    result: z
      .object({
        version: z.number().int(),
        touched: z.array(z.string()),
        excluded: z.array(z.string()),
        files: z.array(z.object({ path: z.string(), size: unit.nullable() })),
        total: unit.extend({ nullFiles: z.number().int().nonnegative() }),
      })
      .optional(),
  })
  .refine(
    (m) => (m.state === 'unknown' ? !!m.reason : !!m.result),
    'Measurement needs result or unknown reason',
  );
export const writerRoleSchema = z.enum([
  'implementation',
  'repair',
  'simplifier',
  'simplifier_fixup',
  'dag_coder',
  'dag_coder_repair',
  'dag_merge_fixer',
  'merge_fixer',
  'base_sync_fixer',
  'read_only',
  'unclassified',
]);
export const invocationPurposeSchema = z.object({
  invocationId: z.string().min(1),
  taskStepId: z.string().min(1),
  stepId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  round: z.number().int().nonnegative(),
  issueId: z.string().nullable(),
  role: writerRoleSchema,
  providerId: z.string().nullable(),
  cliName: z.string().nullable(),
});
export type InvocationPurpose = z.infer<typeof invocationPurposeSchema>;
const writerSchema = invocationPurposeSchema.extend({
  invocationId: z.string().min(1).nullable(),
  taskStepId: z.string().min(1).nullable(),
  stepId: z.string().min(1).nullable(),
  round: z.number().int().nonnegative().nullable(),
  generation: z.number().int().nonnegative().nullable(),
  served: z.string().nullable(),
  identitySource: z.string().nullable(),
  identityMatch: z.string().nullable(),
});
export type DeliveredWriter = z.infer<typeof writerSchema>;
// Old v2 records grouped by provider without invocation ids are readable, never guessed.
const legacyWriterSchema = z.record(z.string(), z.unknown()).transform(() => ({
  invocationId: null,
  taskStepId: null,
  stepId: null,
  generation: null,
  round: null,
  issueId: null,
  role: 'unclassified' as const,
  providerId: null,
  cliName: null,
  served: null,
  identitySource: null,
  identityMatch: null,
}));
export const deliveredSizeSchema = z
  .object({
    version: z.literal(2),
    taskId: z.string().min(1),
    taskStepId: z.string().min(1),
    epoch: z.number().int().nonnegative().default(0),
    invalidatedAt: z.string().optional(),
    invalidatedEventIds: z.array(z.string().min(1)).optional(),
    generation: z.number().int().nonnegative(),
    round: z.number().int().nonnegative(),
    outcome: deliveryOutcomeSchema,
    accepted: z.boolean(),
    terminal: z.boolean(),
    acceptedAt: z.string().nullable(),
    headCommit: oid.nullable(),
    counterVersion: z.number().int().nullable(),
    runtimeVersion: z.string().nullable(),
    grammarPackageVersion: z.string().nullable(),
    measurement: deliveryMeasurementSchema,
    partial: z.boolean(),
    approximate: z.boolean(),
    unknownReason: z.string().nullable(),
    writers: z.array(z.union([writerSchema, legacyWriterSchema])).nullable(),
    attribution: z.enum(['pure', 'mixed', 'not_recorded', 'unclassified']).default('unclassified'),
    outerFixRounds: z.number().int().nonnegative().nullable().default(null),
  })
  .refine(
    (value) =>
      !value.accepted ||
      (value.terminal &&
        !!value.acceptedAt &&
        !!value.headCommit &&
        (value.outcome === 'committed' || value.outcome === 'accepted_clean_tree')),
    'Acceptance requires a terminal delivery identity and timestamp',
  );
export type DeliveredSize = z.infer<typeof deliveredSizeSchema>;
export type DeliveryAttempt = { epoch?: number } & Pick<
  DeliveredSize,
  'taskId' | 'taskStepId' | 'generation' | 'round'
>;

/** Delivery replay identity excludes time; tombstones additionally name the reset instant. */
export async function deliveryEventId(
  value: DeliveryAttempt & {
    outcome: DeliveryOutcome;
    headCommit: string | null;
    invalidatedAt?: string;
  },
) {
  const data = JSON.stringify([
    'change_size.delivered',
    2,
    value.taskId,
    value.taskStepId,
    value.generation,
    value.round,
    value.epoch ?? 0,
    value.outcome,
    value.headCommit,
    value.invalidatedAt ?? null,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function unknownDelivery(
  attempt: DeliveryAttempt,
  outcome: DeliveryOutcome = 'unknown',
  headCommit: string | null = null,
): DeliveredSize {
  return {
    version: 2,
    epoch: attempt.epoch ?? 0,
    ...attempt,
    outcome,
    headCommit,
    terminal: false,
    accepted: false,
    acceptedAt: null,
    counterVersion: null,
    runtimeVersion: null,
    grammarPackageVersion: null,
    measurement: { state: 'unknown', reason: 'Delivery measurement unavailable.' },
    partial: true,
    approximate: false,
    unknownReason: 'Delivery measurement unavailable.',
    writers: null,
    attribution: 'unclassified',
    outerFixRounds: null,
  };
}
