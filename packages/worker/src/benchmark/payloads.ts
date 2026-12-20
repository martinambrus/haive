import { IMMUTABLE_IMAGE_ID } from '../sandbox/toolchain-probe.js';
import { z } from 'zod';
import {
  canonicalJson,
  parseStrictJson,
  assertSafeData,
  sha256,
  PACK_LIMITS,
  type LimitOverrides,
} from '@haive/module-benchmarks/pack-codec';
import {
  hashSchema,
  idSchema,
  objectRefSchema,
  pathSchema,
  type ObjectRef,
} from '@haive/module-benchmarks/contracts';

export const CAPTURE_LIMITS = Object.freeze({
  authoringRawBytes: 32 * 1024,
  seedCanonicalBytes: 32 * 1024,
  overlayBytes: 8 * 1024,
  overlayFiles: 3,
  formCanonicalBytes: 2 * 1024,
  summaryBytes: 1024,
  planNodes: 8,
  sourceFiles: PACK_LIMITS.sourceFiles,
  sourceBytes: PACK_LIMITS.sourceBytes,
});
export type CaptureLimits = LimitOverrides &
  Partial<{ [K in keyof typeof CAPTURE_LIMITS]: number }>;
export const inspectedImageIdSchema = z
  .string()
  .regex(IMMUTABLE_IMAGE_ID, 'Invalid inspected image ID');
const document = z.record(z.string(), z.json());
export const benchmarkProviderSchema = z.strictObject({
  id: z.uuid(),
  userId: z.uuid(),
  name: z.enum([
    'claude-code',
    'codex',
    'gemini',
    'amp',
    'zai',
    'antigravity',
    'ollama',
    'muse',
    'grok',
    'openrouter',
  ]),
  model: z.string().max(256).nullable(),
  cliVersion: z.string().max(128).nullable(),
  effortLevel: z.string().max(32).nullable(),
  rulesContent: z.string(),
  authMode: z.enum(['subscription', 'api_key']),
});
export type BenchmarkProvider = z.infer<typeof benchmarkProviderSchema>;
const appServerVerdict = z.strictObject({
  status: z.enum(['supported', 'unsupported']),
  providerCliVersion: z.string().nullable(),
  binaryVersion: z.string().nullable(),
  stage: z
    .enum([
      'spawn',
      'initialize',
      'thread_start',
      'turn_start',
      'handshake_timeout',
      'steer',
      'turn_started',
      'turn_completed',
      'server_request',
      'stream',
      'notifications',
    ])
    .nullable(),
  detail: z.string().nullable(),
  source: z.enum(['probe', 'runtime']),
  at: z.iso.datetime(),
});
export const baselineDispatchSchema = z
  .strictObject({
    provider: benchmarkProviderSchema,
    effortLevel: z.string().max(32).nullable(),
    steeringRequested: z.boolean(),
    codexAppServer: z.record(z.uuid(), appServerVerdict).nullable(),
  })
  .superRefine((v, ctx) => {
    if (
      v.codexAppServer &&
      (Object.keys(v.codexAppServer).length !== 1 ||
        !Object.hasOwn(v.codexAppServer, v.provider.id))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'App-server verdict must select only the baseline provider',
      });
  });
export type BaselineDispatch = z.infer<typeof baselineDispatchSchema>;
export const toolchainSchema = z.union([
  z.null(),
  z.strictObject({ imageId: inspectedImageIdSchema, php: z.literal('absent') }),
  z.strictObject({
    imageId: inspectedImageIdSchema,
    php: z.literal('found'),
    version: z
      .string()
      .regex(/^\d{1,2}\.\d{1,2}\.\d{1,2}(?:[a-zA-Z0-9.+-]{0,24})?$/)
      .optional(),
  }),
]);
export const toolPolicySchema = z.strictObject({
  browser: z.literal(false),
  ddev: z.literal(false),
  integrations: z.tuple([]),
  customMcp: z.tuple([]),
  lsp: z.literal(false),
});
const fileSchema = objectRefSchema
  .extend({ path: pathSchema, mode: z.enum(['100644', '100755']) })
  .strict();
const gitHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const config = z.strictObject({
  terseness: z.enum(['off', 'lite', 'full', 'ultra']),
  checksInImplementation: z.boolean(),
});
const overlayFile = z.strictObject({
  path: pathSchema,
  mode: z.enum(['100644', '100755']),
  content: z.string(),
});
const unitState = z.strictObject({
  repository: z.strictObject({
    role: z.enum(['initial', 'review']),
    commit: gitHash,
    gitTree: gitHash,
    files: z.array(fileSchema),
  }),
  overlay: z.array(overlayFile),
  upstream: document,
  detect: document,
  form: document,
  config,
  spec: z.discriminatedUnion('stage', [
    z.strictObject({ stage: z.literal('absent'), body: z.null() }),
    z.strictObject({ stage: z.literal('approved'), body: z.string() }),
  ]),
  summary: z.string(),
  feedback: z.string(),
});
export const captureStateSchema = z.strictObject({
  version: z.literal('s4b-state-v1'),
  recipeVersion: z.literal(1),
  authored: z.strictObject({
    tasks: z.record(idSchema, z.strictObject({ title: z.string(), description: z.string() })),
    documents: z.record(pathSchema, z.string()),
    plan: z.array(
      z.strictObject({
        logicalId: idSchema,
        parentLogicalId: idSchema.nullable(),
        title: z.string(),
        body: z.string(),
        kind: z.enum(['component', 'task']),
        taskable: z.boolean(),
        ordinal: z.int().nonnegative(),
        target: z.boolean(),
      }),
    ),
  }),
  logicalIds: z.record(idSchema, z.uuid()),
  clock: z.iso.datetime(),
  seed: z.string().min(1),
  units: z.record(idSchema, unitState),
});
export type CaptureState = z.infer<typeof captureStateSchema>;
const sourceType = z.enum(['code', 'kb', 'runbook']);
// Repo-local production chunks have no metadata/facet columns. This cohort excludes global KB;
// a future exporter must version this projection before adding those store-specific fields.
const metadata = z.strictObject({});
/** One unit's frozen snapshot: its own pack object, addressed by the fixture's `retrievalSnapshot`. */
export const lexicalSnapshotSchema = z.strictObject({
  role: z.enum(['initial', 'review']),
  commit: gitHash,
  gitTree: gitHash,
  sourceTreeHash: hashSchema,
  files: z.array(objectRefSchema.extend({ path: pathSchema, sourceType }).strict()),
  chunks: z.array(
    z.strictObject({
      id: idSchema,
      sourcePath: pathSchema,
      sectionId: z.string(),
      chunkIndex: z.int().nonnegative(),
      sourceType,
      content: z.string(),
      chunkHash: hashSchema,
      metadata,
    }),
  ),
});
export type LexicalSnapshot = z.infer<typeof lexicalSnapshotSchema>;
/** The corpus index (`inputs.retrieval`): recipe and settings only. The snapshots are separate pack objects. */
export const lexicalCorpusSchema = z.strictObject({
  version: z.literal(2),
  recipe: z.strictObject({
    version: z.literal('s4b-lexical-v1'),
    collectorSourceHash: hashSchema,
    chunkerSourceHash: hashSchema,
    textConfig: z.enum(['haive_english_unaccent_v1', 'haive_english_verbatim_v1']),
    postgresMajor: z.literal(18),
  }),
  settings: z.strictObject({
    candidatePool: z.int().positive(),
    rrfK: z.number().positive(),
    denseFloor: z.number().min(0).max(1),
    codeDenseFloor: z.number().min(0).max(1),
    topK: z.int().positive(),
    denseWeight: z.number().nonnegative(),
    lexWeight: z.number().nonnegative(),
    runbookBoost: z.number().nonnegative(),
    lexicalOnly: z.literal(true),
    knowledgeReserve: z.int().nonnegative(),
    knowledgeReserveRatio: z.number().min(0).max(1),
    identifierSearch: z.boolean(),
    identifierCandidates: z.int().nonnegative(),
  }),
});
export type LexicalCorpus = z.infer<typeof lexicalCorpusSchema>;
export const captureRuntimeSchema = z.strictObject({
  image: inspectedImageIdSchema,
  php: z.string().min(1),
  composerLockSha256: hashSchema,
  composerPharSha256: hashSchema,
  vendorSha256: hashSchema,
  vendorBytesTracked: z.literal(false),
  installPolicy: z.strictObject({
    networkDuringSamples: z.literal(false),
    plugins: z.literal(false),
    scripts: z.literal(false),
  }),
  packages: z.array(
    z.strictObject({
      package: z.string().min(1),
      version: z.string().min(1),
      distReference: z.string().nullable(),
      sourceReference: z.string().nullable(),
      contentSha256: hashSchema,
    }),
  ),
  capture: z.strictObject({
    preparationImageId: inspectedImageIdSchema,
    verificationImageId: inspectedImageIdSchema,
    inspectedImageIds: z.array(inspectedImageIdSchema).min(1),
    toolchain: toolchainSchema,
    baselineDispatch: baselineDispatchSchema,
    toolPolicy: toolPolicySchema,
  }),
});
export type CaptureRuntime = z.infer<typeof captureRuntimeSchema>;
export const runtimePinsSchema = z.strictObject(
  (({ capture: _capture, ...pins }) => pins)(captureRuntimeSchema.shape),
);
export type RuntimePins = z.infer<typeof runtimePinsSchema>;

