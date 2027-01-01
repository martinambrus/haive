import path from 'node:path';
import {
  calculateReport,
  canonicalReport,
  parseReportSpec,
  ReportRefusal,
  type BenchmarkReport,
} from '@haive/module-benchmarks/report';
import type { BenchmarkStore } from '@haive/module-benchmarks/store';
import { parseStrictJson } from '@haive/module-benchmarks/pack-codec';
import { readHostFile } from './manifest-inputs.js';

/** One strict, bounded report document. Retained dry-plan documents may be inline or
 * named by planFile relative to the specification; their contents never reach output. */
export async function readReportSpec(file: string) {
  try {
    const { data } = await readHostFile(file, 8 * 1024 * 1024);
    const raw = parseStrictJson(data, { jsonBytes: 8 * 1024 * 1024, entries: 10000, depth: 32 });
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const spec = raw as Record<string, unknown>;
      if (Array.isArray(spec.retainedPlans)) {
        if (spec.retainedPlans.length > 9) throw new ReportRefusal('report_spec_invalid');
        for (const entry of spec.retainedPlans) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const item = entry as Record<string, unknown>;
          if ('planFile' in item) {
            if (
              'plan' in item ||
              typeof item.planFile !== 'string' ||
              Object.keys(item).some(
                (k) => !['experimentId', 'planFile', 'composition'].includes(k),
              )
            )
              throw new ReportRefusal('report_spec_invalid');
            const { data: bytes } = await readHostFile(
              path.resolve(path.dirname(file), item.planFile),
              1024 * 1024,
            );
            const saved = parseStrictJson(bytes, {
              jsonBytes: 1024 * 1024,
              entries: 10000,
              depth: 32,
            }) as Record<string, unknown>;
            item.plan = saved.plan ?? saved;
            delete item.planFile;
          }
        }
      }
    }
    return parseReportSpec(raw);
  } catch (error) {
    if (error instanceof ReportRefusal) throw error;
    throw new ReportRefusal('report_spec_invalid');
  }
}

export async function readBenchmarkReport(
  store: Pick<BenchmarkStore, 'readReportSnapshot'>,
  spec: Awaited<ReturnType<typeof readReportSpec>>,
) {
  const ids = [
    ...new Set([...spec.arms, ...(spec.pilotExperimentId ? [spec.pilotExperimentId] : [])]),
  ];
  return calculateReport(spec, await store.readReportSnapshot(ids));
}

const fmt = (n: number | null) => (n === null ? 'unknown' : String(Math.round(n * 10000) / 10000));
/** Text and JSON share exactly one safe DTO; no stored body is rendered. */
export function renderBenchmarkReport(report: BenchmarkReport, json: boolean): string {
  if (json) return canonicalReport(report);
  const lines = [
    `Benchmark ${report.axis} comparison (${report.analysisVersion})`,
    ...report.assumptions,
  ];
  for (const c of report.cells) {
    lines.push(
      `\nExperiment ${c.experimentId} / cell ${c.cellId} / unit ${c.unitId}`,
      `Model ${c.model ?? 'unknown'}; served ${c.servedModels.join(', ') || 'unknown'}; CLI ${c.cli ?? 'unknown'} ${c.cliVersion ?? 'unknown'}; effort ${c.effort} (${c.effortSource})`,
      ...(c.contestant ? [`Contestant ${JSON.stringify(c.contestant)}`] : []),
      `Pack ${c.pack.packId}; input ${c.pack.inputHash}; key ${c.pack.keyHash}; cohort ${c.cohortHash}`,
      `Recorded effort ${JSON.stringify(c.actualEffort)}; coverage ${c.actualEffortCoverage.known}/${c.actualEffortCoverage.observations}; served-model coverage ${c.servedModelCoverage.known}/${c.servedModelCoverage.observations}`,
      `Score ${fmt(c.mean)}; eligible ${c.n}/${c.planned}; interval ${c.interval ? `[${fmt(c.interval.lower)}, ${fmt(c.interval.upper)}]` : `unavailable: ${c.intervalReasons.join(', ')}`}`,
      ...(c.contestantHashDifferences?.length
        ? [`Pilot unverified hashes=${c.contestantHashDifferences.join(', ')}`]
        : []),
      `Excluded ${JSON.stringify(c.excluded)}; outcomes ${JSON.stringify(c.outcomes)}`,
      ...(c.planDrift.length
        ? [
            `Plan-drift regrades, not verified under the corrected plan and left out of the numbers above ${JSON.stringify(c.planDrift)}`,
          ]
        : []),
      `Contributing grades ${JSON.stringify(c.contributors)}`,
      `Grade heads ${JSON.stringify(c.gradeHeads)}`,
      `Structural ${JSON.stringify(c.structural)}`,
      `Semantic ${JSON.stringify(c.semantic)}`,
      `Judge ${JSON.stringify(c.judge)}`,
      `Calibration ${JSON.stringify(c.calibration)}`,
      `Efficiency (recorded CLI duration in ms; includes failed dispatched calls) ${JSON.stringify(c.efficiency)}`,
      `Observed all-k ${JSON.stringify(c.allK)}`,
    );
  }
  lines.push(
    `\nPilot ${report.pilot.experimentId ?? 'missing'}: ${report.pilot.status}; n=${report.pilot.n}; s_p=${fmt(report.pilot.sampleSd)}; R_p=${fmt(report.pilot.range)}; df=3; t=3.182; reasons=${report.pilot.reasons.join(', ') || 'none'}`,
  );
  for (const d of report.comparisons)
    lines.push(
      `${d.a} -> ${d.b}: ${d.conclusion}; difference=${fmt(d.difference)}; floor=${fmt(d.floor)}; interval=${d.interval ? `[${fmt(d.interval.lower)}, ${fmt(d.interval.upper)}]` : 'unavailable'}; reasons=${d.reasons.join(', ') || 'none'}${d.contestantHashDifferences?.length ? `; unverified hashes=${d.contestantHashDifferences.join(', ')}` : ''}`,
    );
  lines.push(
    `Calibration overhead (distinct observation ids) ${JSON.stringify(report.calibration)}`,
    `Candidate judging overhead ${JSON.stringify(report.candidateJudging)}`,
    `Admission exposure (decimal strings; not measured spend) ${JSON.stringify(report.exposure)}`,
  );
  return lines.join('\n');
}
