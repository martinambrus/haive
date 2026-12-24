import Link from 'next/link';
import { GATE_SIGNALS } from '@haive/shared/constants';
import { Card, CardDescription, CardHeader, CardTitle } from '@haive/web-kit/ui';
import type { StatsQuality } from '../api.js';
import { formatCount } from '../lib/format-stats.js';

/** Quality tab card: how often each gate signal in observe mode would have blocked. */
export function GateObserved({ gateObserved }: { gateObserved: StatsQuality['gateObserved'] }) {
  const { decisions, skipped, signals, latest } = gateObserved;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Observed gate signals</CardTitle>
        <CardDescription>
          Gate 2 approvals in this window where a signal set to observe stood: what enforce would
          have blocked. Review them for false positives before turning on enforce.
        </CardDescription>
      </CardHeader>
      <div className="space-y-5">
        {decisions === 0 ? (
          <p className="text-sm text-neutral-400">
            No observed signals in this window. Counts appear only while a signal is set to observe
            (Admin &gt; Workflow).
          </p>
        ) : (
          <>
            <div className="min-w-0">
              <div className="text-xs text-neutral-400">Approvals with a standing signal</div>
              <div className="font-mono text-xl text-neutral-100">{formatCount(decisions)}</div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wider text-neutral-400">
                    <th className="pb-2 font-medium">Signal</th>
                    <th className="pb-2 text-right font-medium">Approvals</th>
                    <th className="pb-2 text-right font-medium">Tasks</th>
                  </tr>
                </thead>
                <tbody>
                  {signals.map((row) => (
                    <tr key={row.signal} className="border-t border-neutral-800">
                      <td className="py-2 text-neutral-200">{GATE_SIGNALS[row.signal].label}</td>
                      <td className="py-2 text-right font-mono text-neutral-300">
                        {formatCount(row.decisions)}
                      </td>
                      <td className="py-2 text-right font-mono text-neutral-300">
                        {formatCount(row.tasks)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="overflow-x-auto">
              <div className="mb-2 text-xs text-neutral-400">Latest approvals</div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wider text-neutral-400">
                    <th className="pb-2 font-medium">Task</th>
                    <th className="pb-2 font-medium">When</th>
                    <th className="pb-2 font-medium">Signals</th>
                  </tr>
                </thead>
                <tbody>
                  {latest.map((row) => (
                    <tr
                      key={`${row.taskId}-${row.createdAt}`}
                      className="border-t border-neutral-800"
                    >
                      <td className="py-2">
                        <Link href={`/tasks/${row.taskId}`} className="text-indigo-300 underline">
                          {row.title}
                        </Link>
                      </td>
                      <td className="py-2 text-neutral-400">
                        {new Date(row.createdAt).toLocaleString()}
                      </td>
                      <td className="py-2 text-neutral-300">
                        {row.signals.map((signal) => GATE_SIGNALS[signal].label).join(', ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {skipped > 0 && (
          <p className="text-sm text-neutral-400">
            {formatCount(skipped)}{' '}
            {skipped === 1
              ? 'stored observation could not be read and is not counted.'
              : 'stored observations could not be read and are not counted.'}
          </p>
        )}
      </div>
    </Card>
  );
}
