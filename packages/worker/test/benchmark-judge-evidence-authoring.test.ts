import { readdir } from 'node:fs/promises';
import { readGradingKey } from '@haive/module-benchmarks/graders';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthoringRefusal } from '../src/benchmark/authoring-shared.js';
import {
  assertJudgeEvidence,
  type JudgeEvidenceLimits,
} from '../src/benchmark/judge-evidence-authoring.js';
import { cleanAuthoring, marked, sealedPack } from './support/benchmark-authoring-kit.js';
import { canaryWorld, cleanCanary } from './support/benchmark-canary-world.js';
import { withGradingKey, type UnitKeyOverride } from './support/benchmark-grading-key.js';

afterEach(() => {
  cleanCanary();
  cleanAuthoring();
});

const KIB = 1024;
const UNIT = 'implement-a';
const text = (bytes: number) => 'x'.repeat(bytes);

describe('assertJudgeEvidence: judged points that could never be scored', () => {
  const small: JudgeEvidenceLimits = {
    grade: { maxFiles: 4, maxFileBytes: 160, maxTextBytes: 400 },
  };
  const keyWith = (units: Record<string, UnitKeyOverride> = {}) =>
    readGradingKey(withGradingKey(sealedPack({ image: 'img' }), units));
  const filesOf = (entries: Record<string, string>) =>
    Object.entries(entries).map(([path, body]) => ({ path, bytes: Buffer.from(body), base: null }));
  const sized = (count: number, bytes: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/F${i}.php`, text(bytes)]));
  const refusalOf = (
    entries: Record<string, string>,
    units?: Record<string, UnitKeyOverride>,
    limits: JudgeEvidenceLimits = small,
  ) => {
    try {
      assertJudgeEvidence(keyWith(units), UNIT, filesOf(entries), limits);
      return null;
    } catch (error) {
      if (error instanceof AuthoringRefusal) return { code: error.code, detail: error.detail };
      throw error;
    }
  };
  const truncated = (cause: string) => ({
    code: 'judge_evidence_truncated',
    detail: { unit: UNIT, cause },
  });

  it('passes a reference under every limit', () => {
    expect(refusalOf({ 'src/Fix.php': text(32) })).toBeNull();
  });

  it.each([
    ['file_count', sized(5, 8), small],
    ['file_bytes', sized(1, 161), small],
    ['total_text', sized(3, 60), small],
    ['not_text', { 'src/Fix.php': 'a\u0000b' }, small],
    ['excerpt', sized(1, 32), { ...small, grader: { maxExcerptChars: 16 } }],
  ])('refuses a truncated item with cause %s', (cause, entries, limits) => {
    expect(refusalOf(entries, undefined, limits)).toEqual(truncated(cause));
  });

  it('refuses a reference with no changed file text', () => {
    let refused: unknown;
    try {
      // No original, so the reference leaves an entry without text.
      assertJudgeEvidence(keyWith(), UNIT, [{ path: 'src/Fix.php', bytes: Buffer.from('x') }]);
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({
      code: 'judge_evidence_unavailable',
      detail: { unit: UNIT, cause: 'missing_base_text' },
    });
  });

  it('does not look at the files of a unit with no judged criterion', () => {
    const units: Record<string, UnitKeyOverride> = {
      [UNIT]: { criteria: (all) => all.filter((c) => !c.judged) },
    };
    expect(refusalOf({ 'src/Fix.php': text(65) }, units)).toBeNull();
  });

  const shared = { 'src/Fix.php': text(8), 'src/Other.php': text(161) };
  const claims = (mine: string[], other: string[]): Record<string, UnitKeyOverride> => ({
    [UNIT]: { actualFiles: mine },
    'triage-a': { implementation: true, actualFiles: other },
  });

  it('leaves out a file only another implementation unit claims', () => {
    expect(refusalOf(shared, claims(['src/Fix.php'], ['src/Other.php']))).toBeNull();
  });

  it.each([
    ['this unit claims', ['src/Other.php'], ['src/Fix.php']],
    ['both units claim', ['src/Other.php'], ['src/Other.php']],
    ['every changed file is foreign, and', [], ['src/Fix.php', 'src/Other.php']],
  ])('refuses a large file that %s', (_name, mine, other) => {
    expect(refusalOf(shared, claims(mine, other))).toEqual(truncated('file_bytes'));
  });
});

describe('bench verify-canary: the judge evidence check', () => {
  it('refuses before any container, releases both trees and prints no file text', async () => {
    const mark = marked('file-body');
    const w = await canaryWorld({ overlay: { 'src/Fix.php': `${mark}${text(64 * KIB)}` } });
    const run = await w.run();
    expect(run.code).toBe(3);
    expect(run.raw).toEqual([
      `{"result":"refused","code":"judge_evidence_truncated","detail":{"unit":"${UNIT}","cause":"file_bytes"}}`,
    ]);
    expect([...run.raw, ...run.err].join('\n')).not.toContain(mark);
    expect(w.dockerRuns()).toEqual([]);
    expect(w.restoreCalls.map((call) => call.released)).toEqual([true, true]);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  });

  it('keeps the named refusal for a reference tree past the snapshot limits', async () => {
    const tooDeep = `src/${'d/'.repeat(16)}F.php`;
    const w = await canaryWorld({ overlay: { [tooDeep]: text(8) } });
    const run = await w.run();
    expect(run).toMatchObject({ code: 3, raw: ['{"result":"refused","code":"limit"}'] });
    expect(w.dockerRuns()).toEqual([]);
  });

  it('refuses an unreadable grading key before restoring anything', async () => {
    const w = await canaryWorld({ unreadableKey: true });
    const run = await w.run();
    expect(run).toMatchObject({ code: 3, raw: ['{"result":"refused","code":"pack_invalid"}'] });
    expect(w.restoreCalls).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });
});
