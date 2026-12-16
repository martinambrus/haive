import { z } from 'zod';
import type { Pack } from './contracts.js';
import { hashSchema } from './contracts.js';
import { parseStrictJson, sha256 } from './pack-codec.js';

const reviewSchema = z.object({
  review: z.object({
    commit: z.string().regex(/^[a-f0-9]{40,64}$/),
    bundle: z.object({
      encoding: z.literal('base64'),
      sha256: hashSchema,
      bytes: z
        .number()
        .int()
        .positive()
        .max(512 * 1024),
      data: z.string().max(700 * 1024),
    }),
  }),
});

/** S4b must restore only this role's single-ref transport, never all grading objects. */
export function selectContestantBundle(
  pack: Pack,
  unitId: string,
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
    const { review } = reviewSchema.parse(parseStrictJson(facts));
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
  return { bytes, commit: pack.manifest.repository.commit, ref: 'refs/tags/initial' };
}
