import type { Pack } from '@haive/module-benchmarks/contracts';
import { assertJudgeEligible, canonicalFamilySchema } from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import type { CliProviderName } from '../cli-adapters/types.js';
import { TransportPolicyRefusal } from '../cli-adapters/transport-policy.js';
import { buildPlan, parsePlanInput } from './bench-plan.js';
import { buildCohort } from './cohort.js';
import { getObject } from './manifest-inputs.js';
import { decodeCaptureRuntime } from './payloads.js';
import { allowlistIdentity, egressProfile } from './egress-profile.js';
import { planJudgeCalibration } from './judge-calibration.js';
import { declarePlanJudgeSlots } from './judge-plan-slots.js';
import { judgeEgressHash } from './judge-port.js';
import { CANDIDATE_SEED_RECIPE, judgingPolicyHash } from './judging-policy.js';
import type { MutationLimits } from './mutation.js';
import { limitsIdentity } from './observation-limits.js';
import { snapshotVendor } from './protected-materialize.js';
import { parseRuntimeDocument, RuntimePlanRefusal } from './runtime-document.js';
import { RETRIEVAL_URL } from './retrieval-config.js';
import {
  DRY_DELIVERY_TOKEN,
  RetrievalDeliveryRefusal,
  withRetrievalDelivery,
} from './retrieval-delivery.js';
import { loadVerificationSource } from './verification-source.js';
import { snapshotCli } from './snapshot-cli.js';

