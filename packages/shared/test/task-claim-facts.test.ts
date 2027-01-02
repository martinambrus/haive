import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type DbTx } from '@haive/database';
import { expect, it } from 'vitest';
import {
  boundFactSubjects,
  CLAIM_FACT_LIMITS,
  claimChange,
  matchFact,
  groupProceedEdges,
  publishClaimFact,
  publishClaimProceed,
} from '../src/task-claim-facts.js';
import { liveClaims } from '../src/task-claim-live.js';

const id = 'c03f120b-8098-470e-b055-2d7fe530d595';
const before = {
  released: false,
  claimedAt: '2026-01-01 00:00:00.000001',
  expectedFiles: ['a', 'b'],
  actualFiles: ['b'],
  componentIds: [id],
  actualFilesTruncated: false,
  expectedFilesTruncated: false,
};
it('compares the two unions after storage, keeping only additions on the same tenure', () => {
  const after = {
    ...before,
    expectedFiles: ['b'],
    actualFiles: ['a'],
    componentIds: [id.toUpperCase()],
    actualFilesTruncated: true,
  };
  expect(claimChange(before, after)).toBeNull();
  expect(claimChange(before, { ...after, expectedFiles: [], componentIds: [] })).toBeNull();
  expect(claimChange(before, { ...after, actualFiles: ['c', 'b', 'c'] })).toMatchObject({
    kind: 'grown',
    paths: ['c'],
    componentIds: [],
  });
  expect(claimChange({ ...before, componentIds: [] }, before)).toMatchObject({
    kind: 'grown',
    paths: [],
    componentIds: [id],
  });
  const made = { kind: 'made', paths: ['a', 'b'], componentIds: [id] };
  expect(claimChange(undefined, before)).toMatchObject(made);
  expect(claimChange(before, { ...before, claimedAt: '2026-01-01 00:00:00.000002' })).toMatchObject(
    made,
  );
});

it('matches only shared non-hotspot paths and resolved component ids', () => {
  const subjects = { paths: ['b', 'generated', 'Cargo.lock'], componentIds: [id] };
  const peer = { ...before, actualFiles: ['Cargo.lock', 'generated', 'b'] };
  expect(matchFact(subjects, peer, ['generated'], new Map())).toEqual({
    paths: ['b'],
    componentIds: [],
    matchesIncomplete: false,
  });
  expect(
    matchFact(
      subjects,
      { ...peer, expectedFiles: [], actualFiles: ['Cargo.lock', 'generated'] },
      ['generated'],
      new Map([[id, 'Parser']]),
    ),
  ).toEqual({ paths: [], componentIds: [id], matchesIncomplete: false });
});

it('bounds escaped bytes, never cutting a name into a different subject', () => {
  expect(CLAIM_FACT_LIMITS).toEqual({
    paths: 160,
    pathBytes: 1024,
    components: 64,
    componentBytes: 960,
  });
  const names = new Map([
    [id, '😃😃'],
    ['two', 'ok'],
    ['three', 'more'],
  ]);
  expect(
    boundFactSubjects(
      { paths: ['"""', 'a', 'b', 'c'], componentIds: [id, 'two', 'three'] },
      names,
      { paths: 2, pathBytes: 5, components: 1, componentBytes: 6 },
    ),
  ).toEqual({
    paths: ['a', 'b'],
    components: ['ok'],
    componentIds: ['two'],
    matchesIncomplete: true,
    omitted: 4,
  });
});

it('groups Proceed by exact tenure and merges duplicate unit paths', () => {
  const edge = { holderTaskId: 'h', holderClaimedAt: before.claimedAt, overlapFiles: ['a'] };
  expect(
    groupProceedEdges([
      edge,
      { ...edge, overlapFiles: ['b', 'a'] },
      { ...edge, holderTaskId: 'other', holderClaimedAt: '2026-01-01 00:00:00.000002' },
    ]),
  ).toEqual([
    { taskId: 'h', claimedAt: before.claimedAt, paths: ['a', 'b'] },
    { taskId: 'other', claimedAt: '2026-01-01 00:00:00.000002', paths: ['a'] },
  ]);
});

