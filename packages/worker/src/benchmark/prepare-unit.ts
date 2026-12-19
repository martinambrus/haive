import { STEP_ROLES } from '@haive/shared/step-outputs';
import { getCliProviderMetadata, logger, type FormValues } from '@haive/shared';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { ObjectRef } from '@haive/module-benchmarks/contracts';
import { VERIFICATION_TREE_EVENT } from '../step-engine/steps/workflow/_verification-stamps.js';
import { triageStep } from '../step-engine/steps/workflow/00-triage.js';
import { phase2ImplementStep } from '../step-engine/steps/workflow/07-phase-2-implement.js';
import { codeReviewStep } from '../step-engine/steps/workflow/08c-code-review.js';
import {
  buildPlanExpansionOffer,
  planBuildStep,
  type PlanBuildDetect,
} from '../step-engine/steps/plan/01-plan-build.js';
import type { PlanNodeSkeleton } from '@haive/shared/plan';
import type { AgentMiningSpec } from '@haive/shared/step';
import {
  resolveDispatch,
  agentIsolationApplies,
  type DispatchPlan,
  type DispatchRequest,
} from '../orchestrator/dispatcher.js';
import {
  applyTaskDecisions,
  type TaskDispatchDecisions,
} from '../orchestrator/dispatch-decisions.js';
import { instructionsNameAgentPath } from '../orchestrator/agent-isolation.js';
import { disabledSelection, houseRulesFor } from '../orchestrator/house-rules.js';
import { emptyMcpSurface } from '../sandbox/mcp-surface.js';
import { CAPTURE_RAG_MODE, ragMcpWired } from '../sandbox/rag-mode.js';
import { llmRequestFields, miningRequestFields } from '../step-engine/dispatch-request.js';
import type { TransportPolicy } from '../cli-adapters/transport-policy.js';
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
import { unsealPersonaMarkers } from '../step-engine/persona-seal.js';
import { assertBenchmarkUnit, IMPLEMENTATION_UNIT_STEP_ID } from './capabilities.js';
import {
  frozenDatabase,
  getObject,
  type FrozenReadSet,
  type SourceHashes,
  type TreeSnapshot,
} from './manifest-inputs.js';
import {
  baselineDispatchSchema,
  benchmarkProviderSchema,
  boundedPayload,
  decodeLexicalCorpus,
  readLexicalSnapshot,
  assertSourceFiles,
  assertCorpusSnapshot,
  type BaselineDispatch,
  type BenchmarkProvider,
} from './payloads.js';
import {
  bindWorkspace,
  decodePreparation,
  type CapturedPreparationV2,
  type LegacyPreparation,
  LEGACY_RECAPTURE_DIAGNOSTIC,
} from './preparation-payload.js';
import { assertCapturePrompt } from './capture-invariants.js';
export { benchmarkProviderSchema, type BenchmarkProvider } from './payloads.js';
import {
  assertUnchanged,
  capturePreparedDispatch,
  scanInstructions,
  type CaptureEnvironment,
  type Fixture,
  environmentSchema,
  legacyEnvironmentSchema,
  inspectInputs,
  promptBytes,
  readPreparation,
  type FixtureRef,
  type InspectionContext,
} from './capture.js';

export interface PrepareContext extends InspectionContext {
  provider: BenchmarkProvider;
  effortLevel?: string;
  steeringRequested?: boolean;
  codexAppServer?: DispatchRequest['codexAppServer'];
  captureSink?: PreparedDispatchObserver;
  transportPolicy?: TransportPolicy;
}

