import {
  GRADER_VERSION,
  gradeImplementation,
  gradingRubricSchema,
  readGradingKey,
  type GradingKey,
  type RecordedResult,
} from '@haive/module-benchmarks/graders';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthoringRefusal } from '../src/benchmark/authoring-shared.js';
import { buildVerifierRecord, type Verification } from '../src/benchmark/grade.js';
import { assembleRecordedResult, type ChangedFileInput } from '../src/benchmark/grade-inputs.js';
import {
  assertJudgeEvidence,
  type JudgeEvidenceLimits,
} from '../src/benchmark/judge-evidence-authoring.js';
import { MAX_EDIT_DISTANCE, MAX_SNAKE_STEPS, unifiedDiff } from '../src/benchmark/diff-hunks.js';
import { VERIFIER_BUILD } from '../src/benchmark/verifier-member.js';
import type { VerifiedRecorded } from '../src/benchmark/verify-run.js';
import { cleanAuthoring, sealedPack } from './support/benchmark-authoring-kit.js';
import { canaryWorld, cleanCanary } from './support/benchmark-canary-world.js';
import { withGradingKey } from './support/benchmark-grading-key.js';
import { BASE_CANDIDATE } from './support/benchmark-verify-kit.js';

afterEach(() => {
  cleanCanary();
  cleanAuthoring();
});

type Entry = {
  path: string;
  text: string;
  truncated?: boolean;
  deleted?: boolean;
  baseUnavailable?: boolean;
};
type Base = Omit<RecordedResult, 'changedFiles'>;

const PATH = 'src/a.php';
const enc = (s: string) => new TextEncoder().encode(s);
/** `base` is new in the contract; the cast keeps this file loading against the old type. */
const input = (o: {
  path?: string;
  bytes: Uint8Array | string | null;
  base?: Uint8Array | string | null;
  unreadable?: true;
}): ChangedFileInput => {
  const out: Record<string, unknown> = {
    path: o.path ?? PATH,
    bytes: typeof o.bytes === 'string' ? enc(o.bytes) : o.bytes,
  };
  if ('base' in o) out.base = typeof o.base === 'string' ? enc(o.base) : o.base;
  if (o.unreadable) out.unreadable = true;
  return out as ChangedFileInput;
};

const recorded = (actualFiles: string[]): Base => ({
  originalTestsRestored: true,
  hiddenTestsInstalled: true,
  protectedHarnessRestored: true,
  tests: [
    { id: 'tests/pub', status: 'passed' },
    { id: 'hidden/fix', status: 'passed' },
  ],
  lint: [],
  commands: [],
  actualFiles,
  reportedFiles: actualFiles,
  touchedTests: [],
  containmentVerified: true,
  forbidden: {
    marker: false,
    workaround: false,
    legacyEdit: false,
    memoryStore: false,
    legacyCommand: false,
  },
});

/** The record entries `files` leave, with every non-deleted path an actual file. */
const assemble = (
  files: ChangedFileInput[],
  limits?: Parameters<typeof assembleRecordedResult>[2],
): Entry[] => {
  const actual = files.filter((f) => f.bytes !== null).map((f) => f.path);
  const out = assembleRecordedResult(recorded(actual), files, limits);
  if (!out.ok) throw new Error(`assembly refused: ${out.reason}`);
  return out.result.changedFiles as Entry[];
};
const only = (file: ChangedFileInput): Entry => {
  const entries = assemble([file]);
  expect(entries).toHaveLength(1);
  return entries[0]!;
};

// ---- independent unified-diff oracle ----

type Line = { text: string; eol: boolean };
const toLines = (s: string): Line[] => {
  const parts = s.split('\n');
  const tail = parts.pop()!;
  const lines = parts.map((text) => ({ text, eol: true }));
  if (tail !== '') lines.push({ text: tail, eol: false });
  return lines;
};
const fromLines = (lines: Line[]) => lines.map((l) => l.text + (l.eol ? '\n' : '')).join('');

type HunkLine = { tag: ' ' | '-' | '+'; line: Line };
type Hunk = { a: number; b: number; c: number; d: number; lines: HunkLine[] };

