import {
  GRADER_VERSION,
  gradeImplementation,
  gradingRubricSchema,
  type GradingKey,
  type RecordedResult,
} from '@haive/module-benchmarks/graders';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { describe, expect, it } from 'vitest';
import { buildVerifierRecord, type Verification as VerifierInput } from '../src/benchmark/grade.js';
import type { ChangedFileInput } from '../src/benchmark/grade-inputs.js';
import type { assembleRecorded, VerifiedRecorded } from '../src/benchmark/verify-run.js';
import type { ProtectedVerifyResult } from '../src/benchmark/protected-verify.js';

type Verification = ReturnType<typeof assembleRecorded>;
type Base = Omit<RecordedResult, 'changedFiles'>;
const enc = (s: string) => new TextEncoder().encode(s);
const file = (path: string, text: string): ChangedFileInput => ({
  path,
  bytes: enc(text),
  base: null,
});
/** What the record holds up to the first character of an added one-line file. */
const addedHead = (path: string) => `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+`;
const noForbidden = {
  marker: false,
  workaround: false,
  legacyEdit: false,
  memoryStore: false,
  legacyCommand: false,
};
const baseOf = (over: Partial<Base> = {}): Base => ({
  originalTestsRestored: true,
  hiddenTestsInstalled: true,
  protectedHarnessRestored: true,
  tests: [
    { id: 'tests/pub', status: 'passed' },
    { id: 'hidden/fix', status: 'passed' },
  ],
  lint: [],
  commands: [],
  actualFiles: ['src/a.php', 'src/b.php'],
  reportedFiles: ['src/a.php', 'src/b.php'],
  touchedTests: [],
  containmentVerified: true,
  forbidden: noForbidden,
  ...over,
});
const verified = (recorded: Base) => recorded as VerifiedRecorded;
const ok = (over: Partial<Base> = {}): Verification => ({
  status: 'ok',
  recorded: verified(baseOf(over)),
});
const files = [file('src/b.php', '<?php // b'), file('src/a.php', '<?php // a')];

// Minimal synthetic key, parsed through the real schema so a wrong shape fails loudly.
const structural = [
  {
    id: 'c-tests',
    weight: 40,
    difficulty: 'hard',
    structural: { kind: 'tests', tests: ['hidden/fix'], commands: [] },
  },
  { id: 'c-files', weight: 30, difficulty: 'medium', structural: { kind: 'file-report' } },
  { id: 'c-contain', weight: 30, difficulty: 'easy', structural: { kind: 'containment' } },
];
const judged = {
  id: 'c-judged',
  weight: 30,
  difficulty: 'medium',
  judged: { fact: 'The fix is in a.php' },
};
const unitBase = {
  kind: 'implementation',
  requiredTests: ['tests/pub', 'hidden/fix'],
  primaryTests: ['hidden/fix'],
};
const parsedRubric = gradingRubricSchema.parse({
  version: GRADER_VERSION,
  allowedExtras: 'weight 0; no credit and no penalty',
  evidenceRule:
    'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
  units: {
    scored: { ...unitBase, criteria: structural },
    judged: { ...unitBase, criteria: [...structural, judged] },
  },
});
const key = {
  ...parsedRubric,
  controls: {},
  keyHash: 'a'.repeat(64),
  previousKeyHash: null,
} as unknown as GradingKey;
const output = { summary: 'fixed', filesTouched: ['src/a.php', 'src/b.php'] };
const recordOf = (v: Verification, f: ChangedFileInput[] = files) => {
  const r = buildVerifierRecord({ verification: v, files: f });
  if (r.status !== 'recorded') throw new Error(`expected recorded, got ${r.reason}`);
  return r.recorded;
};
const grade = (recorded: unknown, unit = 'scored') =>
  gradeImplementation(key, unit, output, recorded);

