import { FIX_LOOP_TARGET_STEP_ID } from '@haive/shared/modularity';
import { z } from 'zod';
import {
  assertSafeData,
  canonicalJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import {
  hashSchema,
  idSchema,
  packManifestSchema,
  type ObjectRef,
  type Pack,
  type PackManifest,
} from '@haive/module-benchmarks/contracts';
import { assertBenchmarkUnit } from './capabilities.js';
import { instructionsNameAgentPath } from '../orchestrator/agent-isolation.js';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import {
  frozenReadSetSchema,
  getObject,
  inspectSources,
  inspectTree,
  putObject,
  treeSchema,
  type FrozenReadSet,
  type SourceHashes,
  type TreeSnapshot,
} from './manifest-inputs.js';

export const environmentSchema = z.strictObject({
  nodeVersion: z.string().regex(/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  platform: z.literal('linux'),
  architecture: z.enum(['x64', 'arm64']),
  build: z.string().min(1),
  cliVersion: z.string().nullable(),
  imageIdentity: z.string().min(1),
});
export type CaptureEnvironment = z.infer<typeof environmentSchema>;
const sourceSchema = z.record(z.string(), hashSchema).refine((v) => Object.keys(v).length > 0);
export type Fixture = PackManifest['inputs']['fixtures'][number];
export interface FixtureRef {
  packId: string;
  fixture: Fixture;
  objects: Map<string, Buffer>;
}
export interface InspectionContext {
  repositoryAnchor: string;
  sourceAnchor: string;
  /** Authored pack input objects; capture reads only the referenced lexical corpus. */
  frozenObjects?: ReadonlyMap<string, Buffer>;
  /** Deterministic I/O seam; production callers omit it. No model or live-store capability. */
  inspect?: (
    sourceNames: readonly string[],
  ) => Promise<{ sourceHashes: SourceHashes; tree: TreeSnapshot }>;
}
export async function inspectInputs(ctx: InspectionContext, names: readonly string[]) {
  return ctx.inspect
    ? ctx.inspect(names)
    : {
        sourceHashes: await inspectSources(ctx.sourceAnchor, names),
        tree: await inspectTree(ctx.repositoryAnchor),
      };
}
export function assertUnchanged(
  expectedSources: SourceHashes,
  tree: TreeSnapshot,
  actual: Awaited<ReturnType<typeof inspectInputs>>,
) {
  if (
    canonicalJson(expectedSources) !== canonicalJson(actual.sourceHashes) ||
    canonicalJson(tree) !== canonicalJson(actual.tree)
  )
    throw new Error('Moving source tree refused');
}
function promptObject(objects: Map<string, Buffer>, prompt: string): ObjectRef {
  assertSafeData(prompt);
  const data = Buffer.from(prompt);
  const ref = { sha256: sha256(data), bytes: data.length };
  objects.set(ref.sha256, data);
  return ref;
}
export function promptBytes(ref: FixtureRef, object: ObjectRef): string {
  const data = ref.objects.get(object.sha256);
  if (!data || data.length !== object.bytes || sha256(data) !== object.sha256)
    throw new Error('Missing/corrupt prompt object');
  const value = data.toString('utf8');
  if (!Buffer.from(value).equals(data)) throw new Error('Invalid prompt encoding');
  assertSafeData(value);
  return value;
}

/** Called after normal preparation and adaptation, before the one selected enqueue. No SQL writes. */
export async function capturePreparedDispatch(
  args: {
    packId: string;
    provenance: 'public-authored' | 'private-authored';
    stepId: string;
    unitId: string;
    shape: 'llm' | 'mining';
    agentId?: string | null;
    seat?: string | null;
    readSet: FrozenReadSet;
    sourcePrompt: string;
    adaptedPrompt: string;
    sourceHashes: SourceHashes;
    treeBefore: TreeSnapshot;
    environment: CaptureEnvironment;
  },
  ctx: InspectionContext,
): Promise<FixtureRef> {
  if (!['public-authored', 'private-authored'].includes(args.provenance))
    throw new Error('Only authored harness repositories may be captured');
  idSchema.parse(args.packId);
  idSchema.parse(args.unitId);
  const reads = frozenReadSetSchema.parse(args.readSet);
  const environment = environmentSchema.parse(args.environment);
  const sourceHashes = sourceSchema.parse(args.sourceHashes);
  const tree = treeSchema.parse(args.treeBefore);
  if (tree.hash !== sha256(canonicalJson({ files: tree.files, directories: tree.directories })))
    throw new Error('Invalid tree fingerprint');
  const identity = {
    stepId: args.stepId,
    shape: args.shape,
    agentId: args.agentId ?? null,
    seat: args.seat ?? null,
  };
  assertBenchmarkUnit(identity, reads.detect, reads.task.round);
  // Rules can import excluded git metadata, so tree hashes alone cannot freeze
  // the scan. Keep only verdicts, for every adapter a comparison cell may select.
  const instructionScans = [];
  for (const adapter of cliAdapterRegistry.list()) {
    const rulesFileMode = adapter.rulesFileMode === 'import' ? 'import' : 'native';
    instructionScans.push({
      provider: adapter.providerName,
      rulesFile: adapter.rulesFile,
      rulesFileMode,
      namesAgentPath: await instructionsNameAgentPath({
        workerTree: ctx.repositoryAnchor,
        rulesFile: adapter.rulesFile,
        rulesFileMode,
      }),
    });
  }
  const objects = new Map<string, Buffer>();
  const fixture: Fixture = {
    unitId: args.unitId,
    ...identity,
    detect: putObject(objects, reads.detect),
    form: putObject(objects, reads.form),
    upstream: putObject(objects, reads.upstream),
    preparation: putObject(objects, {
      readSet: reads,
      instructionScans,
      sourceHashes,
      treeBefore: tree,
      provenance: args.provenance,
    }),
    sourcePrompt: promptObject(objects, args.sourcePrompt),
    finalPrompt: promptObject(objects, args.adaptedPrompt),
    stepSourceHash: sha256(canonicalJson(sourceHashes)),
    environment: putObject(objects, environment),
    applyMode: args.stepId === FIX_LOOP_TARGET_STEP_ID ? 'isolated-once' : 'none',
  };
  if (!objects.has(reads.retrieval.corpus.sha256)) {
    const inputs = ctx.frozenObjects ?? new Map<string, Buffer>();
    getObject(inputs, reads.retrieval.corpus);
    objects.set(
      reads.retrieval.corpus.sha256,
      Buffer.from(inputs.get(reads.retrieval.corpus.sha256)!),
    );
  }
  getObject(objects, reads.retrieval.corpus);
  assertUnchanged(sourceHashes, tree, await inspectInputs(ctx, Object.keys(sourceHashes)));
  return { packId: args.packId, fixture, objects };
}
export const preparationSchema = z.strictObject({
  readSet: frozenReadSetSchema,
  instructionScans: z.array(
    z.strictObject({
      provider: z.string().min(1),
      rulesFile: z.string().min(1),
      rulesFileMode: z.enum(['import', 'native']),
      namesAgentPath: z.boolean(),
    }),
  ),
  sourceHashes: sourceSchema,
  treeBefore: treeSchema,
  provenance: z.enum(['public-authored', 'private-authored']),
});
export function readPreparation(ref: FixtureRef) {
  idSchema.parse(ref.packId);
  // Use S1's fixture schema, including the shape/seat/apply vocabulary.
  const fixtureSchema = packManifestSchema.shape.inputs.shape.fixtures.element;
  fixtureSchema.parse(ref.fixture);
  if (
    ref.fixture.applyMode !==
    (ref.fixture.stepId === FIX_LOOP_TARGET_STEP_ID ? 'isolated-once' : 'none')
  )
    throw new Error('Mixed fixture apply mode');
  promptBytes(ref, ref.fixture.sourcePrompt);
  promptBytes(ref, ref.fixture.finalPrompt);
  const result = preparationSchema.parse(getObject(ref.objects, ref.fixture.preparation));
  for (const [object, value] of [
    [ref.fixture.detect, result.readSet.detect],
    [ref.fixture.form, result.readSet.form],
    [ref.fixture.upstream, result.readSet.upstream],
  ] as const) {
    if (canonicalJson(getObject(ref.objects, object)) !== canonicalJson(value))
      throw new Error('Mixed frozen fixture inputs');
  }
  if (ref.fixture.stepSourceHash !== sha256(canonicalJson(result.sourceHashes)))
    throw new Error('Mixed step source fingerprint');
  return result;
}
/** Assemble the first fixture without requiring an already-runnable seed pack. */
export function createCapturedPack(
  body: Omit<PackManifest, 'inputHash' | 'keyHash' | 'inputs'> & {
    inputs: Omit<PackManifest['inputs'], 'fixtures'>;
  },
  objects: ReadonlyMap<string, Buffer>,
  ref: FixtureRef,
): Pack {
  const preparation = readPreparation(ref);
  if (
    body.packId !== ref.packId ||
    body.provenance !== preparation.provenance ||
    canonicalJson(body.inputs.files) !== canonicalJson(preparation.treeBefore.files) ||
    canonicalJson(body.inputs.retrieval) !== canonicalJson(preparation.readSet.retrieval.corpus)
  )
    throw new Error('Authored pack identity/checkout mismatch');
  const manifest = sealManifest({ ...body, inputs: { ...body.inputs, fixtures: [ref.fixture] } });
  return validatePack({ manifest, objects: new Map([...objects, ...ref.objects]) });
}
/** S1 owns transport validation. Fixture publication never opens the module database. */
export function appendCapturedFixture(pack: Pack, ref: FixtureRef): Pack {
  validatePack(pack);
  if (
    pack.manifest.packId !== ref.packId ||
    !['public-authored', 'private-authored'].includes(pack.manifest.provenance)
  )
    throw new Error('Authored pack identity mismatch');
  const preparation = readPreparation(ref);
  if (
    preparation.provenance !== pack.manifest.provenance ||
    canonicalJson(pack.manifest.inputs.files) !== canonicalJson(preparation.treeBefore.files) ||
    canonicalJson(pack.manifest.inputs.retrieval) !==
      canonicalJson(preparation.readSet.retrieval.corpus)
  )
    throw new Error('Pack checkout differs from captured checkout');
  const manifest = sealManifest({
    ...pack.manifest,
    inputs: { ...pack.manifest.inputs, fixtures: [...pack.manifest.inputs.fixtures, ref.fixture] },
  });
  return validatePack({ manifest, objects: new Map([...pack.objects, ...ref.objects]) });
}
