import { z } from 'zod';
import { idSchema } from '../contracts.js';
import { GRADER_VERSION, type JudgeVerdict } from '../graders/common.js';
import { canonicalJson, sha256 } from '../pack-codec.js';
import {
  JUDGE_PROTOCOL_VERSION,
  judgeLimits,
  makeJudgeReplySchema,
  makeJudgeRequestSchema,
  observationIdentitySchema,
  type JudgeReply,
  type ObservationIdentity,
} from './contracts.js';
import {
  assertJudgeEligible,
  familyFromEvidence,
  FAMILY_MAP,
  type FamilyMap,
  judgeEligibilitySchema,
} from './policy.js';
import {
  criterionMappingHash,
  seededCriterionMapping,
  renderJudgeRequest,
  type BuiltJudgePrompt,
} from './prompt.js';

export type JudgeObservation = {
  identity: ObservationIdentity;
  observedModels: string[];
  reply: JudgeReply;
};
const envelopeSchema = z.strictObject({
  identity: observationIdentitySchema,
  observedModels: z.array(z.string().min(1).max(256)).min(1),
  reply: z.unknown(),
});
/** Exactly two valid observations or a refusal. A refusal is protocol
 * unavailability; callers retain needs_judge and must not invent a zero/third vote.
 * This verifies pure bindings, not live qualification or independent sessions.
 */
export function reduceObservations(
  built: BuiltJudgePrompt,
  raw: readonly unknown[],
  rawEligibility: unknown,
  map: FamilyMap = FAMILY_MAP,
): JudgeVerdict[] {
  const eligibility = judgeEligibilitySchema.parse(rawEligibility);
  const limits = judgeLimits(built.limits);
  const request = makeJudgeRequestSchema(limits).parse(built.request);
  if (
    built.protocolVersion !== JUDGE_PROTOCOL_VERSION ||
    built.prompt !== renderJudgeRequest(request) ||
    built.promptSha256 !== sha256(built.prompt)
  )
    throw new Error('Changed judge prompt binding');
  if (Buffer.byteLength(built.prompt) > limits.maxPromptBytes)
    throw new Error('Judge prompt byte limit');
  canonicalJson(request, { jsonBytes: limits.maxRequestBytes });
  const ids = request.items.map((i) => i.criterionId);
  const sourceIds = built.permutation.map((p) => idSchema.parse(p.criterionId));
  if (
    built.permutation.length !== ids.length ||
    new Set(sourceIds).size !== ids.length ||
    built.permutation.some((p, i) => p.requestId !== ids[i]) ||
    canonicalJson(seededCriterionMapping(built.seed, sourceIds)) !==
      canonicalJson(built.permutation) ||
    built.mappingSha256 !== criterionMappingHash(built.seed, built.permutation, built.promptSha256)
  )
    throw new Error('Changed judge criterion mapping');
  if (raw.length !== 2) throw new Error('Exactly two judge observations required');
  const family = assertJudgeEligible(eligibility, map);
  const observations = raw.map((value) => {
    const envelope = envelopeSchema.parse(value);
    canonicalJson(envelope.reply, { jsonBytes: limits.maxResponseBytes });
    const reply = makeJudgeReplySchema(ids, limits).parse(envelope.reply);
    return { ...envelope, reply };
  });
  const [a, b] = observations as [(typeof observations)[number], (typeof observations)[number]];
  const { repeatIndex: ai, ...left } = a.identity;
  const { repeatIndex: bi, ...right } = b.identity;
  if (ai === bi || canonicalJson(left) !== canonicalJson(right))
    throw new Error('Mixed judge repeat identity');
  for (const envelope of observations) {
    const i = envelope.identity;
    if (
      i.familyMapVersion !== map.version ||
      i.familyMapSha256 !== map.sha256 ||
      i.family !== family ||
      i.servedModel !== eligibility.judge.servedModel ||
      i.cli !== eligibility.judge.cli ||
      i.promptSha256 !== built.promptSha256 ||
      i.rubricVersion !== GRADER_VERSION ||
      familyFromEvidence(
        {
          servedModel: i.servedModel,
          cli: i.cli,
          observedModels: envelope.observedModels,
        },
        map,
      ) !== i.family
    )
      throw new Error('Unqualified judge identity');
  }
  const rightVotes = new Map(b.reply.verdicts.map((v) => [v.criterionId, v.verdict]));
  const leftVotes = new Map(a.reply.verdicts.map((v) => [v.criterionId, v.verdict]));
  const judge = {
    model: left.servedModel,
    family: left.family,
    promptSha256: left.promptSha256,
    rubricVersion: left.rubricVersion,
  };
  return built.permutation.map(({ criterionId, requestId }) => {
    const verdict = leftVotes.get(requestId)!;
    return {
      criterionId,
      verdict: verdict === rightVotes.get(requestId) ? verdict : 'unclear',
      judge: { ...judge },
    };
  });
}
