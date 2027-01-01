import { describe, expect, it, vi } from 'vitest';
import type { AgentMiningDispatch, AgentMiningSpec, LlmInvocationSpec } from '@haive/shared/step';
import type { DispatchRequest } from '../src/orchestrator/dispatcher.js';
import {
  applyTaskDecisions,
  neutraliseUnresolvedTemplateMarkers,
  type TaskDispatchDecisions,
} from '../src/orchestrator/dispatch-decisions.js';
import {
  SUBAGENT_DISALLOWED_STEP_IDS,
  llmRequestFields,
  miningDisallowedTools,
  miningRequestFields,
  miningToolProfile,
} from '../src/step-engine/dispatch-request.js';
import { planBuildStep } from '../src/step-engine/steps/plan/01-plan-build.js';
import { codeReviewStep } from '../src/step-engine/steps/workflow/08c-code-review.js';
import { triageStep } from '../src/step-engine/steps/workflow/00-triage.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { emptyMcpSurface } from '../src/sandbox/mcp-surface.js';
import {
  BASELINE_SUBAGENT_DISALLOWED_STEP_IDS,
  baselineMiningDisallowedTools,
  baselineMiningRequest,
  baselineNeutralise,
  baselineResolved,
  baselineSingletonRequest,
  baselineSnapshotToolProfile,
  type BaselineDecisions,
} from './support/dispatch-request-baseline.js';

const SINGLETON_KEYS = [
  'steeringRequested',
  'worktreeRel',
  'input',
  'toolProfile',
  'agentPool',
  'assignedAgentIds',
  'skipAgentRules',
  'invokeOpts',
] as const;
const MINING_KEYS = [
  'steeringRequested',
  'input',
  'preferVision',
  'assignedAgentIds',
  'toolProfile',
  'invokeOpts',
] as const;
const pick = (o: object, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, (o as Record<string, unknown>)[k]]));

const buildArgs = { detected: { d: 1 }, formValues: { f: 'x' } };

describe('denial set', () => {
  it('holds the same step ids and denies the same tools as production did', () => {
    expect([...SUBAGENT_DISALLOWED_STEP_IDS].sort()).toEqual(
      [...BASELINE_SUBAGENT_DISALLOWED_STEP_IDS].sort(),
    );
    for (const id of [...BASELINE_SUBAGENT_DISALLOWED_STEP_IDS, '00-triage', 'zzz'])
      expect(miningDisallowedTools(id)).toStrictEqual(baselineMiningDisallowedTools(id));
  });
});

describe('llmRequestFields', () => {
  const synthetic = (over: Partial<LlmInvocationSpec>): LlmInvocationSpec =>
    ({ requiredCapabilities: ['tool_use'], buildPrompt: () => 'p', ...over }) as LlmInvocationSpec;
  const cases: Array<[string, LlmInvocationSpec]> = [
    ['00-triage', triageStep.llm!],
    ['07-phase-2-implement', phase2ImplementStep.llm!],
    ['plain', synthetic({})],
    ['agentPool', synthetic({ agentPool: '*' })],
    ['skipAgentRules', synthetic({ skipAgentRules: true })],
    ['disableTools', synthetic({ disableTools: true })],
    ['rag_only', synthetic({ toolProfile: 'rag_only' })],
    ['none', synthetic({ toolProfile: 'none' })],
    ['capabilities', synthetic({ requiredCapabilities: ['vision', 'tool_use'] as never })],
  ];
  it.each(cases)('%s: owned keys equal the frozen baseline', (_n, spec) => {
    for (const stepId of ['00-triage', '09-qa', 'x-step']) {
      for (const effort of [null, 'high']) {
        for (const worktreeRel of [undefined, 'wt/a']) {
          const got = llmRequestFields(spec, {
            stepId,
            text: 'hello [[HAIVE_TEMPLATE_PERSONA:a]]',
            buildArgs,
            iteration: 2,
            steeringRequested: true,
            worktreeRel,
            workspacePath: '/w',
            effortLevel: effort,
          });
          const want = baselineSingletonRequest({
            stepId,
            llmSpec: spec as never,
            prompt: 'hello [[HAIVE_TEMPLATE_PERSONA:a]]',
            basePrompt: 'hello',
            steeringRequested: true,
            workspacePath: '/w',
            preferredEffort: effort,
            worktreeRel,
            assignedAgentIds: undefined,
          });
          expect(got).toStrictEqual(pick(want, SINGLETON_KEYS));
        }
      }
    }
  });
  it('asks personaIds with the build args plus the iteration', () => {
    const personaIds = vi.fn(() => ['a', 'b']);
    const got = llmRequestFields(synthetic({ personaIds }), {
      stepId: 's',
      text: 't',
      buildArgs,
      iteration: 3,
      steeringRequested: false,
      worktreeRel: undefined,
      workspacePath: '/w',
      effortLevel: null,
    });
    expect(personaIds).toHaveBeenCalledWith({ ...buildArgs, iteration: 3 });
    expect(got.assignedAgentIds).toEqual(['a', 'b']);
  });
  it('keeps the denied-tool presence of the singleton literal', () => {
    const got = llmRequestFields(synthetic({}), {
      stepId: '09-qa',
      text: 't',
      buildArgs,
      iteration: 0,
      steeringRequested: false,
      worktreeRel: undefined,
      workspacePath: '/w',
      effortLevel: null,
    });
    expect(got.invokeOpts).toStrictEqual({
      cwd: '/w',
      effortLevel: undefined,
      disallowedTools: ['Agent'],
      disableTools: undefined,
    });
  });
});

