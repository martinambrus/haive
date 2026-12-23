import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import MaintenancePage from './page';
import {
  createRenderer,
  findAll,
  fire,
  textOf,
  type Renderer,
} from '../../../../../test/render-tree';

// No DOM in this package: the page runs through test/render-tree.ts, and the network is a stub of fetch.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../../../../../test/render-tree')).reactHooks,
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('next/link', () => ({
  default: (props: import('react').ComponentProps<'a'>) => <a {...props} />,
}));
vi.mock('@/components/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: import('react').ReactNode }) =>
    open ? children : null,
  DialogContent: ({ children }: { children: import('react').ReactNode }) => children,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));

const reply = (code: number, body: unknown) => ({
  ok: code < 400,
  status: code,
  json: async () => structuredClone(body),
});

let state = 'normal';
let lastAttempt: Record<string, unknown> | null = null;
let canUpgrade = false;
let launchStartedAt: string | undefined;
let holdState: { settle?: () => void } | null = null;
let runs: Array<Record<string, unknown>> = [];
let blockingTasks: Array<Record<string, unknown>> = [];
let blockingJobs: Array<Record<string, unknown>> = [];
let parkedTasks: Array<Record<string, unknown>> = [];
let parkedCapped = false;
let predatesParked = false;
let actions: string[] = [];
let stopResult: { killed: number; cancelled: number; stopped: number; killConfirmed?: boolean } = {
  killed: 0,
  cancelled: 0,
  stopped: 0,
};

const upgradeRun = (status: string) => ({
  id: '11111111-2222-4333-8444-555555555555',
  from_version: '8.8.8',
  to_version: '9.9.9',
  phase: 'migrating',
  status,
  error: null,
  started_at: '2026-10-01T10:00:00.000Z',
  ended_at: status === 'running' ? null : '2026-10-01T10:05:00.000Z',
});
const occurrences = (text: string, part: string) => text.split(part).length - 1;
const reasonNote = (view: Renderer) =>
  findAll(
    view.tree(),
    (h) => h.tag === 'p' && textOf(h).includes('9.9.9') && textOf(h).includes('migrating'),
  );

async function fakeFetch(input: unknown, init?: { method?: string; body?: string }) {
  const call = `${init?.method ?? 'GET'} ${new URL(String(input), 'http://localhost').pathname}`;
  if (call === 'GET /admin/maintenance') {
    const snapshot = state;
    const held = holdState?.settle ? null : holdState;
    if (held) {
      return new Promise((resolve) => {
        held.settle = () => resolve(reply(200, { state: snapshot }));
      });
    }
    return reply(200, { state: snapshot });
  }
  if (call === 'PUT /admin/maintenance') {
    const previous = state;
    state = (JSON.parse(init?.body ?? '{}') as { state: string }).state;
    return reply(200, { state, previous });
  }
  if (call === 'GET /admin/maintenance/blocking') {
    return reply(200, {
      tasks: structuredClone(blockingTasks),
      jobs: structuredClone(blockingJobs),
      total: blockingTasks.length,
      capped: false,
      ...(predatesParked ? {} : { parked: structuredClone(parkedTasks), parkedCapped }),
      viewerId: 'u1',
    });
  }
  if (call.startsWith('POST /admin/maintenance/tasks/') && call.endsWith('/action')) {
    actions.push(`${call} ${init?.body}`);
    return reply(200, { ok: true, ...stopResult });
  }
  if (call === 'GET /admin/maintenance/upgrade') {
    return reply(200, {
      version: '1.0.0',
      canUpgrade,
      lastAttempt,
      devBuild: true,
      installDirConfigured: false,
      runs: structuredClone(runs),
    });
  }
  if (call === 'POST /admin/maintenance/upgrade')
    return reply(202, { container: 'new-container-123', startedAt: launchStartedAt });
  return reply(404, { error: `not stubbed: ${call}` });
}

