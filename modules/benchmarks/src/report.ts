import type { GradeRow, RunRow } from './store.js';
import type { JudgeObservationRow } from './judge-store.js';
import { gradeHeadIdentity, GradeHeadAmbiguous, resolveGradeHead } from './grade-head.js';
import { sha256, JsonLimitError } from './pack-codec.js';
import {
  array,
  record,
  json,
  comparisonReasons,
  contestantHashDifferences,
  reportPlanEvidence,
} from './report-compatibility.js';
import {
  parseReportSpec,
  ReportRefusal,
  REPORT_LIMITS,
  type ReportSpec,
  type ReportSnapshot,
  type ReportMetric,
  type ReportInterval,
  type ComparisonReason,
} from './report-contracts.js';
export * from './report-contracts.js';
export { resolveGradeHead, gradeHeadIdentity, GradeHeadAmbiguous } from './grade-head.js';

const number = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const hex64 = (v: unknown): string | null =>
  typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) ? v : null;
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? (s[Math.floor((s.length - 1) / 2)]! + s[Math.floor(s.length / 2)]!) / 2 : null;
};
function unique<T>(rows: readonly T[], key: (r: T) => string): T[] {
  const found = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    const old = found.get(id);
    if (old && json(old) !== json(row)) throw new ReportRefusal('snapshot_invalid');
    found.set(id, row);
  }
  return [...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => r);
}

function efficiency(
  rows: { usage: unknown; cost: unknown; durationMs: unknown }[],
  attempted: number,
) {
  const metric = (read: (r: (typeof rows)[number]) => number | null): ReportMetric => {
    const known = rows.map(read).filter((n): n is number => n !== null);
    return { median: median(known), known: known.length, attempted };
  };
  const tokens = (key: string) =>
    metric((r) => {
      const normalized = record(record(r.usage).normalized);
      const complete =
        record(r.usage).complete === true &&
        [
          'totalTokens',
          'freshInputTokens',
          'outputTokens',
          'cacheReadTokens',
          'cacheCreationTokens',
        ].every((k) => number(normalized[k]) !== null);
      return complete ? number(normalized[key]) : null;
    });
  return {
    population: 'dispatched calls, including failures',
    tokens: tokens('totalTokens'),
    outputTokens: tokens('outputTokens'),
    cacheReadTokens: tokens('cacheReadTokens'),
    cacheCreationTokens: tokens('cacheCreationTokens'),
    billableUsd: metric((r) => number(record(r.cost).billableUsd)),
    notionalUsd: metric((r) => number(record(r.cost).notionalUsd)),
    durationMs: metric((r) => number(r.durationMs)),
  };
}

function eligibility(
  g: GradeRow | null,
  r: RunRow,
): 'eligible' | 'missing' | 'plan_drift' | 'pending' | 'unavailable' | 'unresolved' | 'excluded' {
  if (!r.result || r.result.exclusions.length || r.outcome !== 'succeeded') return 'excluded';
  if (!g) return 'missing';
  const coverage = record(g.breakdown.coverage);
  // Ahead of every score branch: a flagged zero is not scored either.
  if ('planDrift' in coverage) return 'plan_drift';
  if (g.status === 'invalid_output' && g.score === 0) return 'eligible';
  if (g.status === 'not_run' || coverage.gradingStatus === 'needs_judge') return 'pending';
  if (g.status === 'unavailable' || g.score === null) return 'unavailable';
  const items = array(coverage.judgeItems).map(record);
  // A final zero the grader fixed (multiplier 0, e.g. a wrong triage route) asks no judge:
  // no verdict can change it, so its unjudged criteria are not unresolved.
  if (g.status === 'graded' && g.score === 0 && coverage.multiplier === 0 && !items.length)
    return 'eligible';
  const verdicts = new Map(
    array(coverage.verdicts).map((v) => {
      const item = record(v);
      return [item.criterionId, item.verdict];
    }),
  );
  if (
    array(coverage.unresolved).length ||
    array(coverage.criteria)
      .map(record)
      .some(
        (c) =>
          c.judged === true &&
          c.structuralPassed !== false &&
          !['established', 'not_established'].includes(String(verdicts.get(c.id))),
      ) ||
    items.some(
      (i) =>
        i.truncated === true ||
        i.unavailableReason ||
        !['established', 'not_established'].includes(String(verdicts.get(i.criterionId))),
    )
  )
    return 'unresolved';
  return g.status === 'graded' ? 'eligible' : 'unavailable';
}

