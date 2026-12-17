import {
  canonicalJson,
  sealManifest,
  validatePack,
  sha256,
} from '@haive/module-benchmarks/pack-codec';
import type { Pack, PackManifest } from '@haive/module-benchmarks/contracts';
import { selectContestantBundle } from '@haive/module-benchmarks/contestant-bundle';
import { checkPackCaptureReadiness } from '@haive/module-benchmarks/pack-admission';
import { readPreparation, type FixtureRef, environmentSchema } from './capture.js';
import { getObject, treeSchema, type TreeSnapshot } from './manifest-inputs.js';
import {
  assertSourceFiles,
  decodeCaptureState,
  decodeCaptureRuntime,
  decodeLexicalCorpus,
  type CaptureLimits,
} from './payloads.js';

export interface SelectedTreeContext {
  /** Trusted controller seam: inspect THIS selected offline bundle's commit/tree/files.
   * T2 supplies descriptor-safe Git restoration; no author-provided inventory may implement it. */
  verifySelectedTree(
    bundle: ReturnType<typeof selectContestantBundle>,
    unitId: string,
  ): Promise<TreeSnapshot & { commit: string; gitTree: string }>;
  limits?: CaptureLimits;
}
export function snapshotFromFiles(files: TreeSnapshot['files']): TreeSnapshot {
  const directories = new Set<string>();
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
  }
  // inspectTree walks each sorted directory before moving to its next sibling. A flat
  // lexical sort puts a.txt before a/child, reversing that descriptor traversal.
  const compare = (a: string, b: string) => {
    const left = a.split('/');
    const right = b.split('/');
    for (let i = 0; i < Math.min(left.length, right.length); i++)
      if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
    return left.length - right.length;
  };
  const body = {
    files: [...files].sort((a, b) => compare(a.path, b.path)),
    directories: [...directories].sort(compare),
  };
  return { ...body, hash: sha256(canonicalJson(body)) };
}
/** Keep exactly S1's manifest-referenced objects; superseded capture bytes are not transport. */
function assemble(manifest: PackManifest, objects: ReadonlyMap<string, Buffer>): Pack {
  const hashes = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('sha256' in value && 'bytes' in value) hashes.add(String(value.sha256));
    else Object.values(value).forEach(visit);
  };
  visit(manifest);
  return validatePack({
    manifest,
    objects: new Map([...objects].filter(([hash]) => hashes.has(hash))),
  });
}
/** A unit ID selects an existing dispatch slot, whose identity cannot change on recapture. */
function assertReplacementSlot(pack: Pack, ref: FixtureRef) {
  const slot = pack.manifest.inputs.fixtures.find((f) => f.unitId === ref.fixture.unitId);
  if (!slot) return;
  for (const field of ['stepId', 'shape', 'agentId', 'seat'] as const)
    if (slot[field] !== ref.fixture[field])
      throw new Error(`Captured replacement slot ${field} mismatch`);
}
async function verifyCapturedUnit(pack: Pack, ref: FixtureRef, ctx?: SelectedTreeContext) {
  const preparation = readPreparation(ref);
  if (
    pack.manifest.packId !== ref.packId ||
    pack.manifest.provenance !== preparation.provenance ||
    canonicalJson(pack.manifest.inputs.retrieval) !==
      canonicalJson(preparation.readSet.retrieval.corpus)
  )
    throw new Error('Authored pack identity/corpus mismatch');
  if (preparation.schemaVersion !== 2) {
    if (canonicalJson(pack.manifest.inputs.files) !== canonicalJson(preparation.treeBefore.files))
      throw new Error('Pack checkout differs from captured checkout');
    return;
  }
  if (!ctx) throw new Error('V2 capture requires a selected bundle tree verifier');
  const state = decodeCaptureState(getObject(pack.objects, pack.manifest.inputs.state), ctx.limits);
  const corpus = decodeLexicalCorpus(
    getObject(pack.objects, pack.manifest.inputs.retrieval),
    ctx.limits,
  );
  const runtime = decodeCaptureRuntime(
    getObject(pack.objects, pack.manifest.inputs.runtime),
    ctx.limits,
  );
  const unit = state.units[ref.fixture.unitId];
  if (!unit) throw new Error('Missing selected unit state');
  const selected = selectContestantBundle(pack, ref.fixture.unitId);
  const verified = await ctx.verifySelectedTree(selected, ref.fixture.unitId);
  const tree = treeSchema.parse(verifiedTree(verified));
  const expectedRole = selected.ref === 'refs/tags/review' ? 'review' : 'initial';
  if (
    unit.repository.role !== expectedRole ||
    unit.repository.commit !== selected.commit ||
    verified.commit !== selected.commit ||
    verified.gitTree !== unit.repository.gitTree ||
    (expectedRole === 'initial' && verified.gitTree !== pack.manifest.repository.tree) ||
    canonicalJson(tree) !== canonicalJson(snapshotFromFiles(unit.repository.files))
  )
    throw new Error('Wrong selected bundle tree/identity');
  if (
    expectedRole === 'initial' &&
    canonicalJson(tree.files) !== canonicalJson(snapshotFromFiles(pack.manifest.inputs.files).files)
  )
    throw new Error('Base manifest differs from selected initial tree');
  const files = new Map(tree.files.map((f) => [f.path, f]));
  for (const f of unit.overlay)
    files.set(f.path, {
      path: f.path,
      mode: f.mode,
      sha256: sha256(f.content),
      bytes: Buffer.byteLength(f.content),
    });
  const expected = snapshotFromFiles([...files.values()]);
  assertSourceFiles(expected.files, ctx.limits);
  if (canonicalJson(expected) !== canonicalJson(preparation.treeBefore))
    throw new Error('Captured unit tree differs from selected bundle plus overlay');
  const reads = preparation.readSet;
  for (const group of ['detect', 'form', 'upstream', 'config'] as const)
    if (canonicalJson(reads[group]) !== canonicalJson(unit[group]))
      throw new Error('Mixed selected unit projection');
  if (reads.seeds.clock !== state.clock || reads.seeds.seed !== state.seed)
    throw new Error('Mixed selected unit seeds');
  const snapshotId = reads.retrieval.settings.snapshotId;
  const snapshot = typeof snapshotId === 'string' ? corpus.snapshots[snapshotId] : undefined;
  if (
    !snapshot ||
    snapshot.role !== expectedRole ||
    snapshot.commit !== selected.commit ||
    snapshot.gitTree !== verified.gitTree ||
    snapshot.sourceTreeHash !== expected.hash ||
    snapshot.files.some((f) => {
      const source = files.get(f.path);
      return !source || source.sha256 !== f.sha256 || source.bytes !== f.bytes;
    })
  )
    throw new Error('Mixed/missing selected corpus snapshot');
  const environment = environmentSchema.parse(getObject(ref.objects, ref.fixture.environment));
  if (
    reads.runtime.image !== runtime.capture.preparationImageId ||
    environment.imageIdentity !== reads.runtime.image ||
    canonicalJson(reads.runtime.toolchain) !== canonicalJson(runtime.capture.toolchain) ||
    canonicalJson(preparation.baselineDispatch) !== canonicalJson(runtime.capture.baselineDispatch)
  )
    throw new Error('Mixed capture runtime/baseline proof');
}
function verifiedTree({ files, directories, hash }: TreeSnapshot): TreeSnapshot {
  return { files, directories, hash };
}

