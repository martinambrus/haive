import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { calculateReport } from '@haive/module-benchmarks/report';
import { reportFixture, replaceReportPlan } from './support/benchmark-report-fixture.js';

it('refuses cross-unit pairs in two experiments containing the same two units', () => {
  const f = reportFixture();
  f.spec.pilotExperimentId = null;
  f.spec.retainedPlans = f.spec.retainedPlans.filter((p) => f.spec.arms.includes(p.experimentId));
  for (const arm of [f.a, f.b]) {
    const sourceRuns = f.snapshot.runs.filter((r) => r.experimentId === arm.exp.id);
    replaceReportPlan(f, arm.exp.id, (p) => {
      p.cells.push({
        ...structuredClone(p.cells[0]),
        id: 'unit-two',
        snapshot: {
          ...structuredClone(p.cells[0].snapshot),
          unitId: 'triage-b',
        },
      });
      p.slots.push(
        ...p.slots.map((s: { id: string }) => ({ ...s, id: `${s.id}-two`, cellId: 'unit-two' })),
      );
    });
    arm.exp.policy.slots = (arm.evidence.plan as any).slots;
    for (const r of sourceRuns) {
      const id = randomUUID();
      f.snapshot.runs.push({
        ...structuredClone(r),
        id,
        slotId: `${r.slotId}-two`,
        snapshot: arm.exp.policy.cells[1]!.snapshot,
      });
      f.snapshot.grades.push({
        ...structuredClone(f.snapshot.grades.find((g) => g.runId === r.id)!),
        runId: id,
      });
    }
  }
  const report = calculateReport(f.spec, f.snapshot);
  expect(report.comparisons).toHaveLength(4);
  for (const pair of report.comparisons) {
    const a = report.cells.find((c) => c.id === pair.a)!;
    const b = report.cells.find((c) => c.id === pair.b)!;
    if (a.unitId === b.unitId) expect(pair).toMatchObject({ comparable: true, reasons: [] });
    else
      expect(pair).toMatchObject({
        comparable: false,
        reasons: ['unit_mismatch'],
        difference: null,
        interval: null,
        floor: null,
        conclusion: 'descriptive only',
      });
  }
});