export interface PreparationSeed {
  identity: Pick<Fixture, 'unitId' | 'stepId' | 'shape' | 'agentId' | 'seat'>;
  preparation: CapturedPreparationV2 | LegacyPreparation;
  environment: CaptureEnvironment;
  objects: ReadonlyMap<string, Buffer>;
  /** The unit's snapshot pack object; required by a v2 preparation, unused by a legacy one. */
  retrievalSnapshot?: ObjectRef;
}
export function dispatchProfile(ctx: PrepareContext): BaselineDispatch {
  return baselineDispatchSchema.parse(
    boundedPayload({
      provider: ctx.provider,
      effortLevel: ctx.effortLevel ?? null,
      steeringRequested: ctx.steeringRequested ?? false,
      codexAppServer: ctx.codexAppServer ?? null,
    }),
  );
}
function baselineProfile(a: BaselineDispatch, b: BaselineDispatch): boolean {
  const withoutVersion = (p: BaselineDispatch) => ({
    ...p,
    provider: { ...p.provider, cliVersion: null },
    // These are inspection evidence, not a different transport choice. A changed binary must
    // not evade the baseline check by updating its recorded verdict version or timestamp.
    codexAppServer:
      p.codexAppServer &&
      Object.fromEntries(
        Object.entries(p.codexAppServer).map(([id, v]) => [
          id,
          {
            ...v,
            providerCliVersion: null,
            binaryVersion: null,
            at: null,
            detail: null,
            source: null,
          },
        ]),
      ),
  });
  return canonicalJson(withoutVersion(a)) === canonicalJson(withoutVersion(b));
}
/** Hash delivery bytes/options, excluding only the worker's host cwd (never sent as prompt data). */
export function deliveryHash(plan: DispatchPlan): string {
  if (plan.invocation?.kind !== 'cli') throw new Error('Expected CLI delivery');
  const { cwd: _cwd, ...delivery } = plan.invocation.spec;
  // Adapters sometimes spell unused fields as undefined; JSON transport omits those keys.
  return sha256(canonicalJson(JSON.parse(JSON.stringify(delivery))));
}
function frozenDecisions(
  provider: CliProviderRecord,
  reads: FrozenReadSet,
  ragMode: string | undefined,
  ragOnly: boolean,
  ctx: PrepareContext,
): TaskDispatchDecisions {
  const policy = ctx.transportPolicy;
  const mcpSurface =
    policy && (policy.mcp === 'none' || policy.toolsOff)
      ? emptyMcpSurface()
      : {
          ...emptyMcpSurface(),
          hasGitDirectory: !ragOnly,
          ragOnly,
          rag: { enabled: ragMcpWired(ragMode), apiUrl: '', token: '' },
        };
  return {
    lspReady: { [provider.id]: reads.runtime.lsp },
    composedLspProviderIds: null,
    worktreeGitBoundary: reads.runtime.worktreeGitBoundary,
    mcpSurface,
    globalKbDigest: { entries: [], omitted: 0, scanSaturated: false },
    appReach: null,
    appServesOtherTree: false,
    sandboxToolchain: reads.runtime.toolchain ? { [provider.id]: reads.runtime.toolchain } : {},
    codexAppServer: ctx.codexAppServer ?? null,
    hasRepo: true,
    agentIsolation: reads.rules.isolation,
    agentRulesInjection: reads.rules.injection,
    houseRuleSelection: disabledSelection(),
  };
}
/** Shared first-capture/replay path: real builders, augmentation, dispatcher and adapter, no executor. */
export async function prepareBenchmarkCore(seed: PreparationSeed, ctx: PrepareContext) {
  const preparation = decodePreparation(seed.preparation).preparation;
  const { instructionScans, sourceHashes, treeBefore } = preparation;
  const reads =
    preparation.schemaVersion === 2
      ? bindWorkspace(preparation, ctx.repositoryAnchor)
      : preparation.readSet;
  const schema = preparation.schemaVersion === 2 ? environmentSchema : legacyEnvironmentSchema;
  const environment = schema.parse(boundedPayload(seed.environment));
  const identity = seed.identity;
  assertBenchmarkUnit(identity, reads.detect, reads.task.round);
  if (environment.platform !== process.platform || environment.architecture !== process.arch)
    throw new Error('Frozen platform/architecture mismatch');
  const profile = preparation.schemaVersion === 2 ? dispatchProfile(ctx) : null;
  const providerInput = profile?.provider ?? benchmarkProviderSchema.parse(ctx.provider);
  const baseline = preparation.schemaVersion === 2 ? preparation.baselineDispatch : null;
  if (providerInput.rulesContent !== reads.rules.provider) throw new Error('Mixed provider rules');
  if (
    (baseline && baseline.provider.cliVersion !== environment.cliVersion) ||
    ((!baseline || (profile && baselineProfile(baseline, profile))) &&
      providerInput.cliVersion !== environment.cliVersion)
  )
    throw new Error('Mixed baseline provider version');
  if (preparation.schemaVersion === 2) assertSourceFiles(treeBefore.files);
  await inspectInputs(ctx, Object.keys(sourceHashes)).then((actual) =>
    assertUnchanged(sourceHashes, treeBefore, actual),
  );
  // The lexical corpus is an explicit frozen object, even when empty.
  const corpus = getObject(seed.objects, reads.retrieval.corpus);
  if (preparation.schemaVersion === 2) {
    decodeLexicalCorpus(corpus);
    assertCorpusSnapshot(readLexicalSnapshot(seed.retrievalSnapshot, seed.objects), treeBefore);
  }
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
  let miningSpec: AgentMiningSpec | null = null;
  if (identity.stepId === '01-plan-build') {
    const nodes = reads.plan.nodes as unknown as PlanNodeSkeleton[];
    const node = nodes.find((n) => n.id === reads.plan.targetId);
    if (
      !node ||
      node.version !== reads.plan.expectedVersion ||
      identity.agentId !== `plan-expand-${node.id}-p1`
    )
      throw new Error('Missing/stale expansion node version');
    miningSpec = planBuildStep.agentMining!;
    offer = buildPlanExpansionOffer(
      detected as unknown as PlanBuildDetect,
      formValues,
      nodes,
      node,
      1,
    );
  } else if (identity.stepId === STEP_ROLES.codeReview) {
    step = codeReviewStep;
    miningSpec = step.agentMining!;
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
  const buildArgs = { detected, formValues, integrationAccounts: {} };
  const sourcePrompt = offer?.prompt ?? step.llm!.buildPrompt(buildArgs);
  // V1 only admits known-empty auxiliary state; no live config/singleton is consulted.
  const terseness = async (p: string) => appendTerseness(p, reads.config.terseness);
  const unchanged = async (p: string) => p;
  const prompt = offer
    ? await augmentMiningPrompt(offer, '', unchanged, unchanged, terseness)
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
  const requestArgs = {
    stepId: identity.stepId,
    text: prompt,
    steeringRequested: ctx.steeringRequested ?? false,
    workspacePath: ctx.repositoryAnchor,
    effortLevel: ctx.effortLevel,
  };
  const fields = offer
    ? miningRequestFields(miningSpec!, offer, { ...requestArgs, classified: false })
    : llmRequestFields(step.llm!, {
        ...requestArgs,
        buildArgs,
        iteration: 0,
        worktreeRel: step.llm!.worktreeRel?.({ detected, formValues }),
      });
  // Match resolveForkPointPersonas: only declared judging seats on an LSP-ready,
  // markdown-agent provider can carry bodies that production would actually paste.
  const metadata = getCliProviderMetadata(provider.name);
  const forkPointPersonas =
    declaredForkPointPersonaIds(fields.assignedAgentIds).length > 0 &&
    metadata.projectAgentsDir &&
    metadata.agentFileFormat === 'markdown' &&
    cliAdapterRegistry.get(provider.name).supportsLsp &&
    reads.runtime.lsp
      ? reads.personas
      : undefined;
  // v2 requires the frozen mode; a legacy preparation predates it and keeps the capture default.
  const ragMode = reads.runtime.ragMode ?? CAPTURE_RAG_MODE;
  const request: DispatchRequest = applyTaskDecisions(
    {
      providers: [provider],
      preferredProviderId: provider.id,
      ...fields,
      invokeOpts: {
        ...fields.invokeOpts,
        ...(ctx.transportPolicy ? { transportPolicy: ctx.transportPolicy } : {}),
      },
      forkPointPersonas,
      houseRules: houseRulesFor(identity.stepId, identity.seat ?? 'default'),
    },
    frozenDecisions(provider, reads, ragMode, fields.toolProfile === 'rag_only', ctx),
  );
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
  if (preparation.schemaVersion === 2) assertCapturePrompt(finalPrompt, reads.runtime);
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
      ...(ctx.transportPolicy ? { transportPolicy: ctx.transportPolicy } : {}),
    }),
  );
  return {
    // The canonical form, which is what a fixture stores and hashes: a sealed marker carries a
    // nonce that exists only in this process.
    sourcePrompt: unsealPersonaMarkers(sourcePrompt),
    dispatchPlan,
    phaseArgs: { detected, formValues, offer, request },
    fingerprint,
  };
}

