import { describe, expect, it } from 'vitest';
import {
  calculateReport,
  canonicalReport,
  ReportRefusal,
  REPORT_LIMITS,
} from '@haive/module-benchmarks/report';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { gradeTriage, toGradeDto } from '@haive/module-benchmarks/graders';
import { judgeRequestManifestSchema, judgeResultSchema } from '@haive/module-benchmarks/judge';
import type { JudgeObservationRow } from '@haive/module-benchmarks/store';
import { judgeResult, requestManifest } from './support/benchmark-judge-fixture.js';
import { reportFixture, replaceReportPlan, supersede } from './support/benchmark-report-fixture.js';

describe('benchmark report statistics', () => {
  it('refuses injected small calculation bounds without truncation', () => {
    expect(REPORT_LIMITS).toEqual({
      maxExperiments: 9,
      maxRows: 10000,
      maxBytes: 16 * 1024 * 1024,
      statementMs: 10000,
    });
    const f = reportFixture();
    expect(() => calculateReport(f.spec, f.snapshot, { maxRows: 1 })).toThrow('report_limit');
    expect(() => calculateReport(f.spec, f.snapshot, { maxBytes: 32 })).toThrow('report_limit');
  });
  it('uses the four contestant pilot grades, sample SD, range and BOTH means uncertainty', () => {
    const f = reportFixture();
    const report = calculateReport(f.spec, f.snapshot);
    const sd = Math.sqrt(500 / 3);
    expect(report.pilot).toMatchObject({ status: 'available', n: 4, range: 30, df: 3, t: 3.182 });
    expect(report.pilot.sampleSd).toBeCloseTo(sd, 12);
    const a = report.cells.find((c) => c.experimentId === f.a.exp.id)!;
    expect(a).toMatchObject({ mean: 70, n: 2, planned: 2 });
    expect(a.interval!.lower).toBeCloseTo(70 - (3.182 * sd) / Math.sqrt(2));
    const d = report.comparisons[0]!;
    expect(d).toMatchObject({
      difference: 10,
      conclusion: 'no difference detected at this budget',
    });
    expect(d.interval!.upper).toBeCloseTo(10 + 3.182 * sd * Math.sqrt(1 / 2 + 1 / 2));
    // Detector control: dropping either mean's variance is visibly wrong.
    expect(d.interval!.upper).not.toBeCloseTo(10 + (3.182 * sd) / Math.sqrt(2));
  });
  it.each(['missing', 'partial', 'zero'])(
    '%s pilot never supplies a zero-width interval',
    (kind) => {
      const f = reportFixture();
      if (kind === 'missing') {
        f.snapshot.experiments = f.snapshot.experiments.filter((e) => e.id !== f.pilot.exp.id);
      }
      if (kind === 'partial') {
        const id = f.snapshot.runs.find(
          (r) => r.experimentId === f.pilot.exp.id && r.runIndex === 3,
        )!.id;
        f.snapshot.runs = f.snapshot.runs.filter((r) => r.id !== id);
        f.snapshot.grades = f.snapshot.grades.filter((g) => g.runId !== id);
      }
      if (kind === 'zero')
        f.snapshot.grades
          .filter((g) =>
            f.snapshot.runs.some((r) => r.id === g.runId && r.experimentId === f.pilot.exp.id),
          )
          .forEach((g) => {
            g.score = 50;
            g.breakdown.score = 50;
          });
      const report = calculateReport(f.spec, f.snapshot);
      expect(report.pilot.status).toBe('insufficient variance evidence');
      expect(report.cells.every((c) => c.interval === null)).toBe(true);
      expect(report.comparisons[0]!.interval).toBeNull();
    },
  );
  it('keeps incomplete arms descriptive and output stable under row reordering and duplicates', () => {
    const f = reportFixture();
    const run = f.snapshot.runs.find((r) => r.experimentId === f.a.exp.id)!;
    f.snapshot.grades = f.snapshot.grades.filter((g) => g.runId !== run.id);
    const original = calculateReport(f.spec, f.snapshot);
    expect(original.comparisons[0]!.reasons).toContain('incomplete_arm');
    f.snapshot.runs.push(f.snapshot.runs[0]!);
    for (const rows of Object.values(f.snapshot)) rows.reverse();
    expect(canonicalReport(calculateReport(f.spec, f.snapshot))).toBe(canonicalReport(original));
  });
});

