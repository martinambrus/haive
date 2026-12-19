import { pathSchema, type Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { getObject } from './manifest-inputs.js';
import { decodeCaptureRuntime } from './payloads.js';
import {
  canonicalizePlan,
  validateVerificationPlan,
  VERIFY_LIMITS,
  type VerificationPlan,
} from './verify-plan.js';
import { VERIFIER_BUILD } from './verifier-member.js';

export const VERIFICATION_REFUSAL_CODES = [
  'verification_missing',
  'verification_invalid',
  'verification_image_mismatch',
  'verification_hidden_mismatch',
] as const;
export type VerificationRefusalCode = (typeof VERIFICATION_REFUSAL_CODES)[number];

/** The code is the message; never plan, key or repository text. */
export class VerificationSourceRefusal extends Error {
  constructor(readonly code: VerificationRefusalCode) {
    super(code);
    this.name = 'VerificationSourceRefusal';
  }
}
const refuse = (code: VerificationRefusalCode): never => {
  throw new VerificationSourceRefusal(code);
};

export interface VerificationSource {
  plan: VerificationPlan;
  planSha256: string;
  verifierHash: string;
  image: string;
  /** Text files written over the restored base tree to build the health-canary reference. */
  reference: { overlay: Record<string, string> } | null;
}

/** The identity the cohort pins as `implementation.verifierHash`. */
export const verifierHashOf = (planSha256: string): string =>
  sha256(canonicalJson({ build: VERIFIER_BUILD, planSha256 }));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function textRecord(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, text] of Object.entries(value)) {
    if (typeof text !== 'string') return null;
    out[key] = text;
  }
  return out;
}

function readOverlay(value: unknown): { overlay: Record<string, string> } | null {
  if (value === null) return null;
  if (!isRecord(value) || Object.keys(value).length !== 1 || !('overlay' in value))
    return refuse('verification_invalid');
  const overlay = textRecord(value.overlay) ?? refuse('verification_invalid');
  const entries = Object.entries(overlay);
  if (entries.length > VERIFY_LIMITS.files) refuse('verification_invalid');
  let total = 0;
  for (const [rel, text] of entries) {
    if (!pathSchema.safeParse(rel).success) refuse('verification_invalid');
    if (rel.split('/')[0]!.normalize('NFC').toLowerCase() === '.git')
      refuse('verification_invalid');
    const size = Buffer.byteLength(text);
    if (size > VERIFY_LIMITS.fileBytes) refuse('verification_invalid');
    total += size;
  }
  if (total > VERIFY_LIMITS.totalBytes) refuse('verification_invalid');
  return { overlay };
}

/** Reads the verification plan from the pack key; pure and synchronous, spends and creates nothing. */
export function loadVerificationSource(pack: Pack): VerificationSource {
  let tests: unknown;
  let runtimeImage: string;
  try {
    tests = getObject(pack.objects, pack.manifest.key.tests);
    runtimeImage = decodeCaptureRuntime(
      getObject(pack.objects, pack.manifest.inputs.runtime),
    ).image;
  } catch {
    return refuse('verification_invalid');
  }
  if (!isRecord(tests)) return refuse('verification_invalid');
  if (!('verification' in tests)) return refuse('verification_missing');

  const section = tests.verification;
  if (
    !isRecord(section) ||
    Object.keys(section).length !== 2 ||
    !('plan' in section) ||
    !('reference' in section)
  )
    return refuse('verification_invalid');
  let plan: VerificationPlan;
  let planSha256: string;
  try {
    plan = validateVerificationPlan(section.plan);
    planSha256 = sha256(Buffer.from(canonicalizePlan(plan)));
  } catch {
    return refuse('verification_invalid');
  }
  const reference = readOverlay(section.reference);

  const hidden = 'hidden' in tests ? textRecord(tests.hidden) : {};
  if (hidden === null) return refuse('verification_invalid');

  if (plan.image !== runtimeImage) return refuse('verification_image_mismatch');
  const planKeys = Object.keys(plan.hidden);
  if (
    planKeys.length !== Object.keys(hidden).length ||
    planKeys.some((key) => !Object.hasOwn(hidden, key) || hidden[key] !== plan.hidden[key])
  )
    return refuse('verification_hidden_mismatch');

  return {
    plan,
    planSha256,
    verifierHash: verifierHashOf(planSha256),
    image: plan.image,
    reference,
  };
}