beforeAll(() => vi.stubGlobal('fetch', fakeFetch));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  state = 'normal';
  lastAttempt = null;
  canUpgrade = false;
  launchStartedAt = undefined;
  holdState = null;
  runs = [];
  blockingTasks = [];
  blockingJobs = [];
  parkedTasks = [];
  parkedCapped = false;
  predatesParked = false;
  actions = [];
});
afterEach(() => vi.useRealTimers());

async function mount(): Promise<Renderer> {
  const view = createRenderer(() => <MaintenancePage />);
  for (let i = 0; i < 3; i += 1) await view.flush();
  return view;
}

const stateButton = (view: Renderer, label: string) =>
  findAll(view.tree(), (h) => h.tag === 'button' && textOf(h).startsWith(label))[0]!;

it.each(['task', 'parked task', 'job'])(
  'links the unreadable owner of a %s to the matching users-page row',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const owner = {
      ownerId: 'orphan',
      ownerName: null,
      ownerEmail: null,
      ownerEmailReadable: false,
    };
    const task = {
      ...owner,
      id: 'task-1',
      title: 'Task',
      type: 'workflow',
      status: 'running',
      pausedAt: null,
      currentStepId: null,
      updatedAt: '2026-11-13T00:00:00Z',
      hasLiveCli: false,
    };
    if (kind === 'task') blockingTasks = [task];
    else if (kind === 'parked task') parkedTasks = [{ ...task, status: 'waiting_form' }];
    else
      blockingJobs = [
        {
          ...owner,
          id: 'job-1',
          kind: 'repository',
          name: 'Import',
          status: 'running',
          updatedAt: task.updatedAt,
        },
      ];
    const view = await mount();
    const links = findAll(
      view.tree(),
      (node) => node.tag === 'a' && textOf(node) === 'unreadable, needs relink',
    );
    expect(links).toHaveLength(1);
    expect(links[0]!.props.href).toBe('/admin/users#user-orphan');
    expect(String(links[0]!.props.className).split(' ')).toContain('text-indigo-300');
  },
);

describe('maintenance page state', () => {
  it('keeps the state it set when an older poll read answers after its own re-read', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const view = await mount();
    expect(stateButton(view, 'Normal').props.disabled).toBe(true);
    holdState = {};
    vi.advanceTimersByTime(5000);
    await view.flush();
    expect(holdState.settle).toBeDefined();
    fire.click(stateButton(view, 'Draining'));
    for (let i = 0; i < 3; i += 1) await view.flush();
    expect(state).toBe('draining');
    expect(stateButton(view, 'Draining').props.disabled).toBe(true);
    expect(stateButton(view, 'Normal').props.disabled).toBe(false);
    holdState.settle!();
    for (let i = 0; i < 3; i += 1) await view.flush();
    expect(stateButton(view, 'Draining').props.disabled).toBe(true);
    expect(stateButton(view, 'Normal').props.disabled).toBe(false);
  });
});

describe('maintenance page while an upgrade run is live', () => {
  const LABELS = ['Normal', 'Draining', 'Maintenance'];

  it('disables all three state buttons and names the run as the reason', async () => {
    runs = [upgradeRun('running')];
    state = 'draining';
    const view = await mount();

    expect(LABELS.map((label) => stateButton(view, label).props.disabled)).toEqual([
      true,
      true,
      true,
    ]);
    const text = textOf(view.tree());
    expect(occurrences(text, '9.9.9')).toBeGreaterThanOrEqual(2);
    expect(occurrences(text, 'migrating')).toBeGreaterThanOrEqual(2);
    expect(reasonNote(view)).toHaveLength(1);
  });

  it('leaves the other states selectable and shows no reason when only finished runs exist', async () => {
    runs = [upgradeRun('done'), upgradeRun('rolled_back'), upgradeRun('failed')];
    const view = await mount();

    expect(LABELS.map((label) => stateButton(view, label).props.disabled)).toEqual([
      true,
      false,
      false,
    ]);
    expect(occurrences(textOf(view.tree()), '9.9.9')).toBe(3);
    expect(reasonNote(view)).toHaveLength(0);
  });

  it('enables the buttons again when a later poll reports the run finished', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    runs = [upgradeRun('running')];
    const view = await mount();
    expect(stateButton(view, 'Draining').props.disabled).toBe(true);

    runs = [upgradeRun('done')];
    vi.advanceTimersByTime(5000);
    for (let i = 0; i < 3; i += 1) await view.flush();

    expect(stateButton(view, 'Draining').props.disabled).toBe(false);
    expect(stateButton(view, 'Maintenance').props.disabled).toBe(false);
    expect(occurrences(textOf(view.tree()), '9.9.9')).toBe(1);
    expect(reasonNote(view)).toHaveLength(0);
  });
});

