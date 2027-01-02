import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import TaskDetailPage from './page';
import { refreshUsageWindow } from '@/lib/use-usage-window';
import {
  buttons,
  controls,
  createRenderer,
  findAll,
  fire,
  textOf,
  type Renderer,
} from '../../../../../test/render-tree';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../../../../../test/render-tree')).reactHooks,
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: net.routeId }),
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', async () => {
  const { createElement } = await import('react');
  return {
    default: ({ href, children }: { href: string; children?: unknown }) =>
      createElement('a', { href }, children as never),
  };
});
vi.mock('lucide-react', async (importOriginal) =>
  Object.fromEntries(Object.keys(await importOriginal<object>()).map((name) => [name, () => null])),
);
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('@/lib/use-cli-login', () => ({
  useCliLogin: () => ({ requireCliLogin: () => {}, closeCliLogin: () => {}, request: null }),
}));
vi.mock('@/components/editor/editor-tab', () => ({ EditorTab: () => null }));
vi.mock('@/components/terminal/StepTerminal', () => ({ StepTerminal: () => null }));
vi.mock('@/components/terminal/BrowserVncPanel', () => ({ BrowserVncPanel: () => null }));
vi.mock('@/components/terminal/BrowserDirectPanel', () => ({ BrowserDirectPanel: () => null }));
vi.mock('@/components/terminal/DatabaseAccessPanel', () => ({ DatabaseAccessPanel: () => null }));
vi.mock('@/components/terminal/InteractiveShell', () => ({
  InteractiveShell: ({
    cliProviderId,
    onProviderDisabled,
  }: {
    cliProviderId: string;
    onProviderDisabled?: () => void;
  }) => (
    <button data-shell-provider={cliProviderId} onClick={() => onProviderDisabled?.()}>
      Refuse provider
    </button>
  ),
  ShellUnavailable: () => null,
}));

const net = vi.hoisted(() => ({
  routeId: 't1',
  detail: {} as Record<string, unknown>,
  providers: null as unknown[] | null,
  defaultProviderId: null as string | null,
  usageStatus: 'ok',
  providerRequests: 0,
  failProviders: false,
  delayProviders: null as Promise<void> | null,
}));

const NOW = '2026-10-15T09:00:00.000Z';
const NONE_PLAIN = '(none — use the default)';
const NONE_NAMED = '(none — use the default: Claude)';
const USAGE_TITLE = 'subscription usage';

const providerRow = (id: string, name: string, label: string) => ({
  id,
  name,
  label,
  enabled: true,
  authMode: 'subscription',
  effortScale: null,
  createdAt: NOW,
});

const snapshot = (providerId: string, providerName: string) => ({
  providerId,
  providerName,
  fiveHour: { usedPct: 40, resetsAt: null },
  fetchedAt: NOW,
  stale: false,
  status: net.usageStatus,
});

const taskRow = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  userId: 'u1',
  type: 'workflow',
  title: 'Task t1',
  description: null,
  status: 'running',
  autoContinue: false,
  currentStepId: null,
  currentStepIndex: 0,
  errorMessage: null,
  startedAt: NOW,
  completedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
  repositoryId: null,
  cliProviderId: null,
  containerId: null,
  worktreePath: null,
  repository: null,
  voteScore: 0,
  pausedAt: null,
  pausedByAdmin: false,
  pauseLocked: false,
  ...over,
});

const upcoming = {
  stepId: '07-implement',
  title: 'Probe upcoming step',
  preferredCliProviderId: null,
  preferredEffortLevel: null,
};

const stepRow = () => ({
  id: 's1',
  taskId: 't1',
  stepId: '07-implement',
  stepIndex: 0,
  runSeq: 1,
  round: 0,
  title: 'Probe step',
  status: 'waiting_form',
  usesCli: true,
  detectOutput: null,
  formSchema: null,
  formValues: null,
  output: null,
  statusMessage: null,
  waitingStartedAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
  preferredCliProviderId: null,
  preferredEffortLevel: null,
  cliInvocationCount: 0,
});

