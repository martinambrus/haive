import { z } from 'zod';
import {
  baselineDispatchSchema,
  boundedPayload,
  inspectedImageIdSchema,
  decodeLexicalCorpus,
  readLexicalSnapshot,
  type BaselineDispatch,
  assertSourceFiles,
  assertCorpusSnapshot,
} from './payloads.js';
import {
  decodePreparation,
  sourceSchema,
  legacyPreparationSchema,
  type CapturedPreparationV2,
} from './preparation-payload.js';
import { assertCapturePrompt } from './capture-invariants.js';
import { assertSafeData, canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  idSchema,
  packManifestSchema,
  type ObjectRef,
  type PackManifest,
} from '@haive/module-benchmarks/contracts';
import { assertBenchmarkUnit, IMPLEMENTATION_UNIT_STEP_ID } from './capabilities.js';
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

export const legacyEnvironmentSchema = z.strictObject({
  nodeVersion: z.string().regex(/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  platform: z.literal('linux'),
  architecture: z.enum(['x64', 'arm64']),
  build: z.string().min(1),
  cliVersion: z.string().nullable(),
  imageIdentity: z.string().min(1),
});
export const environmentSchema = legacyEnvironmentSchema.extend({
  imageIdentity: inspectedImageIdSchema,
});
export type CaptureEnvironment = z.infer<typeof environmentSchema>;
export type Fixture = PackManifest['inputs']['fixtures'][number];
export interface FixtureRef {
  packId: string;
  fixture: Fixture;
  objects: Map<string, Buffer>;
}
export interface InspectionContext {
  repositoryAnchor: string;
  sourceAnchor: string;
  /** IDs returned by the controller's actual Docker inspection, never author-provided assertions. */
  inspectedImageIds?: ReadonlySet<string>;
  /** Authored pack input objects; capture reads only the referenced lexical corpus index and snapshot. */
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
    baselineDispatch: BaselineDispatch;
    hostPathBindings: string[];
    deliveryHash: string;
    /** The unit's snapshot pack object, stored by the controller in the frozen objects. */
    retrievalSnapshot: ObjectRef;
    /** When capture follows the shared core, this is the scan used for adaptation. */
    instructionScans?: CapturedPreparationV2['instructionScans'];
  },
  ctx: InspectionContext,
): Promise<FixtureRef> {
  if (!['public-authored', 'private-authored'].includes(args.provenance))
    throw new Error('Only authored harness repositories may be captured');
  idSchema.parse(args.packId);
  idSchema.parse(args.unitId);
  const reads = frozenReadSetSchema.parse(boundedPayload(args.readSet));
  const environment = environmentSchema.parse(boundedPayload(args.environment));
  const baselineDispatch = baselineDispatchSchema.parse(boundedPayload(args.baselineDispatch));
  if (
    baselineDispatch.provider.cliVersion !== environment.cliVersion ||
    baselineDispatch.provider.rulesContent !== reads.rules.provider
  )
    throw new Error('Mixed baseline provider version/rules');
  inspectedImageIdSchema.parse(reads.runtime.image);
  if (
    reads.runtime.image !== environment.imageIdentity ||
    (reads.runtime.toolchain && reads.runtime.toolchain.imageId !== reads.runtime.image)
  )
    throw new Error('Mixed runtime image');
  if (!ctx.inspectedImageIds?.has(reads.runtime.image))
    throw new Error('Missing inspected image proof');
  assertCapturePrompt(args.adaptedPrompt, reads.runtime);
  const sourceHashes = sourceSchema.parse(boundedPayload(args.sourceHashes));
  const tree = treeSchema.parse(boundedPayload(args.treeBefore));
  assertSourceFiles(tree.files);
  if (tree.hash !== sha256(canonicalJson({ files: tree.files, directories: tree.directories })))
    throw new Error('Invalid tree fingerprint');
  const identity = {
    stepId: args.stepId,
    shape: args.shape,
    agentId: args.agentId ?? null,
    seat: args.seat ?? null,
  };
  assertBenchmarkUnit(identity, reads.detect, reads.task.round);
  const instructionScans = await scanInstructions(ctx);
  if (
    args.instructionScans &&
    canonicalJson(instructionScans) !== canonicalJson(args.instructionScans)
  )
    throw new Error('Frozen instruction scan changed during first capture');
  const objects = new Map<string, Buffer>();
  const fixture: Fixture = {
    unitId: args.unitId,
    ...identity,
    detect: putObject(objects, reads.detect),
    form: putObject(objects, reads.form),
    upstream: putObject(objects, reads.upstream),
    preparation: putObject(objects, {
      schemaVersion: 2,
      baselineDispatch,
      hostPathBindings: args.hostPathBindings,
      deliveryHash: args.deliveryHash,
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
    applyMode: args.stepId === IMPLEMENTATION_UNIT_STEP_ID ? 'isolated-once' : 'none',
    retrievalSnapshot: args.retrievalSnapshot,
  };
  const inputs = ctx.frozenObjects ?? new Map<string, Buffer>();
  const snapshot = readLexicalSnapshot(args.retrievalSnapshot, inputs);
  // The index and the unit's snapshot are controller data; copy both next to the fixture.
  for (const ref of [reads.retrieval.corpus, args.retrievalSnapshot]) {
    if (objects.has(ref.sha256)) continue;
    getObject(inputs, ref);
    objects.set(ref.sha256, Buffer.from(inputs.get(ref.sha256)!));
  }
  decodeLexicalCorpus(getObject(objects, reads.retrieval.corpus));
  assertCorpusSnapshot(snapshot, tree);
  readPreparation({ packId: args.packId, fixture, objects });
  assertUnchanged(sourceHashes, tree, await inspectInputs(ctx, Object.keys(sourceHashes)));
  return { packId: args.packId, fixture, objects };
}
/** Legacy schema remains exported for explicit S2 compatibility consumers. */
export const preparationSchema = legacyPreparationSchema;
export async function scanInstructions(
  ctx: InspectionContext,
): Promise<CapturedPreparationV2['instructionScans']> {
  const scans: CapturedPreparationV2['instructionScans'] = [];
  for (const adapter of cliAdapterRegistry.list()) {
    const rulesFileMode = adapter.rulesFileMode === 'import' ? 'import' : 'native';
    scans.push({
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
  return scans;
}
export function readPreparation(ref: FixtureRef) {
  idSchema.parse(ref.packId);
  // Use S1's fixture schema, including the shape/seat/apply vocabulary.
  const fixtureSchema = packManifestSchema.shape.inputs.shape.fixtures.element;
  fixtureSchema.parse(boundedPayload(ref.fixture));
  if (
    ref.fixture.applyMode !==
    (ref.fixture.stepId === IMPLEMENTATION_UNIT_STEP_ID ? 'isolated-once' : 'none')
  )
    throw new Error('Mixed fixture apply mode');
  promptBytes(ref, ref.fixture.sourcePrompt);
  promptBytes(ref, ref.fixture.finalPrompt);
  const result = decodePreparation(getObject(ref.objects, ref.fixture.preparation)).preparation;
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
export { createCapturedPack, appendCapturedFixture } from './assemble-pack.js';