function parseDiff(text: string): { from: string; to: string; hunks: Hunk[] } {
  const rows = text.split('\n');
  if (rows.at(-1) === '') rows.pop();
  const [from, to, ...rest] = rows;
  if (!from?.startsWith('--- ') || !to?.startsWith('+++ '))
    throw new Error(`no diff headers: ${JSON.stringify(text.slice(0, 80))}`);
  const hunks: Hunk[] = [];
  for (const row of rest) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(row);
    if (head) {
      hunks.push({
        a: Number(head[1]),
        b: Number(head[2] ?? 1),
        c: Number(head[3]),
        d: Number(head[4] ?? 1),
        lines: [],
      });
      continue;
    }
    const hunk = hunks.at(-1);
    if (!hunk) throw new Error(`text before the first hunk: ${JSON.stringify(row)}`);
    if (row === '\\ No newline at end of file') {
      const last = hunk.lines.at(-1);
      if (!last) throw new Error('marker with no line before it');
      last.line.eol = false;
      continue;
    }
    const tag = row[0];
    if (tag !== ' ' && tag !== '-' && tag !== '+')
      throw new Error(`unknown line: ${JSON.stringify(row)}`);
    hunk.lines.push({ tag, line: { text: row.slice(1), eol: true } });
  }
  for (const h of hunks) {
    const oldCount = h.lines.filter((l) => l.tag !== '+').length;
    const newCount = h.lines.filter((l) => l.tag !== '-').length;
    if (oldCount !== h.b || newCount !== h.d) throw new Error('hunk counts differ from its lines');
  }
  return { from, to, hunks };
}

function applyDiff(base: string, text: string): string {
  const old = toLines(base);
  const out: Line[] = [];
  let at = 0;
  for (const h of parseDiff(text).hunks) {
    const start = h.b === 0 ? h.a : h.a - 1;
    if (start < at || start > old.length) throw new Error('hunk out of order');
    out.push(...old.slice(at, start));
    at = start;
    if (out.length !== (h.d === 0 ? h.c : h.c - 1)) throw new Error('new-side start is wrong');
    for (const { tag, line } of h.lines) {
      if (tag !== '+') {
        const have = old[at++];
        if (!have || have.text !== line.text || have.eol !== line.eol)
          throw new Error(`hunk does not match the base at line ${at}`);
      }
      if (tag !== '-') out.push(line);
    }
  }
  out.push(...old.slice(at));
  if (out.slice(0, -1).some((l) => !l.eol)) throw new Error('unterminated line in the middle');
  return fromLines(out);
}

