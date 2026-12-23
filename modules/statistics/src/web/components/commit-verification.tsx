import { Card, CardDescription, CardHeader, CardTitle } from '@haive/web-kit/ui';
import type { StatsQuality } from '../api.js';
import { formatCount } from '../lib/format-stats.js';

const COLUMNS = [
  ['passed', 'Passed'],
  ['failed', 'Failed'],
  ['accepted_risk', 'Accepted risk'],
  ['stale', 'Stale'],
  ['not_run', 'Not run'],
  ['none', 'None'],
] as const;

export function CommitVerification({
  verification,
}: {
  verification: StatsQuality['verification'];
}) {
  const { stamped, unstamped, checks } = verification;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Commit verification</CardTitle>
        <CardDescription>
          What gate 3 recorded for each check, for the tasks it committed in this window.
        </CardDescription>
      </CardHeader>
      {stamped === 0 && unstamped === 0 ? (
        <p className="text-sm text-neutral-400">No commits in this window.</p>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {(
              [
                ['Commits with a stamp', stamped],
                ['Commits without a stamp', unstamped],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="min-w-0">
                <div className="text-xs text-neutral-400">{label}</div>
                <div className="font-mono text-xl text-neutral-100">{formatCount(value)}</div>
              </div>
            ))}
          </div>
          <p className="text-sm text-neutral-400">
            Commits without a stamp predate the feature or could not be stamped.
          </p>
          {stamped > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wider text-neutral-400">
                    <th className="pb-2 font-medium">Check</th>
                    {COLUMNS.map(([key, label]) => (
                      <th key={key} className="pb-2 text-right font-medium">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {checks.map(({ check, counts }) => (
                    <tr key={check} className="border-t border-neutral-800">
                      <td className="py-2 text-neutral-200">{check.replaceAll('_', ' ')}</td>
                      {COLUMNS.map(([key]) => (
                        <td key={key} className="py-2 text-right font-mono text-neutral-300">
                          {formatCount(counts[key])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
