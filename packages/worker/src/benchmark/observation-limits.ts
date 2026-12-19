import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  MAX_RUN_CPUS,
  MAX_RUN_HELPER_NAMES,
  MAX_RUN_RAW_BYTES,
  MAX_RUN_TIMEOUT_MS,
} from './child-protocol.js';

/** Everything that bounds one observation run; a cohort pins its hash as `implementation.limitsHash`. */
export interface ObservationLimits {
  timeoutMs: number;
  maxRawBytes: number;
  caps: { memoryMb: number; cpus: number; pidsLimit: number };
  tmpfsBytes: number;
  helperCount: number;
}

export const LIMITS_VERSION = 1;

export type LimitsRefusalCode = 'limits_invalid' | 'limits_mismatch';

/** The code is the contract; it never carries a value. */
export class LimitsRefusal extends Error {
  constructor(readonly code: LimitsRefusalCode) {
    super(code);
    this.name = 'LimitsRefusal';
  }
}

/** The run frame codec takes these as integers in [1, max]; a limit it refuses must never reach a pinned hash. */
const whole = (v: number, max = Number.MAX_SAFE_INTEGER): boolean =>
  Number.isInteger(v) && v >= 1 && v <= max;

export function limitsIdentity(l: ObservationLimits): {
  hash: string;
  payload: ObservationLimits & { version: number };
} {
  const ok =
    whole(l.timeoutMs, MAX_RUN_TIMEOUT_MS) &&
    whole(l.maxRawBytes, MAX_RUN_RAW_BYTES) &&
    whole(l.caps.memoryMb) &&
    // cpus may be fractional
    Number.isFinite(l.caps.cpus) &&
    l.caps.cpus > 0 &&
    l.caps.cpus <= MAX_RUN_CPUS &&
    whole(l.caps.pidsLimit) &&
    whole(l.tmpfsBytes) &&
    Number.isInteger(l.helperCount) &&
    l.helperCount >= 0 &&
    l.helperCount <= MAX_RUN_HELPER_NAMES;
  if (!ok) throw new LimitsRefusal('limits_invalid');
  const payload = {
    version: LIMITS_VERSION,
    timeoutMs: l.timeoutMs,
    maxRawBytes: l.maxRawBytes,
    caps: { memoryMb: l.caps.memoryMb, cpus: l.caps.cpus, pidsLimit: l.caps.pidsLimit },
    tmpfsBytes: l.tmpfsBytes,
    helperCount: l.helperCount,
  };
  return { hash: sha256(canonicalJson(payload)), payload };
}

export function assertLimitsPinned(l: ObservationLimits, pinnedHash: string): void {
  if (limitsIdentity(l).hash !== pinnedHash) throw new LimitsRefusal('limits_mismatch');
}
