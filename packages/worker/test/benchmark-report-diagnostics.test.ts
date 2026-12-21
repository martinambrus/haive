import { describe, expect, it } from 'vitest';
import { calculateReport } from '@haive/module-benchmarks/report';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { renderBenchmarkReport } from '../src/benchmark/report.js';
import { reportFixture, replaceReportPlan } from './support/benchmark-report-fixture.js';

describe('report interval diagnostics', () => {
  it.each(['retained_plan_missing', 'composition_evidence_missing'] as const)(
    'names %s and does not advertise an unusable pilot',
    (reason) => {
      const f = reportFixture();
      if (reason === 'retained_plan_missing') f.spec.retainedPlans = [];
      else
        for (const e of f.snapshot.experiments)
          replaceReportPlan(f, e.id, (p) => {
            p.cohort.compositionHash = sha256('missing');
          });
      const report = calculateReport(f.spec, f.snapshot);
      expect(report.cells.every((c) => c.interval === null)).toBe(true);
      expect(report.pilot.status).toBe('insufficient compatibility evidence');
      expect(report.pilot).toMatchObject({ reasons: [reason], n: 4, range: 30 });
      for (const cell of report.cells) expect(cell).toMatchObject({ intervalReasons: [reason] });
      const text = renderBenchmarkReport(report, false);
      expect(text).toContain(`interval unavailable: ${reason}`);
      expect(text).toContain(`reasons=${reason}`);
      expect(text).not.toContain('insufficient variance evidence or compatibility evidence');
    },
  );
  it('distinguishes insufficient variance evidence from compatibility refusal', () => {
    const f = reportFixture();
    f.spec.pilotExperimentId = null;
    f.spec.retainedPlans = f.spec.retainedPlans.filter((e) => f.spec.arms.includes(e.experimentId));
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.pilot.status).toBe('insufficient variance evidence');
    expect(report.cells[0]).toMatchObject({ intervalReasons: ['insufficient_variance_evidence'] });
    const text = renderBenchmarkReport(report, false);
    expect(text).toContain('interval unavailable: insufficient_variance_evidence');
    expect(text).not.toContain('composition_evidence_missing');
  });
  it('keeps a usable arm interval when another arm cannot use the pilot', () => {
    const f = reportFixture();
    f.spec.retainedPlans = f.spec.retainedPlans.filter((e) => e.experimentId !== f.b.exp.id);
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.pilot.status).toBe('available');
    expect(report.cells.find((c) => c.experimentId === f.a.exp.id)!.interval).not.toBeNull();
    expect(report.cells.find((c) => c.experimentId === f.b.exp.id)).toMatchObject({
      interval: null,
      intervalReasons: ['retained_plan_missing'],
    });
  });
});