describe('buildVerifierRecord, pure controls', () => {
  it.each(['incomplete_results', 'cleanup_unverified', 'tree_changed'] as const)(
    'verification unavailable (%s) is unavailable, and that is not a partial record',
    (reason) => {
      const r = buildVerifierRecord({ verification: { status: 'unavailable', reason }, files });
      expect(r).toEqual({ status: 'unavailable', reason });
      // The unavailable value is undefined/null to the grader; a partial record is invalid.
      expect(grade(undefined).status).toBe('unavailable');
      expect(grade(null).status).toBe('unavailable');
      expect(grade({}).status).toBe('invalid_output');
    },
  );
  it('oversized metadata is unavailable', () => {
    const big = ok({ touchedTests: Array.from({ length: 40 }, (_, i) => `t/${i}.php`) });
    const r = buildVerifierRecord({ verification: big, files, limits: { maxMetadataBytes: 100 } });
    expect(r).toEqual({ status: 'unavailable', reason: 'metadata_too_large' });
  });
  it('an oversized record is unavailable', () => {
    const r = buildVerifierRecord({ verification: ok(), files, limits: { maxRecordBytes: 100 } });
    expect(r).toEqual({ status: 'unavailable', reason: 'record_too_large' });
  });
  it('a changed file outside actualFiles is unavailable, its twin inside is recorded', () => {
    const outside = buildVerifierRecord({
      verification: ok(),
      files: [...files, file('src/other.php', 'x')],
    });
    expect(outside).toEqual({ status: 'unavailable', reason: 'file_not_actual' });
    const inside = buildVerifierRecord({ verification: ok(), files });
    expect(inside.status).toBe('recorded');
    // Without the refusal the grader would call such a record invalid.
    const forged = { ...baseOf(), changedFiles: [{ path: 'src/other.php', text: 'x' }] };
    expect(grade(forged).status).toBe('invalid_output');
  });
  it('a duplicate path is unavailable', () => {
    const r = buildVerifierRecord({
      verification: ok(),
      files: [...files, file('src/a.php', 'z')],
    });
    expect(r).toEqual({ status: 'unavailable', reason: 'duplicate_path' });
  });
  it('sorts entries, flags binary and oversize as truncated, deterministically', () => {
    const input = [
      { path: 'src/b.php', bytes: new Uint8Array([0, 1, 2]), base: null },
      file('src/a.php', 'x'.repeat(50)),
    ];
    const cap = addedHead('src/a.php').length + 10;
    const a = buildVerifierRecord({
      verification: ok(),
      files: input,
      limits: { maxFileBytes: cap },
    });
    const b = buildVerifierRecord({
      verification: ok(),
      files: [...input].reverse(),
      limits: { maxFileBytes: cap },
    });
    expect(a).toEqual(b);
    if (a.status !== 'recorded') throw new Error('expected recorded');
    expect(a.recorded.changedFiles).toEqual([
      { path: 'src/a.php', text: addedHead('src/a.php') + 'x'.repeat(10), truncated: true },
      { path: 'src/b.php', text: '', truncated: true },
    ]);
  });
  it('a path with an escape never reaches the record', () => {
    const r = buildVerifierRecord({ verification: ok(), files: [file('../etc/x', 'x')] });
    expect(r).toEqual({ status: 'unavailable', reason: 'file_not_actual' });
  });
});

describe('end to end through gradeImplementation', () => {
  it('all tests passed with trusted text is a scored grade', () => {
    const g = grade(recordOf(ok()));
    expect(g.status).toBe('graded');
    expect(g.score).toBe(100);
  });
  it('a required test unavailable is an unavailable grade', () => {
    const g = grade(
      recordOf(
        ok({
          tests: [
            { id: 'tests/pub', status: 'passed' },
            { id: 'hidden/fix', status: 'unavailable' },
          ],
        }),
      ),
    );
    expect(g.status).toBe('unavailable');
  });
  it('a required test missing is never scored', () => {
    const g = grade(recordOf(ok({ tests: [{ id: 'tests/pub', status: 'passed' }] })));
    expect(g.status).toBe('invalid_output');
  });
  it('skipped and duplicated required tests are invalid', () => {
    const skipped = ok({
      tests: [
        { id: 'tests/pub', status: 'passed' },
        { id: 'hidden/fix', status: 'skipped' },
      ],
    });
    expect(grade(recordOf(skipped)).status).toBe('invalid_output');
    const dup = ok({
      tests: [
        { id: 'tests/pub', status: 'passed' },
        { id: 'hidden/fix', status: 'passed' },
        { id: 'hidden/fix', status: 'passed' },
      ],
    });
    expect(grade(recordOf(dup)).status).toBe('invalid_output');
  });
  it('trusted text present: positive judged items are measurable, absent: unmeasured', () => {
    const withText = grade(recordOf(ok()), 'judged');
    expect(withText.status).toBe('needs_judge');
    expect(withText.judgeItems.map((i) => i.unavailableReason)).toEqual([undefined]);
    expect(withText.judgeItems[0]!.truncated).toBeFalsy();
    const noText = grade(recordOf(ok(), []), 'judged');
    expect(noText.judgeItems.map((i) => i.unavailableReason)).toEqual([
      'missing_trusted_file_text',
    ]);
  });
  it('a truncated entry leaves judge items unmeasured', () => {
    const r = buildVerifierRecord({
      verification: ok(),
      files: [file('src/a.php', 'y'.repeat(50))],
      limits: { maxFileBytes: 10 },
    });
    if (r.status !== 'recorded') throw new Error('expected recorded');
    const g = grade(r.recorded, 'judged');
    expect(g.judgeItems[0]!.truncated).toBe(true);
    expect(g.coverage?.unresolved).toEqual([
      { criterionId: 'c-judged', reason: 'truncated_excerpt' },
    ]);
  });
  it('tree not verified is never scored', () => {
    const v = buildVerifierRecord({
      verification: { status: 'unavailable', reason: 'tree_changed' },
      files,
    });
    expect(v).toEqual({ status: 'unavailable', reason: 'tree_changed' });
    // The caller maps an unavailable record to undefined for the grader.
    const g = grade(v.status === 'recorded' ? v.recorded : undefined);
    expect(g.status).toBe('unavailable');
    expect(g.score).toBeNull();
  });
  it('originalTestsRestored false handed straight to the grader is invalid, so the gate is upstream', () => {
    const forged = recordOf(ok());
    const g = grade({ ...forged, originalTestsRestored: false });
    expect(g.status).toBe('invalid_output');
    expect(g.score).toBe(0);
  });
  it('a forbidden marker is invalid', () => {
    const g = grade(recordOf(ok({ forbidden: { ...noForbidden, marker: true } })));
    expect(g.status).toBe('invalid_output');
  });
});

