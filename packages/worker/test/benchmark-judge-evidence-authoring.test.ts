import { readdir } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanAuthoring, marked, type BenchRun } from './support/benchmark-authoring-kit.js';
import {
  canaryWorld,
  cleanCanary,
  type CanaryOptions,
  type CanaryWorld,
} from './support/benchmark-canary-world.js';

afterEach(() => {
  cleanCanary();
  cleanAuthoring();
});

const KIB = 1024;
const text = (bytes: number) => 'x'.repeat(bytes);
const files = (count: number, bytes: number): Record<string, string> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/F${i}.php`, text(bytes)]));

async function runWith(opts: CanaryOptions) {
  const w = await canaryWorld(opts);
  return { w, run: await w.run() };
}

async function expectRefused(w: CanaryWorld, run: BenchRun, code: string, cause: string) {
  expect(run.code).toBe(3);
  expect(run.raw).toEqual([
    `{"result":"refused","code":"${code}","detail":{"unit":"implement-a","cause":"${cause}"}}`,
  ]);
  expect(w.dockerRuns()).toEqual([]);
  expect(w.restoreCalls.map((call) => call.released)).toEqual([true, true]);
  expect(await readdir(w.scratchRoot)).toEqual([]);
}

function expectPassed(run: BenchRun) {
  expect(run.code).toBe(0);
  expect(run.lines).toMatchObject([{ result: 'canary', ok: true }]);
}

describe('bench verify-canary: judged points that could never be scored', () => {
  it('refuses a reference with one file over the per-file limit', async () => {
    const { w, run } = await runWith({ overlay: { 'src/Fix.php': text(64 * KIB + 1) } });
    await expectRefused(w, run, 'judge_evidence_truncated', 'file_bytes');
  });

  it('passes the same reference under every limit', async () => {
    const { run } = await runWith({ overlay: { 'src/Fix.php': text(32 * KIB) } });
    expectPassed(run);
  });

  it.each([
    ['excerpt', files(2, 40 * KIB)],
    ['total_text', files(5, 60 * KIB)],
    ['file_count', files(41, 8)],
    ['not_text', { 'src/Fix.php': 'a\u0000b' }],
  ])('refuses a truncated item with cause %s', async (cause, overlay) => {
    const { w, run } = await runWith({ overlay });
    await expectRefused(w, run, 'judge_evidence_truncated', cause);
  });

  it('refuses a reference with no changed file text', async () => {
    const { w, run } = await runWith({ overlay: { 'src/Empty.php': '' } });
    await expectRefused(w, run, 'judge_evidence_unavailable', 'missing_trusted_file_text');
  });

  it('does not look at the files of a unit with no judged criterion', async () => {
    const { run } = await runWith({
      overlay: { 'src/Fix.php': text(64 * KIB + 1) },
      keyUnits: { 'implement-a': { criteria: (all) => all.filter((c) => !c.judged) } },
    });
    expectPassed(run);
  });

  const shared = { 'src/Fix.php': text(8), 'src/Other.php': text(64 * KIB + 1) };
  const claims = (mine: string[], other: string[]): CanaryOptions => ({
    overlay: shared,
    keyUnits: {
      'implement-a': { actualFiles: mine },
      'triage-a': { implementation: true, actualFiles: other },
    },
  });

  it('leaves out a file only another implementation unit claims', async () => {
    const { run } = await runWith(claims(['src/Fix.php'], ['src/Other.php']));
    expectPassed(run);
  });

  it.each([
    ['this unit claims', ['src/Other.php'], ['src/Fix.php']],
    ['both units claim', ['src/Other.php'], ['src/Other.php']],
    ['every changed file is foreign, and', [], ['src/Fix.php', 'src/Other.php']],
  ])('refuses a large file that %s', async (_name, mine, other) => {
    const { w, run } = await runWith(claims(mine, other));
    await expectRefused(w, run, 'judge_evidence_truncated', 'file_bytes');
  });

  it('keeps the named refusal for a reference tree past the snapshot limits', async () => {
    const tooDeep = `src/${'d/'.repeat(16)}F.php`;
    const { w, run } = await runWith({ overlay: { [tooDeep]: text(8) } });
    expect(run).toMatchObject({ code: 3, raw: ['{"result":"refused","code":"limit"}'] });
    expect(w.dockerRuns()).toEqual([]);
  });

  it('refuses an unreadable grading key before restoring anything', async () => {
    const { w, run } = await runWith({ unreadableKey: true });
    expect(run).toMatchObject({ code: 3, raw: ['{"result":"refused","code":"pack_invalid"}'] });
    expect(w.restoreCalls).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });

  it('prints no file text in the refusal', async () => {
    const mark = marked('file-body');
    const { run } = await runWith({
      overlay: { 'src/Fix.php': `${mark}${text(64 * KIB)}` },
    });
    expect(run.code).toBe(3);
    expect([...run.raw, ...run.err].join('\n')).not.toContain(mark);
  });
});
