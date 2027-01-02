// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { HostApi } from '@haive/web-kit/host';
import { StatsPage } from '../../../modules/statistics/src/web/stats-page';
import { MarkdownView } from '@/components/markdown/markdown-view';

const h = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock('@haive/web-kit/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
afterEach(cleanup);

const capped = { rows: [], count: 0, truncated: false };
const cases = [
  {
    tab: 'reliability',
    endpoint: 'reliability',
    loaded: 'No provider failures recorded.',
    data: { invocations: {}, fatalClasses: [], steps: { topFailing: [] }, events: {} },
  },
  {
    tab: 'quality',
    endpoint: 'quality',
    loaded: 'No review findings were recorded in this window.',
    data: {
      totals: { findings: 0 },
      caveat: '',
      verification: { stamped: 0, unstamped: 0, checks: [] },
      gateObserved: { decisions: 0, skipped: 0, signals: [], latest: [] },
    },
  },
  {
    tab: 'estimates',
    endpoint: 'estimates',
    loaded: 'No completed task in this window carries an AI estimate.',
    data: { summary: { taskCount: 0 } },
  },
  {
    tab: 'plan',
    endpoint: 'plan',
    loaded: 'No plan nodes for this scope.',
    data: { totals: { nodes: 0 } },
  },
  {
    tab: 'time',
    endpoint: 'tasks',
    loaded: 'No agent ran for any task in this window.',
    data: { taskCount: 0 },
  },
  {
    tab: 'steps',
    endpoint: 'steps',
    loaded: 'Models that answered',
    data: { rows: [], models: [], throughput: [] },
  },
  {
    tab: 'tools',
    endpoint: 'tool-usage',
    loaded: 'Coverage',
    data: {
      coverage: { byProvider: [], assignedRecordedSince: null },
      personas: { assigned: capped, read: capped },
      skills: { invoked: capped, read: capped },
      mcp: { servers: capped, tools: capped },
      subagents: capped,
      nativeTools: capped,
      unused: null,
    },
  },
] as const;
function fakeApi(endpoint: string, load: (path: string, call: number) => Promise<unknown>) {
  const sent: string[] = [];
  const get = vi.fn(async (path: string): Promise<unknown> => {
    if (path === '/user-settings/ui-prefs') return { settingsJson: '{}' };
    if (path === '/repos') return { repositories: [] };
    if (path.includes('/settings/')) return { values: {} };
    if (path.startsWith('/m/statistics/summary?'))
      return {
        time: { agentMs: 0, busyMs: 0, workMs: 0, idleMs: 0, userActiveMs: 0, planActiveMs: null },
        tasks: {},
        spend: { abandonedNotionalUsd: 0, abandonedRealUsd: 0 },
      };
    if (path.startsWith(`/m/statistics/${endpoint}?`)) {
      sent.push(path);
      return load(path, sent.length);
    }
    return null;
  });
  return { api: { get } as unknown as HostApi, sent };
}
const page = (api: HostApi) => (
  <StatsPage moduleId="statistics" path={[]} api={api} MarkdownView={MarkdownView} />
);
const failed = () => screen.findByText(/could not be loaded/i);

it.each(cases)(
  '$tab shows failure, retries the same request and renders data',
  async ({ tab, endpoint, data, loaded }) => {
    h.search = `preset=7d&tab=${tab}`;
    const { api, sent } = fakeApi(endpoint, async (_, call) => {
      if (call === 1) throw Error('failed');
      return data;
    });
    render(page(api));
    await failed();
    expect(sent).toHaveLength(1);
    // Quality's independent change-size card can still be loading.
    expect(screen.queryAllByText('Loading...')).toHaveLength(tab === 'quality' ? 1 : 0);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText(loaded);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  },
);

it.each(cases)(
  '$tab reloads after a filter change without Retry and does not loop on navigation',
  async ({ tab, endpoint, data, loaded }) => {
    const search = `preset=7d&tab=${tab}`;
    h.search = search;
    let release!: (value: unknown) => void;
    const { api, sent } = fakeApi(endpoint, async (_, call) => {
      if (call === 1) throw Error('failed');
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const view = render(page(api));
    await failed();
    h.search = 'preset=7d&tab=report';
    view.rerender(page(api));
    h.search = search;
    view.rerender(page(api));
    await failed();
    expect(sent).toHaveLength(1);
    h.search += '&taskClass=work';
    view.rerender(page(api));
    await waitFor(() => expect(sent).toHaveLength(2));
    // The old failure must not show under the new filters while their answer is pending.
    expect(screen.queryByText(/could not be loaded/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryAllByText('Loading...').length).toBeGreaterThan(0);
    await act(async () => release(data));
    await screen.findByText(loaded);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  },
);

it('keeps a failed tab failed after another tab fails, and sends nothing on return', async () => {
  const failing = ['reliability', 'plan'];
  const sent: string[] = [];
  const { api: inner } = fakeApi('none', async () => null);
  const innerGet = inner.get as (path: string) => Promise<unknown>;
  const api = {
    get: vi.fn(async (path: string) => {
      if (failing.some((e) => path.startsWith(`/m/statistics/${e}?`))) {
        sent.push(path);
        throw Error('failed');
      }
      return innerGet(path);
    }),
  } as unknown as HostApi;
  h.search = 'preset=7d&tab=reliability';
  const view = render(page(api));
  await failed();
  h.search = 'preset=7d&tab=plan';
  view.rerender(page(api));
  await waitFor(() => expect(sent).toHaveLength(2));
  await failed();
  h.search = 'preset=7d&tab=reliability';
  view.rerender(page(api));
  await failed();
  expect(sent).toHaveLength(2);
  expect(sent.filter((p) => p.startsWith('/m/statistics/reliability?'))).toHaveLength(1);
});

for (const how of ['resolve', 'reject'] as const) {
  for (const newer of ['success', 'failure'] as const) {
    it.each(cases)(
      `$tab drops late ${how} after a retry and newer ${newer}`,
      async ({ tab, endpoint, data, loaded }) => {
        h.search = `preset=7d&tab=${tab}`;
        let late!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
        const { api, sent } = fakeApi(endpoint, async (_, call) => {
          if (call === 1 || (call === 3 && newer === 'failure')) throw Error('failed');
          if (call === 2)
            return new Promise((resolve, reject) => {
              late = { resolve, reject };
            });
          return data;
        });
        const view = render(page(api));
        await failed();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(late).toBeDefined());
        h.search += '&taskClass=work';
        view.rerender(page(api));
        if (newer === 'success') await screen.findByText(loaded);
        else await failed();
        await act(async () => {
          if (how === 'resolve') late.resolve(newer === 'success' ? null : data);
          else late.reject(Error('late'));
        });
        if (newer === 'success') {
          expect(screen.getByText(loaded)).toBeTruthy();
          expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
        } else {
          expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
          expect(screen.queryByText(loaded)).toBeNull();
          fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
          await screen.findByText(loaded);
        }
        expect(sent).toHaveLength(newer === 'success' ? 3 : 4);
      },
    );
  }
}