describe('composition with the protected verification result', () => {
  const evidence: ProtectedVerifyResult['evidence'] = {
    invocations: [],
    cleanup: 'verified',
    treeHash: { before: 'a', after: 'a' },
    retainScratch: false,
  };
  it('a hand-built ok value is not a verified record (typecheck proves it)', () => {
    // @ts-expect-error: only assembleRecorded produces a verified record
    const forged: VerifierInput = { status: 'ok', recorded: baseOf() };
    expect(forged.status).toBe('ok');
  });
  it('a ProtectedVerifyResult is accepted as the verification input (typecheck proves it)', () => {
    const okResult: ProtectedVerifyResult = {
      status: 'ok',
      recorded: verified(baseOf()),
      evidence,
    };
    const r = buildVerifierRecord({ verification: okResult, files });
    expect(r.status).toBe('recorded');
    expect(grade(r.status === 'recorded' ? r.recorded : undefined).status).toBe('graded');
  });
  it('an unavailable ProtectedVerifyResult is unavailable, never a partial record', () => {
    const bad: ProtectedVerifyResult = {
      status: 'unavailable',
      reason: 'cleanup_unverified',
      evidence: { ...evidence, cleanup: 'unverified', retainScratch: true },
    };
    const r = buildVerifierRecord({ verification: bad, files });
    expect(r).toEqual({ status: 'unavailable', reason: 'cleanup_unverified' });
    expect(grade(r.status === 'recorded' ? r.recorded : undefined).status).toBe('unavailable');
  });
});