describe('maintenance page task pause controls', () => {
  const blockingTask = (over: Record<string, unknown>) => ({
    id: 'task-1',
    title: 'A task',
    type: 'workflow',
    status: 'running',
    pausedAt: null,
    pausedByAdmin: false,
    currentStepId: null,
    updatedAt: '2026-10-01T10:00:00.000Z',
    ownerId: 'u2',
    ownerName: 'Owner',
    ownerEmail: null,
    hasLiveCli: false,
    ...over,
  });
  const buttons = (view: Renderer) =>
    findAll(view.tree(), (h) => h.tag === 'button')
      .map((b) => textOf(b))
      .filter((t) => ['Pause', 'Resume', 'Take over pause'].includes(t));

  it('offers only Pause for a task nobody paused', async () => {
    blockingTasks = [blockingTask({})];
    const view = await mount();

    expect(buttons(view)).toEqual(['Pause']);
    expect(textOf(view.tree())).not.toContain('paused by');
  });

  it('marks a task held at its budget', async () => {
    blockingTasks = [blockingTask({ budgetParkedAt: '2026-10-01T09:00:00.000Z' })];
    const view = await mount();

    expect(textOf(view.tree())).toContain('held at its budget');
    expect(buttons(view)).toEqual(['Pause']);
  });

  it('marks an owner pause and offers Resume beside Take over pause', async () => {
    blockingTasks = [blockingTask({ pausedAt: '2026-10-01T09:00:00.000Z' })];
    const view = await mount();

    expect(textOf(view.tree())).toContain('paused by owner');
    expect(buttons(view)).toEqual(['Resume', 'Take over pause']);
  });

  it('marks an administrator pause and offers Resume only', async () => {
    blockingTasks = [blockingTask({ pausedAt: '2026-10-01T09:00:00.000Z', pausedByAdmin: true })];
    const view = await mount();

    expect(textOf(view.tree())).toContain('paused by admin');
    expect(buttons(view)).toEqual(['Resume']);
  });

  it('posts the pause action when Take over pause is clicked', async () => {
    blockingTasks = [blockingTask({ pausedAt: '2026-10-01T09:00:00.000Z' })];
    const view = await mount();
    const takeOver = findAll(
      view.tree(),
      (h) => h.tag === 'button' && textOf(h) === 'Take over pause',
    )[0]!;

    fire.click(takeOver);
    for (let i = 0; i < 3; i += 1) await view.flush();

    expect(actions).toEqual(['POST /admin/maintenance/tasks/task-1/action {"action":"pause"}']);
  });
});

