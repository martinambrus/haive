'use client';
import { LinkButton } from '@/components/ui';
import { orderingBlockerMessage } from '@/lib/plan-ordering';

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import {
  CloudDownload,
  CloudUpload,
  LayoutGrid,
  ListOrdered,
  Link2,
  ListTree,
  Play,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import {
  createPlanNode,
  deletePlanEdge,
  getPlanUnread,
  postPlanUserActive,
  getRepoOnboardingStatus,
  getUiPrefs,
  patchUiPrefs,
  getPlanOverview,
  getPlanReady,
  getPlanTree,
  getPlanSnapshot,
  pullPlanSnapshot,
  api,
  savePlanSnapshot,
  searchPlan,
  startPlanAdvisory,
  startPlanSequence,
  type PlanNodeDetail,
  type PlanSearchMatch,
  type PlanTreeNode,
  type PlanDefects,
  type PlanNextUp,
  type PlanOrderingProgress,
  type PlanPullOutcome,
  type PlanMergeConflict,
  type PlanMergeState,
  type PlanMergeFailure,
  type PlanMergeResponse,
  type CliProvider,
  type CliProvidersResponse,
  getPlanBuildClis,
  getPlanMerge,
  startPlanMerge,
  type ApiError,
  type PlanSnapshotHealth,
  type UiPrefs,
} from '@/lib/api-client';
import { getPlanNode } from '@/lib/api-client';
import { Button, FormError, Input } from '@/components/ui';
import { cn } from '@/lib/cn';
import { usePageTitle } from '@/lib/use-page-title';
import { planOrigin, rememberTaskOrigin } from '@/lib/task-origin';
import { sequenceLabel } from '@/components/plan/plan-status';
import { PlanCardGrid } from '@/components/plan/plan-card-grid';
import { PlanDetailPanel, type PlanPanelTab } from '@/components/plan/plan-detail-panel';
import { PlanTree } from '@/components/plan/plan-tree';
import { PlanDeleteDialog } from '@/components/plan/plan-delete-dialog';
import { PlanStarter } from '@/components/plan/plan-starter';
import { PlanMergePanel } from '@/components/plan/plan-merge-panel';
import { isWithheldGitUrl } from '@haive/shared/schemas';
import { LinkOriginDialog } from '@/components/repos/link-origin-dialog';
import { ProjectStateConflictsBanner } from '@/components/project-state-conflicts-banner';
import { pullReportLines } from '@/lib/plan-pull-report';
import { showsPushAndPull, snapshotStatus, type SnapshotTone } from '@/lib/plan-snapshot';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { useActiveTime } from '@/lib/active-time/use-active-time';
import { usePlanActivityRegistry, usePlanPending } from '@/components/plan/plan-activity';

/**
 * The plan canvas.
 *
 * Drill-down, not a viewport: a breadcrumb plus one level of cards. Descending
 * fetches that level alone, so a 400-node plan never arrives in the browser at
 * once — only the hierarchy-only tree does, and that carries no bodies.
 */
/** How often unread badges are re-read while the plan is open. Slow on purpose:
 *  it answers "did a reply land somewhere else", which is a matter of seconds
 *  mattering to nobody, and the query runs for every node of the repo. */
const UNREAD_POLL_MS = 15_000;
const SNAPSHOT_POLL_MS = 10_000;
const SNAPSHOT_TONE_CLASS: Record<SnapshotTone, string> = {
  error: 'text-red-400',
  good: 'text-emerald-400',
  warn: 'text-amber-400',
  neutral: 'text-neutral-400',
};

export default function PlanPage() {
  usePageTitle('Plan');
  const params = useParams();
  const router = useRouter();
  const repositoryId = String(params.id);
  const activity = usePlanActivityRegistry();
  const activeTimeSink = useCallback(
    (deltaMs: number) => postPlanUserActive(repositoryId, deltaMs),
    [repositoryId],
  );
  useActiveTime({
    enabled: true,
    pending: activity.pending,
    contentKey: activity.contentKey,
    sink: activeTimeSink,
  });
  // The selected node lives in the URL, not in preferences: it is per-repo by
  // construction, it survives a reload, and Back from the new-task form returns
  // to the node the task was created from. Read once, at mount — after that the
  // page owns the selection and writes it back.
  //
  // Read through the browser rather than useSearchParams(): that hook opts the
  // route out of static rendering unless it sits under a Suspense boundary, and
  // this needs neither router state nor a re-render to answer.
  //
  // Filled in the mount effect below, NOT by this initialiser: on a client-side
  // navigation into the plan (the task page's "Back to plan") the location still
  // reads as the page being left while this component first renders, so the node
  // came back null and the mirror effect then stripped `?node=` from the URL the
  // link had just set. Effects run after the commit, where the URL is the new one.
  const initialNodeRef = useRef<string | null>(null);

  const [repoName, setRepoName] = useState('');
  const [nodeCount, setNodeCount] = useState(0);
  // Dependency knots, from the overview. A property of the PLAN rather than of
  // any node — a cycle has two ends and neither is the place to report it — so
  // it is surfaced once here rather than on every node it touches.
  const [defects, setDefects] = useState<PlanDefects | null>(null);
  const [ordering, setOrdering] = useState<PlanOrderingProgress | null>(null);
  // What to start next. From the overview rather than its own poll — it changes
  // when a task is created or finishes, both of which leave this page.
  const [nextUp, setNextUp] = useState<PlanNextUp | null>(null);
  const [startingNext, setStartingNext] = useState(false);
  const [defectsOpen, setDefectsOpen] = useState(false);
  const [sequencing, setSequencing] = useState<'idle' | 'starting' | 'navigating'>('idle');
  // The overview has no task status. Report only the start request this page owns.
  usePlanPending(activity.report, sequencing === 'starting');
  const [pullReport, setPullReport] = useState<PlanPullOutcome | null>(null);
  const [questionsKey, setQuestionsKey] = useState(0);
  const [removingEdge, setRemovingEdge] = useState(false);
  const [saveReport, setSaveReport] = useState<string | null>(null);
  const [linkingOrigin, setLinkingOrigin] = useState(false);
  // Fetched only while the plan is empty: it decides whether the "build from
  // the knowledge base" offer can exist at all. Null = unknown, treated as
  // onboarded so nothing hides on a failed check (same stance as the repos
  // page's `onboarded` handling).
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  const [focus, setFocus] = useState<PlanNodeDetail | null>(null);
  const [rootId, setRootId] = useState<string | null>(null);
  const [tree, setTree] = useState<PlanTreeNode[]>([]);
  // Unread assistant turns per node. Its own fetch rather than a field on the
  // tree: the same map badges the tree, the tiles and the panel's Chat tab.
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Which panel tab is open, held HERE because the panel unmounts every time
  // the selection clears — inside it, the choice died with each Escape.
  const [panelTab, setPanelTab] = useState<PlanPanelTab>('details');
  // The chat unmounts on card loads, tab changes and closing the panel. Its drafts
  // live for this page visit, keyed by repository and node rather than selection.
  const chatDrafts = useRef(new Map<string, string>());
  // Mirrors for the once-registered ESC listener.
  const selectedIdRef = useRef<string | null>(null);
  const pickedRef = useRef<ReadonlySet<string>>(new Set());
  const describeHintRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | { message: string; taskId?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [merge, setMerge] = useState<PlanMergeState | null>(null);
  const [scratch, setScratch] = useState<PlanMergeResponse['scratch']>(null);
  const [failedMerge, setFailedMerge] = useState<PlanMergeFailure | null>(null);
  const [conflict, setConflict] = useState<PlanMergeConflict | null>(null);
  const [startingMerge, setStartingMerge] = useState(false);
  usePlanPending(activity.report, startingMerge);
  const [mergeProviders, setMergeProviders] = useState<CliProvider[]>([]);
  const [mergeProviderId, setMergeProviderId] = useState('');
  const [snapshot, setSnapshot] = useState<PlanSnapshotHealth | null>(null);
  const [newTitle, setNewTitle] = useState('');
  // The breadcrumb's add-a-child input. Closed by default: it is an action,
  // not a permanent field, and it lives under the crumb whose child it makes.
  const [addingChild, setAddingChild] = useState(false);
  // Nodes ticked for ONE task that spans several of them. A set, deliberately
  // not `selectedId`: that is the cursor the detail panel follows, and reading a
  // card must never add it to a task.
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  // Shown once after "Add via task description", above the chat composer. State
  // rather than a stored preference: it explains the click that was just made,
  // so it belongs to that click and not to the account.
  const [describeHint, setDescribeHint] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<PlanSearchMatch[] | null>(null);
  // Whether the filter in `matches` came from the ready set rather than the
  // search box. Only the two writers of `matches` set it, so it can never
  // describe a filter that is not showing — and the grid, the tree and the
  // clear control need no change, only the line that counts what they show.
  const [readyFilter, setReadyFilter] = useState(false);
  // The ready set's own total, kept beside the rows it describes rather than
  // read off `nextUp` — the list endpoint clamps, and only its answer knows by
  // how much.
  const [readyTotal, setReadyTotal] = useState(0);

  // Which of the two views the user reads the plan in, and how wide the left
  // pane is. Both are PER-USER preferences, persisted server-side (not per
  // repo, not localStorage — a layout choice should follow the account). The
  // ref holds the last-saved blob so a view switch does not clobber the split
  // and vice versa; `tiles` / 55 are the optimistic defaults shown before the
  // fetch resolves.
  const [view, setView] = useState<'tree' | 'tiles'>('tiles');
  const [deleting, setDeleting] = useState(false);
  const [splitPct, setSplitPct] = useState(55);
  const [isWide, setIsWide] = useState(false);
  const prefsRef = useRef<UiPrefs>({});
  const splitHostRef = useRef<HTMLDivElement | null>(null);
  const splitDragging = useRef(false);
  // Live mirror of splitPct. The release handler reads THIS rather than a
  // setState updater: an updater must be pure, and StrictMode runs it twice,
  // which would fire the PUT twice per drag.
  const splitPctRef = useRef(55);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getUiPrefs().then((p) => {
      if (cancelled) return;
      // MERGE with local precedence, never replace: a pref the user changed
      // while this GET was in flight already sits in the ref, and overwriting
      // it here would drop it from the next PUT (which merges from the ref).
      const merged: UiPrefs = { ...p, ...prefsRef.current };
      prefsRef.current = merged;
      if (merged.planView === 'tree' || merged.planView === 'tiles') setView(merged.planView);
      if (
        merged.planTab === 'details' ||
        merged.planTab === 'links' ||
        merged.planTab === 'chat' ||
        merged.planTab === 'impact'
      ) {
        setPanelTab(merged.planTab);
      }
      if (typeof merged.planSplitPct === 'number') {
        const clamped = Math.min(80, Math.max(20, merged.planSplitPct));
        splitPctRef.current = clamped;
        setSplitPct(clamped);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const apply = () => setIsWide(mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);

  // ESC closes the detail panel. Ignored while the user is typing in a field —
  // an ESC meant to clear/leave an input must not also throw away an unsaved
  // body draft in the panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // A dialog on top owns Escape — closing it and the panel underneath on
      // one press loses work the user never asked to discard.
      if (document.querySelector('[data-haive-dialog]')) return;
      // The hint and the pick set go first, innermost-out: both are things the
      // user put on screen most recently, and one press should undo one of them
      // rather than everything at once.
      if (describeHintRef.current) {
        setDescribeHint(false);
        return;
      }
      if (pickedRef.current.size > 0) {
        setPicked(new Set());
        return;
      }
      if (!selectedIdRef.current) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === 'INPUT' ||
          t.tagName === 'TEXTAREA' ||
          t.tagName === 'SELECT' ||
          t.isContentEditable)
      ) {
        return;
      }
      setSelectedId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** Writes only the keys given, merged server-side. The blob has writers on other
   *  surfaces now — the app-shell sidebar stores its width there and is on this page too —
   *  and a whole-blob write from here would drop whatever it had saved since this page's
   *  own GET. The ref is still updated so the reads below stay current. */
  const persistPrefs = useCallback((patch: UiPrefs) => {
    prefsRef.current = { ...prefsRef.current, ...patch };
    void patchUiPrefs(patch).catch(() => {
      /* a failed preference write must not break the page */
    });
  }, []);

  const switchView = useCallback(
    (v: 'tree' | 'tiles') => {
      setView(v);
      persistPrefs({ planView: v });
    },
    [persistPrefs],
  );

  // Splitter drag: pct updates live (cheap state), the WRITE happens on release
  // only — a drag fires dozens of moves and each would be a PUT.
  const onSplitterDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    splitDragging.current = true;
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onSplitterMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!splitDragging.current || !splitHostRef.current) return;
    const rect = splitHostRef.current.getBoundingClientRect();
    const pct = Math.min(80, Math.max(20, ((e.clientX - rect.left) / rect.width) * 100));
    splitPctRef.current = pct;
    setSplitPct(pct);
  };
  const endSplitterDrag = (persist: boolean): void => {
    if (!splitDragging.current) return;
    splitDragging.current = false;
    setDragging(false);
    if (persist) {
      persistPrefs({ planSplitPct: Math.round(splitPctRef.current) });
    }
  };
  const onSplitterUp = (): void => endSplitterDrag(true);
  // A cancelled pointer (interrupted touch, stolen focus) never fires pointerup.
  // Without this the drag flag sticks and later moves resize with no button held.
  const onSplitterCancel = (): void => endSplitterDrag(false);

  // Unread badges are a NOTIFICATION surface: a reply that arrives while the
  // user is reading a different node has to show up on its own, and a plan chat
  // deliberately raises no toast to announce it. The chat panel only polls the
  // node it is open on, so without this a badge for any other node waited for a
  // manual refresh. One aggregate query, and only while the tab is visible.
  // Whether a merge conversation is open. Polled on the snapshot's cadence because
  // it gates the same two buttons and is the banner's only source.
  const refreshMerge = useCallback(async (): Promise<void> => {
    try {
      const res = await getPlanMerge(repositoryId);
      setMerge(res.merge);
      setScratch(res.scratch ?? null);
      // An empty read can mean cleanup just finished or the checkout is
      // unavailable. Neither explains why the person's start was refused.
      if (res.merge) setError((current) => (typeof current === 'string' ? current : null));
      setFailedMerge(res.failedMerge ?? null);
    } catch {
      /* a merge state that will not load must not break the page */
    }
  }, [repositoryId]);

  // Loaded only once there is a conflict to resolve, since that is the only thing on
  // this page that picks a CLI. Preselected from the server's pick, exactly as the
  // plan chat's picker does — but OFFERED, because the fallback is whatever ran last
  // and that is not necessarily a model that can resolve a merge. MEASURED: left to
  // the fallback it chose a 1.7b fixture-capture model, which answered by asking which
  // path to inspect.
  useEffect(() => {
    if (!conflict) return;
    let cancelled = false;
    void Promise.all([
      api.get<CliProvidersResponse>('/cli-providers'),
      getPlanBuildClis(repositoryId).catch(() => ({ plannerCliProviderId: null })),
    ])
      .then(([res, clis]) => {
        if (cancelled) return;
        const enabled = res.providers.filter((p) => p.enabled);
        setMergeProviders(enabled);
        setMergeProviderId((current) => {
          if (current) return current;
          const plannerId = clis.plannerCliProviderId;
          if (plannerId && enabled.some((p) => p.id === plannerId)) return plannerId;
          return res.defaultProviderId ?? '';
        });
      })
      .catch(() => {
        /* the picker is optional — without it the server picks the provider */
      });
    return () => {
      cancelled = true;
    };
  }, [conflict, repositoryId]);

  useEffect(() => {
    void refreshMerge();
    const timer = setInterval(() => {
      if (!document.hidden) void refreshMerge();
    }, SNAPSHOT_POLL_MS);
    return () => clearInterval(timer);
  }, [refreshMerge]);

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      if (document.hidden) return;
      void getPlanUnread(repositoryId)
        .then((u) => !cancelled && setUnread(u.counts))
        .catch(() => {});
    };
    const timer = setInterval(load, UNREAD_POLL_MS);
    // Coming back to the tab should not wait out the interval.
    document.addEventListener('visibilitychange', load);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [repositoryId]);

  // File reconciliation is asynchronous: an API edit commits the DB revision,
  // then wakes the worker. Poll just the compact health endpoint so the header
  // moves from "updating" to "ready to commit" without reloading the plan.
  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      if (document.hidden) return;
      void getPlanSnapshot(repositoryId)
        .then((value) => !cancelled && setSnapshot(value))
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, SNAPSHOT_POLL_MS);
    document.addEventListener('visibilitychange', load);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [repositoryId]);

  const loadRoot = useCallback(async (): Promise<string | null> => {
    const [overview, treeRes] = await Promise.all([
      getPlanOverview(repositoryId),
      getPlanTree(repositoryId),
      // Best-effort: a badge that fails to load must not stop the plan
      // rendering.
      getPlanUnread(repositoryId)
        .then((u) => setUnread(u.counts))
        .catch(() => {}),
    ]);
    setRepoName(overview.repositoryName);
    setNodeCount(overview.nodeCount);
    setDefects(overview.defects ?? null);
    setOrdering(overview.ordering ?? null);
    setNextUp(overview.nextUp ?? null);
    setRootId(overview.root?.id ?? null);
    setTree(treeRes.nodes);
    return overview.root?.id ?? null;
  }, [repositoryId]);

  async function saveSnapshot(push: boolean): Promise<void> {
    setSnapshotBusy(true);
    setError(null);
    setSaveReport(null);
    setPullReport(null);
    setConflict(null);
    try {
      const result = await savePlanSnapshot(repositoryId, { push });
      // A conflict is neither success nor failure: nothing was pushed, nothing was
      // lost, and the next move is a conversation rather than a retry. It arrives as
      // a RESULT because a job error crosses the queue as a bare string and the paths
      // would not survive it.
      if (result.conflict) {
        setConflict(result.conflict);
        setSnapshot(await getPlanSnapshot(repositoryId));
        return;
      }
      // Say which of the three things happened. The commit is already skipped
      // when the staged files are unchanged, so a second Save is a no-op — but
      // silence looked identical to a second commit, which is exactly the doubt
      // this line removes.
      const report = result.committed
        ? `Committed ${result.commitSha?.slice(0, 12) ?? ''}${result.pushed ? ` and pushed to ${result.branch ?? 'origin'}` : ''}.`
        : result.pushed
          ? `Already committed — pushed to ${result.branch ?? 'origin'}.`
          : 'Already up to date — the committed snapshot already matches this plan.';
      setSaveReport(
        result.pushed && result.upstreamError
          ? `${report} Warning: ${result.upstreamError}`
          : report,
      );
      setSnapshot(await getPlanSnapshot(repositoryId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save the plan snapshot');
    } finally {
      setSnapshotBusy(false);
      setQuestionsKey((k) => k + 1);
    }
  }

  /** Delete one dependency edge from the defect report. Never automatic: the
   *  plan says two things depend on each other and only a person knows which of
   *  them is the wrong claim. */
  async function removeDefectEdge(edgeId: string): Promise<void> {
    setRemovingEdge(true);
    setError(null);
    try {
      await deletePlanEdge(repositoryId, edgeId);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove the dependency');
    } finally {
      setRemovingEdge(false);
    }
  }

  async function pullSnapshot(): Promise<void> {
    // Confirmed, unlike Save: this is the one control that changes the local
    // plan from outside, and the checkout moves with it.
    if (
      !window.confirm(
        'Pull the latest commits and merge the committed plan into this one?\n\n' +
          'Nodes are added and updated. Nodes that exist only here are KEPT, never deleted — ' +
          'you will be told which.',
      )
    ) {
      return;
    }
    setSnapshotBusy(true);
    setError(null);
    setPullReport(null);
    setSaveReport(null);
    try {
      const result = await pullPlanSnapshot(repositoryId);
      if (result.conflict) {
        setConflict(result.conflict);
        setSnapshot(await getPlanSnapshot(repositoryId));
        return;
      }
      setPullReport(result.pulled ?? null);
      setSnapshot(await getPlanSnapshot(repositoryId));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to pull the plan snapshot');
    } finally {
      setSnapshotBusy(false);
      setQuestionsKey((k) => k + 1);
    }
  }

  const refresh = useCallback(async () => {
    // A plan chat rooted anywhere may patch anywhere, so a refresh reloads the
    // whole visible surface rather than just the node that was edited.
    const root = await loadRoot();
    const target = focus?.node.id ?? root;
    if (!target) {
      setFocus(null);
      setSelectedId(null);
      return;
    }
    try {
      setFocus(await getPlanNode(repositoryId, target));
    } catch {
      // The focused node was deleted (its own delete, or an ancestor's). Fall
      // back to the root rather than render a node that no longer exists.
      setFocus(root ? await getPlanNode(repositoryId, root) : null);
      setSelectedId(null);
    }
  }, [loadRoot, focus, repositoryId]);

  useEffect(() => {
    let cancelled = false;
    initialNodeRef.current = new URLSearchParams(window.location.search).get('node');
    void loadRoot()
      .then(async (root) => {
        if (cancelled) return;
        // A node named in the URL wins over the root. A stale one — deleted, or
        // belonging to a plan that has since been rebuilt — falls back to the
        // root rather than leaving the page empty on a bad link.
        const wanted = initialNodeRef.current;
        if (wanted) {
          try {
            setFocus(await getPlanNode(repositoryId, wanted));
            if (!cancelled) setSelectedId(wanted);
            return;
          } catch {
            initialNodeRef.current = null;
          }
        }
        // The root is focused immediately rather than treated as a special
        // "no focus" state. Without it the root is the one node that can never
        // be selected, so its own description, status and chat are unreachable.
        if (root && !cancelled) setFocus(await getPlanNode(repositoryId, root));
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : 'Failed to load'))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [loadRoot, repositoryId]);

  // Only asked once the repo is known to have no plan — the answer changes
  // nothing while a plan exists.
  useEffect(() => {
    if (nodeCount !== 0) return;
    let cancelled = false;
    void getRepoOnboardingStatus(repositoryId)
      .then((s) => !cancelled && setOnboarded(s.onboarded))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [nodeCount, repositoryId]);

  const descend = useCallback(
    async (nodeId: string) => {
      setError(null);
      // The picked set is what is on screen right now. Descending replaces the
      // grid, so keeping ticks for cards nobody can see any more would build a
      // task out of nodes the user has lost track of — the same lifecycle the
      // search filter already has.
      setPicked(new Set());
      try {
        setFocus(await getPlanNode(repositoryId, nodeId));
        // Every way of moving to a node — a tree row, a breadcrumb, an impact
        // hop, a card's Open — leaves the panel open on the node moved to. One
        // rule: the panel describes wherever you just went.
        setSelectedId(nodeId);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to open node');
      }
    },
    [repositoryId],
  );

  async function runSearch() {
    const q = query.trim();
    if (q.length < 2) {
      setMatches(null);
      return;
    }
    try {
      setMatches((await searchPlan(repositoryId, q)).matches);
      setReadyFilter(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Search failed');
    }
  }

  /** Show the whole ready set as a filter, using the machinery a search already
   *  uses. The search box is cleared with it: leaving a query behind while the
   *  grid lists something else makes the box a lie about what is on screen. */
  async function showReadySet(): Promise<void> {
    setError(null);
    try {
      const res = await getPlanReady(repositoryId);
      setQuery('');
      setMatches(res.matches);
      setReadyTotal(res.total);
      setReadyFilter(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the ready set');
    }
  }

  async function addNode(parentId: string | null) {
    const title = newTitle.trim();
    if (!title) return;
    setBusy(true);
    setError(null);
    try {
      await createPlanNode(repositoryId, { parentId, title });
      setNewTitle('');
      setAddingChild(false);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to add');
    } finally {
      setBusy(false);
    }
  }

  selectedIdRef.current = selectedId;
  pickedRef.current = picked;
  describeHintRef.current = describeHint;

  // Mirror the selection into the URL. replaceState, not a push: browsing the
  // plan is not a history trail, and a push per click would make Back mean
  // "undo one selection" instead of "leave the plan".
  useEffect(() => {
    if (loading) return;
    const url = new URL(window.location.href);
    if (selectedId) url.searchParams.set('node', selectedId);
    else url.searchParams.delete('node');
    if (url.href !== window.location.href) window.history.replaceState(null, '', url);
  }, [selectedId, loading]);

  // The tree filters on match IDS, not the match payloads — the tree rows
  // already carry their own titles, and only visibility is in question.
  const matchIds = useMemo(() => (matches ? new Set(matches.map((m) => m.id)) : null), [matches]);

  if (loading) return <p className="p-6 text-sm text-neutral-500">Loading plan…</p>;

  const currentParentId = focus?.node.id ?? rootId;
  const cards = matches ?? focus?.children ?? [];
  const crumbs = focus?.ancestry ?? [];
  const defectCount = (defects?.cycles.length ?? 0) + (defects?.ancestorDeps.length ?? 0);

  // What the Order button says. The count is GROUPS of siblings, not nodes: that is
  // what one agent is asked about and what the per-pass budget counts, so it is the
  // number that predicts how many more passes are needed. The node figure rides the
  // tooltip because "how much of my plan is unordered" is the other, equally fair,
  // reading of the same question.
  const orderingRemaining = ordering?.groupsRemaining ?? 0;
  const orderingTooWide = ordering?.groupsTooWide ?? 0;
  const orderingTitle = ordering?.activeTaskId
    ? orderingBlockerMessage(ordering.activeTask)
    : (orderingRemaining === 0
        ? 'Order every group of sibling nodes so the plan can be followed by number.'
        : `${orderingRemaining} group(s) of sibling nodes still need a reader to decide their order (${ordering?.nodesRemaining ?? 0} nodes). ` +
          (ordering && ordering.passesRemaining > 1
            ? `One pass covers ${ordering.perPass}; ${ordering.passesRemaining} more passes to finish.`
            : 'One more pass covers them all.')) +
      (orderingTooWide > 0
        ? ` ${orderingTooWide} group(s) are too large for one agent to order and keep their stored order until each is split into smaller groups.`
        : '');

  // What the Start button says. The pick is the lowest-numbered node that is
  // startable RIGHT NOW — its own prerequisites met, no container above it still
  // waiting, and no task already open on it. The count beside it is the width of
  // that frontier, which is the whole reason the dependency edges exist and is
  // invisible anywhere else in this UI.
  const nextNode = nextUp?.node ?? null;
  const nextIsHumanDecision = nextNode?.kind === 'decision' && nextNode.taskable === false;
  const readyCount = nextUp?.readyCount ?? 0;
  // The build-order number rides the LABEL, not the segment beside it: that
  // segment counts how many nodes are startable, which reads as a number in the
  // plan and was taken for one (23 startable, while the node it starts is #1).
  const nextLabel = !nextNode
    ? 'Nothing to start'
    : `${
        nextNode.kind === 'research'
          ? 'Research next'
          : nextNode.kind === 'external'
            ? 'Next is yours to clear'
            : nextIsHumanDecision
              ? 'Decide next'
              : 'Start next'
      } (${sequenceLabel(nextNode.sequence)})`;
  // `readyFilter` only describes something while a filter is actually showing:
  // the clear control and both descend paths null `matches` without touching the
  // flag, so the toggle reads the pair rather than the flag alone.
  const readyFilterActive = readyFilter && matches !== null;
  const nextTitle = nextNode
    ? `${sequenceLabel(nextNode.sequence)} ${nextNode.title}` +
      (nextNode.kind === 'research'
        ? ' — needs investigating first, so this starts an advisory run'
        : nextNode.kind === 'external'
          ? ' — a blocker outside the codebase; opens it, nothing to run'
          : nextIsHumanDecision
            ? ' — opens the decision; use Record decision to save your answer and status'
            : ' — opens the new-task form for this node')
    : // Three causes, one sentence: this button knows only that the ready set is
      // empty, and naming a cause it has not established would be a guess.
      'Nothing is startable: everything left is finished, already has a task open, or is ' +
      'waiting on work that is not done yet.';

  const { label: snapshotLabel, tone: snapshotTone } = snapshotStatus(snapshot);

  return (
    <div className="flex flex-col gap-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="flex flex-wrap items-center gap-2 text-lg font-semibold text-neutral-100">
            Plan
            {repoName && (
              <span className="text-neutral-500 [overflow-wrap:anywhere]"> — {repoName}</span>
            )}
            {/* An icon, not a red button: the weight of this belongs in the
                confirmation, not in a control someone brushes past. Hidden
                entirely when there is no plan — an affordance that deletes
                nothing is just a question mark. */}
            {nodeCount > 0 && (
              <button
                type="button"
                onClick={() => setDeleting(true)}
                title="Delete this plan"
                aria-label="Delete this plan"
                className="text-red-400 hover:text-red-300"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </h1>
          <p className="text-xs text-neutral-500">
            {nodeCount} node{nodeCount === 1 ? '' : 's'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {(nodeCount > 0 || snapshot?.lastError) && (
            <span
              title={
                snapshot?.lastError ??
                (snapshot?.snapshotState === 'missing'
                  ? 'The snapshot files are not in the checkout, and nothing rewrites them on its own. Save plan rewrites and commits them.'
                  : 'Repository-backed plan snapshot status')
              }
              className={`self-center text-xs ${SNAPSHOT_TONE_CLASS[snapshotTone]}`}
            >
              {snapshotLabel}
            </span>
          )}
          {nodeCount > 0 && (
            <>
              {/* First in the group and the only one left at the default
                  `primary` variant: every other control here passes
                  `variant="secondary"`, so this one stands out by construction
                  rather than by a colour chosen for it. */}
              <div className="inline-flex">
                <Button
                  size="sm"
                  className={readyCount > 0 ? 'rounded-r-none' : undefined}
                  disabled={!nextNode || startingNext}
                  title={nextTitle}
                  onClick={() => {
                    if (!nextNode) return;
                    // Human choices and external work open the panel so the
                    // person can record the outcome and settle the node.
                    if (nextNode.kind === 'external' || nextIsHumanDecision) {
                      setPanelTab('details');
                      void descend(nextNode.id);
                      return;
                    }
                    if (nextNode.kind === 'research') {
                      void (async () => {
                        setError(null);
                        setStartingNext(true);
                        try {
                          const { taskId } = await startPlanAdvisory(repositoryId, nextNode.id, {});
                          rememberTaskOrigin(
                            `/tasks/${taskId}`,
                            planOrigin(repositoryId, nextNode.id),
                          );
                          router.push(`/tasks/${taskId}`);
                        } catch (e) {
                          setError(
                            e instanceof Error ? e.message : 'Could not start the advisory run',
                          );
                          setStartingNext(false);
                        }
                      })();
                      return;
                    }
                    // The same chain the panel's "Create a task from this" uses,
                    // so the form carries the CLI, QA level and limits a
                    // one-click spawn would have picked silently.
                    rememberTaskOrigin('/tasks/new', planOrigin(repositoryId, nextNode.id));
                    router.push(
                      `/tasks/new?repositoryId=${repositoryId}&planNodeId=${nextNode.id}` +
                        `&title=${encodeURIComponent(nextNode.title)}`,
                    );
                  }}
                >
                  <Play className="mr-1 h-3.5 w-3.5" />
                  {startingNext ? 'Starting…' : nextLabel}
                </Button>
                {/* A joined segment rather than a chip inside the button: the
                    count is a second action (show me all of them), and a button
                    inside a button is not a thing. Hidden at zero, like the
                    ordering badge — but there is nothing to show at zero either,
                    so this one disappears with its own action. */}
                {readyCount > 0 && (
                  <Button
                    size="sm"
                    aria-pressed={readyFilterActive}
                    className={`rounded-l-none border-l border-indigo-300/40 px-2 font-mono tabular-nums${
                      readyFilterActive ? ' bg-indigo-700 hover:bg-indigo-600' : ''
                    }`}
                    title={
                      readyFilterActive
                        ? 'Showing only what can be started — click to list the whole plan again'
                        : `Show all ${readyCount} node${readyCount === 1 ? '' : 's'} that can be started now`
                    }
                    onClick={() => {
                      // A toggle, because the only way back was the Clear control
                      // beside the search box, which is not where this filter was
                      // turned on — so the way out read as "reload the page".
                      if (readyFilterActive) {
                        setMatches(null);
                        setReadyFilter(false);
                        return;
                      }
                      void showReadySet();
                    }}
                  >
                    {readyCount}
                  </Button>
                )}
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={sequencing !== 'idle' || ordering?.activeTaskId != null}
                onClick={() => {
                  void (async () => {
                    setError(null);
                    setSequencing('starting');
                    try {
                      const { taskId } = await startPlanSequence(repositoryId);
                      setSequencing('navigating');
                      rememberTaskOrigin(`/tasks/${taskId}`, planOrigin(repositoryId, selectedId));
                      router.push(`/tasks/${taskId}`);
                    } catch (e) {
                      setError(e instanceof Error ? e.message : 'Could not start the ordering run');
                      setSequencing('idle');
                    }
                  })();
                }}
                title={orderingTitle}
              >
                <ListOrdered className="mr-1 h-3.5 w-3.5" />
                {sequencing === 'starting' ? 'Starting…' : 'Order the plan'}
                {/* Hidden at zero: a badge reading 0 is noise, and the button is
                    still worth offering because a plan can be re-ordered after
                    edits even when nothing is outstanding. */}
                {orderingRemaining > 0 && (
                  <span className="ml-1.5 rounded-full bg-amber-900/60 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                    {orderingRemaining}
                  </span>
                )}
              </Button>
              {ordering?.activeTaskId && (
                <Link
                  href={`/tasks/${ordering.activeTaskId}`}
                  onClick={() =>
                    rememberTaskOrigin(
                      `/tasks/${ordering.activeTaskId}`,
                      planOrigin(repositoryId, selectedId),
                    )
                  }
                  className="text-xs text-indigo-300 hover:underline"
                >
                  <InlineMarkdown body={orderingTitle} />
                </Link>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled={snapshotBusy}
                onClick={() => void saveSnapshot(false)}
                title="Refresh and commit plan.json plus the full plan.md"
              >
                <Save className="mr-1 h-3.5 w-3.5" />
                Save plan
              </Button>
              {/* Both of these need somewhere to talk to. Offered without an
                  origin they are buttons whose only outcome is an error, so the
                  one affordance that fixes that takes their place instead. */}
              {showsPushAndPull(snapshot) ? (
                <>
                  {/* Both are gated on an open merge conversation: it owns the
                      scratch worktree and is the thing that will land the remote,
                      so either one underneath it would race the checkout it is
                      about to fast-forward. */}
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={snapshotBusy || merge !== null}
                    onClick={() => void saveSnapshot(true)}
                    title={
                      merge
                        ? 'Finish or discard the open merge conversation first'
                        : `Refresh, commit and push the portable plan snapshot to ${isWithheldGitUrl(snapshot?.originUrl) ? 'origin (address withheld)' : (snapshot?.originUrl ?? 'origin')}`
                    }
                  >
                    <CloudUpload className="mr-1 h-3.5 w-3.5" />
                    Save &amp; push
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={snapshotBusy || merge !== null}
                    onClick={() => void pullSnapshot()}
                    title={
                      merge
                        ? 'Finish or discard the open merge conversation first'
                        : 'Bring the latest commits in from origin and merge the committed plan into this one'
                    }
                  >
                    <CloudDownload className="mr-1 h-3.5 w-3.5" />
                    Pull
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={snapshotBusy || !snapshot}
                  onClick={() => setLinkingOrigin(true)}
                  title="This repository has no origin remote, so the plan cannot be pushed or pulled"
                >
                  <Link2 className="mr-1 h-3.5 w-3.5" />
                  Link to origin
                </Button>
              )}
            </>
          )}
          <LinkButton href={`/repos`} size="sm" variant="ghost">
            Back to repositories
          </LinkButton>
        </div>
      </div>

      <FormError message={typeof error === 'string' ? error : (error?.message ?? null)} />
      {error && typeof error !== 'string' && error.taskId && !scratch && (
        <Link
          className="text-sm text-indigo-300 hover:underline"
          href={`/tasks/${encodeURIComponent(error.taskId)}`}
        >
          Open task {error.taskId}
        </Link>
      )}
      <FormError message={snapshot?.lastError ? `Plan snapshot: ${snapshot.lastError}` : null} />

      <PlanMergePanel
        reportActivity={activity.report}
        repositoryId={repositoryId}
        merge={merge}
        failedMerge={error && typeof error !== 'string' ? null : failedMerge}
        onDiscard={() => setError((current) => (typeof current === 'string' ? current : null))}
        scratch={scratch}
        onChanged={() => void refreshMerge()}
        onSettled={() => {
          setConflict(null);
          setQuestionsKey((k) => k + 1);
          void refreshMerge();
          void refresh();
          void getPlanSnapshot(repositoryId)
            .then(setSnapshot)
            .catch(() => {});
        }}
      />

      {conflict && !merge && (
        <div className="flex flex-col gap-2 rounded border border-amber-900 bg-amber-950/20 px-3 py-2 text-xs text-amber-200">
          <p>
            The remote has work this checkout does not, and{' '}
            {conflict.paths.length === 1 ? 'one file' : `${conflict.paths.length} files`} could not
            be merged automatically. Nothing was pushed and your checkout has not moved.
          </p>
          {conflict.unrelated && (
            <p className="text-amber-300/80">
              These two histories share no commit — the repository was created here and the remote
              was created separately — so every file present on both sides collides, even ones
              nobody edited.
            </p>
          )}
          <ul className="ml-4 list-disc font-mono text-[11px]">
            {conflict.paths.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          {conflict.autoResolved.length > 0 && (
            <p className="text-neutral-400">
              The plan snapshot itself ({conflict.autoResolved.join(', ')}) was merged automatically
              — the plan is reconciled in the database, so those files are rewritten from it either
              way.
            </p>
          )}
          <div className="flex items-center gap-2">
            {mergeProviders.length > 0 && (
              <select
                aria-label="CLI that resolves this merge"
                title="CLI that resolves this merge"
                value={mergeProviderId}
                disabled={startingMerge}
                onChange={(e) => setMergeProviderId(e.target.value)}
                className="h-8 rounded-md border border-neutral-800 bg-neutral-950 px-2 text-xs text-neutral-100 disabled:opacity-50"
              >
                {mergeProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            )}
            <Button
              size="sm"
              disabled={startingMerge}
              onClick={() => {
                setStartingMerge(true);
                setError(null);
                void startPlanMerge(
                  repositoryId,
                  mergeProviderId ? { cliProviderId: mergeProviderId } : {},
                )
                  .catch((e) => {
                    const message = e instanceof Error ? e.message : 'Could not start';
                    // Keep the recovery advice even when the panel also names the holder.
                    const refusal = e as ApiError | null;
                    const taskId =
                      typeof refusal?.code === 'string' && refusal.code.startsWith('plan_merge_')
                        ? (refusal.body as { taskId?: unknown } | undefined)?.taskId
                        : null;
                    if (typeof taskId === 'string') setError({ message, taskId });
                    else if (refusal?.code === 'plan_merge_unowned') setError({ message });
                    else setError(message);
                  })
                  // A merge may have failed since the last poll. Show its task with the refusal.
                  .finally(() => refreshMerge().finally(() => setStartingMerge(false)));
              }}
            >
              {startingMerge ? 'Starting…' : 'Resolve with an agent'}
            </Button>
          </div>
        </div>
      )}

      {saveReport && (
        <p className="rounded border border-neutral-800 bg-neutral-900/60 px-3 py-2 text-xs text-neutral-300">
          {saveReport}
        </p>
      )}

      <ProjectStateConflictsBanner
        key={questionsKey}
        repositoryId={repositoryId}
        scope="plan"
        pollMs={SNAPSHOT_POLL_MS}
        onAnswered={() => void refresh()}
      />

      {pullReport && (
        <div className="flex flex-col gap-1 rounded border border-neutral-800 bg-neutral-900/60 px-3 py-2 text-xs text-neutral-300">
          {pullReport.skipped ? (
            <p>Nothing to merge: {pullReport.skipped}.</p>
          ) : (
            <>
              <p>
                Pulled{pullReport.fastForwarded ? ' new commits' : ' (already up to date)'}:{' '}
                {pullReport.nodesCreated} node(s) added, {pullReport.nodesUpdated} updated,{' '}
                {pullReport.edgesAdded} link(s) added.
              </p>
              {pullReport.keptLocal.length > 0 && (
                // Named rather than merely counted: these are the nodes the merge
                // could not decide about, and the user is the one who can.
                <p>
                  {pullReport.keptLocal.length} node(s) exist only here and were KEPT. They are
                  either yours and unpushed, or removed on the other side — delete them by hand if
                  the removal was intended.
                </p>
              )}
              {pullReportLines(
                pullReport,
                (id) => tree.find((node) => node.id === id)?.title ?? null,
              ).map((line) => (
                <InlineMarkdown key={line} body={line} />
              ))}
              {pullReport.previousCommit && (
                <p className="text-neutral-500">
                  Checkout was at {pullReport.previousCommit.slice(0, 12)} before this.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {defects && defectCount > 0 && (
        // Red, unlike the "waiting on" notices: these dependencies can NEVER be
        // satisfied, so the nodes on them are not waiting for anything — they
        // are stuck until a person deletes an edge. Reporting them as ordinary
        // blocking would hide that difference behind identical wording.
        //
        // Collapsed by default and it stays a summary until asked: MEASURED on
        // this install, one plan carries 16, which unrolled is a wall of text
        // above the tree the page is actually for.
        <div className="flex flex-col gap-1 rounded border border-red-900 bg-red-950/30 px-3 py-2 text-xs text-red-200">
          <button
            type="button"
            onClick={() => setDefectsOpen((v) => !v)}
            className="text-left font-medium"
          >
            {defectsOpen ? '▾' : '▸'} This plan has {defectCount}{' '}
            {defectCount === 1 ? 'dependency' : 'dependencies'} that can never be satisfied. Every
            node on one stays blocked until an edge is removed.
          </button>
          {defectsOpen && (
            <>
              {defects.cycles.map((loop, i) => (
                <div
                  key={loop.map((h) => h.from.nodeId).join('-')}
                  className="flex flex-col gap-0.5"
                >
                  <p>Loop {i + 1} — remove any ONE of these to break it:</p>
                  {loop.map((hop) => (
                    <p key={`${hop.from.nodeId}-${hop.to.nodeId}`} className="pl-3">
                      #{hop.from.sequence} {hop.from.title} → #{hop.to.sequence} {hop.to.title}
                      <DefectEdgeRemove
                        edgeId={hop.edgeId}
                        busy={removingEdge}
                        onRemove={removeDefectEdge}
                      />
                    </p>
                  ))}
                </div>
              ))}
              {defects.ancestorDeps.map((hop) => (
                <p key={`${hop.from.nodeId}-${hop.to.nodeId}`}>
                  #{hop.from.sequence} {hop.from.title} depends on its own parent #{hop.to.sequence}{' '}
                  {hop.to.title}, which cannot finish first.
                  <DefectEdgeRemove
                    edgeId={hop.edgeId}
                    busy={removingEdge}
                    onRemove={removeDefectEdge}
                  />
                </p>
              ))}
            </>
          )}
        </div>
      )}

      {nodeCount === 0 ? (
        <PlanStarter
          reportActivity={activity.report}
          repositoryId={repositoryId}
          onboarded={onboarded}
          onNavigate={(href) => {
            rememberTaskOrigin(href, planOrigin(repositoryId, selectedId));
            router.push(href);
          }}
          onCreateRoot={async (title) => {
            setError(null);
            try {
              await createPlanNode(repositoryId, { parentId: null, title });
              await refresh();
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Failed to add');
            }
          }}
        />
      ) : (
        <div ref={splitHostRef} className="flex flex-col gap-4 lg:flex-row lg:gap-0">
          {/* Left pane: the ACTIVE view — tree or tiles, never both. The two
              read the plan differently (outline vs drill-down), so they are
              alternate views of the same left column, not two side-by-side
              surfaces. */}
          <section
            className={`flex min-w-0 flex-col gap-3 ${selectedId ? 'lg:shrink-0' : 'flex-1'}`}
            style={isWide && selectedId ? { width: `${splitPct}%` } : undefined}
          >
            {/* View switcher. `title` carries the tooltip; aria-pressed says
                which is active to something reading the page. */}
            <div className="flex items-center justify-between gap-2">
              <div
                role="group"
                aria-label="Plan view"
                className="flex overflow-hidden rounded-md border border-neutral-800"
              >
                <button
                  type="button"
                  title="Tree view — the whole hierarchy as an outline"
                  aria-pressed={view === 'tree'}
                  onClick={() => switchView('tree')}
                  className={`flex h-8 w-9 items-center justify-center ${
                    view === 'tree'
                      ? 'bg-indigo-500/20 text-indigo-200'
                      : 'text-neutral-500 hover:text-neutral-200'
                  }`}
                >
                  <ListTree className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  title="Tiles view — drill down one level at a time"
                  aria-pressed={view === 'tiles'}
                  onClick={() => switchView('tiles')}
                  className={`flex h-8 w-9 items-center justify-center border-l border-neutral-800 ${
                    view === 'tiles'
                      ? 'bg-indigo-500/20 text-indigo-200'
                      : 'text-neutral-500 hover:text-neutral-200'
                  }`}
                >
                  <LayoutGrid className="h-4 w-4" />
                </button>
              </div>
              <div className="flex gap-1">
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void runSearch()}
                  placeholder="Search the plan"
                  className="h-8 w-48 text-xs"
                />
                {matches && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setMatches(null);
                      setQuery('');
                    }}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </div>

            {matches && (
              <p className="text-xs text-neutral-500">
                {readyFilter ? (
                  <>
                    {/* Says what the list IS, not how many rows it has: a
                        clamped list that only counted itself would read as the
                        whole ready set. */}
                    {matches.length === readyTotal
                      ? `${readyTotal} node${readyTotal === 1 ? '' : 's'} ready to start, in build order`
                      : `${readyTotal} nodes ready to start — showing the first ${matches.length}, in build order`}
                  </>
                ) : (
                  <>
                    {matches.length} match{matches.length === 1 ? '' : 'es'} anywhere in the plan
                  </>
                )}
              </p>
            )}

            {view === 'tree' ? (
              <div className="max-h-[calc(100vh-12rem)] overflow-y-auto rounded-md border border-neutral-800 bg-neutral-950 py-2">
                <PlanTree
                  nodes={tree}
                  selectedId={selectedId}
                  matchIds={matchIds}
                  unread={unread}
                  onSelect={(id) => {
                    // Clicking the ALREADY-selected row closes the panel — same
                    // contract as clicking a selected tile. Otherwise the click
                    // both selects (right panel follows) and focuses (children
                    // load, so a later switch to tiles is where you left off).
                    if (id === selectedId) {
                      setSelectedId(null);
                      return;
                    }
                    setSelectedId(id);
                    void descend(id);
                  }}
                />
              </div>
            ) : (
              <>
                <nav className="flex flex-wrap items-center gap-1 text-xs text-neutral-400">
                  {crumbs.map((crumb, i) => (
                    <span key={crumb.id} className="flex items-center gap-1">
                      {i > 0 && <span className="text-neutral-700">/</span>}
                      <button
                        type="button"
                        onClick={() => {
                          setMatches(null);
                          void descend(crumb.id);
                        }}
                        className={
                          i === crumbs.length - 1 ? 'text-neutral-100' : 'hover:text-neutral-100'
                        }
                      >
                        {crumb.title}
                      </button>
                    </span>
                  ))}
                  {/* Adds a child of the node the breadcrumb ENDS on — the one
                      whose children the grid is showing. Hidden while a search
                      filters the grid, since the crumb is then not what is
                      listed below it. */}
                  {!matches && currentParentId && (
                    <button
                      type="button"
                      title="Add a new child"
                      aria-label="Add a new child"
                      onClick={() => {
                        setNewTitle('');
                        setAddingChild((v) => !v);
                      }}
                      className="ml-2.5 inline-flex shrink-0 items-center justify-center rounded-full bg-emerald-400 p-0.5 text-neutral-950 hover:bg-emerald-300"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {/* The other way to add: describe the work and let the agent
                      decide where it goes. Beside the + rather than inside the
                      adder, because it answers the question the + assumes you
                      have already answered — WHERE this belongs. Always the
                      root: a task spanning the project is the root's to own,
                      and the agent is handed the whole plan either way. */}
                  {!matches && rootId && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(rootId);
                        setPanelTab('chat');
                        setDescribeHint(true);
                      }}
                      className="ml-2 shrink-0 text-[11px] text-indigo-300 underline hover:text-indigo-200"
                    >
                      Add via task description
                    </button>
                  )}
                </nav>

                {describeHint && (
                  // Neutral, NOT amber: amber means blocked / stale /
                  // needs-a-person everywhere else in this UI, and this is an
                  // instruction. Dismissible, and it dismisses itself once the
                  // conversation it explains has started.
                  <div className="flex items-start gap-2 rounded border border-neutral-800 bg-neutral-900/60 px-3 py-2 text-[11px] text-neutral-300">
                    <p className="flex-1">
                      Describe the work in the Chat tab on the right — what it should do, not where
                      it goes. The agent reads the whole plan, adds the nodes where they belong, and
                      records what has to be built before what. If it spans several nodes it will
                      offer to run them as one task.
                    </p>
                    <button
                      type="button"
                      onClick={() => setDescribeHint(false)}
                      className="shrink-0 text-neutral-500 hover:text-neutral-300"
                      aria-label="Dismiss"
                    >
                      ✕
                    </button>
                  </div>
                )}

                {addingChild && !matches && (
                  <div className="flex gap-2">
                    <Input
                      autoFocus
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && newTitle.trim()) void addNode(currentParentId);
                        // Escape closes the adder. The page-level ESC handler
                        // ignores INPUT targets, so the panel stays open.
                        if (e.key === 'Escape') {
                          setNewTitle('');
                          setAddingChild(false);
                        }
                      }}
                      placeholder="Name the new child"
                      className="h-8 flex-1 text-xs"
                    />
                    <Button
                      size="sm"
                      disabled={busy || !newTitle.trim()}
                      onClick={() => void addNode(currentParentId)}
                    >
                      OK
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setNewTitle('');
                        setAddingChild(false);
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                )}

                {picked.size > 0 && (
                  <div className="flex flex-wrap items-center gap-3 rounded border border-indigo-900 bg-indigo-950/30 px-3 py-2 text-xs text-indigo-200">
                    <span className="flex-1">
                      {picked.size} node{picked.size === 1 ? '' : 's'} picked for one task.
                      {picked.size > 1 && ' They are recorded as affected; none is marked done.'}
                    </span>
                    <LinkButton
                      href={`/tasks/new?${new URLSearchParams({
                        repositoryId,
                        planNodeIds: [...picked].join(','),
                        planNodeRole: picked.size === 1 ? 'implements' : 'touched',
                      }).toString()}`}
                      onClick={() => rememberTaskOrigin('/tasks/new', planOrigin(repositoryId))}
                      size="sm"
                    >
                      Start one task for these
                    </LinkButton>
                    <button
                      type="button"
                      onClick={() => setPicked(new Set())}
                      className="text-indigo-300 underline hover:text-indigo-200"
                    >
                      Clear
                    </button>
                  </div>
                )}

                <PlanCardGrid
                  nodes={cards}
                  selectedId={selectedId}
                  unread={unread}
                  picked={picked}
                  onPick={(n, next) =>
                    setPicked((prev) => {
                      const copy = new Set(prev);
                      if (next) copy.add(n.id);
                      else copy.delete(n.id);
                      return copy;
                    })
                  }
                  onSelect={(n) => setSelectedId((prev) => (prev === n.id ? null : n.id))}
                  onDescend={(n) => {
                    // Descending replaces the card list with one node's
                    // children, so an active filter must not survive it.
                    setMatches(null);
                    void descend(n.id);
                  }}
                  emptyMessage={
                    matches
                      ? 'Nothing matched.'
                      : 'Nothing under this node yet — add a child with the + beside the breadcrumb, or ask a plan chat to break it down.'
                  }
                />
              </>
            )}
          </section>

          {/* Splitter — only while the detail panel is open; with no right pane
              it would dangle beside empty space. Wide screens only; stacked
              panes have nothing to resize. */}
          {selectedId && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize plan panes"
              onPointerDown={onSplitterDown}
              onPointerMove={onSplitterMove}
              onPointerUp={onSplitterUp}
              onPointerCancel={onSplitterCancel}
              className={cn(
                'hidden w-1.5 shrink-0 cursor-col-resize transition-colors lg:block',
                // Mutually exclusive branches: a ref cannot re-render, and a
                // second bg-* in one string is resolved by stylesheet order,
                // not by where it sits in the string.
                dragging ? 'bg-indigo-500/60' : 'bg-neutral-800 hover:bg-indigo-500/60',
              )}
            />
          )}

          {/* Right pane: the selected node's details — rendered only while a
              node is selected; closed, the view takes the full width and the
              splitter goes with it. */}
          {selectedId && (
            <section
              className="min-w-0 flex-1"
              style={
                isWide
                  ? ({ width: `${100 - splitPct}%`, flex: 'none' } as CSSProperties)
                  : undefined
              }
            >
              <PlanDetailPanel
                reportActivity={activity.report}
                onChatAnswer={activity.answered}
                repositoryId={repositoryId}
                nodeId={selectedId}
                chatDrafts={chatDrafts.current}
                tree={tree}
                unreadCount={unread[selectedId] ?? 0}
                onRead={() => {
                  // Clear this node's badge as soon as the panel says it was
                  // read, then re-read the map so the tree and tiles agree.
                  setUnread((prev) => {
                    if (!prev[selectedId]) return prev;
                    const next = { ...prev };
                    delete next[selectedId];
                    return next;
                  });
                  void getPlanUnread(repositoryId)
                    .then((u) => setUnread(u.counts))
                    .catch(() => {});
                }}
                tab={panelTab}
                onTabChange={(t) => {
                  setPanelTab(t);
                  persistPrefs({ planTab: t });
                }}
                onChanged={() => void refresh()}
                onNavigate={(id) => void descend(id)}
                onClose={() => setSelectedId(null)}
              />
            </section>
          )}
        </div>
      )}

      {linkingOrigin && (
        <LinkOriginDialog
          repositoryId={repositoryId}
          currentUrl={snapshot?.originUrl ?? null}
          onClose={() => setLinkingOrigin(false)}
          onLinked={() => {
            setSaveReport('Origin linked. Save & push is available now.');
            void getPlanSnapshot(repositoryId)
              .then(setSnapshot)
              .catch(() => undefined);
          }}
        />
      )}

      <PlanDeleteDialog
        open={deleting}
        onOpenChange={setDeleting}
        repositoryId={repositoryId}
        repoName={repoName}
        nodeCount={nodeCount}
        onDeleted={() => {
          // Clear the selection before refreshing: the panel is showing a node
          // that no longer exists, and reloading it would 404 before the grid
          // ever got the chance to redraw as empty.
          setSelectedId(null);
          void refresh();
        }}
      />
    </div>
  );
}

/** The "remove this dependency" affordance on a defect line.
 *
 *  Its own component only because it appears once per hop of every loop and once
 *  per ancestor dependency, and repeating the confirm text at each site is how
 *  two of them come to say different things.
 *
 *  Confirmed, and never automatic: the plan is asserting that two things depend
 *  on each other, and only a person knows which of the two claims is the wrong
 *  one. Removing the edge the code happened to walk first would be a guess
 *  written into the plan. */
function DefectEdgeRemove({
  edgeId,
  busy,
  onRemove,
}: {
  edgeId: string | null;
  busy: boolean;
  onRemove: (edgeId: string) => Promise<void>;
}) {
  // A hop whose edge vanished between the read and the render is stale, not
  // broken — offering a button that deletes nothing would be worse than none.
  if (!edgeId) return null;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        if (!window.confirm('Remove this dependency? The nodes stay; only the link goes.')) return;
        void onRemove(edgeId);
      }}
      className="ml-2 underline disabled:opacity-50"
    >
      remove
    </button>
  );
}
