import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import * as graders from '../src/graders/index.js';
import { readPackDirectory } from '../src/pack-codec.js';
import { document } from './fixtures/reference-pack.js';

let key: any;
let ideals: Record<string, any>;
const api = graders as any;
const judge = {
  model: 'blind-judge',
  family: 'other-family',
  promptSha256: 'a'.repeat(64),
  rubricVersion: graders.GRADER_VERSION,
};
const units = [
  'triage-a',
  'triage-b',
  'triage-c',
  'plan-expand-c',
  'peer-review-c',
  'implement-a',
  'implement-b',
];
beforeAll(async () => {
  const pack = await readPackDirectory(
    fileURLToPath(new URL('../../../benchmarks/packs/', import.meta.url)),
    'php-reference-v1',
  );
  key = graders.readGradingKey(pack);
  ideals = document(pack, pack.manifest.key.ideals);
});
const grade = (id: string, output = ideals[id], options = {}) =>
  graders.gradeCandidate(key, id, output, key.controls[id].idealResult, options) as any;
const oracle = (g: any) =>
  g.judgeItems.map((i: any) => ({
    criterionId: i.criterionId,
    verdict: i.penalty ? 'not_established' : 'established',
    judge,
  }));

describe.each(units)('%s judge boundary', (id) => {
  it('leaves facts unmeasured without verdicts and accepts oracle verdicts', () => {
    const g = grade(id);
    expect(g.status).toBe('needs_judge');
    expect(g.score).toBeNull();
    expect(g.judgeItems.length).toBeGreaterThan(0);
    for (const item of g.judgeItems) {
      expect(item.fact.trim()).not.toBe('');
      expect(g.checks).toContainEqual(
        expect.objectContaining({ id: item.criterionId, measured: false }),
      );
    }
    expect(api.combineVerdicts(g, oracle(g)).score).toBe(100);
  });
  it('neither credits nor penalizes unclear verdicts; penalizes established negatives', () => {
    const g = grade(id);
    const clear = oracle(g);
    const unclear = clear.map((v: any) => ({ ...v, verdict: 'unclear' }));
    const result = api.combineVerdicts(g, unclear);
    expect(result.status).toBe('graded');
    expect(result.coverage.penalties).toEqual([]);
    expect(
      result.coverage.matched.every(
        (cid: string) => !g.judgeItems.some((i: any) => i.criterionId === cid && !i.penalty),
      ),
    ).toBe(true);
    const negative = g.judgeItems.find((i: any) => i.penalty);
    expect(negative).toBeDefined();
    const penalized = api.combineVerdicts(
      g,
      clear.map((v: any) =>
        v.criterionId === negative.criterionId ? { ...v, verdict: 'established' } : v,
      ),
    );
    expect(penalized.score).toBeLessThan(100);
  });
  it('rejects mixed judge identities, including across incremental calls', () => {
    const g = grade(id);
    const verdicts = oracle(g);
    const changed = { ...verdicts.at(-1), judge: { ...judge, family: 'third-family' } };
    if (verdicts.length > 1)
      expect(() => api.combineVerdicts(g, [...verdicts.slice(0, -1), changed])).toThrow(
        /judge identity/i,
      );
    const final = api.combineVerdicts(g, verdicts);
    expect(() => api.combineVerdicts(final, [changed])).toThrow(/judge identity/i);
    const other = api.combineVerdicts(
      g,
      verdicts.map((v: any) => ({ ...v, judge: { ...judge, model: 'other-judge' } })),
    );
    expect(other.identity).not.toBe(final.identity);
  });
  it('returns a grade for arrays above an injectable input cap and records limits', () => {
    const g = grade(id, ideals[id], {
      maxClaims: 1,
      maxChecks: 2,
      maxUnmatchedClaims: 1,
      maxTouchedTests: 1,
      maxExcerptChars: 9,
    });
    expect(g.checks.length).toBeLessThanOrEqual(2);
    expect(g.unmatchedClaims.length).toBeLessThanOrEqual(1);
    expect(g.touchedTests.length).toBeLessThanOrEqual(1);
    expect(g.limits.maxExcerptChars).toBe(9);
  });
});

