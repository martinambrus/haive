import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { egressProfile } from './egress-profile.js';
import { judgeEgressHash } from './judge-port.js';
import type { MutationLimits } from './mutation.js';
import { snapshotVendor } from './protected-materialize.js';
import { parseRuntimeDocument, RuntimePlanRefusal } from './runtime-document.js';
import { loadVerificationSource } from './verification-source.js';

/** The composition preimage shared by dry-plan and the offline composition command.
 * Only identities leave this function; verification and key bodies stay in the loader.
 */
export async function deriveRuntimeComposition(
  pack: Pack,
  rawRuntime: unknown,
  vendorDir: string,
  vendorLimits?: Partial<MutationLimits>,
) {
  const runtime = parseRuntimeDocument(rawRuntime);
  const verification = loadVerificationSource(pack);
  const vendor = await snapshotVendor(vendorDir, vendorLimits);
  if (vendor.hash !== verification.plan.vendor.treeSha256)
    throw new RuntimePlanRefusal('vendor_mismatch');
  if (runtime.judge.profile.adapter !== egressProfile(runtime.judge.profile.transport).adapter)
    throw new RuntimePlanRefusal('runtime_mismatch');
  const judgeEgress = judgeEgressHash(runtime.judge.profile.transport, runtime.images.gateway);
  if (
    runtime.judge.profile.egressHash !== undefined &&
    runtime.judge.profile.egressHash !== judgeEgress
  )
    throw new RuntimePlanRefusal('runtime_mismatch');
  runtime.judge.profile.egressHash = judgeEgress;
  const composition = {
    schemaVersion: 1,
    runtime,
    verifier: {
      image: verification.image,
      planSha256: verification.planSha256,
      verifierHash: verification.verifierHash,
      vendorTreeHash: vendor.hash,
    },
  };
  return { composition, compositionHash: sha256(canonicalJson(composition)) };
}
