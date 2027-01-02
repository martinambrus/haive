'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { TaskClaimEventView } from '@haive/shared/task-claim-paths';
import { MarkdownView } from '@/components/markdown/markdown-view';
import { api } from '@/lib/api-client';

const labels: Record<TaskClaimEventView['kind'], string> = {
  made: 'Claim made',
  grown: 'Claim grew',
  landed: 'Changes landed',
  ended_without_landing: 'Claim ended without landing',
  proceeded: 'Proceeded anyway',
  contract_change: 'Contract change',
  rename: 'Rename',
  removal: 'Removal',
  new_api: 'New API',
};
const announcementKinds = new Set<TaskClaimEventView['kind']>([
  'contract_change',
  'rename',
  'removal',
  'new_api',
]);

type Page = { items: TaskClaimEventView[]; nextCursor: string | null };
type Snapshot = Page & { taskId: string; headCursor: string | null; stale: boolean };

export function ClaimHistory({ taskId, waitId }: { taskId: string; waitId?: string | null }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const loadOlder = useRef<(cursor: string) => void>(() => {});
  useEffect(() => {
    let active = true,
      busy = false;
    async function load(cursor?: string) {
      if (!active || busy) return;
      busy = true;
      setLoading(true);
      try {
        const page = await api.get<Page>(
          `/tasks/${encodeURIComponent(taskId)}/claims/events${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`,
        );
        if (!active || !Array.isArray(page.items)) return;
        setSnapshot((previous) => {
          const current = previous?.taskId === taskId ? previous : null;
          if (cursor) {
            if (!current || current.nextCursor !== cursor) return current;
            return {
              ...current,
              items: [...current.items, ...page.items],
              nextCursor: page.nextCursor,
              stale: false,
            };
          }
          // Only retain older pages when the head still ends at exactly the same event.
          // Otherwise appending the old tail could skip newly inserted rows.
          if (page.nextCursor && current?.headCursor === page.nextCursor) {
            return {
              ...current,
              items: [...page.items, ...current.items.slice(page.items.length)],
              stale: false,
            };
          }
          return { ...page, taskId, headCursor: page.nextCursor, stale: false };
        });
      } catch (error) {
        if (!active) return;
        const status = (error as { status?: number })?.status;
        setSnapshot((previous) =>
          previous?.taskId === taskId && status !== 401 && status !== 403 && status !== 404
            ? { ...previous, stale: true }
            : null,
        );
      } finally {
        busy = false;
        if (active) setLoading(false);
      }
    }
    loadOlder.current = (cursor) => void load(cursor);
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [taskId, waitId]);
  if (snapshot?.taskId !== taskId || !snapshot.items.length) return null;
  const cursor = snapshot.nextCursor;
  return (
    <section
      aria-label="Claim history"
      className="min-w-0 rounded-lg border border-neutral-700 p-4"
    >
      <h2 className="text-sm font-semibold">Claim history</h2>
      {snapshot.stale && (
        <div role="status" className="mt-2 text-amber-300">
          <MarkdownView body="Could not refresh claim history. Showing the last available entries." />
        </div>
      )}
      <ol className="mt-3 space-y-3">
        {snapshot.items.map((item, index) => {
          const peers = item.source ? (item.recipients ?? []) : item.task ? [item.task] : [];
          return (
            <li key={index} className="space-y-1 border-t border-neutral-800 pt-3 text-sm">
              <div className="font-medium">{labels[item.kind]}</div>
              <div className="flex flex-wrap gap-2 text-xs text-neutral-400">
                {item.source ? 'This task' : !item.task ? 'Another task' : null}
                {peers.map((peer) => (
                  <Link
                    className="break-words text-sky-400 underline"
                    key={peer.id}
                    href={`/tasks/${encodeURIComponent(peer.id)}`}
                  >
                    {peer.title}
                  </Link>
                ))}
              </div>
              {item.paths.length > 0 && (
                <ul aria-label="Files">
                  {item.paths.map((path) => (
                    <li key={path} className="break-all font-mono text-xs">
                      {path}
                    </li>
                  ))}
                </ul>
              )}
              {item.components.length > 0 && (
                <ul aria-label="Components">
                  {item.components.map((name) => (
                    <li key={name} className="break-words text-xs">
                      {name}
                    </li>
                  ))}
                </ul>
              )}
              {item.matchesIncomplete && (
                <MarkdownView
                  body={
                    item.omitted
                      ? `Omitted ${item.omitted} ${item.omitted === 1 ? 'entry' : 'entries'} from the stored list.`
                      : 'Some paths or components may be missing.'
                  }
                />
              )}
              {announcementKinds.has(item.kind) &&
                (!item.source && !item.task ? (
                  <MarkdownView body="Summary hidden." />
                ) : item.summaryScrubbed ? (
                  <MarkdownView body="Summary expired." />
                ) : item.summary ? (
                  <MarkdownView body={item.summary} />
                ) : null)}
            </li>
          );
        })}
      </ol>
      {cursor && (
        <button
          type="button"
          className="mt-3 text-xs underline disabled:opacity-50"
          disabled={loading}
          onClick={() => loadOlder.current(cursor)}
        >
          Load older
        </button>
      )}
    </section>
  );
}
