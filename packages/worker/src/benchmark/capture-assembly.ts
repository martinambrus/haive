import { sealManifest, type LimitOverrides } from '@haive/module-benchmarks/pack-codec';
import type { ObjectRef, Pack } from '@haive/module-benchmarks/contracts';
import { replaceCapturedFixtures, type SelectedTreeContext } from './assemble-pack.js';
import { CAPTURE_UNIT_IDS, type CaptureUnitId, type LoadedAuthoring } from './authored-inputs.js';
import { readPreparation, type FixtureRef } from './capture.js';
import { putObject, type TreeSnapshot } from './manifest-inputs.js';
import {
  decodeCaptureRuntime,
  decodeCaptureState,
  decodeLexicalCorpus,
  decodeLexicalSnapshot,
  type CaptureRuntime,
  type CaptureState,
  type LexicalCorpus,
  type LexicalSnapshot,
} from './payloads.js';
import { restoreSelectedUnit, selectAuthoredUnit } from './restore-unit.js';

type RestoreScratch = Parameters<typeof restoreSelectedUnit>[1];

export interface CapturedUnit {
  unitId: CaptureUnitId;
  ref: FixtureRef;
  repository: {
    role: 'initial' | 'review';
    commit: string;
    gitTree: string;
    files: TreeSnapshot['files'];
  };
}

/** The read-set groups come from each unit's own frozen preparation, never recomputed. */
export function buildCaptureState(
  authored: LoadedAuthoring,
  captured: readonly CapturedUnit[],
): CaptureState {
  const expected = Object.keys(authored.units).sort();
  const seen = captured.map((c) => c.unitId);
  if (
    new Set(seen).size !== seen.length ||
    seen.length !== expected.length ||
    [...seen].sort().some((id, i) => id !== expected[i]) ||
    seen.some((id) => !CAPTURE_UNIT_IDS.includes(id))
  )
    throw new Error('Captured units differ from the authored units');
  const units: CaptureState['units'] = {};
  for (const { unitId, ref, repository } of captured) {
    const unit = authored.units[unitId];
    if (repository.role !== unit.role) throw new Error('Captured repository role differs');
    if (ref.fixture.unitId !== unitId) throw new Error('Captured fixture is for another unit');
    const reads = readPreparation(ref).readSet;
    units[unitId] = {
      repository,
      overlay: unit.overlay,
      upstream: reads.upstream,
      detect: reads.detect,
      form: reads.form,
      config: reads.config,
      spec: unit.spec,
      summary: unit.summary,
      feedback: unit.feedback,
    };
  }
  return decodeCaptureState({
    version: 's4b-state-v1',
    recipeVersion: 1,
    authored: {
      tasks: Object.fromEntries(
        Object.entries(authored.tasks).map(([id, t]) => [
          id,
          { title: t.title, description: t.description },
        ]),
      ),
      documents: authored.documents,
      plan: authored.plan,
    },
    logicalIds: authored.logicalIds,
    clock: authored.clock,
    seed: authored.seed,
    units,
  });
}

/** Every read set carries the catalog ref, so it is stored before the first unit is captured. */
export function putCatalog(objects: Map<string, Buffer>, corpus: LexicalCorpus): ObjectRef {
  return putObject(objects, decodeLexicalCorpus(corpus));
}

/** One content-addressed object per snapshot, so units with equal snapshots share it. */
export function putSnapshot(
  objects: Map<string, Buffer>,
  snapshot: LexicalSnapshot,
  limits?: LimitOverrides,
): ObjectRef {
  return putObject(objects, decodeLexicalSnapshot(snapshot, limits));
}

/** `replaceCapturedFixtures` stays the verifier: this only points the pack at the new objects. */
export async function assembleCapturePack(args: {
  pack: Pack;
  state: CaptureState;
  corpus: LexicalCorpus;
  runtime: CaptureRuntime;
  refs: readonly FixtureRef[];
  ctx: SelectedTreeContext;
}): Promise<Pack> {
  const { pack, refs, ctx } = args;
  const state = decodeCaptureState(args.state, ctx.limits);
  const corpus = decodeLexicalCorpus(args.corpus, ctx.limits);
  const runtime = decodeCaptureRuntime(args.runtime, ctx.limits);
  const slots = pack.manifest.inputs.fixtures.map((f) => f.unitId).sort();
  const stateUnits = Object.keys(state.units).sort();
  if (
    stateUnits.length !== slots.length ||
    stateUnits.some((id, i) => id !== slots[i]) ||
    refs.length !== slots.length ||
    new Set(refs.map((r) => r.fixture.unitId)).size !== refs.length ||
    refs.some((r) => !slots.includes(r.fixture.unitId))
  )
    throw new Error('Capture state/refs differ from the pack units');
  const objects = new Map(pack.objects);
  const manifest = sealManifest({
    ...pack.manifest,
    inputs: {
      ...pack.manifest.inputs,
      state: putObject(objects, state),
      retrieval: putObject(objects, corpus),
      runtime: putObject(objects, runtime),
    },
  });
  const referenced = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('sha256' in value && 'bytes' in value) referenced.add(String(value.sha256));
    else Object.values(value).forEach(visit);
  };
  visit(manifest);
  for (const hash of objects.keys()) if (!referenced.has(hash)) objects.delete(hash);
  return replaceCapturedFixtures({ manifest, objects }, refs, ctx);
}

/** Restores the selected bundle with no overlay into `verify-<unitId>` and always discards it. */
export function selectedTreeVerifier(
  pack: Pack,
  authored: LoadedAuthoring,
  scratch: { parentAnchor: string; limits?: RestoreScratch['limits'] },
): SelectedTreeContext['verifySelectedTree'] {
  return async (bundle, unitId) => {
    const {
      bundle: _owned,
      overlay: _overlay,
      ...selected
    } = selectAuthoredUnit(pack, authored, unitId as CaptureUnitId);
    const restored = await restoreSelectedUnit(bundle, {
      ...scratch,
      ...selected,
      directory: `verify-${unitId}`,
      overlay: [],
    });
    try {
      return { ...restored.selected, commit: restored.commit, gitTree: restored.gitTree };
    } finally {
      await restored.discard();
    }
  };
}
