import { beforeAll, describe, expect, it } from 'vitest';
import { GRADER_VERSION, type JudgeItem } from '@haive/module-benchmarks/graders';
import {
  JUDGE_PROTOCOL_VERSION,
  buildJudgePrompt,
  criterionMappingHash,
  judgeRequestManifestSchema,
  renderJudgeRequest,
  type BuiltJudgePrompt,
  type FamilyMap,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  JUDGE_EXEC_LIMITS,
  judgeDispatchManifest,
  type JudgeProfile,
} from '../src/benchmark/judge-exec.js';
import {
  JUDGE_EXCERPT_VERSION,
  JudgeManifestRefusal,
  buildJudgeManifest,
  verifyJudgeManifest,
  type JudgeManifestSources,
} from '../src/benchmark/judge-manifest.js';

const models = { 'claude-opus-5-5': 'anthropic', 'judge-served-a': 'zai' } as const;
const MAP: FamilyMap = {
  version: 'test-family-v1',
  models,
  sha256: sha256(canonicalJson({ version: 'test-family-v1', models })),
};
const PROFILE: JudgeProfile = {
  transport: 'claude-code',
  cli: 'claude',
  adapter: 'claude-code',
  requestedModel: 'judge-requested-a',
  servedModel: 'judge-served-a',
  effort: 'high',
  effortSource: 'step',
  cliVersion: '1.2.3',
  imageIdentity: `sha256:${'a'.repeat(64)}`,
  build: 'build-1',
  configSha256: 'b'.repeat(64),
  credentialRef: 'lease-ref-1',
  limits: { ...JUDGE_EXEC_LIMITS },
};

function item(id: string, fact: string, excerpt: string, identifier: string): JudgeItem {
  const bytes = Buffer.byteLength(excerpt);
  const sourceSha256 = sha256(`source of ${id}`);
  return {
    criterionId: id,
    fact,
    penalty: false,
    grounding: { paths: [], identifiers: [identifier] },
    excerpt,
    truncated: false,
    originalChars: excerpt.length,
    sourceSha256,
    fields: [
      {
        field: '$.excerpt',
        sourceSha256,
        originalChars: excerpt.length,
        originalBytes: bytes,
        sourceStartByte: 0,
        sourceEndByte: bytes,
        excerptStartByte: 0,
        excerptEndByte: bytes,
      },
    ],
  };
}

const ITEMS: JudgeItem[] = [
  item(
    'crit-a',
    'The summary names the tokenizer step',
    'The tokenizer step splits input.',
    'splitInput',
  ),
  item(
    'crit-b',
    'The summary mentions a retry limit',
    'Retries stop after three attempts.',
    'maxRetries',
  ),
  item(
    'crit-c',
    'The summary lists the cache layer',
    'A cache layer sits before lookups.',
    'lookupCache',
  ),
  item('crit-d', 'The summary covers error codes', 'Failures return numbered codes.', 'errorCode'),
];

const buildPrompt = (items: readonly JudgeItem[]): BuiltJudgePrompt =>
  buildJudgePrompt(
    {
      context: 'Neutral task context about a small parser.',
      items,
      seed: 'seed-for-tests',
      identityEvidence: {
        contestant: { servedModel: 'claude-opus-5-5', family: 'anthropic' },
        packAuthorFamily: 'google',
        runLabels: [],
      },
    },
    {},
    MAP,
  );

let base: BuiltJudgePrompt;
beforeAll(() => {
  base = buildPrompt(ITEMS);
});

const sources = (over: Partial<JudgeManifestSources> = {}): JudgeManifestSources => ({
  built: structuredClone(base),
  items: structuredClone(ITEMS),
  profile: PROFILE,
  map: MAP,
  rubricVersion: 'rubric-1',
  artifactRef: 'artifact:request-1',
  ...over,
});

/** Rewrites the request and keeps prompt, hash and mapping hash consistent, so ONLY the
 *  request-to-source relation is wrong. */
function rebound(mutate: (b: BuiltJudgePrompt) => void): BuiltJudgePrompt {
  const b = structuredClone(base);
  mutate(b);
  b.prompt = renderJudgeRequest(b.request);
  b.promptSha256 = sha256(b.prompt);
  b.mappingSha256 = criterionMappingHash(b.seed, b.permutation, b.promptSha256);
  return b;
}

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(JudgeManifestRefusal);
    return (err as JudgeManifestRefusal).code;
  }
  throw new Error('expected a refusal');
};