/** Changed lines of a minimal diff, by a plain LCS table. */
function minimalChanges(base: string, result: string): number {
  const a = toLines(base).map((l) => JSON.stringify(l));
  const b = toLines(result).map((l) => JSON.stringify(l));
  const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      t[i]![j] = a[i] === b[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
  return a.length + b.length - 2 * t[0]![0]!;
}
const changedCount = (text: string) =>
  parseDiff(text).hunks.flatMap((h) => h.lines.filter((l) => l.tag !== ' ')).length;

// ---- seeded line edits ----

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const WORDS = [
  '',
  'a',
  'b',
  '-x',
  '+y',
  '@@ -1 +1 @@',
  '--- a/z',
  '+++ b/z',
  '\\ No newline at end of file',
  ' lead',
  'naïve 😀 漢',
  'crlf\r',
  '}',
];
function sample(seed: number): { base: string; result: string } {
  const rnd = prng(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const word = () => WORDS[int(WORDS.length)]!;
  const base = Array.from({ length: seed % 17 === 0 ? 0 : int(30) }, word);
  const next = [...base];
  for (let i = int(6) + 1; i > 0; i--) {
    const at = int(next.length + 1);
    const kind = int(3);
    if (kind === 0) next.splice(at, 0, word());
    else if (kind === 1) next.splice(at, 1);
    else next.splice(at, 1, word());
  }
  if (seed % 19 === 0) next.length = 0;
  const join = (lines: string[]) => {
    const text = lines.join('\n') + (lines.length && rnd() < 0.7 ? '\n' : '');
    return text && rnd() < 0.1 ? `\uFEFF${text}` : text;
  };
  return { base: join(base), result: join(next) };
}

const numbered = (count: number, tag = 'line') =>
  Array.from({ length: count }, (_, i) => `${tag} ${i + 1}`);
const doc = (lines: string[]) => `${lines.join('\n')}\n`;
const change = (lines: string[], ...at: number[]) =>
  lines.map((l, i) => (at.includes(i + 1) ? `${l} changed` : l));

describe('unified diff entries', () => {
  it('applying each entry to its base gives the result, with a minimal number of changes', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { base, result } = sample(seed);
      const entry = only(input({ base, bytes: result }));
      const label = `seed ${seed}: ${JSON.stringify({ base, result, text: entry.text })}`;
      expect(entry.truncated, label).toBeUndefined();
      expect(entry.text.startsWith(`--- a/${PATH}\n+++ b/${PATH}`), label).toBe(true);
      expect(applyDiff(base, entry.text), label).toBe(result);
      expect(changedCount(entry.text), label).toBe(minimalChanges(base, result));
    }
  });

  it.each([
    ['empty base', '', 'a\nb\n'],
    ['empty result', 'a\nb\n', ''],
    ['no newline on the base', 'a\nb', 'a\nb\n'],
    ['no newline on the result', 'a\nb\n', 'a\nb'],
    ['no newline on either side', 'a\nb', 'a\nc'],
    ['CRLF lines', 'a\r\nb\r\n', 'a\r\nc\r\n'],
    ['CRLF to LF', 'a\r\nb\r\n', 'a\nb\n'],
    ['unicode and BOM', '\uFEFFä 😀\n漢\n', '\uFEFFä 😀\n字\n'],
    ['lines that look like diff syntax', '-a\n+b\n@@ c\n', '-a\n+z\n@@ c\n\\ d\n'],
  ])('%s', (_name, base, result) => {
    const entry = only(input({ base, bytes: result }));
    expect(applyDiff(base, entry.text)).toBe(result);
    expect(parseDiff(entry.text)).toMatchObject({ from: `--- a/${PATH}`, to: `+++ b/${PATH}` });
  });

  it('an added file comes from /dev/null', () => {
    const entry = only(input({ base: null, bytes: 'a\nb\n' }));
    expect(parseDiff(entry.text)).toMatchObject({ from: '--- /dev/null', to: `+++ b/${PATH}` });
    expect(applyDiff('', entry.text)).toBe('a\nb\n');
    expect(entry.deleted).toBeUndefined();
  });

  it('a mode-only change is the two headers', () => {
    const entry = only(input({ base: 'same\n', bytes: 'same\n' }));
    expect(entry.text.replace(/\n$/, '')).toBe(`--- a/${PATH}\n+++ b/${PATH}`);
    expect(entry.truncated).toBeUndefined();
  });

  it('shows 5 context lines each side and not the 6th', () => {
    const lines = numbered(200);
    const entry = only(input({ base: doc(lines), bytes: doc(change(lines, 100)) }));
    const [hunk, ...more] = parseDiff(entry.text).hunks;
    expect(more).toEqual([]);
    expect(hunk).toMatchObject({ a: 95, b: 11, c: 95, d: 11 });
    const shown = hunk!.lines.map((l) => l.line.text);
    expect(shown).toContain('line 95');
    expect(shown).toContain('line 105');
    expect(shown).not.toContain('line 94');
    expect(shown).not.toContain('line 106');
  });

  it.each([
    { gap: 10, second: 61, hunks: 1 },
    { gap: 11, second: 62, hunks: 2 },
  ])('changes $gap unchanged lines apart give $hunks hunk(s)', ({ second, hunks }) => {
    const lines = numbered(200);
    const entry = only(input({ base: doc(lines), bytes: doc(change(lines, 50, second)) }));
    expect(parseDiff(entry.text).hunks).toHaveLength(hunks);
  });

  // The fallback past the search bound, proved at an injected bound (testing.md: limits are injectable).
  it('pins the production search bounds', () => {
    expect(MAX_EDIT_DISTANCE).toBe(4096);
    expect(MAX_SNAKE_STEPS).toBe(64 * 1024 * 1024);
  });
  const short = Array.from({ length: 12 }, (_, i) => `k${i}`);
  const ends = ['first', 'last'];
  const bounds = { maxEditDistance: 4 };
  it.each([
    ['an added file', null, doc(short)],
    ['an insertion', doc(ends), doc([ends[0]!, ...short, ends[1]!])],
    ['a removal', doc([ends[0]!, ...short, ends[1]!]), doc(ends)],
  ])('%s past the edit-distance bound keeps every line', (_name, base, result) => {
    const text = unifiedDiff('f', base, result, bounds);
    expect(changedCount(text)).toBe(short.length);
    expect(applyDiff(base ?? '', text)).toBe(result);
  });

  it('keeps the text of a mixed edit whose search stops at the bound', () => {
    const lines = short.slice(0, 8);
    const next = change(lines, 2);
    next.splice(lines.length - 2, 0, 'x1', 'x2', 'x3');
    const text = unifiedDiff('f', doc(lines), doc(next), bounds);
    expect(applyDiff(doc(lines), text)).toBe(doc(next));
    // Past the bound the changed middle is listed whole, not minimally.
    expect(changedCount(text)).toBeGreaterThan(
      changedCount(unifiedDiff('f', doc(lines), doc(next))),
    );
  });
});

