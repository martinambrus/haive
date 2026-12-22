import { describe, expect, it } from 'vitest';
import { GRADER_VERSION, gradeCandidate, type GradingKey } from '../src/graders/index.js';
import { sha256 } from '../src/pack-codec.js';

const UNIT = 'plan-a';
const PATH = 'src/a.php';
const key = {
  version: GRADER_VERSION,
  allowedExtras: 'weight 0; no credit and no penalty',
  evidenceRule: 'x',
  units: {
    [UNIT]: {
      kind: 'plan',
      codePaths: [PATH],
      plan: { parentRef: 'root', existing: { root: 1, other: 3 }, dependencies: [] },
      criteria: ['a', 'b', 'c'].map((id) => ({
        id: `crit-${id}`,
        weight: 10,
        difficulty: 'easy',
        penalty: false,
        judged: { fact: `The plan states fact ${id}` },
      })),
    },
  },
  controls: {},
  keyHash: sha256('key'),
  previousKeyHash: null,
} as unknown as GradingKey;

type Op = Record<string, unknown>;
const node = (nodeRef: string, extra: Op = {}): Op => ({
  op: 'upsert',
  nodeRef,
  parentRef: 'root',
  title: `Title ${nodeRef}`,
  body: `Body ${nodeRef}`,
  ...extra,
});
const link = (fromRef: string, toRef: string, kind: string): Op => ({
  op: 'link',
  fromRef,
  toRef,
  kind,
});
/** What the plan-expand prompt asks for: unbuilt nodes, a decision, a node still to be split. */
const patch = (): Op[] => [
  node('store'),
  node('choice', { kind: 'decision' }),
  node('wide', { taskable: false }),
  link('store', 'choice', 'depends_on'),
  link('wide', 'store', 'depends_on'),
  link('wide', 'other', 'affects'),
];
const grade = (ops: Op[]) => gradeCandidate(key, UNIT, { ops, summary: 'Expansion' });

describe('plan structure', () => {
  it('accepts new nodes without links, of any kind, taskable or not', () => {
    const result = grade(patch());
    expect(result.status).toBe('needs_judge');
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        id: 'parent-version-breadth-depth-cycle-taskable',
        passed: true,
      }),
    );
  });
  it.each<[string, (ops: Op[]) => void]>([
    ['a missing title', (ops) => delete ops[0]!.title],
    ['a missing body', (ops) => delete ops[0]!.body],
    ['an unknown parent', (ops) => (ops[0]!.parentRef = 'foreign')],
    [
      'a wrong version',
      (ops) => ops.push({ op: 'upsert', nodeRef: 'other', expectedVersion: 2, title: 'Other' }),
    ],
    ['a cycle', (ops) => ops.push(link('choice', 'wide', 'depends_on'))],
    ['a given link without evidence', (ops) => (ops[0]!.codeLinks = [{ repoPath: PATH }])],
    [
      'a given link to an unknown path',
      (ops) => (ops[0]!.codeLinks = [{ repoPath: 'src/other.php', evidence: 'it is there' }]),
    ],
  ])('still refuses %s', (_name, change) => {
    const ops = patch();
    change(ops);
    expect(grade(ops).status).toBe('invalid_output');
  });
});
