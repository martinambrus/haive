import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PlanPage from '../../app/(app)/repos/[id]/plan/page';
import {
  buttons,
  createRenderer,
  findAll,
  fire,
  isDisabled,
  textOf,
} from '../../../test/render-tree';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../../test/render-tree')).reactHooks,
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'repo-1' }),
  useRouter: () => ({ push: net.push }),
}));
vi.mock('next/link', async () => {
  const { createElement } = await import('react');
  return {
    default: ({ href, children }: { href: string; children?: unknown }) =>
      createElement('a', { href }, children as never),
  };
});
vi.mock('lucide-react', () => ({
  CloudDownload: () => null,
  CloudUpload: () => null,
  LayoutGrid: () => null,
  ListOrdered: () => null,
  Link2: () => null,
  ListTree: () => null,
  Play: () => null,
  Plus: () => null,
  Save: () => null,
  Trash2: () => null,
}));
vi.mock('@/components/markdown/markdown-view', () => ({
  MarkdownView: ({ body }: { body: string }) => <span>{body}</span>,
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('@/components/markdown/inline-markdown', () => ({
  InlineMarkdown: ({ body }: { body: string }) => <span data-markdown>{body}</span>,
}));
vi.mock('./plan-card-grid', () => ({ PlanCardGrid: () => null }));
vi.mock('./plan-detail-panel', () => ({
  PlanDetailPanel: (props: unknown) => {
    net.detail(props);
    return null;
  },
}));
vi.mock('./plan-tree', () => ({ PlanTree: () => null }));
vi.mock('./plan-delete-dialog', () => ({ PlanDeleteDialog: () => null }));
vi.mock('./plan-starter', () => ({
  PlanStarter: (props: unknown) => {
    net.starter(props);
    return null;
  },
}));
vi.mock('@/components/repos/link-origin-dialog', () => ({ LinkOriginDialog: () => null }));
vi.mock('@/components/project-state-conflicts-banner', () => ({
  ProjectStateConflictsBanner: () => null,
}));

const net = vi.hoisted(() => ({
  snapshotAction: vi.fn(),
  lastError: null as string | null,
  sequence: vi.fn(),
  push: vi.fn(),
  merge: vi.fn(),
  steps: [] as unknown[],
  startMerge: vi.fn(),
  discardScratch: vi.fn(),
  nodeCount: 1,
  hasOrigin: true as boolean | null,
  originUrl: 'https://example.com/repo.git',
  preview: undefined as import('@haive/shared/git-origin').PushPreview | undefined,
  ordering: null as { activeTaskId: string } | null,
  active: vi.fn(),
  overview: vi.fn(),
  postPlan: vi.fn(),
  starter: vi.fn(),
  detail: vi.fn(),
}));
vi.mock('@/lib/active-time/use-active-time', () => ({ useActiveTime: net.active }));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<typeof import('@/lib/api-client')>()),
  api: {
    get: async (path: string) =>
      path === '/repositories/repo-1/plan'
        ? { ordering: net.ordering }
        : { task: { id: 'live', status: 'running' }, steps: net.steps, providers: [] },
  },
  postPlanUserActive: net.postPlan,
  startPlanSequence: net.sequence,
  getUiPrefs: async () => ({}),
  getPlanOverview: async () => {
    net.overview();
    return {
      repositoryName: 'Fixture',
      nodeCount: net.nodeCount,
      ordering: net.ordering,
      root: null,
    };
  },
  getPlanTree: async () => ({ nodes: [] }),
  getPlanNode: async () => ({ node: { id: 'node-1' }, children: [], ancestry: [] }),
  getPlanUnread: async () => ({ counts: {} }),
  getPlanMerge: net.merge,
  startPlanMerge: net.startMerge,
  discardUnownedPlanMerge: net.discardScratch,
  getRepoOnboardingStatus: async () => ({ onboarded: true }),
  savePlanSnapshot: net.snapshotAction,
  pullPlanSnapshot: net.snapshotAction,
  getPlanSnapshot: async () => ({
    revision: 1,
    writtenRevision: 1,
    snapshotState: 'written',
    snapshotWritten: true,
    lastError: net.lastError,
    filesExist: true,
    gitAvailable: true,
    tracked: true,
    uncommitted: false,
    committed: true,
    pushed: true,
    branch: 'main',
    hasOrigin: net.hasOrigin,
    originUrl: net.originUrl,
    pushPreview: net.preview,
  }),
}));

