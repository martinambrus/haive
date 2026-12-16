'use client';
import { LinkButton } from '@/components/ui';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api, type Task, type TaskListResponse, type TaskStatus } from '@/lib/api-client';
import { Badge, Card, CardDescription, CardHeader, CardTitle } from '@/components/ui';
import { CircleDot, FolderGit2 } from 'lucide-react';
import { SlotWaitBadge } from '@/components/slot-wait-badge';
import { isTaskDead, moduleStopBanner } from '@/lib/step-banners';
import { isBudgetHeld, pausedByLabel } from '@/lib/task-state';
import { TaskVote } from '@/components/task-vote';
import { UsageStrip } from '@/components/usage-strip';
import { formatDuration } from '@/lib/format-duration';
import { formatTokensAtLeast, fullTokens } from '@/lib/format-tokens';
import { mergeSpan } from '@/lib/merge-task-span';
import { usePageTitle } from '@/lib/use-page-title';
import { rememberTaskOrigin } from '@/lib/task-origin';
import { taskTypeLabel } from '@/lib/task-type-label';

type BadgeVariant = 'default' | 'success' | 'warning' | 'error';

function statusVariant(status: TaskStatus): BadgeVariant {
  switch (status) {
    case 'completed':
      return 'success';
    case 'failed':
    case 'cancelled':
      return 'error';
    case 'waiting_user':
    case 'waiting_pr':
      return 'warning';
    default:
      return 'default';
  }
}