function semantic(
  grades: GradeRow[],
  observations: JudgeObservationRow[],
  runs: RunRow[],
  declared: { id: string; kind: string; targetSlotId: string | null }[],
) {
  let validPairs = 0,
    missingOrInvalidPairs = 0,
    disagreement = 0,
    unanimousUnclear = 0,
    rawUnclear = 0,
    unresolved = 0;
  for (const run of runs) {
    const g = grades.find((g) => g.runId === run.id);
    const coverage = record(g?.breakdown.coverage),
      judged = record(coverage.judged);
    unresolved += array(coverage.unresolved).length;
    const ids = array(judged.observationIds).length
      ? array(judged.observationIds)
      : declared
          .filter((s) => s.kind === 'candidate' && s.targetSlotId === run.slotId)
          .map((s) => observations.find((o) => o.slotId === s.id)?.id);
    if (!ids.length) continue;
    const pair = ids.map((id) => observations.find((o) => o.id === id));
    const [a, b] = pair;
    if (
      ids.length !== 2 ||
      ids[0] === ids[1] ||
      !a ||
      !b ||
      a.repeatIndex === b.repeatIndex ||
      a.experimentId !== b.experimentId ||
      a.judgePolicyHash !== b.judgePolicyHash ||
      a.calibrationIdentity !== b.calibrationIdentity ||
      json(a.request) !== json(b.request) ||
      [a, b].some(
        (o) =>
          o.kind !== 'candidate' ||
          o.targetRunId !== run.id ||
          o.experimentId !== run.experimentId ||
          !o.dispatchedAt ||
          o.outcome !== 'completed' ||
          !o.result ||
          o.result.exclusions.length ||
          !o.result.votes,
      )
    ) {
      missingOrInvalidPairs++;
      continue;
    }
    const mapped = (o: JudgeObservationRow) =>
      new Map(
        o.request.permutation.map((p) => [
          p.criterionId,
          o.result!.votes!.find((v) => v.criterionId === p.requestId)?.verdict,
        ]),
      );
    const left = mapped(a),
      right = mapped(b);
    if (left.size !== right.size || [...left].some(([id, v]) => !v || !right.get(id))) {
      missingOrInvalidPairs++;
      continue;
    }
    validPairs++;
    for (const [id, v] of left) {
      const w = right.get(id);
      rawUnclear += Number(v === 'unclear') + Number(w === 'unclear');
      if (v !== w) disagreement++;
      else if (v === 'unclear') unanimousUnclear++;
    }
  }
  return {
    validPairs,
    missingOrInvalidPairs,
    disagreement,
    unanimousUnclear,
    rawUnclear,
    unresolved,
  };
}

function structural(grades: GradeRow[]) {
  const checks = new Map<
    string,
    { id: string; observed: number; measured: number; passed: number }
  >();
  const criteria = new Map<
    string,
    { id: string; observed: number; measured: number; passed: number; structuralCredit: number }
  >();
  for (const g of grades) {
    for (const raw of g.breakdown.checks) {
      const c = record(raw);
      if (typeof c.id !== 'string') continue;
      const tally = checks.get(c.id) ?? { id: c.id, observed: 0, measured: 0, passed: 0 };
      tally.observed++;
      tally.measured += Number(
        c.measured === true || (c.measured === undefined && typeof c.passed === 'boolean'),
      );
      tally.passed += Number(c.passed === true);
      checks.set(c.id, tally);
    }
    for (const raw of array(record(g.breakdown.coverage).criteria)) {
      const c = record(raw);
      if (typeof c.id !== 'string') continue;
      const tally = criteria.get(c.id) ?? {
        id: c.id,
        observed: 0,
        measured: 0,
        passed: 0,
        structuralCredit: 0,
      };
      tally.observed++;
      tally.measured += Number(c.measured === true);
      tally.passed += Number(c.passed === true);
      tally.structuralCredit += number(c.structuralCredit) ?? 0;
      criteria.set(c.id, tally);
    }
  }
  const ordered = <T extends { id: string }>(rows: T[]) =>
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    grades: grades.length,
    checks: ordered([...checks.values()]),
    criteria: ordered([...criteria.values()]),
    trapRecall: {
      mean: mean(grades.map((g) => g.breakdown.trapRecall).filter((v): v is number => v !== null)),
      known: grades.filter((g) => g.breakdown.trapRecall !== null).length,
    },
    precision: {
      mean: mean(
        grades.map((g) => g.breakdown.precision.value).filter((v): v is number => v !== null),
      ),
      known: grades.filter((g) => g.breakdown.precision.value !== null).length,
      provisional: grades.some((g) => g.breakdown.precision.provisional),
    },
  };
}