describe('miningRequestFields and miningToolProfile', () => {
  const spec = (over: Partial<AgentMiningSpec>): AgentMiningSpec =>
    ({ requiredCapabilities: ['tool_use'], ...over }) as AgentMiningSpec;
  const dispatch = (over: Partial<AgentMiningDispatch>): AgentMiningDispatch =>
    ({ agentId: 'a1', agentTitle: null, prompt: 'p', ...over }) as AgentMiningDispatch;
  const specs: Array<[string, AgentMiningSpec]> = [
    ['08c-code-review', codeReviewStep.agentMining!],
    ['01-plan-build', planBuildStep.agentMining!],
    ['plain', spec({})],
    ['rag_only', spec({ toolProfile: 'rag_only' })],
    ['none', spec({ toolProfile: 'none' })],
    ['personaIds fn', spec({ personaIds: (id: string) => [`p-${id}`] })],
  ];
  const dispatches: Array<[string, AgentMiningDispatch]> = [
    ['bare', dispatch({})],
    ['capabilities override', dispatch({ capabilities: ['vision'] as never })],
    ['preferVision true', dispatch({ preferVision: true })],
    ['preferVision false', dispatch({ preferVision: false })],
    ['personaIds', dispatch({ personaIds: ['q'] })],
    ['snapshotRef', dispatch({ snapshotRef: { id: 's' } as never })],
  ];
  describe.each(specs)('%s', (_s, sp) => {
    it.each(dispatches)('dispatch %s, classifier on/off', (_d, d) => {
      for (const classifier of [null, { inputChars: 10 }]) {
        for (const stepId of ['08c-code-review', '09-qa', 'x-step']) {
          const common = {
            stepId,
            text: 'prompt text',
            steeringRequested: false,
            workspacePath: '/w',
            effortLevel: 'low' as string | null,
          };
          const got = miningRequestFields(sp, d, { ...common, classified: classifier !== null });
          const want = baselineMiningRequest({
            ...common,
            dispatch: d as never,
            spec: sp as never,
            prompt: common.text,
            preferredEffort: common.effortLevel,
            classifier,
          });
          if (classifier) want.invokeOpts!.requireToolsOff = true;
          expect(got).toStrictEqual(pick(want, MINING_KEYS));
          expect(miningToolProfile(sp, d, classifier !== null)).toBe(
            classifier
              ? 'none'
              : baselineSnapshotToolProfile(d.snapshotRef != null, sp.toolProfile),
          );
        }
      }
    });
  });
});

