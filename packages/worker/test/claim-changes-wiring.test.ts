import { describe, expect, it, vi } from 'vitest';
import type { DagCoderContext, StepContext } from '../src/step-engine/step-definition.js';

const read = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  readWaiterChanges: read,
}));
vi.mock('../src/step-engine/single-claim.js', async (original) => ({
  ...(await original<object>()),
  readSingleClaimOutcome: async () => ({ kind: 'implement' }),
}));
vi.mock('../src/step-engine/steps/workflow/_screenshots.js', async (original) => ({
  ...(await original<object>()),
  ensureScreenshotsDir: async () => {},
  resolveScreenshotRoot: async () => '/fixture/shots',
}));
vi.mock('../src/step-engine/steps/workflow/_app-runtime.js', async (original) => ({
  ...(await original<object>()),
  ensureAppServing: async () => ({ mode: 'none', url: '' }),
}));

import { fixCoderPrompt } from '../src/step-engine/dag-executor.js';
import { dagExecuteStep } from '../src/step-engine/steps/workflow/06c-dag-execute.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { phase4ValidateStep } from '../src/step-engine/steps/workflow/07b-phase-4-validate.js';
import { browserVerifyStep } from '../src/step-engine/steps/workflow/08a-browser-verify.js';

read.mockResolvedValue([{ files: ['src/taken.ts'], truncated: false }]);
const HEADER = '=== Already changed by another task ===';
const context = (rerunGeneration?: number) =>
  ({
    db: {},
    taskId: 'task',
    repoPath: '/fixture',
    workspacePath: '/fixture',
    round: 0,
    rerunGeneration,
    logger: { info: vi.fn(), warn: vi.fn() },
    throwIfCancelled() {},
    emitProgress: async () => {},
  }) as unknown as StepContext;

describe('claim changes wiring', () => {
  it('prints the block in the DAG coder prompt', () => {
    const issue = {
      issueKey: 'ISSUE-1',
      title: 't',
      description: '',
      spec: '',
      specCondensed: false,
      specSections: [],
      acceptanceCriteria: [],
      provides: '',
      sandboxWorktreePath: '/w',
      planImpact: '',
      claimChanges: 'CLAIM-BLOCK',
    } as DagCoderContext;
    expect(dagExecuteStep.dagExecute!.buildCoderPrompt(issue, '')).toContain('CLAIM-BLOCK');
  });

  it('prints the block in the DAG review fix coder prompt', () => {
    const issue = { issueKey: 'ISSUE-1', title: 't', filesModified: [] } as unknown as Parameters<
      typeof fixCoderPrompt
    >[0];
    expect(fixCoderPrompt(issue, [], 'spec', [], 'CLAIM-BLOCK')).toContain('CLAIM-BLOCK');
  });

  it('loads in 07 prepare only for a runner pass', async () => {
    const run = async (rerunGeneration?: number) => {
      const detected = { taskBrief: 'brief', spec: '', specView: '', round: 0 };
      const ctx = context(rerunGeneration);
      await phase2ImplementStep.llm!.prepare!({ ctx, detected, formValues: {} } as never);
      return phase2ImplementStep.llm!.buildPrompt({ detected, formValues: {} } as never);
    };
    read.mockClear();
    expect(await run(undefined)).not.toContain(HEADER);
    expect(read).not.toHaveBeenCalled();
    expect(await run(0)).toContain(HEADER);
  });

  it('prints the block in the 07b fixer prompt after prepare', async () => {
    const detected = {
      taskBrief: 'brief',
      dependencyPolicy: {},
      browserTesting: false,
      implementationFiles: ['a.ts'],
      spec: 'spec',
      sandboxWorktreePath: '/w',
      reviewDimensionIds: [],
    };
    await phase4ValidateStep.llm!.prepare!({ ctx: context(0), detected } as never);
    const text = phase4ValidateStep.loop!.buildIterationPrompt!({
      detected,
      iteration: 1,
      previousIterations: [],
    } as never);
    expect(text).toContain(HEADER);
  });

  it('prints the block in the 08a fixer prompt after prepare', async () => {
    const detected = { mode: 'mcp', spec: 'spec', appUrl: 'http://x' };
    await browserVerifyStep.llm!.prepare!({ ctx: context(0), detected } as never);
    const text = browserVerifyStep.loop!.buildIterationPrompt!({
      detected,
      iteration: 1,
      previousIterations: [],
    } as never);
    expect(text).toContain(HEADER);
  });
});