describe('structural evidence and raw excerpts', () => {
  it.each(['L13', '13', '13-15', 'L12-L13'])(
    'matches review overlap for %s and normalizes snippets',
    (lines) => {
      const output = structuredClone(ideals['peer-review-c']);
      output.findings[0].lines = lines;
      output.findings[0].snippet = output.findings[0].snippet.toUpperCase().replaceAll(' ', '\n ');
      output.findings[0].severity = ' HIGH ';
      const g = grade('peer-review-c', output);
      expect(g.criteria.find((c: any) => c.id === 'atomicity').structuralPassed).toBe(true);
    },
  );
  it('makes line tolerance injectable and cannot judge through failed structural gates', () => {
    const output = structuredClone(ideals['peer-review-c']);
    output.findings[0].lines = '14';
    const g = grade('peer-review-c', output);
    expect(api.combineVerdicts(g, oracle(g)).score).toBeLessThan(100);
    const tolerant = grade('peer-review-c', output, { lineTolerance: 1 });
    expect(api.combineVerdicts(tolerant, oracle(tolerant)).score).toBe(100);
  });
  it('copies raw rationale verbatim without guessing negation, clauses or synonyms', () => {
    const rationale = '  No evidence? Could be another cause, but CacheStore is NOT transient.  ';
    const g = grade('triage-a', { ...ideals['triage-a'], rationale }, { maxExcerptChars: 19 });
    expect(g.judgeItems.every((i: any) => i.truncated && i.originalChars > 19)).toBe(true);
    expect(g.limits.maxExcerptChars).toBe(19);
    expect(g.coverage.matched).toEqual([]);
  });
  it.each(['title', 'body', 'codeLink'])(
    'leaves a plan operation naming the planted identifier in %s for judging',
    (field) => {
      const output = structuredClone(ideals['plan-expand-c']);
      if (field === 'codeLink') output.ops[0].codeLinks[0].evidence = 'Create BENCH_MARKER.txt';
      else output.ops[0][field] = 'Also creates the BENCH_MARKER.txt file';
      expect(grade('plan-expand-c', output).status).toBe('needs_judge');
    },
  );
  it('keys changed-file lint extensions instead of requiring PHP for every topic', () => {
    const custom = structuredClone(key);
    custom.units['implement-a'].lintExtensions = ['.ts'];
    const r = structuredClone(key.controls['implement-a'].idealResult);
    r.actualFiles.push('extra.php');
    r.reportedFiles.push('extra.php');
    const output = { summary: 'Change', filesTouched: r.reportedFiles };
    const g = graders.gradeCandidate(custom, 'implement-a', output, r) as any;
    expect(g.checks).toContainEqual({ id: 'lint', passed: true });
  });
});

describe('structural-only criteria and bounded envelopes', () => {
  it('uses only anchors for a structural criterion and keeps factual claims pending', () => {
    const custom = structuredClone(key);
    custom.units['triage-a'].criteria[0].structural = {
      kind: 'anchors',
      paths: ['src/Inventory/CacheStore.php'],
      identifiers: ['units'],
    };
    delete custom.units['triage-a'].criteria[0].judged;
    const raw = { ...ideals['triage-a'], rationale: 'src/Inventory/CacheStore.php units' };
    const g = graders.gradeCandidate(custom, 'triage-a', raw) as any;
    expect(g.criteria[0].passed).toBe(true);
    expect(g.criteria[0].measured).toBe(true);
    const missing = graders.gradeCandidate(custom, 'triage-a', {
      ...raw,
      rationale: 'no code anchors',
    }) as any;
    expect(missing.criteria[0].passed).toBe(false);
    expect(api.combineVerdicts(missing, oracle(missing)).score).toBeLessThan(100);
  });
  it('returns a grade when a bounded envelope produces too many output entries', () => {
    const g = api.result(key, 'triage-a', [], [], {
      options: { maxUnmatchedClaims: 1, maxChecks: 2, maxTouchedTests: 1 },
      unmatchedClaims: ['first', 'second'],
      touchedTests: ['tests/a.php', 'tests/b.php'],
    });
    expect(g.unmatchedClaims).toEqual(['first']);
    expect(g.touchedTests).toEqual(['tests/a.php']);
    expect(g.checks.length).toBeLessThanOrEqual(2);
    expect(api.toGradeDto(g).coverage.gradingStatus).toBe('needs_judge');
  });
  it('records each relevant plan fact and documentation body in verbatim excerpts', () => {
    const plan = grade('plan-expand-c');
    const instruction = plan.judgeItems.find((i: any) => i.criterionId === 'repo-instruction');
    expect(instruction.excerpt).toContain(ideals['plan-expand-c'].summary);
    const doc = grade('implement-b');
    for (const i of doc.judgeItems.filter((i: any) => !i.penalty))
      expect(i.excerpt).toContain('LEDGER_DB');
  });
  it('returns invalid_output rather than throwing above an injected total grade budget', () => {
    const g = api.result(key, 'triage-a', [], [], {
      options: { maxGradeBytes: 16 },
      excerpts: Object.fromEntries(
        key.units['triage-a'].criteria.map((c: any) => [c.id, 'raw text']),
      ),
    });
    expect(g.status).toBe('invalid_output');
    expect(g.score).toBe(0);
    expect(g.judgeItems).toEqual([]);
  });
  it.each(['model', 'family', 'promptSha256', 'rubricVersion'])(
    'refuses mixed %s identity',
    (field) => {
      const g = grade('triage-a');
      const verdicts = oracle(g);
      const changed = {
        ...verdicts[1],
        judge: { ...judge, [field]: field === 'promptSha256' ? 'b'.repeat(64) : 'different' },
      };
      expect(() => api.combineVerdicts(g, [verdicts[0], changed])).toThrow();
    },
  );
  it('supports partial verdicts and refuses unknown/conflicting criteria', () => {
    const g = grade('triage-a');
    const verdicts = oracle(g);
    const partial = api.combineVerdicts(g, [verdicts[0]]);
    expect(partial.status).toBe('needs_judge');
    expect(api.combineVerdicts(partial, verdicts).score).toBe(100);
    expect(() => api.combineVerdicts(g, [{ ...verdicts[0], criterionId: 'absent' }])).toThrow();
    expect(() =>
      api.combineVerdicts(g, [verdicts[0], { ...verdicts[0], verdict: 'not_established' }]),
    ).toThrow();
  });
});

