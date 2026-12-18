import { hashSchema } from '@haive/module-benchmarks/contracts';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  ArtifactRefusal,
  type ArtifactStore,
  type Bundle,
  type BundleMemberInput,
} from './artifacts.js';

export const RUN_MEMBER = Object.freeze({
  promptSource: 'prompt.source',
  promptFinal: 'prompt.final',
  delivery: 'delivery',
  stdout: 'stdout',
  stderr: 'stderr',
  answer: 'answer',
  parse: 'parse',
  mutationManifest: 'mutation.manifest',
  evidence: 'evidence',
  apply: 'apply',
  verifier: 'verifier',
  /** How the verifier reached its verdict; written beside `verifier`, absent from older bundles. */
  verifierEvidence: 'verifier.evidence',
  /** Measured facts of the proven scope, written only after the stamp. */
  isolation: 'isolation',
});

const FIXED = new Set<string>(Object.values(RUN_MEMBER));
const BLOB_PREFIX = 'blob.';

/** One pre-apply or result file blob, named by its own sha256. */
export const blobMember = (sha: string): string => {
  if (!hashSchema.safeParse(sha).success) throw new ArtifactRefusal('invalid_bundle');
  return `${BLOB_PREFIX}${sha}`;
};

export async function publishRunBundle(
  store: ArtifactStore,
  input: { runId: string; members: readonly BundleMemberInput[] },
): Promise<string> {
  for (const m of input.members) {
    if (m.name.startsWith(BLOB_PREFIX)) {
      if (m.name !== blobMember(sha256(m.bytes))) throw new ArtifactRefusal('invalid_bundle');
    } else if (!FIXED.has(m.name)) throw new ArtifactRefusal('invalid_bundle');
  }
  return store.putBundle({ kind: 'run', id: input.runId }, input.members);
}

export interface RunBundleView {
  answer(): Promise<Buffer | null>;
  mutationManifest(): Promise<Buffer | null>;
  blob(sha: string): Promise<Buffer | null>;
  verifier(): Promise<Buffer | null>;
  verifierEvidence(): Promise<Buffer | null>;
  apply(): Promise<Buffer | null>;
  /** The member's recorded `complete` flag; null when the manifest has no such member. */
  isComplete(name: string): boolean | null;
}

/** Typed getters over a run bundle: null when a member is absent, `corrupt` when its bytes do not
 *  match the manifest (the store rechecks size and hash on every read). */
export function openRunBundle(bundle: Bundle): RunBundleView {
  return {
    answer: () => bundle.member(RUN_MEMBER.answer),
    mutationManifest: () => bundle.member(RUN_MEMBER.mutationManifest),
    verifier: () => bundle.member(RUN_MEMBER.verifier),
    verifierEvidence: () => bundle.member(RUN_MEMBER.verifierEvidence),
    apply: () => bundle.member(RUN_MEMBER.apply),
    isComplete: (name) => bundle.manifest.members.find((m) => m.name === name)?.complete ?? null,
    blob: async (sha) => {
      const data = await bundle.member(blobMember(sha));
      if (data !== null && sha256(data) !== sha) throw new ArtifactRefusal('corrupt');
      return data;
    },
  };
}
