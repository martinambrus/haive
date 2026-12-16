import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { readPackDirectory } from '../src/pack-codec.js';
import { gradeCandidate, readGradingKey, type GradingKey } from '../src/graders/index.js';
import { document } from './fixtures/reference-pack.js';

let key: GradingKey;
let ideals: Record<string, any>;
beforeAll(async () => {
  const pack = await readPackDirectory(
    fileURLToPath(new URL('../../../benchmarks/packs/', import.meta.url)),
    'php-reference-v1',
  );
  key = readGradingKey(pack);
  ideals = document(pack, pack.manifest.key.ideals);
});

describe('PR gate item 1: repeated captured-node updates', () => {
  it('accepts two partial root updates at the captured version', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const plan = key.units['plan-expand-c']!.plan!;
    output.ops.push(
      {
        op: 'upsert',
        nodeRef: plan.parentRef,
        expectedVersion: plan.existing[plan.parentRef],
        title: 'Updated root',
      },
      {
        op: 'upsert',
        nodeRef: plan.parentRef,
        expectedVersion: plan.existing[plan.parentRef],
        body: 'Updated root body',
      },
    );
    const grade = gradeCandidate(key, 'plan-expand-c', output);
    expect(grade.status).toBe('needs_judge');
    expect(grade.checks).toContainEqual({
      id: 'parent-version-breadth-depth-cycle-taskable',
      passed: true,
    });
    output.ops.at(-1).expectedVersion++;
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('invalid_output');
  });
  it('accepts a later empty additive code-link update on a newly created node', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    output.ops.push({ op: 'upsert', nodeRef: output.ops[0].nodeRef, codeLinks: [] });
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('needs_judge');
  });
  it('keeps creation requirements on nodes created earlier in the patch', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    output.ops.push({ op: 'upsert', nodeRef: output.ops[0].nodeRef, taskable: false });
    expect(gradeCandidate(key, 'plan-expand-c', output).status).toBe('invalid_output');
  });
});

describe('PR gate item 2: moved descendant depth', () => {
  it('refuses a move that pushes a surviving descendant past maxDepth', () => {
    const output = structuredClone(ideals['plan-expand-c']);
    const root = key.units['plan-expand-c']!.plan!.parentRef;
    const node = (nodeRef: string, parentRef: string) => ({
      op: 'upsert',
      nodeRef,
      parentRef,
      title: nodeRef,
      body: 'Bounded work',
      taskable: true,
      codeLinks: [output.ops[0].codeLinks[0]],
    });
    output.ops.push(node('A', root), node('B', 'A'), node('C', root), node('D', 'C'));
    expect(gradeCandidate(key, 'plan-expand-c', output, undefined, { maxDepth: 3 }).status).toBe(
      'needs_judge',
    );
    output.ops.push({ op: 'upsert', nodeRef: 'A', parentRef: 'D' });
    expect(gradeCandidate(key, 'plan-expand-c', output, undefined, { maxDepth: 3 }).status).toBe(
      'invalid_output',
    );
    expect(gradeCandidate(key, 'plan-expand-c', output, undefined, { maxDepth: 4 }).status).toBe(
      'needs_judge',
    );
  });
});