const flush = async (view: ReturnType<typeof createRenderer>) => {
  const pending = view.flush();
  await vi.advanceTimersByTimeAsync(0);
  return pending;
};

const failure = {
  taskId: 'failed-merge',
  status: 'failed',
  createdAt: '2026-10-01T00:00:00.000Z',
  completedAt: '2026-10-02T00:00:00.000Z',
};
beforeEach(() => {
  vi.useFakeTimers();
  net.lastError = null;
  net.nodeCount = 1;
  net.originUrl = 'https://example.com/repo.git';
  net.hasOrigin = true;
  net.preview = undefined;
  net.ordering = null;
  net.sequence.mockReset();
  net.push.mockReset();
  net.active.mockClear();
  net.overview.mockClear();
  net.postPlan.mockClear();
  net.starter.mockClear();
  net.steps = [];
  net.merge.mockReset().mockResolvedValue({ merge: null, failedMerge: failure });
  vi.stubGlobal('window', {
    confirm: () => true,
    location: { search: '', href: 'http://localhost/repos/repo-1/plan' },
    history: { replaceState: vi.fn() },
    matchMedia: () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('unexpected network call');
    }),
  );
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['pull', 'save & push'])(
  'renders %s and stored snapshot guidance as plain text alerts',
  async (action) => {
    net.lastError = 'History missing at "origin/__main__".';
    const message = 'Run "git fetch --unshallow".';
    net.snapshotAction.mockRejectedValue(new Error(message));
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    fire.click(buttons(view.tree(), action)[0]!);
    await flush(view);
    const alerts = findAll(view.tree(), (h) => h.props.role === 'alert');
    expect(alerts.map((alert) => textOf(alert))).toEqual([
      message,
      `Plan snapshot: ${net.lastError}`,
    ]);
    for (const alert of alerts) {
      expect(findAll(alert, (h) => h.props['data-markdown'] === true)).toHaveLength(0);
    }
  },
);

it('shows the upstream warning beside a successful plan push', async () => {
  const upstreamError = 'Git could not set the upstream.';
  net.snapshotAction.mockResolvedValue({ pushed: true, branch: 'main', upstreamError });
  const view = createRenderer(() => <PlanPage />);
  await flush(view);
  fire.click(buttons(view.tree(), /^save & push$/i)[0]!);
  await flush(view);
  expect(textOf(view.tree())).toContain('pushed to main');
  expect(textOf(view.tree())).toContain(upstreamError);
});

