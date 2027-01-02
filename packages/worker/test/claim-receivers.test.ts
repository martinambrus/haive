import { expect, it } from 'vitest';
import { StepRegistry } from '../src/step-engine/registry.js';
import { receivesDagNotices } from '../src/step-engine/claim-notice-pass.js';
import {
  receivesMiningNotices,
  receivesRepairNotices,
  receivesClaimNotices,
} from '../src/step-engine/step-runner.js';
import { registerWorkflowSteps } from '../src/step-engine/steps/workflow/index.js';

const registry = new StepRegistry();
registerWorkflowSteps(registry);

it('requires a receipt decision for every workflow LLM step', () => {
  const decisions = Object.fromEntries(
    registry
      .listByWorkflow('workflow')
      .filter((step) => step.llm)
      .map((step) => [step.metadata.id, receivesClaimNotices(step) ? 'receive' : 'exclude']),
  );
  expect(decisions).toEqual({
    '00-model-health-workflow': 'exclude',
    '00-triage': 'exclude',
    '00b-estimate': 'exclude',
    '01a-app-boot': 'receive',
    '01e-external-kb-sync': 'receive',
    '01f-external-plan-sync': 'exclude',
    '03-phase-0a-discovery': 'receive',
    '03b-business-requirements': 'receive',
    '03b2-humanize-requirements': 'receive',
    '04-phase-0b-pre-planning': 'receive',
    '04a-spec-audit': 'receive',
    '05-phase-0b5-spec-quality': 'receive',
    '05a-resolve-spec-warnings': 'receive',
    '06-run-config': 'exclude',
    '06b-sprint-planning': 'receive',
    '07-phase-2-implement': 'receive',
    '07a-code-simplify': 'receive',
    '07b-phase-4-validate': 'receive',
    '08a-browser-verify': 'receive',
    '08b-test-management': 'receive',
    '08c2-code-audit': 'receive',
    '10-gate-3-commit': 'exclude',
    '11-phase-8-learning': 'exclude',
    '11f-plan-reconcile': 'exclude',
    '13-pr-wait': 'exclude',
  });
});

it.each([{ disableTools: true }, { toolProfile: 'none' as const }])(
  'excludes a coding spec with %o',
  (flags) => {
    const step = registry.require('07-phase-2-implement');
    expect(receivesClaimNotices({ ...step, llm: { ...step.llm!, ...flags } })).toBe(false);
  },
);

it('walks every workflow dispatch arm and its repair eligibility', () => {
  const workflow = registry.listByWorkflow('workflow');
  const dag = registry.require('06c-dag-execute');
  expect(workflow.filter((s) => s.dagExecute).map((s) => s.metadata.id)).toEqual([dag.metadata.id]);
  for (const role of ['issue', 'reviewer', 'coder', 'issue_advisor'] as const) {
    expect(receivesDagNotices(dag, role, ['tool_use'])).toBe(role !== 'issue_advisor');
    expect(receivesDagNotices(dag, role, [])).toBe(false);
  }
  const mining = workflow.filter((s) => s.agentMining);
  expect(mining.map((s) => s.metadata.id).sort()).toEqual([
    '03-phase-0a-discovery',
    '08c-code-review',
    '08d-adversarial-qa',
    '08e-insights-triage',
    '11d-skill-sync',
  ]);
  for (const step of mining) {
    const agent = { agentId: 'worker', agentTitle: null, prompt: 'work' };
    expect(receivesMiningNotices(step, agent), step.metadata.id).toBe(
      !['08e-insights-triage', '11d-skill-sync'].includes(step.metadata.id),
    );
    expect(receivesMiningNotices(step, { ...agent, capabilities: [] })).toBe(false);
    expect(receivesMiningNotices(step, { ...agent, replayVerbatim: true })).toBe(false);
    expect(receivesMiningNotices(step, { ...agent, fromStoredPrompt: true })).toBe(false);
    expect(
      receivesMiningNotices(
        { ...step, metadata: { ...step.metadata, workflowType: 'onboarding' } },
        agent,
      ),
    ).toBe(false);
    expect(receivesRepairNotices(step), step.metadata.id).toBe(
      step.metadata.id !== '11d-skill-sync',
    );
  }
  expect(
    receivesMiningNotices(registry.require('08e-insights-triage'), {
      agentId: 'triage-insight-batch-v1-abc-1',
      agentTitle: null,
      prompt: 'triage',
    }),
  ).toBe(false);
  for (const step of workflow.filter((s) => !s.dagExecute && !s.agentMining)) {
    expect(receivesRepairNotices(step), step.metadata.id).toBe(receivesClaimNotices(step));
  }
});