// Memoized list row. The 3s poll replaces the tasks array each tick (new refs →
// rows re-render, acceptable), but typing in the search box re-renders TasksPage
// WITHOUT changing the tasks array — so memo bails and a keystroke no longer
// reconciles all loaded rows. Props are just `task`; everything else it uses is a
// module-level helper.
const TaskRow = memo(function TaskRow({ task }: { task: Task }) {
  const stopNote = moduleStopBanner(task, task.stop);
  return (
    <Link
      href={`/tasks/${task.id}`}
      // Read off the location rather than taken as a prop: the filters live in the
      // URL, and a prop would defeat the memo above on every filter change. Also
      // what stops a task opened from the plan earlier claiming the plan again
      // when it is next opened from this list.
      onClick={() =>
        rememberTaskOrigin(`/tasks/${task.id}`, {
          href: `${window.location.pathname}${window.location.search}`,
          label: 'Back to tasks',
        })
      }
      // min-w-0 because a grid item's floor is its MIN-CONTENT, and the capped title
      // contributes its whole cap to that: MEASURED, the widest row's min-content came out
      // 1104px inside a 960px track and the card overflowed the page. Before the cap the h2
      // could wrap, so the floor was one word wide and nothing showed.
      className="block min-w-0"
    >
      {/* @container: the row wraps by the card's width, not the viewport's, since the sidebar
          beside the list takes anything from 56 to 484px of the screen. */}
      <Card className="@container flex flex-col gap-2 transition-colors hover:border-indigo-700">
        <div className="flex items-center justify-between gap-3 @max-xl:flex-wrap">
          <div className="flex min-w-0 items-center gap-2 @max-xl:flex-wrap">
            {/* Ahead of the title because this is where tasks are COMPARED — the list is
                sorted by it, so the column of scores reads down the page. */}
            <TaskVote taskId={task.id} score={task.voteScore ?? 0} />
            {/* Capped and truncated for the same reason as the task page's fixed strip: the
                title is the only elastic item on the row, and an h2 with no ceiling WRAPS
                rather than shrinking — MEASURED, an 88-character title stood 2 lines tall at
                1920px with 12px left over before the timestamp, and 7 lines tall at 1280px.
                Every line of that tower is width the badges never get. Full string on hover.
                shrink-[2] settles who gives way once the row is genuinely tight: MEASURED at
                1280px the default weighting left the title 432px and squeezed the badges onto
                THREE lines, while losing 118px of title puts them back on two. */}
            <h2
              className="min-w-0 max-w-[36rem] shrink-[2] truncate text-lg font-semibold text-neutral-50 @max-xl:min-w-[min(8rem,100%)] @max-xl:flex-1"
              title={task.title}
            >
              {task.title}
            </h2>
            {/* The badges are their own flex line so they can WRAP under pressure instead of
                overflowing the card: with the title truncating, nothing else on the row gives.
                No min-w-0 here on purpose — min-width:auto bottoms the group out at its widest
                badge, which is exactly as far as it should compress. Below a 36rem card the row
                wraps instead, so there the group may shrink and a long badge truncates. */}
            <div className="flex flex-wrap items-center gap-2 @max-xl:min-w-0">
              {/* Both a paused task and one queued behind a capacity cap stay `running` in the
                  DB, which made "working", "held" and "waiting in line" look identical here.
                  Paused wins: it is the deliberate state, and the server already suppresses
                  slotWait for a paused task so the two can never both be set. A dead task keeps the
                  status it died in, so it is named ahead of all three. */}
              {isTaskDead(task) ? (
                <Badge
                  variant="error"
                  title="A step this task needs is no longer available, so nothing runs on it. Open it to see which."
                >
                  dead
                </Badge>
              ) : task.pausedAt || isBudgetHeld(task) ? (
                <Badge
                  variant="warning"
                  title={
                    task.pausedAt
                      ? `${pausedByLabel(task)} at ${new Date(task.pausedAt).toLocaleString()} — the orchestrator is not handing this task any work.`
                      : 'Held at its task budget. Raise or clear a limit, then Resume.'
                  }
                >
                  paused
                </Badge>
              ) : task.slotWait ? (
                <SlotWaitBadge slotWait={task.slotWait} className="@max-xl:max-w-full" />
              ) : (
                <Badge variant={statusVariant(task.status)}>{task.status}</Badge>
              )}
              <Badge>{taskTypeLabel(task)}</Badge>
              {task.repository && (
                <Badge
                  variant="info"
                  className="gap-1 @max-xl:max-w-full"
                  title={task.repository.name}
                >
                  <FolderGit2 className="h-3 w-3" />
                  <span className="@max-xl:truncate">{task.repository.name}</span>
                </Badge>
              )}
              {/* Current step as a badge, matching the fixed-header strip on the task page.
                  The server sends the same derived label to both surfaces, so this reads
                  "Phase 4: Implementation validation (fix loop 7)" exactly as the task header
                  does; the raw step id stays as the hover title, and is the fallback when an
                  older api omits the label. Hidden on done/cancelled tasks — there is no
                  "current" step then, and an amber badge would read as an alert. */}
              {task.currentStepId && task.status !== 'completed' && task.status !== 'cancelled' && (
                <Badge
                  variant="warning"
                  className="gap-1 @max-xl:max-w-full"
                  title={task.currentStepId}
                >
                  <CircleDot className="h-3 w-3" />
                  <span className="@max-xl:truncate">
                    {task.currentStepLabel ?? task.currentStepId}
                  </span>
                </Badge>
              )}
            </div>
          </div>
          <span className="shrink-0 whitespace-nowrap text-xs text-neutral-500">
            {new Date(task.createdAt).toLocaleString()}
          </span>
        </div>
        {/* Clamped: a task brief runs to a couple of thousand characters and rendered in full
            it was 7 to 12 lines per row, which is what pushed the next task off the screen.
            Two lines is the gist; the rest is one hover away and the whole of it is on the
            task page. */}
        {task.description && (
          <p className="line-clamp-2 text-xs text-neutral-400" title={task.description}>
            {task.description}
          </p>
        )}
        {task.errorMessage && <p className="text-xs text-red-400">{task.errorMessage}</p>}
        {stopNote && <p className="text-xs text-red-400">{stopNote.text}</p>}
        {task.timing && task.startedAt && (
          <div className="flex flex-wrap items-center gap-3 font-mono text-xs">
            <span className="text-neutral-300" title="Wall clock since the task started">
              wall {formatDuration(task.timing.wallMs)}
            </span>
            <span
              className="text-indigo-400"
              title="Agent active work time (idle waits and gaps excluded)"
            >
              work {formatDuration(task.timing.workMs)}
            </span>
            <span
              className="text-amber-400"
              title="Time the task sat parked: forms, slots, rate limits, pauses and restarts"
            >
              idle {formatDuration(task.timing.idleMs)}
            </span>
            <span
              className="text-emerald-400"
              title="Your active time at gates (focused while it waited)"
            >
              user {formatDuration(task.timing.userActiveMs)}
            </span>
            {/* Same basis as the detail page's effort figure and the estimation-accuracy
                math: work + user-active. Both operands come from the one computeTaskTiming
                the listing endpoint already runs, so no server change is needed. */}
            <span
              className="text-rose-400"
              title="Agent work + your active time = real task effort"
            >
              effort {formatDuration(task.timing.workMs + task.timing.userActiveMs)}
            </span>
            {task.tokenUsage && task.tokenUsage.totalTokens > 0 && (
              <span
                className="text-sky-300"
                title={`CLI tokens (provider-native): in ${task.tokenUsage.inputTokens.toLocaleString()} / out ${fullTokens(task.tokenUsage.outputTokens, task.tokenUsage.outputUnknownRuns ?? 0)} / total ${task.tokenUsage.totalTokens.toLocaleString()}`}
              >
                {formatTokensAtLeast(
                  task.tokenUsage.totalTokens,
                  task.tokenUsage.outputUnknownRuns ?? 0,
                )}{' '}
                tok
              </span>
            )}
          </div>
        )}
      </Card>
    </Link>
  );
});

