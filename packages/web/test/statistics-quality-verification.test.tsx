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

const gate = (
  decisions: number,
  skipped: number,
  perSignal: [number, number][] = [
    [0, 0],
    [0, 0],
  ],
  latest: unknown[] = [],
) => ({
  decisions,
  skipped,
  signals: ['checkTamper', 'staleCheck'].map((signal, i) => ({
    signal,
    decisions: perSignal[i]![0],
    tasks: perSignal[i]![1],
  })),
  latest,
});

/** The route's answer; check i's counts are distinct so a swapped column or row shows. */
const answer = (stamped: number, unstamped: number, gateObserved = gate(0, 0)) => ({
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
  gateObserved,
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

const EMPTY =
  'No observed signals in this window. Counts appear only while a signal is set to observe (Admin > Workflow).';
const cellRows = (header: string) =>
  Array.from(
    screen
      .getByRole('columnheader', { name: header })
      .closest('table')!
      .querySelectorAll('tbody tr'),
  ).map((tr) => Array.from(tr.children).map((td) => td.textContent));

it('shows the observed counts per signal and the latest approvals', async () => {
  const newer = '2026-11-09T10:00:00.000Z';
  const older = '2026-11-05T10:00:00.000Z';
  show(
    answer(
      0,
      0,
      gate(
        9,
        0,
        [
          [4, 3],
          [7, 5],
        ],
        [
          { taskId: 't-1', title: 'first task', createdAt: newer, signals: ['staleCheck'] },
          {
            taskId: 't-2',
            title: 'second task',
            createdAt: older,
            signals: ['checkTamper', 'staleCheck'],
          },
        ],
      ),
    ),
  );
  await screen.findByText('Observed gate signals');
  expect(figure('Approvals with a standing signal')).toBe('9');
  expect(cellRows('Signal')).toEqual([
    ['Check tamper flags', '4', '3'],
    ['Stale checks', '7', '5'],
  ]);
  expect(cellRows('Signals')).toEqual([
    ['first task', new Date(newer).toLocaleString(), 'Stale checks'],
    ['second task', new Date(older).toLocaleString(), 'Check tamper flags, Stale checks'],
  ]);
  expect(screen.getByRole('link', { name: 'second task' }).getAttribute('href')).toBe('/tasks/t-2');
  expect(screen.queryByText(EMPTY)).toBeNull();
  expect(screen.queryByText(/could not be read/)).toBeNull();
});

it('says there are no observed signals, with no table', async () => {
  show(answer(0, 0));
  await screen.findByText(EMPTY);
  expect(screen.queryByText('Approvals with a standing signal')).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByText(/could not be read/)).toBeNull();
});

it.each([0, 2])('says how many were not counted with %i counted approvals', async (decisions) => {
  show(answer(0, 0, gate(decisions, 6)));
  await screen.findByText('6 stored observations could not be read and are not counted.');
});

it('names one unread observation in the singular', async () => {
  show(answer(0, 0, gate(1, 1)));
  await screen.findByText('1 stored observation could not be read and is not counted.');
});

it('shows the observed card when there are no findings', async () => {
  show(answer(0, 0));
  await screen.findByText('No review findings were recorded in this window.');
  expect(screen.getByText('Observed gate signals')).toBeTruthy();
});

it('shows task outcomes beside verification when enabled, even without findings', async () => {
  show(answer(0, 0));
  await screen.findByText('Commit verification');
  expect(screen.queryByText('Task outcomes')).toBeNull();
  cleanup();
  show({ ...answer(0, 0), outcomes: { merged: 7, closedUnmerged: 3, reverted: 1 } });
  await screen.findByText('Task outcomes');
  const tile = (name: string) =>
    screen.getByText(name).parentElement?.nextElementSibling?.textContent;
  expect(tile('PRs merged')).toBe('7');
  expect(tile('PRs closed unmerged')).toBe('3');
  expect(tile('Changes reverted')).toBe('1');
});
