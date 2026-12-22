import { planPatchSchema, type PlanPatchOp } from '@haive/shared/schemas';
import { normalizeOpRefs, isPlanNodeId } from '@haive/shared/plan';
import {
  bounded,
  result,
  sourceFields,
  invalid,
  limits,
  unitOf,
  type Check,
  type GraderOptions,
  type GradingKey,
} from './common.js';

/** A pure expansion check, not a second plan applier. The shared SQL applier and
 * worker-only raw-output parser must also run against disposable state in S5b. */
type Link = { repoPath: string; symbol?: string | null; role?: unknown };
/** Mirrors the shared applier's writeCodeLinks: links are keyed by repoPath and symbol, a later
 * link updates its key (keeping a role it does not name), and an empty or absent list changes
 * nothing. */
function mergeCodeLinks<T extends Link>(previous: T[] | undefined, next: T[] | undefined) {
  if (!next?.length) return previous;
  const keyOf = (l: Link) => `${l.repoPath}\0${l.symbol ?? ''}`;
  const merged = new Map((previous ?? []).map((l) => [keyOf(l), l]));
  for (const l of next) {
    const old = merged.get(keyOf(l));
    merged.set(keyOf(l), old && l.role === undefined ? { ...l, role: old.role } : l);
  }
  return [...merged.values()];
}
export function gradePlan(
  key: GradingKey,
  unitId: string,
  raw: unknown,
  options: GraderOptions = {},
) {
  const unit = unitOf(key, unitId);
  if (!bounded(raw, options) || !unit.plan) return invalid(key, unitId, [], options);
  const parsed = planPatchSchema.safeParse(raw);
  const checks: Check[] = [{ id: 'schema', passed: parsed.success }];
  if (!parsed.success) return invalid(key, unitId, checks, options);
  const { maxNodes, maxDepth } = limits(options);
  const root = unit.plan.parentRef;
  const ops = normalizeOpRefs(parsed.data.ops).map((op) => {
    const ref = (r: string) => (r === 'self' ? root : r);
    switch (op.op) {
      case 'upsert':
        return {
          ...op,
          nodeRef: ref(op.nodeRef),
          ...(typeof op.parentRef === 'string' ? { parentRef: ref(op.parentRef) } : {}),
        };
      case 'delete':
        return { ...op, nodeRef: ref(op.nodeRef) };
      default:
        return { ...op, fromRef: ref(op.fromRef), toRef: ref(op.toRef) };
    }
  });
  type Upsert = Extract<PlanPatchOp, { op: 'upsert' }>;
  const refs = new Map<string, Upsert>();
  const known = new Set([root, ...Object.keys(unit.plan.existing)]);
  const dead = new Set<string>();
  const created = new Set<string>();
  const parents = new Map<string, string | null | undefined>();
  const edges = new Map<string, Extract<PlanPatchOp, { op: 'link' }>>();
  const edgeId = (e: { fromRef: string; toRef: string; kind: string }) =>
    [e.fromRef, e.toRef, e.kind].join('\0');
  const live = (r: string) => !dead.has(r) && (known.has(r) || refs.has(r));
  let valid = true;
  const ancestry = (r: string) => {
    const seen = new Set<string>();
    let cursor: string | null | undefined = r;
    while (cursor && cursor !== root) {
      if (seen.has(cursor) || seen.size >= maxDepth) {
        valid = false;
        break;
      }
      seen.add(cursor);
      const child: string = cursor;
      cursor = parents.get(child);
      // A captured node's own parent is not in the key: its ancestry awaits the disposable applier.
      if (cursor === undefined && known.has(child)) break;
      if (!cursor) valid = false;
    }
    return seen;
  };
  // Follows recorded parents through the expansion root as well, so a move beneath a node's own
  // descendant is refused wherever the patch itself proves that ancestry.
  const descendsFrom = (r: string, target: string) => {
    const seen = new Set<string>();
    for (let c: string | null | undefined = r; c && !seen.has(c); c = parents.get(c)) {
      if (c === target) return true;
      seen.add(c);
    }
    return false;
  };
  for (const op of ops) {
    if (op.op === 'upsert') {
      const existing = live(op.nodeRef);
      if (dead.has(op.nodeRef)) {
        valid = false;
        continue;
      }
      if (!existing) {
        created.add(op.nodeRef);
        if (isPlanNodeId(op.nodeRef)) valid = false;
      }
      if (
        existing &&
        known.has(op.nodeRef) &&
        op.expectedVersion !== unit.plan.existing[op.nodeRef]
      )
        valid = false;
      const previous = refs.get(op.nodeRef);
      const node = {
        ...previous,
        ...op,
        codeLinks: mergeCodeLinks(previous?.codeLinks, op.codeLinks),
      };
      if (!existing && (!op.parentRef || !live(op.parentRef) || !op.title)) valid = false;
      if (op.parentRef === null) {
        // The applier accepts null only where it leaves a node at the plan root. The key records
        // captured versions, not parents, so that check is the disposable applier's; a created or
        // already moved node taking null is a promotion either way.
        if (!known.has(op.nodeRef) || parents.get(op.nodeRef)) valid = false;
      } else if (op.parentRef !== undefined) {
        if (
          !live(op.parentRef) ||
          op.parentRef === op.nodeRef ||
          ancestry(op.parentRef).has(op.nodeRef) ||
          descendsFrom(op.parentRef, op.nodeRef)
        )
          valid = false;
        parents.set(op.nodeRef, op.parentRef);
      }
      if (created.has(op.nodeRef) && (!node.title || !node.body)) valid = false;
      // Links are optional, since nothing unbuilt has code to name; a link that is given is checked.
      if (node.codeLinks?.some((l) => !l.evidence?.trim() || !unit.codePaths?.includes(l.repoPath)))
        valid = false;
      refs.set(op.nodeRef, node);
      ancestry(op.nodeRef);
    } else if (op.op === 'delete') {
      if (
        !live(op.nodeRef) ||
        op.nodeRef === root ||
        [...parents.values()].includes(op.nodeRef) ||
        op.expectedVersion !== (unit.plan.existing[op.nodeRef] ?? 1)
      )
        valid = false;
      dead.add(op.nodeRef);
      refs.delete(op.nodeRef);
      parents.delete(op.nodeRef);
      for (const [id, e] of edges)
        if (e.fromRef === op.nodeRef || e.toRef === op.nodeRef) edges.delete(id);
    } else {
      if (!live(op.fromRef) || !live(op.toRef) || (op.op === 'link' && op.fromRef === op.toRef))
        valid = false;
      if (op.op === 'unlink') {
        edges.delete(edgeId(op));
        continue;
      }
      if (op.kind === 'depends_on') {
        if (ancestry(op.fromRef).has(op.toRef) || op.toRef === root) valid = false;
        const queue = [op.toRef],
          seen = new Set<string>();
        for (let i = 0; i < queue.length; i++) {
          const next = queue[i]!;
          if (next === op.fromRef) {
            valid = false;
            break;
          }
          if (seen.has(next)) continue;
          seen.add(next);
          queue.push(
            ...[...edges.values()]
              .filter((e) => e.kind === 'depends_on' && e.fromRef === next)
              .map((e) => e.toRef),
          );
        }
      }
      edges.set(edgeId(op), op);
    }
  }
  // A move changes every descendant's depth, including nodes not updated again.
  for (const ref of new Set([...known, ...refs.keys()])) if (live(ref)) ancestry(ref);
  const nodes = [...refs.values()];
  if (!nodes.length || nodes.length > maxNodes) valid = false;
  const links = [...edges.values()].filter((e) => e.kind === 'depends_on');
  checks.push({ id: 'parent-version-breadth-depth-cycle-taskable', passed: valid });
  if (!valid) return invalid(key, unitId, checks, options);
  const dependencies = unit.plan.dependencies.every((d) =>
    links.some((l) => {
      const from = refs.get(l.fromRef);
      const to = refs.get(l.toRef);
      return (
        from?.codeLinks?.some((c) => d.fromPaths.includes(c.repoPath)) &&
        to?.codeLinks?.some((c) => d.toPaths.includes(c.repoPath))
      );
    }),
  );
  // Keep the entire patch, including non-node fields, verbatim for the judge.
  const fields = sourceFields(raw);
  const excerpts = Object.fromEntries(unit.criteria.map((c) => [c.id, fields]));
  const matched = unit.criteria
    .filter(
      (c) =>
        c.structural?.kind === 'code-links' &&
        nodes.some((n) =>
          n.codeLinks?.some(
            (l) => c.structural?.kind === 'code-links' && c.structural.paths.includes(l.repoPath),
          ),
        ),
    )
    .map((c) => c.id);
  // The prompt asks for a link only where a file already implements the node, so an honest plan for
  // unbuilt work has none: where the judge reads the fact, links are reported and do not score.
  const judged = unit.criteria.filter((c) => c.judged && c.structural?.kind === 'code-links');
  checks.push(
    ...judged.map((c) => ({ id: `code-links:${c.id}`, passed: matched.includes(c.id) })),
    { id: 'keyed-dependencies', passed: dependencies },
    { id: 'disposable-applier', measured: false },
  );
  return result(key, unitId, matched, checks, {
    options,
    excerpts,
    answer: raw,
    unmatchedClaims: nodes.map((n) => n.body ?? ''),
    reportOnly: new Set(judged.map((c) => c.id)),
  });
}
