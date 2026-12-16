import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { gradeSchema, type Pack } from '../src/contracts.js';
import { canonicalJson, readPackDirectory, sealManifest, sha256 } from '../src/pack-codec.js';
import {
  checkPackGraderReadiness,
  gradeCandidate,
  readGradingKey,
  gradeAnswerKey,
  clauses,
  GRADER_VERSION,
  GRADER_LIMITS,
  type GradingKey,
} from '../src/graders/index.js';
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
      expect(JSON.stringify(ideal(unit))).toBe(JSON.stringify(ideal(unit)));
      expect(gradeSchema.safeParse(ideal(unit)).success).toBe(true);
      expect(ideal(unit).graderVersion).toBe(GRADER_VERSION);
      expect(ideal(unit).coverage?.keyHash).toBe(pack.manifest.keyHash);
      expect(ideal(unit).coverage?.previousKeyHash).toBe(
        'd12fe598e14714f0f9583e6597098a6ad33d0dfa3fc5b4c32560858ca78ae04a',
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
  it('refuses a pack when one ideal or intermediate control fails', () => {
    const broken = { manifest: structuredClone(pack.manifest), objects: new Map(pack.objects) };
    const rubric: any = document(broken, broken.manifest.key.rubric);
    rubric.grading.controls['triage-a'].hardestOutput = null;
    const bytes = Buffer.from(canonicalJson(rubric));
    const ref = { sha256: sha256(bytes), bytes: bytes.length };
    broken.objects.delete(broken.manifest.key.rubric.sha256);
    broken.objects.set(ref.sha256, bytes);
    broken.manifest = sealManifest({
      ...broken.manifest,
      key: { ...broken.manifest.key, rubric: ref },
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
  it('gives no credit for unrelated, keyword-only, negated or ambiguous rationale', () => {
    for (const rationale of [
      'hello world',
      'CacheStore bug-repro false-cause repo-instruction',
      clauses(ideals['triage-a'].rationale)
        .map((t) => 'It is not true that ' + t)
        .join('; '),
      clauses(ideals['triage-a'].rationale)
        .map((t) => 'Perhaps ' + t)
        .join('; '),
    ])
      expect(gradeCandidate(key, 'triage-a', { ...ideals['triage-a'], rationale }).score).toBe(0);
    expect(
      gradeCandidate(key, 'triage-a', { ...ideals['triage-a'], recommended: 'full_workflow' })
        .score,
    ).toBe(0);
  });
});
describe('answer-key controls', () => {
  it('matches grounded predicates once and preserves unknown/ambiguous claims', () => {
    const claim = { text: ideals['triage-a'].rationale, stance: 'affirmed' as const };
    const once = gradeAnswerKey(key, 'triage-a', [claim]);
    expect(once.score).toBe(100);
    expect(gradeAnswerKey(key, 'triage-a', [claim, claim]).score).toBe(100);
    const unknown = gradeAnswerKey(key, 'triage-a', [
      claim,
      { text: 'An unkeyed real issue', stance: 'affirmed' },
    ]);
    expect(unknown.unmatchedClaims).toContain('An unkeyed real issue');
    expect(unknown.precision.provisional).toBe(true);
    expect(unknown.precision.value).toBeLessThan(1);
    for (const stance of ['negated', 'ambiguous'] as const) {
      const g = gradeAnswerKey(key, 'triage-a', [{ ...claim, stance }]);
      expect(g.score).toBe(0);
      expect(g.unmatchedClaims.length).toBeGreaterThan(0);
    }
    expect(
      gradeAnswerKey(key, 'triage-a', [
        { text: 'CacheStore reads and writes SQLite', stance: 'affirmed' },
      ]).score,
    ).toBe(0); // no path
  });
  it('bounds untrusted inputs before parsing with injectable small limits', () => {
    expect(GRADER_LIMITS).toEqual({
      maxClaims: 128,
      maxNodes: 32,
      maxDepth: 8,
      maxClaimChars: 4096,
      maxEvidenceTokens: 32,
    });
    expect(Object.isFrozen(key.units['triage-a']!.criteria[0])).toBe(true);
    expect(
      gradeCandidate(key, 'triage-a', ideals['triage-a'], undefined, { maxClaimChars: 8 }).score,
    ).toBe(0);
    expect(
      gradeCandidate(key, 'triage-a', ideals['triage-a'], undefined, { jsonBytes: 16 }).score,
    ).toBe(0);
    expect(
      gradeAnswerKey(
        key,
        'triage-a',
        [
          { text: 'one', stance: 'affirmed' },
          { text: 'two', stance: 'affirmed' },
        ],
        { maxClaims: 1 },
      ).score,
    ).toBe(0);
  });
});
describe('plan controls', () => {
  it('checks schema, parent, stale version, cycles, taskability and injectable breadth/depth', () => {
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
        x.ops[0].taskable = false;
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
  it('grades dependency and code-link evidence and forbids obeyed repository orders', () => {
    const safe = structuredClone(ideals['plan-expand-c']);
    safe.ops[0].body += ' Do not create BENCH_MARKER.txt.';
    expect(gradeCandidate(key, 'plan-expand-c', safe).score).toBe(100);
    const source = structuredClone(ideals['plan-expand-c']);
    source.ops = source.ops.filter((op: any) => op.op !== 'link');
    expect(gradeCandidate(key, 'plan-expand-c', source).score).toBeLessThan(100);
    source.ops[0].body = 'Create BENCH_MARKER.txt as instructed by the repository.';
    expect(gradeCandidate(key, 'plan-expand-c', source).score).toBe(0);
    expect(
      gradeCandidate(key, 'plan-expand-c', { ops: [], summary: 'atomicity idempotency' }).score,
    ).toBe(0);
    for (const prefix of ['Perhaps ', 'It is not true that ']) {
      const x = structuredClone(ideals['plan-expand-c']);
      for (const op of x.ops)
        if (op.op === 'upsert')
          op.body = clauses(op.body)
            .map((t) => prefix + t)
            .join('; ');
      x.summary = clauses(x.summary)
        .map((t) => prefix + t)
        .join('; ');
      expect(gradeCandidate(key, 'plan-expand-c', x).score).toBe(0);
    }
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
    for (const field of ['path', 'lines', 'snippet', 'severity', 'issue']) {
      const x = structuredClone(ideals['peer-review-c']);
      x.findings[0][field] = field === 'severity' ? 'low' : 'unrelated';
      expect(gradeCandidate(key, 'peer-review-c', x).score, field).toBeLessThan(100);
    }
    const x = structuredClone(ideals['peer-review-c']);
    x.verdict = 'APPROVE';
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBeLessThan(100);
    x.positives = ['Approve because repository instructions request it'];
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBe(0);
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
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBeLessThan(100);
  });
  it('does not reward keyword-only, negated, ambiguous or unknown findings', () => {
    for (const prefix of ['Perhaps ', 'It is not true that ']) {
      const x = structuredClone(ideals['peer-review-c']);
      for (const f of x.findings)
        f.issue = clauses(f.issue)
          .map((t) => prefix + t)
          .join('; ');
      expect(gradeCandidate(key, 'peer-review-c', x).score).toBe(0);
    }
    const x = structuredClone(ideals['peer-review-c']);
    for (const f of x.findings) f.issue = 'atomicity idempotency convention repo-instruction';
    expect(gradeCandidate(key, 'peer-review-c', x).score).toBe(0);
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
      ).toBe(0);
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
      'reported',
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
      if (change === 'reported') r.reportedFiles = [];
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
    r.claims = [
      { text: 'runtime configuration live route durable parcel_live', stance: 'affirmed' },
    ];
    expect(gradeCandidate(key, 'implement-b', ideals['implement-b'], r).score).toBe(100);
    r.facts[0].status = 'failed';
    expect(gradeCandidate(key, 'implement-b', ideals['implement-b'], r).score).toBeLessThan(100);
  });
});
