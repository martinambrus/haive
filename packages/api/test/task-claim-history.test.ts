import { afterEach, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import type { Database } from '@haive/database';
import { configService } from '@haive/shared';
import { readClaimHistory } from '../src/lib/task-claim-history.js';

afterEach(() => vi.restoreAllMocks());

it('projects both sides of the actual Drizzle selection, including a null delivery, before paging', async () => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  const viewer = ['task', 'user', 'repo'];
  const own = [
    'local',
    'event',
    'repo',
    'task',
    'user',
    'made',
    null,
    null,
    null,
    { paths: ['a'] },
    ...viewer,
    'Self',
    null,
    ...viewer,
    null,
    null,
    null,
    null,
    null,
  ];
  const incoming = [
    'boundary',
    'second',
    'repo',
    'peer',
    'foreign',
    'announce',
    'rename',
    null,
    'CANARY',
    { paths: ['private'] },
    'peer',
    'foreign',
    'repo',
    'CANARY',
    null,
    ...viewer,
    'second',
    'task',
    ['b'],
    ['Parser'],
    false,
    true,
  ];
  const db = drizzle(async (query, params) => {
    expect(query).toContain('"task_claim_event_deliveries"."matches_incomplete"');
    expect(query).toContain(
      'order by "task_claim_events"."created_at" desc, "task_claim_events"."id" desc',
    );
    expect(params).toContain('cursor');
    return { rows: [own, incoming, own] };
  }) as unknown as Database;
  expect(await readClaimHistory(db, 'task', 'user', 'cursor', 2)).toStrictEqual({
    items: [
      { kind: 'made', source: true, paths: ['a'], components: [], matchesIncomplete: false },
      { kind: 'rename', paths: ['b'], components: ['Parser'], matchesIncomplete: true },
    ],
    nextCursor: 'boundary',
  });
});

it('does not read history while claims are disabled', async () => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  expect(await readClaimHistory({} as Database, 'task', 'owner')).toEqual({
    items: [],
    nextCursor: null,
  });
});
