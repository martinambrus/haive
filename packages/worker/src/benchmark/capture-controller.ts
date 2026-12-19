import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, validatePack } from '@haive/module-benchmarks/pack-codec';
import type { ObjectRef, Pack } from '@haive/module-benchmarks/contracts';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import {
  CAPTURE_UNIT_IDS,
  deterministicCaptureId,
  type CaptureUnitId,
  type LoadedAuthoring,
} from './authored-inputs.js';
import {
  assembleCapturePack,
  buildCaptureState,
  putCatalog,
  putSnapshot,
  selectedTreeVerifier,
  type CapturedUnit,
} from './capture-assembly.js';
import { isUncapturedSlot } from './capabilities.js';
import { CAPTURE_SOURCE_INVENTORY } from './capture-inventory.js';
import {
  inspectInputs,
  readPreparation,
  type FixtureRef,
  type InspectionContext,
} from './capture.js';
import { exportLexicalSnapshot, buildLexicalCorpus } from './corpus-export.js';
import type { UnitDerivation } from './derive/types.js';
import { frozenReadSetSchema, getObject } from './manifest-inputs.js';
import type { CaptureLimits, LexicalCorpus } from './payloads.js';
import {
  captureBenchmarkUnit,
  dispatchProfile,
  prepareBenchmarkUnit,
  type PrepareContext,
} from './prepare-unit.js';
import { restoreAuthoredUnit } from './restore-unit.js';
import {
  attestedEnvironment,
  attestProducer,
  buildCaptureRuntime,
  verifyRuntimeEvidence,
  type ImageInspector,
  type ProducerAttestation,
  type RuntimeEvidence,
} from './runtime-evidence.js';
import { assertRagModeMatchesTooling, ragModeFromToolingMirror } from '../sandbox/rag-mode.js';
import { deriveUnitSeeds, createSeedReader } from './seed-reader.js';

/** S3 must instantiate this text search configuration to query the captured corpus. */
export const CAPTURE_TEXT_CONFIG =
  'haive_english_unaccent_v1' as const satisfies LexicalCorpus['recipe']['textConfig'];
const TOOL_POLICY: Parameters<typeof buildCaptureRuntime>[3]['toolPolicy'] = {
  browser: false,
  ddev: false,
  integrations: [],
  customMcp: [],
  lsp: false,
};
const DEFAULT_SOURCE_ANCHOR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);

export interface CaptureRequest {
  pack: Pack;
  authored: LoadedAuthoring;
  producerBuild: string;
  runtimeEvidence: RuntimeEvidence;
  provenance: 'public-authored' | 'private-authored';
  /** Absolute, already created and owned by the caller; everything created under it is removed. */
  scratchParent: string;
  derivations: Record<CaptureUnitId, UnitDerivation>;
}
export interface CaptureDeps {
  inspectImage?: ImageInspector;
  attestDeps?: Parameters<typeof attestProducer>[1];
  inspect?: InspectionContext['inspect'];
  sourceAnchor?: string;
  limits?: CaptureLimits;
  captureUnit?: typeof captureBenchmarkUnit;
  replayUnit?: typeof prepareBenchmarkUnit;
}
export interface InitializedSlot {
  unitId: CaptureUnitId;
  from: { shape: string; agentId: string | null; seat: string | null };
  to: { shape: string; agentId: string | null; seat: string | null };
}
export interface CaptureResult {
  pack: Pack;
  /** Placeholder manifest slots that took the derived identity on this capture. */
  initializedSlots: InitializedSlot[];
  producer: ProducerAttestation;
  units: {
    unitId: CaptureUnitId;
    sourcePromptSha256: string;
    finalPromptSha256: string;
    deliveryHash: string;
  }[];
}
type Restored = Awaited<ReturnType<typeof restoreAuthoredUnit>>;

