import { pathSchema, type Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { getObject } from './manifest-inputs.js';
import { decodeCaptureRuntime } from './payloads.js';
import {
  canonicalizePlan,
  validateVerificationPlan,
  VerifyRefusal,
  type VerifyRefusalCode,
  type VerificationPlan,
} from './verify-plan.js';
import { VERIFIER_BUILD } from './verifier-member.js';
import { droppedVerificationPath } from './verification-paths.js';

export const VERIFICATION_REFUSAL_CODES = [
  'verification_missing',
  'verification_invalid',
  'verification_image_mismatch',
  'verification_hidden_mismatch',
  'verification_overlay_conflict',
  'verification_runtime_vendor_mismatch',
] as const;
export type VerificationRefusalCode = (typeof VERIFICATION_REFUSAL_CODES)[number];
export type VerificationInvalidDetail = VerifyRefusalCode | 'runtime_invalid';

/** The code is the message; never plan, key or repository text. */
export class VerificationSourceRefusal extends Error {
  constructor(
    readonly code: VerificationRefusalCode,
    readonly detail?: VerificationInvalidDetail,
  ) {
    super(code);
    this.name = 'VerificationSourceRefusal';
  }
}
const refuse = (code: VerificationRefusalCode, detail?: VerificationInvalidDetail): never => {
  throw new VerificationSourceRefusal(code, detail);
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
  // No prototype: a key named `__proto__` stays an own entry instead of hitting the inherited setter.
  const out: Record<string, string> = Object.create(null);
  for (const [key, text] of Object.entries(value)) {
    if (typeof text !== 'string') return null;
    out[key] = text;
  }
  return out;
}

function readOverlay(
  value: unknown,
  plan: VerificationPlan,
): { overlay: Record<string, string> } | null {
  if (value === null) return null;
  if (!isRecord(value) || Object.keys(value).length !== 1 || !('overlay' in value))
    return refuse('verification_invalid');
  const overlay = textRecord(value.overlay) ?? refuse('verification_invalid');
  // The object read cap (getObject: jsonBytes, entries) already bounds the overlay.
  const isDropped = droppedVerificationPath(plan);
  for (const rel of Object.keys(overlay)) {
    if (!pathSchema.safeParse(rel).success) refuse('verification_invalid');
    if (isDropped(rel)) refuse('verification_overlay_conflict');
  }
  return { overlay };
}

/** Reads the verification plan from the pack key; pure and synchronous, spends and creates nothing. */
export function loadVerificationSource(pack: Pack): VerificationSource {
  let tests: unknown;
  let runtime: ReturnType<typeof decodeCaptureRuntime>;
  try {
    tests = getObject(pack.objects, pack.manifest.key.tests);
  } catch {
    return refuse('verification_invalid');
  }
  try {
    runtime = decodeCaptureRuntime(getObject(pack.objects, pack.manifest.inputs.runtime));
  } catch {
    return refuse('verification_invalid', 'runtime_invalid');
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
  } catch (err) {
    return refuse('verification_invalid', err instanceof VerifyRefusal ? err.code : 'invalid_plan');
  }
  const reference = readOverlay(section.reference, plan);

  const hidden = 'hidden' in tests ? textRecord(tests.hidden) : {};
  if (hidden === null) return refuse('verification_invalid');

  if (plan.image !== runtime.image) return refuse('verification_image_mismatch');
  if (plan.vendor.treeSha256 !== runtime.vendorSha256)
    return refuse('verification_runtime_vendor_mismatch');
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
