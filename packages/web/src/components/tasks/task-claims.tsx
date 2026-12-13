'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { TaskClaimView } from '@haive/shared/task-claim-paths';
import { api } from '@/lib/api-client';
import { MarkdownView } from '@/components/markdown/markdown-view';

/** Read-only snapshot. An unavailable or disabled observation never obstructs the task. */
export function TaskClaims({ taskId }: { taskId: string }) {
  const [snapshot, setSnapshot] = useState<{ taskId: string; claims: TaskClaimView[] } | null>(
    null,
  );
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let busy = false;
    const load = () => {
      if (busy) return;
      busy = true;
      api
        .get<{ claims: TaskClaimView[] }>(`/tasks/${encodeURIComponent(taskId)}/claims`)
        .then((data) => {
          if (active)
            setSnapshot({ taskId, claims: Array.isArray(data.claims) ? data.claims : [] });
        })
        .catch(() => {
          if (active) setSnapshot(null);
        })
        .finally(() => {
          busy = false;
        });
    };
    load();
    const timer = setInterval(load, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [taskId, revision]);
  const claims = snapshot?.taskId === taskId ? snapshot.claims : [];
  if (!claims.length) return null;
  return (
    <section
      className="min-w-0 rounded-lg border border-neutral-700 p-4"
      aria-label="Other in-flight work"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Other in-flight work</h2>
        <button
          type="button"
          className="text-xs underline"
          onClick={() => setRevision((n) => n + 1)}
        >
          Refresh
        </button>
      </div>
      <MarkdownView body="File overlaps are observations only. Shared components provide context. Tasks continue normally." />
      <ul className="mt-3 space-y-3">
        {claims.map((claim, index) => (
          <li key={claim.task?.id ?? index} className="min-w-0 border-t border-neutral-800 pt-3">
            {claim.task && (
              <Link
                href={`/tasks/${encodeURIComponent(claim.task.id)}`}
                className="text-sky-400 underline"
              >
                <span className="break-words">{claim.task.title}</span>
              </Link>
            )}
            <div className="text-xs text-neutral-400">
              {claim.priority === 'earlier'
                ? 'Claimed earlier'
                : claim.priority === 'later'
                  ? 'Claimed later'
                  : 'Your task has no active claim'}
            </div>
            <ClaimList
              label="Expected files"
              values={claim.expectedFiles}
              truncated={claim.expectedFilesTruncated}
            />
            <ClaimList
              label="Actual files (cached)"
              values={claim.actualFiles}
              truncated={claim.actualFilesTruncated}
            />
            <ClaimList label="Components" values={claim.components} />
            <ClaimList
              label="Overlapping files"
              values={claim.overlappingFiles}
              truncated={claim.overlapIncomplete}
            />
            <ClaimList label="Shared components" values={claim.sharedComponents} />
          </li>
        ))}
      </ul>
    </section>
  );
}
function ClaimList({
  label,
  values,
  truncated,
}: {
  label: string;
  values: string[];
  truncated?: boolean;
}) {
  if (!values.length && !truncated) return null;
  return (
    <div className="mt-2 text-sm">
      <div className="font-medium">{label}</div>
      <ul>
        {values.map((value, i) => (
          <li key={i} className="break-all font-mono text-xs">
            {value}
          </li>
        ))}
      </ul>
      {truncated && (
        <MarkdownView body="Additional paths omitted; this list and its overlap check are incomplete." />
      )}
    </div>
  );
}