export async function runCapture(
  req: CaptureRequest,
  deps: CaptureDeps = {},
): Promise<CaptureResult> {
  const { pack, authored, runtimeEvidence: evidence } = req;
  const packId = pack.manifest.packId;
  const limits = deps.limits;
  const producer = await attestProducer(req.producerBuild, deps.attestDeps);
  const verified = await verifyRuntimeEvidence(evidence, deps.inspectImage);
  const provider = {
    id: deterministicCaptureId(packId, 'provider', 'baseline'),
    userId: deterministicCaptureId(packId, 'user', 'baseline'),
    name: 'claude-code' as const,
    model: null,
    cliVersion: null,
    effortLevel: null,
    rulesContent: '',
    authMode: 'subscription' as const,
  };
  const environment = attestedEnvironment(
    producer,
    evidence.preparationImageId,
    provider.cliVersion,
  );
  const frozenObjects = new Map<string, Buffer>();
  const sourceAnchor = deps.sourceAnchor ?? DEFAULT_SOURCE_ANCHOR;
  const capture = deps.captureUnit ?? captureBenchmarkUnit;
  const replay = deps.replayUnit ?? prepareBenchmarkUnit;
  const restores: Restored[] = [];
  const restore = async (unitId: CaptureUnitId, directory: string) => {
    const restored = await restoreAuthoredUnit(pack, authored, unitId, {
      parentAnchor: req.scratchParent,
      directory,
      limits,
    });
    restores.push(restored);
    return restored;
  };
  const context = (repositoryAnchor: string): PrepareContext => ({
    repositoryAnchor,
    sourceAnchor,
    provider,
    inspectedImageIds: new Set(verified),
    frozenObjects,
    inspect: deps.inspect,
  });
  let result: CaptureResult | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const open = new Map<CaptureUnitId, Restored>();
    for (const unitId of CAPTURE_UNIT_IDS) open.set(unitId, await restore(unitId, unitId));
    const corpus = await buildLexicalCorpus({ textConfig: CAPTURE_TEXT_CONFIG, limits });
    const catalog = putCatalog(frozenObjects, corpus);
    const snapshotRefs = new Map<CaptureUnitId, ObjectRef>();
    for (const [unitId, r] of open) {
      const snapshot = await exportLexicalSnapshot({
        anchor: r.repositoryAnchor,
        unitId,
        role: authored.units[unitId].role,
        commit: r.commit,
        gitTree: r.gitTree,
        tree: r.tree,
        limits,
      });
      snapshotRefs.set(unitId, putSnapshot(frozenObjects, snapshot, limits));
    }

    const refs: FixtureRef[] = [];
    const captured: CapturedUnit[] = [];
    const initializedSlots: InitializedSlot[] = [];
    for (const [unitId, r] of open) {
      const seeds = deriveUnitSeeds(authored, unitId);
      const derived = await req.derivations[unitId]({
        authored,
        unitId,
        seeds,
        repositoryAnchor: r.repositoryAnchor,
        tree: r.tree,
        commit: r.commit,
      });
      const reader = await createSeedReader(seeds);
      await derived.registerPreparationReads?.(reader);
      const database = reader.registeredReads(derived.preparationReads);
      const readSet = frozenReadSetSchema.parse({
        schemaVersion: 1,
        detect: derived.detect,
        form: derived.form,
        upstream: derived.upstream,
        task: seeds.identity,
        database,
        plan: derived.plan,
        attachments: [],
        ledger: [],
        guidance: [],
        globalKb: [],
        skills: [],
        personas: {},
        approvals: {},
        rules: { provider: provider.rulesContent, injection: false, isolation: false },
        config: { terseness: 'off', checksInImplementation: false },
        retrieval: {
          mode: 'lexical',
          corpus: catalog,
          settings: { snapshotId: unitId },
        },
        runtime: {
          image: evidence.preparationImageId,
          ...TOOL_POLICY,
          worktreeGitBoundary: seeds.mount.worktreeGitBoundary,
          toolchain: evidence.toolchain,
          ragMode: ragModeFromToolingMirror(seeds.repository.onboardingTooling) as
            'internal' | 'none',
        },
        seeds: { clock: authored.clock, seed: authored.seed },
      });
      assertRagModeMatchesTooling(readSet.runtime.ragMode, seeds.repository.onboardingTooling);
      const ctx = context(r.repositoryAnchor);
      const seen = await inspectInputs(ctx, CAPTURE_SOURCE_INVENTORY);
      const slot = pack.manifest.inputs.fixtures.find((f) => f.unitId === unitId)!;
      const { shape, agentId, seat } = derived.identity;
      const from = { shape: slot.shape, agentId: slot.agentId, seat: slot.seat };
      const to = { shape, agentId, seat };
      if (isUncapturedSlot(slot)) initializedSlots.push({ unitId, from, to });
      else if (slot.shape !== shape || slot.agentId !== agentId || slot.seat !== seat)
        throw new Error(`Captured slot identity differs from the derived identity (${unitId})`);
      const { ref } = await capture(
        {
          packId,
          provenance: req.provenance,
          identity: {
            unitId,
            stepId: slot.stepId,
            shape,
            agentId,
            seat,
          },
          readSet,
          sourceHashes: seen.sourceHashes,
          treeBefore: seen.tree,
          environment,
          hostPathBindings: derived.hostPathBindings,
          retrievalSnapshot: snapshotRefs.get(unitId)!,
        },
        ctx,
      );
      refs.push(ref);
      captured.push({
        unitId,
        ref,
        repository: {
          role: authored.units[unitId].role,
          commit: r.commit,
          gitTree: r.gitTree,
          files: r.selected.files,
        },
      });
    }

    const runtime = buildCaptureRuntime(
      getObject(pack.objects, pack.manifest.inputs.runtime),
      evidence,
      verified,
      { baselineDispatch: dispatchProfile(context('/')), toolPolicy: TOOL_POLICY },
    );

    for (const ref of refs) {
      const unitId = ref.fixture.unitId as CaptureUnitId;
      const second = await restore(unitId, `replay-${unitId}`);
      const replayed = await replay(ref, context(second.repositoryAnchor));
      const final = replayed.dispatchPlan.effectivePrompt;
      if (final === undefined || sha256(final) !== ref.fixture.finalPrompt.sha256)
        throw new Error('Self-replay final prompt drift');
    }

    const state = buildCaptureState(authored, captured);
    const assembled = await assembleCapturePack({
      pack,
      state,
      corpus,
      runtime,
      refs,
      ctx: {
        limits,
        verifySelectedTree: selectedTreeVerifier(pack, authored, {
          parentAnchor: req.scratchParent,
          limits,
        }),
      },
    });
    validatePack(assembled);
    if (!checkPackCaptureReadiness(assembled).runnable)
      throw new Error('Captured pack is not capture-ready');
    result = {
      pack: assembled,
      initializedSlots,
      producer,
      units: refs.map((ref) => {
        const preparation = readPreparation(ref);
        if (preparation.schemaVersion !== 2) throw new Error('Expected v2 capture');
        return {
          unitId: ref.fixture.unitId as CaptureUnitId,
          sourcePromptSha256: ref.fixture.sourcePrompt.sha256,
          finalPromptSha256: ref.fixture.finalPrompt.sha256,
          deliveryHash: preparation.deliveryHash,
        };
      }),
    };
  } catch (error) {
    failure = { error };
  }
  const discards = await Promise.allSettled(restores.map((r) => r.discard()));
  const leftovers = discards.filter((d): d is PromiseRejectedResult => d.status === 'rejected');
  if (failure) throw failure.error;
  if (leftovers.length)
    throw new AggregateError(
      leftovers.map((d) => d.reason),
      'Capture scratch cleanup failed',
    );
  return result!;
}