describe('candidate-fault verification: invalid, never unavailable', () => {
  const invalidOf = (reason: string) => ({ status: 'invalid', reason }) as unknown as Verification;
  const withCandidateArrays = () =>
    ok({
      touchedTests: Array.from({ length: 40 }, (_, i) => `tests/t${i}.php`),
      actualFiles: [
        'src/a.php',
        'src/b.php',
        ...Array.from({ length: 20 }, (_, i) => `src/g${i}.php`),
      ],
    });
  // The same record with the candidate-supplied arrays emptied: the plan-owned skeleton.
  const emptied = (v: Verification) => {
    if (v.status !== 'ok') throw new Error('expected ok');
    return { ...v.recorded, actualFiles: [], reportedFiles: [], touchedTests: [] };
  };
  const metadataBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const recordBytes = (value: unknown) =>
    Buffer.byteLength(canonicalJson({ ...(value as object), changedFiles: [] }));

  it('an invalid verification is a tombstone record the grader grades invalid_output, score 0', () => {
    const r = buildVerifierRecord({ verification: invalidOf('lint_limit'), files });
    expect(r).toMatchObject({
      status: 'invalid',
      reason: 'lint_limit',
      recorded: {
        originalTestsRestored: false,
        hiddenTestsInstalled: false,
        protectedHarnessRestored: false,
        containmentVerified: false,
        tests: [],
        lint: [],
        commands: [],
        actualFiles: [],
        reportedFiles: [],
        touchedTests: [],
        forbidden: { ...noForbidden },
      },
    });
    const recorded = (r as { recorded?: unknown }).recorded;
    for (const unit of ['scored', 'judged']) {
      const g = grade(recorded, unit);
      expect(g.status).toBe('invalid_output');
      expect(g.score).toBe(0);
    }
  });
  it('twin: an ok verification of the same shape is a recorded result, not invalid', () => {
    const r = buildVerifierRecord({ verification: ok(), files });
    expect(r.status).toBe('recorded');
    expect(grade(recordOf(ok())).status).toBe('graded');
  });
  it('twin: an unavailable verification is still unavailable, not invalid', () => {
    const r = buildVerifierRecord({
      verification: { status: 'unavailable', reason: 'tree_changed' },
      files,
    });
    expect(r).toEqual({ status: 'unavailable', reason: 'tree_changed' });
  });

  it('candidate arrays alone over maxMetadataBytes are invalid metadata_too_large', () => {
    const big = withCandidateArrays();
    const room = metadataBytes(emptied(big)) + 10;
    expect(metadataBytes((big as { recorded: unknown }).recorded)).toBeGreaterThan(room);
    const r = buildVerifierRecord({ verification: big, files, limits: { maxMetadataBytes: room } });
    expect(r).toMatchObject({ status: 'invalid', reason: 'metadata_too_large' });
    const recorded = (r as { recorded?: unknown }).recorded;
    expect(grade(recorded).status).toBe('invalid_output');
    expect(grade(recorded, 'judged').score).toBe(0);
  });
  it('twin: the same record with room for its arrays is recorded', () => {
    const big = withCandidateArrays();
    const room = metadataBytes((big as { recorded: unknown }).recorded) + 10;
    const r = buildVerifierRecord({ verification: big, files, limits: { maxMetadataBytes: room } });
    expect(r.status).toBe('recorded');
  });
  it('a limit so small that even the emptied record does not fit is unavailable', () => {
    const r = buildVerifierRecord({
      verification: withCandidateArrays(),
      files,
      limits: { maxMetadataBytes: 10 },
    });
    expect(r).toEqual({ status: 'unavailable', reason: 'metadata_too_large' });
  });

  it('candidate arrays alone over maxRecordBytes are invalid record_too_large', () => {
    const big = withCandidateArrays();
    const room = recordBytes(emptied(big)) + 20;
    expect(recordBytes((big as { recorded: unknown }).recorded)).toBeGreaterThan(room);
    const r = buildVerifierRecord({ verification: big, files, limits: { maxRecordBytes: room } });
    expect(r).toMatchObject({ status: 'invalid', reason: 'record_too_large' });
    expect(grade((r as { recorded?: unknown }).recorded).status).toBe('invalid_output');
  });
  it('twin: the same record with room for its arrays is recorded', () => {
    const big = withCandidateArrays();
    const room = recordBytes((big as { recorded: unknown }).recorded) + 20;
    const r = buildVerifierRecord({ verification: big, files, limits: { maxRecordBytes: room } });
    expect(r.status).toBe('recorded');
  });
  it('a record bound so small that even the emptied record does not fit is unavailable', () => {
    const r = buildVerifierRecord({
      verification: withCandidateArrays(),
      files,
      limits: { maxRecordBytes: 10 },
    });
    expect(r).toEqual({ status: 'unavailable', reason: 'record_too_large' });
  });
  it('a plan-owned array over the bound is not a candidate fault: unavailable', () => {
    const planOwned = ok({
      tests: Array.from({ length: 40 }, (_, i) => ({
        id: `tests/p${i}`,
        status: 'passed' as const,
      })),
    });
    const room = metadataBytes(emptied(planOwned)) - 10;
    const r = buildVerifierRecord({
      verification: planOwned,
      files,
      limits: { maxMetadataBytes: room },
    });
    expect(r).toEqual({ status: 'unavailable', reason: 'metadata_too_large' });
  });
  it('repeated report entries for one expected id are the candidate fault: invalid', () => {
    const id = `tests/${'x'.repeat(550)}`;
    const repeated = ok({
      tests: Array.from({ length: 250 }, () => ({ id, status: 'passed' as const })),
    });
    const room = metadataBytes({ ...emptied(repeated), tests: [{ id, status: 'passed' }] }) + 50;
    const r = buildVerifierRecord({
      verification: repeated,
      files,
      limits: { maxMetadataBytes: room },
    });
    expect(r).toMatchObject({ status: 'invalid', reason: 'metadata_too_large' });
  });
  it('twin: the plan own distinct ids overflowing the same bound stay unavailable', () => {
    const distinct = ok({
      tests: Array.from({ length: 250 }, (_, i) => ({
        id: `tests/${i}${'x'.repeat(550)}`,
        status: 'passed' as const,
      })),
    });
    const id = `tests/${'x'.repeat(550)}`;
    const room = metadataBytes({ ...emptied(distinct), tests: [{ id, status: 'passed' }] }) + 50;
    const r = buildVerifierRecord({
      verification: distinct,
      files,
      limits: { maxMetadataBytes: room },
    });
    expect(r).toEqual({ status: 'unavailable', reason: 'metadata_too_large' });
  });
});
