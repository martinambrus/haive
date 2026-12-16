import { STEP_ROLES } from '@haive/shared/step-outputs';
import { getCliProviderMetadata, logger, type FormValues } from '@haive/shared';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { VERIFICATION_TREE_EVENT } from '../step-engine/steps/workflow/_verification-stamps.js';
import { triageStep } from '../step-engine/steps/workflow/00-triage.js';
import { phase2ImplementStep } from '../step-engine/steps/workflow/07-phase-2-implement.js';
import { codeReviewStep } from '../step-engine/steps/workflow/08c-code-review.js';
import {
  buildPlanExpansionOffer,
  type PlanBuildDetect,
} from '../step-engine/steps/plan/01-plan-build.js';
import type { PlanNodeSkeleton } from '@haive/shared/plan';
import {
  resolveDispatch,
  agentIsolationApplies,
  type DispatchPlan,
  type DispatchRequest,
} from '../orchestrator/dispatcher.js';
import { instructionsNameAgentPath } from '../orchestrator/agent-isolation.js';
import { disabledSelection, houseRulesFor } from '../orchestrator/house-rules.js';
import { emptyMcpSurface } from '../sandbox/mcp-surface.js';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import { declaredForkPointPersonaIds } from '../step-engine/steps/_retrieval-guidance.js';
import type { CliProviderRecord } from '../cli-adapters/types.js';
import type {
  StepContext,
  AgentMiningDispatch,
  StepDefinition,
} from '../step-engine/step-definition.js';
import {
  augmentSingletonPrompt,
  augmentMiningPrompt,
  type PreparedDispatchObserver,
} from '../step-engine/dispatch-preparation.js';
import { appendTerseness } from '../step-engine/terseness-context.js';
import { assertBenchmarkUnit, IMPLEMENTATION_UNIT_STEP_ID } from './capabilities.js';
import { frozenDatabase, getObject } from './manifest-inputs.js';
import {
  assertUnchanged,
  environmentSchema,
  inspectInputs,
  promptBytes,
  readPreparation,
  type FixtureRef,
  type InspectionContext,
} from './capture.js';
import { z } from 'zod';

// A fresh credential-free provider projection; env, wrappers, extra argv and key refs are not inputs.
export const benchmarkProviderSchema = z.strictObject({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  name: z.enum([
    'claude-code',
    'codex',
    'gemini',
    'amp',
    'zai',
    'antigravity',
    'ollama',
    'muse',
    'grok',
    'openrouter',
  ]),
  model: z.string().nullable(),
  cliVersion: z.string().nullable(),
  effortLevel: z.string().nullable(),
  rulesContent: z.string(),
  authMode: z.enum(['subscription', 'api_key']),
});
export type BenchmarkProvider = z.infer<typeof benchmarkProviderSchema>;
export interface PrepareContext extends InspectionContext {
  provider: BenchmarkProvider;
  effortLevel?: string;
  steeringRequested?: boolean;
  codexAppServer?: DispatchRequest['codexAppServer'];
  captureSink?: PreparedDispatchObserver;
}

