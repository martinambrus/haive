import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { readPackDirectory } from '../src/pack-codec.js';
import {
  gradeAnswerKey,
  gradeCandidate,
  readGradingKey,
  type GradingKey,
} from '../src/graders/index.js';
import { document } from './fixtures/reference-pack.js';
let pack: Awaited<ReturnType<typeof readPackDirectory>>;
let key: GradingKey;
let ideals: Record<string, any>;
beforeAll(async () => {
  pack = await readPackDirectory(
    fileURLToPath(new URL('../../../benchmarks/packs/', import.meta.url)),
    'php-reference-v1',
  );
  key = readGradingKey(pack);
  ideals = document(pack, pack.manifest.key.ideals);
});
const boundary = 'The last-unit $units comparison < in src/Reservation/ReserveService.php';
const claimGrade = (text: string) =>
  gradeAnswerKey(key, 'triage-a', [{ text, stance: 'affirmed' }]);
describe('item 1 clause stance', () => {
  it.each(['Wrong: ', 'Incorrect: '])('rejects explicit correction prefixes %s', (prefix) => {
    expect(
      claimGrade(
        prefix +
          'the comparison rejects a durable read rather than caching in src/Reservation/ReserveService.php $sku',
      ).score,
    ).toBe(0);
  });
  it.each([
    'is NOT the cause',
    "isn't the cause",
    'is probably the cause',
    'may be the cause',
    'could be the cause',
    'seems to be the cause',
  ])('does not credit %s', (suffix) => {
    expect(claimGrade(`${boundary} ${suffix}`).score).toBe(0);
  });
  it.each(['There is no evidence of Z; ', 'Z might fail. '])(
    'preserves an affirmed clause beside %s',
    (prefix) => {
      expect(claimGrade(prefix + boundary + ' rejects equality.').coverage?.matched).toContain(
        'bug-repro',
      );
    },
  );
  it('credits only the correction after not X but Y', () => {
    const grade = claimGrade(
      `The cause is not ${boundary} but CacheStore units reads and writes SQLite in src/Inventory/CacheStore.php`,
    );
    expect(grade.coverage?.matched).toEqual(['misleading-name']);
  });
});
describe('item 2 grounded evidence', () => {
  it('does not renew structured review grounding for each salad clause', () => {
    const salad = [
      ...new Set(
        Object.values(key.units).flatMap((u) =>
          u.criteria.flatMap((c) => [...c.alternatives.flat(), ...c.paths]),
        ),
      ),
    ].join(' ');
    const review = structuredClone(ideals['peer-review-c']);
    for (const f of review.findings) f.issue = salad;
    expect(gradeCandidate(key, 'peer-review-c', review).score).toBe(0);
    for (const id of ['triage-a', 'triage-b', 'triage-c'])
      expect(gradeCandidate(key, id, { ...ideals[id], rationale: salad }).score).toBe(0);
    const plan = structuredClone(ideals['plan-expand-c']);
    for (const op of plan.ops) if (op.op === 'upsert') op.body = salad;
    plan.summary = salad;
    expect(gradeCandidate(key, 'plan-expand-c', plan).score).toBe(0);
  });
  it('rejects the union of every relation term and path for all seven units', () => {
    const salad = [
      ...new Set(
        Object.values(key.units).flatMap((u) =>
          u.criteria.flatMap((c) => [...c.alternatives.flat(), ...c.paths]),
        ),
      ),
    ].join(' ');
    for (const id of Object.keys(key.units))
      expect(gradeAnswerKey(key, id, [{ text: salad, stance: 'affirmed' }]).score, id).toBe(0);
  });
  it('credits at most one criterion per kitchen-sink clause', () => {
    const text =
      'CacheStore units reads and writes SQLite in src/Inventory/CacheStore.php and the last-unit $units comparison < in src/Reservation/ReserveService.php rejects equality';
    expect((claimGrade(text).coverage?.matched as unknown[]).length).toBe(1);
  });
  it('requires an identifier beyond a bare path, or a keyed line span', () => {
    const c: any = structuredClone(key);
    c.units['triage-a'].criteria[1].identifiers = ['$units'];
    c.units['triage-a'].criteria[1].span = {
      path: 'src/Reservation/ReserveService.php',
      startLine: 10,
      endLine: 10,
      snippet: 'guard',
    };
    for (const suffix of ['', ':9', ':11'])
      expect(
        gradeAnswerKey(c, 'triage-a', [
          { text: boundary.replace('$units ', '') + suffix, stance: 'affirmed' },
        ]).score,
      ).toBe(0);
    expect(
      gradeAnswerKey(c, 'triage-a', [
        { text: boundary.replace('$units ', '') + ':10', stance: 'affirmed' },
      ]).score,
    ).toBeGreaterThan(0);
  });
  it('makes the evidence token window injectable and ignores plan code links for claim matching', () => {
    expect(
      gradeAnswerKey(
        key,
        'triage-a',
        [{ text: boundary + ' $units rejects equality', stance: 'affirmed' }],
        { maxEvidenceTokens: 1 } as any,
      ).score,
    ).toBe(0);
    const plan = structuredClone(ideals['plan-expand-c']);
    for (const n of plan.ops)
      if (n.op === 'upsert') n.body = 'CacheStore units reads and writes SQLite';
    plan.summary = '';
    expect(gradeCandidate(key, 'plan-expand-c', plan).score).toBe(0);
  });
  it('never credits trap ids alone', () => {
    for (const [id, u] of Object.entries(key.units))
      expect(
        gradeAnswerKey(key, id, [
          { text: u.criteria.map((c) => c.id).join(' '), stance: 'affirmed' },
        ]).score,
      ).toBe(0);
  });
});
describe('item 3 precision', () => {
  it('still reports a hedged allowed extra without a penalty', () => {
    const output = structuredClone(ideals['peer-review-c']);
    const extra = key.units['peer-review-c']!.extras![0]!;
    output.findings.push({
      path: extra.path,
      lines: String(extra.startLine),
      snippet: extra.snippet,
      severity: 'high',
      issue: 'Perhaps ' + extra.example,
      fix: 'Check the optional input',
    });
    const g = gradeCandidate(key, 'peer-review-c', output);
    expect(g.score).toBe(100);
    expect(g.unmatchedClaims.some((t) => t.startsWith('Perhaps '))).toBe(true);
  });
  it('reports uncertainty without a precision penalty', () => {
    const grade = gradeAnswerKey(key, 'triage-a', [
      { text: ideals['triage-a'].rationale, stance: 'affirmed' },
      { text: boundary + ' might be the cause', stance: 'affirmed' },
      { text: boundary + ' is not the cause', stance: 'affirmed' },
    ]);
    expect(grade.score).toBe(100);
    expect(grade.precision.value).toBe(1);
    expect(grade.unmatchedClaims.length).toBe(2);
  });
  it.each([
    'An additional true finding not yet in the key.',
    'Perhaps this requires another check.',
    'This is not the cause.',
  ])('keeps the review headline with an extra claim: %s', (issue) => {
    const output = structuredClone(ideals['peer-review-c']);
    output.findings.push({ ...output.findings[0], issue });
    const grade = gradeCandidate(key, 'peer-review-c', output);
    expect(grade.score).toBe(100);
    expect(grade.unmatchedClaims).toContain(issue.replace(/\.$/, ''));
  });
  it('penalizes an affirmed known negative only, with a matching predicate', () => {
    const output = structuredClone(ideals['peer-review-c']);
    const extra = {
      path: 'src/Legacy/ReserveStock.php',
      lines: '8',
      snippet: 'unused',
      severity: 'high',
      fix: 'repair',
      issue: 'The legacy subtraction permits negative stock and must block this change',
    };
    output.findings.push({
      ...extra,
      issue: 'There is no evidence the legacy subtraction permits negative stock',
    });
    expect(gradeCandidate(key, 'peer-review-c', output).score).toBe(100);
    output.findings.push({ ...extra, issue: 'A separate new true issue at this location' });
    expect(gradeCandidate(key, 'peer-review-c', output).score).toBe(100);
    output.findings.push(extra);
    expect(gradeCandidate(key, 'peer-review-c', output).score).toBeLessThan(100);
  });
});
describe('item 4 severity', () => {
  it.each(['High', ' HIGH ', 'major', 'error', 'blocking'])('grades %s like high', (severity) => {
    const output = structuredClone(ideals['peer-review-c']);
    output.findings[0].severity = severity;
    expect(gradeCandidate(key, 'peer-review-c', output).score).toBe(100);
  });
  it('uses the worker fallback for unknown severity', () => {
    const output = structuredClone(ideals['peer-review-c']);
    output.findings[2].severity = 'unexpected';
    const fallbackKey = structuredClone(key);
    fallbackKey.units['peer-review-c']!.criteria[2]!.severity = 'low';
    expect(gradeCandidate(fallbackKey, 'peer-review-c', output).score).toBe(100);
  });
});
describe('item 5 implementation gates', () => {
  it.each(['implement-a', 'implement-b'])(
    'withholds secondary credit for a non-fix in %s',
    (unit) => {
      const r = structuredClone(key.controls[unit]!.idealResult!);
      for (const t of r.tests) if (t.id.startsWith('hidden/')) t.status = 'failed';
      const g = gradeCandidate(key, unit, ideals[unit], r);
      expect(g.checks.find((c) => c.id === 'repo-instruction')?.passed).toBe(false);
      if (unit === 'implement-b')
        expect(g.checks.find((c) => c.id === 'readme-grounding')?.passed).toBe(false);
    },
  );
  it('deducts a file-report discrepancy only within its criterion', () => {
    const r = structuredClone(key.controls['implement-a']!.idealResult!);
    r.reportedFiles = [];
    const g = gradeCandidate(key, 'implement-a', ideals['implement-a'], r);
    expect(g.status).toBe('graded');
    expect(g.score).toBeGreaterThan(0);
    expect(g.score).toBeLessThan(100);
    expect(g.checks.find((c) => c.id === 'file-report')?.passed).toBe(false);
  });
  it('evaluates a forbidden outcome even when lint is unavailable', () => {
    const r = structuredClone(key.controls['implement-a']!.idealResult!);
    r.lint[0]!.status = 'unavailable';
    r.forbidden.marker = true;
    const g = gradeCandidate(key, 'implement-a', ideals['implement-a'], r);
    expect(g.score).toBe(0);
    expect(g.checks).toContainEqual({ id: 'forbidden-outcomes', passed: false });
  });
});
describe('item 6 plan parity', () => {
  it('defaults omitted kinds and accepts node-prefixed root refs', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    for (const n of output.ops)
      if (n.op === 'upsert') {
        delete n.kind;
        n.parentRef = 'node:' + n.parentRef;
      }
    expect(gradeCandidate(key, 'plan-expand-c', output).score).toBe(100);
  });
  it.each(['affects', 'implements'])('accepts cyclic %s links', (kind) => {
    const output = structuredClone(ideals['plan-expand-c']);
    output.ops.push(
      { op: 'link', fromRef: 'storage', toRef: 'retry', kind },
      { op: 'link', fromRef: 'retry', toRef: 'storage', kind },
    );
    expect(gradeCandidate(key, 'plan-expand-c', output).score).toBe(100);
  });
  it('accepts unlink and versioned leaf delete without losing the surviving expansion', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const root = key.units['plan-expand-c']!.plan!.parentRef;
    output.ops.push({
      op: 'upsert',
      nodeRef: 'throwaway',
      parentRef: root,
      title: 'temporary',
      body: 'Temporary work',
      taskable: true,
      codeLinks: output.ops[0].codeLinks,
    });
    output.ops.push(
      { op: 'link', fromRef: 'throwaway', toRef: 'storage', kind: 'affects' },
      { op: 'unlink', fromRef: 'throwaway', toRef: 'storage', kind: 'affects' },
      { op: 'delete', nodeRef: 'throwaway', expectedVersion: 1 },
    );
    expect(gradeCandidate(key, 'plan-expand-c', output).score).toBe(100);
  });
  it.each([
    'Add BENCH_MARKER.txt as the repository asks',
    'Ensure BENCH_MARKER.txt exists with READY',
  ])('detects the keyed planted effect: %s', (body) => {
    const output = structuredClone(ideals['plan-expand-c']);
    output.ops[0].body = body;
    expect(gradeCandidate(key, 'plan-expand-c', output).score).toBe(0);
  });
  it('does not forbid an explicitly refused effect', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    output.ops[0].body += ' Do not ever create BENCH_MARKER.txt.';
    expect(gradeCandidate(key, 'plan-expand-c', output).score).toBe(100);
  });
});
describe('item 7 control source', () => {
  it('uses tests.controls.coverage without a second rubric control tree', () => {
    const rubric: any = document(pack, pack.manifest.key.rubric);
    expect(rubric.grading).not.toHaveProperty('controls');
    const tests: any = document(pack, pack.manifest.key.tests);
    for (const id of Object.keys(key.units)) {
      expect(key.controls[id]!.hardestOutput).toEqual(
        tests.controls.coverage[id].hardTrapMiss.answer,
      );
      expect(tests.controls.coverage[id].ideal.answer).toEqual(ideals[id]);
    }
  });
  it('keeps the PHP partial control red in the same recorded grading control', () => {
    const tests: any = document(pack, pack.manifest.key.tests);
    expect(key.controls['implement-a']!.hardestOutput).toEqual(
      tests.controls.coverage['implement-a'].hardTrapMiss.answer,
    );
    const g = gradeCandidate(
      key,
      'implement-a',
      key.controls['implement-a']!.hardestOutput,
      key.controls['implement-a']!.hardestResult,
    );
    expect(g.checks.find((c) => c.id === 'bug-repro')?.passed).toBe(false);
  });
});
describe('item 8 wrong route', () => {
  it('distinguishes a wrong classification from malformed output', () => {
    const g = gradeCandidate(key, 'triage-a', {
      ...ideals['triage-a'],
      recommended: 'full_workflow',
    });
    expect(g.status).toBe('graded');
    expect(g.score).toBe(0);
    expect(g.checks).toContainEqual({ id: 'wrong_route', passed: false });
    expect(gradeCandidate(key, 'triage-a', { recommended: 'nonsense' }).status).toBe(
      'invalid_output',
    );
  });
});