describe('benchmark report eligibility and identities', () => {
  it.each(['pending', 'unclear', 'unavailable', 'excluded'] as const)(
    'counts and excludes %s grades',
    (kind) => {
      const f = reportFixture();
      const run = f.snapshot.runs.find((r) => r.experimentId === f.a.exp.id)!;
      const g = f.snapshot.grades.find((g) => g.runId === run.id)!;
      if (kind === 'pending') {
        g.status = 'not_run';
        g.score = null;
        g.breakdown.coverage!.gradingStatus = 'needs_judge';
      }
      if (kind === 'unclear')
        g.breakdown.coverage!.unresolved = [
          { criterionId: 'private-fact', reason: 'unclear_verdict' },
        ];
      if (kind === 'unavailable') {
        g.status = 'unavailable';
        g.score = null;
      }
      if (kind === 'excluded') run.result!.exclusions.push('environment_unverifiable');
      const c = calculateReport(f.spec, f.snapshot).cells.find(
        (c) => c.experimentId === f.a.exp.id,
      )!;
      expect(c.n).toBe(1);
      expect(c.excluded[kind === 'unclear' ? 'unresolved' : kind]).toBe(1);
    },
  );
  it('includes established invalid_output zeros and follows supersession once', () => {
    const f = reportFixture();
    const old = f.snapshot.grades[0]!;
    old.status = 'invalid_output';
    old.score = 0;
    old.breakdown.status = 'invalid_output';
    old.breakdown.score = 0;
    f.snapshot.grades.push(supersede(f.snapshot.grades[1]!, 40));
    const c = calculateReport(f.spec, f.snapshot).cells.find((c) => c.experimentId === f.a.exp.id)!;
    expect(c).toMatchObject({ n: 2, mean: 20 });
    expect(c.contributors).toHaveLength(2);
  });
  it('includes a wrong-route triage zero the grader finished without a judge', () => {
    const f = reportFixture();
    const key = {
      keyHash: 'k'.repeat(64),
      previousKeyHash: null,
      version: 1,
      units: {
        'triage-a': {
          route: 'full_workflow',
          criteria: [
            {
              id: 'q0001',
              weight: 10,
              difficulty: 'easy',
              judged: { fact: 'synthetic fact' },
              penalty: false,
            },
          ],
        },
      },
    };
    const dto = toGradeDto(
      gradeTriage(key as never, 'triage-a', {
        recommended: 'quick_bugfix',
        rationale: 'synthetic rationale',
        confidence: 'high',
      }),
    );
    expect(dto).toMatchObject({ status: 'graded', score: 0 });
    const g = f.snapshot.grades.find(
      (g) => g.runId === f.snapshot.runs.find((r) => r.experimentId === f.a.exp.id)!.id,
    )!;
    g.score = 0;
    g.breakdown = { ...dto, graderVersion: g.graderVersion } as never;
    const c = calculateReport(f.spec, f.snapshot).cells.find((c) => c.experimentId === f.a.exp.id)!;
    expect(c).toMatchObject({ n: 2, mean: 40 });
    expect(c.excluded.unresolved).toBe(0);
  });
  it('refuses ambiguous grade heads with a typed code', () => {
    const f = reportFixture();
    f.snapshot.grades.push({ ...f.snapshot.grades[0]!, replayIdentity: sha256('fork') });
    expect(() => calculateReport(f.spec, f.snapshot)).toThrow(ReportRefusal);
    expect(() => calculateReport(f.spec, f.snapshot)).toThrow('grade_head_ambiguous');
  });
  it('compares effort while preserving unrelated runtime and composition pins', () => {
    const f = reportFixture();
    for (const evidence of f.spec.retainedPlans) {
      replaceReportPlan(f, evidence.experimentId, (p) => {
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
        (evidence as any).composition = composition;
        p.cohort.compositionHash = sha256(canonicalJson(composition));
      });
    }
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.comparable).toBe(true);
    (f.spec.retainedPlans[1] as any).composition.verifier.vendorTreeHash = sha256('changed');
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toContain(
      'composition_evidence_invalid',
    );
  });
  it.each([
    ['build', 'build_mismatch'],
    ['pack', 'pack_mismatch'],
    ['judge', 'judge_mismatch'],
    ['calibration', 'calibration_key_mismatch'],
  ] as const)('refuses %s drift with a named reason', (kind, reason) => {
    const f = reportFixture();
    replaceReportPlan(f, f.b.exp.id, (p) => {
      if (kind === 'build') p.cohort.producer.build = 'commit:other';
      if (kind === 'pack') {
        p.pack.inputHash = sha256('other-input');
        p.cohort.pack = p.pack;
      }
      if (kind === 'judge') p.cohort.judge.policyHash = sha256('other-judge');
      if (kind === 'calibration') p.cohort.judge.calibrationHash = sha256('other-calibration');
    });
    const d = calculateReport(f.spec, f.snapshot).comparisons[0]!;
    expect(d.comparable).toBe(false);
    expect(d.reasons).toContain(reason);
    expect(d.interval).toBeNull();
  });
  it('missing retained plans give descriptive cells and explicit refusals', () => {
    const f = reportFixture();
    f.spec.retainedPlans = [];
    const r = calculateReport(f.spec, f.snapshot);
    expect(r.cells.find((c) => c.experimentId === f.a.exp.id)!.mean).toBe(70);
    expect(r.comparisons[0]!.reasons).toContain('retained_plan_missing');
  });
  it('refuses missing served-model evidence and CLI versions', () => {
    const f = reportFixture();
    f.snapshot.runs[0]!.result!.servedModel = null;
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toContain('model_mismatch');
    const legacy = reportFixture();
    for (const e of legacy.snapshot.experiments)
      replaceReportPlan(legacy, e.id, (p) => {
        p.cells[0].snapshot.cliVersion = null;
      });
    expect(calculateReport(legacy.spec, legacy.snapshot).comparisons[0]!.reasons).toContain(
      'cli_mismatch',
    );
  });
  it('never exposes protected bodies and keeps metric populations distinct', () => {
    const f = reportFixture();
    const g = f.snapshot.grades[0]!;
    g.breakdown.unmatchedClaims = ['PRIVATE-ANSWER'];
    g.breakdown.coverage!.secret = 'PRIVATE-RUBRIC';
    const r = calculateReport(f.spec, f.snapshot);
    const text = canonicalReport(r);
    expect(text).not.toContain('PRIVATE-');
    const e = r.cells.find((c) => c.experimentId === f.a.exp.id)!.efficiency;
    expect(e.tokens).toMatchObject({ median: 10.5, known: 2, attempted: 2 });
    expect(e.billableUsd.known).toBe(0);
    expect(e.notionalUsd.known).toBe(2);
    expect(e.durationMs.median).toBe(100.5);
  });
  it('distinguishes disagreement from unanimous unclear and deduplicates calibration across cells', () => {
    const f = reportFixture();
    const g = f.snapshot.grades[0]!;
    const run = f.snapshot.runs.find((r) => r.id === g.runId)!;
    const observation = (
      id: string,
      repeatIndex: 0 | 1,
      verdict: 'established' | 'unclear',
    ): JudgeObservationRow => ({
      id,
      experimentId: run.experimentId,
      slotId: `judge-${repeatIndex}`,
      kind: 'candidate',
      targetRunId: run.id,
      unitId: run.snapshot.unitId,
      packId: run.packId,
      inputHash: run.inputHash,
      keyHash: run.keyHash,
      cohortHash: run.cohortHash,
      controlId: null,
      repeatIndex,
      factOrder: 'seeded',
      judgePolicyHash: sha256('policy'),
      calibrationIdentity: sha256('calibration'),
      request: judgeRequestManifestSchema.parse(requestManifest()),
      outcome: 'completed',
      result: judgeResultSchema.parse({
        ...judgeResult(),
        votes: [{ criterionId: 'q0001', verdict }],
      }),
      createdAt: run.createdAt,
      dispatchedAt: run.createdAt,
      endedAt: run.createdAt,
    });
    const a = observation('00000000-0000-4000-8000-000000000011', 0, 'established');
    const b = observation('00000000-0000-4000-8000-000000000012', 1, 'unclear');
    const cal = {
      ...a,
      id: '00000000-0000-4000-8000-000000000013',
      kind: 'calibration' as const,
      targetRunId: null,
      controlId: 'PRIVATE-CONTROL',
      slotId: 'calibration',
    };
    g.breakdown.coverage!.judged = { observationIds: [a.id, b.id], calibration: { pass: true } };
    f.snapshot.observations.push(a, b, cal, cal);
    let report = calculateReport(f.spec, f.snapshot);
    expect(report.cells[0]!.semantic).toMatchObject({
      validPairs: 1,
      disagreement: 1,
      unanimousUnclear: 0,
      rawUnclear: 1,
    });
    expect(report.calibration.observations).toBe(1);
    expect(canonicalReport(report)).not.toContain('PRIVATE-CONTROL');
    a.result!.votes![0]!.verdict = 'unclear';
    report = calculateReport(f.spec, f.snapshot);
    expect(report.cells[0]!.semantic).toMatchObject({
      validPairs: 1,
      disagreement: 0,
      unanimousUnclear: 1,
      rawUnclear: 2,
    });
    f.snapshot.observations = f.snapshot.observations.filter((o) => o.id !== b.id);
    expect(calculateReport(f.spec, f.snapshot).cells[0]!.semantic.missingOrInvalidPairs).toBe(1);
  });
  it('requires complete normalized usage; retains known failed-call costs and exact exposure strings', () => {
    const f = reportFixture();
    const r = f.snapshot.runs[0]!;
    r.outcome = 'failed';
    r.result!.outcome = 'failed';
    r.result!.usage!.complete = false;
    r.result!.cost = { billableUsd: 0.3, notionalUsd: null };
    f.snapshot.ledger.push({
      id: 'ledger-1',
      experimentId: r.experimentId,
      family: 'contestant',
      runId: r.id,
      observationId: null,
      reservedTokens: '9007199254740993',
      reservedUsd: '9007199254740993.125',
      chargedTokens: null,
      chargedUsd: null,
      outcome: 'unknown',
      createdAt: r.createdAt,
    });
    const report = calculateReport(f.spec, f.snapshot),
      c = report.cells[0]!;
    expect(c.n).toBe(1);
    expect(c.efficiency.tokens.known).toBe(1);
    expect(c.efficiency.billableUsd).toMatchObject({ median: 0.3, known: 1, attempted: 2 });
    expect(report.exposure[0]!.reservedUsd).toBe('9007199254740993.125');
  });
  it('historical grades require explicit selection; grader-build and key drift refuse comparison', () => {
    const f = reportFixture();
    const old = f.snapshot.grades[0]!;
    f.snapshot.grades.push(supersede(old, 20));
    expect(calculateReport(f.spec, f.snapshot).cells[0]!.mean).toBe(50);
    f.spec.historicalGrades = [
      {
        runId: old.runId,
        graderVersion: old.graderVersion,
        keyHash: old.keyHash,
        replayIdentity: old.replayIdentity,
      },
    ];
    expect(calculateReport(f.spec, f.snapshot).cells[0]!.mean).toBe(70);
    f.snapshot.grades
      .filter((g) => f.snapshot.runs.some((r) => r.id === g.runId && r.experimentId === f.b.exp.id))
      .forEach((g) => {
        g.keyHash = sha256('changed-key');
        g.graderBuild = 'changed-build';
      });
    const reasons = calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons;
    expect(reasons).toContain('grade_key_mismatch');
    expect(reasons).toContain('grader_build_mismatch');
  });
  it('refuses plan-hash tampering, missing composition preimages and unrelated tool changes', () => {
    const f = reportFixture();
    (f.spec.retainedPlans[0]!.plan as any).k = 4;
    expect(calculateReport(f.spec, f.snapshot).comparisons[0]!.reasons).toContain(
      'retained_plan_invalid',
    );
    const missing = reportFixture();
    replaceReportPlan(missing, missing.a.exp.id, (p) => {
      p.cohort.compositionHash = sha256('unavailable-preimage');
    });
    expect(calculateReport(missing.spec, missing.snapshot).comparisons[0]!.reasons).toContain(
      'composition_evidence_missing',
    );
    const tools = reportFixture();
    replaceReportPlan(tools, tools.a.exp.id, (p) => {
      p.cohort.transport.toolPolicyHash = sha256('changed-tools');
    });
    expect(calculateReport(tools.spec, tools.snapshot).comparisons[0]!.reasons).toContain(
      'configuration_mismatch',
    );
  });
});