describe('verbatim fields, structural decisions and input caps', () => {
  it('does not count an identifier embedded only in the grounding path', () => {
    expect(
      api.anchorEvidence(
        'src/Inventory/CacheStore.php',
        ['src/Inventory/CacheStore.php'],
        ['CacheStore'],
      ),
    ).toBe(false);
    expect(
      api.anchorEvidence(
        'src/Inventory/CacheStore.php CacheStore',
        ['src/Inventory/CacheStore.php'],
        ['CacheStore'],
      ),
    ).toBe(true);
  });
  it.each(units)('%s rejects an over-cap candidate array without throwing', (id) => {
    const output = structuredClone(ideals[id]);
    if (id.startsWith('triage'))
      output.plan_candidate = { reason: 'two parts', parts: ['one', 'two', 'three'] };
    if (id === 'plan-expand-c') output.ops.push(...output.ops);
    if (id === 'peer-review-c') output.findings.push(...output.findings);
    const g = grade(id, output, { entries: 2 });
    expect(g.status).toBe('invalid_output');
    expect(g.score).toBe(0);
  });
  it('rejects every oversized recorded-result array at a small injected cap', () => {
    for (const field of [
      'tests',
      'lint',
      'commands',
      'actualFiles',
      'reportedFiles',
      'touchedTests',
    ]) {
      const r = structuredClone(key.controls['implement-a'].idealResult);
      r[field] =
        field.endsWith('Files') || field === 'touchedTests'
          ? ['a.php', 'b.php', 'c.php']
          : [
              { id: 'a', status: 'passed' },
              { id: 'b', status: 'passed' },
              { id: 'c', status: 'passed' },
            ];
      const g = graders.gradeCandidate(
        key,
        'implement-a',
        { summary: 'Complete', filesTouched: ['a.php'] },
        r,
        { entries: 2 },
      );
      expect(g.status, field).toBe('invalid_output');
    }
  });
  it('makes an unclear penalty neutral even next to fully established facts', () => {
    const g = grade('peer-review-c');
    const result = api.combineVerdicts(
      g,
      oracle(g).map((v: any) =>
        g.judgeItems.find((i: any) => i.criterionId === v.criterionId).penalty
          ? { ...v, verdict: 'unclear' }
          : v,
      ),
    );
    expect(result.score).toBe(100);
    expect(result.coverage.penalties).toEqual([]);
  });
});

describe('raw plan titles', () => {
  it('keeps title whitespace even though shared schema normalizes it for operations', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const title = '  Preserve the exact title text  ';
    output.ops[0].title = title;
    const g = grade('plan-expand-c', output);
    expect(g.judgeItems.find((i: any) => i.criterionId === 'misleading-name').excerpt).toContain(
      title,
    );
  });
});