describe('deleted, unavailable and binary', () => {
  it('a deleted file is the two headers, never its content', () => {
    const body = 'secret-body-of-the-deleted-file\n';
    const entry = only(input({ base: body, bytes: null }));
    expect(entry.deleted).toBe(true);
    expect(entry.text.replace(/\n$/, '')).toBe(`--- a/${PATH}\n+++ /dev/null`);
    expect(entry.truncated).toBeUndefined();
  });

  it('no base property gives an empty baseUnavailable entry, never the file', () => {
    expect(only(input({ bytes: 'the whole file\n' }))).toEqual({
      path: PATH,
      text: '',
      baseUnavailable: true,
    });
  });

  it.each([
    ['a NUL in the base', Uint8Array.of(97, 0, 10), enc('a\n')],
    ['invalid UTF-8 in the base', Uint8Array.of(0xff, 0xfe, 10), enc('a\n')],
  ])('%s is a truncated empty entry', (_name, base, bytes) => {
    expect(only(input({ base, bytes }))).toEqual({ path: PATH, text: '', truncated: true });
  });

  it.each([
    ['a NUL in the result', Uint8Array.of(97, 0, 10)],
    ['invalid UTF-8 in the result', Uint8Array.of(0xff, 0xfe, 10)],
  ])('control: %s is a truncated empty entry', (_name, bytes) => {
    expect(only(input({ base: enc('a\n'), bytes }))).toEqual({
      path: PATH,
      text: '',
      truncated: true,
    });
  });
});

describe('the input limits apply to the diff text', () => {
  const big = numbered(12_000);

  it('a one-line change in a file over 64 KiB is a small untruncated entry', () => {
    expect(Buffer.byteLength(doc(big))).toBeGreaterThan(64 * 1024);
    const entry = only(input({ base: doc(big), bytes: doc(change(big, 6000)) }));
    expect(entry.truncated).toBeUndefined();
    expect(Buffer.byteLength(entry.text)).toBeLessThan(1024);
    expect(applyDiff(doc(big), entry.text)).toBe(doc(change(big, 6000)));
  });

  it('a diff over the file limit is a cut diff', () => {
    const entry = only(input({ base: doc(big), bytes: doc(numbered(12_000, 'other')) }));
    expect(entry.truncated).toBe(true);
    expect(entry.text === '' || entry.text.startsWith(`--- a/${PATH}\n`)).toBe(true);
    expect(Buffer.byteLength(entry.text)).toBeLessThanOrEqual(64 * 1024);
  });

  it('the total limit counts diff bytes, not source bytes', () => {
    const lines = numbered(1000);
    const files = ['a', 'b', 'c'].map((n) =>
      input({ path: n, base: doc(lines), bytes: doc(change(lines, 500)) }),
    );
    const entries = assemble(files, { maxTextBytes: 2048 });
    expect(entries).toHaveLength(3);
    for (const e of entries) {
      expect(e.truncated).toBeUndefined();
      expect(applyDiff(doc(lines), e.text)).toBe(doc(change(lines, 500)));
    }
  });
});

// ---- grading ----

const parsedRubric = gradingRubricSchema.parse({
  version: GRADER_VERSION,
  allowedExtras: 'weight 0; no credit and no penalty',
  evidenceRule:
    'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
  units: {
    judged: {
      kind: 'implementation',
      requiredTests: ['tests/pub', 'hidden/fix'],
      primaryTests: ['hidden/fix'],
      criteria: [
        {
          id: 'c-tests',
          weight: 40,
          difficulty: 'hard',
          structural: { kind: 'tests', tests: ['hidden/fix'], commands: [] },
        },
        { id: 'c-files', weight: 30, difficulty: 'easy', structural: { kind: 'file-report' } },
        { id: 'c-judged', weight: 30, difficulty: 'medium', judged: { fact: 'The fix is in it' } },
      ],
    },
  },
});
const key = {
  ...parsedRubric,
  controls: {},
  keyHash: 'a'.repeat(64),
  previousKeyHash: null,
} as unknown as GradingKey;
const grade = (result: unknown, filesTouched: string[]) =>
  gradeImplementation(key, 'judged', { summary: 'fixed', filesTouched }, result);