describe('plan page failed merge recovery', () => {
  it('keeps Resolve disabled until the started merge loads', async () => {
    net.merge.mockResolvedValue({ merge: null, failedMerge: null });
    net.snapshotAction.mockResolvedValue({
      conflict: { paths: ['a'], autoResolved: [], unrelated: false },
    });
    net.startMerge.mockResolvedValue({ taskId: 'started' });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    fire.click(buttons(view.tree(), /^pull$/i)[0]!);
    await flush(view);
    const pending = Promise.withResolvers<{ merge: null; failedMerge: null }>();
    net.merge.mockReturnValueOnce(pending.promise);
    fire.click(buttons(view.tree(), /resolve with an agent/i)[0]!);
    await flush(view);
    expect(isDisabled(buttons(view.tree(), /starting|resolve with an agent/i)[0]!)).toBe(true);
    pending.resolve({ merge: null, failedMerge: null });
    await flush(view);
    expect(isDisabled(buttons(view.tree(), /resolve with an agent/i)[0]!)).toBe(false);
  });

  it('shows a refused merge start with the newly failed task link', async () => {
    net.merge.mockResolvedValue({ merge: null, failedMerge: null });
    net.snapshotAction.mockResolvedValue({
      conflict: { paths: ['a'], autoResolved: [], unrelated: false },
    });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    fire.click(buttons(view.tree(), /^pull$/i)[0]!);
    await flush(view);
    net.merge.mockResolvedValue({ merge: null, failedMerge: failure });
    const message = 'Task failed-merge has a saved answer. Retry or Cancel it first.';
    net.startMerge.mockRejectedValue(
      Object.assign(new Error(message), { code: 'plan_merge_failed' }),
    );
    fire.click(buttons(view.tree(), /resolve with an agent/i)[0]!);
    await flush(view);
    expect(textOf(view.tree())).toContain(message);
    expect(findAll(view.tree(), (h) => h.props.href === '/tasks/failed-merge')).toHaveLength(1);
  });

  it.each([null, { reason: 'plan_merge_cancelled', taskId: 'holder', finished: false }])(
    'links the cancelled holder a refused merge start names with scratch %j',
    async (scratch) => {
      net.merge.mockResolvedValue({ merge: null, failedMerge: null });
      net.snapshotAction.mockResolvedValue({
        conflict: { paths: ['a'], autoResolved: [], unrelated: false },
      });
      const view = createRenderer(() => <PlanPage />);
      await flush(view);
      fire.click(buttons(view.tree(), /^pull$/i)[0]!);
      await flush(view);
      net.merge.mockResolvedValue({ merge: null, failedMerge: failure, scratch });
      const message =
        'Cancelled merge task holder has not finished discarding its answer. Check for index.lock.';
      net.startMerge.mockRejectedValue(
        Object.assign(new Error(message), {
          code: 'plan_merge_cancelled',
          body: { taskId: 'holder' },
        }),
      );
      fire.click(buttons(view.tree(), /resolve with an agent/i)[0]!);
      await flush(view);
      expect(textOf(view.tree())).toContain(message);
      expect(findAll(view.tree(), (h) => h.props.href === '/tasks/holder')).toHaveLength(1);
      expect(findAll(view.tree(), (h) => h.props.href === '/tasks/failed-merge')).toHaveLength(0);
    },
  );

  it('keeps an unowned refusal through refresh and clears it on Discard', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: failure,
      scratch: { reason: 'plan_merge_unowned', scratchId: 'shown' },
    });
    net.snapshotAction.mockResolvedValue({
      conflict: { paths: ['a'], autoResolved: [], unrelated: false },
    });
    const message = 'Review the saved answer before discarding.';
    net.startMerge.mockRejectedValue(
      Object.assign(new Error(message), { code: 'plan_merge_unowned' }),
    );
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    fire.click(buttons(view.tree(), /^pull$/i)[0]!);
    await flush(view);
    fire.click(buttons(view.tree(), /resolve with an agent/i)[0]!);
    await flush(view);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush(view);
    expect(textOf(view.tree())).toContain(message);
    net.merge.mockResolvedValue({ merge: null, failedMerge: null, scratch: null });
    fire.click(buttons(view.tree(), /^discard$/i)[0]!);
    await flush(view);
    expect(textOf(view.tree())).not.toContain(message);
  });

  it('explains a shared folder hold without linking another user’s task', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: failure,
      scratch: { reason: 'plan_merge_shared' },
    });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(textOf(view.tree())).toMatch(/another repository/i);
    expect(findAll(view.tree(), (h) => h.props.href === '/tasks/failed-merge')).toHaveLength(1);
    expect(textOf(view.tree())).toMatch(/cancel/i);
    expect(textOf(view.tree())).not.toContain('Open the task to retry');
    expect(buttons(view.tree(), /^discard$/i)).toHaveLength(0);
  });

  it('explains an unverifiable saved merge when no failed task can be linked', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: null,
      scratch: { reason: 'plan_merge_unverified' },
    });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(textOf(view.tree())).toMatch(/could not verify the saved merge/i);
    expect(textOf(view.tree())).toContain('.haive/worktrees/plan-merge');
    expect(buttons(view.tree(), /^discard$/i)).toHaveLength(0);
    expect(
      findAll(view.tree(), (h) => String(h.props.href ?? '').startsWith('/tasks/')),
    ).toHaveLength(0);
  });

  it('keeps Discard available after a transient worker refusal', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: null,
      scratch: { reason: 'plan_merge_unowned', scratchId: 'busy' },
    });
    net.discardScratch.mockRejectedValueOnce(
      Object.assign(new Error('Try again in a moment.'), { code: 'plan_merge_discard_failed' }),
    );
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    fire.click(buttons(view.tree(), /^discard$/i)[0]!);
    await flush(view);
    expect(textOf(view.tree())).toContain('Try again in a moment.');
    const retry = buttons(view.tree(), /^discard$/i);
    expect(retry).toHaveLength(1);
    fire.click(retry[0]!);
    await flush(view);
    expect(net.discardScratch).toHaveBeenCalledTimes(2);
    expect(textOf(view.tree())).not.toContain('Try again in a moment.');
  });

  it('shows a removal refusal without offering the same Discard again', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: null,
      scratch: { reason: 'plan_merge_unowned', scratchId: 'locked' },
    });
    net.discardScratch.mockRejectedValueOnce(
      Object.assign(new Error('Check the worktree lock.'), { code: 'plan_merge_discard_blocked' }),
    );
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    fire.click(buttons(view.tree(), /^discard$/i)[0]!);
    await flush(view);
    expect(textOf(view.tree())).toContain('Check the worktree lock.');
    expect(buttons(view.tree(), /^discard$/i)).toHaveLength(0);
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: null,
      scratch: { reason: 'plan_merge_unowned', scratchId: 'new' },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await flush(view);
    expect(buttons(view.tree(), /^discard$/i)).toHaveLength(1);
    expect(textOf(view.tree())).not.toContain('Check the worktree lock.');
  });

  it('offers a confirmed Discard for an unowned answer without a live task', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: failure,
      scratch: { reason: 'plan_merge_unowned', scratchId: 'shown' },
    });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(textOf(view.tree())).not.toContain('Open the task to retry');
    const discard = buttons(view.tree(), /^discard$/i)[0]!;
    expect(discard).toBeDefined();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    fire.click(discard);
    expect(net.discardScratch).not.toHaveBeenCalled();
    net.merge.mockResolvedValue({ merge: null, failedMerge: failure, scratch: null });
    fire.click(discard);
    await flush(view);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(net.discardScratch).toHaveBeenCalledExactlyOnceWith('repo-1', 'shown');
    expect(buttons(view.tree(), /^discard$/i)).toHaveLength(0);
    expect(textOf(view.tree())).toContain('Open the task to retry');
  });

  it('explains how to retry finished cleanup after a reload without a conflict', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: failure,
      scratch: { reason: 'plan_merge_cancelled', taskId: 'holder', finished: true },
    });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(buttons(view.tree(), /resolve with an agent/i)).toHaveLength(0);
    expect(textOf(view.tree())).toMatch(/pull first/i);
  });

  it('links the cancelled scratch holder instead of offering a blocked Retry on reload', async () => {
    net.merge.mockResolvedValue({
      merge: null,
      failedMerge: failure,
      scratch: { reason: 'plan_merge_cancelled', taskId: 'holder', finished: false },
    });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(findAll(view.tree(), (h) => h.props.href === '/tasks/holder')).toHaveLength(1);
    expect(findAll(view.tree(), (h) => h.props.href === '/tasks/failed-merge')).toHaveLength(0);
    expect(textOf(view.tree())).toMatch(/cleanup/i);
    net.merge.mockResolvedValue({ merge: null, failedMerge: failure, scratch: null });
    await vi.advanceTimersByTimeAsync(10_000);
    await flush(view);
    expect(textOf(view.tree())).toContain('Open the task to retry');
  });

  it('shows the unresolved failure and task Retry link on a fresh page load', async () => {
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(net.merge).toHaveBeenCalledWith('repo-1');
    expect(textOf(view.tree())).toContain('The merge failed.');
    const links = findAll(
      view.tree(),
      (h) => h.tag === 'a' && h.props.href === '/tasks/failed-merge',
    );
    expect(links).toHaveLength(1);
    expect(textOf(links[0]!)).toBe('Open the task to retry');
    expect(isDisabled(buttons(view.tree(), /^pull$/i)[0]!)).toBe(false);
    expect(isDisabled(buttons(view.tree(), /^save & push$/i)[0]!)).toBe(false);
  });

  it('clears the notice when a later poll reports the failure resolved', async () => {
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(textOf(view.tree())).toContain('The merge failed.');
    net.merge.mockResolvedValue({ merge: null, failedMerge: null });
    await vi.advanceTimersByTimeAsync(10_000);
    await flush(view);
    expect(textOf(view.tree())).not.toContain('The merge failed.');
  });

  it('shows the push destination alongside the parked merge confirmation', async () => {
    net.merge.mockResolvedValue({
      merge: { taskId: 'live', status: 'waiting_form', messages: [] },
    });
    const body = 'Push: `https://example.test/merge-target.git`';
    net.steps = [
      {
        stepId: '01-plan-merge',
        status: 'waiting_form',
        waitingStartedAt: '2026-10-01T00:00:00.000Z',
        formSchema: {
          fields: [
            { type: 'note', id: 'originAddresses', body },
            { type: 'select', id: 'decision', options: [{ value: 'confirm' }] },
          ],
        },
      },
    ];
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    await flush(view);
    expect(textOf(view.tree())).toContain('Confirm — merge in and push');
    expect(textOf(view.tree())).toContain(body);
  });

  it('leaves the live conversation in charge while another merge is open', async () => {
    net.merge.mockResolvedValue({
      merge: { taskId: 'live', status: 'running', messages: [] },
      failedMerge: failure,
    });
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(textOf(view.tree())).not.toContain('The merge failed.');
    expect(isDisabled(buttons(view.tree(), /^pull$/i)[0]!)).toBe(true);
  });

  it('also recovers the failed conversation when the repository has no plan', async () => {
    net.nodeCount = 0;
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(textOf(view.tree())).toContain('The merge failed.');
    expect(
      findAll(view.tree(), (h) => h.tag === 'a' && h.props.href === '/tasks/failed-merge'),
    ).toHaveLength(1);
  });
});