/** A complete new capture replaces each existing slot exactly once, in the source pack's order. */
export async function replaceCapturedFixtures(
  pack: Pack,
  refs: readonly FixtureRef[],
  ctx: SelectedTreeContext,
): Promise<Pack> {
  validatePack(pack);
  const byId = new Map(refs.map((ref) => [ref.fixture.unitId, ref]));
  if (
    byId.size !== refs.length ||
    refs.length !== pack.manifest.inputs.fixtures.length ||
    pack.manifest.inputs.fixtures.some((f) => !byId.has(f.unitId))
  )
    throw new Error('Missing/duplicate captured replacement');
  for (const ref of refs) {
    assertReplacementSlot(pack, ref);
    if (readPreparation(ref).schemaVersion !== 2)
      throw new Error('Legacy replacement requires recapture as v2');
    await verifyCapturedUnit(pack, ref, ctx);
  }
  const manifest = sealManifest({
    ...pack.manifest,
    inputs: {
      ...pack.manifest.inputs,
      fixtures: pack.manifest.inputs.fixtures.map((f) => byId.get(f.unitId)!.fixture),
    },
  });
  const objects = new Map(pack.objects);
  for (const ref of refs) for (const [hash, bytes] of ref.objects) objects.set(hash, bytes);
  const result = assemble(manifest, objects);
  if (!checkPackCaptureReadiness(result).runnable)
    throw new Error('Captured replacement is not capture-ready');
  return result;
}
/** Assemble a first fixture. V2 additionally requires selected-bundle/overlay verification. */
export async function createCapturedPack(
  body: Omit<PackManifest, 'inputHash' | 'keyHash' | 'inputs'> & {
    inputs: Omit<PackManifest['inputs'], 'fixtures'>;
  },
  objects: ReadonlyMap<string, Buffer>,
  ref: FixtureRef,
  ctx?: SelectedTreeContext,
): Promise<Pack> {
  const manifest = sealManifest({ ...body, inputs: { ...body.inputs, fixtures: [ref.fixture] } });
  const pack = { manifest, objects: new Map([...objects, ...ref.objects]) };
  await verifyCapturedUnit(pack, ref, ctx);
  return assemble(manifest, pack.objects);
}
/**
 * Retained S2 helper: replaces a matching unit ID in place or appends a new unit; never
 * accumulates duplicate captures.
 */
export async function appendCapturedFixture(
  pack: Pack,
  ref: FixtureRef,
  ctx?: SelectedTreeContext,
): Promise<Pack> {
  validatePack(pack);
  assertReplacementSlot(pack, ref);
  const found = pack.manifest.inputs.fixtures.some((f) => f.unitId === ref.fixture.unitId);
  const fixtures = found
    ? pack.manifest.inputs.fixtures.map((f) => (f.unitId === ref.fixture.unitId ? ref.fixture : f))
    : [...pack.manifest.inputs.fixtures, ref.fixture];
  const manifest = sealManifest({
    ...pack.manifest,
    inputs: { ...pack.manifest.inputs, fixtures },
  });
  const objects = new Map([...pack.objects, ...ref.objects]);
  // Verify against the prospective manifest: bundle selection resolves the unit's slot, which
  // a new unit has only once it is listed.
  await verifyCapturedUnit({ manifest, objects }, ref, ctx);
  return assemble(manifest, objects);
}