async function fakeFetch(input: unknown) {
  const path = new URL(String(input), 'http://localhost').pathname;
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  if (path === `/tasks/${net.routeId}`) return json(structuredClone(net.detail));
  if (path === '/cli-providers') {
    net.providerRequests++;
    if (net.failProviders) throw new Error('offline');
    const response = json({
      defaultProviderId: net.defaultProviderId,
      providers: net.providers ?? [
        providerRow('p-claude', 'claude-code', 'Claude'),
        providerRow('p-codex', 'codex', 'Codex'),
      ],
    });
    if (net.delayProviders) await net.delayProviders;
    return response;
  }
  if (path === '/usage-window') {
    return json({ snapshots: [snapshot('p-claude', 'claude-code'), snapshot('p-codex', 'codex')] });
  }
  return json({ providers: [], events: [] });
}

const eventTarget = () => ({
  addEventListener: () => {},
  removeEventListener: () => {},
  innerHeight: 800,
  innerWidth: 1200,
  cookie: '',
});

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubGlobal('fetch', fakeFetch);
  vi.stubGlobal('window', eventTarget());
  vi.stubGlobal('document', eventTarget());
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(
  task: Record<string, unknown>,
  steps: unknown[] = [],
  upcomingCliSteps: unknown[] = [upcoming],
): Promise<Renderer> {
  net.detail = { task: taskRow(task), steps, upcomingCliSteps };
  const view = createRenderer(() => <TaskDetailPage />);
  for (let i = 0; i < 8; i += 1) await view.flush();
  return view;
}

async function cliTab(view: Renderer): Promise<void> {
  const tab = buttons(view.tree(), 'clis')[0];
  if (!tab) throw new Error('the page has no CLIs tab');
  fire.click(tab);
  await view.flush();
}

const upcomingPickerNone = (view: Renderer): string[] => {
  const select = findAll(
    view.tree(),
    (h) => h.tag === 'select' && h.props.id === 'upcoming-cli-07-implement',
  )[0];
  if (!select) throw new Error('the CLIs tab shows no picker for the upcoming step');
  return findAll(select, (h) => h.tag === 'option' && h.props.value === '').map((h) => textOf(h));
};

const usageTitles = (view: Renderer): string[] =>
  findAll(
    view.tree(),
    (h) => typeof h.props.title === 'string' && h.props.title.includes(USAGE_TITLE),
  ).map((h) => String(h.props.title));