describe('plan page attention wiring', () => {
  it('counts on an empty plan and keeps the repository sink stable across polls', async () => {
    net.nodeCount = 0;
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    const first = net.active.mock.lastCall?.[0];
    expect(first).toMatchObject({ enabled: true, pending: false });
    first.sink(1234);
    expect(net.postPlan).toHaveBeenCalledWith('repo-1', 1234);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush(view);
    expect(net.active.mock.lastCall?.[0].sink).toBe(first.sink);
  });
  it('combines independent reporters and clears pending only after the last one clears', async () => {
    net.nodeCount = 0;
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    const report = net.starter.mock.lastCall?.[0].reportActivity;
    expect(report).toBeTypeOf('function');
    const chat = Symbol(),
      build = Symbol();
    report(chat, true);
    report(build, true);
    await flush(view);
    expect(net.active.mock.lastCall?.[0].pending).toBe(true);
    report(chat, false);
    await flush(view);
    expect(net.active.mock.lastCall?.[0].pending).toBe(true);
    report(build, false);
    await flush(view);
    expect(net.active.mock.lastCall?.[0].pending).toBe(false);
  });
  it('does not infer pending from a loaded ordering task id without a status', async () => {
    net.ordering = { activeTaskId: 'ordering-task' };
    const view = createRenderer(() => <PlanPage />);
    await flush(view);
    expect(net.active.mock.lastCall?.[0].pending).toBe(false);
  });
});