/** Bound the original data before Zod's recursive JSON decoder. Byte input is bounded before parsing. */
export function boundedPayload(value: unknown, limits: LimitOverrides = {}): unknown {
  const parsed = Buffer.isBuffer(value) ? parseStrictJson(value, limits) : value;
  canonicalJson(parsed, limits);
  assertSafeData(parsed);
  return parsed;
}
function budgets(overrides: CaptureLimits) {
  const result = { ...CAPTURE_LIMITS, ...overrides };
  if (Object.values(result).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid capture limits');
  return result;
}
export function assertSourceFiles(files: z.infer<typeof fileSchema>[], limits: CaptureLimits = {}) {
  const cap = budgets(limits);
  if (files.length > cap.sourceFiles || files.reduce((n, f) => n + f.bytes, 0) > cap.sourceBytes)
    throw new Error('Assembled source limit');
  // Match S1's path collision rules, including directory aliases and file/directory conflicts.
  const nodes = new Map<string, { spelling: string; directory: boolean }>();
  for (const f of files) {
    pathSchema.parse(f.path);
    const parts = f.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const spelling = parts.slice(0, i).join('/');
      const folded = spelling
        .normalize('NFC')
        .replaceAll('\u1e9e', 'ss')
        .toUpperCase()
        .toLowerCase()
        .normalize('NFC');
      const directory = i < parts.length;
      const prior = nodes.get(folded);
      if (prior && (!prior.directory || !directory || prior.spelling !== spelling))
        throw new Error('Colliding capture paths');
      nodes.set(folded, { spelling, directory });
    }
  }
}
export function decodeCaptureState(value: unknown, limits: CaptureLimits = {}): CaptureState {
  const cap = budgets(limits);
  const input = boundedPayload(value, limits);
  const object = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  const budgetJson = (v: unknown, jsonBytes: number, label: string) => {
    try {
      canonicalJson(v, { ...limits, jsonBytes });
    } catch {
      throw new Error(`Authored ${label} limit`);
    }
  };
  if (object(input)) {
    if (input.authored !== undefined)
      budgetJson(input.authored, cap.seedCanonicalBytes, 'seed byte');
    if (
      object(input.authored) &&
      Array.isArray(input.authored.plan) &&
      input.authored.plan.length > cap.planNodes
    )
      throw new Error('Seed plan node limit');
    if (object(input.units))
      for (const unit of Object.values(input.units))
        if (object(unit)) {
          if (
            Array.isArray(unit.overlay) &&
            (unit.overlay.length > cap.overlayFiles ||
              unit.overlay.reduce(
                (n, f: unknown) =>
                  n +
                  (object(f) && typeof f.content === 'string' ? Buffer.byteLength(f.content) : 0),
                0,
              ) > cap.overlayBytes)
          )
            throw new Error('Authored overlay limit');
          if (unit.form !== undefined) budgetJson(unit.form, cap.formCanonicalBytes, 'form');
          if (
            (typeof unit.summary === 'string' ? Buffer.byteLength(unit.summary) : 0) +
              (typeof unit.feedback === 'string' ? Buffer.byteLength(unit.feedback) : 0) >
            cap.summaryBytes
          )
            throw new Error('Authored summary/feedback limit');
        }
  }
  const s = captureStateSchema.parse(input);
  if (!Object.keys(s.units).length) throw new Error('Missing capture units');
  const nodes = s.authored.plan;
  if (nodes.length) {
    const ids = new Set(nodes.map((n) => n.logicalId));
    const targets = nodes.filter((n) => n.target);
    if (
      ids.size !== nodes.length ||
      targets.length !== 1 ||
      nodes.some(
        (n) =>
          !Object.hasOwn(s.logicalIds, n.logicalId) ||
          n.parentLogicalId === n.logicalId ||
          (n.parentLogicalId !== null &&
            (!ids.has(n.parentLogicalId) || n.parentLogicalId === targets[0]!.logicalId)),
      )
    )
      throw new Error('Invalid authored seed plan/target');
    for (const node of nodes) {
      const visited = new Set<string>();
      let current: typeof node | undefined = node;
      while (current) {
        if (visited.has(current.logicalId)) throw new Error('Cyclic authored seed plan');
        visited.add(current.logicalId);
        current = nodes.find((n) => n.logicalId === current!.parentLogicalId);
      }
    }
  }
  for (const unit of Object.values(s.units)) {
    assertSourceFiles(unit.repository.files, limits);
    assertSourceFiles(
      unit.overlay.map((f) => ({
        ...f,
        bytes: Buffer.byteLength(f.content),
        sha256: sha256(f.content),
      })),
      limits,
    );
  }
  return s;
}
export function decodeLexicalCorpus(value: unknown, limits: LimitOverrides = {}): LexicalCorpus {
  return lexicalCorpusSchema.parse(boundedPayload(value, limits));
}
export function decodeLexicalSnapshot(
  value: unknown,
  limits: LimitOverrides = {},
): LexicalSnapshot {
  const snapshot = lexicalSnapshotSchema.parse(boundedPayload(value, limits));
  const files = new Map(snapshot.files.map((f) => [f.path, f]));
  if (files.size !== snapshot.files.length) throw new Error('Duplicate corpus source');
  if (
    new Set(snapshot.chunks.map((ch) => ch.id)).size !== snapshot.chunks.length ||
    new Set(
      snapshot.chunks.map((ch) => canonicalJson([ch.sourcePath, ch.sectionId, ch.chunkIndex])),
    ).size !== snapshot.chunks.length
  )
    throw new Error('Duplicate corpus chunk');
  assertSourceFiles(
    snapshot.files.map((f) => ({ ...f, mode: '100644' })),
    limits,
  );
  if (
    snapshot.files.some(
      (f) => f.bytes > 0 && !snapshot.chunks.some((ch) => ch.sourcePath === f.path),
    )
  )
    throw new Error('Missing corpus source chunks');
  for (const chunk of snapshot.chunks) {
    if (chunk.chunkHash !== sha256(chunk.content)) throw new Error('Corrupt corpus chunk hash');
    if (files.get(chunk.sourcePath)?.sourceType !== chunk.sourceType)
      throw new Error('Missing/mixed corpus source');
  }
  return snapshot;
}
/** The unit's snapshot through the fixture's own ref: an absent ref or object and a wrong shape are refused. */
export function readLexicalSnapshot(
  ref: ObjectRef | undefined,
  objects: ReadonlyMap<string, Buffer>,
  limits: LimitOverrides = {},
): LexicalSnapshot {
  if (!ref) throw new Error('Missing corpus snapshot ref');
  const data = objects.get(ref.sha256);
  if (!data || data.length !== ref.bytes || sha256(data) !== ref.sha256)
    throw new Error('Missing/corrupt corpus snapshot object');
  return decodeLexicalSnapshot(data, limits);
}
export function decodeCaptureRuntime(value: unknown, limits: LimitOverrides = {}): CaptureRuntime {
  const r = captureRuntimeSchema.parse(boundedPayload(value, limits));
  const proof = r.capture;
  if (new Set(r.packages.map((p) => p.package)).size !== r.packages.length)
    throw new Error('Duplicate runtime package');
  if (
    new Set(proof.inspectedImageIds).size !== proof.inspectedImageIds.length ||
    !proof.inspectedImageIds.includes(proof.preparationImageId) ||
    !proof.inspectedImageIds.includes(r.image) ||
    proof.verificationImageId !== r.image ||
    (proof.toolchain && proof.toolchain.imageId !== proof.preparationImageId)
  )
    throw new Error('Missing/mixed inspected image proof');
  return r;
}

/** Bind the unit's snapshot to the verified checkout. */
export function assertCorpusSnapshot(
  snapshot: LexicalSnapshot,
  tree: { hash: string; files: { path: string; sha256: string; bytes: number }[] },
) {
  const files = new Map(tree.files.map((f) => [f.path, f]));
  if (
    snapshot.sourceTreeHash !== tree.hash ||
    snapshot.files.some((f) => {
      const source = files.get(f.path);
      return !source || source.sha256 !== f.sha256 || source.bytes !== f.bytes;
    })
  )
    throw new Error('Mixed/missing corpus snapshot or source');
  return snapshot;
}
