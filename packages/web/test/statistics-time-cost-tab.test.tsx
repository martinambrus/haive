// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { HostApi } from '@haive/web-kit/host';
import { StatsPage } from '../../../modules/statistics/src/web/stats-page';
import { TimeCostReport } from '../../../modules/statistics/src/web/components/time-cost-report';
import { buildTimeCostReport } from '@haive/shared/stats';
import { MarkdownView } from '@/components/markdown/markdown-view';

const h = vi.hoisted(() => ({ search: 'preset=7d&tab=plan', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: h.replace }),
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock('@haive/web-kit/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('next/dynamic', () => ({
  default: () => (props: { report?: { marker: string } }) =>
    props.report ? <div data-testid="report">{props.report.marker}</div> : null,
}));
afterEach(() => {
  cleanup();
  h.search = 'preset=7d&tab=plan';
  h.replace.mockReset();
});

it('discloses the idle-reading, iframe and historical limits through the host markdown renderer', () => {
  const report = buildTimeCostReport({ tasks: [], steps: [], events: [], invocations: [] });
  render(
    <TimeCostReport
      MarkdownView={MarkdownView}
      report={{
        ...report,
        rows: [],
        excludedLegacyInvocations: 0,
        scope: { providerIgnored: false },
        costDisplay: { currency: 'USD', usdPerUnit: 1, rateDate: null, approximate: false },
      }}
    />,
  );
  const note = screen.getByRole('heading', { name: 'What these figures cover' }).parentElement!;
  const body = note.querySelector('.haive-md')!;
  expect(body).not.toBeNull();
  expect(body.textContent).toContain('estimated reading allowance of 1–5 minutes');
  expect(body.textContent).toContain('idle reading beyond that allowance is not counted');
  expect(body.textContent).toContain(
    'Focus in an embedded iframe, such as the IDE, can extend an unexpired allowance to 15 minutes without restarting its clock',
  );
  expect(body.textContent).toContain(
    'Input inside a cross-origin iframe does not renew that allowance, so longer editing can be undercounted',
  );
  expect(body.textContent).toContain(
    'Human active figures recorded before idle detection was introduced are not directly comparable with later figures',
  );
  expect(body.textContent).toContain('historical totals have not been recalculated');
  expect(body.textContent).toContain('Task cards show recovered CLIs by name');
});

it('shows durable recording coverage, suite totals and incomplete checks alongside historical dashes', () => {
  const report = buildTimeCostReport({
    tasks: ['new', 'old'].map((taskId) => ({ taskId, completedAt: new Date(3000) })),
    steps: [],
    events: [],
    invocations: [],
    recordingStartedAt: '2026-11-14T00:00:00.000Z',
    checkRuns: [
      {
        taskId: 'new',
        slot: 'test',
        outcome: 'passed',
        startedAt: new Date(0),
        endedAt: new Date(2000),
      },
      {
        taskId: 'new',
        slot: 'test',
        outcome: 'interrupted',
        startedAt: new Date(2000),
        endedAt: new Date(3000),
      },
    ],
  });
  render(
    <TimeCostReport
      MarkdownView={MarkdownView}
      report={{
        ...report,
        rows: report.rows.map((r) => ({ ...r, title: r.taskId, repository: null })),
        excludedLegacyInvocations: 0,
        scope: { providerIgnored: false },
        costDisplay: { currency: 'USD', usdPerUnit: 1, rateDate: null, approximate: false },
      }}
    />,
  );
  expect(screen.getAllByText('Test suite runs')).toHaveLength(2);
  expect(screen.getAllByText('1 run · 2s · incomplete')).toHaveLength(2);
  expect(screen.getByText(/Recording began 2026-11-14/)).toBeTruthy();
  expect(
    screen.getByText(
      /Pass share:.*Suite time can include agent-slot wait and the 08b post-failure enumerate probe/,
    ),
  ).toBeTruthy();
  expect(screen.getAllByText(/Pass share: n=1.*1 incomplete/)).toHaveLength(2);
  const oldRow = screen.getByRole('link', { name: 'old' }).closest('tr');
  expect(oldRow?.children[3]?.textContent).toBe('—');
  expect(oldRow?.children[3]?.hasAttribute('title')).toBe(false);
});

it('shows absent task timing as unmeasured even though summary reconciliation totals are zero', () => {
  const report = buildTimeCostReport({
    recordingStartedAt: '2026-11-14T00:00:00.000Z',
    tasks: [{ taskId: 't', completedAt: new Date(1000) }],
    steps: [],
    events: [],
    invocations: [],
  });
  render(
    <TimeCostReport
      MarkdownView={MarkdownView}
      report={{
        ...report,
        rows: report.rows.map((r) => ({ ...r, title: 'Historical task', repository: null })),
        excludedLegacyInvocations: 0,
        scope: { providerIgnored: false },
        costDisplay: { currency: 'USD', usdPerUnit: 1, rateDate: null, approximate: false },
      }}
    />,
  );
  expect(screen.getAllByText('Workflow work')[0]!.nextElementSibling?.textContent).toBe('—');
  expect(screen.getAllByText('Human active')[0]!.nextElementSibling?.textContent).toBe('—');
  expect(screen.getAllByText('Billed')[0]!.nextElementSibling?.textContent).toBe('—');
  expect(screen.getByText(/Recording began/).textContent).toBe('Recording began 2026-11-14 (UTC)');
  const row = screen.getByRole('link', { name: 'Historical task' }).closest('tr');
  expect(row?.children[3]?.textContent).toBe('—');
});