it('renews the content key when the selected node chat reports an answer, not on polling', async () => {
  window.location.search = '?node=node-1';
  const view = createRenderer(() => <PlanPage />);
  await flush(view);
  const before = net.active.mock.lastCall?.[0].contentKey;
  const answer = net.detail.mock.lastCall?.[0].onChatAnswer;
  expect(answer).toBeTypeOf('function');
  answer();
  await flush(view);
  const after = net.active.mock.lastCall?.[0].contentKey;
  expect(after).not.toBe(before);
  await vi.advanceTimersByTimeAsync(10_000);
  await flush(view);
  expect(net.active.mock.lastCall?.[0].contentKey).toBe(after);
});

it('reports ordering only while the page’s start request is in flight', async () => {
  let resolve!: (result: { taskId: string }) => void;
  net.sequence.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const view = createRenderer(() => <PlanPage />);
  await flush(view);
  expect(net.active.mock.lastCall?.[0].pending).toBe(false);
  fire.click(buttons(view.tree(), /^order the plan$/i)[0]!);
  await flush(view);
  expect(net.active.mock.lastCall?.[0].pending).toBe(true);
  resolve({ taskId: 'ordering-task' });
  await flush(view);
  expect(net.active.mock.lastCall?.[0].pending).toBe(false);
  expect(net.push).toHaveBeenCalledWith('/tasks/ordering-task');
  expect(isDisabled(buttons(view.tree(), /order the plan|starting/i)[0]!)).toBe(true);
});