describe('maintenance page parked list', () => {
  const parkedTask = (over: Record<string, unknown>) => ({
    id: 'parked-1',
    title: 'A parked task',
    type: 'workflow',
    status: 'waiting_user',
    pausedAt: null,
    pausedByAdmin: false,
    currentStepId: null,
    updatedAt: '2026-10-01T10:00:00.000Z',
    ownerId: 'u2',
    ownerName: 'Owner',
    ownerEmail: null,
    hasLiveCli: false,
    ...over,
  });
  const buttons = (view: Renderer) =>
    findAll(view.tree(), (h) => h.tag === 'button')
      .map((b) => textOf(b))
      .filter((t) => ['Pause', 'Resume', 'Take over pause'].includes(t));
  const headings = (view: Renderer) =>
    findAll(view.tree(), (h) => h.tag === 'h3').map((h) => textOf(h));

  it('renders the blocking list when the api sends no parked field', async () => {
    predatesParked = true;
    blockingTasks = [parkedTask({ title: 'Still running', status: 'running' })];
    const view = await mount();

    expect(textOf(view.tree())).toContain('Still running');
    expect(headings(view)).not.toContain('Parked');
  });

  it('shows no Parked heading when nothing is parked', async () => {
    const view = await mount();

    expect(headings(view)).not.toContain('Parked');
  });

  it('lists parked rows under a Parked heading with the actions each state needs', async () => {
    parkedTasks = [
      parkedTask({ id: 'p-none' }),
      parkedTask({ id: 'p-owner', pausedAt: '2026-10-01T09:00:00.000Z' }),
      parkedTask({ id: 'p-admin', pausedAt: '2026-10-01T09:00:00.000Z', pausedByAdmin: true }),
    ];
    const view = await mount();

    expect(headings(view)).toContain('Parked');
    expect(buttons(view)).toEqual(['Pause', 'Resume', 'Take over pause', 'Resume']);
  });

  it('posts a parked row action to the task action route', async () => {
    parkedTasks = [parkedTask({ pausedAt: '2026-10-01T09:00:00.000Z', pausedByAdmin: true })];
    const view = await mount();
    const resume = findAll(view.tree(), (h) => h.tag === 'button' && textOf(h) === 'Resume')[0]!;

    fire.click(resume);
    for (let i = 0; i < 3; i += 1) await view.flush();

    expect(actions).toEqual(['POST /admin/maintenance/tasks/parked-1/action {"action":"resume"}']);
  });

  it('still says nothing is running when only parked rows exist', async () => {
    parkedTasks = [parkedTask({})];
    const view = await mount();

    expect(textOf(view.tree())).toContain('Nothing is running. It is safe to upgrade.');
  });

  it('says so when the parked list is capped', async () => {
    parkedTasks = [parkedTask({})];
    parkedCapped = true;
    const view = await mount();

    expect(textOf(view.tree())).toContain('Showing the first 1 parked tasks. There are more.');
  });
});