/** Derives only content identities. The directory is a locator and never enters the plan. */
export async function buildRuntimePlan(
  pack: Pack,
  rawInput: unknown,
  rawRuntime: unknown,
  vendorDir: string,
  vendorLimits?: Partial<MutationLimits>,
): Promise<ReturnType<typeof buildPlan>> {
  const input = parsePlanInput(rawInput);
  const runtime = parseRuntimeDocument(rawRuntime);
  if (runtime.contestant.steeringRequested) throw new RuntimePlanRefusal('runtime_mismatch');
  // Benchmark-managed Gemini settings run one offline preparation helper (RTK stays off).
  if (runtime.transport === 'gemini' && runtime.limits.helperCount < 1)
    throw new RuntimePlanRefusal('runtime_mismatch');
  const { cohort } = buildCohort(input.cohort);
  const verification = loadVerificationSource(pack);
  const preparationImage = decodeCaptureRuntime(
    getObject(pack.objects, pack.manifest.inputs.runtime),
  ).capture.preparationImageId;
  if (cohort.images.agent !== preparationImage || runtime.images.sandbox !== preparationImage)
    throw new RuntimePlanRefusal('runtime_mismatch');
  if (cohort.images.verifier !== null && cohort.images.verifier !== verification.image)
    throw new RuntimePlanRefusal('verification_image_mismatch');
  const vendor = await snapshotVendor(vendorDir, vendorLimits);
  if (vendor.hash !== verification.plan.vendor.treeSha256)
    throw new RuntimePlanRefusal('vendor_mismatch');

  const { provider, transportPolicy, effortLevel, servedModel } = runtime.contestant;
  const adapter = cliAdapterRegistry.get(provider.name);
  const egress = egressProfile(runtime.transport);
  const opts = {
    effortLevel,
    transportPolicy,
  };
  try {
    const resolved = adapter.resolvePolicy(runtime.transport, opts);
    if (runtime.retrieval)
      withRetrievalDelivery(
        {
          command: adapter.defaultExecutable,
          // Values too: delivery checks every argument of the prepared argv, not only flags.
          args:
            resolved?.stamp.expected.groups.flatMap(({ flag, values }) => [flag, ...values]) ?? [],
          env: {},
        },
        { url: RETRIEVAL_URL, token: DRY_DELIVERY_TOKEN },
        {
          cli: egress.adapter as CliProviderName,
          ragEnabled: true,
          // LSP changes only the server's env value, never delivery support.
          lspAvailable: false,
        },
      );
  } catch (error) {
    if (error instanceof TransportPolicyRefusal || error instanceof RetrievalDeliveryRefusal)
      throw new RuntimePlanRefusal('runtime_mismatch');
    throw error;
  }
  const effort = adapter.effortDecision(provider, opts);
  if (
    egress.adapter !== provider.name ||
    provider.model !== input.requestedModel ||
    provider.cliVersion !== input.cliVersion ||
    (input.imageIdentity !== null && input.imageIdentity !== runtime.images.sandbox) ||
    (transportPolicy.model !== null && transportPolicy.model !== input.requestedModel) ||
    (effort.level ?? 'none') !== input.effort ||
    effort.source !== input.effortSource ||
    (effortLevel !== undefined && effort.source !== 'step') ||
    runtime.retrieval !== (cohort.retrieval.snapshotHash !== null)
  )
    throw new RuntimePlanRefusal('runtime_mismatch');

  if (runtime.judge.profile.adapter !== egressProfile(runtime.judge.profile.transport).adapter)
    throw new RuntimePlanRefusal('runtime_mismatch');
  const judgeEgress = judgeEgressHash(runtime.judge.profile.transport, runtime.images.gateway);
  if (
    runtime.judge.profile.egressHash !== undefined &&
    runtime.judge.profile.egressHash !== judgeEgress
  )
    throw new RuntimePlanRefusal('runtime_mismatch');
  runtime.judge.profile.egressHash = judgeEgress;
  const author = canonicalFamilySchema.safeParse(pack.manifest.generator.family);
  if (pack.manifest.generator.kind !== 'model' || !author.success)
    throw new RuntimePlanRefusal('author_family_unavailable');
  const eligibility = {
    contestant: { servedModel, cli: snapshotCli(provider), observedModels: [servedModel] },
    packAuthorFamily: author.data,
  };
  try {
    assertJudgeEligible(
      {
        ...eligibility,
        judge: {
          servedModel: runtime.judge.profile.servedModel,
          cli: runtime.judge.profile.cli,
          observedModels: [runtime.judge.profile.servedModel],
        },
      },
      runtime.judgingPolicy.familyMap,
    );
  } catch {
    throw new RuntimePlanRefusal('judge_plan_refused', 'family_excluded');
  }

  const calibration = planJudgeCalibration({
    pack,
    unitId: cohort.fixture.unitId,
    profile: runtime.judge.profile,
    eligibility,
    map: runtime.judgingPolicy.familyMap,
    judgeOptions: runtime.judgingPolicy.judgeOptions,
    graderOptions: runtime.judgingPolicy.graderOptions,
    corpusOptions: { ...runtime.judgingPolicy.corpus, judge: runtime.judgingPolicy.judgeOptions },
  });
  if (!calibration.ok) throw new RuntimePlanRefusal('judge_plan_refused', calibration.code);
  const policyHash = judgingPolicyHash(runtime.judgingPolicy);
  const judging = {
    context: calibration.plan.basis.unit.context,
    seedRecipe: CANDIDATE_SEED_RECIPE,
  };
  cohort.images = {
    agent: runtime.images.sandbox,
    verifier: verification.image,
    retrieval: runtime.images.retrieval,
  };
  cohort.implementation.verifierHash = verification.verifierHash;
  cohort.implementation.limitsHash = limitsIdentity(runtime.limits).hash;
  cohort.transport.egressHash = allowlistIdentity(egress, runtime.images.gateway).hash;
  cohort.transport.toolPolicyHash = sha256(canonicalJson(transportPolicy));
  cohort.judge = {
    policyHash,
    calibrationHash: calibration.plan.key,
    familyMapHash: runtime.judgingPolicy.familyMap.sha256,
    bindingHash: sha256(canonicalJson(judging)),
  };
  cohort.compositionHash = sha256(
    canonicalJson({
      schemaVersion: 1,
      runtime,
      verifier: {
        image: verification.image,
        planSha256: verification.planSha256,
        verifierHash: verification.verifierHash,
        vendorTreeHash: vendor.hash,
      },
    }),
  );
  const effective = {
    ...input,
    cohort,
    imageIdentity: runtime.images.sandbox,
    providerSnapshot: provider,
    admission: {
      aggregate: runtime.admission.aggregate,
      judge: runtime.admission.judge,
      contestantEnvelope: runtime.admission.contestantEnvelope,
      allowUnbounded: runtime.admission.allowUnbounded,
    },
  };
  const preliminary = buildPlan(pack.manifest, effective);
  const judgeSlots = declarePlanJudgeSlots(
    calibration.plan,
    preliminary.plan.slots,
    runtime,
    policyHash,
  );
  return buildPlan(pack.manifest, effective, { document: runtime, judgeSlots, judging });
}