describe('applyTaskDecisions', () => {
  const marker = '[[HAIVE_TEMPLATE_PERSONA:known]] and [[HAIVE_TEMPLATE_PERSONA:stranger]]';
  const decisions = (over: Partial<TaskDispatchDecisions> = {}): TaskDispatchDecisions => ({
    lspReady: { prov: true },
    composedLspProviderIds: ['prov'],
    worktreeGitBoundary: true,
    mcpSurface: emptyMcpSurface(),
    globalKbDigest: { entries: 1 } as never,
    appReach: { reach: 'x' } as never,
    appServesOtherTree: true,
    sandboxToolchain: { prov: null } as never,
    codexAppServer: { prov: 'v' } as never,
    hasRepo: true,
    agentIsolation: true,
    agentRulesInjection: true,
    houseRuleSelection: { status: 'ok' } as never,
    ...over,
  });
  const baselineOf = (d: TaskDispatchDecisions, snapshot = false): BaselineDecisions => ({
    snapshotWorkspace: (snapshot ? {} : null) as never,
    lspState: { ready: d.lspReady, composedProviderIds: d.composedLspProviderIds },
    worktreeGitBoundary: d.worktreeGitBoundary,
    mcpSurface: d.mcpSurface,
    globalKb: { digest: d.globalKbDigest },
    appReach: d.appReach,
    appServesOtherTree: d.appServesOtherTree,
    sandboxToolchain: d.sandboxToolchain,
    codexAppServer: d.codexAppServer,
    hasRepo: d.hasRepo,
    agentIsolation: d.agentIsolation,
    agentRulesInjection: d.agentRulesInjection,
    houseRuleSelection: d.houseRuleSelection,
  });
  const base = {
    providers: [],
    invokeOpts: { cwd: '/w' },
    houseRules: { mode: 'write' },
  } as unknown as DispatchRequest;
  const prompt = (over: Partial<DispatchRequest> = {}): DispatchRequest =>
    ({
      ...base,
      input: { kind: 'prompt', prompt: marker, capabilities: [] },
      ...over,
    }) as DispatchRequest;

  it.each([
    ['no allowed ids', prompt()],
    ['allowed id', prompt({ promptStepPersonaIds: ['known'] })],
    ['all ids allowed', prompt({ promptStepPersonaIds: ['known', 'stranger'] })],
    [
      'non-prompt input',
      { ...base, input: { kind: 'raw', command: 'x' } } as unknown as DispatchRequest,
    ],
  ])('%s equals the frozen resolved layer', (_n, req) => {
    const d = decisions();
    expect({ snapshotWorkspace: null, ...applyTaskDecisions(req, d) }).toStrictEqual(
      baselineResolved(req, baselineOf(d)),
    );
    expect(neutraliseUnresolvedTemplateMarkers(req)).toStrictEqual(baselineNeutralise(req));
  });

  it('breaks only markers whose id the step did not name', () => {
    const out = neutraliseUnresolvedTemplateMarkers(prompt({ promptStepPersonaIds: ['known'] }));
    expect(out).toMatchObject({
      prompt: '[[HAIVE_TEMPLATE_PERSONA:known]] and [[ HAIVE_TEMPLATE_PERSONA:stranger]]',
    });
  });

  it('drops houseRules for a non-prompt input and keeps them for a prompt', () => {
    const raw = { ...base, input: { kind: 'raw', command: 'x' } } as unknown as DispatchRequest;
    expect(applyTaskDecisions(raw, decisions())).toHaveProperty('houseRules', undefined);
    expect(applyTaskDecisions(prompt(), decisions()).houseRules).toEqual({ mode: 'write' });
  });

  it('carries the isolation flag as given for a snapshot dispatch, where the baseline clamped it', () => {
    const d = decisions({ agentIsolation: true });
    const frozen = baselineResolved(prompt(), baselineOf(d, true));
    // The one intended difference from the frozen baseline (T958): a snapshot keeps the decision.
    expect(frozen.agentIsolation).toBe(false);
    expect({ snapshotWorkspace: {}, ...applyTaskDecisions(prompt(), d) }).toStrictEqual({
      ...frozen,
      agentIsolation: true,
    });
  });

  it('flows every decision into its request field', () => {
    const d = decisions();
    const out = applyTaskDecisions(prompt(), d);
    expect(out).toMatchObject({
      lspConfigured: true,
      lspByProvider: d.lspReady,
      composedLspProviderIds: d.composedLspProviderIds,
      worktreeGitBoundary: true,
      mcpSurface: d.mcpSurface,
      globalKbDigest: d.globalKbDigest,
      appReach: d.appReach,
      appServesOtherTree: true,
      sandboxToolchain: d.sandboxToolchain,
      codexAppServer: d.codexAppServer,
      hasRepo: true,
      agentIsolation: true,
      agentRulesInjection: true,
      houseRuleSelection: d.houseRuleSelection,
    });
    expect(
      applyTaskDecisions(prompt(), decisions({ lspReady: { prov: false } })).lspConfigured,
    ).toBe(false);
  });
});
