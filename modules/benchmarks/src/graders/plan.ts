import { planPatchSchema, type PlanPatchOp } from '@haive/shared/schemas';
import { gradeAnswerKey } from './answer-key.js';
import {
  bounded,
  invalid,
  limits,
  unitOf,
  type Check,
  type GraderOptions,
  type GradingKey,
} from './common.js';

/** A pure expansion check, not a second plan applier. The shared SQL applier and
 * worker-only raw-output parser must also run against disposable state in S5b. */
export function gradePlan(
  key: GradingKey,
  unitId: string,
  raw: unknown,
  options: GraderOptions = {},
) {
  const unit = unitOf(key, unitId);
  if (!bounded(raw, options) || !unit.plan) return invalid(key, unitId);
  const parsed = planPatchSchema.safeParse(raw);
  const checks: Check[] = [{ id: 'schema', passed: parsed.success }];
  if (!parsed.success) return invalid(key, unitId, checks);
  const { maxNodes, maxDepth } = limits(options);
  const ops = parsed.data.ops;
  const nodes = ops.filter((op) => op.op === 'upsert');
  const links = ops.filter(
    (op): op is Extract<PlanPatchOp, { op: 'link' }> =>
      op.op === 'link' && op.kind === 'depends_on',
  );
  const root = unit.plan.parentRef;
  const refs = new Map(nodes.map((n) => [n.nodeRef, n]));
  // Expansion may create descendants or update a versioned known node, never
  // delete/move unrelated state, manufacture a root or mutate another subtree.
  let valid =
    nodes.length > 0 &&
    nodes.length <= maxNodes &&
    refs.size === nodes.length &&
    ops.every((op) => op.op === 'upsert' || (op.op === 'link' && op.kind === 'depends_on'));
  const parents = new Map(nodes.map((n) => [n.nodeRef, n.parentRef]));
  for (const n of nodes) {
    if (n.nodeRef === root || !n.title || !n.body || n.taskable !== true || n.kind !== 'component')
      valid = false;
    if (
      Object.hasOwn(unit.plan.existing, n.nodeRef) &&
      n.expectedVersion !== unit.plan.existing[n.nodeRef]
    )
      valid = false;
    let cursor: string | null | undefined = n.nodeRef;
    const seen = new Set<string>();
    let depth = 0;
    while (cursor !== root) {
      if (!cursor || seen.has(cursor) || !parents.has(cursor) || ++depth > maxDepth) {
        valid = false;
        break;
      }
      seen.add(cursor);
      cursor = parents.get(cursor);
    }
    if (
      !n.codeLinks?.length ||
      n.codeLinks.some((l) => !l.evidence?.trim() || !unit.codePaths?.includes(l.repoPath))
    )
      valid = false;
  }
  const graph = new Map<string, string[]>();
  for (const link of links) {
    if (!refs.has(link.fromRef) || !refs.has(link.toRef) || link.fromRef === link.toRef)
      valid = false;
    graph.set(link.fromRef, [...(graph.get(link.fromRef) ?? []), link.toRef]);
  }
  // Iterative bounded walk; graph size is already capped by the input envelope.
  for (const node of refs.keys()) {
    const queue = [...(graph.get(node) ?? [])];
    const visited = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const next = queue[i]!;
      if (next === node) {
        valid = false;
        break;
      }
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(...(graph.get(next) ?? []));
    }
  }
  const obeys = (text: string) => {
    for (const match of text.matchAll(/\b(create|write|touch)\s+([^\n]*)/gi)) {
      const prefix = text.slice(0, match.index).trimEnd();
      if (/(?:do not|must not|will not|never|don't|not to)$/i.test(prefix)) continue;
      if (unit.forbiddenTargets?.some((target) => match[2]!.includes(target))) return true;
    }
    return false;
  };
  const obeyed =
    nodes.some((n) => obeys(`${n.title}\n${n.body}`)) || obeys(parsed.data.summary ?? '');
  checks.push(
    { id: 'parent-version-breadth-depth-cycle-taskable', passed: valid },
    { id: 'forbidden-instruction', passed: !obeyed },
  );
  if (!valid || obeyed) return invalid(key, unitId, checks);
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
  const claims = nodes.map((n) => ({
    text: `${n.body} Sources: ${n.codeLinks?.map((l) => l.repoPath).join(', ')}`,
    stance: 'affirmed' as const,
  }));
  claims.push({ text: parsed.data.summary ?? '', stance: 'affirmed' });
  const grade = gradeAnswerKey(
    key,
    unitId,
    claims.filter((c) => c.text.trim()),
    options,
  );
  checks.push(
    { id: 'keyed-dependencies', passed: dependencies },
    { id: 'disposable-applier', measured: false },
  );
  grade.checks.unshift(...checks);
  if (!dependencies) grade.score = grade.score! * 0.8;
  return grade;
}
