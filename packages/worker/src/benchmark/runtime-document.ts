import { z } from 'zod';
import { admissionCapsSchema, idSchema } from '@haive/module-benchmarks/contracts';
import type { JudgePromptRefusalReason } from '@haive/module-benchmarks/judge';
import { assertSafeData } from '@haive/module-benchmarks/pack-codec';
import {
  MAX_RUN_CPUS,
  MAX_RUN_HELPER_NAMES,
  MAX_RUN_RAW_BYTES,
  MAX_RUN_TIMEOUT_MS,
} from './child-protocol.js';
import { judgeProfileSchema } from './judge-exec.js';
import { judgingPolicySchema } from './judging-policy.js';
import type { CalibrationPlanCode } from './judge-calibration.js';
import { benchmarkProviderSchema } from './payloads.js';

const positive = z.number().int().positive().safe();
const image = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const runtimeCapsSchema = z.strictObject({
  memoryMb: positive,
  cpus: z.number().finite().positive().max(MAX_RUN_CPUS),
  pidsLimit: positive,
});
const finiteEnvelope = z.strictObject({
  tokens: z.number().int().nonnegative().safe(),
  usd: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export const runtimeDocumentSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    images: z.strictObject({
      gateway: image,
      sandbox: image,
      retrieval: image,
      helper: image,
      postgres: image,
      redis: image,
    }),
    transport: z.enum([
      'claude-code',
      'ollama-claude',
      'codex-exec',
      'codex-app-server',
      'antigravity',
      'gemini',
    ]),
    retrieval: z.boolean(),
    limits: z.strictObject({
      timeoutMs: positive.max(MAX_RUN_TIMEOUT_MS),
      maxRawBytes: positive.max(MAX_RUN_RAW_BYTES),
      caps: runtimeCapsSchema,
      tmpfsBytes: positive,
      helperCount: z.number().int().min(0).max(MAX_RUN_HELPER_NAMES),
    }),
    contestant: z.strictObject({
      provider: benchmarkProviderSchema,
      servedModel: z.string().min(1).max(256),
      effortLevel: z.string().min(1).max(32).optional(),
      transportPolicy: z.strictObject({
        model: z.string().min(1).max(256).nullable(),
        effort: z.string().min(1).max(32).nullable(),
        nativeWebDenied: z.boolean(),
        toolsOff: z.boolean(),
        mcp: z.enum(['inherit', 'none']),
      }),
      cacheTtl: z.enum(['5m', '1h']),
      steeringRequested: z.boolean().optional(),
    }),
    judge: z.strictObject({
      profile: judgeProfileSchema.extend({ credentialRef: idSchema }).strict(),
      caps: runtimeCapsSchema,
      tmpfsBytes: positive,
    }),
    judgingPolicy: judgingPolicySchema,
    admission: z.strictObject({
      aggregate: admissionCapsSchema,
      judge: admissionCapsSchema,
      contestantEnvelope: finiteEnvelope,
      calibrationEnvelope: finiteEnvelope,
      candidateEnvelope: finiteEnvelope,
      allowUnbounded: z
        .array(z.enum(['tokens', 'usd']))
        .max(2)
        .default([])
        .transform((values) => [...new Set(values)].sort()),
    }),
  })
  .superRefine((value, ctx) => {
    try {
      assertSafeData(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Runtime data refused' });
    }
  });
export type RuntimeDocument = z.infer<typeof runtimeDocumentSchema>;
export type RuntimeRefusalCode =
  | 'runtime_invalid'
  | 'runtime_mismatch'
  | 'vendor_mismatch'
  | 'verification_image_mismatch'
  | 'judge_plan_refused'
  | 'author_family_unavailable';

export class RuntimePlanRefusal extends Error {
  constructor(
    readonly code: RuntimeRefusalCode,
    readonly detail?: CalibrationPlanCode | 'family_excluded',
    readonly reason?: JudgePromptRefusalReason,
  ) {
    super(code);
    this.name = 'RuntimePlanRefusal';
  }
}

export function parseRuntimeDocument(raw: unknown): RuntimeDocument {
  const result = runtimeDocumentSchema.safeParse(raw);
  if (!result.success) throw new RuntimePlanRefusal('runtime_invalid');
  return result.data;
}
