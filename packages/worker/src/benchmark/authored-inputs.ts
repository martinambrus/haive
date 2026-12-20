import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import { decodeUtf8Strict } from '@haive/shared/fs-safe';
import {
  idSchema,
  pathSchema,
  type Pack,
  type ObjectRef,
} from '@haive/module-benchmarks/contracts';
import { canonicalJson, parseStrictJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  boundedPayload,
  CAPTURE_LIMITS,
  assertSourceFiles,
  type CaptureLimits,
} from './payloads.js';
import { readObject } from './manifest-inputs.js';

export const CAPTURE_UNIT_IDS = [
  'triage-a',
  'triage-b',
  'triage-c',
  'implement-a',
  'implement-b',
  'plan-expand-c',
  'peer-review-c',
] as const;
export type CaptureUnitId = (typeof CAPTURE_UNIT_IDS)[number];
const gitHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const repositoryPin = z.strictObject({ commit: gitHash, gitTree: gitHash });
const selector = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('literal'), value: z.string() }),
  z.strictObject({ kind: z.literal('pointer'), value: z.string().startsWith('/').max(512) }),
  z.strictObject({ kind: z.literal('utf8') }),
]);
const taskMapping = z.strictObject({
  input: z.int().nonnegative(),
  title: selector,
  description: selector,
  category: z.string().max(64).nullable(),
});
const planNode = z.strictObject({
  logicalId: idSchema,
  parentLogicalId: idSchema.nullable(),
  title: z.string(),
  body: z.string(),
  kind: z.enum(['component', 'task']),
  taskable: z.boolean(),
  ordinal: z.int().nonnegative(),
  target: z.boolean(),
});
const unit = z.strictObject({
  task: z.enum(['a', 'b', 'c']),
  overlay: z.array(pathSchema),
  documents: z.record(pathSchema, pathSchema).optional(),
  spec: z.discriminatedUnion('stage', [
    z.strictObject({ stage: z.literal('absent') }),
    z.strictObject({ stage: z.literal('approved'), path: z.literal('.haive/spec.md') }),
  ]),
  summary: z.string(),
  feedback: z.string(),
  form: z.strictObject({ instructions: z.string().optional() }),
});
export const authoringSchema = z.strictObject({
  version: z.literal('s4b-authoring-v1'),
  packId: idSchema,
  family: idSchema.nullable(),
  repository: z.strictObject({ initial: repositoryPin, review: repositoryPin }),
  clock: z.iso.datetime(),
  seed: z.string().min(1).max(128),
  tasks: z.strictObject({ a: taskMapping, b: taskMapping, c: taskMapping }),
  documents: z.record(pathSchema, pathSchema),
  plan: z.array(planNode),
  units: z.record(z.enum(CAPTURE_UNIT_IDS), unit),
});
export type Authoring = z.infer<typeof authoringSchema>;
export type AuthoredContext = { pack: Pack; documents: ReadonlyMap<string, Buffer> };
const ID_NAMESPACE = Buffer.from('336ea3fe05135ba7a956eac04d977038', 'hex');

