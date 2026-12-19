import type { Pack } from '@haive/module-benchmarks/contracts';

export interface KeyVerificationInput {
  /** The validated input pack; never modified. */
  pack: Pack;
  /** Absolute path of the `--section` file: `{ plan, reference }`. */
  sectionFile: string;
  /** The id the correction entry's reason names. */
  author: string;
  /** Its UTC day dates the correction entry. */
  now: Date;
  /** Absolute path of the new pack directory: absent or an empty directory, outside `repoRoot`. */
  out: string;
  repoRoot: string;
}

/** Hashes only; never plan, test, overlay, hidden or key text. */
export interface KeyVerificationReport {
  packId: string;
  keyHash: string;
  previousKeyHash: string;
  planSha256: string;
  verifierHash: string;
}

export async function writeKeyVerification(
  _input: KeyVerificationInput,
): Promise<KeyVerificationReport> {
  throw new Error('key-verification is not built');
}
