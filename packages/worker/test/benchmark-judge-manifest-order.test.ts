import { beforeAll, describe, expect, it } from 'vitest';
import type { JudgeItem } from '@haive/module-benchmarks/graders';
import {
  buildJudgePrompt,
  type BuiltJudgePrompt,
  type FamilyMap,
} from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { JUDGE_EXEC_LIMITS, type JudgeProfile } from '../src/benchmark/judge-exec.js';
import {
  JudgeManifestRefusal,
  buildJudgeManifest,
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
function item(id: string, fact: string, excerpt: string): JudgeItem {
  const bytes = Buffer.byteLength(excerpt);
  const sourceSha256 = sha256(`source of ${id}`);
  return {
    criterionId: id,
    fact,
    penalty: false,
    grounding: { paths: [], identifiers: [`ident_${id.replace('-', '_')}`] },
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
const ITEMS = ['a', 'b', 'c', 'd'].map((x) =>
  item(`crit-${x}`, `The summary covers topic ${x}`, `Text about topic ${x}.`),
);
const prompt = (order?: 'seeded' | 'reversed'): BuiltJudgePrompt =>
  buildJudgePrompt(
    {
      context: 'Neutral task context about a small parser.',
      items: ITEMS,
      seed: 'seed-for-tests',
      order,
      identityEvidence: {
        contestant: { servedModel: 'claude-opus-5-5', family: 'anthropic' },
        packAuthorFamily: 'google',
        runLabels: [],
      },
    },
    {},
    MAP,
  );
let seeded: BuiltJudgePrompt;
let reversed: BuiltJudgePrompt;
beforeAll(() => {
  seeded = prompt();
  reversed = prompt('reversed');
});
const sources = (built: BuiltJudgePrompt, order?: 'seeded' | 'reversed'): JudgeManifestSources => ({
  built: structuredClone(built),
  items: structuredClone(ITEMS),
  profile: PROFILE,
  map: MAP,
  rubricVersion: 'rubric-1',
  artifactRef: 'artifact:request-1',
  ...(order ? { order } : {}),
});
const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof JudgeManifestRefusal ? e.code : 'other';
  }
};

describe('judge manifest fact order', () => {
  it('authenticates a seeded request by default and an explicit seeded order alike', () => {
    expect(buildJudgeManifest(sources(seeded)).permutation).toEqual(seeded.permutation);
    expect(canonicalJson(buildJudgeManifest(sources(seeded, 'seeded')))).toBe(
      canonicalJson(buildJudgeManifest(sources(seeded))),
    );
  });

  it('authenticates a reversed request only under the reversed order', () => {
    expect(buildJudgeManifest(sources(reversed, 'reversed')).permutation).toEqual(
      reversed.permutation,
    );
    expect(codeOf(() => buildJudgeManifest(sources(reversed)))).toBe('mapping_mismatch');
    expect(codeOf(() => buildJudgeManifest(sources(reversed, 'seeded')))).toBe('mapping_mismatch');
  });

  it('refuses a seeded request declared reversed', () => {
    expect(codeOf(() => buildJudgeManifest(sources(seeded, 'reversed')))).toBe('mapping_mismatch');
  });
});
