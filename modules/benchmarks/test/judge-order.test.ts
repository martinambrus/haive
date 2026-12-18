import { describe, expect, it } from 'vitest';
import type { JudgeItem } from '../src/graders/index.js';
import {
  buildJudgePrompt,
  criterionMappingHash,
  reduceObservations,
  seededCriterionMapping,
} from '../src/judge/index.js';
import { canonicalJson, sha256 } from '../src/pack-codec.js';

const IDS = ['crit-a', 'crit-b', 'crit-c', 'crit-d', 'crit-e'];
// Captured from the C1 implementation before the optional order parameter existed.
const SEEDED_BASELINE_SHA256 = '7dae1981b766f8009cdc28d30196e6020659d1563954f436935c8514b5add1a0';

function item(id: string): JudgeItem {
  const excerpt = `Excerpt text for ${id}.`;
  const bytes = Buffer.byteLength(excerpt);
  const sourceSha256 = sha256(`source of ${id}`);
  return {
    criterionId: id,
    fact: `The summary states fact ${id}`,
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
const ITEMS = IDS.map(item);
const identityEvidence = {
  contestant: { servedModel: 'claude-opus-5-5', family: 'anthropic' as const },
  packAuthorFamily: 'openai' as const,
  runLabels: [],
};
const base = {
  context: 'Neutral task context.',
  items: ITEMS,
  seed: 'seed-order-1',
  identityEvidence,
};

describe('fact order (calibration only)', () => {
  it('leaves the default mapping byte-identical to the pre-order implementation', () => {
    const mapping = seededCriterionMapping('seed-order-1', IDS);
    expect(sha256(canonicalJson(mapping))).toBe(SEEDED_BASELINE_SHA256);
    expect(seededCriterionMapping('seed-order-1', IDS, 'seeded')).toEqual(mapping);
    expect(buildJudgePrompt({ ...base, order: 'seeded' }).promptSha256).toBe(
      buildJudgePrompt(base).promptSha256,
    );
  });

  it('reversed is exactly the seeded presentation reversed, with sequential request ids', () => {
    const seeded = seededCriterionMapping('seed-order-1', IDS);
    const reversed = seededCriterionMapping('seed-order-1', IDS, 'reversed');
    expect(reversed.map((p) => p.criterionId)).toEqual(seeded.map((p) => p.criterionId).reverse());
    expect(reversed.map((p) => p.requestId)).toEqual(['q0001', 'q0002', 'q0003', 'q0004', 'q0005']);
  });

  it('builds a reversed prompt over the same facts in the opposite order', () => {
    const seeded = buildJudgePrompt(base);
    const reversed = buildJudgePrompt({ ...base, order: 'reversed' });
    expect(reversed.promptSha256).not.toBe(seeded.promptSha256);
    expect(reversed.permutation.map((p) => p.criterionId)).toEqual(
      seeded.permutation.map((p) => p.criterionId).reverse(),
    );
    expect(reversed.request.items.map((i) => i.fact)).toEqual(
      seeded.request.items.map((i) => i.fact).reverse(),
    );
    expect(reversed.mappingSha256).toBe(
      criterionMappingHash('seed-order-1', reversed.permutation, reversed.promptSha256),
    );
  });

  it('never reduces a reversed request into candidate verdicts', () => {
    const reversed = buildJudgePrompt({ ...base, order: 'reversed' });
    const eligibility = {
      judge: {
        servedModel: 'qwen3.5:0.8b',
        cli: 'ollama-claude',
        observedModels: ['qwen3.5:0.8b'],
      },
      contestant: {
        servedModel: 'claude-opus-5-5',
        cli: 'claude',
        observedModels: ['claude-opus-5-5'],
      },
      packAuthorFamily: 'openai',
    };
    expect(() => reduceObservations(reversed, [], eligibility)).toThrow(
      'Changed judge criterion mapping',
    );
  });
});
