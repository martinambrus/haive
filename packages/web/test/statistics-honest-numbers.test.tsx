// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { HostApi } from '@haive/web-kit/host';
import { StatsPage } from '../../../modules/statistics/src/web/stats-page';
import { MarkdownView } from '@/components/markdown/markdown-view';
import EstimatesPage from '@/app/(app)/repos/[id]/estimates/page';

const h = vi.hoisted(() => ({ search: '', accuracy: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
  useParams: () => ({ id: 'repo1' }),
}));
vi.mock('@haive/web-kit/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('@/lib/api-client', () => ({ getEstimationAccuracy: h.accuracy }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
afterEach(cleanup);

const summary = (taskCount: number) => ({
  taskCount,
  medianAbsErrorPct: 9.09,
  medianBiasFactor: 3,
  underestimateCount: taskCount,
  overestimateCount: 0,
});

function showStats(tab: string, answer: unknown) {
  h.search = `preset=7d&tab=${tab}`;
  const get = vi.fn(async (path: string): Promise<unknown> => {
    if (path === '/user-settings/ui-prefs') return { settingsJson: '{}' };
    if (path === '/repos') return { repositories: [] };
    if (path.includes('/settings/')) return { values: {} };
    if (path.includes(`/${tab}`)) return answer;
    return null;
  });
  render(
    <StatsPage
      moduleId="statistics"
      path={[]}
      api={{ get } as unknown as HostApi}
      MarkdownView={MarkdownView}
    />,
  );
}

const pages = [
  {
    page: 'statistics',
    bias: 'Bias',
    show: (n: number) => showStats('estimates', { summary: summary(n), rows: [] }),
  },
  {
    page: 'repository estimates',
    bias: 'Median bias',
    show: (n: number) => {
      h.accuracy.mockResolvedValue({ summary: summary(n), rows: [] });
      render(<EstimatesPage />);
    },
  },
];

it.each(pages)('$page greys each median of four and names its count', async ({ bias, show }) => {
  show(4);
  await screen.findByText('Median error');
  expect(screen.getByText(bias)).toBeTruthy();
  expect(screen.getByText('9%').className).toContain('text-neutral-400');
  expect(screen.getByText('3.00×').className).toContain('text-neutral-400');
  expect(screen.getAllByText(/n=4/)).toHaveLength(2);
  expect(screen.queryByText('too few')).toBeNull();
});

it.each(pages)('$page does not grey a median of five', async ({ show }) => {
  show(5);
  await screen.findByText('Median error');
  expect(screen.getByText('9%').className).toContain('text-neutral-100');
  expect(screen.getByText('3.00×').className).toContain('text-neutral-100');
  expect(screen.getAllByText(/n=5/)).toHaveLength(2);
});

it('says on both cross-model tables that they are unpaired', async () => {
  showStats('steps', {
    rows: [],
    models: [],
    throughput: [],
    topFailing: [],
    stepCount: 0,
    truncated: false,
  });
  await screen.findByText('Models that answered');
  const notes = screen.getAllByText(/Unpaired: each model got different tasks\./);
  expect(notes.map((n) => n.previousElementSibling?.textContent)).toEqual([
    'Models that answered',
    'Throughput',
  ]);
});
