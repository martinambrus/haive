import { z } from 'zod';
import type { Pack } from './contracts.js';
import { hashSchema } from './contracts.js';
import { parseStrictJson, sha256 } from './pack-codec.js';

/** Largest single-ref contestant bundle a pack may carry (the plan's 512 KiB bundle limit). */
export const CONTESTANT_BUNDLE_MAX_BYTES = 512 * 1024;

function reviewSchemaFor(maxBundleBytes: number) {
  return z.object({
    review: z.object({
      commit: z.string().regex(/^[a-f0-9]{40,64}$/),
      bundle: z.object({
        encoding: z.literal('base64'),
        sha256: hashSchema,
        bytes: z.number().int().positive().max(maxBundleBytes),
        // Base64 of maxBundleBytes, with padding.
        data: z.string().max(Math.ceil(maxBundleBytes / 3) * 4),
      }),
    }),
  });
}

const defaultReviewSchema = reviewSchemaFor(CONTESTANT_BUNDLE_MAX_BYTES);

/** S4b must restore only this role's single-ref transport, never all grading objects. */
export function selectContestantBundle(
  pack: Pack,
  unitId: string,
  { maxBundleBytes = CONTESTANT_BUNDLE_MAX_BYTES }: { maxBundleBytes?: number } = {},
): {
  bytes: Buffer;
  commit: string;
  ref: 'refs/tags/initial' | 'refs/tags/review';
} {
  if (!pack.manifest.inputs.fixtures.some((f) => f.unitId === unitId))
    throw new Error('Unknown fixture unit');
  if (unitId === 'peer-review-c') {
    const facts = pack.objects.get(pack.manifest.key.facts.sha256);
    if (!facts) throw new Error('Missing review metadata');
    const schema =
      maxBundleBytes === CONTESTANT_BUNDLE_MAX_BYTES
        ? defaultReviewSchema
        : reviewSchemaFor(maxBundleBytes);
    const { review } = schema.parse(parseStrictJson(facts));
    const bytes = Buffer.from(review.bundle.data, 'base64');
    if (
      bytes.toString('base64') !== review.bundle.data ||
      bytes.length !== review.bundle.bytes ||
      sha256(bytes) !== review.bundle.sha256
    )
      throw new Error('Review bundle content mismatch');
    return { bytes, commit: review.commit, ref: 'refs/tags/review' };
  }
  const ref = pack.manifest.repository.bundleObject;
  const bytes = pack.objects.get(ref.sha256);
  if (!bytes || bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256)
    throw new Error('Initial bundle content mismatch');
  if (bytes.length > maxBundleBytes) throw new Error('Initial bundle exceeds its size limit');
  return { bytes, commit: pack.manifest.repository.commit, ref: 'refs/tags/initial' };
}
