import { describe, expect, it, vi } from 'vitest';
import { parseTriageOutput } from '../src/step-engine/steps/workflow/00-triage.js';
import { parseNativeTriageObject } from '@haive/module-benchmarks/graders';

// These collaborators are unused by the parser; avoid loading the step registry
// and git/sandbox graph just to compare a pure parsed-object branch.
vi.mock('../src/step-engine/derived-path.js', () => ({ pinDerivedWorkflowPath: vi.fn() }));
vi.mock('../src/step-engine/steps/workflow/01-worktree-setup.js', () => ({ isBugBranch: vi.fn() }));

// S5a accepts already parsed outputs; the worker owns raw/fenced JSON repair.
// This compares the real production parser's object branch, not a copied oracle.
describe('benchmark triage object-parser parity', () => {
  it.each([
    null,
    undefined,
    {},
    [],
    0,
    true,
    { recommended: 'other' },
    { recommended: 'quick_bugfix' },
    { recommended: 'plan_tasklist', rationale: 42, confidence: 'invented' },
    { recommended: 'full_workflow', rationale: 'Coordinated transactions' },
    {
      recommended: 'quick_bugfix',
      plan_candidate: { reason: ' split ', parts: [' first ', '', 2, 'second'] },
    },
    { recommended: 'quick_bugfix', plan_candidate: { reason: '', parts: ['a', 'b'] } },
    { recommended: 'quick_bugfix', plan_candidate: 'irrelevant' },
    { recommended: 'quick_bugfix', plan_candidate: { reason: 'split', parts: ['a'] } },
  ])('matches native parsed value %#', (raw) => {
    expect(parseNativeTriageObject(raw)).toEqual(parseTriageOutput(raw));
  });
});
