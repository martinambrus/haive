import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { calculateReport, canonicalReport } from '@haive/module-benchmarks/report';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { renderBenchmarkReport } from '../src/benchmark/report.js';
import { reportFixture, replaceReportPlan, supersede } from './support/benchmark-report-fixture.js';

const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock('node:crypto', async (original) => ({
  ...(await original<typeof import('node:crypto')>()),
  randomUUID: () => '00000000-0000-4000-8000-' + String(++ids.next).padStart(12, '0'),
}));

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

describe('plan-drift regrades', () => {
  const runPlanSha256 = sha256('run-plan');
  const keyPlanSha256 = sha256('key-plan');
  const drift = { mode: 'regrade', runPlanSha256, keyPlanSha256 };
  const flag = (
    grade: ReturnType<typeof reportFixture>['snapshot']['grades'][number],
    planDrift: Record<string, string | null> = drift,
  ) => {
    grade.breakdown = {
      ...grade.breakdown,
      coverage: { ...grade.breakdown.coverage, planDrift },
    };
  };
  const gradesOf = (f: ReturnType<typeof reportFixture>, experimentId: string) =>
    f.snapshot.runs
      .filter((r) => r.experimentId === experimentId)
      .map((r) => f.snapshot.grades.find((g) => g.runId === r.id)!);
  const cellOf = (report: ReturnType<typeof calculateReport>, experimentId: string) =>
    report.cells.find((c) => c.experimentId === experimentId)!;

  it('keeps a flagged grade out of the numbers and lists it', () => {
    const f = reportFixture();
    scores(f, f.a.exp.id, [100, 100]);
    expect(cellOf(calculateReport(f.spec, f.snapshot), f.a.exp.id).allK.perfectGrades).toBe(true);
    const grade = gradesOf(f, f.a.exp.id)[0]!;
    flag(grade);
    const cell = cellOf(calculateReport(f.spec, f.snapshot), f.a.exp.id);
    expect(cell).toMatchObject({ n: 1, mean: 100, allK: { perfectGrades: false } });
    expect(cell.excluded).toEqual({
      missing: 0,
      pending: 0,
      unavailable: 0,
      unresolved: 0,
      excluded: 0,
      plan_drift: 1,
    });
    expect(cell.contributors.map((c) => c.runId)).not.toContain(grade.runId);
    expect(cell.planDrift).toEqual([
      {
        runId: grade.runId,
        status: 'graded',
        score: 100,
        graderVersion: grade.graderVersion,
        keyHash: grade.keyHash,
        replayIdentity: grade.replayIdentity,
        runPlanSha256,
        keyPlanSha256,
      },
    ]);
    expect(cell.gradeHeads.find((g) => g.runId === grade.runId)!.eligibility).toBe('plan_drift');
    expect(cell.structural.grades).toBe(2);
  });
  it('lists a flagged regrade of an excluded run but counts it as excluded', () => {
    const f = reportFixture();
    const grade = gradesOf(f, f.a.exp.id)[0]!;
    f.snapshot.runs.find((r) => r.id === grade.runId)!.outcome = 'failed';
    flag(grade);
    const cell = cellOf(calculateReport(f.spec, f.snapshot), f.a.exp.id);
    expect(cell.excluded).toMatchObject({ excluded: 1, plan_drift: 0 });
    expect(cell.planDrift).toMatchObject([{ runId: grade.runId, runPlanSha256, keyPlanSha256 }]);
  });
  it('changes the mean, keys on presence and nulls hashes that are not 64-hex', () => {
    const f = reportFixture();
    flag(gradesOf(f, f.a.exp.id)[0]!, { runPlanSha256: 'not-a-hash', keyPlanSha256: null });
    const cell = cellOf(calculateReport(f.spec, f.snapshot), f.a.exp.id);
    expect(cell).toMatchObject({ n: 1, mean: 80 });
    expect(cell.planDrift).toMatchObject([{ runPlanSha256: null, keyPlanSha256: null }]);
  });
  it('does not score a flagged invalid_output zero', () => {
    const f = reportFixture();
    const grade = gradesOf(f, f.a.exp.id)[0]!;
    grade.status = 'invalid_output';
    grade.score = 0;
    flag(grade);
    expect(cellOf(calculateReport(f.spec, f.snapshot), f.a.exp.id)).toMatchObject({
      n: 1,
      mean: 80,
      excluded: { plan_drift: 1 },
    });
  });
  it('turns a flagged pilot grade into insufficient variance evidence', () => {
    const f = reportFixture();
    flag(gradesOf(f, f.pilot.exp.id)[0]!);
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.pilot).toMatchObject({ status: 'insufficient variance evidence', n: 3 });
    expect(cellOf(report, f.pilot.exp.id).excluded).toMatchObject({ plan_drift: 1 });
  });
  it('leaves out and lists a flagged historical grade', () => {
    const f = reportFixture();
    const old = gradesOf(f, f.a.exp.id)[0]!;
    f.snapshot.grades.push(supersede(old, 90));
    flag(old);
    expect(cellOf(calculateReport(f.spec, f.snapshot), f.a.exp.id)).toMatchObject({
      n: 2,
      mean: 85,
      planDrift: [],
    });
    f.spec.historicalGrades = [
      {
        runId: old.runId,
        graderVersion: old.graderVersion,
        keyHash: old.keyHash,
        replayIdentity: old.replayIdentity,
      },
    ];
    const cell = cellOf(calculateReport(f.spec, f.snapshot), f.a.exp.id);
    expect(cell).toMatchObject({ n: 1, mean: 80, excluded: { plan_drift: 1 } });
    expect(cell.planDrift).toMatchObject([
      { runId: old.runId, replayIdentity: old.replayIdentity },
    ]);
  });
  it('adds a text row only for a cell with flagged grades', () => {
    const f = reportFixture();
    const row = 'not verified under the corrected plan';
    expect(renderBenchmarkReport(calculateReport(f.spec, f.snapshot), false)).not.toContain(row);
    const grade = gradesOf(f, f.a.exp.id)[0]!;
    flag(grade);
    const rows = renderBenchmarkReport(calculateReport(f.spec, f.snapshot), false)
      .split('\n')
      .filter((line) => line.includes(row));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(grade.runId);
  });
  it('reports an empty list and a zero count without flags', () => {
    const f = reportFixture();
    for (const cell of calculateReport(f.spec, f.snapshot).cells) {
      expect(cell.planDrift).toEqual([]);
      expect(cell.excluded).toMatchObject({ plan_drift: 0 });
    }
  });
});

