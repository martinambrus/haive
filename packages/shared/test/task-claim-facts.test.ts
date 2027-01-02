import { drizzle } from 'drizzle-orm/pg-proxy';
import type { DbTx } from '@haive/database';
import { expect, it } from 'vitest';
import {
  boundFactSubjects,
  CLAIM_FACT_LIMITS,
  claimChange,
  matchFact,
  groupProceedEdges,
  publishClaimFact,
} from '../src/task-claim-facts.js';

const id = 'c03f120b-8098-470e-b055-2d7fe530d595';
const before = {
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
  });
  expect(
    matchFact(
      subjects,
      { ...peer, expectedFiles: [], actualFiles: ['Cargo.lock', 'generated'] },
      ['generated'],
      new Map([[id, 'Parser']]),
    ),
  ).toEqual({ paths: [], componentIds: [id] });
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
    'event',
    'z',
    before.claimedAt,
    '["a"]',
    '[]',
    false,
    'visible',
  ]);
  expect(writes[2]).toEqual([
    'earlier',
    'source',
    before.claimedAt,
    '["a"]',
    '[]',
    false,
    'visible',
  ]);
});