/** Replay validates the outer fixture and exact source; only its baseline compares adapted delivery. */
export async function prepareBenchmarkUnit(ref: FixtureRef, ctx: PrepareContext) {
  const preparation = readPreparation(ref);
  const schema = preparation.schemaVersion === 2 ? environmentSchema : legacyEnvironmentSchema;
  const environment = schema.parse(getObject(ref.objects, ref.fixture.environment));
  const result = await prepareBenchmarkCore(
    {
      identity: ref.fixture,
      preparation,
      environment,
      objects: ref.objects,
      retrievalSnapshot: ref.fixture.retrievalSnapshot,
    },
    ctx,
  );
  if (result.sourcePrompt !== promptBytes(ref, ref.fixture.sourcePrompt))
    throw new Error('Frozen builder prompt drift');
  if (
    preparation.schemaVersion === 2 &&
    ctx.transportPolicy === undefined &&
    baselineProfile(preparation.baselineDispatch, dispatchProfile(ctx))
  ) {
    if (result.dispatchPlan.effectivePrompt !== promptBytes(ref, ref.fixture.finalPrompt))
      throw new Error('Frozen baseline final prompt drift');
    if (deliveryHash(result.dispatchPlan) !== preparation.deliveryHash)
      throw new Error('Frozen baseline delivery drift');
  }
  if (ctx.captureSink)
    await ctx.captureSink({
      stepId: ref.fixture.stepId,
      shape: ref.fixture.shape,
      agentId: ref.fixture.agentId,
      seat: ref.fixture.seat,
      sourcePrompt: result.sourcePrompt,
      adaptedPrompt: result.dispatchPlan.effectivePrompt!,
    });
  return {
    ...result,
    diagnostics: preparation.schemaVersion === 2 ? [] : [LEGACY_RECAPTURE_DIAGNOSTIC],
  };
}
/** First capture accepts verified inputs, never a guessed prompt or a prompt override. */
export async function captureBenchmarkUnit(
  args: {
    packId: string;
    provenance: 'public-authored' | 'private-authored';
    identity: PreparationSeed['identity'];
    readSet: FrozenReadSet;
    sourceHashes: SourceHashes;
    treeBefore: TreeSnapshot;
    environment: CaptureEnvironment;
    hostPathBindings?: string[];
    retrievalSnapshot: ObjectRef;
  },
  ctx: PrepareContext,
) {
  if (ctx.transportPolicy) throw new Error('First capture must be policy-free');
  boundedPayload(args);
  const allowed = new Set([
    'packId',
    'provenance',
    'identity',
    'readSet',
    'sourceHashes',
    'treeBefore',
    'environment',
    'hostPathBindings',
    'retrievalSnapshot',
  ]);
  if (Object.keys(args).some((key) => !allowed.has(key)))
    throw new Error('Unsupported first-capture input (prompt overrides are forbidden)');
  const baselineDispatch = dispatchProfile(ctx);
  const preparation = decodePreparation({
    schemaVersion: 2,
    readSet: args.readSet,
    sourceHashes: args.sourceHashes,
    treeBefore: args.treeBefore,
    provenance: args.provenance,
    instructionScans: await scanInstructions(ctx),
    baselineDispatch,
    hostPathBindings: args.hostPathBindings ?? [],
    deliveryHash: '0'.repeat(64),
  }).preparation;
  if (preparation.schemaVersion !== 2) throw new Error('Expected v2 first-capture inputs');
  const prepared = await prepareBenchmarkCore(
    {
      identity: args.identity,
      preparation,
      environment: args.environment,
      objects: ctx.frozenObjects ?? new Map(),
      retrievalSnapshot: args.retrievalSnapshot,
    },
    ctx,
  );
  const ref = await capturePreparedDispatch(
    {
      ...args.identity,
      packId: args.packId,
      provenance: args.provenance,
      readSet: args.readSet,
      sourceHashes: args.sourceHashes,
      treeBefore: args.treeBefore,
      environment: args.environment,
      sourcePrompt: prepared.sourcePrompt,
      adaptedPrompt: prepared.dispatchPlan.effectivePrompt!,
      baselineDispatch,
      hostPathBindings: preparation.hostPathBindings,
      deliveryHash: deliveryHash(prepared.dispatchPlan),
      instructionScans: preparation.instructionScans,
      retrievalSnapshot: args.retrievalSnapshot,
    },
    ctx,
  );
  return { ref, prepared };
}
