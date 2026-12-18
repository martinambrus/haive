import { GRADER_VERSION, type JudgeItem } from '@haive/module-benchmarks/graders';
import {
  criterionMappingHash,
  judgeRequestManifestSchema,
  renderJudgeRequest,
  seededCriterionMapping,
  type BuiltJudgePrompt,
  type FactOrder,
  type FamilyMap,
  type JudgeRequestManifest,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { judgeDispatchManifest, type JudgeProfile } from './judge-exec.js';

/**
 * S5c C3: the immutable request manifest C2 stores before a judge call, derived from and
 * authenticated against the retained S5a judge items. C1's `reduceObservations` cannot tell that
 * request id q0007 really is source criterion X: it only re-derives the seeded permutation. This
 * module re-derives mapping, request content, excerpt hashes and spans from the source items.
 * Pure: no store, no artifact IO.
 */

/** The excerpts are produced by the S5a grader at its own version, so the two cannot drift. */
export const JUDGE_EXCERPT_VERSION = GRADER_VERSION;

export interface JudgeManifestSources {
  built: BuiltJudgePrompt;
  /** The retained S5a items the prompt was built from, in any order. */
  items: readonly JudgeItem[];
  profile: JudgeProfile;
  map: FamilyMap;
  rubricVersion: string;
  /** Opaque reference of the already published request artifact (the exact prompt bytes). */
  artifactRef: string;
  /** The slot's declared fact order; default 'seeded'. */
  order?: FactOrder;
}

export type JudgeManifestRefusalCode =
  | 'prompt_mismatch'
  | 'mapping_mismatch'
  | 'request_mismatch'
  | 'excerpt_mismatch'
  | 'manifest_mismatch';

export class JudgeManifestRefusal extends Error {
  constructor(
    readonly code: JudgeManifestRefusalCode,
    detail?: string,
  ) {
    super(detail ?? `judge manifest refused: ${code}`);
    this.name = 'JudgeManifestRefusal';
  }
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

/** Authenticates the sources; every failure is a typed refusal, never a bare throw. */
function authenticate(s: JudgeManifestSources): Map<string, JudgeItem> {
  const { built, items } = s;
  const refuse = (code: JudgeManifestRefusalCode): never => {
    throw new JudgeManifestRefusal(code);
  };
  let rendered: string | null = null;
  try {
    rendered = renderJudgeRequest(built.request);
  } catch {
    // classified below: an unrenderable request cannot match its prompt
  }
  if (sha256(built.prompt) !== built.promptSha256 || built.prompt !== rendered)
    refuse('prompt_mismatch');
  const byId = new Map(items.map((item) => [item.criterionId, item]));
  if (byId.size !== items.length) refuse('mapping_mismatch');
  if (built.request.items.length !== items.length || built.permutation.length !== items.length)
    refuse('prompt_mismatch');
  try {
    const derived = seededCriterionMapping(built.seed, [...byId.keys()], s.order);
    if (
      !same(derived, built.permutation) ||
      built.mappingSha256 !==
        criterionMappingHash(built.seed, built.permutation, built.promptSha256)
    )
      refuse('mapping_mismatch');
  } catch (err) {
    if (err instanceof JudgeManifestRefusal) throw err;
    refuse('mapping_mismatch');
  }
  built.permutation.forEach((p, i) => {
    const request = built.request.items[i]!;
    const item = byId.get(p.criterionId)!;
    if (request.criterionId !== p.requestId) refuse('mapping_mismatch');
    if (request.fact !== item.fact || !same(request.grounding, item.grounding))
      refuse('request_mismatch');
    if (request.excerpt !== item.excerpt || item.truncated || item.unavailableReason)
      refuse('excerpt_mismatch');
  });
  return byId;
}

/** Builds the manifest, first authenticating the sources: the prompt hash, the seeded mapping
 *  re-derived from the item ids, and each request item against the source item it maps to. Throws
 *  JudgeManifestRefusal. */
export function buildJudgeManifest(s: JudgeManifestSources): JudgeRequestManifest {
  const byId = authenticate(s);
  const { built } = s;
  const sorted = [...byId.values()].sort((a, b) =>
    a.criterionId < b.criterionId ? -1 : a.criterionId > b.criterionId ? 1 : 0,
  );
  const parsed = judgeRequestManifestSchema.safeParse({
    schemaVersion: 1,
    protocolVersion: built.protocolVersion,
    rubricVersion: s.rubricVersion,
    excerptVersion: JUDGE_EXCERPT_VERSION,
    sourcePromptSha256: built.promptSha256,
    finalPromptSha256: built.promptSha256,
    factsSha256: sha256(
      canonicalJson(sorted.map((i) => ({ criterionId: i.criterionId, fact: i.fact }))),
    ),
    groundingSha256: sha256(
      canonicalJson(sorted.map((i) => ({ criterionId: i.criterionId, grounding: i.grounding }))),
    ),
    mappingSha256: built.mappingSha256,
    seed: built.seed,
    permutation: built.permutation,
    excerpts: built.permutation.map((p) => {
      const item = byId.get(p.criterionId)!;
      return {
        criterionId: item.criterionId,
        sourceSha256: item.sourceSha256,
        excerptSha256: sha256(Buffer.from(item.excerpt, 'utf8')),
        spans: item.fields,
      };
    }),
    artifactRef: s.artifactRef,
    dispatch: judgeDispatchManifest(s.profile, s.map),
  });
  if (!parsed.success) throw new JudgeManifestRefusal('excerpt_mismatch');
  return parsed.data;
}

/** Authenticates a stored manifest against the retained items: rebuilds it from the sources and
 *  requires canonical equality. Never throws on a bad manifest, returns the refusal code. */
export function verifyJudgeManifest(
  manifest: unknown,
  s: JudgeManifestSources,
): { ok: true; manifest: JudgeRequestManifest } | { ok: false; code: JudgeManifestRefusalCode } {
  let rebuilt: JudgeRequestManifest;
  try {
    rebuilt = buildJudgeManifest(s);
  } catch (err) {
    return {
      ok: false,
      code: err instanceof JudgeManifestRefusal ? err.code : 'manifest_mismatch',
    };
  }
  try {
    if (same(manifest, rebuilt)) return { ok: true, manifest: rebuilt };
  } catch {
    // a value canonical JSON cannot encode is not our manifest
  }
  return { ok: false, code: 'manifest_mismatch' };
}
