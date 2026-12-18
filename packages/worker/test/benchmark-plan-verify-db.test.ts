import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import { planNodePath, type PlanNodeSkeleton } from '@haive/shared/plan';
import {
  verifyPlanPatch,
  type PlanVerifyLimits,
  type PlanVerifyOutcome,
} from '../src/benchmark/plan-verify.js';

const url = process.env.BENCHMARK_PLAN_VERIFY_TEST_URL;
if (url && new URL(url).pathname !== '/benchmark_plan_verify_test')
  throw new Error('scratch database required: benchmark_plan_verify_test');

const at = new Date('2026-01-01T00:00:00Z');
const LIMITS: PlanVerifyLimits = { maxNodes: 32, maxDepth: 8, maxChildren: 6 };

function node(parent: PlanNodeSkeleton | null, over: Partial<PlanNodeSkeleton> = {}) {
  const id = over.id ?? randomUUID();
  return {
    id,
    parentId: parent?.id ?? null,
    path: planNodePath(parent?.path ?? null, id),
    ordinal: 0,
    title: `n-${id.slice(0, 6)}`,
    kind: 'component',
    status: 'todo',
    taskable: false,
    version: 1,
    createdBy: 'user',
    sourceTaskId: null,
    lastReviewedAt: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  } as PlanNodeSkeleton;
}

/** root -> n1 -> ... : `length` nodes, the last one at depth length - 1. */
function chain(length: number): PlanNodeSkeleton[] {
  const out: PlanNodeSkeleton[] = [];
  for (let i = 0; i < length; i++) out.push(node(out[i - 1] ?? null));
  return out;
}

const reply = (ops: unknown[]) => `\`\`\`json\n${JSON.stringify({ ops, summary: 's' })}\n\`\`\``;
const create = (nodeRef: string, parentRef: string | null) => ({
  op: 'upsert',
  nodeRef,
  parentRef,
  title: `new ${nodeRef}`,
});
const edit = (n: PlanNodeSkeleton, extra: Record<string, unknown> = {}) => ({
  op: 'upsert',
  nodeRef: n.id,
  expectedVersion: n.version,
  ...extra,
});