it('loads only when opened, carries the filters and rejects an old window response', async () => {
  let finishOld!: (value: unknown) => void;
  const get = vi.fn(async (path: string): Promise<unknown> => {
    if (path === '/user-settings/ui-prefs') return { settingsJson: '{}' };
    if (path === '/repos') return { repositories: [] };
    if (path.includes('/settings/')) return { values: {} };
    if (path.includes('/time-cost'))
      return path.includes('repositoryId=repo2')
        ? { marker: 'new window' }
        : new Promise((resolve) => {
            finishOld = resolve;
          });
    return null;
  });
  const api = { get } as unknown as HostApi;
  const view = render(
    <StatsPage moduleId="statistics" path={[]} api={api} MarkdownView={MarkdownView} />,
  );
  await waitFor(() =>
    expect(get.mock.calls.some(([path]) => path.includes('/summary'))).toBe(true),
  );
  expect(get.mock.calls.some(([path]) => path.includes('/time-cost'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Time & cost report' }));
  expect(h.replace.mock.calls[0]?.[0]).toContain('tab=report');
  h.search = 'preset=7d&tab=report';
  view.rerender(
    <StatsPage moduleId="statistics" path={[]} api={api} MarkdownView={MarkdownView} />,
  );
  await waitFor(() => expect(finishOld).toBeTypeOf('function'));
  h.search += '&repositoryId=repo2';
  view.rerender(
    <StatsPage moduleId="statistics" path={[]} api={api} MarkdownView={MarkdownView} />,
  );
  await waitFor(() => expect(screen.getByTestId('report').textContent).toBe('new window'));
  finishOld({ marker: 'old window' });
  await waitFor(() => expect(screen.getByTestId('report').textContent).toBe('new window'));
});

it('renders aggregate command coverage and preserves each mixed-population row label', () => {
  const report = buildTimeCostReport({
    tasks: ['ran', 'not_run', 'unrecorded'].map((taskId) => ({
      taskId,
      completedAt: new Date(1000),
    })),
    steps: [true, false, undefined].map((ran, i) => ({
      id: String(i),
      taskId: ['ran', 'not_run', 'unrecorded'][i]!,
      stepId: '08-phase-5-verify',
      status: 'done',
      startedAt: new Date(0),
      endedAt: new Date(1000),
      idleMs: 0,
      userActiveMs: 0,
      waitingStartedAt: null,
      output: { test: { ran } },
    })),
    events: [],
    invocations: [],
  });
  render(
    <TimeCostReport
      MarkdownView={MarkdownView}
      report={{
        ...report,
        rows: report.rows.map((r) => ({ ...r, title: r.taskId, repository: null })),
        excludedLegacyInvocations: 0,
        scope: { providerIgnored: false },
        costDisplay: { currency: 'USD', usdPerUnit: 1, rateDate: null, approximate: false },
      }}
    />,
  );
  expect(
    screen.getByText('1 of 3 tasks ran a test command · 1 not run · 1 execution not recorded'),
  ).toBeTruthy();
  for (const label of ['command ran', 'not run', 'execution not recorded'])
    expect(screen.getByText('1s · ' + label)).toBeTruthy();
});

it('caches a loaded report across tab reopens and lazily reloads changed windows and facets', async () => {
  h.search = 'preset=7d&tab=report';
  let reportCalls = 0;
  const get = vi.fn(async (path: string): Promise<unknown> => {
    if (path === '/user-settings/ui-prefs') return { settingsJson: '{}' };
    if (path === '/repos') return { repositories: [] };
    if (path.includes('/settings/')) return { values: {} };
    if (path.includes('/time-cost')) return { marker: String(++reportCalls) };
    return null;
  });
  const api = { get } as unknown as HostApi;
  const view = render(
    <StatsPage moduleId="statistics" path={[]} api={api} MarkdownView={MarkdownView} />,
  );
  await waitFor(() => expect(screen.getByTestId('report').textContent).toBe('1'));

  const visit = async (search: string) => {
    h.search = search;
    await act(async () => {
      view.rerender(
        <StatsPage moduleId="statistics" path={[]} api={api} MarkdownView={MarkdownView} />,
      );
    });
  };
  await visit('preset=7d&tab=plan');
  await visit('preset=7d&tab=report');
  expect(reportCalls).toBe(1);
  expect(screen.getByTestId('report').textContent).toBe('1');

  await visit('preset=30d&tab=plan');
  expect(reportCalls).toBe(1);
  await visit('preset=30d&tab=report');
  await waitFor(() => expect(screen.getByTestId('report').textContent).toBe('2'));
  await visit('preset=30d&tab=report&repositoryId=repo2&taskClass=work');
  await waitFor(() => expect(screen.getByTestId('report').textContent).toBe('3'));
  expect(get.mock.calls.filter(([path]) => path.includes('/time-cost'))).toHaveLength(3);
});