/** Builds exactly one real offer and real adapter command; never applies, queues or executes it. */
export async function prepareBenchmarkUnit(
  ref: FixtureRef,
  ctx: PrepareContext,
): Promise<{
  sourcePrompt: string;
  dispatchPlan: DispatchPlan;
  phaseArgs: {
    detected: unknown;
    formValues: FormValues;
    offer: AgentMiningDispatch | null;
    request: DispatchRequest;
  };
  fingerprint: string;
}> {
  const { readSet: reads, instructionScans, sourceHashes, treeBefore } = readPreparation(ref);
  const environment = environmentSchema.parse(getObject(ref.objects, ref.fixture.environment));
  const identity = ref.fixture;
  assertBenchmarkUnit(identity, reads.detect, reads.task.round);
  if (environment.platform !== process.platform || environment.architecture !== process.arch)
    throw new Error('Frozen platform/architecture mismatch');
  const providerInput = benchmarkProviderSchema.parse(ctx.provider);
  if (
    providerInput.cliVersion !== environment.cliVersion ||
    providerInput.rulesContent !== reads.rules.provider
  )
    throw new Error('Mixed provider version/rules');
  await inspectInputs(ctx, Object.keys(sourceHashes)).then((actual) =>
    assertUnchanged(sourceHashes, treeBefore, actual),
  );
  // The lexical corpus is an explicit frozen object, even when empty.
  getObject(ref.objects, reads.retrieval.corpus);
  if (reads.runtime.image !== environment.imageIdentity) throw new Error('Mixed runtime image');
  if (reads.runtime.toolchain && reads.runtime.toolchain.imageId !== reads.runtime.image)
    throw new Error('Mixed runtime image');
  if (identity.stepId === STEP_ROLES.codeReview) {
    // The exported selector is decorated with a verification observer. A frozen first-wave
    // read stamp prevents it from measuring git or attempting an observation transaction.
    const stamps = reads.database.filter((r) => r.params.includes(VERIFICATION_TREE_EVENT));
    if (stamps.length !== 1 || stamps[0]!.rows.length !== 1)
      throw new Error('Missing frozen peer verification read stamp');
    const row = stamps[0]!.rows[0]!;
    const stamp = row[2] as Record<string, unknown> | undefined;
    if (
      row[1] !== reads.task.taskStepId ||
      stamp?.version !== 1 ||
      stamp.phase !== 'read' ||
      stamp.stepId !== identity.stepId ||
      stamp.round !== 0 ||
      stamp.rerunGeneration !== 0 ||
      stamp.iteration !== 0 ||
      stamp.readAt !== reads.seeds.clock ||
      (stamp.changeFingerprint !== null &&
        (typeof stamp.changeFingerprint !== 'string' ||
          !/^[a-f0-9]{64}$/.test(stamp.changeFingerprint)))
    )
      throw new Error('Mixed peer verification read stamp');
  }
  const frozen = frozenDatabase(reads.database, ctx.repositoryAnchor);
  const stepCtx: StepContext = {
    ...reads.task,
    repoPath: ctx.repositoryAnchor,
    workspacePath: ctx.repositoryAnchor,
    sandboxWorkdir: '/haive/workdir',
    cliProviderId: providerInput.id,
    db: frozen.db,
    logger: logger.child({ module: 'benchmark-prepare' }),
    signal: new AbortController().signal,
    emitProgress: async () => {
      throw new Error('Benchmark preparation cannot start runtime work');
    },
    throwIfCancelled() {},
  };
  const detected = structuredClone(reads.detect);
  const formValues = structuredClone(reads.form) as FormValues;
  let offer: AgentMiningDispatch | null = null;
  let step: StepDefinition = triageStep;
  if (identity.stepId === '01-plan-build') {
    const nodes = reads.plan.nodes as unknown as PlanNodeSkeleton[];
    const node = nodes.find((n) => n.id === reads.plan.targetId);
    if (
      !node ||
      node.version !== reads.plan.expectedVersion ||
      identity.agentId !== `plan-expand-${node.id}-p1`
    )
      throw new Error('Missing/stale expansion node version');
    offer = buildPlanExpansionOffer(
      detected as unknown as PlanBuildDetect,
      formValues,
      nodes,
      node,
      1,
    );
  } else if (identity.stepId === STEP_ROLES.codeReview) {
    step = codeReviewStep;
    const offers = await step.agentMining!.selectAgents({
      ctx: stepCtx,
      detected,
      formValues,
      llmOutput: null,
    });
    const peers = offers.filter(
      (o) => o.agentId === 'peer-reviewer' && o.roleKey === 'peer-reviewer',
    );
    if (peers.length !== 1) throw new Error('Peer selector did not offer exactly one peer');
    offer = peers[0]!;
  } else if (identity.stepId === IMPLEMENTATION_UNIT_STEP_ID) {
    step = phase2ImplementStep;
    const prepared = await step.llm!.prepare!({ ctx: stepCtx, detected, formValues });
    if (prepared === false) throw new Error('Implementation preparation refused');
    const checks = detected.implChecks as { included?: boolean } | undefined;
    if (checks?.included !== reads.config.checksInImplementation)
      throw new Error('Frozen implementation check setting/rows disagree');
  }
  frozen.assertComplete();
  const sourcePrompt =
    offer?.prompt ?? step.llm!.buildPrompt({ detected, formValues, integrationAccounts: {} });
  // V1 only admits known-empty auxiliary state; no live config/singleton is consulted.
  const terseness = async (p: string) => appendTerseness(p, reads.config.terseness);
  const unchanged = async (p: string) => p;
  const prompt = offer
    ? await augmentMiningPrompt(offer, '', unchanged, terseness)
    : await augmentSingletonPrompt(sourcePrompt, {
        attachments: true,
        expand: async () => {},
        attach: unchanged,
        ledger: unchanged,
        guidance: unchanged,
        terseness,
      });
  const provider: CliProviderRecord = {
    ...providerInput,
    label: providerInput.name,
    enabled: true,
    envVars: null,
    cliArgs: null,
    executablePath: null,
    wrapperPath: null,
    wrapperContent: null,
    supportsSubagents: false,
    networkPolicy: { mode: 'none', domains: [], ips: [] },
    egressDomains: [],
    modelfile: null,
    modelProvisionStatus: 'idle',
    modelProvisionError: null,
    sandboxDockerfileExtra: null,
    sandboxImageTag: null,
    sandboxImageBuildStatus: 'idle',
    sandboxImageBuildError: null,
    sandboxImageBuiltAt: null,
    isolateAuth: false,
    disableThinking: false,
    authStatus: 'unknown',
    authLastCheckedAt: null,
    authMessage: null,
    createdAt: new Date(reads.seeds.clock),
    updatedAt: new Date(reads.seeds.clock),
    // Synthetic identity only: preparation never resolves an authentication scope.
    authGeneration: providerInput.id,
    sandboxImageEnqueueId: null,
    modelProvisionEnqueueId: null,
    modelLimits: null,
    autoCompactWindow: null,
    autoCompactPercent: null,
  };
  const capabilities =
    offer?.capabilities ??
    (offer ? codeReviewStep.agentMining!.requiredCapabilities : step.llm!.requiredCapabilities);
  const assignedAgentIds =
    offer?.personaIds ??
    (offer && identity.stepId === STEP_ROLES.codeReview
      ? codeReviewStep.agentMining!.personaIds?.(offer.agentId)
      : undefined);
  // Match resolveForkPointPersonas: only declared judging seats on an LSP-ready,
  // markdown-agent provider can carry bodies that production would actually paste.
  const metadata = getCliProviderMetadata(provider.name);
  const forkPointPersonas =
    declaredForkPointPersonaIds(assignedAgentIds).length > 0 &&
    metadata.projectAgentsDir &&
    metadata.agentFileFormat === 'markdown' &&
    cliAdapterRegistry.get(provider.name).supportsLsp &&
    reads.runtime.lsp
      ? reads.personas
      : undefined;
  const request: DispatchRequest = {
    providers: [provider],
    preferredProviderId: provider.id,
    input: { kind: 'prompt', prompt, capabilities },
    invokeOpts: { cwd: ctx.repositoryAnchor, effortLevel: ctx.effortLevel },
    steeringRequested: ctx.steeringRequested ?? false,
    codexAppServer: ctx.codexAppServer ?? null,
    toolProfile: offer ? 'rag_only' : undefined,
    preferVision: offer?.preferVision,
    assignedAgentIds,
    forkPointPersonas,
    agentIsolation: reads.rules.isolation,
    agentRulesInjection: reads.rules.injection,
    houseRules: houseRulesFor(identity.stepId, identity.seat ?? 'default'),
    houseRuleSelection: disabledSelection(),
    hasRepo: true,
    worktreeGitBoundary: reads.runtime.worktreeGitBoundary,
    lspConfigured: reads.runtime.lsp,
    mcpSurface: {
      ...emptyMcpSurface(),
      hasGitDirectory: true,
      ragOnly: offer !== null,
      rag: { enabled: true, apiUrl: '', token: '' },
    },
    appReach: null,
    sandboxToolchain: reads.runtime.toolchain ? { [provider.id]: reads.runtime.toolchain } : {},
    globalKbDigest: { entries: [], omitted: 0, scanSaturated: false },
  };
  if (agentIsolationApplies(request)) {
    const adapter = cliAdapterRegistry.get(provider.name);
    const rulesFileMode = adapter.rulesFileMode === 'import' ? 'import' : 'native';
    const scans = instructionScans.filter((scan) => scan.provider === provider.name);
    const scan = scans[0];
    if (
      scans.length !== 1 ||
      scan?.rulesFile !== adapter.rulesFile ||
      scan.rulesFileMode !== rulesFileMode
    )
      throw new Error('Missing/mixed frozen instruction scan');
    const namesAgentPath = await instructionsNameAgentPath({
      workerTree: ctx.repositoryAnchor,
      rulesFile: adapter.rulesFile,
      rulesFileMode,
    });
    if (namesAgentPath !== scan.namesAgentPath) throw new Error('Frozen instruction scan drift');
    request.instructionsNameAgentPath = scan.namesAgentPath;
  }
  const dispatchPlan = resolveDispatch(request);
  if (dispatchPlan.mode === 'skip' || dispatchPlan.invocation?.kind !== 'cli')
    throw new Error(`Benchmark dispatch refused: ${dispatchPlan.reason}`);
  if (
    dispatchPlan.effort?.source === 'dropped' ||
    (ctx.effortLevel !== undefined && dispatchPlan.effort?.source !== 'step')
  )
    throw new Error('Unsupported benchmark effort');
  const finalPrompt = dispatchPlan.effectivePrompt ?? prompt;
  await inspectInputs(ctx, Object.keys(sourceHashes)).then((actual) =>
    assertUnchanged(sourceHashes, treeBefore, actual),
  );
  // Model cells can adapt differently, but the frozen builder input must reproduce exactly.
  if (sourcePrompt !== promptBytes(ref, ref.fixture.sourcePrompt))
    throw new Error('Frozen builder prompt drift');
  if (ctx.captureSink)
    await ctx.captureSink({
      stepId: identity.stepId,
      shape: identity.shape,
      agentId: identity.agentId,
      seat: identity.seat,
      sourcePrompt,
      adaptedPrompt: finalPrompt,
    });
  const fingerprint = sha256(
    canonicalJson({
      fixture: identity,
      sourceHashes,
      tree: treeBefore.hash,
      environment,
      provider: providerInput,
      effortLevel: ctx.effortLevel ?? null,
      steeringRequested: ctx.steeringRequested ?? false,
      codexAppServer: ctx.codexAppServer ?? null,
    }),
  );
  return {
    sourcePrompt,
    dispatchPlan,
    phaseArgs: { detected, formValues, offer, request },
    fingerprint,
  };
}