describe('task page: a task with no CLI of its own runs on the default provider', () => {
  it('CLIs tab: a none task whose effective provider is Claude names it in the empty option', async () => {
    const view = await mount({ cliProviderId: null, effectiveCliProviderId: 'p-claude' });
    await cliTab(view);
    expect(upcomingPickerNone(view)).toContain(NONE_NAMED);
  });

  it('CLIs tab GUARD: an old api that omits the field keeps the generic text', async () => {
    const view = await mount({ cliProviderId: null });
    await cliTab(view);
    expect(upcomingPickerNone(view)).toContain(NONE_PLAIN);
  });

  it('CLIs tab GUARD: a task with its own CLI names that CLI as before', async () => {
    const view = await mount({ cliProviderId: 'p-codex', effectiveCliProviderId: 'p-codex' });
    await cliTab(view);
    const select = findAll(
      view.tree(),
      (h) => h.tag === 'select' && h.props.id === 'upcoming-cli-07-implement',
    )[0];
    expect(select?.props.value).toBe('p-codex');
  });

  it('header chip: a none task shows the effective provider usage window', async () => {
    const view = await mount({ cliProviderId: null, effectiveCliProviderId: 'p-claude' });
    const titles = usageTitles(view);
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.every((t) => t.startsWith('Claude'))).toBe(true);
  });

  it('header chip GUARD: an old api that omits the field shows no chip for a none task', async () => {
    const view = await mount({ cliProviderId: null });
    expect(usageTitles(view)).toEqual([]);
  });

  it('header chip GUARD: a task with its own CLI shows that CLI usage window', async () => {
    const view = await mount({ cliProviderId: 'p-codex', effectiveCliProviderId: 'p-codex' });
    const titles = usageTitles(view);
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.every((t) => t.startsWith('Codex'))).toBe(true);
  });

  it('header chip: a step saved on a disabled CLI shows its disabled state even with a snapshot', async () => {
    net.providers = [
      providerRow('p-claude', 'claude-code', 'Claude'),
      { ...providerRow('p-codex', 'codex', 'Codex'), enabled: false },
    ];
    try {
      const view = await mount(
        { cliProviderId: 'p-claude', effectiveCliProviderId: 'p-claude', currentStepId: 's1' },
        [{ ...stepRow(), preferredCliProviderId: 'p-codex' }],
      );
      expect(usageTitles(view)).toEqual([]);
      const chips = findAll(
        view.tree(),
        (h) =>
          h.props.title === 'Codex is disabled. Haive checks usage only for enabled providers.',
      );
      expect(chips.length).toBeGreaterThan(0);
      expect(textOf(chips[0]!)).toContain('provider disabled');
    } finally {
      net.providers = null;
    }
  });

  it('header chip GUARD: a step saved on an enabled CLI shows that CLI usage window', async () => {
    const view = await mount(
      { cliProviderId: 'p-claude', effectiveCliProviderId: 'p-claude', currentStepId: 's1' },
      [{ ...stepRow(), preferredCliProviderId: 'p-codex' }],
    );
    const titles = usageTitles(view);
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.every((t) => t.startsWith('Codex'))).toBe(true);
  });

  it('step card: a none task whose effective provider is Claude names it in the empty option', async () => {
    const view = await mount(
      { cliProviderId: null, effectiveCliProviderId: 'p-claude', currentStepId: 's1' },
      [stepRow()],
    );
    const select = findAll(
      view.tree(),
      (h) => h.tag === 'select' && h.props.id === 'cli-07-implement',
    )[0];
    if (!select) throw new Error('the step card shows no CLI picker');
    const texts = findAll(select, (h) => h.tag === 'option' && h.props.value === '').map((h) =>
      textOf(h),
    );
    expect(texts).toContain(NONE_NAMED);
  });

  it('step card GUARD: an old api that omits the field keeps the generic text', async () => {
    const view = await mount({ cliProviderId: null, currentStepId: 's1' }, [stepRow()]);
    const select = findAll(
      view.tree(),
      (h) => h.tag === 'select' && h.props.id === 'cli-07-implement',
    )[0];
    if (!select) throw new Error('the step card shows no CLI picker');
    const texts = findAll(select, (h) => h.tag === 'option' && h.props.value === '').map((h) =>
      textOf(h),
    );
    expect(texts).toContain(NONE_PLAIN);
  });
});

describe('terminal provider preselect', () => {
  it.each([
    [
      'newest inserted last',
      [
        { id: 'new', enabled: true, createdAt: '2026-10-20T00:00:00.000Z' },
        { id: 'old', enabled: true, createdAt: '2026-10-01T00:00:00.000Z' },
      ],
      'old',
    ],
    [
      'createdAt tie',
      [
        { id: 'z', enabled: true, createdAt: NOW },
        { id: 'a', enabled: true, createdAt: NOW },
      ],
      'a',
    ],
    [
      'disabled oldest',
      [
        { id: 'disabled', enabled: false, createdAt: '2026-09-01T00:00:00.000Z' },
        { id: 'new', enabled: true, createdAt: '2026-10-20T00:00:00.000Z' },
        { id: 'old', enabled: true, createdAt: '2026-10-01T00:00:00.000Z' },
      ],
      'old',
    ],
    ['no enabled provider', [{ id: 'disabled', enabled: false, createdAt: NOW }], null],
    ['no configured provider', [], null],
  ])('uses the server default: %s', async (_name, providers, expected) => {
    net.providers = providers.map((p) => ({ ...providerRow(p.id, 'codex', p.id), ...p }));
    net.defaultProviderId = expected;
    try {
      const view = await mount({ cliProviderId: null, type: 'onboarding' });
      fire.click(buttons(view.tree(), 'terminal')[0]!);
      view.draw();
      await view.flush();
      const select = findAll(view.tree(), (h) => h.tag === 'select' && h.props.value === expected);
      if (expected) expect(select).toHaveLength(1);
      else {
        expect(
          findAll(view.tree(), (h) => h.tag === 'select' && h.props.value === 'disabled'),
        ).toHaveLength(0);
        expect(textOf(view.tree())).toContain(
          providers.length > 0 ? 'Every CLI provider is disabled.' : 'No CLI providers configured.',
        );
      }
    } finally {
      net.providers = null;
      net.defaultProviderId = null;
    }
  });
});

