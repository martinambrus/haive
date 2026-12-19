import { hashSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { z } from 'zod';

/** Fixed codes only (`lint_limit`, `cleanup_unverified`, a refusal code), never text from a run. */
const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/**
 * The small, fixed record of how the protected verifier reached its verdict, stored next to the
 * verifier member as `verifier.evidence`. Replay reads it for what only the verifier can say: which
 * verdict the record is, and whether a candidate fault was graded `failed` on the strength of a
 * passing health canary. `recordSha256` ties it to exactly the verifier member it describes.
 */
export const verifierEvidenceSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    recordSha256: hashSchema.nullable(),
    verdict: z.enum(['ok', 'invalid', 'unavailable']),
    reason: code.nullable(),
    canary: z.strictObject({
      status: z.enum(['absent', 'passed', 'failed', 'unavailable']),
      reason: code.nullable(),
    }),
    /** Outcomes recorded `failed` because the candidate's own run faulted after a passing canary. */
    candidateFaults: z.number().int().min(0).max(4096),
    /** sha256 of the canonical verification plan the verdict was reached under; absent on documents
     * written before the plan was bound. */
    planSha256: hashSchema.optional(),
  })
  // An unavailable verdict has no record, any other has one, and only an ok record counts faults.
  .refine((doc) => (doc.verdict === 'unavailable') === (doc.recordSha256 === null))
  .refine((doc) => doc.candidateFaults === 0 || doc.verdict === 'ok');
export type VerifierEvidence = z.infer<typeof verifierEvidenceSchema>;

const MAX_BYTES = 4096;

export function buildVerifierEvidence(input: {
  verdict: VerifierEvidence['verdict'];
  reason?: string | null;
  canary?: { status: 'passed' | 'failed' | 'unavailable'; reason: string | null } | null;
  candidateFaults?: number;
  planSha256?: string;
  /** The verifier member's bytes, null when there is none (an `unavailable` verdict). */
  record: Buffer | null;
}): Buffer {
  // Parsed here too, so a writer that builds a document replay would refuse fails at the writer.
  const doc = verifierEvidenceSchema.parse({
    schemaVersion: 1,
    recordSha256: input.record === null ? null : sha256(input.record),
    verdict: input.verdict,
    reason: input.reason ?? null,
    canary: input.canary ?? { status: 'absent', reason: null },
    candidateFaults: input.candidateFaults ?? 0,
    ...(input.planSha256 === undefined ? {} : { planSha256: input.planSha256 }),
  });
  return Buffer.from(canonicalJson(doc));
}

/** Null for anything but a well-formed document within its size bound. */
export function parseVerifierEvidence(bytes: Buffer): VerifierEvidence | null {
  if (bytes.length > MAX_BYTES) return null;
  try {
    const parsed = verifierEvidenceSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
