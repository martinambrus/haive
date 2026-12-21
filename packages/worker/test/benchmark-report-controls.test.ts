import { describe, expect, it } from 'vitest';
import { calculateReport } from '@haive/module-benchmarks/report';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { reportFixture, replaceReportPlan, supersede } from './support/benchmark-report-fixture.js';

function scores(f: ReturnType<typeof reportFixture>, experimentId: string, values: number[]) {
  const runs = f.snapshot.runs.filter((r) => r.experimentId === experimentId);
  for (const [i, run] of runs.entries()) {
    const grade = f.snapshot.grades.find((g) => g.runId === run.id)!;
    grade.score = grade.breakdown.score = values[i]!;
  }
}
function compositions(f: ReturnType<typeof reportFixture>) {
  for (const e of f.spec.retainedPlans)
    replaceReportPlan(f, e.experimentId, (p) => {
      p.runtime = {
        contestant: {
          provider: { name: 'claude-code', effortLevel: p.cells[0].snapshot.effort },
          effortLevel: p.cells[0].snapshot.effort,
          transportPolicy: { effort: p.cells[0].snapshot.effort, toolsOff: false },
        },
        admission: { caps: 2 },
        images: { sandbox: 'same' },
      };
      p.cohort.transport.toolPolicyHash = sha256(
        canonicalJson(p.runtime.contestant.transportPolicy),
      );
      const composition = {
        schemaVersion: 1,
        runtime: p.runtime,
        verifier: {
          image: p.cohort.images.verifier,
          verifierHash: p.cohort.implementation.verifierHash,
          planSha256: sha256('verify'),
          vendorTreeHash: sha256('vendor'),
        },
      };
      e.composition = composition;
      p.cohort.compositionHash = sha256(canonicalJson(composition));
    });
}

describe('report mutation controls', () => {
  it('labels a difference above the pilot range exploratory', () => {
    const f = reportFixture();
    scores(f, f.a.exp.id, [0, 10]);
    scores(f, f.b.exp.id, [90, 100]);
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]).toMatchObject({
      comparable: true,
      reasons: [],
      difference: 90,
      conclusion: 'difference exceeds pilot range; exploratory',
    });
  });
  it.each([1, -1])('includes equality at the absolute pilot range boundary (%s)', (sign) => {
    const f = reportFixture();
    scores(f, f.a.exp.id, sign === 1 ? [50, 70] : [80, 100]);
    scores(f, f.b.exp.id, sign === 1 ? [80, 100] : [50, 70]);
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]).toMatchObject({
      difference: sign * 30,
      conclusion: 'no difference detected at this budget',
    });
  });
  it('reports the comparison floor as the observed pilot range', () => {
    const f = reportFixture();
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.pilot.range).toBe(30);
    expect(report.comparisons[0]!.floor).toBe(30);
    expect(report.comparisons[0]!.floor).not.toBe(report.pilot.sampleSd);
  });
  it('uses both actual sample sizes for unequal arm n', () => {
    const f = reportFixture();
    const b = f.arm([50, 70, 90, 90], 'high', 4);
    f.spec.arms = [f.a.exp.id, b.exp.id];
    f.spec.retainedPlans = f.spec.retainedPlans.filter((e) => e.experimentId !== f.b.exp.id);
    const report = calculateReport(f.spec, f.snapshot);
    const pair = report.comparisons[0]!;
    expect(pair).toMatchObject({ comparable: true, reasons: [], difference: 5 });
    const halfWidth = 3.182 * Math.sqrt(500 / 3) * Math.sqrt(1 / 2 + 1 / 4);
    expect(pair.interval!.lower).toBeCloseTo(5 - halfWidth, 12);
    expect(pair.interval!.upper).toBeCloseTo(5 + halfWidth, 12);
  });
  it('filters the current head by spec.keyHash without falling back to an old matching grade', () => {
    const f = reportFixture();
    f.spec.keyHash = f.a.exp.keyHash;
    const old = f.snapshot.grades.filter((g) =>
      f.snapshot.runs.some((r) => r.id === g.runId && r.experimentId === f.a.exp.id),
    );
    for (const grade of old)
      f.snapshot.grades.push({ ...supersede(grade, 10), keyHash: sha256('corrected-key') });
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.cells.find((c) => c.experimentId === f.a.exp.id)).toMatchObject({
      n: 0,
      mean: null,
      excluded: { missing: 2 },
      contributors: [],
    });
    f.spec.historicalGrades = old.map((g) => ({
      runId: g.runId,
      graderVersion: g.graderVersion,
      keyHash: g.keyHash,
      replayIdentity: g.replayIdentity,
    }));
    expect(
      calculateReport(f.spec, f.snapshot).cells.find((c) => c.experimentId === f.a.exp.id),
    ).toMatchObject({ n: 2, mean: 70 });
  });
  it('requires a decisive verdict for criteria.judged when its structural gate passed', () => {
    const f = reportFixture(),
      coverage = f.snapshot.grades[0]!.breakdown.coverage!;
    const criterion = { id: 'fact', judged: true, structuralPassed: true };
    coverage.criteria = [criterion];
    const cell = () =>
      calculateReport(f.spec, f.snapshot).cells.find((c) => c.experimentId === f.a.exp.id)!;
    expect(cell()).toMatchObject({ n: 1, excluded: { unresolved: 1 } });
    criterion.judged = false;
    expect(cell().n).toBe(2);
    criterion.judged = true;
    criterion.structuralPassed = false;
    expect(cell().n).toBe(2);
    criterion.structuralPassed = true;
    coverage.verdicts = [{ criterionId: 'fact', verdict: 'established' }];
    expect(cell().n).toBe(2);
  });
  it.each(['truncated', 'unavailableReason'] as const)(
    'excludes judgeItems.%s despite a decisive verdict',
    (field) => {
      const f = reportFixture(),
        coverage = f.snapshot.grades[0]!.breakdown.coverage!;
      coverage.verdicts = [{ criterionId: 'fact', verdict: 'established' }];
      const item = { criterionId: 'fact', truncated: false, unavailableReason: null };
      coverage.judgeItems = [item];
      const cell = () =>
        calculateReport(f.spec, f.snapshot).cells.find((c) => c.experimentId === f.a.exp.id)!;
      expect(cell().n).toBe(2);
      if (field === 'truncated') item.truncated = true;
      else (item as { unavailableReason: string | null }).unavailableReason = 'excerpt_unavailable';
      expect(cell()).toMatchObject({ n: 1, excluded: { unresolved: 1 } });
    },
  );
  it.each(['egressHash', 'provider name'] as const)(
    'preserves %s when stripping effort from composition evidence',
    (field) => {
      const f = reportFixture();
      compositions(f);
      expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toEqual([]);
      replaceReportPlan(f, f.b.exp.id, (p) => {
        if (field === 'egressHash') p.cohort.transport.egressHash = sha256('other-egress');
        else p.runtime.contestant.provider.name = 'ollama-claude';
        const evidence = f.spec.retainedPlans.find((e) => e.experimentId === f.b.exp.id)!;
        p.cohort.compositionHash = sha256(canonicalJson(evidence.composition));
      });
      expect(calculateReport(f.spec, f.snapshot).comparisons[0]).toMatchObject({
        comparable: false,
        reasons: ['configuration_mismatch', 'pilot_incompatible'],
        interval: null,
      });
    },
  );
});
