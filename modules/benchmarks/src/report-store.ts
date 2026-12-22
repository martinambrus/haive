import type postgres from 'postgres';
import { z } from 'zod';
import { REPORT_LIMITS, ReportRefusal, type ReportSnapshot } from './report-contracts.js';

export type ReportReadOptions = { [K in keyof typeof REPORT_LIMITS]?: number } & {
  /** Trusted integration-test observer, after the snapshot is established. Never supplied by the CLI. */
  onSnapshot?: (tx: postgres.TransactionSql) => Promise<void>;
};
const mapped = <T>(rows: Record<string, unknown>[]): T[] =>
  rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [
        k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
        v instanceof Date ? v.toISOString() : v,
      ]),
    ),
  ) as T[];

/** Count/byte admission precedes detailed allocation, in the SAME snapshot. Missing IDs
 * remain missing so the calculator can describe an absent pilot. No pack bodies are read. */
export async function readReportSnapshot(
  sql: postgres.Sql,
  rawIds: readonly string[],
  options: ReportReadOptions = {},
): Promise<ReportSnapshot> {
  const limits = { ...REPORT_LIMITS, ...options };
  for (const key of ['maxExperiments', 'maxRows', 'maxBytes', 'statementMs'] as const)
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > REPORT_LIMITS[key])
      throw new RangeError('Invalid report limit');
  const ids = [
    ...new Set(
      z
        .array(z.uuid())
        .min(1)
        .max(limits.maxExperiments)
        .parse(rawIds)
        .map((id) => id.toLowerCase()),
    ),
  ];
  const tables = [
    'benchmark_experiments',
    'benchmark_runs',
    'benchmark_grades',
    'benchmark_judge_observations',
    'benchmark_admission_ledger',
  ] as const;
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await tx`SELECT set_config('statement_timeout', ${String(limits.statementMs)}, true)`;
    const filter = (table: (typeof tables)[number]) =>
      table === 'benchmark_experiments'
        ? tx`id IN ${tx(ids)}`
        : table === 'benchmark_grades'
          ? tx`run_id IN (SELECT id FROM benchmark_runs WHERE experiment_id IN ${tx(ids)})`
          : table === 'benchmark_judge_observations'
            ? tx`(experiment_id IN ${tx(ids)} OR (kind = 'calibration' AND EXISTS (
                SELECT 1 FROM benchmark_experiments e
                WHERE e.id IN ${tx(ids)}
                  AND e.policy #>> '{calibrationSource,experimentId}' = benchmark_judge_observations.experiment_id::text
                  AND (e.policy #> '{calibrationSource,observationIds}') ? benchmark_judge_observations.id::text
              )))`
            : tx`experiment_id IN ${tx(ids)}`;
    let rows = 0,
      bytes = 0;
    for (const table of tables) {
      const [size] =
        await tx`SELECT count(*)::int AS rows, coalesce(sum(octet_length(to_jsonb(b)::text)), 0)::text AS bytes
        FROM (SELECT * FROM ${tx(table)} WHERE ${filter(table)} LIMIT ${limits.maxRows + 1}) b`;
      rows += size!.rows;
      bytes += Number(size!.bytes);
      if (rows > limits.maxRows || bytes > limits.maxBytes) throw new ReportRefusal('report_limit');
    }
    await options.onSnapshot?.(tx);
    const data: Record<string, unknown>[][] = [];
    for (const table of tables)
      data.push(
        await tx`SELECT * FROM ${tx(table)} WHERE ${filter(table)} LIMIT ${limits.maxRows + 1}`,
      );
    return {
      experiments: mapped(data[0]!),
      runs: mapped(data[1]!),
      grades: mapped(data[2]!),
      observations: mapped(data[3]!),
      ledger: mapped(data[4]!),
    };
  }) as Promise<ReportSnapshot>;
}