const FILTER_SELECT_CLASS =
  'h-9 rounded-md border border-neutral-800 bg-neutral-950 px-2 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500';

// One page of tasks per fetch; the listing scrolls further pages in on demand.
const PAGE_SIZE = 20;
// The 3s live poll re-fetches the loaded span (newest-first) and refreshes it in
// place. Capped so a deep scroll doesn't refetch an unbounded set every tick;
// rows scrolled past this stay loaded but only refresh on the next scroll/filter.
const POLL_MAX = 100;

// Persist the user's last manually-chosen filter so returning to a bare
// /tasks restores it instead of resetting to "All". Deep-links from the
// repositories page carry ?repositoryId/?status and bypass this. The search
// term (?q) is intentionally URL-only — not persisted — so a stale search is
// not restored on a later visit.
const FILTER_STORAGE_KEY = 'haive:tasks-filter';

type SavedFilter = { repositoryId: string; status: string; hidePaused: string; showChats: string };

function readSavedFilter(): SavedFilter | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(FILTER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedFilter>;
    return {
      repositoryId: parsed.repositoryId ?? '',
      status: parsed.status ?? '',
      // Absent in filters saved before this flag existed — read as "off" rather than
      // undefined so the restore below never writes `hidePaused=undefined` into the URL.
      hidePaused: parsed.hidePaused ?? '',
      // Same reasoning as hidePaused: absent in filters saved before the flag
      // existed, read as "off".
      showChats: parsed.showChats ?? '',
    };
  } catch {
    return null;
  }
}

function writeSavedFilter(filter: SavedFilter): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify(filter));
  } catch {
    // storage disabled or over quota — remembering the filter is best-effort
  }
}