it('offers only enabled terminal providers when the task is bound to a disabled CLI', async () => {
  net.providers = [
    { ...providerRow('disabled', 'codex', 'Disabled'), enabled: false },
    providerRow('enabled', 'codex', 'Enabled'),
  ];
  net.defaultProviderId = 'enabled';
  try {
    const view = await mount({ type: 'onboarding', cliProviderId: 'disabled' });
    fire.click(buttons(view.tree(), 'terminal')[0]!);
    view.draw();
    await view.flush();
    const select = findAll(
      view.tree(),
      (h) => h.tag === 'select' && h.props.value === 'enabled',
    )[0];
    expect(select).toBeDefined();
    expect(
      findAll(select!, (h) => h.tag === 'option' && h.props.value === 'disabled'),
    ).toHaveLength(0);
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === 'disabled')).toHaveLength(
      0,
    );
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === 'enabled')).toHaveLength(
      1,
    );
  } finally {
    net.providers = null;
    net.defaultProviderId = null;
  }
});

it('does not open a terminal when the task-bound provider is the only provider and disabled', async () => {
  net.providers = [{ ...providerRow('disabled', 'codex', 'Disabled'), enabled: false }];
  net.defaultProviderId = null;
  try {
    const view = await mount({ type: 'onboarding', cliProviderId: 'disabled' });
    fire.click(buttons(view.tree(), 'terminal')[0]!);
    view.draw();
    await view.flush();
    expect(textOf(view.tree())).toContain('Every CLI provider is disabled.');
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] != null)).toHaveLength(0);
  } finally {
    net.providers = null;
  }
});

