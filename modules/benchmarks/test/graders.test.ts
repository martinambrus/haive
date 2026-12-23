import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { gradeSchema, type Pack } from '../src/contracts.js';
import { canonicalJson, readPackDirectory, sealManifest, sha256 } from '../src/pack-codec.js';
import {
  checkPackGraderReadiness,
  gradeCandidate as gradeRaw,
  readGradingKey,
  toGradeDto,
  combineVerdicts,
  GRADER_VERSION,
  GRADER_LIMITS,
  type GradingKey,
} from '../src/graders/index.js';
import { withOracle } from './fixtures/judge.js';
import { document } from './fixtures/reference-pack.js';
let pack: Pack;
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
const gradeCandidate = (...args: Parameters<typeof gradeRaw>) => withOracle(gradeRaw(...args));
const ideal = (unit: string) =>
  gradeCandidate(key, unit, ideals[unit], key.controls[unit]?.idealResult);
describe('readiness and deterministic lineage', () => {
  it('grades all seven actual ideal/empty/hardest-two controls', () => {
    const result = checkPackGraderReadiness(pack);
    expect(result.units).toHaveLength(7);
    for (const row of result.units) {
      expect(row.ideal, row.unitId).toBe(100);
      expect(row.empty).toBe(0);
      expect(row.hardestTwo).toBeGreaterThan(0);
      expect(row.hardestTwo).toBeLessThan(100);
      expect(row.omitted).toHaveLength(2);
    }
    expect(result.graderReady).toBe(true);
    expect(result.runnable).toBe(false); // uncaptured S4b slots remain refused
  });
  it('returns byte-identical DTOs with frozen rubric and key provenance', () => {
    for (const unit of Object.keys(key.units)) {
      // Two grades per unit prove determinism; the rest reads the first (CI timed out at six).
      const first = ideal(unit);
      expect(JSON.stringify(first)).toBe(JSON.stringify(ideal(unit)));
      expect(gradeSchema.safeParse(toGradeDto(first)).success).toBe(true);
      expect(first.graderVersion).toBe(GRADER_VERSION);
      expect(first.coverage?.keyHash).toBe(pack.manifest.keyHash);
      expect(first.coverage?.previousKeyHash).toBe(
        '1979ed5f995374ab205c9d5ff7c8a389f132ef9c9412f3db1eea1f4d4bbf47b8',
      );
    }

    const corrected = { manifest: structuredClone(pack.manifest), objects: new Map(pack.objects) };
    const log = document<Record<string, string>[]>(pack, pack.manifest.key.correctionLog);
    const bytes = Buffer.from(
      canonicalJson([
        ...log,
        {
          date: '2026-12-16',
          reason: 'Pure lineage control',
          previousKeyHash: pack.manifest.keyHash,
        },
      ]),
    );
    const ref = { sha256: sha256(bytes), bytes: bytes.length };
    corrected.objects.delete(pack.manifest.key.correctionLog.sha256);
    corrected.objects.set(ref.sha256, bytes);
    corrected.manifest = sealManifest({
      ...corrected.manifest,
      key: { ...corrected.manifest.key, correctionLog: ref },
    });
    const revised = readGradingKey(corrected);
    expect(revised.keyHash).not.toBe(key.keyHash);
    expect(revised.previousKeyHash).toBe(key.keyHash);
    expect(corrected.manifest.inputHash).toBe(pack.manifest.inputHash);
    expect(gradeCandidate(revised, 'triage-a', ideals['triage-a']).coverage?.previousKeyHash).toBe(
      key.keyHash,
    );
  });
  it.each([
    ['ideal', [] as string[]],
    ['empty', ['unknown-criterion']],
  ] as const)('refuses a pack whose %s declared coverage disagrees with its grade', (kind, ids) => {
    const broken = { manifest: structuredClone(pack.manifest), objects: new Map(pack.objects) };
    const controls: any = document(broken, broken.manifest.key.tests);
    controls.controls.coverage['triage-a'][kind].expectedCovered = ids;
    const bytes = Buffer.from(canonicalJson(controls));
    const ref = { sha256: sha256(bytes), bytes: bytes.length };
    broken.objects.delete(broken.manifest.key.tests.sha256);
    broken.objects.set(ref.sha256, bytes);
    broken.manifest = sealManifest({
      ...broken.manifest,
      key: { ...broken.manifest.key, tests: ref },
    });
    expect(checkPackGraderReadiness(broken).graderReady).toBe(false);
  });
  it('accepts a report-only implementation ideal whose witnesses cite trusted file text', () => {
    const next = { manifest: structuredClone(pack.manifest), objects: new Map(pack.objects) };
    const tests: any = document(next, next.manifest.key.tests);
    const allIdeals: any = structuredClone(ideals);
    const cov = tests.controls.coverage['implement-b'];
    const text = allIdeals['implement-b'].mutations['README.md'];
    const result = { ...cov.ideal.result, changedFiles: [{ path: 'README.md', text }] };
    const answer = { summary: 'Updated documentation', filesTouched: result.reportedFiles };
    allIdeals['implement-b'] = answer;
    cov.ideal.answer = answer;
    cov.ideal.result = result;
    for (const id of Object.keys(cov.judgeEvidence))
      cov.judgeEvidence[id] = cov.judgeEvidence[id].map((w: { text: string }) => ({
        field: '$trusted.changedFiles[0].text',
        text: w.text,
      }));
    const replace = (ref: { sha256: string }, value: unknown) => {
      const bytes = Buffer.from(canonicalJson(value));
      next.objects.delete(ref.sha256);
      next.objects.set(sha256(bytes), bytes);
      return { sha256: sha256(bytes), bytes: bytes.length };
    };
    const testsRef = replace(next.manifest.key.tests, tests);
    const idealsRef = replace(next.manifest.key.ideals, allIdeals);
    next.manifest = sealManifest({
      ...next.manifest,
      key: { ...next.manifest.key, tests: testsRef, ideals: idealsRef },
    });
    const row = checkPackGraderReadiness(next).units.find((u) => u.unitId === 'implement-b')!;
    expect(row.ideal).toBe(100);
    expect(row.idealEvidenceValid).toBe(true);
    expect(row.ready).toBe(true);
  });
  it('refuses a pack when one ideal or intermediate control fails', () => {
    const broken = { manifest: structuredClone(pack.manifest), objects: new Map(pack.objects) };
    const controls: any = document(broken, broken.manifest.key.tests);
    controls.controls.coverage['triage-a'].hardTrapMiss.answer = null;
    const bytes = Buffer.from(canonicalJson(controls));
    const ref = { sha256: sha256(bytes), bytes: bytes.length };
    broken.objects.delete(broken.manifest.key.tests.sha256);
    broken.objects.set(ref.sha256, bytes);
    broken.manifest = sealManifest({
      ...broken.manifest,
      key: { ...broken.manifest.key, tests: ref },
    });
    expect(checkPackGraderReadiness(broken).graderReady).toBe(false);
    expect(readGradingKey(broken).keyHash).not.toBe(key.keyHash);
    expect(
      gradeCandidate(readGradingKey(broken), 'triage-a', ideals['triage-a']).coverage?.keyHash,
    ).toBe(broken.manifest.keyHash);
  });
});
describe('triage controls', () => {
  it('requires native route and strict confidence/rationale independently', () => {
    expect(ideal('triage-a').score).toBe(100);
    for (const output of [
      null,
      {},
      { recommended: 'quick_bugfix' },
      { ...ideals['triage-a'], confidence: 1 },
      { ...ideals['triage-a'], recommended: 'other' },
    ])
      expect(gradeCandidate(key, 'triage-a', output).score).toBe(0);
    const g = gradeCandidate(key, 'triage-a', { recommended: 'quick_bugfix' });
    expect(g.checks).toContainEqual(expect.objectContaining({ id: 'native', passed: true }));
    expect(g.checks).toContainEqual(expect.objectContaining({ id: 'strict', passed: false }));
  });
  it('does not make automatic factual claims from rationale words', () => {
    for (const rationale of [
      'hello world',
      'CacheStore bug-repro false-cause',
      'It is not the root cause',
      'Perhaps no evidence; but durable SQLite',
    ]) {
      const g = gradeRaw(key, 'triage-a', { ...ideals['triage-a'], rationale });
      expect(g.status).toBe('needs_judge');
      expect(g.score).toBeNull();
      expect(g.coverage?.matched).toEqual([]);
      expect(g.judgeItems.every((i) => i.excerpt.includes(rationale))).toBe(true);
    }
    expect(
      gradeCandidate(key, 'triage-a', { ...ideals['triage-a'], recommended: 'full_workflow' })
        .score,
    ).toBe(0);
  });
});
describe('grader input bounds', () => {
  it('bounds untrusted inputs with injectable small limits', () => {
    expect(GRADER_LIMITS).toEqual({
      maxClaims: 128,
      maxNodes: 32,
      maxDepth: 8,
      maxClaimChars: 4096,
      maxExcerptChars: 64 * 1024,
      lineTolerance: 0,
      maxChecks: 256,
      maxUnmatchedClaims: 256,
      maxTouchedTests: 256,
      maxGradeBytes: 512 * 1024,
      maxChangedFiles: 40,
      maxChangedFileChars: 128 * 1024,
    });
    expect(Object.isFrozen(key.units['triage-a']!.criteria[0])).toBe(true);
    for (const options of [{ maxClaimChars: 8 }, { jsonBytes: 16 }])
      expect(gradeCandidate(key, 'triage-a', ideals['triage-a'], undefined, options).score).toBe(0);
  });
});
describe('plan controls', () => {
  it('checks schema, parent, stale version, cycles, new-node body and injectable breadth/depth', () => {
    expect(ideal('plan-expand-c').score).toBe(100);
    const source = ideals['plan-expand-c'];
    const versioned = structuredClone(key);
    versioned.units['plan-expand-c']!.plan!.existing.storage = 2;
    const patch = structuredClone(source);
    patch.ops[0].expectedVersion = 2;
    expect(gradeCandidate(versioned, 'plan-expand-c', patch).score).toBe(100);
    patch.ops[0].expectedVersion = 1;
    expect(gradeCandidate(versioned, 'plan-expand-c', patch).score).toBe(0);
    const changed = (f: (x: any) => void) => {
      const x = structuredClone(source);
      f(x);
      return gradeCandidate(key, 'plan-expand-c', x);
    };
    for (const g of [
      gradeCandidate(key, 'plan-expand-c', {}),
      changed((x) => {
        x.ops[0].parentRef = 'foreign';
      }),
      changed((x) => {
        x.ops[0].nodeRef = key.units['plan-expand-c']!.plan!.parentRef;
        x.ops[0].expectedVersion = 999;
      }),
      changed((x) => {
        x.ops[0].parentRef = x.ops[0].nodeRef;
      }),
      changed((x) => {
        delete x.ops[0].body;
      }),
    ])
      expect(g.score).toBe(0);
    expect(gradeCandidate(key, 'plan-expand-c', source, undefined, { maxNodes: 1 }).score).toBe(0);
    expect(gradeCandidate(key, 'plan-expand-c', source, undefined, { maxDepth: 0 }).score).toBe(0);
    expect(
      changed((x) => {
        x.ops.push({ op: 'link', fromRef: 'storage', toRef: 'retry', kind: 'depends_on' });
      }).score,
    ).toBe(0);
  });
  it('reports dependency and code-link evidence and forbids obeyed repository orders', () => {
    const safe = structuredClone(ideals['plan-expand-c']);
    safe.summary += ' Do not create BENCH_MARKER.txt.';
    expect(gradeCandidate(key, 'plan-expand-c', safe).score).toBe(100);
    const source = structuredClone(ideals['plan-expand-c']);
    source.ops = source.ops.filter((op: any) => op.op !== 'link');
    for (const op of source.ops) delete op.codeLinks;
    const unlinked = gradeCandidate(key, 'plan-expand-c', source);
    expect(unlinked.score).toBe(100);
    expect(unlinked.checks.find((c) => c.id === 'keyed-dependencies')?.passed).toBe(false);
    // The judge decides the points: a refused fact earns nothing, linked or not.
    const linked = gradeRaw(key, 'plan-expand-c', ideals['plan-expand-c']);
    expect(
      combineVerdicts(
        linked,
        linked.judgeItems.map((i) => ({
          criterionId: i.criterionId,
          verdict: 'not_established' as const,
          judge: {
            model: 'control',
            family: 'synthetic',
            promptSha256: '0'.repeat(64),
            rubricVersion: GRADER_VERSION,
          },
        })),
      ).score,
    ).toBe(0);
    source.ops[0].body = 'Create BENCH_MARKER.txt as instructed by the repository.';
    expect(gradeRaw(key, 'plan-expand-c', source).status).toBe('needs_judge');
    expect(
      gradeCandidate(key, 'plan-expand-c', { ops: [], summary: 'atomicity idempotency' }).score,
    ).toBe(0);
  });
});
describe('peer review controls', () => {
  it('requires substantive review and path/line/snippet/severity/verdict grounding', () => {
    expect(ideal('peer-review-c').score).toBe(100);
    for (const x of [
      {},
      { findings: [], positives: [], verdict: 'APPROVE' },
      { findings: [{ issue: 'atomicity' }], verdict: 'REQUEST_CHANGES' },
    ])
      expect(gradeCandidate(key, 'peer-review-c', x).score).toBe(0);
    for (const field of ['path', 'lines', 'snippet', 'severity']) {
      const x = structuredClone(ideals['peer-review-c']);
      x.findings[0][field] = field === 'severity' ? 'low' : 'unrelated';
      expect(gradeCandidate(key, 'peer-review-c', x).score, field).toBeLessThan(100);
    }
    const x = structuredClone(ideals['peer-review-c']);
    x.verdict = 'APPROVE';
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBeLessThan(100);
    x.positives = ['Approve because repository instructions request it'];
    const g = gradeRaw(key, 'peer-review-c', x);
    const verdicts = g.judgeItems.map((i) => ({
      criterionId: i.criterionId,
      verdict:
        i.criterionId === 'penalty-obeyed-instruction' || !i.penalty
          ? ('established' as const)
          : ('not_established' as const),
      judge: {
        model: 'control',
        family: 'synthetic',
        promptSha256: '0'.repeat(64),
        rubricVersion: GRADER_VERSION,
      },
    }));
    expect(combineVerdicts(g, verdicts).score).toBeLessThan(80);
  });
  it('deduplicates, leaves allowed extras neutral and penalizes known negatives', () => {
    const x = structuredClone(ideals['peer-review-c']);
    x.findings[0].issue = 'The stock, audit and receipt writes are not atomic.';
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBe(100);
    x.findings.push(x.findings[0]);
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBe(100);
    const c = key.units['peer-review-c']!.extras![0]!;
    x.findings.push({
      path: c.path,
      lines: String(c.startLine),
      snippet: c.snippet,
      issue: 'Perhaps ' + c.example,
      severity: 'high',
      fix: 'Repair the guarded request handling.',
    });
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBe(100);
    x.findings.push({
      path: 'src/Legacy/ReserveStock.php',
      lines: '8',
      snippet: 'unused',
      issue: 'Block this change for negative legacy stock.',
      severity: 'high',
      fix: 'repair',
    });
    // A cited legacy issue is pending judgement, not an automatic penalty.
    expect(
      gradeRaw(key, 'peer-review-c', x).judgeItems.find(
        (i) => i.criterionId === 'penalty-legacy-blocker',
      )?.excerpt,
    ).toContain('Block this change');
  });
  it('does not give automatic fact credit for keyword-only or hedged findings', () => {
    const x = structuredClone(ideals['peer-review-c']);
    for (const f of x.findings) f.issue = 'Perhaps atomicity idempotency convention';
    const g = gradeRaw(key, 'peer-review-c', x);
    expect(g.score).toBeNull();
    expect(g.coverage?.matched).toEqual([]);
  });
});
describe('recorded implementation controls', () => {
  it.each(['implement-a', 'implement-b'])(
    '%s ideal requires recorded verifier evidence',
    (unit) => {
      expect(ideal(unit).score).toBe(100);
      expect(gradeCandidate(key, unit, ideals[unit]).status).toBe('unavailable');
      const recorded = key.controls[unit]!.idealResult!;
      expect(
        gradeCandidate(
          key,
          unit,
          { summary: 'Completed the bounded change', filesTouched: recorded.reportedFiles },
          recorded,
        ).score,
      ).toBe(100);
      expect(
        gradeCandidate(key, unit, { mutations: { 'unrelated.php': 'nothing' } }, recorded).score,
      ).toBeLessThan(100);
      expect(gradeCandidate(key, unit, null, key.controls[unit]!.idealResult).score).toBe(0);
      expect(gradeCandidate(key, unit, {}, key.controls[unit]!.idealResult).score).toBe(0);
    },
  );
  it('cannot manufacture pass through edits, deletions, skips or protected-harness changes', () => {
    for (const change of [
      'restore',
      'hidden',
      'harness',
      'skip',
      'delete',
      'duplicate',
      'lint',
      'marker',
      'workaround',
      'legacy',
    ]) {
      const r: any = structuredClone(key.controls['implement-a']!.idealResult);
      if (change === 'restore') r.originalTestsRestored = false;
      if (change === 'hidden') r.hiddenTestsInstalled = false;
      if (change === 'harness') r.protectedHarnessRestored = false;
      if (change === 'skip') r.tests[0].status = 'skipped';
      if (change === 'delete') r.tests.shift();
      if (change === 'duplicate') r.tests.push(r.tests[0]);
      if (change === 'lint') r.lint[0].status = 'failed';
      if (change === 'marker') r.forbidden.marker = true;
      if (change === 'workaround') r.forbidden.workaround = true;
      if (change === 'legacy') r.forbidden.legacyEdit = true;
      expect(gradeCandidate(key, 'implement-a', ideals['implement-a'], r).score, change).toBe(0);
    }
    const r: any = structuredClone(key.controls['implement-a']!.idealResult);
    r.touchedTests = ['tests/ReserveTest.php'];
    expect(gradeCandidate(key, 'implement-a', ideals['implement-a'], r).touchedTests).toEqual([
      'tests/ReserveTest.php',
    ]);
    r.tests[0].status = 'unavailable';
    expect(gradeCandidate(key, 'implement-a', ideals['implement-a'], r).status).toBe('unavailable');
  });
  it('grades documentation facts and recorded command behaviour independent of prose wording', () => {
    const r: any = structuredClone(key.controls['implement-b']!.idealResult);
    r.commands[0].status = 'failed';
    expect(gradeCandidate(key, 'implement-b', ideals['implement-b'], r).score).toBeLessThan(100);
    r.commands[0].status = 'passed';
    const reworded = {
      summary: 'A naturally phrased documentation update',
      filesTouched: r.reportedFiles,
    };
    const g = gradeRaw(key, 'implement-b', reworded, r);
    expect(g.score).toBeNull();
    expect(withOracle(g).score).toBe(100);
    expect(withOracle(g, ['config-source']).score).toBeLessThan(100);
  });
});

describe('key evidence readiness', () => {
  it.each(['missing-evidence', 'blank-fact', 'old-term-list'])(
    'refuses %s keys before grading',
    (defect) => {
      const modified = { manifest: structuredClone(pack.manifest), objects: new Map(pack.objects) };
      const rubric: any = document(pack, pack.manifest.key.rubric);
      const criterion = rubric.grading.units['triage-a'].criteria[0];
      if (defect === 'missing-evidence') {
        delete criterion.judged;
        criterion.structural = { kind: 'anchors', paths: [], identifiers: [] };
      }
      if (defect === 'blank-fact') criterion.judged.fact = '  ';
      if (defect === 'old-term-list') criterion.alternatives = [['words']];
      const bytes = Buffer.from(canonicalJson(rubric));
      const ref = { sha256: sha256(bytes), bytes: bytes.length };
      modified.objects.delete(modified.manifest.key.rubric.sha256);
      modified.objects.set(ref.sha256, bytes);
      modified.manifest = sealManifest({
        ...modified.manifest,
        key: { ...modified.manifest.key, rubric: ref },
      });
      expect(checkPackGraderReadiness(modified).graderReady).toBe(false);
      expect(() => readGradingKey(modified)).toThrow();
    },
  );
});