it('allows another ordering attempt after a failed start', async () => {
  net.sequence.mockRejectedValueOnce(new Error('Busy'));
  const view = createRenderer(() => <PlanPage />);
  await flush(view);
  fire.click(buttons(view.tree(), /^order the plan$/i)[0]!);
  await flush(view);
  expect(isDisabled(buttons(view.tree(), /^order the plan$/i)[0]!)).toBe(false);
  expect(net.active.mock.lastCall?.[0].pending).toBe(false);
  expect(net.push).not.toHaveBeenCalled();
});

it.each([
  ['https: [withheld]', 'origin (address withheld)'],
  ['https://example.test/repo@v2', 'https://example.test/repo@v2'],
])('identifies the snapshot push target for %s', async (origin, label) => {
  net.originUrl = origin;
  const view = createRenderer(() => <PlanPage />);
  await flush(view);
  expect(buttons(view.tree(), /^save & push$/i)[0]!.props.title).toBe(
    `Refresh, commit and push the portable plan snapshot to ${label}`,
  );
});

it('shows all push addresses and submits the preview approval', async () => {
  net.preview = {
    fetch: [net.originUrl],
    push: [net.originUrl, 'https://example.com/other.git'],
    pushDiffers: true,
    mismatch: true,
    approval: '1'.repeat(64),
  };
  const view = createRenderer(() => <PlanPage />);
  await flush(view);
  expect(textOf(view.tree())).toContain(net.preview.push.join(', '));
  fire.click(buttons(view.tree(), /^save & push$/i)[0]!);
  await flush(view);
  expect(net.snapshotAction).toHaveBeenCalledWith('repo-1', {
    push: true,
    pushApproval: net.preview.approval,
  });
});

it('explains an unreadable origin before Save & push', async () => {
  net.hasOrigin = null;
  net.snapshotAction.mockClear();
  const view = createRenderer(() => <PlanPage />);
  await flush(view);
  fire.click(buttons(view.tree(), /^save & push$/i)[0]!);
  await flush(view);
  expect(textOf(view.tree())).toMatch(/origin could not be read/i);
  expect(net.snapshotAction).not.toHaveBeenCalled();
});
