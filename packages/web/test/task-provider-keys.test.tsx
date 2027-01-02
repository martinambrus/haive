// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { taskRow } from './task-page-fixture';
const h = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 't1' }),
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/api-client', async (original) => ({
  ...(await original<typeof import('@/lib/api-client')>()),
  api: { get: h.get },
}));
vi.mock('@/lib/use-page-title', () => ({ usePageTitle: () => undefined }));
vi.mock('@/lib/use-modules', () => ({ useModules: () => ({ modules: [] }) }));
vi.mock('@/lib/use-global-pause', () => ({
  useGlobalPause: () => false,
  useBrowserDirectAccess: () => false,
}));
vi.mock('@/lib/use-cli-login', () => ({ useCliLogin: () => ({ requireCliLogin: vi.fn() }) }));
vi.mock('@/lib/active-time/use-active-time', () => ({
  useActiveTime: () => ({ activeStepId: null, displayMs: 0 }),
}));
import TaskPage from '../src/app/(app)/tasks/[id]/page';
import { buildProviderBreakdown } from '@haive/shared/stats-server';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it('renders muse-code subscription and api-key rows with distinct task-card keys', async () => {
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
  expect(rows.map((p) => p.costBasis)).toEqual(['subscription', 'subscription']);
  h.get.mockImplementation(async (path: string) => {
    if (path === '/tasks/t1')
      return {
        task: taskRow({ status: 'done', completedAt: '2026-10-15T10:00:00Z' }),
        steps: [],
        providerBreakdown: rows,
      };
    if (path.includes('events')) return { events: [], hasMore: false };
    return { providers: [], snapshots: [], modules: [], entries: [], tasks: [], repositories: [] };
  });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<TaskPage />);
  await screen.findByText('Tokens and spend by provider');
  expect(screen.getAllByText('muse-code', { exact: true })).toHaveLength(2);
  expect(errors.mock.calls).toEqual([]);
});
