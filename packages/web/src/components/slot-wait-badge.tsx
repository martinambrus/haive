'use client';

import { CLAIM_PARK_MESSAGE } from '@haive/shared/task-claim-paths';

import { Badge } from '@/components/ui';
import { formatDuration } from '@/lib/format-duration';
import type { SlotWait } from '@/lib/api-client';

const KIND_LABEL: Record<SlotWait['kind'], string> = {
  claim: CLAIM_PARK_MESSAGE,
  runtime: 'runtime slot',
  agent: 'agent slot',
  module: 'module setup',
  integration: 'integration',
  provider: 'disabled provider',
};

const KIND_TITLE: Record<SlotWait['kind'], string> = {
  claim: CLAIM_PARK_MESSAGE,
  runtime: 'Queued for a free runtime slot',
  agent: 'Queued for a free agent slot',
  module: "Waiting for its module's setup to finish",
  integration: 'Waiting for a required integration to become available',
  provider: 'Waiting for a disabled CLI provider to be enabled or the step CLI to be switched',
};

const STALE_HINT =
  'The queue has not checked in for over two minutes — the worker may have died, so this task ' +
  'is probably wedged rather than waiting. Check the worker, then Retry the step.';

/**
 * Badge for a task that is `running` in the database but actually parked: queued behind a
 * capacity cap, or (module kind) waiting for its module's schema setup. Shown INSTEAD of the
 * plain `running` status badge: the whole point is that "running" was indistinguishable from
 * "waiting in line" on the tasks listing. The wait duration re-renders on the caller's poll,
 * so it ticks without a timer of its own.
 */
export function SlotWaitBadge({ slotWait, className }: { slotWait: SlotWait; className?: string }) {
  const sinceMs = slotWait.since ? new Date(slotWait.since).getTime() : null;
  const waitedMs = sinceMs === null || Number.isNaN(sinceMs) ? null : Date.now() - sinceMs;
  const waited = waitedMs !== null && waitedMs > 0 ? ` · ${formatDuration(waitedMs)}` : '';
  return (
    <Badge
      variant={slotWait.stale ? 'error' : 'warning'}
      className={className}
      title={
        slotWait.stale
          ? `${slotWait.message ?? 'Queued for a slot'}\n\n${STALE_HINT}`
          : (slotWait.message ?? KIND_TITLE[slotWait.kind])
      }
    >
      <span className="truncate">
        {slotWait.kind === 'claim' ? KIND_LABEL.claim : `waiting: ${KIND_LABEL[slotWait.kind]}`}
        {waited}
        {slotWait.stale ? ' · stalled?' : ''}
      </span>
    </Badge>
  );
}
