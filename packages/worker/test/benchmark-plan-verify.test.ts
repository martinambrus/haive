import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PlanNodeSkeleton } from '@haive/shared/plan';
import { planNodePath } from '@haive/shared/plan';
import type { Database } from '@haive/database';
import {
  MAX_CAPTURED_NODES,
  MAX_REPLY_BYTES,
  PlanVerifyRefusal,
  measurePlan,
  validateCapturedPlan,
  verifyPlanPatch,
} from '../src/benchmark/plan-verify.js';

const at = new Date('2026-01-01T00:00:00Z');

/** A skeleton row; `parent` is the parent row or null for the root. */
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

function chain(length: number): PlanNodeSkeleton[] {
  const out: PlanNodeSkeleton[] = [];
  for (let i = 0; i < length; i++) out.push(node(out[i - 1] ?? null));
  return out;
}

const refusal = (nodes: PlanNodeSkeleton[]) => {
  try {
    validateCapturedPlan(nodes);
  } catch (error) {
    expect(error).toBeInstanceOf(PlanVerifyRefusal);
    return (error as Error).message;
  }
  throw new Error('no refusal');
};

describe('validateCapturedPlan', () => {
  it('accepts a well-formed tree', () => {
    const [root, a, b] = chain(3);
    expect(() => validateCapturedPlan([b!, root!, a!])).not.toThrow();
  });

  it('refuses a duplicate id', () => {
    const [root, a] = chain(2);
    expect(refusal([root!, a!, { ...a! }])).toBe('plan-verify: duplicate-id');
  });

  it('refuses two roots', () => {
    expect(refusal([node(null), node(null)])).toBe('plan-verify: root-count');
  });

  it('refuses no root', () => {
    expect(refusal([])).toBe('plan-verify: root-count');
  });

  it('refuses a missing parent', () => {
    const [root, a] = chain(2);
    expect(refusal([root!, { ...a!, parentId: randomUUID() }])).toBe('plan-verify: parent-missing');
  });

  it('refuses a path that is not the chain from its parents', () => {
    const [root, a] = chain(2);
    expect(refusal([root!, { ...a!, path: `/${a!.id}/` }])).toBe('plan-verify: path');
  });

  it('refuses a version below one', () => {
    const [root, a] = chain(2);
    expect(refusal([root!, { ...a!, version: 0 }])).toBe('plan-verify: version');
  });

  it('refuses a cycle without looping', () => {
    const root = node(null);
    const a = node(root);
    const b = node(a);
    const looped = { ...a, parentId: b.id };
    expect(refusal([root, looped, b])).toBe('plan-verify: cycle');
  });
});

describe('measurePlan', () => {
  const limits = { maxNodes: 32, maxDepth: 8, maxChildren: 6 };

  it('counts depth below the root from the whole path', () => {
    const nodes = chain(5);
    expect(measurePlan(nodes, limits)).toEqual({
      nodes: 5,
      maxDepth: 4,
      maxChildren: 1,
      violations: [],
    });
  });

  it('counts a new chain below a captured non-root node with its real ancestry', () => {
    const base = chain(7);
    const extra = node(base[6]!);
    const deeper = node(extra);
    expect(measurePlan([...base, extra, deeper], limits).maxDepth).toBe(8);
  });

  it('passes at the depth limit and fails one past it', () => {
    expect(measurePlan(chain(9), limits).violations).toEqual([]);
    expect(measurePlan(chain(10), limits).violations).toEqual(['depth']);
  });

  it('counts the nodes the patch touched against maxNodes, not the whole plan', () => {
    const root = node(null);
    const kids = (n: number) => Array.from({ length: n }, () => node(root));
    const wide = { ...limits, maxChildren: 100 };
    const big = [root, ...kids(40)];
    expect(measurePlan(big, wide, { touched: 0 }).violations).toEqual([]);
    expect(measurePlan(big, wide, { touched: 32 }).violations).toEqual([]);
    expect(measurePlan(big, wide, { touched: 33 }).violations).toEqual(['nodes']);
    expect(measurePlan(big, wide).nodes).toBe(41);
  });

  it('passes at the breadth limit and fails one past it', () => {
    const root = node(null);
    const kids = (n: number) => Array.from({ length: n }, () => node(root));
    expect(measurePlan([root, ...kids(6)], limits)).toMatchObject({
      maxChildren: 6,
      violations: [],
    });
    expect(measurePlan([root, ...kids(7)], limits).violations).toEqual(['breadth']);
  });

  it('rejects depth and breadth only when the patch worsens a captured excess', () => {
    const root = node(null);
    const kids = Array.from({ length: 7 }, () => node(root));
    const nodes = [root, ...kids];
    expect(measurePlan(nodes, limits).violations).toEqual(['breadth']);
    expect(measurePlan(nodes, limits, { baseline: nodes }).violations).toEqual([]);
    const eight = [...nodes, node(root)];
    expect(measurePlan(eight, limits, { baseline: nodes }).violations).toEqual(['breadth']);
    const deep = chain(10);
    expect(measurePlan(deep, limits, { baseline: deep }).violations).toEqual([]);
    expect(measurePlan(deep, limits, { baseline: deep.slice(0, 9) }).violations).toEqual(['depth']);
  });

  it('judges breadth per parent against the captured state', () => {
    const root = node(null);
    const a = node(root);
    const b = node(root);
    const aKids = Array.from({ length: 7 }, () => node(a));
    const bKids = Array.from({ length: 3 }, () => node(b));
    const before = [root, a, b, ...aKids, ...bKids];
    const more = (parent: PlanNodeSkeleton, n: number) =>
      Array.from({ length: n }, () => node(parent));
    const measure = (after: PlanNodeSkeleton[]) =>
      measurePlan(after, limits, { baseline: before }).violations;
    expect(measure(before)).toEqual([]);
    expect(measure([...before, ...more(b, 4)])).toEqual(['breadth']);
    expect(measure([...before, ...more(b, 3)])).toEqual([]);
    expect(measure([...before, ...more(a, 1)])).toEqual(['breadth']);
    const moved = before.map((n) => (n === aKids[0] ? { ...n, parentId: b.id } : n));
    expect(measure(moved)).toEqual([]);
  });

  it('judges depth per node against the captured state', () => {
    const deep = chain(10);
    const side = node(deep[0]!);
    const before = [...deep, side];
    const grow = (n: number) => {
      const out: PlanNodeSkeleton[] = [];
      for (let i = 0; i < n; i++) out.push(node(out[i - 1] ?? side));
      return out;
    };
    const measure = (after: PlanNodeSkeleton[]) =>
      measurePlan(after, limits, { baseline: before }).violations;
    expect(measure(before)).toEqual([]);
    expect(measure([...before, ...grow(7)])).toEqual([]);
    expect(measure([...before, ...grow(8)])).toEqual(['depth']);
    expect(measure(before.map((n) => ({ ...n, title: 'renamed' })))).toEqual([]);
  });

  it('reports every violated limit', () => {
    const nodes = chain(10);
    expect(
      measurePlan(nodes, { maxNodes: 5, maxDepth: 3, maxChildren: 0 }, { touched: 6 }).violations,
    ).toEqual(['nodes', 'depth', 'breadth']);
  });
});

