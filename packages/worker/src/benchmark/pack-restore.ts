import { randomUUID } from 'node:crypto';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { selectContestantBundle } from '@haive/module-benchmarks/contestant-bundle';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { getObject } from './manifest-inputs.js';
import { decodeCaptureState } from './payloads.js';
import { ReplayRefusal, type ReplayDeps } from './replay.js';
import { restoreSelectedUnit } from './restore-unit.js';
import { snapshotFromFiles } from './tree-snapshot.js';

const refuse = (): never => {
  throw new ReplayRefusal('restore_unavailable');
};

/**
 * The base tree of a unit rebuilt from the pack's key-free state and its initial bundle alone.
 * The view holds only those two objects, so the review branch of the bundle selector cannot
 * reach a key object.
 */
export const restoreBaseFromPack: ReplayDeps['restoreBase'] = async (
  pack,
  unitId,
  scratchParent,
) => {
  try {
    const { manifest } = pack;
    const objects = new Map<string, Buffer>();
    for (const ref of [manifest.inputs.state, manifest.repository.bundleObject]) {
      const data = pack.objects.get(ref.sha256);
      if (data) objects.set(ref.sha256, data);
    }
    const view: Pack = { manifest, objects };
    const state = decodeCaptureState(getObject(objects, manifest.inputs.state));
    if (!Object.hasOwn(state.units, unitId)) return refuse();
    const unit = state.units[unitId]!;
    if (unit.repository.role !== 'initial') return refuse();
    const reviews = Object.values(state.units).filter((u) => u.repository.role === 'review');
    if (reviews.length !== 1) return refuse();
    const bundle = selectContestantBundle(view, unitId);
    if (
      bundle.commit !== unit.repository.commit ||
      unit.repository.gitTree !== manifest.repository.tree
    )
      return refuse();
    const directory = `replay-${randomUUID()}`;
    const restored = await restoreSelectedUnit(bundle, {
      parentAnchor: scratchParent,
      directory,
      gitTree: unit.repository.gitTree,
      forbiddenCommit: reviews[0]!.repository.commit,
      overlay: unit.overlay,
    });
    if (
      canonicalJson(restored.selected) !== canonicalJson(snapshotFromFiles(manifest.inputs.files))
    ) {
      await restored.discard();
      return refuse();
    }
    return { anchor: restored.repositoryAnchor, directory, release: restored.discard };
  } catch (err) {
    if (err instanceof ReplayRefusal) throw err;
    throw new ReplayRefusal('restore_unavailable');
  }
};
