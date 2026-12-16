import { z } from 'zod';
import { canonicalJson, sha256 } from '../pack-codec.js';
import { canonicalFamilySchema, type CanonicalFamily } from './contracts.js';

/** Reviewed taxonomy bindings, NOT calibration or requested-to-served alias approval.
 * Exact equality only: a new tag/snapshot requires a map revision and recalibration.
 * Transport/CLI names are deliberately absent. No model is selected as the judge.
 */
const models: Readonly<Record<string, CanonicalFamily>> = Object.freeze({
  'gpt-5.6-sol': 'openai',
  'gpt-oss:120b-cloud': 'openai',
  'claude-opus-4-6': 'anthropic',
  'gemini-2.5-pro': 'google',
  'gemma3:27b': 'google',
  'glm-4.6': 'zai',
  'glm-4.6:cloud': 'zai',
  'kimi-k2:1t-cloud': 'moonshot',
  'qwen3-coder:480b-cloud': 'alibaba',
  'deepseek-v3.1:671b-cloud': 'deepseek',
});
const version = 's5c-family-v1';
export const FAMILY_MAP = Object.freeze({
  version,
  models,
  sha256: sha256(canonicalJson({ version, models })),
});
export function familyOf(servedModel: string): CanonicalFamily {
  if (!Object.hasOwn(models, servedModel)) throw new Error('Unknown served model');
  return models[servedModel]!;
}
const modelEvidenceSchema = z.strictObject({
  servedModel: z.string().min(1).max(256),
  cli: z.string().min(1).max(256),
  observedModels: z.array(z.string().min(1).max(256)).min(1),
});
export type ModelEvidence = z.infer<typeof modelEvidenceSchema>;
export const judgeEligibilitySchema = z.strictObject({
  judge: modelEvidenceSchema,
  contestant: modelEvidenceSchema,
  packAuthorFamily: canonicalFamilySchema,
});
export type JudgeEligibility = z.infer<typeof judgeEligibilitySchema>;
/** Transcript evidence must list EVERY observed model, not just the final event.
 * The pure policy cannot attest whether a caller omitted execution evidence.
 */
export function familyFromEvidence(raw: ModelEvidence): CanonicalFamily {
  const evidence = modelEvidenceSchema.parse(raw);
  const family = familyOf(evidence.servedModel);
  if (evidence.observedModels.some((m) => m !== evidence.servedModel))
    throw new Error('Mixed served models in transcript');
  if (evidence.cli.toLowerCase() === 'amp' && family !== 'openai')
    throw new Error('Amp requires OpenAI served identity');
  return family;
}
export const ALLOWED_JUDGE_FAMILIES = Object.freeze([
  'zai',
  'moonshot',
  'alibaba',
  'deepseek',
] as const satisfies readonly CanonicalFamily[]);
/** Allowed fourth-family judges and family separation only. C3/C4 must additionally enforce funded transport,
 * requested/served binding, tools-off, isolation, calibration and authorization.
 */
export function assertJudgeEligible(raw: unknown): CanonicalFamily {
  const input = judgeEligibilitySchema.parse(raw);
  const judge = familyFromEvidence(input.judge);
  if (!ALLOWED_JUDGE_FAMILIES.some((family) => family === judge))
    throw new Error('Not an allowed judge family');
  if (judge === familyFromEvidence(input.contestant) || judge === input.packAuthorFamily)
    throw new Error('Judge family must differ from contestant and pack author');
  return judge;
}