describe.skipIf(!url)('plan-verify against a disposable plan database', () => {
  const db: Database = createDatabase(url!);
  afterAll(async () => {
    await db.$client.end();
  });

  const count = async (
    table: 'repositories' | 'users' | 'planNodes' | 'planNodeEdges' | 'planMirrorState',
    id: string,
  ) => {
    const [row] =
      table === 'repositories' || table === 'users'
        ? await db
            .select({ n: sql<number>`count(*)::int` })
            .from(schema[table])
            .where(eq(schema[table].id, id))
        : await db
            .select({ n: sql<number>`count(*)::int` })
            .from(schema[table])
            .where(eq(schema[table].repositoryId, id));
    return row!.n;
  };

  /** Runs once, proves nothing persisted, runs again on the same ids and expects the same outcome. */
  async function verify(
    nodes: PlanNodeSkeleton[],
    targetId: string | null,
    ops: unknown[] | string,
    limits: PlanVerifyLimits = LIMITS,
    edges?: { fromId: string; toId: string; kind: 'depends_on' | 'affects' | 'implements' }[],
  ): Promise<PlanVerifyOutcome> {
    const ids = { userId: randomUUID(), repositoryId: randomUUID() };
    const input = {
      captured: { nodes, targetId, ...(edges ? { edges } : {}) },
      reply: typeof ops === 'string' ? ops : reply(ops),
      limits,
      ids,
    };
    const first = await verifyPlanPatch(db, input);
    expect(await count('repositories', ids.repositoryId)).toBe(0);
    expect(await count('planNodes', ids.repositoryId)).toBe(0);
    expect(await count('planNodeEdges', ids.repositoryId)).toBe(0);
    expect(await count('planMirrorState', ids.repositoryId)).toBe(0);
    expect(await count('users', ids.userId)).toBe(0);
    expect(await verifyPlanPatch(db, input)).toEqual(first);
    return first;
  }

  const rejected = (code: string) => ({ status: 'rejected', code });

  it('applies a valid patch and leaves nothing behind', async () => {
    const nodes = chain(3);
    const out = await verify(nodes, nodes[1]!.id, [
      edit(nodes[2]!, { title: 'renamed' }),
      create('tmp-a', 'self'),
    ]);
    expect(out).toMatchObject({
      status: 'applied',
      created: 1,
      updated: 1,
      deleted: 0,
      dropped: 0,
    });
    if (out.status === 'applied') expect(out.measure.nodes).toBe(4);
  });

  it('rejects a stale expectedVersion as a conflict', async () => {
    const nodes = chain(3);
    nodes[2] = { ...nodes[2]!, version: 2 };
    const out = await verify(nodes, null, [
      { op: 'upsert', nodeRef: nodes[2]!.id, expectedVersion: 1, title: 'x' },
    ]);
    expect(out).toEqual(rejected('conflict'));
  });

  it('rejects a concurrent edit (captured version far beyond the patch)', async () => {
    const nodes = chain(3);
    nodes[1] = { ...nodes[1]!, version: 5 };
    const out = await verify(nodes, null, [
      { op: 'upsert', nodeRef: nodes[1]!.id, expectedVersion: 1, title: 'x' },
    ]);
    expect(out).toEqual(rejected('conflict'));
    const same = await verify(nodes, null, [
      { op: 'upsert', nodeRef: nodes[1]!.id, expectedVersion: 5, title: 'x' },
    ]);
    expect(same).toMatchObject({ status: 'applied', updated: 1 });
  });

  it('rejects an update of an unknown node as dropped; a valid update twin applies', async () => {
    const nodes = chain(2);
    const out = await verify(nodes, null, [
      { op: 'upsert', nodeRef: randomUUID(), expectedVersion: 1, title: 'x' },
    ]);
    expect(out).toEqual(rejected('dropped'));
    expect(await verify(nodes, null, [edit(nodes[1]!, { title: 'x' })])).toMatchObject({
      status: 'applied',
      updated: 1,
      dropped: 0,
    });
  });

  it('rejects a captured non-root node restating parentRef null (39a), not the root', async () => {
    const nodes = chain(3);
    expect(await verify(nodes, null, [edit(nodes[2]!, { parentRef: null })])).toEqual(
      rejected('invalid'),
    );
    expect(await verify(nodes, null, [edit(nodes[0]!, { parentRef: null })])).toMatchObject({
      status: 'applied',
      updated: 1,
    });
  });

  it('rejects a node moved to a new parent and then reset to null (39b)', async () => {
    const root = node(null);
    const a = node(root);
    const b = node(root);
    const x = node(a);
    const nodes = [root, a, b, x];
    expect(
      await verify(nodes, null, [edit(x, { parentRef: b.id }), edit(x, { parentRef: null })]),
    ).toEqual(rejected('invalid'));
    expect(await verify(nodes, null, [edit(x, { parentRef: b.id })])).toMatchObject({
      status: 'applied',
      updated: 1,
    });
  });

  it('counts a created chain below a captured deep node against maxDepth (39c)', async () => {
    const chainOps = (below: string) => [
      create('t1', below),
      create('t2', 't1'),
      create('t3', 't2'),
    ];
    const deep = chain(7);
    expect(await verify(deep, null, chainOps(deep[6]!.id))).toEqual(rejected('depth'));
    const shallow = chain(5);
    const out = await verify(shallow, null, chainOps(shallow[4]!.id));
    expect(out).toMatchObject({ status: 'applied', created: 3 });
    if (out.status === 'applied') expect(out.measure.maxDepth).toBe(7);
  });

  it('keeps a chain exactly at maxDepth and refuses one past it', async () => {
    const base = chain(6);
    const ops = (n: number) =>
      Array.from({ length: n }, (_, i) => create(`t${i}`, i === 0 ? base[5]!.id : `t${i - 1}`));
    expect(await verify(base, null, ops(3))).toMatchObject({ status: 'applied', created: 3 });
    expect(await verify(base, null, ops(4))).toEqual(rejected('depth'));
  });

  it('bounds the nodes the patch touches, not the size of the captured plan', async () => {
    const root = node(null);
    const kids = Array.from({ length: 5 }, () => node(root));
    const big = [root, ...kids];
    const small = { ...LIMITS, maxNodes: 2, maxChildren: 100 };
    expect(await verify(big, null, [], small)).toMatchObject({ status: 'applied' });
    expect(await verify(big, null, [edit(kids[0]!, { title: 'x' })], small)).toMatchObject({
      status: 'applied',
      updated: 1,
    });
    expect(
      await verify(big, null, [create('a', root.id), create('b', root.id)], small),
    ).toMatchObject({ status: 'applied', created: 2 });
    expect(
      await verify(
        big,
        null,
        [create('a', root.id), create('b', root.id), create('c', root.id)],
        small,
      ),
    ).toEqual(rejected('nodes'));
  });

  it('judges depth and breadth against the captured state, not in absolute', async () => {
    const root = node(null);
    const kids = Array.from({ length: 7 }, () => node(root));
    const wide = [root, ...kids];
    const lim = { ...LIMITS, maxChildren: 6 };
    expect(await verify(wide, null, [edit(kids[0]!, { title: 'x' })], lim)).toMatchObject({
      status: 'applied',
    });
    expect(await verify(wide, null, [create('a', root.id)], lim)).toEqual(rejected('breadth'));
    const deep = chain(10);
    const dlim = { ...LIMITS, maxDepth: 8 };
    expect(await verify(deep, null, [edit(deep[0]!, { title: 'x' })], dlim)).toMatchObject({
      status: 'applied',
    });
    expect(await verify(deep, null, [create('a', deep[9]!.id)], dlim)).toEqual(rejected('depth'));
  });

  it('judges breadth per parent: a new excess elsewhere is rejected while another parent is already over', async () => {
    const root = node(null);
    const a = node(root);
    const b = node(root);
    const aKids = Array.from({ length: 7 }, () => node(a));
    const bKids = Array.from({ length: 3 }, () => node(b));
    const nodes = [root, a, b, ...aKids, ...bKids];
    const four = ['n1', 'n2', 'n3', 'n4'].map((r) => create(r, b.id));
    expect(await verify(nodes, null, four)).toEqual(rejected('breadth'));
    expect(await verify(nodes, null, four.slice(0, 3))).toMatchObject({
      status: 'applied',
      created: 3,
    });
    expect(await verify(nodes, null, [create('x', a.id)])).toEqual(rejected('breadth'));
    expect(await verify(nodes, null, [edit(aKids[0]!, { title: 'renamed' })])).toMatchObject({
      status: 'applied',
      updated: 1,
    });
    expect(await verify(nodes, null, [edit(aKids[0]!, { parentRef: b.id })])).toMatchObject({
      status: 'applied',
      updated: 1,
    });
  });

  it('judges depth per node: a new chain on another branch is rejected while one branch is already over', async () => {
    const deep = chain(10);
    const side = node(deep[0]!);
    const nodes = [...deep, side];
    const ops = (n: number) =>
      Array.from({ length: n }, (_, i) => create(`t${i}`, i === 0 ? side.id : `t${i - 1}`));
    // side sits at depth 1: a chain of 7 reaches depth 8 (the limit), 8 reaches 9
    expect(await verify(nodes, null, ops(7))).toMatchObject({ status: 'applied', created: 7 });
    expect(await verify(nodes, null, ops(8))).toEqual(rejected('depth'));
    expect(await verify(nodes, null, [edit(deep[9]!, { title: 'renamed' })])).toMatchObject({
      status: 'applied',
      updated: 1,
    });
  });

  it('measures depth from the plan root, counting the whole ancestry of the target', async () => {
    const base = chain(4); // target at depth 3
    const below = (n: number) =>
      Array.from({ length: n }, (_, i) => create(`t${i}`, i === 0 ? base[3]!.id : `t${i - 1}`));
    expect(await verify(base, null, below(5))).toMatchObject({ status: 'applied', created: 5 });
    expect(await verify(base, null, below(6))).toEqual(rejected('depth'));
  });

  it('rejects a reply whose text the database cannot store as invalid, not unavailable', async () => {
    const nodes = chain(2);
    const out = await verify(nodes, null, [
      { op: 'upsert', nodeRef: 'tmp', parentRef: nodes[1]!.id, title: 'a\u0000b' },
    ]);
    expect(out).toEqual(rejected('invalid'));
  });

  it('applies the captured edges: a reverse patch edge closes a loop and is dropped', async () => {
    const root = node(null);
    const a = node(root);
    const b = node(root);
    const dep = { op: 'link', fromRef: b.id, toRef: a.id, kind: 'depends_on' };
    const captured = [{ fromId: a.id, toId: b.id, kind: 'depends_on' as const }];
    expect(await verify([root, a, b], null, [dep], LIMITS, captured)).toEqual(rejected('dropped'));
    expect(await verify([root, a, b], null, [dep])).toMatchObject({
      status: 'applied',
      dropped: 0,
    });
  });

  it('refuses children beyond maxChildren below a parent that already has some', async () => {
    const root = node(null);
    const kids = [node(root), node(root), node(root)];
    const nodes = [root, ...kids];
    const limits = { ...LIMITS, maxChildren: 4 };
    expect(await verify(nodes, null, [create('a', root.id), create('b', root.id)], limits)).toEqual(
      rejected('breadth'),
    );
    expect(await verify(nodes, null, [create('a', root.id)], limits)).toMatchObject({
      status: 'applied',
      created: 1,
    });
  });

  it('rejects moving a node below its own descendant', async () => {
    const root = node(null);
    const a = node(root);
    const b = node(a);
    const c = node(root);
    const nodes = [root, a, b, c];
    expect(await verify(nodes, null, [edit(a, { parentRef: b.id })])).toEqual(rejected('invalid'));
    expect(await verify(nodes, null, [edit(a, { parentRef: c.id })])).toMatchObject({
      status: 'applied',
      updated: 1,
    });
  });

  it('rejects a dependency loop and a dependency on an ancestor as dropped', async () => {
    const root = node(null);
    const a = node(root);
    const b = node(root);
    const dep = (from: string, to: string) => ({
      op: 'link',
      fromRef: from,
      toRef: to,
      kind: 'depends_on',
    });
    expect(await verify([root, a, b], null, [dep(a.id, b.id), dep(b.id, a.id)])).toEqual(
      rejected('dropped'),
    );
    expect(await verify([root, a, b], null, [dep(a.id, b.id)])).toMatchObject({
      status: 'applied',
      dropped: 0,
    });
    const child = node(a);
    expect(await verify([root, a, child], null, [dep(child.id, a.id)])).toEqual(
      rejected('dropped'),
    );
    expect(await verify([root, a, child], null, [dep(a.id, child.id)])).toMatchObject({
      status: 'applied',
      dropped: 0,
    });
  });

  it('deletes a leaf with its version and rejects a delete of a node with children as dropped', async () => {
    const root = node(null);
    const a = node(root);
    const leaf = node(a);
    const nodes = [root, a, leaf];
    const del = (n: PlanNodeSkeleton, withVersion = true) => ({
      op: 'delete',
      nodeRef: n.id,
      ...(withVersion ? { expectedVersion: n.version } : {}),
    });
    const gone = await verify(nodes, null, [del(leaf)]);
    expect(gone).toMatchObject({ status: 'applied', deleted: 1, dropped: 0 });
    if (gone.status === 'applied') expect(gone.measure.nodes).toBe(2);
    expect(await verify(nodes, null, [del(a)])).toEqual(rejected('dropped'));
    expect(await verify(nodes, null, [del(leaf, false)])).toEqual(rejected('dropped'));
  });

  it('binds parentRef self to the captured target, and rejects it as dropped without one', async () => {
    const nodes = chain(4);
    const out = await verify(nodes, nodes[3]!.id, [create('t', 'self')]);
    expect(out).toMatchObject({ status: 'applied', created: 1 });
    if (out.status === 'applied') expect(out.measure.maxDepth).toBe(4);
    expect(await verify(nodes, null, [create('t', 'self')])).toEqual(rejected('dropped'));
  });

  it('rejects replies that carry no patch and patches the schema refuses', async () => {
    const nodes = chain(2);
    expect(await verify(nodes, null, 'no patch here')).toEqual(rejected('parse'));
    expect(await verify(nodes, null, '{"unrelated":true}')).toEqual(rejected('parse'));
    expect(await verify(nodes, null, [{ op: 'bogus' }])).toEqual(rejected('invalid'));
  });

  it('answers unavailable bad_state without touching the database', async () => {
    const touched: string[] = [];
    const guard = new Proxy(
      {},
      {
        get: (_t, key) => {
          touched.push(String(key));
          throw new Error('database touched');
        },
      },
    ) as unknown as Database;
    const nodes = chain(3);
    nodes[2] = { ...nodes[2]!, path: `/${nodes[2]!.id}/` };
    const out = await verifyPlanPatch(guard, {
      captured: { nodes, targetId: null },
      reply: reply([]),
      limits: LIMITS,
    });
    expect(out).toEqual({ status: 'unavailable', code: 'bad_state' });
    expect(touched).toEqual([]);
  });

  it('answers unavailable db, with no database text, when the connection is gone', async () => {
    const closed = createDatabase(url!);
    await closed.$client.end();
    const out = await verifyPlanPatch(closed, {
      captured: { nodes: chain(2), targetId: null },
      reply: reply([]),
      limits: LIMITS,
    });
    expect(out).toEqual({ status: 'unavailable', code: 'db' });
  });
});
