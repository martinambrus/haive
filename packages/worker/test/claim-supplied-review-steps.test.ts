import { beforeEach, describe, expect, it, vi } from 'vitest';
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

beforeEach(() => {
  issues = [];
  outputs.clear();
  outputs.set('01-worktree-setup', { worktreePath: '/w', sandboxWorktreePath: '/workspace' });
});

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
});