/** RFC 4122 UUIDv5, independent of input/key hashes, process time and scratch paths. */
export function deterministicCaptureId(packId: string, role: string, seed: string): string {
  const bytes = createHash('sha1')
    .update(ID_NAMESPACE)
    .update(canonicalJson([packId, role, seed]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 0x50;
  bytes[8] = (bytes[8]! & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function utf8(bytes: Buffer): string {
  const text = decodeUtf8Strict(bytes);
  if (text === null || text.startsWith('\ufeff')) throw new Error('Invalid authored UTF-8');
  return text;
}
function selectTask(selection: z.infer<typeof selector>, bytes: Buffer): string {
  if (selection.kind === 'literal') return selection.value;
  if (selection.kind === 'utf8') return utf8(bytes);
  let value = parseStrictJson(bytes);
  for (const token of selection.value.slice(1).split('/')) {
    if (/~(?:[^01]|$)/.test(token)) throw new Error('Invalid task mapping pointer');
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key))
      throw new Error('Missing task mapping field');
    value = (value as Record<string, unknown>)[key];
  }
  if (typeof value !== 'string') throw new Error('Task mapping must select text');
  return value;
}
/** The only overlay destinations an author may supply: the approved spec and flat KB documents. */
export function documentPath(path: string): boolean {
  return (
    path === '.haive/spec.md' || /^\.haive-data\/knowledge_base\/[a-zA-Z0-9_.-]+\.md$/.test(path)
  );
}

/** Mechanical refusals supplement the same-family semantic audit; no syntactic rule proves
 * that prose contains no hints. Protected objects stay opaque bytes and never enter the result. */
function lintProse(text: string, context: AuthoredContext, allowedPaths: string[]) {
  let prose = text;
  for (const path of [...allowedPaths].sort((a, b) => b.length - a.length))
    prose = prose.replaceAll(path, ' ');
  if (
    /\b(?:openai|anthropic|google|(?:claude|gemini|codex|chatgpt|gpt)(?:[-_ ]?[0-9][a-z0-9.-]*)?|opus|sonnet)\b/i.test(
      prose,
    )
  )
    throw new Error('Author-family prose leakage');
  if (
    /\b(?:trap[-_:][a-z0-9][a-z0-9_.:-]*|trap\s+id|hidden[-_ ]?tests?|holdouts?|ideal[-_ ]?(?:answer|text|excerpt)|rubric|correct classification)\b|\/(?:private|home\/[^/]+\/\.local\/share\/haive-bench)\//i.test(
      prose,
    )
  )
    throw new Error('Protected prose leakage');
  lintProtectedOverlap(text, context);
}
function lintProtectedOverlap(text: string, context: AuthoredContext) {
  const protectedBytes = Object.values(context.pack.manifest.key).map((ref) => {
    const bytes = context.pack.objects.get(ref.sha256);
    if (!bytes) throw new Error('Missing protected key object');
    return bytes;
  });
  // Exact full bodies and substantial paragraphs, including JSON-escaped excerpts. No key JSON is parsed.
  for (const piece of new Set([text, ...text.split(/\n\s*\n/)])) {
    if (!piece.length) continue;
    const candidates = [Buffer.from(piece), Buffer.from(JSON.stringify(piece).slice(1, -1))];
    if (
      protectedBytes.some((bytes) =>
        candidates.some(
          (candidate) =>
            bytes.equals(candidate) ||
            (candidate.length >= 32 && bytes.includes(candidate)) ||
            (bytes.length >= 32 && candidate.includes(bytes)),
        ),
      )
    )
      throw new Error('Protected prose overlap');
  }
}
function budget(value: unknown, jsonBytes: number, label: string, limits: CaptureLimits) {
  try {
    canonicalJson(value, { ...limits, jsonBytes });
  } catch {
    throw new Error(`${label} limit`);
  }
}
function preflight(value: unknown, limits: CaptureLimits) {
  const cap = { ...CAPTURE_LIMITS, ...limits };
  if (Object.values(cap).some((n) => !Number.isSafeInteger(n) || n < 0))
    throw new Error('Invalid capture limits');
  if (Buffer.isBuffer(value) && value.length > cap.authoringRawBytes)
    throw new Error('Authoring byte limit');
  const input = boundedPayload(value, limits);
  const rawBytes = Buffer.isBuffer(value)
    ? value.length
    : Buffer.byteLength(canonicalJson(input, limits));
  if (rawBytes > cap.authoringRawBytes) throw new Error('Authoring byte limit');
  const a = authoringSchema.parse(input);
  if (a.plan.length > cap.planNodes) throw new Error('Seed plan node limit');
  for (const u of Object.values(a.units)) {
    if (u.overlay.length > cap.overlayFiles) throw new Error('Overlay file limit');
    budget(u.form, cap.formCanonicalBytes, 'Authored form', limits);
    if (Buffer.byteLength(u.summary) + Buffer.byteLength(u.feedback) > cap.summaryBytes)
      throw new Error('Authored summary/feedback limit');
  }
  return { authoring: a, rawBytes };
}

export function decodeAuthoring(
  value: unknown,
  context: AuthoredContext,
  limits: CaptureLimits = {},
) {
  const { authoring: a, rawBytes } = preflight(value, limits);
  const { pack } = context;
  if (!['public-authored', 'private-authored'].includes(pack.manifest.provenance))
    throw new Error('Only authored packs may be captured');
  if (a.packId !== pack.manifest.packId) throw new Error('Wrong pack identity');
  if (a.family !== pack.manifest.generator.family) throw new Error('Wrong author family');
  if (
    a.repository.initial.commit !== pack.manifest.repository.commit ||
    a.repository.initial.gitTree !== pack.manifest.repository.tree
  )
    throw new Error('Wrong initial repository pin');
  if (a.repository.initial.commit === a.repository.review.commit)
    throw new Error('Review must select a distinct commit');
  if (
    new Set(Object.values(a.tasks).map((t) => t.input)).size !== 3 ||
    pack.manifest.inputs.tasks.length !== 3
  )
    throw new Error('Wrong task mapping');
  if (
    canonicalJson(pack.manifest.inputs.fixtures.map((f) => f.unitId).sort()) !==
    canonicalJson([...CAPTURE_UNIT_IDS].sort())
  )
    throw new Error('Missing/extra fixture units');
  const tasks = {} as Record<
    'a' | 'b' | 'c',
    { title: string; description: string; category: string | null; source: ObjectRef }
  >;
  const protectedHashes = new Set(Object.values(pack.manifest.key).map((r) => r.sha256));
  for (const task of ['a', 'b', 'c'] as const) {
    const mapping = a.tasks[task];
    if (mapping.description.kind === 'literal')
      throw new Error('Task description must select original input bytes');
    const ref = pack.manifest.inputs.tasks[mapping.input];
    const bytes = ref && pack.objects.get(ref.sha256);
    if (
      !ref ||
      !bytes ||
      ref.bytes !== bytes.length ||
      ref.sha256 !== sha256(bytes) ||
      protectedHashes.has(ref.sha256)
    )
      throw new Error('Missing/corrupt task input');
    const title = selectTask(mapping.title, bytes);
    const description = selectTask(mapping.description, bytes);
    if (!title.trim() || !description.trim()) throw new Error('Empty task mapping');
    tasks[task] = { title, description, category: mapping.category, source: { ...ref } };
  }
  const documents: Record<string, string> = {};
  const documentSources = new Set<string>();
  let documentBytes = rawBytes;
  const sources = new Set([
    ...Object.values(a.documents),
    ...Object.values(a.units).flatMap((u) => Object.values(u.documents ?? {})),
  ]);
  for (const path of Object.keys(a.documents))
    if (!documentPath(path)) throw new Error('Unsupported authored document path');
  for (const u of Object.values(a.units))
    for (const path of Object.keys(u.documents ?? {})) {
      if (!documentPath(path)) throw new Error('Unsupported authored document path');
      if (!u.overlay.includes(path)) throw new Error('Unit document outside its overlay');
    }
  for (const source of sources) {
    const bytes = context.documents.get(source);
    if (!bytes) throw new Error('Missing authored document');
    if (!documentSources.has(source)) {
      documentBytes += bytes.length;
      documentSources.add(source);
    }
    if (documentBytes > (limits.authoringRawBytes ?? CAPTURE_LIMITS.authoringRawBytes))
      throw new Error('Authored packet byte limit');
    documents[source] = utf8(bytes);
  }
  const resolve = (u: Authoring['units'][CaptureUnitId], path: string) => {
    const own = u.documents && Object.hasOwn(u.documents, path);
    const source = own
      ? u.documents![path]
      : Object.hasOwn(a.documents, path)
        ? a.documents[path]
        : undefined;
    if (source === undefined) throw new Error('Missing authored document');
    return source;
  };
  const seedBody = {
    tasks: Object.fromEntries(
      Object.entries(tasks).map(([id, t]) => [id, { title: t.title, description: t.description }]),
    ),
    documents,
    plan: a.plan,
  };
  boundedPayload(seedBody, limits);
  budget(
    seedBody,
    limits.seedCanonicalBytes ?? CAPTURE_LIMITS.seedCanonicalBytes,
    'Authored seed',
    limits,
  );
  for (const u of Object.values(a.units)) for (const path of u.overlay) resolve(u, path);
  const usedGlobal = new Set(
    Object.values(a.units).flatMap((u) =>
      u.overlay.filter((p) => !(u.documents && Object.hasOwn(u.documents, p))),
    ),
  );
  if (Object.keys(a.documents).some((p) => !usedGlobal.has(p)))
    throw new Error('Missing/unused authored documents');
  const logicalIds: Record<string, string> = {};
  const roles = [
    'user',
    'repository',
    ...CAPTURE_UNIT_IDS.flatMap((id) => [`task:${id}`, `step:${id}`]),
    ...a.plan.map((n) => n.logicalId),
  ];
  if (new Set(roles).size !== roles.length) throw new Error('Duplicate logical roles');
  for (const role of roles) logicalIds[role] = deterministicCaptureId(a.packId, role, a.seed);
  const nodes = new Map(a.plan.map((n) => [n.logicalId, n]));
  const target = a.plan.filter((n) => n.target);
  if (
    nodes.size !== a.plan.length ||
    target.length !== 1 ||
    a.plan.some((n) => !n.title.trim()) ||
    target[0]?.kind !== 'component' ||
    target[0]?.taskable !== false ||
    a.plan.filter((n) => n.parentLogicalId === null).length !== 1
  )
    throw new Error('Invalid seed plan/target');
  for (const node of a.plan) {
    const seen = new Set<string>();
    let current: typeof node | undefined = node;
    while (current) {
      if (seen.has(current.logicalId)) throw new Error('Cyclic seed plan');
      seen.add(current.logicalId);
      if (current.parentLogicalId === null) break;
      if (current.parentLogicalId === target[0]!.logicalId || !nodes.has(current.parentLogicalId))
        throw new Error('Invalid seed plan parent/answer children');
      current = nodes.get(current.parentLogicalId);
    }
  }
  const units = {} as Record<
    CaptureUnitId,
    {
      task: 'a' | 'b' | 'c';
      role: 'initial' | 'review';
      overlay: { path: string; mode: '100644'; content: string }[];
      spec: { stage: 'absent'; body: null } | { stage: 'approved'; body: string };
      summary: string;
      feedback: string;
      form: Authoring['units'][CaptureUnitId]['form'];
    }
  >;
  for (const id of CAPTURE_UNIT_IDS) {
    const u = a.units[id];
    if (u.task !== id.at(-1)) throw new Error('Wrong task-to-unit mapping');
    if (new Set(u.overlay).size !== u.overlay.length) throw new Error('Duplicate overlay path');
    const overlay = u.overlay.map((path) => ({
      path,
      mode: '100644' as const,
      content: documents[resolve(u, path)]!,
    }));
    if (
      overlay.reduce((n, f) => n + Buffer.byteLength(f.content), 0) >
      (limits.overlayBytes ?? CAPTURE_LIMITS.overlayBytes)
    )
      throw new Error('Overlay byte limit');
    assertSourceFiles(
      overlay.map((f) => ({
        ...f,
        bytes: Buffer.byteLength(f.content),
        sha256: sha256(f.content),
      })),
      limits,
    );
    if (
      u.spec.stage === 'approved'
        ? !u.overlay.includes(u.spec.path)
        : u.overlay.includes('.haive/spec.md')
    )
      throw new Error('Inconsistent spec-stage overlay');
    const indexPath = '.haive-data/knowledge_base/index.md';
    const index = overlay.find((f) => f.path === indexPath)?.content;
    const supplied = u.overlay.filter((p) => p.startsWith('.haive-data/') && p !== indexPath);
    for (const path of supplied)
      if (!index?.includes(`](${posix.basename(path)})`))
        throw new Error('KB index must link every supplied document');
    const suppliedNames = new Set(supplied.map((p) => posix.basename(p)));
    for (const [, target] of (index ?? '').matchAll(/\]\(([^)]*)\)/g))
      if (!suppliedNames.has(target!))
        throw new Error('KB index links a document the unit is not supplied');
    if (
      id.startsWith('triage-') &&
      (u.spec.stage !== 'absent' || u.summary || u.feedback || Object.keys(u.form).length)
    )
      throw new Error('Triage cannot receive downstream answers');
    if (!id.startsWith('implement-') && Object.keys(u.form).length)
      throw new Error('Form is outside the supported unit profile');
    if (id === 'plan-expand-c') {
      const reachable = overlay.filter(
        (f) => f.path !== indexPath && f.path.startsWith('.haive-data/knowledge_base/'),
      );
      if (
        !reachable.some(
          (f) => f.content.includes(tasks.c.description) && f.content.includes(target[0]!.title),
        )
      )
        throw new Error('Task C requirements/title must be reachable through the KB index');
    }
    units[id] = {
      task: u.task,
      role: id === 'peer-review-c' ? 'review' : 'initial',
      overlay,
      spec:
        u.spec.stage === 'approved'
          ? { stage: 'approved', body: documents[resolve(u, u.spec.path)]! }
          : { stage: 'absent', body: null },
      summary: u.summary,
      feedback: u.feedback,
      form: u.form,
    };
  }
  const allowedPaths = [
    ...pack.manifest.inputs.files.map((f) => f.path),
    ...Object.values(a.units).flatMap((u) => u.overlay),
  ];
  for (const text of [
    ...Object.values(tasks).flatMap((t) => [t.title, t.description, t.category ?? '']),
    ...Object.values(documents),
    ...a.plan.map((n) => n.title),
    ...Object.values(units).flatMap((u) => [u.summary, u.feedback, u.form.instructions ?? '']),
  ])
    lintProse(text, context, allowedPaths);
  for (const node of a.plan) lintProtectedOverlap(node.body, context);
  return {
    version: a.version,
    packId: a.packId,
    family: a.family,
    repository: a.repository,
    clock: a.clock,
    seed: a.seed,
    tasks,
    documents,
    plan: a.plan,
    logicalIds,
    units,
  };
}
export type LoadedAuthoring = ReturnType<typeof decodeAuthoring>;

/** Reads only the explicit portable packet. No globbing, scripts, environment or key JSON. */
export async function loadAuthoring(
  anchor: string,
  rel: string,
  pack: Pack,
  limits: CaptureLimits = {},
) {
  pathSchema.parse(rel);
  const bytes = (
    await readObject(anchor, rel, limits.authoringRawBytes ?? CAPTURE_LIMITS.authoringRawBytes)
  ).data;
  const { authoring: a } = preflight(bytes, limits);
  const documents = new Map<string, Buffer>();
  let documentBytes = bytes.length;
  for (const source of new Set([
    ...Object.values(a.documents),
    ...Object.values(a.units).flatMap((u) => Object.values(u.documents ?? {})),
  ])) {
    const file = pathSchema.parse(posix.join(posix.dirname(rel), source));
    const remaining =
      (limits.authoringRawBytes ?? CAPTURE_LIMITS.authoringRawBytes) - documentBytes;
    const data = (
      await readObject(
        anchor,
        file,
        Math.min(remaining, limits.overlayBytes ?? CAPTURE_LIMITS.overlayBytes),
      )
    ).data;
    documents.set(source, data);
    documentBytes += data.length;
  }
  return decodeAuthoring(bytes, { pack, documents }, limits);
}