it('writes just one source and a sorted batch of matched subsets, then links the applicable earlier claim', async () => {
  const source = {
    ...before,
    taskId: 'source',
    userId: 'owner',
    expectedFiles: ['a', 'b', 'Cargo.lock'],
  };
  const peers = [
    {
      ...before,
      taskId: 'z',
      userId: 'other',
      expectedFiles: ['a'],
      actualFiles: [],
      componentIds: [],
    },
    { ...before, taskId: 'a', userId: 'owner', expectedFiles: [], actualFiles: [] },
    {
      ...before,
      taskId: 'unrelated',
      userId: 'other',
      expectedFiles: ['Cargo.lock'],
      actualFiles: [],
      componentIds: [],
    },
  ];
  const writes: unknown[][] = [];
  const tx = drizzle(async (query, params) => {
    if (query.startsWith('insert')) {
      writes.push(params);
      if (query.startsWith('insert into "task_claim_events"')) return { rows: [['event']] };
      return { rows: [] };
    }
    if (query.includes('from "plan_nodes"')) return { rows: [[id, 'Orders']] };
    return { rows: [['earlier', 'z', 'other', { paths: ['a', 'CANARY'] }]] };
  }) as unknown as DbTx;
  await publishClaimFact(
    tx,
    'repo',
    source,
    [source, ...peers],
    [],
    claimChange(undefined, source),
  );
  expect(writes).toHaveLength(3);
  expect(writes[0]).toContain(`made:repo:${source.claimedAt}`);
  expect(writes[1]).toEqual([
    'event',
    'a',
    before.claimedAt,
    '[]',
    '["Orders"]',
    true,
    'visible',
    false,
    'event',
    'z',
    before.claimedAt,
    '["a"]',
    '[]',
    false,
    'visible',
    false,
  ]);
  expect(writes[2]).toEqual([
    'earlier',
    'source',
    before.claimedAt,
    '["a"]',
    '[]',
    false,
    'visible',
    false,
  ]);
});

// Run the actual recipient predicates in memory. Capture the two inserts separately
// because SQLite cannot fill PostgreSQL's per-column DEFAULT values.
function publicationFixture(status: string, released: boolean) {
  const store = new DatabaseSync(':memory:');
  const tenure = '2026-01-01 00:00:00.000002';
  store.exec(`
    create table tasks (id, user_id, repository_id, type, status, title);
    create table task_claims (task_id, repository_id, claimed_at, expected_files, actual_files,
      expected_files_truncated, actual_files_truncated, component_ids);
    create table task_claim_releases (repository_id, claimed_at);
    create table task_claim_dependencies (waiter_task_id, repository_id, holder_task_id,
      holder_claimed_at, state, overlap_files);
    insert into task_claims values ('peer', 'repo', '${tenure}', '["a"]', '[]', 0, 0, '[]');
    insert into task_claim_dependencies values ('peer', 'repo', 'source',
      '${before.claimedAt}', 'unresolved', '["parked.ts"]');
  `);
  store
    .prepare("insert into tasks values ('peer', 'other', 'repo', 'workflow', ?, 'Peer')")
    .run(status);
  if (released) store.prepare("insert into task_claim_releases values ('repo', ?)").run(tenure);
  const events: unknown[][] = [];
  const deliveries: unknown[][] = [];
  const tx = drizzle(
    async (query, params) => {
      if (query.startsWith('insert into "task_claim_events"')) {
        events.push(params);
        return { rows: [['event']] };
      }
      if (query.startsWith('insert into "task_claim_event_deliveries"')) {
        deliveries.push(params);
        return { rows: [] };
      }
      const statement = store.prepare(query.replace(/\$\d+/g, '?'));
      return { rows: statement.all(...params).map(Object.values) };
    },
    { schema },
  ) as unknown as DbTx;
  return { tx, tenure, events, deliveries, close: () => store.close() };
}

it.each([
  { status: 'cancelled', released: false, receives: false },
  { status: 'running', released: true, receives: false },
  { status: 'waiting_user', released: false, receives: true },
])(
  'release addresses only live waiters even with unresolved parked edges ($status, released=$released)',
  async ({ status, released, receives }) => {
    const fixture = publicationFixture(status, released);
    try {
      const source = { ...before, taskId: 'source', userId: 'owner', componentIds: [] };
      await publishClaimFact(
        fixture.tx,
        'repo',
        source,
        await liveClaims(fixture.tx, 'repo'),
        [],
        'ended_without_landing',
      );
      expect(fixture.events).toHaveLength(1);
      expect(fixture.deliveries).toEqual(
        receives
          ? [['event', 'peer', fixture.tenure, '["a","parked.ts"]', '[]', false, 'visible', false]]
          : [],
      );
    } finally {
      fixture.close();
    }
  },
);

it.each([
  { status: 'completed', released: false, rotated: false, receives: false },
  { status: 'running', released: true, rotated: false, receives: false },
  { status: 'running', released: false, rotated: true, receives: false },
  { status: 'waiting_user', released: false, rotated: false, receives: true },
])(
  'Proceed addresses only the live holder tenure ($status, released=$released, rotated=$rotated)',
  async ({ status, released, rotated, receives }) => {
    const fixture = publicationFixture(status, released);
    try {
      await publishClaimProceed(fixture.tx, 'repo', 'source', 'owner', 'park', [
        {
          repositoryId: 'repo',
          holderTaskId: 'peer',
          holderClaimedAt: rotated ? before.claimedAt : fixture.tenure,
          overlapFiles: ['a'],
        },
      ]);
      expect(fixture.events).toHaveLength(1);
      expect(fixture.events[0]).toContain('proceeded:repo:park');
      expect(fixture.deliveries).toEqual(
        receives ? [['event', 'peer', fixture.tenure, '["a"]', '[]', false, 'visible', false]] : [],
      );
    } finally {
      fixture.close();
    }
  },
);

