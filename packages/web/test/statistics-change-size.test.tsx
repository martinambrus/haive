// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HostApi } from '@haive/web-kit/host';
import { buildDeliveredChangeSizes } from '@haive/shared/stats';
import { StatsPage } from '../../../modules/statistics/src/web/stats-page';
import { DeliveredChangeSize } from '../../../modules/statistics/src/web/components/delivered-change-size';
import { MarkdownView } from '@/components/markdown/markdown-view';

const h = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock('@haive/web-kit/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
beforeEach(() => {
  h.search = 'preset=7d&tab=quality';
});
afterEach(cleanup);

const empty = () => ({
  range: { from: 'a', to: 'b', timeZone: 'UTC' },
  ...buildDeliveredChangeSizes([], { fromMs: 0, toMs: 1 }),
});
type Report = ReturnType<typeof empty>;
type Row = Report['panels'][number]['rows'][number];
const row = (overrides: Partial<Row> = {}): Row => ({
  attribution: 'pure',
  cliName: 'codex',
  served: 'model',
  medianNet: 0,
  medianChurn: 20,
  n: 3,
  medianFixRounds: null,
  fixRoundsN: 0,
  lowSample: true,
  ...overrides,
});
const answer = (rows = [row()]): Report => ({
  ...empty(),
  panels: [
    {
      language: 'typescript',
      counterVersion: 1,
      runtimeVersion: '1',
      grammarPackageVersion: '2',
      excluded: {},
      rows,
    },
  ],
});
const card = (report: Report) => (
  <DeliveredChangeSize
    report={report}
    failed={false}
    onRetry={vi.fn()}
    MarkdownView={MarkdownView}
  />
);

it('renders an empty population and the unpaired label without inventing size zero', () => {
  render(card(empty()));
  expect(screen.getByText('No measured deliveries in this window.')).toBeTruthy();
  expect(screen.getByText('Unpaired: different tasks')).toBeTruthy();
  expect(screen.queryByText(/median net 0/)).toBeNull();
  expect(document.body.textContent).not.toMatch(/best/i);
});
it('shows unknown and excluded populations as counts and discloses overlapping attribution', () => {
  const report = empty();
  report.excluded.missing_measurement = 4;
  report.excluded.partial = 2;
  report.excluded.not_recorded = 3;
  report.excludedRecords.legacy = 7;
  report.excludedPanels = [
    {
      language: 'php',
      counterVersion: null,
      runtimeVersion: null,
      grammarPackageVersion: null,
      excluded: { missing_measurement: 4 },
    },
  ];
  render(card(report));
  expect(screen.getByText(/Excluded tasks:.*partial: 2.*missing measurement: 4/)).toBeTruthy();
  expect(screen.getByText(/Attribution counts.*not recorded: 3/)).toBeTruthy();
  expect(screen.getByText(/All-history records.*legacy: 7/)).toBeTruthy();
  expect(screen.getByText(/php.*counter unknown.*runtime unknown.*grammar unknown/)).toBeTruthy();
  expect(screen.queryByText(/median churn 0/)).toBeNull();
});
it('shows tasks with files outside the measured languages apart from the excluded tasks', () => {
  const report = empty();
  report.excluded.outside_measured_languages = 5;
  report.excluded.partial = 1;
  render(card(report));
  expect(screen.getByText(/Excluded tasks: partial: 1\./)).toBeTruthy();
  expect(
    screen.getByText(
      /no measured language \(informational; such a task may also be in the numeric rows or in the excluded counts\): 5/,
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/still count/)).toBeNull();
  expect(screen.queryByText(/Panel exclusion counts/)).toBeNull();
});
it('renders a row with enough samples unmuted and without the low-sample label', () => {
  const { container } = render(card(answer([row({ served: 'big', n: 7, lowSample: false })])));
  const item = container.querySelector('li')!;
  expect(item.className).toContain('text-neutral-200');
  expect(item.className).not.toContain('text-neutral-400');
  expect(screen.queryByText(/Low sample \(n/)).toBeNull();
});
it('keeps zero net valid, negative net signed, and every row beside its samples and fix rounds', () => {
  const { container } = render(
    card(
      answer([
        row(),
        row({
          served: 'negative',
          medianNet: -9,
          medianChurn: 10,
          medianFixRounds: 0,
          fixRoundsN: 2,
        }),
      ]),
    ),
  );
  const rows = screen.getAllByRole('listitem');
  expect(rows[0]!.textContent).toContain('median net 0');
  expect(rows[0]!.textContent).toContain('n=3 task-language observations');
  expect(rows[0]!.textContent).toContain('median fix rounds unknown (n=0)');
  expect(rows[0]!.className).toContain('text-neutral-400');
  expect(rows[0]!.textContent).toContain('Low sample');
  expect(rows[1]!.textContent).toContain('median net -9');
  expect(rows[1]!.textContent).toContain('median fix rounds 0 (n=2)');
  expect(
    Array.from(container.querySelectorAll<HTMLElement>('[style]')).map((el) => el.style.width),
  ).toEqual(['100%', '50%']);
});
it('renders absent numeric evidence as unknown without drawing a zero bar', () => {
  const { container } = render(card(answer([row({ medianNet: null, medianChurn: null })])));
  expect(screen.getByText(/median churn unknown · median net unknown/)).toBeTruthy();
  expect(container.querySelector('[style]')).toBeNull();
});
it('keeps attribution rows distinct and positive net explicit', () => {
  render(
    card(
      answer([
        row({ attribution: 'mixed', cliName: null, served: null }),
        row({ attribution: 'not_recorded', served: null }),
        row({ attribution: 'unclassified', cliName: null, served: null }),
        row({ served: 'positive', medianNet: 8 }),
      ]),
    ),
  );
  for (const label of ['Mixed authors', 'Not recorded', 'Unclassified authors'])
    expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByText(/median net \+8/)).toBeTruthy();
});
it('partitions language and all versions without merging', () => {
  const report = answer();
  report.panels.push(
    { ...report.panels[0]!, language: 'php' },
    { ...report.panels[0]!, runtimeVersion: '3' },
    { ...report.panels[0]!, grammarPackageVersion: '4' },
    { ...report.panels[0]!, counterVersion: 2 },
  );
  render(card(report));
  expect(screen.getAllByRole('list')).toHaveLength(5);
  expect(screen.getAllByText(/n=3 task-language observations/)).toHaveLength(5);
});
it('ranks churn with stable ties, wraps long labels, and discloses the row cap', () => {
  const long = 'a'.repeat(200);
  const rows = Array.from({ length: 14 }, (_, i) =>
    row({ served: i === 0 ? long : `model-${i}`, medianChurn: i === 13 ? 100 : 20 }),
  );
  render(card(answer(rows)));
  const shown = screen.getAllByRole('listitem');
  expect(shown).toHaveLength(12);
  expect(shown[0]!.textContent).toContain('model-13');
  expect(shown[1]!.textContent).toContain(long);
  expect(screen.getByTitle(`codex × ${long}`).className).toContain('break-all');
  expect(screen.getByText('+2 more rows not shown (12 of 14).')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/best/i);
});

const quality = {
  totals: { findings: 0 },
  caveat: '',
  verification: { stamped: 0, unstamped: 0, checks: [] },
  gateObserved: { decisions: 0, skipped: 0, signals: [], latest: [] },
};
function fakeApi(load: (path: string, call: number) => Promise<unknown>) {
  const sent: string[] = [];
  const get = vi.fn(async (path: string): Promise<unknown> => {
    if (path === '/user-settings/ui-prefs') return { settingsJson: '{}' };
    if (path === '/repos') return { repositories: [] };
    if (path.includes('/settings/')) return { values: {} };
    if (path.includes('/quality')) return quality;
    if (path.includes('/change-size')) {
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
it('renders independently of zero findings and retries its own failed host request', async () => {
  const { api, sent } = fakeApi(async (_, call) => {
    if (call === 1) throw Error('failed');
    return answer();
  });
  render(page(api));
  await screen.findByText('No review findings were recorded in this window.');
  await screen.findByText('The delivered change size report could not be loaded.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('codex × model');
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});
it.each(['resolve', 'reject'] as const)('drops stale %s after filters change', async (how) => {
  let late!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
  const { api, sent } = fakeApi((_path, call) =>
    call === 1
      ? new Promise((resolve, reject) => {
          late = { resolve, reject };
        })
      : Promise.resolve(answer([row({ served: 'new' })])),
  );
  const view = render(page(api));
  await waitFor(() => expect(late).toBeDefined());
  h.search += '&repositoryId=repo2';
  view.rerender(page(api));
  await screen.findByText('codex × new');
  await act(async () => {
    if (how === 'resolve') late.resolve(answer([row({ served: 'old' })]));
    else late.reject(Error('late'));
  });
  expect(screen.queryByText('codex × old')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(sent).toHaveLength(2);
});
it('hides loaded rows while the answer for new filters is pending', async () => {
  const { api, sent } = fakeApi((_path, call) =>
    call === 1 ? Promise.resolve(answer([row({ served: 'old' })])) : new Promise(() => {}),
  );
  const view = render(page(api));
  await screen.findByText('codex × old');
  h.search += '&repositoryId=repo2';
  view.rerender(page(api));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(screen.queryByText('codex × old')).toBeNull();
  expect(screen.getByText('Loading...')).toBeTruthy();
});
it('loads only on Quality', async () => {
  h.search = 'preset=7d&tab=money';
  const { api, sent } = fakeApi(async () => answer());
  const view = render(page(api));
  await screen.findByText('Statistics');
  expect(sent).toHaveLength(0);
  h.search = 'preset=7d&tab=quality';
  view.rerender(page(api));
  await screen.findByText('codex × model');
  expect(sent).toHaveLength(1);
});