describe('maintenance Stop controls (#395)', () => {
  const row = {
    id: 'stop-task',
    title: 'Stop task',
    type: 'workflow',
    status: 'running',
    pausedAt: null,
    currentStepId: '07-implement',
    currentStepStatus: 'pending',
    stepRunning: false,
    updatedAt: '2026-10-01T10:00:00.000Z',
    ownerId: 'u2',
    ownerName: 'Owner',
    ownerEmail: null,
    hasLiveCli: false,
  };

  const stopButton = (view: Renderer) =>
    findAll(view.tree(), (h) => h.tag === 'button' && h.props['data-action'] === 'stop')[0]!;

  it.each(['pending', 'running', 'waiting_cli'])(
    'enables Stop for a %s current row without a live CLI',
    async (status) => {
      blockingTasks = [{ ...row, currentStepStatus: status, stepRunning: status !== 'pending' }];
      const view = await mount();
      expect(stopButton(view).props.disabled).toBe(false);
    },
  );

  it.each(['done', 'skipped', 'failed', 'waiting_form', null])(
    'disables Stop with no live CLI and a %s current row',
    async (currentStepStatus) => {
      blockingTasks = [{ ...row, currentStepStatus }];
      const view = await mount();
      const stop = findAll(
        view.tree(),
        (h) => h.tag === 'button' && h.props['data-action'] === 'stop',
      )[0]!;
      expect(stop.props.disabled).toBe(true);
    },
  );

  it.each([
    { killed: 0, cancelled: 0, stopped: 0, notice: true },
    { killed: 1, cancelled: 0, stopped: 0, notice: false },
    { killed: 0, cancelled: 1, stopped: 0, notice: false },
    { killed: 0, cancelled: 0, stopped: 1, notice: false },
  ])('shows a notice only for an empty Stop result: %j', async ({ notice, ...result }) => {
    stopResult = result;
    blockingTasks = [{ ...row, hasLiveCli: true }];
    const view = await mount();
    fire.click(stopButton(view));
    for (let i = 0; i < 5; i += 1) await view.flush();
    expect(textOf(view.tree()).includes('Nothing was running to stop.')).toBe(notice);
  });

  it('shows unconfirmed sandbox cleanup even when Stop reports zero counts', async () => {
    stopResult = { killed: 0, cancelled: 0, stopped: 0, killConfirmed: false };
    blockingTasks = [{ ...row, hasLiveCli: true }];
    const view = await mount();
    fire.click(stopButton(view));
    for (let i = 0; i < 5; i += 1) await view.flush();
    expect(textOf(view.tree())).toContain('Sandbox cleanup could not be confirmed.');
    expect(textOf(view.tree())).not.toContain('Nothing was running to stop.');
    const warning = findAll(view.tree(), (h) => h.props.role === 'status')[0]!;
    expect(warning.props.className).toContain('text-amber-200');
    expect(warning.props.className).toContain('bg-amber-950');
  });

  it('keeps the Stop notice through polling and clears it on the next action', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    stopResult = { killed: 0, cancelled: 0, stopped: 0 };
    blockingTasks = [{ ...row, hasLiveCli: true }];
    const view = await mount();
    fire.click(stopButton(view));
    for (let i = 0; i < 5; i += 1) await view.flush();
    const notices = () =>
      findAll(
        view.tree(),
        (h) => h.props.role === 'status' && textOf(h).includes('Nothing was running to stop.'),
      );
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.props.className).toContain('text-neutral-400');
    vi.advanceTimersByTime(5000);
    for (let i = 0; i < 5; i += 1) await view.flush();
    expect(notices()).toHaveLength(1);
    fire.click(stateButton(view, 'Pause'));
    for (let i = 0; i < 5; i += 1) await view.flush();
    expect(notices()).toHaveLength(0);
  });
});

