// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { HostApi } from '@haive/web-kit/host';
import { StatsPage } from '../../../modules/statistics/src/web/stats-page';
import { MarkdownView } from '@/components/markdown/markdown-view';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('preset=7d&tab=quality'),
}));
vi.mock('@haive/web-kit/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
afterEach(cleanup);

const CHECKS = [
  'tests',
  'lint',
  'typecheck',
  'test_management',
  'validation',
  'browser',
  'review',
  'qa',
  'smoke',
];
const counts = (n: number) => ({
  passed: n + 1,
  failed: n + 2,
  accepted_risk: n + 3,
  stale: n + 4,
  not_run: n + 5,
  none: n + 6,
});

/** The route's answer; check i's counts are distinct so a swapped column or row shows. */
const answer = (stamped: number, unstamped: number) => ({
  range: { from: 'a', to: 'b', timeZone: 'UTC' },
  totals: {
    findings: 0,
    blocking: 0,
    recurring: 0,
    tasksWithFindings: 0,
    recurringRatio: { ratio: null, n: 0, sufficient: false },
  },
  bySeverity: [],
  byDisposition: [],
  byDimension: [],
  byReviewer: [],
  caveat: 'caveat',
  verification: {
    stamped,
    unstamped,
    checks: CHECKS.map((check, i) => ({ check, counts: counts(stamped ? i * 10 : 0) })),
  },
});

function show(quality: unknown) {
  const get = vi.fn(async (path: string): Promise<unknown> => {
    if (path === '/user-settings/ui-prefs') return { settingsJson: '{}' };
    if (path === '/repos') return { repositories: [] };
    if (path.includes('/settings/')) return { values: {} };
    if (path.includes('/quality')) return quality;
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

const figure = (label: string) => screen.getByText(label).nextElementSibling?.textContent;

it('shows both figures and one row per check with the columns in order', async () => {
  show(answer(7, 3));
  await screen.findByText('Commit verification');
  expect(figure('Commits with a stamp')).toBe('7');
  expect(figure('Commits without a stamp')).toBe('3');
  expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
    'Check',
    'Passed',
    'Failed',
    'Accepted risk',
    'Stale',
    'Not run',
    'None',
  ]);
  const cells = (label: string) =>
    Array.from(screen.getByText(label).closest('tr')!.children).map((td) => td.textContent);
  expect(screen.getAllByRole('row')).toHaveLength(10);
  expect(cells('tests')).toEqual(['tests', '1', '2', '3', '4', '5', '6']);
  expect(cells('test management')).toEqual(['test management', '31', '32', '33', '34', '35', '36']);
});

it('shows the figures without a table when no commit has a stamp', async () => {
  show(answer(0, 4));
  await screen.findByText('Commit verification');
  expect(figure('Commits without a stamp')).toBe('4');
  expect(
    screen.getByText('Commits without a stamp predate the feature or could not be stamped.'),
  ).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});

it('says there are no commits when both numbers are zero', async () => {
  show(answer(0, 0));
  await screen.findByText('No commits in this window.');
  expect(screen.queryByText('Commits with a stamp')).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
});

it('shows the card below the empty findings card when there are no findings', async () => {
  show(answer(2, 1));
  await screen.findByText('No review findings were recorded in this window.');
  expect(screen.getByText('Commit verification')).toBeTruthy();
  expect(figure('Commits with a stamp')).toBe('2');
});