describe('M1 positive', () => {
  it('parses with the module schema and binds the C1 prompt', () => {
    const s = sources();
    const m = buildJudgeManifest(s);
    expect(judgeRequestManifestSchema.safeParse(m).success).toBe(true);
    expect(m.protocolVersion).toBe(JUDGE_PROTOCOL_VERSION);
    expect(m.rubricVersion).toBe('rubric-1');
    expect(m.excerptVersion).toBe(JUDGE_EXCERPT_VERSION);
    expect(JUDGE_EXCERPT_VERSION).toBe(GRADER_VERSION);
    expect(m.sourcePromptSha256).toBe(base.promptSha256);
    expect(m.finalPromptSha256).toBe(base.promptSha256);
    expect(m.mappingSha256).toBe(base.mappingSha256);
    expect(m.seed).toBe(base.seed);
    expect(m.permutation).toEqual(base.permutation);
    expect(m.artifactRef).toBe('artifact:request-1');
  });

  it('lists excerpts in request order with SOURCE ids, hashes and the item spans', () => {
    const m = buildJudgeManifest(sources());
    expect(m.excerpts.map((e) => e.criterionId)).toEqual(
      base.permutation.map((p) => p.criterionId),
    );
    for (const e of m.excerpts) {
      const it = ITEMS.find((i) => i.criterionId === e.criterionId)!;
      expect(e.sourceSha256).toBe(it.sourceSha256);
      expect(e.excerptSha256).toBe(sha256(Buffer.from(it.excerpt, 'utf8')));
      expect(e.spans).toEqual(it.fields);
    }
  });

  it('hashes facts and grounding independently of item input order', () => {
    const sorted = [...ITEMS].sort((a, b) => (a.criterionId < b.criterionId ? -1 : 1));
    const m = buildJudgeManifest(sources({ items: [...ITEMS].reverse() }));
    expect(m.factsSha256).toBe(
      sha256(canonicalJson(sorted.map((i) => ({ criterionId: i.criterionId, fact: i.fact })))),
    );
    expect(m.groundingSha256).toBe(
      sha256(
        canonicalJson(sorted.map((i) => ({ criterionId: i.criterionId, grounding: i.grounding }))),
      ),
    );
    expect(canonicalJson(m)).toBe(canonicalJson(buildJudgeManifest(sources())));
  });
});

describe('M2 negatives', () => {
  it('prompt string changed without rehash', () => {
    const b = structuredClone(base);
    b.prompt = `${b.prompt} `;
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('prompt_mismatch');
  });
  it('prompt rehashed but no longer the rendering of its request', () => {
    const b = structuredClone(base);
    b.prompt = `${b.prompt} `;
    b.promptSha256 = sha256(b.prompt);
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('prompt_mismatch');
  });
  it('an item missing from the sources', () => {
    expect(codeOf(() => buildJudgeManifest(sources({ items: ITEMS.slice(1) })))).toBe(
      'prompt_mismatch',
    );
  });
  it('mappingSha256 changed', () => {
    const b = structuredClone(base);
    b.mappingSha256 = 'f'.repeat(64);
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('mapping_mismatch');
  });
  it('two permutation entries swapped, re-hashed', () => {
    const b = structuredClone(base);
    const [x, y] = [b.permutation[0]!.criterionId, b.permutation[1]!.criterionId];
    b.permutation[0]!.criterionId = y;
    b.permutation[1]!.criterionId = x;
    b.mappingSha256 = criterionMappingHash(b.seed, b.permutation, b.promptSha256);
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('mapping_mismatch');
  });
  it('a different seed with the old permutation', () => {
    const b = structuredClone(base);
    b.seed = 'another-seed';
    b.mappingSha256 = criterionMappingHash(b.seed, b.permutation, b.promptSha256);
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('mapping_mismatch');
  });
  it('duplicate item ids', () => {
    const items = structuredClone(ITEMS);
    items[1]!.criterionId = items[0]!.criterionId;
    expect(codeOf(() => buildJudgeManifest(sources({ items })))).toBe('mapping_mismatch');
  });
  it('one request fact changed', () => {
    const b = rebound((x) => {
      x.request.items[1]!.fact = 'The summary mentions something else';
    });
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('request_mismatch');
  });
  it('one grounding changed', () => {
    const b = rebound((x) => {
      x.request.items[2]!.grounding = { paths: [], identifiers: ['otherName'] };
    });
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('request_mismatch');
  });
  it('one excerpt character changed', () => {
    const b = rebound((x) => {
      x.request.items[0]!.excerpt = x.request.items[0]!.excerpt.replace('a', 'b');
    });
    expect(codeOf(() => buildJudgeManifest(sources({ built: b })))).toBe('excerpt_mismatch');
  });
  it('a truncated item', () => {
    const items = structuredClone(ITEMS);
    items[3]!.truncated = true;
    expect(codeOf(() => buildJudgeManifest(sources({ items })))).toBe('excerpt_mismatch');
  });
  it('an item with an unavailable reason', () => {
    const items = structuredClone(ITEMS);
    items[0]!.unavailableReason = 'missing';
    expect(codeOf(() => buildJudgeManifest(sources({ items })))).toBe('excerpt_mismatch');
  });
  it('a span outside its own bounds', () => {
    const items = structuredClone(ITEMS);
    items[0]!.fields[0]!.sourceEndByte = 1;
    expect(codeOf(() => buildJudgeManifest(sources({ items })))).toBe('excerpt_mismatch');
  });
});