it.each(['expectedFilesTruncated', 'actualFilesTruncated'] as const)(
  'marks a matched fact incomplete when only the peer has %s',
  async (flag) => {
    const source = { ...before, taskId: 'source', userId: 'owner', componentIds: [] };
    const peer = { ...source, taskId: 'peer', userId: 'other', [flag]: true };
    const writes: unknown[][] = [];
    const tx = drizzle(async (query, params) => {
      if (query.startsWith('insert')) writes.push(params);
      return { rows: query.startsWith('insert into "task_claim_events"') ? [['event']] : [] };
    }) as unknown as DbTx;
    await publishClaimFact(tx, 'repo', source, [peer], [], claimChange(undefined, source));
    expect(writes[1]).toContain('peer');
    expect(writes[0]).toContainEqual(expect.stringContaining('"matchesIncomplete":false'));
    expect(writes[1]?.at(-1)).toBe(true);
  },
);

it('skips growth when the only added component no longer resolves', async () => {
  const source = { ...before, taskId: 'source', userId: 'owner' };
  const writes: unknown[][] = [];
  const tx = drizzle(async (query, params) => {
    if (query.startsWith('insert')) writes.push(params);
    return { rows: [] };
  }) as unknown as DbTx;
  const previous = { ...before, componentIds: [] };
  await publishClaimFact(tx, 'repo', source, [], [], claimChange(previous, source));
  expect(writes).toEqual([]);
  const mixed = { ...source, actualFiles: ['new.ts'] };
  await publishClaimFact(tx, 'repo', mixed, [], [], claimChange(previous, mixed));
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContainEqual(expect.stringContaining('"paths":["new.ts"]'));
});

it.each(['receiver', 'peer', 'event', 'none'])(
  'links a released peer’s earlier made row with truncation from %s',
  async (cut) => {
    const source = {
      ...before,
      taskId: 'source',
      actualFilesTruncated: cut === 'receiver',
      userId: 'owner',
      componentIds: [],
    };
    const peer = {
      ...source,
      taskId: 'peer',
      released: true,
      actualFilesTruncated: cut === 'peer',
    };
    const writes: unknown[][] = [];
    const tx = drizzle(async (query, params) => {
      if (query.startsWith('insert')) {
        writes.push(params);
        return { rows: query.startsWith('insert into "task_claim_events"') ? [['new']] : [] };
      }
      return {
        rows: params.includes('peer')
          ? [['original', 'peer', 'owner', { paths: ['a'], matchesIncomplete: cut === 'event' }]]
          : [],
      };
    }) as unknown as DbTx;
    await publishClaimFact(tx, 'repo', source, [peer], [], claimChange(undefined, source));
    expect(writes.slice(1)).toEqual([
      ['original', 'source', before.claimedAt, '["a"]', '[]', true, 'visible', cut !== 'none'],
    ]);
  },
);

it.each([true, false])(
  'keeps cuts local to the match when source truncation is %s',
  async (truncated) => {
    const base = { ...before, userId: 'owner', componentIds: [] };
    // An oversized, unmatched path is omitted from the event but never from either match.
    const source = {
      ...base,
      taskId: 'source',
      expectedFiles: ['a', 'x'.repeat(CLAIM_FACT_LIMITS.pathBytes)],
      expectedFilesTruncated: truncated,
    };
    const peers = [
      { ...base, taskId: 'complete' },
      { ...base, taskId: 'cut', actualFilesTruncated: true },
    ];
    const writes: unknown[][] = [];
    const tx = drizzle(async (query, params) => {
      if (query.startsWith('insert')) writes.push(params);
      return { rows: query.startsWith('insert into "task_claim_events"') ? [['event']] : [] };
    }) as unknown as DbTx;
    await publishClaimFact(tx, 'repo', source, peers, [], claimChange(undefined, source));
    expect(writes[0]).toContainEqual(expect.stringContaining('"omitted":1'));
    expect(writes[1]).toEqual([
      'event',
      'complete',
      before.claimedAt,
      '["a","b"]',
      '[]',
      true,
      'visible',
      truncated,
      'event',
      'cut',
      before.claimedAt,
      '["a","b"]',
      '[]',
      true,
      'visible',
      true,
    ]);
  },
);
