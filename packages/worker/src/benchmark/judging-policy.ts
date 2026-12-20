import { z } from 'zod';
import { limits as graderLimits } from '@haive/module-benchmarks/graders';
import { hashSchema, idSchema } from '@haive/module-benchmarks/contracts';
import {
  CORPUS_LIMITS,
  JUDGE_LIMITS,
  canonicalFamilySchema,
  judgeLimits,
} from '@haive/module-benchmarks/judge';
import {
  canonicalJson,
  JsonLimitError,
  parseStrictJson,
  sha256,
} from '@haive/module-benchmarks/pack-codec';
import { artifactRef, ArtifactRefusal, type ArtifactStore } from './artifacts.js';

export const CANDIDATE_SEED_RECIPE = 'contestant-slot-v1';

const bound = z.number().int().nonnegative().safe();
const judgeOptionsSchema = z
  .strictObject({
    maxItems: bound.max(JUDGE_LIMITS.maxItems).optional(),
    maxContextChars: bound.optional(),
    maxFactChars: bound.optional(),
    maxExcerptChars: bound.optional(),
    maxGroundingBytes: bound.optional(),
    maxRequestBytes: bound.optional(),
    maxPromptBytes: bound.optional(),
    maxResponseBytes: bound.optional(),
  })
  .transform((options) => judgeLimits(options));

const graderOptionsSchema = z
  .strictObject(
    Object.fromEntries(Object.keys(graderLimits()).map((name) => [name, bound.optional()])),
  )
  .prefault({})
  .superRefine((options, ctx) => {
    try {
      graderLimits(options);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Grader options refused' });
    }
  })
  .transform((options) => graderLimits(options));

export const judgingPolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  familyMap: z
    .strictObject({
      version: idSchema,
      models: z.record(z.string().min(1).max(256), canonicalFamilySchema),
      sha256: hashSchema,
    })
    .refine((map) => {
      try {
        return map.sha256 === sha256(canonicalJson({ version: map.version, models: map.models }));
      } catch {
        return false;
      }
    }, 'Family map identity differs'),
  judgeOptions: judgeOptionsSchema,
  graderOptions: graderOptionsSchema,
  labels: z
    .strictObject({
      calibration: z.tuple([]).default([]),
      additional: z.tuple([]).default([]),
      candidateRecipe: z.literal('target-run-and-slot-v1').default('target-run-and-slot-v1'),
    })
    .prefault({}),
  corpus: z.strictObject({
    maxUnits: z.number().int().positive().safe().default(CORPUS_LIMITS.maxUnits),
    maxAnswerBytes: z.number().int().positive().safe().default(CORPUS_LIMITS.maxAnswerBytes),
  }),
  context: z.strictObject({ recipe: z.literal('calibration-neutral-v1') }),
});
export type JudgingPolicy = z.infer<typeof judgingPolicySchema>;

export const judgingPolicyHash = (policy: JudgingPolicy): string =>
  sha256(canonicalJson(judgingPolicySchema.parse(policy)));

export class JudgingPolicyRefusal extends Error {
  constructor(readonly code: 'judging_policy_missing' | 'judging_policy_invalid') {
    super(code);
    this.name = 'JudgingPolicyRefusal';
  }
}

export async function publishJudgingPolicy(
  artifacts: Pick<ArtifactStore, 'putBlob'>,
  policy: JudgingPolicy,
): Promise<string> {
  const normalized = judgingPolicySchema.parse(policy);
  await artifacts.putBlob(Buffer.from(canonicalJson(normalized)));
  return judgingPolicyHash(normalized);
}

export async function loadJudgingPolicy(
  artifacts: Pick<ArtifactStore, 'getBlob'>,
  hash: string,
): Promise<JudgingPolicy> {
  let bytes: Buffer;
  try {
    bytes = await artifacts.getBlob(artifactRef('blob', hash));
  } catch (error) {
    if (error instanceof ArtifactRefusal)
      throw new JudgingPolicyRefusal(
        error.code === 'missing' ? 'judging_policy_missing' : 'judging_policy_invalid',
      );
    throw error;
  }
  let value: unknown;
  try {
    value = parseStrictJson(bytes);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.constructor === Error ||
        error instanceof SyntaxError ||
        error instanceof JsonLimitError)
    )
      throw new JudgingPolicyRefusal('judging_policy_invalid');
    throw error;
  }
  let policy: JudgingPolicy;
  try {
    policy = judgingPolicySchema.parse(value);
  } catch (error) {
    if (error instanceof z.ZodError) throw new JudgingPolicyRefusal('judging_policy_invalid');
    throw error;
  }
  if (judgingPolicyHash(policy) !== hash || sha256(bytes) !== hash)
    throw new JudgingPolicyRefusal('judging_policy_invalid');
  return policy;
}