export default function TasksPage() {
  usePageTitle('Tasks');
  const router = useRouter();
  const searchParams = useSearchParams();
  const repoFilter = searchParams.get('repositoryId') ?? '';
  const statusFilter = searchParams.get('status') ?? '';
  const q = searchParams.get('q') ?? '';
  // Exclusion, not a status token: it rides ALONGSIDE the dropdown so "Unfinished" can mean
  // "unfinished minus the ones I paused". Inert while the dropdown itself says Paused — the
  // server ignores it there, and the checkbox renders disabled to say so.
  const hidePaused = searchParams.get('hidePaused') === '1';
  const hidePausedInert = statusFilter === 'paused';
  // Plan chats are hidden by the SERVER unless asked for: they are conversations
  // held in the plan canvas, not work items, and listing them buries real tasks
  // among a conversation's turns. This asks for them back.
  const showChats = searchParams.get('showChats') === '1';
  // Carried from a statistics drill-through so the list shows exactly the rows behind the
  // figure that was clicked. Not part of the saved filter: a date window is about one visit,
  // and restoring it days later would silently hide most of the user's tasks.
  const fromFilter = searchParams.get('from') ?? '';
  const toFilter = searchParams.get('to') ?? '';
  const taskClassFilter = searchParams.get('taskClass') ?? '';
  const filterKey = `${repoFilter}|${statusFilter}|${q}|${hidePaused ? '1' : ''}|${showChats ? '1' : ''}|${fromFilter}|${toFilter}|${taskClassFilter}`;
  const filtersActive = Boolean(
    repoFilter ||
    statusFilter ||
    q ||
    hidePaused ||
    showChats ||
    fromFilter ||
    toFilter ||
    taskClassFilter,
  );
  // A statistics drill-through names its own window in the URL. Restoring the saved filter over
  // it would silently discard the window the user just clicked and show a different set of rows,
  // so an explicit drill-through suppresses the restore entirely.
  const isDrillThrough = Boolean(fromFilter || toFilter || taskClassFilter);

  // On a bare, unfiltered visit that has a saved filter to restore, the mount
  // effect below router.replace()s to it. Detect that at render time so the
  // fetch effect can wait for the redirect instead of first flashing an
  // unfiltered list that the redirect then filters back down. Guard matches the
  // restore effect exactly (repositoryId/status only — q is not restored).
  const willRestoreFilter = useMemo(() => {
    if (searchParams.has('repositoryId') || searchParams.has('status')) return false;
    if (isDrillThrough) return false;
    const saved = readSavedFilter();
    return Boolean(
      saved && (saved.repositoryId || saved.status || saved.hidePaused || saved.showChats),
    );
  }, [searchParams, isDrillThrough]);

  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [total, setTotal] = useState(0);
  const [repoOptions, setRepoOptions] = useState<{ id: string; name: string }[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(q);

  // Latest loaded list / loadMore, so the poll and the IntersectionObserver can
  // read the freshest values without being torn down and rebuilt every render.
  const tasksRef = useRef<Task[] | null>(null);
  tasksRef.current = tasks;
  const loadMoreRef = useRef<() => void>(() => {});
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const loaded = tasks?.length ?? 0;
  const hasMore = tasks !== null && loaded < total;

  function qsFor(page: number, pageSize: number): string {
    const params = new URLSearchParams();
    params.set('page', String(page));
    params.set('pageSize', String(pageSize));
    if (repoFilter) params.set('repositoryId', repoFilter);
    if (statusFilter) params.set('status', statusFilter);
    if (q) params.set('q', q);
    if (hidePaused) params.set('hidePaused', '1');
    if (showChats) params.set('includeChats', '1');
    if (fromFilter) params.set('from', fromFilter);
    if (toFilter) params.set('to', toFilter);
    if (taskClassFilter) params.set('taskClass', taskClassFilter);
    return params.toString();
  }

  // Initial load + reset whenever a filter changes, plus the 3s live poll that
  // refreshes the currently-loaded span in place (newest-first).
  useEffect(() => {
    if (willRestoreFilter) return; // wait for the mount restore redirect to set the URL filter
    let cancelled = false;
    const fetchSpan = async (count: number) => {
      try {
        const data = await api.get<TaskListResponse>(`/tasks?${qsFor(1, count)}`);
        if (cancelled) return;
        setTasks((prev) => mergeSpan(prev, data.tasks, count));
        setTotal(data.total);
        setRepoOptions(data.repositories);
        setError(null);
      } catch (err) {
        if (!cancelled) setError((err as Error).message ?? 'Failed to load tasks');
      }
    };
    setTasks(null);
    setTotal(0);
    void fetchSpan(PAGE_SIZE);
    const timer = setInterval(() => {
      const n = tasksRef.current?.length ?? 0;
      void fetchSpan(Math.min(Math.max(n, PAGE_SIZE), POLL_MAX));
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, willRestoreFilter]);

  // Append the next page (older rows) on scroll. Dedups by id so an offset shift
  // from a task created at the top mid-scroll cannot duplicate a boundary row.
  async function loadMore() {
    const have = tasksRef.current?.length ?? 0;
    if (loadingMore || have === 0 || have >= total) return;
    setLoadingMore(true);
    try {
      const nextPage = Math.floor(have / PAGE_SIZE) + 1;
      const data = await api.get<TaskListResponse>(`/tasks?${qsFor(nextPage, PAGE_SIZE)}`);
      setTasks((prev) => {
        const byId = new Map((prev ?? []).map((t) => [t.id, t] as const));
        for (const t of data.tasks) byId.set(t.id, t);
        return Array.from(byId.values());
      });
      setTotal(data.total);
      setRepoOptions(data.repositories);
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to load more tasks');
    } finally {
      setLoadingMore(false);
    }
  }
  loadMoreRef.current = loadMore;

  // Observe the bottom sentinel; load the next page as it scrolls into view.
  // Re-attached when `hasMore` flips so it binds the sentinel once it renders.
  useEffect(() => {
    if (!hasMore) return;
    const el = sentinelRef.current;
    if (!el) return;
    const obs = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) loadMoreRef.current();
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasMore]);

  // Debounce the search box into the ?q param (which drives the server fetch).
  useEffect(() => {
    const t = setTimeout(() => {
      if (search !== q) setFilter('q', search);
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  // Restore the last manually-chosen filter on a fresh, unfiltered visit
  // (e.g. arriving from the nav). Repo-badge deep-links include params and
  // win, so they skip this. Mount-only by design.
  useEffect(() => {
    if (searchParams.has('repositoryId') || searchParams.has('status')) return;
    if (isDrillThrough) return;
    const saved = readSavedFilter();
    if (!saved || (!saved.repositoryId && !saved.status)) return;
    const params = new URLSearchParams();
    if (saved.repositoryId) params.set('repositoryId', saved.repositoryId);
    if (saved.status) params.set('status', saved.status);
    if (saved.hidePaused) params.set('hidePaused', saved.hidePaused);
    if (saved.showChats) params.set('showChats', saved.showChats);
    router.replace(`/tasks?${params.toString()}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function setFilter(
    key: 'repositoryId' | 'status' | 'q' | 'hidePaused' | 'showChats',
    value: string,
  ) {
    const params = new URLSearchParams(searchParams.toString());
    if (value) params.set(key, value);
    else params.delete(key);
    writeSavedFilter({
      repositoryId: params.get('repositoryId') ?? '',
      status: params.get('status') ?? '',
      hidePaused: params.get('hidePaused') ?? '',
      showChats: params.get('showChats') ?? '',
    });
    const qs = params.toString();
    router.replace(qs ? `/tasks?${qs}` : '/tasks', { scroll: false });
  }

  function clearFilters() {
    writeSavedFilter({ repositoryId: '', status: '', hidePaused: '', showChats: '' });
    setSearch('');
    router.replace('/tasks', { scroll: false });
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-neutral-50">Tasks</h1>
          <p className="text-sm text-neutral-400">
            Deterministic step engine runs. Status refreshes every few seconds.
          </p>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label="Search tasks by title"
            placeholder="Search title..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className={`${FILTER_SELECT_CLASS} w-44`}
          />
          <select
            aria-label="Filter by repository"
            value={repoFilter}
            onChange={(e) => setFilter('repositoryId', e.target.value)}
            className={`${FILTER_SELECT_CLASS} max-w-full`}
          >
            <option value="">All repositories</option>
            {repoOptions.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => setFilter('status', e.target.value)}
            className={FILTER_SELECT_CLASS}
          >
            <option value="">All statuses</option>
            <option value="unfinished">Unfinished</option>
            <option value="active">In progress</option>
            <option value="running">Running</option>
            <option value="waiting_slot">Waiting for slot</option>
            <option value="paused">Paused</option>
            <option value="waiting_user">Waiting on you</option>
            <option value="waiting_pr">Waiting on PR</option>
            <option value="open">Open</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <label
            className={`flex items-center gap-2 text-sm ${hidePausedInert ? 'text-neutral-600' : 'text-neutral-300'}`}
            title={
              hidePausedInert
                ? 'Not applied while the Paused filter is selected — that filter shows paused tasks on purpose.'
                : 'Exclude tasks you have paused from whichever status filter is active.'
            }
          >
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-neutral-700 bg-neutral-900 text-indigo-500 focus:ring-indigo-500"
              checked={hidePaused}
              disabled={hidePausedInert}
              onChange={(e) => setFilter('hidePaused', e.target.checked ? '1' : '')}
            />
            Hide paused
          </label>
          <label
            className="flex items-center gap-2 text-sm text-neutral-300"
            title="Plan chats are conversations held in the plan canvas, not work items, so they are left out of this list unless you ask for them."
          >
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-neutral-700 bg-neutral-900 text-indigo-500 focus:ring-indigo-500"
              checked={showChats}
              onChange={(e) => setFilter('showChats', e.target.checked ? '1' : '')}
            />
            Show plan chats
          </label>
          <LinkButton href="/tasks/new">New task</LinkButton>
        </div>
      </div>

      {/* Allowance left on each CLI the rows BELOW use — scoped to the current filter, so
          narrowing to one repo or one CLI narrows the meters with it. */}
      <UsageStrip tasks={tasks} />

      {error && (
        <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </div>
      )}

      {tasks === null && <div className="text-sm text-neutral-500">Loading...</div>}

      {tasks && tasks.length === 0 && !filtersActive && (
        <Card>
          <CardHeader>
            <CardTitle>No tasks yet</CardTitle>
            <CardDescription>
              Create one to run the onboarding step engine against a repository.
            </CardDescription>
          </CardHeader>
          <LinkButton href="/tasks/new" size="sm">
            New task
          </LinkButton>
        </Card>
      )}

      {tasks && tasks.length === 0 && filtersActive && (
        <div className="flex items-center gap-3 text-sm text-neutral-500">
          <span>No tasks match the current filters.</span>
          <button type="button" onClick={clearFilters} className="text-indigo-400 underline">
            Clear filters
          </button>
        </div>
      )}

      {tasks && tasks.length > 0 && (
        <div className="grid gap-3">
          {tasks.map((task) => (
            <TaskRow key={task.id} task={task} />
          ))}
        </div>
      )}

      {hasMore && (
        <div ref={sentinelRef} className="py-4 text-center text-sm text-neutral-500">
          {loadingMore ? 'Loading more...' : ''}
        </div>
      )}
    </div>
  );
}
