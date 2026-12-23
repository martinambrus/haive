import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  gradeCandidate,
  GRADER_LIMITS,
  readGradingKey,
  type GraderOptions,
  type GradingKey,
  type JudgeItem,
} from '../src/graders/index.js';
import { buildJudgePrompt, JUDGE_LIMITS, type JudgeOptions } from '../src/judge/index.js';
import { canonicalJson, readPackDirectory } from '../src/pack-codec.js';

let key: GradingKey;
beforeAll(async () => {
  key = readGradingKey(
    await readPackDirectory(
      fileURLToPath(new URL('../../../benchmarks/packs/', import.meta.url)),
      'php-reference-v1',
    ),
  );
});
/** An implementation answer with one synthetic changed file of `chars` characters. */
const implement = (chars: number, options?: GraderOptions) => {
  const recorded = structuredClone(key.controls['implement-b']!.idealResult!) as any;
  recorded.changedFiles = [{ path: 'README.md', text: 'word '.repeat(chars / 5) }];
  return gradeCandidate(
    key,
    'implement-b',
    { summary: 'Updated the documentation', filesTouched: recorded.reportedFiles },
    recorded,
    options,
  );
};
const item = (criterionId: string, excerpt: string): JudgeItem => ({
  criterionId,
  fact: 'The output explains the change.',
  penalty: false,
  grounding: null,
  excerpt,
  truncated: false,
  originalChars: excerpt.length,
  sourceSha256: '0'.repeat(64),
  fields: [],
});
const prompt = (items: readonly JudgeItem[], options?: JudgeOptions) =>
  buildJudgePrompt(
    {
      context: 'Synthetic neutral context.',
      seed: 'seed-1',
      items,
      identityEvidence: {
        contestant: { servedModel: 'claude-opus-4-6', family: 'anthropic' },
        packAuthorFamily: 'openai',
        runLabels: [],
      },
    },
    options,
  );
const reasonOf = (items: readonly JudgeItem[], options?: JudgeOptions): unknown => {
  try {
    prompt(items, options);
  } catch (error) {
    return (error as { reason?: unknown }).reason;
  }
  return 'built';
};

describe('judge evidence cap', () => {
  it('builds a prompt for an implement answer with about 31,000 characters of changed files', () => {
    const grade = implement(31_000);
    expect(prompt(grade.judgeItems).request.items).toHaveLength(grade.judgeItems.length);
  });
  it('pins the shared cap of 65,536 characters', () => {
    expect([GRADER_LIMITS.maxExcerptChars, JUDGE_LIMITS.maxExcerptChars]).toEqual([65_536, 65_536]);
  });
  it('refuses evidence above the cap as truncated', () => {
    expect(reasonOf(implement(1_000, { maxExcerptChars: 500 }).judgeItems)).toBe('truncated');
  });
  it('keeps a grade over the envelope pending with its evidence withheld', () => {
    const size = Buffer.byteLength(canonicalJson(implement(5_000)));
    const grade = implement(5_000, { maxGradeBytes: Math.ceil(size * 0.9) });
    expect(grade.status).toBe('needs_judge');
    expect(grade.judgeItems.length).toBeGreaterThan(1);
    for (const i of grade.judgeItems) {
      expect(i.truncated).toBe(true);
      expect(i.excerpt).toBe('');
      for (const f of i.fields)
        expect([f.sourceEndByte, f.excerptStartByte, f.excerptEndByte]).toEqual([0, 0, 0]);
    }
  });
  it('leaves the envelope behaviour of a grade made under the previous cap as it was', () => {
    const old = { maxExcerptChars: 16384 };
    const size = Buffer.byteLength(canonicalJson(implement(5_000, old)));
    // Inside the limit but over the reserve: kept, as it was.
    const tight = implement(5_000, { ...old, maxGradeBytes: Math.ceil(size * 1.03) });
    expect(tight.judgeItems.every((i) => i.excerpt)).toBe(true);
    // Over the limit: still invalid_output, not a pending grade with its evidence withheld.
    const over = implement(5_000, { ...old, maxGradeBytes: Math.ceil(size * 0.9) });
    expect([over.status, over.judgeItems.length]).toEqual(['invalid_output', 0]);
  });
});

describe('judge prompt refusal reasons', () => {
  it('names the request byte limit as size', () => {
    const items = [item('a', 'word '.repeat(100))];
    expect(reasonOf(items, { maxRequestBytes: 400 })).toBe('size');
    expect(reasonOf(items, { maxRequestBytes: 4_000 })).toBe('built');
  });
  it('names a context or item-count overflow as size', () => {
    expect(reasonOf([])).toBe('size');
    expect(reasonOf([item('a', 'x'), item('b', 'x')], { maxItems: 1 })).toBe('size');
  });
  it('names unavailable evidence, after truncated', () => {
    const missing = { ...item('a', 'x'), unavailableReason: 'missing_trusted_file_text' };
    expect(reasonOf([missing])).toBe('unavailable');
    expect(reasonOf([missing, { ...item('b', 'x'), truncated: true }])).toBe('truncated');
  });
  it('names a self-identifying excerpt as unblinded', () => {
    expect(reasonOf([item('a', 'Written by claude.')])).toBe('unblinded');
  });
  it('names a duplicate, empty or ill-formed item as invalid', () => {
    expect(reasonOf([item('a', 'x'), item('a', 'y')])).toBe('invalid');
    expect(reasonOf([item('a', '  ')])).toBe('invalid');
    expect(reasonOf([item('a', '\ud800')])).toBe('invalid');
  });
});
