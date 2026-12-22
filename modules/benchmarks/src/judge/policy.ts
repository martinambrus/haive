import { z } from 'zod';
import { canonicalJson, sha256 } from '../pack-codec.js';
import { canonicalFamilySchema, type CanonicalFamily } from './contracts.js';

/** V1 contains verified identity strings only; taxonomy is not live admission.
 * Sources: SB-PREQ/s5c/c1/session-findings.md (S1, retained 2026-12-16) and
 * SB-PREQ/s5c/c1/work/agy-catalog-ids.txt (catalog ids, mapped by prefix).
 * Requested-only Codex ids do NOT prove serving identity: C3 must bind requested
 * to served for CLIs reporting no served model. Judge-candidate Ollama Cloud tags
 * join a later map revision at calibration; none is verified on this install.
 * Exact equality only: every new tag/snapshot requires revision and recalibration.
 * Transport/CLI names are deliberately absent. No model is selected as the judge.
 */
const models: Readonly<Record<string, CanonicalFamily>> = Object.freeze({
  'claude-opus-5-5': 'anthropic', // session S1: install-observed served id (156)
  'claude-haiku-5-5': 'anthropic', // session S1: install-observed served id (52)
  'claude-opus-5': 'anthropic', // session S1: install-observed served id (2)
  'claude-opus-4-6': 'anthropic', // session S1: install-observed served id (1)
  'qwen3.5:0.8b': 'alibaba', // session S1: install-observed local Ollama served id (8)
  'gpt-5.6-sol': 'openai', // session S1: install-observed Codex requested id (645); not served evidence
  'gpt-6-astra': 'openai', // session S1: install-observed Codex requested id (10); not served evidence
  'gpt-5.5': 'openai', // session S1: install-observed Codex requested id (1); not served evidence
  'claude-sonnet-5-5': 'anthropic', // session S1: current Anthropic model ids
  'claude-fable-5-2': 'anthropic', // session S1: current Anthropic model ids
  'gemini-4-neon-high': 'google', // agy-catalog-ids.txt:1; catalog prefix family
  'gemini-4-neon-xhigh': 'google', // agy-catalog-ids.txt:2; catalog prefix family
  'gemini-4-neon-medium': 'google', // agy-catalog-ids.txt:3; catalog prefix family
  'gemini-4-neon-low': 'google', // agy-catalog-ids.txt:4; catalog prefix family
  'gemini-4-carbon-medium': 'google', // agy-catalog-ids.txt:5; catalog prefix family
  'gemini-4-carbon-high': 'google', // agy-catalog-ids.txt:6; catalog prefix family
  'gemini-4-carbon-low': 'google', // agy-catalog-ids.txt:7; catalog prefix family
  'gemini-4-hydrogen-high': 'google', // agy-catalog-ids.txt:8; catalog prefix family
  'gemini-4-hydrogen-xhigh': 'google', // agy-catalog-ids.txt:9; catalog prefix family
  'gemini-4-hydrogen-medium': 'google', // agy-catalog-ids.txt:10; catalog prefix family
  'gemini-4-hydrogen-low': 'google', // agy-catalog-ids.txt:11; catalog prefix family
  'gemini-pro-orchestrator-neon': 'google', // agy-catalog-ids.txt:12; catalog prefix family
  'gemini-pro-orchestrator': 'google', // agy-catalog-ids.txt:13; catalog prefix family
  'gemini-pro-orchestrator-argon': 'google', // agy-catalog-ids.txt:14; catalog prefix family
  'claude-opus-5-5-low': 'anthropic', // agy-catalog-ids.txt:15; catalog prefix family
  'claude-opus-5-5-medium': 'anthropic', // agy-catalog-ids.txt:16; catalog prefix family
  'claude-opus-5-5-high': 'anthropic', // agy-catalog-ids.txt:17; catalog prefix family
  'claude-sonnet-5-5-low': 'anthropic', // agy-catalog-ids.txt:18; catalog prefix family
  'claude-sonnet-5-5-medium': 'anthropic', // agy-catalog-ids.txt:19; catalog prefix family
  'claude-sonnet-5-5-high': 'anthropic', // agy-catalog-ids.txt:20; catalog prefix family
});
export type FamilyMap = Readonly<{
  version: string;
  models: Readonly<Record<string, CanonicalFamily>>;
  sha256: string;
}>;
const version = 's5c-family-v1';
export const FAMILY_MAP: FamilyMap = Object.freeze({
  version,
  models,
  sha256: sha256(canonicalJson({ version, models })),
});
/** Data refusals are distinct from caller/programming faults. Messages remain display copy. */
export class JudgeEligibilityError extends Error {
  constructor(
    readonly code:
      | 'map_hash_invalid'
      | 'model_unknown'
      | 'mixed_models'
      | 'amp_identity'
      | 'judge_family_disallowed'
      | 'family_collision',
    message: string,
  ) {
    super(message);
    this.name = 'JudgeEligibilityError';
  }
}
export function familyOf(servedModel: string, map: FamilyMap = FAMILY_MAP): CanonicalFamily {
  if (map.sha256 !== sha256(canonicalJson({ version: map.version, models: map.models })))
    throw new JudgeEligibilityError('map_hash_invalid', 'Changed family map hash');
  if (!Object.hasOwn(map.models, servedModel))
    throw new JudgeEligibilityError('model_unknown', 'Unknown served model');
  return canonicalFamilySchema.parse(map.models[servedModel]);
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
export function familyFromEvidence(
  raw: ModelEvidence,
  map: FamilyMap = FAMILY_MAP,
): CanonicalFamily {
  const evidence = modelEvidenceSchema.parse(raw);
  const family = familyOf(evidence.servedModel, map);
  if (evidence.observedModels.some((m) => m !== evidence.servedModel))
    throw new JudgeEligibilityError('mixed_models', 'Mixed served models in transcript');
  if (evidence.cli.toLowerCase() === 'amp' && family !== 'openai')
    throw new JudgeEligibilityError('amp_identity', 'Amp requires OpenAI served identity');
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
export function assertJudgeEligible(raw: unknown, map: FamilyMap = FAMILY_MAP): CanonicalFamily {
  const input = judgeEligibilitySchema.parse(raw);
  const judge = familyFromEvidence(input.judge, map);
  if (!ALLOWED_JUDGE_FAMILIES.some((family) => family === judge))
    throw new JudgeEligibilityError('judge_family_disallowed', 'Not an allowed judge family');
  if (judge === familyFromEvidence(input.contestant, map) || judge === input.packAuthorFamily)
    throw new JudgeEligibilityError(
      'family_collision',
      'Judge family must differ from contestant and pack author',
    );
  return judge;
}
