// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TaskDetailPage from './page';
import { taskRow } from '../../../../../test/task-page-fixture';

const net = vi.hoisted(() => ({
  routeId: 't1',
  detail: {} as { task: Record<string, unknown>; steps: Record<string, unknown>[] },
  posts: [] as { path: string; body: Record<string, unknown> }[],
  // Renders per step row. Every card renders one StepTerminal, which is not memoised.
  renders: {} as Record<string, number>,
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: net.routeId }),
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));
// Module web parts are not built for unit tests.
vi.mock('@/generated/module-task-tabs', () => ({ moduleTaskTabLoaders: {} }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => {} }));
vi.mock('@/lib/use-cli-login', () => ({
  useCliLogin: () => ({ requireCliLogin: () => {}, closeCliLogin: () => {}, request: null }),
}));
vi.mock('@/components/terminal/StepTerminal', () => ({
  StepTerminal: ({ stepRowId }: { stepRowId: string }) => {
    net.renders[stepRowId] = (net.renders[stepRowId] ?? 0) + 1;
    return null;
  },
}));

const AT = '2026-10-15T09:00:00.000Z';

const stepRow = (n: number, over: Record<string, unknown> = {}) => ({
  id: `s${n}`,
  taskId: 't1',
  stepId: `step-${n}`,
  stepIndex: n,
  runSeq: n,
  round: 0,
  title: `Step ${n}`,
  status: 'done',
  usesCli: false,
  detectOutput: { found: [1, 2] },
  formSchema: null,
  formValues: null,
  output: { nested: { ok: true } },
  statusMessage: null,
  errorMessage: null,
  startedAt: AT,
  endedAt: AT,
  waitingStartedAt: null,
  idleMs: 0,
  userActiveMs: 0,
  carriedUserActiveMs: 0,
  carriedWorkMs: 0,
  iterationCount: 0,
  cliInvocationCount: 1,
  cliRoles: null,
  createdAt: AT,
  updatedAt: AT,
  ...over,
});

