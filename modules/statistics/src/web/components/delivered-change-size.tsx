import type { HostMarkdownView } from '@haive/web-kit/host';
import { Card, CardHeader, CardTitle } from '@haive/web-kit/ui';
import type { StatsChangeSize } from '../api.js';
import { InlineBar } from './ranked-bars.js';

const ROW_LIMIT = 12;
type Panel = StatsChangeSize['panels'][number];
type Row = Panel['rows'][number];

const number = (value: number | null) => (value === null ? 'unknown' : String(value));
const signed = (value: number | null) =>
  value !== null && value > 0 ? `+${value}` : number(value);
const REASON_LABELS: Record<string, string> = {
  unreadable_terminal: 'unreadable delivery record',
};
const counts = (values: Record<string, number | undefined>) =>
  Object.entries(values)
    .filter(([, count]) => count !== undefined && count > 0)
    .map(([reason, count]) => `${REASON_LABELS[reason] ?? reason.replaceAll('_', ' ')}: ${count}`)
    .join(' · ') || 'none';
const identity = (panel: {
  language: string;
  counterVersion: number | null;
  runtimeVersion: string | null;
  grammarPackageVersion: string | null;
}) =>
  `${panel.language} · counter ${panel.counterVersion ?? 'unknown'} · runtime ${panel.runtimeVersion ?? 'unknown'} · grammar ${panel.grammarPackageVersion ?? 'unknown'}`;
const label = (row: Row) => {
  if (row.attribution === 'mixed') return 'Mixed authors';
  if (row.attribution === 'not_recorded') return 'Not recorded';
  if (row.attribution === 'unclassified') return 'Unclassified authors';
  return `${row.cliName ?? 'unknown CLI'} × ${row.served ?? 'unknown model'}`;
};

function PanelRows({ panel }: { panel: Panel }) {
  const rows = [...panel.rows].sort((a, b) => (b.medianChurn ?? -1) - (a.medianChurn ?? -1));
  const max = Math.max(1, ...rows.map((row) => row.medianChurn ?? 0));
  const shown = rows.slice(0, ROW_LIMIT);
  return (
    <section className="min-w-0 space-y-3" aria-label={identity(panel)}>
      <h3 className="break-all text-sm font-medium text-neutral-200">{identity(panel)}</h3>
      <ol className="space-y-3">
        {shown.map((row, i) => (
          <li
            key={JSON.stringify([row.attribution, row.cliName, row.served])}
            className={`min-w-0 ${row.lowSample ? 'text-neutral-400' : 'text-neutral-200'}`}
          >
            <div className="flex items-baseline gap-2">
              <span className="shrink-0 text-xs text-neutral-400">{i + 1}</span>
              <span className="min-w-0 break-all text-sm" title={label(row)}>
                {label(row)}
              </span>
            </div>
            <div className="break-words font-mono text-xs tabular-nums">
              {`median churn ${number(row.medianChurn)} · median net ${signed(row.medianNet)} · n=${row.n} task-language observations · median fix rounds ${number(row.medianFixRounds)} (n=${row.fixRoundsN})`}
            </div>
            {row.lowSample && (
              <span className="text-xs text-neutral-400">Low sample (n &lt; 5)</span>
            )}
            {row.medianChurn !== null && <InlineBar value={row.medianChurn} max={max} />}
          </li>
        ))}
      </ol>
      {rows.length > shown.length && (
        <div className="text-xs text-neutral-400">
          {`+${rows.length - shown.length} more rows not shown (${shown.length} of ${rows.length}).`}
        </div>
      )}
    </section>
  );
}

export function DeliveredChangeSize({
  report,
  failed,
  onRetry,
  MarkdownView,
}: {
  report: StatsChangeSize | null;
  failed: boolean;
  onRetry: () => void;
  MarkdownView: HostMarkdownView;
}) {
  const notes = report
    ? [
        report.caveat,
        'Ranked by median churn; signed median net is shown numerically. Sizes count implementation units, not lines. Each language and counter/runtime/grammar version is a separate population. n counts task-language observations, not unique tasks across panels.',
        'Median fix rounds counts captured outer fix-loop rounds, with its own n. Unknown lifecycle coverage stays unknown; DAG inner coder repairs are not outer fix rounds. Low samples below five remain visible and muted. These unpaired task mixes do not establish causal CLI or model performance.',
        `Excluded tasks: ${counts(Object.fromEntries(Object.entries(report.excluded).filter(([reason]) => !['not_recorded', 'unclassified', 'outside_measured_languages'].includes(reason))))}.`,
        `Attribution counts (also included in numeric rows; not excluded tasks): ${counts({ not_recorded: report.excluded.not_recorded, unclassified: report.excluded.unclassified })}.`,
        `Tasks with at least one changed file in no measured language (informational; such a task may also be in the numeric rows or in the excluded counts): ${report.excluded.outside_measured_languages ?? 0}.`,
        `All-history records (not tasks; not narrowed by the date or provider filter): ${counts(report.excludedRecords)}.`,
        ...report.excludedPanels.map(
          (panel) => `Panel exclusions · ${identity(panel)}: ${counts(panel.excluded)}.`,
        ),
        ...(report.excludedPanels.length > 0
          ? [
              'Panel exclusion counts include panels without numeric samples; they may overlap across languages and must not be summed with global task counts.',
            ]
          : []),
      ].join('\n\n')
    : '';
  return (
    <Card>
      <CardHeader>
        <CardTitle>Delivered change size</CardTitle>
      </CardHeader>
      {failed ? (
        <div className="text-sm text-neutral-400" role="alert">
          <div>The delivered change size report could not be loaded.</div>
          <button type="button" className="mt-2 underline" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : !report ? (
        <div className="text-sm text-neutral-400">Loading...</div>
      ) : (
        <div className="min-w-0 space-y-5">
          <div className="text-sm text-indigo-300">{report.label}</div>
          {report.panels.length === 0 && (
            <div className="text-sm text-neutral-400">
              <MarkdownView
                body="No measured deliveries in this window."
                className="haive-md-inherit max-h-none p-0"
                enhanced={false}
              />
            </div>
          )}
          {report.panels.map((panel) => (
            <PanelRows
              key={JSON.stringify([
                panel.language,
                panel.counterVersion,
                panel.runtimeVersion,
                panel.grammarPackageVersion,
              ])}
              panel={panel}
            />
          ))}
          <div className="break-words text-sm text-neutral-400">
            <MarkdownView
              body={notes}
              className="haive-md-inherit max-h-none overflow-visible p-0"
              enhanced={false}
            />
          </div>
        </div>
      )}
    </Card>
  );
}
