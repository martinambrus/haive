import { z } from 'zod';
import { decodeUtf8Strict } from '@haive/shared/fs-safe';
import { fenceOpener, scanFences } from '@haive/shared/markdown-fences';
import { hashSchema } from '../contracts.js';
import { criterionSchema, MAX_JUDGE_EXCERPT_CHARS } from '../graders/common.js';
import { canonicalJson, JsonLimitError, parseStrictJson } from '../pack-codec.js';

export const JUDGE_PROTOCOL_VERSION = 's5c-protocol-v4';
export const JUDGE_LIMITS = Object.freeze({
  maxItems: 128,
  maxContextChars: 4096,
  maxFactChars: 4096,
  maxExcerptChars: MAX_JUDGE_EXCERPT_CHARS,
  maxGroundingBytes: 32768,
  maxRequestBytes: 512 * 1024,
  maxPromptBytes: 768 * 1024,
  maxResponseBytes: 128 * 1024,
});
export type JudgeLimits = { [K in keyof typeof JUDGE_LIMITS]: number };
export type JudgeOptions = Partial<JudgeLimits>;
export function judgeLimits(options: JudgeOptions = {}): JudgeLimits {
  const limits = { ...JUDGE_LIMITS, ...options };
  if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid judge limits');
  if (limits.maxItems > JUDGE_LIMITS.maxItems) throw new Error('Judge item limit exceeds S5a');
  return limits;
}
const text = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim().length > 0);
export const canonicalFamilySchema = z.enum([
  'openai',
  'anthropic',
  'google',
  'zai',
  'moonshot',
  'alibaba',
  'deepseek',
]);
export type CanonicalFamily = z.infer<typeof canonicalFamilySchema>;
const requestIdSchema = z.string().regex(/^q\d{4}$/);
const groundingSchema = criterionSchema.shape.judged.unwrap().shape.grounding.unwrap();
const chars = (max: number, nonempty = false) =>
  z.string().superRefine((s, ctx) => {
    const invalid = !s.isWellFormed() || (nonempty && !s.trim().length);
    if (invalid || [...s].length > max)
      ctx.addIssue({
        code: 'custom',
        message: 'Judge text limit or invalid/empty text',
        params: { reason: invalid ? 'invalid' : 'size' },
      });
  });
export function makeJudgeRequestSchema(options: JudgeOptions = {}) {
  const limits = judgeLimits(options);
  return z
    .strictObject({
      context: chars(limits.maxContextChars),
      items: z
        .array(
          z.strictObject({
            criterionId: requestIdSchema,
            fact: chars(limits.maxFactChars, true),
            grounding: groundingSchema.nullable().refine(
              (g) => {
                try {
                  canonicalJson(g, { jsonBytes: limits.maxGroundingBytes });
                  return true;
                } catch {
                  return false;
                }
              },
              { message: 'Judge grounding byte limit', params: { reason: 'size' } },
            ),
            excerpt: chars(limits.maxExcerptChars, true),
          }),
        )
        .min(1)
        .max(limits.maxItems),
    })
    .refine(
      (r) => new Set(r.items.map((i) => i.criterionId)).size === r.items.length,
      'Duplicate request ID',
    );
}
export const judgeRequestSchema = makeJudgeRequestSchema();
export type JudgeRequest = z.infer<typeof judgeRequestSchema>;
export const factVerdictSchema = z.enum(['established', 'not_established', 'unclear']);
export function makeJudgeReplySchema(expectedIds: readonly string[], options: JudgeOptions = {}) {
  const limits = judgeLimits(options);
  if (
    !expectedIds.length ||
    expectedIds.length > limits.maxItems ||
    new Set(expectedIds).size !== expectedIds.length
  )
    throw new Error('Invalid expected judge ID set');
  expectedIds.forEach((id) => requestIdSchema.parse(id));
  return z
    .strictObject({
      verdicts: z
        .array(
          z.strictObject({
            criterionId: requestIdSchema,
            verdict: factVerdictSchema,
          }),
        )
        .max(limits.maxItems),
    })
    .refine((r) => {
      const ids = new Set(r.verdicts.map((v) => v.criterionId));
      return (
        r.verdicts.length === expectedIds.length &&
        ids.size === expectedIds.length &&
        expectedIds.every((id) => ids.has(id))
      );
    }, 'Judge reply ID set differs');
}
export type JudgeReply = z.infer<ReturnType<typeof makeJudgeReplySchema>>;
/** Strict codec refuses duplicate (including escaped) keys, invalid UTF-8 and trailing bytes. */
export function parseJudgeReply(
  raw: string | Buffer,
  expectedIds: readonly string[],
  options: JudgeOptions = {},
): JudgeReply {
  const limits = judgeLimits(options);
  if (typeof raw === 'string' && !raw.isWellFormed()) throw new Error('Invalid response Unicode');
  const bytes = typeof raw === 'string' ? Buffer.from(raw) : raw;
  return makeJudgeReplySchema(expectedIds, limits).parse(
    parseStrictJson(bytes, { jsonBytes: limits.maxResponseBytes }),
  );
}
/** One whole-reply fence is transport metadata; its body still uses the strict codec/schema. */
export function parseJudgeReplyWithMetadata(
  raw: string | Buffer,
  expectedIds: readonly string[],
  options: JudgeOptions = {},
): { reply: JudgeReply; replyFenced: boolean } {
  const limits = judgeLimits(options);
  if (typeof raw === 'string' && !raw.isWellFormed()) throw new Error('Invalid response Unicode');
  const bytes = typeof raw === 'string' ? Buffer.from(raw) : raw;
  // Bound and decode the whole raw reply before examining or removing any wrapper.
  if (bytes.length > limits.maxResponseBytes) throw new JsonLimitError('JSON byte limit');
  const text = decodeUtf8Strict(bytes);
  if (text === null || text.charCodeAt(0) === 0xfeff) throw new Error('Invalid UTF-8/BOM');
  const lines = text.split('\n');
  const fences = scanFences(lines);
  const fence = fences[0];
  let body = bytes;
  if (fence) {
    const nonblank = (line: string) => !/^[ \t\r]*$/.test(line);
    const info = fenceOpener(lines[fence.open]!)!.info.toLowerCase();
    if (
      fences.length !== 1 ||
      fence.close === null ||
      fence.open !== lines.findIndex(nonblank) ||
      fence.close !== lines.findLastIndex(nonblank) ||
      (info !== '' && info !== 'json')
    )
      throw new Error('Invalid judge reply fence');
    body = Buffer.from(fence.content.join('\n'));
  }
  return {
    reply: parseJudgeReply(body, expectedIds, limits),
    replyFenced: fence !== undefined,
  };
}
/** Verified by the controller from execution evidence, never accepted from the judge reply. */
export const observationIdentitySchema = z.strictObject({
  servedModel: text,
  family: canonicalFamilySchema,
  familyMapVersion: text,
  familyMapSha256: hashSchema,
  cli: text,
  adapter: text,
  promptSha256: hashSchema,
  rubricVersion: text,
  repeatIndex: z.union([z.literal(0), z.literal(1)]),
});
export type ObservationIdentity = z.infer<typeof observationIdentitySchema>;
