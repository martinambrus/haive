import type { ObjectRef, Pack } from './contracts.js';
import { parseStrictJson, sha256 } from './pack-codec.js';

export const UNCAPTURED_SOURCE_HASH = '0'.repeat(64);
// Object refs must remain content-addressable under the unchanged S1 codec/store.
// Zero bytes have this well-known digest; zero *hashes* cannot address any known bytes.
export const UNCAPTURED_OBJECT_REF: Readonly<ObjectRef> = Object.freeze({
  sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  bytes: 0,
});
const captureFields = [
  'detect',
  'form',
  'upstream',
  'preparation',
  'sourcePrompt',
  'finalPrompt',
  'environment',
] as const;

/** Pure capture gate for S2/S5 ingest, in addition to codec and later runtime/grader gates. */
export function checkPackCaptureReadiness(pack: Pack): {
  runnable: boolean;
  issues: {
    unitId: string | null;
    field: string;
    reason: 'sentinel' | 'TODO_S4b' | 'missing-object';
  }[];
} {
  const issues: ReturnType<typeof checkPackCaptureReadiness>['issues'] = [];
  const hasTodo = (value: unknown): boolean =>
    value === 'TODO_S4b' ||
    (value !== null && typeof value === 'object' && Object.values(value).some(hasTodo));
  const inspect = (unitId: string | null, field: string, ref: ObjectRef) => {
    if (
      ref.sha256 === UNCAPTURED_SOURCE_HASH ||
      ref.sha256 === UNCAPTURED_OBJECT_REF.sha256 ||
      ref.bytes === 0
    ) {
      issues.push({ unitId, field, reason: 'sentinel' });
      return;
    }
    const bytes = pack.objects.get(ref.sha256);
    if (!bytes || bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256) {
      issues.push({ unitId, field, reason: 'missing-object' });
      return;
    }
    // Prompt objects may be raw text. Only structured TODO state carries this status.
    let value: unknown;
    try {
      value = parseStrictJson(bytes);
    } catch {
      return;
    }
    if (hasTodo(value)) issues.push({ unitId, field, reason: 'TODO_S4b' });
  };
  for (const fixture of pack.manifest.inputs.fixtures) {
    if (fixture.stepSourceHash === UNCAPTURED_SOURCE_HASH)
      issues.push({ unitId: fixture.unitId, field: 'stepSourceHash', reason: 'sentinel' });
    if (hasTodo(fixture))
      issues.push({ unitId: fixture.unitId, field: 'fixture', reason: 'TODO_S4b' });
    for (const field of captureFields) inspect(fixture.unitId, field, fixture[field]);
    if (fixture.retrievalSnapshot)
      inspect(fixture.unitId, 'retrievalSnapshot', fixture.retrievalSnapshot);
    else
      issues.push({ unitId: fixture.unitId, field: 'retrievalSnapshot', reason: 'missing-object' });
  }
  for (const field of ['state', 'retrieval', 'runtime'] as const)
    inspect(null, field, pack.manifest.inputs[field]);
  return { runnable: issues.length === 0, issues };
}