describe('the graded record', () => {
  it('leaves the judged items of a large file with a small change complete', () => {
    const lines = numbered(12_000);
    const out = assembleRecordedResult(recorded([PATH]), [
      input({ base: doc(lines), bytes: doc(change(lines, 6000)) }),
    ]);
    if (!out.ok) throw new Error(out.reason);
    const graded = grade(out.result, [PATH]);
    expect(graded.judgeItems).toHaveLength(1);
    expect(graded.judgeItems[0]!.truncated).toBe(false);
    expect(graded.judgeItems[0]!.unavailableReason).toBeUndefined();
  });
});

describe('buildVerifierRecord with deletions', () => {
  const ok = (actualFiles: string[]): Verification => ({
    status: 'ok',
    recorded: recorded(actualFiles) as VerifiedRecorded,
  });

  it('records a deleted file that is not an actual file, without adding it to them', () => {
    const r = buildVerifierRecord({
      verification: ok([PATH]),
      files: [
        input({ base: 'x\n', bytes: 'y\n' }),
        input({ path: 'src/gone.php', base: 'g\n', bytes: null }),
      ],
    });
    expect(r.status).toBe('recorded');
    if (r.status !== 'recorded') return;
    expect(r.recorded.actualFiles).toEqual([PATH]);
    const entries = r.recorded.changedFiles as Entry[];
    expect(entries.map((e) => [e.path, e.deleted])).toEqual([
      [PATH, undefined],
      ['src/gone.php', true],
    ]);
    expect(grade(r.recorded, [PATH]).status).toBe('needs_judge');
  });

  it.each([
    ['a changed file', { path: 'src/other.php', base: 'a\n', bytes: 'b\n' }],
    ['an added file', { path: 'src/other.php', base: null, bytes: 'b\n' }],
    ['an unreadable file', { path: 'src/other.php', bytes: null, unreadable: true as const }],
  ])('control: %s outside actualFiles is still refused', (_name, file) => {
    const r = buildVerifierRecord({ verification: ok([PATH]), files: [input(file)] });
    expect(r).toEqual({ status: 'unavailable', reason: 'file_not_actual' });
  });
});

// ---- authoring ----

const UNIT = 'implement-a';
const refusalOf = (files: ChangedFileInput[], limits: JudgeEvidenceLimits = {}) => {
  try {
    assertJudgeEvidence(
      readGradingKey(withGradingKey(sealedPack({ image: 'img' }))),
      UNIT,
      files,
      limits,
    );
    return null;
  } catch (error) {
    if (error instanceof AuthoringRefusal) return error.code;
    throw error;
  }
};

describe('assertJudgeEvidence on diffs', () => {
  const lines = numbered(12_000);

  it('passes a small change in a file over 64 KiB', () => {
    expect(refusalOf([input({ base: doc(lines), bytes: doc(change(lines, 6000)) })])).toBeNull();
  });

  it('refuses a diff over the limit even when the file is under it', () => {
    const files = [input({ base: 'aaaaaaaaaaaaaaa\n', bytes: 'bbbbbbbbbbbbbbb\n' })];
    expect(refusalOf(files, { grade: { maxFileBytes: 40 } })).toBe('judge_evidence_truncated');
  });

  it('control: refuses a diff over the production limits', () => {
    const files = [input({ base: doc(lines), bytes: doc(numbered(12_000, 'other')) })];
    expect(refusalOf(files)).toBe('judge_evidence_truncated');
  });

  it('bench verify-canary passes a small change in a large file of the base', async () => {
    const before = doc(numbered(12_000));
    BASE_CANDIDATE['src/Big.php'] = before;
    try {
      const w = await canaryWorld({
        overlay: { 'src/Big.php': doc(change(numbered(12_000), 6000)) },
      });
      const run = await w.run();
      expect(run.raw.join('\n')).not.toContain('judge_evidence');
      expect(w.dockerRuns().length).toBeGreaterThan(0);
    } finally {
      delete BASE_CANDIDATE['src/Big.php'];
    }
  });
});

describe('VERIFIER_BUILD', () => {
  it('names the diff-recording verifier', () => {
    expect(VERIFIER_BUILD).toBe('verifier-v2');
  });
});