describe('terminal provider refresh', () => {
  const first = providerRow('first', 'codex', 'First');
  const second = providerRow('second', 'codex', 'Second');
  const picker = (view: Renderer) => controls(view.tree(), 'cli environment')[0]!;

  function focusPicker(view: Renderer) {
    (picker(view).props.onFocus as () => void)();
  }

  async function openTerminal() {
    net.providers = [first, second];
    net.defaultProviderId = first.id;
    const view = await mount({ type: 'onboarding', cliProviderId: first.id });
    fire.click(buttons(view.tree(), 'terminal')[0]!);
    await view.flush();
    await view.flush();
    fire.type(picker(view), second.id);
    await view.flush();
    expect(picker(view).props.value).toBe(second.id);
    return view;
  }

  afterEach(() => {
    net.routeId = 't1';
    net.providers = null;
    net.defaultProviderId = null;
    net.failProviders = false;
    net.delayProviders = null;
    vi.stubGlobal('document', eventTarget());
  });

  it('does not reuse the previous shell pick when the task changes without unmounting', async () => {
    const view = await openTerminal();
    net.routeId = 't2';
    net.detail.task = taskRow({ id: 't2', type: 'onboarding', cliProviderId: first.id });

    // The route changes before the second task's details arrive.
    expect
      .soft(findAll(view.draw(), (h) => h.props['data-shell-provider'] != null))
      .toHaveLength(0);
    await view.flush();
    await view.flush();
    expect(picker(view).props.value).toBe(first.id);
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === first.id)).toHaveLength(
      1,
    );
  });

  it('keeps the automatic shell when the task CLI is re-enabled on visibility return', async () => {
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' });
    vi.stubGlobal('document', doc);
    net.providers = [first, { ...second, enabled: false }];
    net.defaultProviderId = first.id;
    const view = await mount({ type: 'onboarding', cliProviderId: second.id });
    fire.click(buttons(view.tree(), 'terminal')[0]!);
    await view.flush();
    await view.flush();
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === first.id)).toHaveLength(
      1,
    );

    net.providers = [first, second];
    doc.dispatchEvent(new Event('visibilitychange'));
    await view.flush();
    expect(textOf(picker(view))).toContain('Second');
    expect(picker(view).props.value).toBe(first.id);
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === first.id)).toHaveLength(
      1,
    );
  });

  it('waits for the entry refresh before opening the task CLI instead of the stale default', async () => {
    net.providers = [first];
    net.defaultProviderId = first.id;
    const view = await mount({ type: 'onboarding', cliProviderId: second.id });
    const delayed = Promise.withResolvers<void>();
    net.delayProviders = delayed.promise;
    net.providers = [first, second];
    fire.click(buttons(view.tree(), 'terminal')[0]!);
    await view.flush();
    expect
      .soft(findAll(view.tree(), (h) => h.props['data-shell-provider'] != null))
      .toHaveLength(0);
    delayed.resolve();
    await view.flush();
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === second.id)).toHaveLength(
      1,
    );
  });

  it('explains a refused provider switch until the user picks a different shell', async () => {
    const view = await openTerminal();
    const third = providerRow('third', 'codex', 'Third');
    net.providers = [first, { ...second, enabled: false }, third];
    fire.click(buttons(view.tree(), 'refuse provider')[0]!);
    await view.flush();
    expect(picker(view).props.value).toBe(first.id);
    expect(textOf(view.tree())).toContain('Second was disabled. Now showing First.');
    fire.type(picker(view), third.id);
    await view.flush();
    expect(textOf(view.tree())).not.toContain('Second was disabled.');
  });

  it('refreshes once on keyboard focus and once for a pointer press followed by focus', async () => {
    const view = await openTerminal();
    const before = net.providerRequests;
    net.providers = [{ ...first, label: 'Updated' }, second];
    focusPicker(view);
    await view.flush();
    expect(net.providerRequests).toBe(before + 1);
    expect(textOf(picker(view))).toContain('Updated');
    const select = picker(view);
    const press = select.props.onPointerDown as (event: { currentTarget: typeof select }) => void;
    press({ currentTarget: select });
    focusPicker(view);
    await view.flush();
    expect(net.providerRequests).toBe(before + 2);

    Object.assign(document, { activeElement: select });
    press({ currentTarget: select });
    await view.flush();
    expect(net.providerRequests).toBe(before + 3);
  });

  it('accepts a slow initial list after a newer entry refresh fails', async () => {
    const delayed = Promise.withResolvers<void>();
    net.providers = [first, second];
    net.defaultProviderId = first.id;
    net.delayProviders = delayed.promise;
    const view = await mount({ type: 'onboarding', cliProviderId: second.id });
    net.delayProviders = null;
    net.failProviders = true;
    const before = net.providerRequests;
    fire.click(buttons(view.tree(), 'terminal')[0]!);
    await view.flush();
    await view.flush();
    expect(net.providerRequests).toBe(before + 1);
    delayed.resolve();
    await view.flush();
    expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === second.id)).toHaveLength(
      1,
    );
  });

  it('retains the last good list and shell on a failed refresh', async () => {
    const view = await openTerminal();
    net.failProviders = true;
    const before = net.providerRequests;
    fire.click(buttons(view.tree(), 'refuse provider')[0]!);
    await view.flush();
    expect(net.providerRequests).toBe(before + 1);
    expect(picker(view).props.value).toBe(second.id);
    expect(textOf(picker(view))).toContain('First');
  });

  it.each(['visibility', 'picker', 'refusal'])(
    'replaces a disabled manual pick on %s',
    async (trigger) => {
      const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', cookie: '' });
      vi.stubGlobal('document', doc);
      const view = await openTerminal();
      net.providers = [first, { ...second, enabled: false }];
      if (trigger === 'visibility') doc.dispatchEvent(new Event('visibilitychange'));
      if (trigger === 'picker') focusPicker(view);
      if (trigger === 'refusal') fire.click(buttons(view.tree(), 'refuse provider')[0]!);
      await view.flush();
      expect(findAll(picker(view), (h) => h.tag === 'option').map((h) => h.props.value)).toEqual([
        first.id,
      ]);
      expect(picker(view).props.value).toBe(first.id);
      expect(findAll(view.tree(), (h) => h.props['data-shell-provider'] === first.id)).toHaveLength(
        1,
      );
    },
  );

  it('keeps an enabled manual pick when the provider list changes', async () => {
    const view = await openTerminal();
    net.providers = [{ ...first, label: 'Renamed' }, second];
    focusPicker(view);
    await view.flush();
    expect(picker(view).props.value).toBe(second.id);
    expect(textOf(picker(view))).toContain('Renamed');
  });

  it('ignores a stale list that arrives after a refusal refresh', async () => {
    const view = await openTerminal();
    const delayed = Promise.withResolvers<void>();
    net.delayProviders = delayed.promise;
    focusPicker(view);
    net.delayProviders = null;
    net.providers = [first];
    fire.click(buttons(view.tree(), 'refuse provider')[0]!);
    await view.flush();
    delayed.resolve();
    await view.flush();
    expect(textOf(picker(view))).not.toContain('Second');
  });
});

