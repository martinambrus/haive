// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildProviderBreakdown } from '@haive/shared/stats-server';
import type { HostApi } from '@haive/web-kit/host';
import { StatsPage } from '../../../modules/statistics/src/web/stats-page';
import type { StatsProviderUsage } from '../../../modules/statistics/src/web/api';
import { MarkdownView } from '@/components/markdown/markdown-view';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('preset=7d&tab=money'),
}));
vi.mock('@haive/web-kit/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const tokens = {
  freshInputTokens: 20,
  outputTokens: 10,
  outputUnknownRuns: 0,
  cacheReadTokens: 80,
  cacheCreationTokens: 0,
  totalTokens: 110,
  cacheHitRatio: 0.8,
  cacheWriteShare: 0,
};
async function show(rows: StatsProviderUsage[] = []) {
  const delta = { current: 0, previous: 0, changeRatio: null, direction: 'flat' };
  const summary = {
    costDisplay: { currency: 'USD', usdPerUnit: 1, approximate: false, rateDate: null },
    tokens,
    spend: {
      realUsd: 0,
      notionalUsd: 0,
      unpricedInvocations: 0,
      realDelta: delta,
      notionalDelta: delta,
      byProvider: rows,
    },
  };
  const get = async (path: string) => {
    if (path === '/user-settings/ui-prefs') return { settingsJson: '{}' };
    if (path === '/repos') return { repositories: [] };
    if (path.includes('/settings/')) return { values: {} };
    if (path.includes('/summary')) return summary;
    return null;
  };
  render(
    <StatsPage
      moduleId="statistics"
      path={[]}
      api={{ get } as unknown as HostApi}
      MarkdownView={MarkdownView}
    />,
  );
  await screen.findByText('By provider');
}
it('limits the exclusive-input warning to unidentified deleted providers', async () => {
  await show();
  expect(
    screen.getByText(/Only unidentified deleted providers are treated as exclusive/),
  ).toBeTruthy();
});

function row(authMode: string | null): StatsProviderUsage {
  return {
    provider: 'gemini',
    authMode,
    costBasis: authMode === null ? 'unknown' : 'subscription',
    invocations: 1,
    inputTokens: 100,
    outputTokens: 10,
    outputUnknownRuns: 0,
    cacheReadTokens: 80,
    cacheCreationTokens: 0,
    tokens,
    costUsd: 0,
    notionalCostUsd: 1,
    costSource: 'computed',
    unpricedInvocations: 0,
  };
}
it('distinguishes a recovered CLI from the same linked CLI in both provider lists', async () => {
  await show([row('subscription'), row(null)]);
  expect(screen.getAllByText('gemini (deleted provider)')).toHaveLength(2);
  expect(screen.getAllByText('gemini', { exact: true })).toHaveLength(2);
});

it('renders the server auth groups without duplicate keys in either provider list', async () => {
  const rows = buildProviderBreakdown(
    ['api_key', 'subscription'].map((authMode) => ({
      provider: 'muse-code' as const,
      authMode: authMode as 'api_key' | 'subscription',
      invocations: 1,
      inputTokens: 100,
      outputTokens: 10,
      outputUnknownRuns: 0,
      cacheReadTokens: 80,
      cacheCreationTokens: 0,
      costUsd: 0,
      notionalCostUsd: 1,
      costSources: ['computed'],
      unpricedInvocations: 0,
    })),
    false,
  );
  expect(rows.map((p) => p.authMode)).toEqual(['api_key', 'subscription']);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  await show(rows.map((p) => ({ ...p, tokens })));
  expect(screen.getAllByText('muse-code', { exact: true })).toHaveLength(4);
  expect(errors.mock.calls).toEqual([]);
});