describe('M3 verify', () => {
  it('accepts a stored manifest equal to the rebuild', () => {
    const stored = JSON.parse(JSON.stringify(buildJudgeManifest(sources())));
    const r = verifyJudgeManifest(stored, sources());
    expect(r.ok).toBe(true);
  });
  const fields: [string, (m: Record<string, any>) => void][] = [
    ['rubricVersion', (m) => (m.rubricVersion = 'rubric-2')],
    ['excerptVersion', (m) => (m.excerptVersion = 'other')],
    ['factsSha256', (m) => (m.factsSha256 = 'e'.repeat(64))],
    ['groundingSha256', (m) => (m.groundingSha256 = 'e'.repeat(64))],
    ['artifactRef', (m) => (m.artifactRef = 'artifact:other')],
    ['excerpt hash', (m) => (m.excerpts[0].excerptSha256 = 'e'.repeat(64))],
    ['excerpt order', (m) => m.excerpts.reverse()],
    ['span', (m) => (m.excerpts[0].spans[0].originalChars += 1)],
    ['dispatch', (m) => (m.dispatch.cliVersion = '9.9.9')],
    ['permutation', (m) => m.permutation.reverse()],
  ];
  it.each(fields)('rejects an edited %s', (_name, edit) => {
    const stored = JSON.parse(JSON.stringify(buildJudgeManifest(sources())));
    edit(stored);
    expect(verifyJudgeManifest(stored, sources())).toEqual({
      ok: false,
      code: 'manifest_mismatch',
    });
  });
  it('rejects garbage without throwing', () => {
    for (const v of [null, undefined, 'x', 7, [], {}, { schemaVersion: 1 }, () => 1, 10n])
      expect(verifyJudgeManifest(v, sources())).toEqual({ ok: false, code: 'manifest_mismatch' });
  });
  it('returns the source code when a source does not authenticate', () => {
    const stored = buildJudgeManifest(sources());
    expect(verifyJudgeManifest(stored, sources({ items: ITEMS.slice(1) }))).toEqual({
      ok: false,
      code: 'prompt_mismatch',
    });
  });
});

describe('M4 dispatch block', () => {
  it('equals judgeDispatchManifest and follows the profile', () => {
    const m = buildJudgeManifest(sources());
    expect(m.dispatch).toEqual(judgeDispatchManifest(PROFILE, MAP));
    for (const over of [{ cliVersion: '2.0.0' }, { imageIdentity: `sha256:${'d'.repeat(64)}` }]) {
      const other = buildJudgeManifest(sources({ profile: { ...PROFILE, ...over } }));
      expect(canonicalJson(other)).not.toBe(canonicalJson(m));
    }
  });
});
