import { expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { HostApi, HostMarkdownView } from '@haive/web-kit/host';
import { buildDeliveredChangeSizes } from '@haive/shared/stats';
import { getStatsChangeSize } from '../../src/web/api.js';
import { DeliveredChangeSize } from '../../src/web/components/delivered-change-size.js';

type El = ReactElement<{ children?: ReactNode; body?: string; onClick?: () => void }>;
function find(node: ReactNode, predicate: (el: El) => boolean): El[] {
  if (node == null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((child) => find(child, predicate));
  const el = node as El;
  return [...(predicate(el) ? [el] : []), ...find(el.props.children, predicate)];
}
const MarkdownView: HostMarkdownView = () => null;
it('uses the supplied host client and preserves the common query facets', async () => {
  const response = {};
  const get = vi.fn().mockResolvedValue(response);
  expect(
    await getStatsChangeSize({ get } as unknown as HostApi, {
      repositoryId: 'repo with spaces',
      cliProviderId: 'provider',
      taskClass: 'work',
      allUsers: true,
      tz: 'Europe/Paris',
      from: '2026-01-01',
      to: '2026-02-01',
    }),
  ).toBe(response);
  const url = new URL(get.mock.calls[0]![0], 'https://example.test');
  expect(url.pathname).toBe('/m/statistics/change-size');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    repositoryId: 'repo with spaces',
    cliProviderId: 'provider',
    taskClass: 'work',
    allUsers: '1',
    tz: 'Europe/Paris',
    from: '2026-01-01',
    to: '2026-02-01',
  });
});
it('sends prose to the host renderer and reports each panel exclusion only once', () => {
  const report = {
    range: { from: '', to: '', timeZone: 'UTC' },
    ...buildDeliveredChangeSizes([], { fromMs: 0, toMs: 1 }),
  };
  const panel = {
    language: 'php',
    counterVersion: 1,
    runtimeVersion: '1',
    grammarPackageVersion: '2',
    excluded: { partial: 8 },
  };
  report.excludedPanels.push(panel);
  report.panels.push({ ...panel, rows: [] });
  const tree = DeliveredChangeSize({ report, failed: false, onRetry: vi.fn(), MarkdownView });
  const bodies = find(tree, (el) => el.type === MarkdownView).map((el) => el.props.body ?? '');
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain(report.caveat);
  expect(bodies[0]!.match(/partial: 8/g)).toHaveLength(1);
  expect(bodies[0]).toContain('not excluded tasks');
  expect(bodies[0]).not.toMatch(/best/i);
});
it('offers a working Retry only after failure', () => {
  const onRetry = vi.fn();
  const tree = DeliveredChangeSize({ report: null, failed: true, onRetry, MarkdownView });
  find(tree, (el) => el.type === 'button')[0]!.props.onClick!();
  expect(onRetry).toHaveBeenCalledOnce();
  expect(
    find(
      DeliveredChangeSize({ report: null, failed: false, onRetry, MarkdownView }),
      (el) => el.type === 'button',
    ),
  ).toHaveLength(0);
});
