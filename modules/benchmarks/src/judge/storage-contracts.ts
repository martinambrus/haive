import { z } from 'zod';
import {
  admissionUsageSchema,
  artifactRefSchema,
  effortDecisionSchema,
  effortSchema,
  hashSchema,
  idSchema,
  secretRefusalSchema,
} from '../contracts.js';
import { JUDGE_LIMITS, factVerdictSchema, observationIdentitySchema } from './contracts.js';

const text = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim().length > 0);
const byte = z.number().int().nonnegative().safe();
const mapping = z.strictObject({ criterionId: idSchema, requestId: z.string().regex(/^q\d{4}$/) });
const span = z
  .strictObject({
    field: z.string().min(1).max(4096),
    sourceSha256: hashSchema,
    originalChars: byte,
    originalBytes: byte,
    sourceStartByte: byte,
    sourceEndByte: byte,
    excerptStartByte: byte,
    excerptEndByte: byte,
  })
  .refine(
    (s) =>
      s.sourceEndByte >= s.sourceStartByte &&
      s.sourceEndByte <= s.originalBytes &&
      s.excerptEndByte >= s.excerptStartByte &&
      s.sourceEndByte - s.sourceStartByte === s.excerptEndByte - s.excerptStartByte,
    'Invalid excerpt span',
  );
export const JUDGE_STORAGE_LIMITS = Object.freeze({
  maxItems: JUDGE_LIMITS.maxItems,
  maxSpans: 128,
});
export type JudgeStorageOptions = { maxItems?: number; maxSpans?: number };
export function makeJudgeRequestManifestSchema(options: JudgeStorageOptions = {}) {
  const { maxItems, maxSpans } = { ...JUDGE_STORAGE_LIMITS, ...options };
  if (
    !Number.isSafeInteger(maxItems) ||
    maxItems < 1 ||
    maxItems > JUDGE_STORAGE_LIMITS.maxItems ||
    !Number.isSafeInteger(maxSpans) ||
    maxSpans < 1 ||
    maxSpans > JUDGE_STORAGE_LIMITS.maxSpans
  )
    throw new Error('Invalid judge storage limits');
  return z
    .strictObject({
      schemaVersion: z.literal(1),
      protocolVersion: idSchema,
      rubricVersion: idSchema,
      excerptVersion: idSchema,
      sourcePromptSha256: hashSchema,
      finalPromptSha256: hashSchema,
      factsSha256: hashSchema,
      groundingSha256: hashSchema,
      mappingSha256: hashSchema,
      seed: text,
      permutation: z.array(mapping).min(1).max(maxItems),
      excerpts: z
        .array(
          z.strictObject({
            criterionId: idSchema,
            sourceSha256: hashSchema,
            excerptSha256: hashSchema,
            spans: z.array(span).min(1).max(maxSpans),
          }),
        )
        .min(1)
        .max(maxItems),
      artifactRef: artifactRefSchema,
      dispatch: z.strictObject({
        requestedModel: text,
        cli: text,
        adapter: text,
        cliVersion: text,
        imageIdentity: text,
        build: text,
        effort: effortSchema,
        effortSource: z.enum(['step', 'provider', 'scale_max', 'none']),
        configSha256: hashSchema,
        toolsPolicySha256: hashSchema,
        familyMapVersion: text,
        familyMapSha256: hashSchema,
        egressHash: hashSchema.optional(),
      }),
    })
    .refine((r) => {
      const ids = new Set(r.permutation.map((p) => p.criterionId));
      return (
        ids.size === r.permutation.length &&
        new Set(r.permutation.map((p) => p.requestId)).size === ids.size &&
        r.excerpts.length === ids.size &&
        new Set(r.excerpts.map((e) => e.criterionId)).size === ids.size &&
        r.excerpts.every((e) => ids.has(e.criterionId))
      );
    }, 'Judge mapping/excerpt identities differ');
}
/** Controller evidence, not the blind judge request. Artifact bytes must be published first. */
export const judgeRequestManifestSchema = makeJudgeRequestManifestSchema();
export type JudgeRequestManifest = z.infer<typeof judgeRequestManifestSchema>;
const data = z.record(z.string().max(128), z.json()).nullable();
export const judgeResultSchema = z
  .strictObject({
    outcome: z.enum(['completed', 'failed', 'timed_out', 'cancelled', 'unknown']),
    startedAt: z.iso.datetime().nullable(),
    endedAt: z.iso.datetime(),
    durationMs: z.number().finite().nonnegative().nullable(),
    rawResponse: z.strictObject({ artifactRef: artifactRefSchema, sha256: hashSchema }).nullable(),
    replyFenced: z.boolean().optional(),
    votes: z
      .array(
        z.strictObject({ criterionId: z.string().regex(/^q\d{4}$/), verdict: factVerdictSchema }),
      )
      .min(1)
      .max(JUDGE_LIMITS.maxItems)
      .nullable(),
    exclusions: z.array(idSchema).max(256),
    identity: observationIdentitySchema.nullable(),
    billedModel: text.nullable(),
    observedModels: z.array(text).max(256).nullable(),
    effortDecision: effortDecisionSchema.nullable(),
    tools: data,
    usage: data,
    cost: data,
    admissionUsage: admissionUsageSchema,
    secretRefusal: secretRefusalSchema.optional(),
  })
  .refine(
    (r) => r.startedAt === null || Date.parse(r.startedAt) <= Date.parse(r.endedAt),
    'End precedes start',
  )
  .refine(
    (r) =>
      r.outcome !== 'completed' ||
      (r.rawResponse !== null && r.votes !== null && r.identity !== null),
    'Completed judge call requires response, votes and identity',
  );
export type JudgeResult = z.infer<typeof judgeResultSchema>;
export const reserveJudgeObservationSchema = z.strictObject({
  experimentId: z.uuid(),
  slotId: idSchema,
  targetRunId: z.uuid().nullable(),
  request: judgeRequestManifestSchema,
});