async function fakeFetch(input: unknown, init?: { method?: string; body?: string }) {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (init?.method === 'POST') {
    net.posts.push({ path, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
  }
  // Another task's detail never arrives, which keeps the page between the two tasks.
  if (path === '/tasks/t2') return new Promise<Response>(() => {});
  const body =
    path === '/tasks/t1'
      ? net.detail
      : { providers: [], events: [], claims: [], modules: [], snapshots: [] };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

let root: Root;
let container: HTMLDivElement;
let confirms: string[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fakeFetch);
  confirms = [];
  vi.stubGlobal('confirm', (text: string) => {
    confirms.push(text);
    return true;
  });
  Element.prototype.scrollIntoView = () => {};
  net.routeId = 't1';
  net.posts = [];
  net.renders = {};
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function mount(steps: Record<string, unknown>[], task: Record<string, unknown> = {}) {
  net.detail = { task: taskRow({ pausedAt: null, ...task }), steps };
  await act(async () => root.render(<TaskDetailPage />));
  await tick(100);
}

const card = (rowId: string): HTMLElement => {
  const el = container.querySelector<HTMLElement>(`[data-step-id="${rowId}"]`);
  if (!el) throw new Error(`no card ${rowId}`);
  return el;
};

async function press(rowId: string, label: string) {
  const button = [...card(rowId).querySelectorAll('button')].find((b) => b.textContent === label);
  if (!button) throw new Error(`card ${rowId} has no ${label} button`);
  await act(async () => button.click());
}

describe('task page: a poll re-renders only the cards whose data changed', () => {
  const restriction = { 'p-1': { code: 'unavailable', message: 'not here' } };

  it('two polls with equal data re-render no card', async () => {
    await mount([stepRow(1), stepRow(2), stepRow(3)], { cliProviderRestrictions: restriction });
    expect(Object.keys(net.renders).sort()).toEqual(['s1', 's2', 's3']);
    net.renders = {};
    await tick(2000);
    // The task row moving on must not reach the cards.
    net.detail.task.updatedAt = '2026-10-15T09:00:05.000Z';
    await tick(2000);
    expect(net.renders).toEqual({});
  });

  it('one changed row re-renders exactly that card', async () => {
    await mount([stepRow(1), stepRow(2), stepRow(3)], { cliProviderRestrictions: restriction });
    net.renders = {};
    net.detail.steps[1] = stepRow(2, { output: { nested: { ok: false } }, title: 'Changed' });
    await tick(2000);
    expect(Object.keys(net.renders)).toEqual(['s2']);
    expect(card('s2').textContent).toContain('Changed');
  });

  it('a running step keeps counting while its card does not re-render', async () => {
    vi.setSystemTime(new Date(AT));
    await mount([stepRow(1, { status: 'running', endedAt: null })]);
    await tick(2000);
    const before = card('s1').textContent;
    net.renders = {};
    await tick(5000);
    expect(net.renders).toEqual({});
    expect(card('s1').textContent).not.toBe(before);
  });

  it('an added and a removed row come through', async () => {
    await mount([stepRow(1), stepRow(2)]);
    net.detail.steps = [stepRow(2), stepRow(3)];
    await tick(2000);
    expect(container.querySelector('[data-step-id="s1"]')).toBeNull();
    expect(card('s3').textContent).toContain('Step 3');
  });
});

it('header Retry targets the latest failed round of the same step', async () => {
  const failed = stepRow(1, { status: 'failed' });
  await mount([failed, { ...failed, id: 's2', round: 1 }], {
    status: 'failed',
    currentStepId: failed.stepId,
    currentRound: 1,
  });

  const actions = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  await act(async () => actions.click());
  const retry = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === 'Retry',
  );
  await act(async () => retry!.click());
  expect(net.posts).toEqual([
    { path: '/tasks/t1/steps/step-1/action', body: { action: 'retry', round: 1 } },
  ]);
});

describe('task page: a card that did not re-render still acts on current data', () => {
  it('Retry counts the rows that arrived after the card last rendered', async () => {
    await mount([stepRow(1)]);
    net.detail.steps = [stepRow(1), stepRow(2)];
    // A later done row changes none of s1's own props.
    await tick(2000);
    await press('s1', 'Retry');
    expect(confirms).toEqual([
      'Retry this step? 1 downstream step(s) will also be reset and re-run.',
    ]);
  });

  it('Re-run business requirements targets the draft row as it is now', async () => {
    const draft = (round: number) =>
      stepRow(1, { stepId: '03b-business-requirements', round, title: 'Draft' });
    const review = stepRow(2, {
      stepId: '03c-business-requirements-review',
      status: 'failed',
      round: 1,
    });
    await mount([draft(0), review]);
    net.detail.steps = [draft(1), review];
    await tick(2000);
    await press('s2', 'Re-run business requirements');
    expect(net.posts).toEqual([
      {
        path: '/tasks/t1/steps/03b-business-requirements/action',
        body: { action: 'retry', round: 1 },
      },
    ]);
  });

  it('shows no card of the previous task while the next one loads', async () => {
    await mount([stepRow(1)]);
    card('s1');
    net.routeId = 't2';
    await act(async () => root.render(<TaskDetailPage />));
    await tick(100);
    expect(container.querySelector('[data-step-id]')).toBeNull();
  });
});

describe('task page: a step warning is markdown', () => {
  it('renders code spans and list items', async () => {
    await mount([stepRow(1, { warningMessage: 'Skipped `__init__.py`.\n\n- one\n- two' })]);
    expect([...card('s1').querySelectorAll('code')].map((el) => el.textContent)).toContain(
      '__init__.py',
    );
    expect(card('s1').querySelectorAll('li')).toHaveLength(2);
  });
});

describe('task page: a degraded note is markdown', () => {
  it('explains blockers in a saved DAG note and its expanded apply output', async () => {
    const reason = 'DAG_HOST_BLOCKED_BY:["A"]';
    const degradedNote = `Not delivered: \`B\` (\`${reason}\`).`;
    const output = { degradedNote, dropped: [{ issueKey: 'B', reason }] };
    await mount([stepRow(1, { stepId: '06c-dag-execute', degradedNote, output })]);
    expect(card('s1').textContent).toContain('blocked by issue A');
    await press('s1', 'Show output');
    expect(card('s1').textContent).not.toContain('DAG_HOST_BLOCKED_BY');
    expect(card('s1').textContent).toContain('"reason": "blocked by issue A"');
    expect(output.dropped[0]!.reason).toBe(reason);
  });

  it('keeps the rest of a saved report when a blocker list was cut short', async () => {
    const degradedNote =
      'Partial: `B` (`DAG_HOST_BLOCKED_BY:["A`); `C` (``DAG_HOST_BLOCKED_BY:["X`"]``).';
    await mount([stepRow(1, { stepId: '06c-dag-execute', degradedNote })]);
    expect(card('s1').textContent).toContain(
      'B (blocked by a prerequisite); C (blocked by issue X`)',
    );
  });

  it('keeps adjacent diagnoses in a saved DAG halt', async () => {
    const errorMessage = 'B: EACCES; DAG_HOST_BLOCKED_BY:["A"] | C: read-only file system';
    await mount([stepRow(1, { stepId: '06c-dag-execute', status: 'failed', errorMessage })]);
    expect(card('s1').textContent).toContain(
      'B: EACCES; blocked by issue A | C: read-only file system',
    );
  });

  it('renders code spans and list items', async () => {
    await mount([stepRow(1, { degradedNote: 'Skipped `__init__.py`.\n\n- one\n- two' })]);
    expect([...card('s1').querySelectorAll('code')].map((el) => el.textContent)).toContain(
      '__init__.py',
    );
    expect(card('s1').querySelectorAll('li')).toHaveLength(2);
  });
});