describe('model axis controls', () => {
  function modelFixture() {
    const f = reportFixture();
    f.spec.axis = 'model' as typeof f.spec.axis;
    compositions(f);
    replaceReportPlan(f, f.b.exp.id, (p) => {
      p.providerRef = 'other-account';
      const s = p.cells[0].snapshot;
      s.requestedModel = 'other-model';
      s.cliVersion = 'other-version';
      s.effortSource = 'provider';
      Object.assign(s.providerSnapshot, {
        id: '00000000-0000-4000-8000-999999999999',
        name: 'antigravity',
        model: 'other-model',
        cliVersion: 'other-version',
        effortLevel: 'high',
        authMode: 'api_key',
      });
      p.runtime.transport = 'antigravity';
      Object.assign(p.runtime.contestant.provider, s.providerSnapshot);
      p.runtime.contestant.servedModel = 'other-served-model';
      p.runtime.contestant.transportPolicy.model = 'other-model';
      p.cohort.transport.toolPolicyHash = sha256(
        canonicalJson(p.runtime.contestant.transportPolicy),
      );
      p.cohort.compositionHash = sha256(
        canonicalJson(f.spec.retainedPlans.find((e) => e.experimentId === f.b.exp.id)!.composition),
      );
    });
    for (const r of f.snapshot.runs.filter((r) => r.experimentId === f.b.exp.id))
      r.result!.servedModel = 'other-served-model';
    return f;
  }
  it('compares allowed contestant changes under model and refuses under effort', () => {
    const f = modelFixture();
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.comparisons[0]).toMatchObject({ comparable: true, reasons: [], difference: 10 });
    expect(report.cells.find((c) => c.experimentId === f.b.exp.id)).toMatchObject({
      model: 'other-model',
      servedModels: ['other-served-model'],
      cli: 'antigravity',
      cliVersion: 'other-version',
      contestant: {
        providerRef: 'other-account',
        runtimeTransport: 'antigravity',
        provider: { name: 'antigravity' },
      },
    });
    expect(renderBenchmarkReport(report, false)).toContain('Benchmark model comparison');
    f.spec.axis = 'effort';
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toEqual(
      expect.arrayContaining(['model_mismatch', 'cli_mismatch', 'configuration_mismatch']),
    );
  });
  it('keeps differing contestant hashes descriptive and names both hashes', () => {
    const f = modelFixture();
    replaceReportPlan(f, f.b.exp.id, (p) => {
      p.cohort.producer.adapterHash = sha256('other-adapter');
      p.cohort.transport.egressHash = sha256('other-egress');
    });
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.comparisons[0]).toMatchObject({
      comparable: false,
      reasons: ['contestant_hash_unverified', 'pilot_incompatible'],
      contestantHashDifferences: ['cohort.producer.adapterHash', 'cohort.transport.egressHash'],
      difference: null,
      interval: null,
      floor: null,
      conclusion: 'descriptive only',
    });
    expect(report.cells.find((c) => c.experimentId === f.b.exp.id)!.mean).toBe(80);
    expect(renderBenchmarkReport(report, false)).toContain('cohort.producer.adapterHash');
  });
  it.each([
    ['grader', 'grader_build_mismatch'],
    ['judge', 'judge_mismatch'],
    ['key', 'pack_mismatch'],
    ['producer', 'build_mismatch'],
    ['image', 'configuration_mismatch'],
    ['planSha256', 'configuration_mismatch'],
    ['verifierHash', 'configuration_mismatch'],
    ['vendorTreeHash', 'configuration_mismatch'],
    ['rules', 'configuration_mismatch'],
    ['sandbox', 'configuration_mismatch'],
    ['tools', 'configuration_mismatch'],
    ['acceptance', 'contestant_hash_unverified'],
  ])('preserves %s with %s', (kind, reason) => {
    const f = modelFixture();
    if (kind === 'grader') {
      for (const g of f.snapshot.grades.filter((g) =>
        f.snapshot.runs.some((r) => r.id === g.runId && r.experimentId === f.b.exp.id),
      ))
        g.graderBuild = 'other-build';
    } else
      replaceReportPlan(f, f.b.exp.id, (p) => {
        if (kind === 'judge') p.cohort.judge.policyHash = sha256('other-judge');
        else if (kind === 'key') p.pack.keyHash = sha256('other-key');
        else if (kind === 'producer') p.cohort.producer.build = 'other-build';
        else if (kind === 'rules') p.runtime.contestant.provider.rulesContent = 'different rules';
        else if (kind === 'sandbox') p.runtime.images.sandbox = 'other-image';
        else if (kind === 'tools') {
          p.runtime.contestant.transportPolicy.toolsOff = true;
          p.cohort.transport.toolPolicyHash = sha256(
            canonicalJson(p.runtime.contestant.transportPolicy),
          );
        } else if (kind === 'acceptance')
          p.cohort.transport.acceptanceHash = sha256('other-acceptance');
        else {
          (
            f.spec.retainedPlans.find((e) => e.experimentId === f.b.exp.id)!.composition as any
          ).verifier[kind] = sha256('other-verifier');
          if (kind === 'image')
            p.cohort.images.verifier = (
              f.spec.retainedPlans.find((e) => e.experimentId === f.b.exp.id)!.composition as any
            ).verifier.image;
          if (kind === 'verifierHash')
            p.cohort.implementation.verifierHash = (
              f.spec.retainedPlans.find((e) => e.experimentId === f.b.exp.id)!.composition as any
            ).verifier.verifierHash;
        }
        p.cohort.compositionHash = sha256(
          canonicalJson(
            f.spec.retainedPlans.find((e) => e.experimentId === f.b.exp.id)!.composition,
          ),
        );
      });
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toContain(reason);
  });
  it('refuses any unknown served model, including an excluded run', () => {
    const f = modelFixture();
    const run = f.snapshot.runs.find((r) => r.experimentId === f.b.exp.id)!;
    run.result!.servedModel = null;
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toContain('model_mismatch');
    run.result!.exclusions.push('environment_unverifiable');
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toContain('model_mismatch');
  });
  it.each(['left', 'right', 'pilot'] as const)(
    'refuses mixed served-model spellings in the %s cell',
    (side) => {
      const f = modelFixture();
      const exp = side === 'left' ? f.a.exp : side === 'right' ? f.b.exp : f.pilot.exp;
      const run = f.snapshot.runs.find((r) => r.experimentId === exp.id)!;
      run.result!.servedModel = run.result!.servedModel!.toUpperCase();
      const report = calculateReport(f.spec, f.snapshot);
      expect(report.comparisons[0]!.reasons).toContain(
        side === 'pilot' ? 'pilot_incompatible' : 'model_mismatch',
      );
      expect(report.cells.find((c) => c.experimentId === exp.id)!.intervalReasons).toContain(
        'model_mismatch',
      );
    },
  );
  it.each(['left', 'right', 'pilot'] as const)(
    'refuses an unknown CLI version in the %s cell',
    (side) => {
      const f = modelFixture();
      const exp = side === 'left' ? f.a.exp : side === 'right' ? f.b.exp : f.pilot.exp;
      replaceReportPlan(f, exp.id, (p) => {
        p.cells[0].snapshot.cliVersion = null;
      });
      const report = calculateReport(f.spec, f.snapshot);
      expect(report.comparisons[0]!.reasons).toContain(
        side === 'pilot' ? 'pilot_incompatible' : 'cli_mismatch',
      );
      expect(report.cells.find((c) => c.experimentId === exp.id)!.intervalReasons).toContain(
        'cli_mismatch',
      );
    },
  );
  it('names contestant hash differences against the pilot on cells and pairs', () => {
    const f = modelFixture();
    replaceReportPlan(f, f.pilot.exp.id, (p) => {
      p.cohort.producer.adapterHash = sha256('pilot-adapter');
      p.cohort.transport.acceptanceHash = sha256('pilot-acceptance');
    });
    const report = calculateReport(f.spec, f.snapshot);
    const paths = ['cohort.producer.adapterHash', 'cohort.transport.acceptanceHash'];
    for (const id of f.spec.arms)
      expect(report.cells.find((c) => c.experimentId === id)).toMatchObject({
        interval: null,
        intervalReasons: ['contestant_hash_unverified'],
        contestantHashDifferences: paths,
      });
    expect(report.comparisons[0]).toMatchObject({
      comparable: false,
      reasons: ['pilot_incompatible'],
      contestantHashDifferences: paths,
      difference: null,
      interval: null,
    });
    const text = renderBenchmarkReport(report, false);
    expect(text).toContain('Pilot unverified hashes=' + paths.join(', '));
    expect(text).toContain('; unverified hashes=' + paths.join(', '));
  });
  it('pins existing effort JSON and text bytes', () => {
    ids.next = 0;
    const f = reportFixture();
    const report = calculateReport(f.spec, f.snapshot);
    const expected = JSON.parse(
      readFileSync(new URL('./fixtures/benchmark-report-effort.json', import.meta.url), 'utf8'),
    ) as { json: string; text: string };
    expect(JSON.parse(canonicalReport(report))).toEqual(JSON.parse(expected.json));
    expect(canonicalReport(report)).toBe(expected.json);
    expect(renderBenchmarkReport(report, false)).toBe(expected.text);
  });
});