describe('verifyPlanPatch refuses a captured state before any database use', () => {
  const guard = new Proxy(
    {},
    {
      get: () => {
        throw new Error('database touched');
      },
    },
  ) as unknown as Database;
  const limits = { maxNodes: 32, maxDepth: 8, maxChildren: 6 };
  const reply = '```json\n{"ops":[]}\n```';
  const verify = (nodes: PlanNodeSkeleton[], extra: Record<string, unknown> = {}) =>
    verifyPlanPatch(guard, { captured: { nodes, targetId: null, ...extra }, reply, limits });
  const badState = { status: 'unavailable', code: 'bad_state' };

  it('refuses a non-uuid id', async () => {
    const [root, a] = chain(2);
    const id = 'not-a-uuid';
    expect(await verify([root!, { ...a!, id, path: planNodePath(root!.path, id) }])).toEqual(
      badState,
    );
  });

  it('refuses a version above int4, an ordinal above int4 and an unknown enum value', async () => {
    const [root, a] = chain(2);
    expect(await verify([root!, { ...a!, version: 2147483648 }])).toEqual(badState);
    expect(await verify([root!, { ...a!, ordinal: 2147483648 }])).toEqual(badState);
    expect(await verify([root!, { ...a!, kind: 'bogus' as never }])).toEqual(badState);
    expect(await verify([root!, { ...a!, status: 'bogus' as never }])).toEqual(badState);
    expect(await verify([root!, { ...a!, createdBy: 'bogus' as never }])).toEqual(badState);
  });

  it('refuses an empty or over-long title', async () => {
    const [root, a] = chain(2);
    expect(await verify([root!, { ...a!, title: '' }])).toEqual(badState);
    expect(await verify([root!, { ...a!, title: 'x'.repeat(513) }])).toEqual(badState);
  });

  it('refuses an edge whose end is not a captured node', async () => {
    const [root, a] = chain(2);
    const edges = [{ fromId: a!.id, toId: randomUUID(), kind: 'depends_on' }];
    expect(await verify([root!, a!], { edges })).toEqual(badState);
  });

  it('refuses a captured plan above the node cap, which is injectable', async () => {
    expect(MAX_CAPTURED_NODES).toBe(5000);
    const nodes = chain(4);
    const out = await verifyPlanPatch(guard, {
      captured: { nodes, targetId: null },
      reply,
      limits: { ...limits, caps: { maxCapturedNodes: 3 } },
    });
    expect(out).toEqual(badState);
  });

  it('refuses an over-long reply as a parse failure without a database', async () => {
    expect(MAX_REPLY_BYTES).toBe(1024 * 1024);
    const out = await verifyPlanPatch(guard, {
      captured: { nodes: chain(2), targetId: null },
      reply: 'x'.repeat(11),
      limits: { ...limits, caps: { maxReplyBytes: 10 } },
    });
    expect(out).toEqual({ status: 'rejected', code: 'parse' });
  });
});