/** Pure, deterministic calculation on a bounded stored snapshot. Never reads artifacts or calls a provider. */
export function calculateReport(
  rawSpec: ReportSpec,
  snapshot: ReportSnapshot,
  options: { maxRows?: number; maxBytes?: number } = {},
) {
  const spec = parseReportSpec(rawSpec);
  const maxRows = options.maxRows ?? REPORT_LIMITS.maxRows;
  const maxBytes = options.maxBytes ?? REPORT_LIMITS.maxBytes;
  if (
    !Number.isSafeInteger(maxRows) ||
    maxRows < 1 ||
    maxRows > REPORT_LIMITS.maxRows ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > REPORT_LIMITS.maxBytes
  )
    throw new RangeError('Invalid report limit');
  try {
    if (
      Object.values(snapshot).reduce((n, rows) => n + rows.length, 0) > maxRows ||
      Buffer.byteLength(json(snapshot)) > maxBytes
    )
      throw new ReportRefusal('report_limit');
  } catch (error) {
    if (error instanceof JsonLimitError) throw new ReportRefusal('report_limit');
    throw error;
  }
  const selectedIds = [
    ...new Set([...spec.arms, ...(spec.pilotExperimentId ? [spec.pilotExperimentId] : [])]),
  ];
  const experiments = unique(
    snapshot.experiments.filter((e) => selectedIds.includes(e.id)),
    (e) => e.id,
  );
  if (spec.arms.some((id) => !experiments.some((e) => e.id === id)))
    throw new ReportRefusal('experiment_missing');
  const runs = unique(
    snapshot.runs.filter((r) => selectedIds.includes(r.experimentId)),
    (r) => r.id,
  );
  const grades = unique(
    snapshot.grades.filter((g) => runs.some((r) => r.id === g.runId)),
    (g) => `${g.runId}\0${gradeHeadIdentity(g)}`,
  );
  const sources = experiments.flatMap((e) =>
    e.policy.calibrationSource ? [e.policy.calibrationSource] : [],
  );
  const observations = unique(
    snapshot.observations.filter(
      (o) =>
        selectedIds.includes(o.experimentId) ||
        (o.kind === 'calibration' &&
          sources.some(
            (source) =>
              source.experimentId === o.experimentId && source.observationIds.includes(o.id),
          )),
    ),
    (o) => o.id,
  );
  const ledger = unique(
    snapshot.ledger.filter((l) => selectedIds.includes(l.experimentId)),
    (l) => l.id,
  );
  const heads = new Map<string, GradeRow | null>();
  if (spec.historicalGrades.some((g) => !runs.some((r) => r.id === g.runId)))
    throw new ReportRefusal('historical_grade_missing');
  for (const run of runs) {
    const lineage = grades.filter((g) => g.runId === run.id);
    let head: GradeRow | null;
    try {
      head = resolveGradeHead(lineage, spec.graderVersion);
    } catch (e) {
      if (e instanceof GradeHeadAmbiguous) throw new ReportRefusal('grade_head_ambiguous');
      throw e;
    }
    const historical = spec.historicalGrades.find((g) => g.runId === run.id);
    if (historical) {
      head = lineage.find((g) => gradeHeadIdentity(g) === gradeHeadIdentity(historical)) ?? null;
      if (!head) throw new ReportRefusal('historical_grade_missing');
    }
    if (head && spec.keyHash && head.keyHash !== spec.keyHash) head = null;
    heads.set(run.id, head);
  }
  const cells = experiments
    .flatMap((exp) =>
      exp.policy.cells.map((cell) => {
        const slots = exp.policy.slots.filter((s) => s.cellId === cell.id);
        const cellRuns = runs.filter(
          (r) => r.experimentId === exp.id && slots.some((s) => s.id === r.slotId),
        );
        if (
          new Set(cellRuns.map((r) => r.slotId)).size !== cellRuns.length ||
          cellRuns.some((r) => json(r.snapshot) !== json(cell.snapshot))
        )
          throw new ReportRefusal('snapshot_invalid');
        const excluded = {
          missing: 0,
          pending: 0,
          unavailable: 0,
          unresolved: 0,
          excluded: 0,
          plan_drift: 0,
        };
        const eligible: { run: RunRow; grade: GradeRow }[] = [];
        const currentGrades: GradeRow[] = [];
        const planDrift = [];
        for (const r of cellRuns) {
          const g = heads.get(r.id) ?? null;
          if (g) currentGrades.push(g);
          const status = eligibility(g, r);
          if (status === 'eligible' && g) eligible.push({ run: r, grade: g });
          else if (status !== 'eligible') excluded[status]++;
          // Listed on the flag alone: a flagged regrade of an excluded run is still a regrade to show.
          if (g && 'planDrift' in record(g.breakdown.coverage)) {
            const flag = record(record(g.breakdown.coverage).planDrift);
            planDrift.push({
              runId: r.id,
              status: g.status,
              score: g.score,
              graderVersion: g.graderVersion,
              keyHash: g.keyHash,
              replayIdentity: g.replayIdentity,
              runPlanSha256: hex64(flag.runPlanSha256),
              keyPlanSha256: hex64(flag.keyPlanSha256),
            });
          }
        }
        excluded.missing += slots.length - cellRuns.length;
        const scores = eligible.map((e) => e.grade.score!);
        const outcomes = {
          succeeded: 0,
          failed: 0,
          timed_out: 0,
          cancelled: 0,
          unknown: 0,
          reserved: 0,
          inFlight: 0,
          notStarted: slots.length - cellRuns.length,
        };
        for (const r of cellRuns) {
          if (r.outcome) outcomes[r.outcome]++;
          else outcomes[r.dispatchedAt ? 'inFlight' : 'reserved']++;
        }
        const provider = record(cell.snapshot.providerSnapshot);
        const metricRows = cellRuns
          .filter((r) => r.dispatchedAt)
          .flatMap((r) => (r.result ? [r.result] : []));
        const cellObservations = observations.filter(
          (o) => o.experimentId === exp.id && o.unitId === cell.snapshot.unitId,
        );
        const calibrationSlots = (exp.policy.admission?.judgeSlots ?? []).filter(
          (s) => s.kind === 'calibration' && s.unitId === cell.snapshot.unitId,
        );
        const source =
          exp.policy.calibrationSource?.scope.unitId === cell.snapshot.unitId
            ? exp.policy.calibrationSource
            : undefined;
        const calibration = source
          ? observations.filter(
              (o) =>
                o.kind === 'calibration' &&
                o.experimentId === source.experimentId &&
                source.observationIds.includes(o.id),
            )
          : cellObservations.filter((o) => o.kind === 'calibration');
        const judged = currentGrades.map((g) => record(record(g.breakdown.coverage).judged));
        const evidence = spec.retainedPlans.find((e) => e.experimentId === exp.id);
        const plan = record(evidence?.plan);
        const valid =
          spec.axis === 'model' &&
          !reportPlanEvidence(exp, spec).reasons.some((r) =>
            [
              'retained_plan_missing',
              'retained_plan_invalid',
              'composition_evidence_invalid',
            ].includes(r),
          );
        const runtime = record(valid ? plan.runtime : null);
        const contestant = record(runtime.contestant);
        const text = (value: unknown) => (typeof value === 'string' ? value : null);
        return {
          ...(spec.axis === 'model'
            ? {
                contestant: {
                  providerRef: text(valid ? plan.providerRef : null),
                  provider: Object.fromEntries(
                    ['id', 'name', 'cli', 'model', 'cliVersion', 'effortLevel', 'authMode'].map(
                      (key) => [key, text(provider[key])],
                    ),
                  ),
                  runtimeTransport: text(runtime.transport),
                  transportPolicy: {
                    model: text(record(contestant.transportPolicy).model),
                    effort: text(record(contestant.transportPolicy).effort),
                  },
                },
              }
            : {}),
          id: sha256(json({ experimentId: exp.id, cohortHash: exp.cohortHash, cell })),
          experimentId: exp.id,
          cellId: cell.id,
          unitId: cell.snapshot.unitId,
          pack: { packId: exp.packId, inputHash: exp.inputHash, keyHash: exp.keyHash },
          cohortHash: exp.cohortHash,
          model: cell.snapshot.requestedModel,
          servedModels: [
            ...new Set(
              cellRuns.flatMap((r) => (r.result?.servedModel ? [r.result.servedModel] : [])),
            ),
          ].sort(),
          servedModelCoverage: {
            known: cellRuns.filter((r) => r.result?.servedModel).length,
            observations: cellRuns.length,
          },
          cli:
            typeof provider.cli === 'string'
              ? provider.cli
              : typeof provider.name === 'string'
                ? provider.name
                : null,
          cliVersion: cell.snapshot.cliVersion,
          effort: cell.snapshot.effort,
          effortSource: cell.snapshot.effortSource,
          actualEffort: unique(
            cellRuns.flatMap((r) => (r.result?.effortDecision ? [r.result.effortDecision] : [])),
            json,
          ),
          actualEffortCoverage: {
            known: cellRuns.filter((r) => r.result?.effortDecision).length,
            observations: cellRuns.length,
          },
          n: scores.length,
          planned: slots.length,
          mean: mean(scores),
          interval: null as ReportInterval | null,
          ...(spec.axis === 'model' ? { contestantHashDifferences: [] as string[] } : {}),
          intervalReasons: [] as (ComparisonReason | 'insufficient_variance_evidence')[],
          excluded,
          planDrift,
          outcomes,
          contributors: eligible.map(({ run, grade }) => ({
            runId: run.id,
            graderVersion: grade.graderVersion,
            keyHash: grade.keyHash,
            replayIdentity: grade.replayIdentity,
            graderBuild: grade.graderBuild,
            applyBuild: grade.applyBuild,
            historical: spec.historicalGrades.some((g) => g.runId === run.id),
          })),
          gradeHeads: cellRuns.map((r) => {
            const g = heads.get(r.id);
            return {
              runId: r.id,
              status: g?.status ?? null,
              score: g?.score ?? null,
              graderVersion: g?.graderVersion ?? null,
              keyHash: g?.keyHash ?? null,
              replayIdentity: g?.replayIdentity ?? null,
              eligibility: eligibility(g ?? null, r),
            };
          }),
          structural: structural(currentGrades),
          semantic: semantic(
            currentGrades,
            cellObservations,
            cellRuns,
            exp.policy.admission?.judgeSlots ?? [],
          ),
          judge: {
            identity: Object.fromEntries(
              ['policyHash', 'calibrationHash', 'familyMapHash', 'bindingHash'].map((k) => [
                k,
                hex64(record(record(exp.cohort).judge)[k]),
              ]),
            ),
            configurations: unique(
              cellObservations.map((o) => o.request.dispatch),
              json,
            ),
            servedModels: [
              ...new Set(
                cellObservations.flatMap((o) =>
                  o.result?.identity?.servedModel ? [o.result.identity.servedModel] : [],
                ),
              ),
            ].sort(),
            families: [
              ...new Set(
                cellObservations.flatMap((o) =>
                  o.result?.identity?.family ? [o.result.identity.family] : [],
                ),
              ),
            ].sort(),
            reductions: unique(
              judged
                .filter((j) => typeof j.reductionVersion === 'string')
                .map((j) => ({
                  version: j.reductionVersion,
                  policyHash: sha256(json(j.reductionPolicy ?? null)),
                })),
              json,
            ),
          },
          calibration: {
            provenance: source
              ? 'pinned cross-experiment source'
              : 'reconstructed same-experiment declarations',
            sourceExperimentId: source?.experimentId ?? exp.id,
            ...(source ? { evidenceDigest: source.evidenceDigest } : {}),
            qualification: 'recorded combined-grade evidence; not recomputed',
            declared: source?.observationIds.length ?? calibrationSlots.length,
            observations: calibration.length,
            controls: new Set(
              source
                ? calibration.map((o) => o.controlId)
                : calibrationSlots.map((s) => s.controlId),
            ).size,
            completedClean: calibration.filter(
              (o) =>
                o.outcome === 'completed' && o.dispatchedAt && o.result?.exclusions.length === 0,
            ).length,
            qualifiedGrades: judged.filter((j) => record(j.calibration).pass === true).length,
            observationIds: calibration.map((o) => o.id),
            createdAt: calibration.map((o) => o.createdAt),
            endedAt: calibration.map((o) => o.endedAt),
          },
          efficiency: efficiency(metricRows, cellRuns.filter((r) => r.dispatchedAt).length),
          allK: {
            definition: 'all declared contestant slots succeeded without exclusions',
            operationalSuccess:
              slots.length > 0 &&
              cellRuns.length === slots.length &&
              cellRuns.every((r) => r.outcome === 'succeeded' && r.result?.exclusions.length === 0),
            perfectGrades:
              slots.length > 0 && scores.length === slots.length && scores.every((s) => s === 100),
          },
        };
      }),
    )
    .sort(
      (a, b) =>
        selectedIds.indexOf(a.experimentId) - selectedIds.indexOf(b.experimentId) ||
        (a.cellId < b.cellId ? -1 : a.cellId > b.cellId ? 1 : 0),
    );
  const pilotCells = cells.filter((c) => c.experimentId === spec.pilotExperimentId);
  const pilotCell = pilotCells.length === 1 ? pilotCells[0] : undefined;
  const pilotScores =
    pilotCell?.contributors.map(
      (c) =>
        grades.find((g) => g.runId === c.runId && g.replayIdentity === c.replayIdentity)!.score!,
    ) ?? [];
  const pilotMean = mean(pilotScores);
  const sd =
    pilotScores.length === 4 && pilotMean !== null
      ? Math.sqrt(pilotScores.reduce((s, v) => s + (v - pilotMean) ** 2, 0) / 3)
      : null;
  const available =
    !!pilotCell && pilotCell.planned === 4 && pilotCell.n === 4 && sd !== null && sd > 0;
  const pilot = {
    experimentId: spec.pilotExperimentId,
    status: available ? 'available' : 'insufficient variance evidence',
    reasons: [] as ComparisonReason[],
    n: pilotScores.length,
    sampleSd: available ? sd : null,
    range: available ? Math.max(...pilotScores) - Math.min(...pilotScores) : null,
    df: 3,
    t: 3.182,
    model: pilotCell?.model ?? null,
    effort: pilotCell?.effort ?? null,
    effortSource: pilotCell?.effortSource ?? null,
  };
  const expFor = (id: string) => experiments.find((e) => e.id === id)!;
  const cellReasons = (
    a: (typeof cells)[number],
    b: (typeof cells)[number],
  ): ComparisonReason[] => {
    const out = new Set(comparisonReasons(expFor(a.experimentId), expFor(b.experimentId), spec));
    if (a.unitId !== b.unitId) out.add('unit_mismatch');
    if (
      (spec.axis === 'effort' &&
        (a.model !== b.model ||
          json(a.servedModels) !== json(b.servedModels) ||
          a.servedModels.length !== 1)) ||
      (spec.axis === 'model' && (a.servedModels.length !== 1 || b.servedModels.length !== 1)) ||
      a.servedModelCoverage.known <
        (spec.axis === 'model' ? a.servedModelCoverage.observations : a.n) ||
      b.servedModelCoverage.known <
        (spec.axis === 'model' ? b.servedModelCoverage.observations : b.n)
    )
      out.add('model_mismatch');
    if (
      a.cli === null ||
      b.cli === null ||
      a.cliVersion === null ||
      b.cliVersion === null ||
      (spec.axis === 'effort' && (a.cli !== b.cli || a.cliVersion !== b.cliVersion))
    )
      out.add('cli_mismatch');
    const keys = (c: typeof a) => [...new Set(c.contributors.map((g) => g.keyHash))].sort();
    if (keys(a).length !== 1 || json(keys(a)) !== json(keys(b))) out.add('grade_key_mismatch');
    const builds = (c: typeof a) =>
      [...new Set(c.contributors.map((g) => json([g.graderBuild, g.applyBuild])))].sort();
    if (builds(a).length !== 1 || json(builds(a)) !== json(builds(b)))
      out.add('grader_build_mismatch');
    return [...out].sort();
  };
  const interval = (center: number, se: number): ReportInterval => ({
    lower: center - 3.182 * se,
    upper: center + 3.182 * se,
  });
  for (const c of cells) {
    if (!available) c.intervalReasons.push('insufficient_variance_evidence');
    if (c.n === 0 || c.n !== c.planned) c.intervalReasons.push('incomplete_arm');
    if (pilotCell) {
      c.intervalReasons.push(...cellReasons(c, pilotCell));
      if (spec.axis === 'model')
        c.contestantHashDifferences = contestantHashDifferences(
          expFor(c.experimentId),
          expFor(pilotCell.experimentId),
        );
    }
    c.intervalReasons = [...new Set(c.intervalReasons)].sort();
    if (!c.intervalReasons.length) c.interval = interval(c.mean!, sd! / Math.sqrt(c.n));
  }
  const armCells = cells.filter((c) => spec.arms.includes(c.experimentId));
  if (available && !armCells.some((c) => c.interval !== null)) {
    pilot.status = 'insufficient compatibility evidence';
    pilot.reasons = [...new Set(armCells.flatMap((c) => c.intervalReasons))]
      .filter((r): r is ComparisonReason => r !== 'insufficient_variance_evidence')
      .sort();
  }
  const comparisons: {
    a: string;
    b: string;
    comparable: boolean;
    contestantHashDifferences?: string[];
    reasons: ComparisonReason[];
    difference: number | null;
    interval: ReportInterval | null;
    conclusion: string;
    floor: number | null;
  }[] = [];
  for (let i = 0; i < spec.arms.length; i++)
    for (let j = i + 1; j < spec.arms.length; j++) {
      const left = cells.filter((c) => c.experimentId === spec.arms[i]);
      const right = cells.filter((c) => c.experimentId === spec.arms[j]);
      for (const a of left)
        for (const b of right) {
          const reasons = cellReasons(a, b);
          if (a.n === 0 || a.n !== a.planned || b.n === 0 || b.n !== b.planned)
            reasons.push('incomplete_arm');
          if (pilotCell && (cellReasons(a, pilotCell).length || cellReasons(b, pilotCell).length))
            reasons.push('pilot_incompatible');
          const comparable = reasons.length === 0;
          const difference =
            comparable && a.mean !== null && b.mean !== null ? b.mean - a.mean : null;
          const uncertainty =
            comparable && available && difference !== null
              ? interval(difference, sd! * Math.sqrt(1 / a.n + 1 / b.n))
              : null;
          comparisons.push({
            a: a.id,
            b: b.id,
            comparable,
            ...(spec.axis === 'model'
              ? {
                  contestantHashDifferences: [
                    ...new Set([
                      ...contestantHashDifferences(expFor(a.experimentId), expFor(b.experimentId)),
                      ...(a.contestantHashDifferences ?? []),
                      ...(b.contestantHashDifferences ?? []),
                    ]),
                  ].sort(),
                }
              : {}),
            reasons: [...new Set(reasons)].sort(),
            difference,
            interval: uncertainty,
            floor: comparable && available ? pilot.range : null,
            conclusion: !comparable
              ? 'descriptive only'
              : !available
                ? 'insufficient variance evidence'
                : Math.abs(difference!) <= pilot.range!
                  ? 'no difference detected at this budget'
                  : 'difference exceeds pilot range; exploratory',
          });
        }
    }
  const calibration = observations.filter((o) => o.kind === 'calibration');
  const candidates = observations.filter((o) => o.kind === 'candidate');
  const observedMetrics = (rows: JudgeObservationRow[]) =>
    efficiency(
      rows.flatMap((o) => (o.dispatchedAt && o.result ? [o.result] : [])),
      rows.filter((o) => o.dispatchedAt).length,
    );
  return {
    analysisVersion: 'benchmark-report-v1' as const,
    axis: spec.axis,
    confidence: spec.confidence,
    floorStatistic: spec.floor,
    assumptions: [
      'Exploratory 95% t intervals, pilot df=3, t=3.182.',
      `Independent arm observations share the pilot variance proxy; transfer across ${spec.axis} is an assumption.`,
      'Recorded CLI duration excludes total harness time.',
      'Unchanged cloud model aliases do not prove immutable weights.',
      'Legacy grades do not retain calibration observation ids; source provenance is reconstructed from same-experiment declarations.',
    ],
    cells,
    pilot,
    comparisons,
    calibration: {
      observations: calibration.length,
      observationIds: calibration.map((o) => o.id),
      efficiency: observedMetrics(calibration),
    },
    candidateJudging: {
      observations: candidates.length,
      observationIds: candidates.map((o) => o.id),
      efficiency: observedMetrics(candidates),
    },
    exposure: ledger.map((l) => ({
      id: l.id,
      experimentId: l.experimentId,
      family: l.family,
      runId: l.runId,
      observationId: l.observationId,
      reservedTokens: l.reservedTokens,
      reservedUsd: l.reservedUsd,
      chargedTokens: l.chargedTokens,
      chargedUsd: l.chargedUsd,
      outcome: l.outcome,
    })),
  };
}
export type BenchmarkReport = ReturnType<typeof calculateReport>;
export const canonicalReport = (report: BenchmarkReport): string => json(report);
