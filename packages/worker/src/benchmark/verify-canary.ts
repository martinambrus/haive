import type { Pack } from '@haive/module-benchmarks/contracts';
import type { DockerPort } from './resource-owner.js';
import type { ReplayDeps } from './replay.js';

export interface VerifyCanaryInput {
  /** The validated pack; never modified. */
  pack: Pack;
  unitId: string;
  /** Absolute path of the vendor tree the plan pins. */
  vendorDir: string;
  /** Absolute path of a file to create exclusively (0600) with the per-case detail; never printed. */
  detailFile?: string;
  /** `detailFile` must lie outside it. */
  repoRoot: string;
  /** Parent of the private scratch directory every restored and materialized tree lives in. */
  scratchRoot: string;
  /** Default: the production docker port. */
  docker?: () => Promise<DockerPort>;
  /** Default: `restoreBaseFromPack`. */
  restoreBase?: ReplayDeps['restoreBase'];
  /** Read for the live install id and the docker selection; default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Default: aborted by SIGINT and SIGTERM for the span of the run. */
  signal?: AbortSignal;
}

export type LaneCounts = { expected: number; passed: number; failed: number };

/** Codes and counts only; never a case id, plan, overlay, hidden or key text. */
export interface CanaryReport {
  /** True iff the canary passed AND the untouched base did not pass every expected test. */
  ok: boolean;
  canary: {
    status: 'passed' | 'failed' | 'unavailable';
    reason: string | null;
    invocations: number;
    faulted: number;
  };
  /** The untouched base, the candidate of the verification. */
  candidate: {
    status: 'ok' | 'invalid' | 'unavailable';
    reason: string | null;
    /** Every expected test passed: the plan cannot tell the base from the reference. */
    passesAll: boolean;
    tests: LaneCounts;
    lint: LaneCounts;
    commands: LaneCounts;
  };
  cleanup: 'verified' | 'unverified';
  /** Set only when cleanup is unverified: the scratch directory left in place. */
  retained?: string;
}

export async function runVerifyCanary(_input: VerifyCanaryInput): Promise<CanaryReport> {
  throw new Error('verify-canary is not built');
}
