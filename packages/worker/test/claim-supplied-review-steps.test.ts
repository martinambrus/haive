import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StepContext, StepDefinition } from '../src/step-engine/step-definition.js';

// A waiter whose holders delivered everything has no change of its own (cross-task claims): the
// review steps refuse an empty change set, and the simplifier would fill it with other work.
const outputs = new Map<string, unknown>();
vi.mock('../src/step-engine/steps/onboarding/_helpers.js', async (original) => ({
  ...(await original<object>()),
  loadPreviousStepOutput: async (_db: unknown, _task: unknown, id: string) =>
    outputs.has(id) ? { output: outputs.get(id) } : null,
}));

const { codeSimplifyStep } = await import('../src/step-engine/steps/workflow/07a-code-simplify.js');
const { phase4ValidateStep } =
  await import('../src/step-engine/steps/workflow/07b-phase-4-validate.js');
const { codeReviewStep } = await import('../src/step-engine/steps/workflow/08c-code-review.js');
const { codeAuditStep } = await import('../src/step-engine/steps/workflow/08c2-code-audit.js');
const { adversarialQaStep } =
  await import('../src/step-engine/steps/workflow/08d-adversarial-qa.js');

const steps = [
  codeSimplifyStep,
  phase4ValidateStep,
  codeReviewStep,
  codeAuditStep,
  adversarialQaStep,
] as StepDefinition[];
let issues: { resolution: string | null }[] = [];
const ctx = {
  taskId: 'task',
  db: {
    select: () => ({ from: () => ({ where: async () => issues }) }),
    query: {
      tasks: {
        findFirst: async () => ({
          simplifyCode: true,
          broadAudit: true,
          adversarialQaLevel: 'poc',
        }),
      },
    },
  },
} as unknown as StepContext;
const ran = async () =>
  Promise.all(steps.map(async (step) => (step.shouldRun ? await step.shouldRun(ctx) : true)));

const supplied = 'supplied_by_holder';
const done = (source: string) => outputs.set('07-phase-2-implement', { source });
const dag = (...resolutions: (string | null)[]) => {
  issues = resolutions.map((resolution) => ({ resolution }));
};

let tree = '';
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: tree,
    stdio: 'pipe',
  });
const commit = (file: string) => {
  writeFileSync(join(tree, file), `${file}\n`);
  git('add', file);
  git('commit', '-q', '-m', file);
};
const useTree = (worktreePath: string) =>
  outputs.set('01-worktree-setup', {
    worktreePath,
    sandboxWorktreePath: '/workspace',
    baseBranch: 'main',
  });

beforeEach(() => {
  issues = [];
  outputs.clear();
  // The task's branch after its sync: the holder's work came in from the local base branch.
  tree = mkdtempSync(join(tmpdir(), 'claim-supplied-'));
  git('init', '-q', '-b', 'main');
  commit('base.ts');
  git('checkout', '-q', '-b', 'task');
  git('checkout', '-q', 'main');
  commit('holder.ts');
  git('checkout', '-q', 'task');
  git('merge', '-q', '--no-ff', '-m', 'sync', 'main');
  useTree(tree);
});
afterEach(() => rmSync(tree, { recursive: true, force: true }));

describe('review steps and a task whose holders delivered its work', () => {
  it.each([
    ['a single-agent step ends claim_supplied', () => done('claim_supplied')],
    ['every DAG issue was supplied', () => dag(supplied, supplied)],
    [
      'every DAG issue was supplied and 07 was skipped',
      () => {
        outputs.set('07-phase-2-implement', null);
        dag(supplied);
      },
    ],
  ])('skips them when %s', async (_name, arrange) => {
    arrange();
    expect(await ran()).toEqual(steps.map(() => false));
  });

  it.each([
    ['an implementation ran', () => done('llm')],
    ['nothing was recorded yet', () => dag()],
    ['only part of the DAG was supplied', () => dag(supplied, null)],
    ['a dropped issue was not delivered', () => dag(supplied, 'claim_undelivered')],
    [
      'a fix pass implemented after a supplied DAG',
      () => {
        done('llm');
        dag(supplied);
      },
    ],
  ])('runs them when %s', async (_name, arrange) => {
    arrange();
    expect(await ran()).toEqual(steps.map(() => true));
  });

  it.each([
    ['uncommitted', () => writeFileSync(join(tree, 'late.test.ts'), 'x\n')],
    ['committed', () => commit('late.test.ts')],
    ['deleted', () => git('rm', '-q', 'base.ts')],
  ])('runs them once a later step left %s work of its own', async (_name, change) => {
    done('claim_supplied');
    change();
    expect(await ran()).toEqual(steps.map(() => true));
    outputs.delete('07-phase-2-implement');
    dag(supplied);
    expect(await ran()).toEqual(steps.map(() => true));
  });

  it('runs them when the change cannot be read', async () => {
    done('claim_supplied');
    useTree(join(tree, 'gone'));
    expect(await ran()).toEqual(steps.map(() => true));
  });
});