describe('upgrade attempt banners', () => {
  const attempt = (status = 'refused') => ({
    status,
    refusal: status === 'refused' ? 'channel-changed' : null,
    error: 'Journal channel differs; use --change-channel acme to acknowledge the move',
    startedAt: '2026-11-06T11:00:00.000000+01:00',
    toVersion: '9.9.9',
    channel: 'public',
  });
  const alerts = (view: Renderer) => findAll(view.tree(), (h) => h.props.role === 'alert');
  it.each(['refused', 'failed'])(
    'shows a %s banner with the reason and CLI remedy',
    async (status) => {
      lastAttempt = attempt(status);
      runs = [{ ...upgradeRun(status), phase: 'preflight' }];
      const view = await mount();
      expect(alerts(view)).toHaveLength(1);
      expect(textOf(alerts(view)[0]!)).toContain(
        status === 'refused' ? 'Upgrade refused' : 'Upgrade failed',
      );
      expect(textOf(alerts(view)[0]!)).toContain('--change-channel acme');
      const badge = findAll(view.tree(), (h) => h.tag === 'span' && textOf(h) === status)[0]!;
      expect(badge.props.className).toContain(status === 'refused' ? 'amber' : 'red');
    },
  );
  it('still shows a terminal status without stored error copy', async () => {
    lastAttempt = { ...attempt(), error: null };
    expect(alerts(await mount())).toHaveLength(1);
  });
  it('removes the banner when polling reports a newer completed run', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    lastAttempt = attempt();
    const view = await mount();
    expect(alerts(view)).toHaveLength(1);
    lastAttempt = null;
    runs = [upgradeRun('done')];
    vi.advanceTimersByTime(5000);
    for (let i = 0; i < 3; i++) await view.flush();
    expect(alerts(view)).toHaveLength(0);
  });
  it.each(['refused', 'failed'])(
    'replaces the launch box with a newer %s attempt on polling',
    async (status) => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      vi.setSystemTime(new Date('2026-11-07T09:59:59.000Z'));
      launchStartedAt = '2026-11-06T09:59:59.000Z';
      canUpgrade = true;
      lastAttempt = { ...attempt(), startedAt: '2026-11-05T10:00:00.000Z' };
      const view = await mount();
      fire.type(findAll(view.tree(), (h) => h.props.id === 'target-version')[0]!, '9.9.9');
      await view.flush();
      fire.click(stateButton(view, 'Start upgrade'));
      await view.flush();
      fire.click(findAll(view.tree(), (h) => h.tag === 'button' && textOf(h) === 'Upgrade')[0]!);
      for (let i = 0; i < 5; i++) await view.flush();
      expect(textOf(view.tree())).toContain('running as container');
      expect(alerts(view)).toHaveLength(0);
      lastAttempt = attempt(status);
      vi.advanceTimersByTime(5000);
      for (let i = 0; i < 5; i++) await view.flush();
      expect(textOf(view.tree())).not.toContain('running as container');
      expect(alerts(view)).toHaveLength(1);
    },
  );
});

describe('upgrade timestamp display', () => {
  it('shortTime displays offset instants in the browser timezone for both history columns', async () => {
    runs = [
      {
        ...upgradeRun('done'),
        started_at: '2026-11-06T11:00:00.123456+01:00',
        ended_at: '2026-11-06T05:05:00.123456-05:00',
      },
    ];
    const text = textOf((await mount()).tree());
    expect(text).toContain(new Date('2026-11-06T10:00:00.123Z').toLocaleString());
    expect(text).toContain(new Date('2026-11-06T10:05:00.123Z').toLocaleString());
  });

  it('refuses zone-less timestamps in History shortTime and attempt comparisons', async () => {
    const zoneless = '2026-11-06 10:00:00.123456';
    runs = [{ ...upgradeRun('done'), started_at: zoneless, ended_at: zoneless }];
    lastAttempt = { status: 'refused', startedAt: zoneless, error: 'reason', toVersion: '9.9.9' };
    const view = await mount();
    expect(textOf(view.tree())).not.toContain(new Date(zoneless).toLocaleString());
    expect(findAll(view.tree(), (h) => h.props.role === 'alert')).toHaveLength(0);
  });
});

it.each(['running', 'done', 'rolled_back'])(
  'keeps the launch container and outage explanation after a newer %s run appears',
  async (status) => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-11-06T09:59:59.000Z'));
    launchStartedAt = '2026-11-06T09:59:59.000Z';
    canUpgrade = true;
    const view = await mount();
    fire.type(findAll(view.tree(), (h) => h.props.id === 'target-version')[0]!, '9.9.9');
    await view.flush();
    fire.click(stateButton(view, 'Start upgrade'));
    await view.flush();
    fire.click(findAll(view.tree(), (h) => h.tag === 'button' && textOf(h) === 'Upgrade')[0]!);
    for (let i = 0; i < 5; i++) await view.flush();
    runs = [{ ...upgradeRun(status), started_at: '2026-11-06T10:00:00.000Z' }];
    vi.advanceTimersByTime(5000);
    for (let i = 0; i < 5; i++) await view.flush();
    const text = textOf(view.tree());
    expect(text).toContain('running as container');
    expect(text).toContain('new-containe');
    expect(text).toContain('stop responding while the api is replaced');
    expect(text).toContain('docker logs');
  },
);