const REMOVED_ROUND_CLI =
  'The chosen CLI was removed. Pick another on the step card or at the gate.';

it('shows a removed round choice on the card and no fallback usage meter', async () => {
  const view = await mount(
    {
      cliProviderId: 'p-claude',
      effectiveCliProviderId: 'p-claude',
      currentStepId: '07-phase-2-implement',
    },
    [{ ...stepRow(), stepId: '07-phase-2-implement', round: 2, roundCliUnavailable: true }],
  );
  expect(textOf(view.tree())).toContain(REMOVED_ROUND_CLI);
  const select = findAll(
    view.tree(),
    (h) => h.tag === 'select' && h.props.id === 'cli-07-phase-2-implement',
  )[0];
  expect(select?.props.value).not.toBe('p-claude');
  expect(usageTitles(view)).toEqual([]);
});

it('shows a removed round choice in the CLIs tab before a step row exists', async () => {
  const view = await mount(
    {
      cliProviderId: 'p-claude',
      effectiveCliProviderId: 'p-claude',
      currentStepId: upcoming.stepId,
    },
    [],
    [{ ...upcoming, roundCliUnavailable: true }],
  );
  await cliTab(view);
  expect(textOf(view.tree())).toContain(REMOVED_ROUND_CLI);
  const select = findAll(
    view.tree(),
    (h) => h.tag === 'select' && h.props.id === 'upcoming-cli-07-implement',
  )[0];
  expect(select?.props.value).not.toBe('p-claude');
  expect(usageTitles(view)).toEqual([]);
});

it('does not show a fallback meter for a pending implementation round card', async () => {
  const view = await mount(
    {
      cliProviderId: 'p-claude',
      effectiveCliProviderId: 'p-claude',
      currentStepId: '07-phase-2-implement',
      currentRound: 2,
    },
    [
      {
        ...stepRow(),
        stepId: '07-phase-2-implement',
        round: 2,
        status: 'pending',
        roundCliUnavailable: true,
      },
    ],
  );
  expect(usageTitles(view)).toEqual([]);
});

it('does not restore a task CLI that the composed dispatch mirror explicitly refuses', async () => {
  const view = await mount({ cliProviderId: 'p-codex', effectiveCliProviderId: null });
  expect(usageTitles(view)).toEqual([]);
  await cliTab(view);
  expect(upcomingPickerNone(view)).toContain(NONE_PLAIN);
});

it('header ignores a legacy needs_reconnect snapshot on an API-key Claude row', async () => {
  net.providers = [{ ...providerRow('p-claude', 'claude-code', 'Claude'), authMode: 'api_key' }];
  net.usageStatus = 'needs_reconnect';
  try {
    const view = await mount({ cliProviderId: 'p-claude', effectiveCliProviderId: 'p-claude' });
    refreshUsageWindow();
    for (let i = 0; i < 8; i += 1) await view.flush();
    expect(usageTitles(view)).toEqual([]);
    expect(
      findAll(view.tree(), (h) => h.props.href === '/cli-providers/p-claude#usage-tracking'),
    ).toHaveLength(0);
    expect(
      findAll(
        view.tree(),
        (h) =>
          typeof h.props.title === 'string' &&
          h.props.title.includes('Connect it on the CLI providers page'),
      ),
    ).toHaveLength(0);
  } finally {
    net.providers = null;
    net.usageStatus = 'ok';
    refreshUsageWindow();
  }
});
