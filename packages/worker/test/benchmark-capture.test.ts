import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type { DispatchPlan } from '../src/orchestrator/dispatcher.js';
import { Writable } from 'node:stream';
import { resolveDispatch } from '../src/orchestrator/dispatcher.js';
import { instructionsNameAgentPath } from '../src/orchestrator/agent-isolation.js';
import { WORKTREE_GIT_BOUNDARY_MARKER } from '../src/repo/worktree-git-boundary.js';
import { sandboxToolchainBlock } from '../src/sandbox/toolchain-prompt.js';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';
import { createCodexAppServerSession } from '../src/cli-executor/codex-app-server.js';
import { appendTerseness } from '../src/step-engine/terseness-context.js';
import { breakAugmentationMarkers } from '../src/step-engine/dispatch-preparation.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  capturePreparedDispatch,
  createCapturedPack,
  appendCapturedFixture,
  promptBytes,
  readPreparation,
  type FixtureRef,
} from '../src/benchmark/capture.js';
import { prepareBenchmarkUnit, type BenchmarkProvider } from '../src/benchmark/prepare-unit.js';
import {
  frozenDatabase,
  getObject,
  inspectSources,
  inspectTree,
  putObject,
  type FrozenReadSet,
  type TreeSnapshot,
} from '../src/benchmark/manifest-inputs.js';
import { triageStep } from '../src/step-engine/steps/workflow/00-triage.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { codeReviewStep } from '../src/step-engine/steps/workflow/08c-code-review.js';
import { buildPlanExpansionOffer } from '../src/step-engine/steps/plan/01-plan-build.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

import { baselineSingleton, baselineMining } from './support/dispatch-baseline.js';

async function baselineAugmentation(source: string, mining: boolean, terseness: string) {
  const terse = async (p: string) => appendTerseness(p, terseness);
  return mining
    ? baselineMining(
        { prompt: source },
        '',
        null,
        {},
        async (_db: unknown, _task: unknown, p: string) => p,
        terse,
      )
    : baselineSingleton(
        source,
        { attachmentContext: undefined, metadata: { id: 'fixture' } },
        {},
        {},
        null,
        async () => {},
        async (_db: unknown, _task: unknown, p: string) => p,
        async (_db: unknown, _task: unknown, p: string) => p,
        async (_db: unknown, _task: unknown, _step: unknown, p: string) => p,
        terse,
        breakAugmentationMarkers,
      );
}
function cliSpec(plan: DispatchPlan): CliCommandSpec {
  if (plan.invocation?.kind !== 'cli') throw new Error('Expected exactly one CLI command');
  return plan.invocation.spec;
}
function appServerBytes(options: CliCommandSpec['codexAppServer']) {
  const bytes: string[] = [];
  const session = createCodexAppServerSession(options!);
  session.attach(
    new Writable({
      write(chunk, _encoding, done) {
        bytes.push(String(chunk));
        done();
      },
    }),
  );
  const answer = (result: unknown) => {
    const request = JSON.parse(bytes.at(-1)!);
    session.onChunk(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
  };
  answer({});
  answer({ thread: { id: 'fixture-thread', model: 'test-model', cliVersion: 'pinned-test' } });
  session.close();
  expect(bytes.map((b) => JSON.parse(b).method)).toContain('turn/start');
  return bytes;
}

const files = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<object>()),
  openFileNoFollow: vi.fn(async (_anchor: string, rel: string) => {
    const value = files.value[rel];
    if (value === undefined) return null;
    const data = Buffer.from(value);
    return {
      stat: async () => ({ nlink: 1, size: data.length, mode: 0o644, mtimeMs: 0, ctimeMs: 0 }),
      read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
        bytesRead: data.copy(buffer, offset, position, position + length),
      }),
      close: async () => {},
    };
  }),
  readdirNoFollow: vi.fn(async (_anchor: string, rel: string) => {
    const prefix = rel ? `${rel}/` : '';
    const names = new Map<string, boolean>();
    for (const path of Object.keys(files.value)) {
      if (!path.startsWith(prefix)) continue;
      const tail = path.slice(prefix.length);
      const name = tail.split('/')[0]!;
      names.set(name, tail.includes('/'));
    }
    return [...names].map(([name, directory]) => ({
      name,
      isDirectory: () => directory,
      isFile: () => !directory,
    }));
  }),
  readFileNoFollow: vi.fn(async (_anchor: string, rel: string) => {
    const value = files.value[rel];
    if (value === undefined) return null;
    const data = Buffer.from(value);
    return { data, size: data.length, truncated: false };
  }),
  readTextNoFollow: vi.fn(async (_anchor: string, rel: string) => files.value[rel] ?? null),
  lstatNoFollow: vi.fn(async (_anchor: string, rel: string) =>
    Object.hasOwn(files.value, rel) ? { kind: 'file' } : null,
  ),
}));
afterEach(() => {
  files.value = {};
  vi.restoreAllMocks();
});

const tree: TreeSnapshot = {
  files: [],
  directories: [],
  hash: sha256(canonicalJson({ files: [], directories: [] })),
};
const sourceHashes = { 'packages/worker/src/step-engine/step-runner.ts': sha256('worker source') };
const inspect = vi.fn(async () => ({ sourceHashes, tree }));
const anchor = '/authored-harness';
const provider: BenchmarkProvider = {
  id: randomUUID(),
  userId: randomUUID(),
  name: 'codex',
  authMode: 'subscription',
  model: 'test-model',
  cliVersion: 'pinned-test',
  effortLevel: 'high',
  rulesContent: '',
};
const environment = {
  nodeVersion: process.version,
  platform: 'linux' as const,
  architecture: process.arch as 'x64',
  build: 'test-build',
  cliVersion: provider.cliVersion,
  imageIdentity: `sha256:${sha256('fixture-image')}`,
};

async function example(
  stepId = '00-triage',
  enabled = false,
  overrides: Record<string, unknown> = {},
  tamper = false,
) {
  const task = {
    taskId: randomUUID(),
    taskStepId: randomUUID(),
    userId: provider.userId,
    round: 0 as const,
  };
  const repoId = randomUUID();
  const targetId = randomUUID();
  const reads: FrozenReadSet = {
    schemaVersion: 1,
    detect: {},
    form: {},
    upstream: {},
    task,
    database: [],
    plan: { nodes: [], targetId: null, expectedVersion: null },
    attachments: [],
    ledger: [],
    guidance: [],
    globalKb: [],
    skills: [],
    personas: {},
    rules: { provider: '', injection: false, isolation: false },
    approvals: {},
    config: { terseness: 'full', checksInImplementation: enabled },
    retrieval: { mode: 'lexical', corpus: { sha256: sha256('{}'), bytes: 2 }, settings: {} },
    runtime: {
      image: environment.imageIdentity,
      browser: false,
      ddev: false,
      integrations: [],
      customMcp: [],
      lsp: false,
      worktreeGitBoundary: !['00-triage', '01-plan-build'].includes(stepId),
      toolchain: null,
    },
    seeds: { clock: '2026-12-16T00:00:00.000Z', seed: 'fixture' },
  };
  const db = drizzle(
    async (sql, params, method) => {
      let rows: unknown[][] = [];
      if (tamper && params.includes('verification.check_tamper'))
        rows = [
          [
            {
              version: 1,
              omittedPasses: 0,
              omittedFlags: 0,
              records: [
                {
                  invocationId: randomUUID(),
                  stepId: '07-phase-2-implement',
                  round: 0,
                  pass: 0,
                  state: 'scanned',
                  omitted: 0,
                  flags: [
                    { file: 'tests/boundary.php', line: 2, class: 'skip-focus', api: 'data-only' },
                  ],
                },
              ],
            },
          ],
        ];
      else if (params.includes('verification.tree'))
        rows = [
          [
            randomUUID(),
            task.taskStepId,
            {
              version: 1,
              phase: 'read',
              stepId: '08c-code-review',
              round: 0,
              rerunGeneration: 0,
              iteration: 0,
              readAt: reads.seeds.clock,
              changeFingerprint: tree.hash,
            },
          ],
        ];
      else if (sql.includes('checks_in_implementation')) rows = [[enabled]];
      else if (sql.includes('verify_commands')) rows = [[null]];
      else if (sql.includes('from "tasks"'))
        rows = sql.includes('"user_id"') ? [[task.userId, repoId, null, null]] : [[repoId]];
      if (
        !reads.database.some(
          (r) => r.sql === sql && canonicalJson(r.params) === canonicalJson(params),
        )
      )
        reads.database.push({ sql, params, method, rows } as FrozenReadSet['database'][number]);
      return { rows };
    },
    { schema },
  ) as unknown as Database;
  const ctx = {
    ...task,
    db,
    repoPath: anchor,
    workspacePath: anchor,
    sandboxWorkdir: '/haive/workdir',
    cliProviderId: provider.id,
    logger: logger.child({ test: 'benchmark' }),
    signal: new AbortController().signal,
    emitProgress: vi.fn(),
    throwIfCancelled() {},
  } as StepContext;
  let shape: 'llm' | 'mining' = 'llm';
  let agentId: string | null = null;
  let seat: string | null = null;
  let prompt: string;
  if (stepId === '00-triage') {
    reads.detect = {
      title: 'Boundary repair',
      description: 'Preserve storage',
      heuristicPath: 'quick_bugfix',
      heuristicReason: 'bounded',
      repositoryId: repoId,
      fromPlanChat: false,
      ...overrides,
    };
    prompt = triageStep.llm!.buildPrompt({ detected: reads.detect, formValues: reads.form });
  } else if (stepId === '07-phase-2-implement') {
    reads.detect = {
      specSummary: 'Fix boundary',
      spec: 'Preserve storage',
      specView: 'Fix the last-unit comparison',
      sandboxWorkspacePath: '/haive/workdir',
      taskBrief: 'Repair reservation',
      gateFeedback: '',
      fixContext: null,
      fixIsHuman: false,
      fixMarked: false,
      fixGuidance: '',
      sameCheckRepeat: null,
      priorFixContext: '',
      round: 0,
      planImpact: '',
      browserTesting: false,
      ...overrides,
    };
    const detected = structuredClone(reads.detect);
    await phase2ImplementStep.llm!.prepare!({ ctx, detected, formValues: reads.form });
    prompt = phase2ImplementStep.llm!.buildPrompt({ detected, formValues: reads.form });
  } else if (stepId === '08c-code-review') {
    shape = 'mining';
    agentId = seat = 'peer-reviewer';
    reads.detect = {
      taskBrief: 'Repair reservation',
      spec: 'Preserve storage',
      implementationFiles: { files: ['src/a.php'], total: 1, truncated: false },
      debtBlock: '',
      level: 'enterprise',
      promptDefectCapture: false,
      reviewDimensionIds: ['security'],
      ...overrides,
    };
    const offers = await codeReviewStep.agentMining!.selectAgents({
      ctx,
      detected: structuredClone(reads.detect),
      formValues: {},
      llmOutput: null,
    });
    prompt = offers.find((o) => o.agentId === agentId)!.prompt;
  } else {
    shape = 'mining';
    agentId = `plan-expand-${targetId}-p1`;
    seat = 'expand';
    reads.detect = {
      mode: 'from_repo',
      repositoryId: repoId,
      existingNodeCount: 1,
      hasRoot: true,
      kbFiles: [],
      brief: 'Add reservations',
      repoName: 'Authored ledger',
      ...overrides,
    };
    reads.plan = {
      targetId,
      expectedVersion: 2,
      nodes: [
        {
          id: targetId,
          repositoryId: repoId,
          parentId: null,
          title: 'Inventory',
          body: 'Durable storage',
          kind: 'component',
          status: 'planned',
          taskable: false,
          ordinal: 0,
          path: `/${targetId}/`,
          version: 2,
        },
      ],
    };
    prompt = buildPlanExpansionOffer(
      reads.detect as never,
      {},
      reads.plan.nodes as never,
      reads.plan.nodes[0] as never,
      1,
    ).prompt;
  }
  const ref = await capturePreparedDispatch(
    {
      packId: 'authored-test',
      provenance: 'public-authored',
      stepId,
      unitId: 'unit',
      shape,
      agentId,
      seat,
      readSet: reads,
      sourcePrompt: prompt,
      adaptedPrompt: prompt,
      sourceHashes,
      treeBefore: tree,
      environment,
    },
    { repositoryAnchor: anchor, sourceAnchor: anchor, inspect },
  );
  putObject(ref.objects, {});
  return {
    ref,
    reads,
    prompt,
    args: {
      packId: 'authored-test',
      provenance: 'public-authored' as const,
      stepId,
      unitId: 'unit',
      shape,
      agentId,
      seat,
      readSet: reads,
      sourcePrompt: prompt,
      adaptedPrompt: prompt,
      sourceHashes,
      treeBefore: tree,
      environment,
    },
  };
}
const prepareCtx = () => ({ repositoryAnchor: anchor, sourceAnchor: anchor, inspect, provider });
function replaceReads(ref: FixtureRef, reads: FrozenReadSet) {
  const preparation = {
    ...readPreparation(ref),
    readSet: reads,
    sourceHashes,
    treeBefore: tree,
    provenance: 'public-authored',
  };
  ref.fixture.preparation = putObject(ref.objects, preparation);
  ref.fixture.detect = putObject(ref.objects, reads.detect);
  ref.fixture.form = putObject(ref.objects, reads.form);
  ref.fixture.upstream = putObject(ref.objects, reads.upstream);
}

describe('benchmark frozen reads', () => {
  it('refuses missing frozen reads even when an optional reader catches its error', async () => {
    const frozen = frozenDatabase([]);
    await frozen.db.query.tasks.findFirst().catch(() => undefined);
    expect(() => frozen.assertComplete()).toThrow('Missing frozen');
  });
  for (const stepId of ['00-triage', '01-plan-build', '08c-code-review', '07-phase-2-implement']) {
    for (const steering of [false, true])
      it(`prepares one ${stepId} with actual codex ${steering ? 'app-server' : 'exec'} bytes`, async () => {
        const { ref, prompt, reads, args } = await example(stepId);
        const recorder = vi.fn(
          async (
            _value: import('../src/step-engine/dispatch-preparation.js').PreparedDispatchObservation,
          ) => {},
        );
        const result = await prepareBenchmarkUnit(ref, {
          ...prepareCtx(),
          captureSink: recorder,
          steeringRequested: steering,
          codexAppServer: {
            [provider.id]: {
              status: 'supported',
              providerCliVersion: provider.cliVersion,
              binaryVersion: provider.cliVersion,
              stage: null,
              detail: null,
              source: 'probe',
              at: '2026-12-16T00:00:00.000Z',
            },
          },
        });
        const baselinePrompt = await baselineAugmentation(
          prompt,
          ref.fixture.shape === 'mining',
          reads.config.terseness,
        );
        const baselinePlan = resolveDispatch({
          ...result.phaseArgs.request,
          input: { ...result.phaseArgs.request.input, kind: 'prompt', prompt: baselinePrompt },
        });
        expect(result.dispatchPlan.effectivePrompt).toBe(baselinePlan.effectivePrompt);
        expect(result.dispatchPlan.invocation!.spec).toEqual(baselinePlan.invocation!.spec);
        if (steering)
          expect(appServerBytes(cliSpec(result.dispatchPlan).codexAppServer)).toEqual(
            appServerBytes(cliSpec(baselinePlan).codexAppServer),
          );
        const observation = recorder.mock.calls[0]![0];
        const captured = await capturePreparedDispatch({ ...args, ...observation }, prepareCtx());
        expect(promptBytes(captured, captured.fixture.finalPrompt)).toBe(
          result.dispatchPlan.effectivePrompt,
        );
        expect(result.sourcePrompt).toBe(prompt);
        expect(result.dispatchPlan.effectivePrompt?.includes(WORKTREE_GIT_BOUNDARY_MARKER)).toBe(
          reads.runtime.worktreeGitBoundary,
        );
        expect(result.phaseArgs.request.worktreeGitBoundary).toBe(
          reads.runtime.worktreeGitBoundary,
        );
        expect(recorder).toHaveBeenCalledTimes(1);
        const spec = cliSpec(result.dispatchPlan);
        expect(spec.command).toBe('codex');
        expect(spec.args).toContain(steering ? 'app-server' : 'exec');
        expect(
          steering ? spec.codexAppServer!.prompt : (spec.stdinPrompt ?? spec.args.at(-1)),
        ).toBe(result.dispatchPlan.effectivePrompt);
        expect(result.phaseArgs.offer?.agentId ?? null).toBe(ref.fixture.agentId);
        if (stepId === '08c-code-review') expect(spec.assignedAgentIds).toEqual(['peer-reviewer']);
      });
  }
  for (const enabled of [false, true])
    it(`freezes T853 setting ${enabled} and the resolved prepare rows`, async () => {
      files.value = { 'package.json': '{"scripts":{"test":"vitest","typecheck":"tsc"}}' };
      const { ref } = await example('07-phase-2-implement', enabled);
      const result = await prepareBenchmarkUnit(ref, prepareCtx());
      expect(result.sourcePrompt.includes('exact verification commands')).toBe(enabled);
      if (enabled) expect(result.sourcePrompt).toContain('npm run test');
    });
  it('replays the frozen sandbox toolchain fact for the frozen image only', async () => {
    const { ref, reads } = await example('07-phase-2-implement');
    expect(
      sandboxToolchainBlock(
        (await prepareBenchmarkUnit(ref, prepareCtx())).dispatchPlan.effectivePrompt!,
      ),
    ).toBeNull();
    reads.runtime.toolchain = { imageId: reads.runtime.image, php: 'found', version: '8.3.0' };
    replaceReads(ref, reads);
    const result = await prepareBenchmarkUnit(ref, prepareCtx());
    expect(sandboxToolchainBlock(result.dispatchPlan.effectivePrompt!)).toContain('8.3.0');
    expect(result.phaseArgs.request.sandboxToolchain).toEqual({
      [provider.id]: reads.runtime.toolchain,
    });
    reads.runtime.toolchain = { imageId: `sha256:${sha256('other')}`, php: 'absent' };
    replaceReads(ref, reads);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow('Mixed runtime image');
  });
  it('refuses a missing T853 read despite production fail-open', async () => {
    const { ref, reads } = await example('07-phase-2-implement');
    reads.database = [];
    replaceReads(ref, reads);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow('Missing frozen');
  });
  it('refuses a missing corpus rather than querying retrieval live', async () => {
    const { ref } = await example();
    ref.objects.delete(sha256('{}'));
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow('Missing/corrupt');
  });
  it('refuses moving source before capture publication', async () => {
    const { args } = await example();
    await expect(
      capturePreparedDispatch(args, {
        ...prepareCtx(),
        inspect: async () => ({
          sourceHashes: { ...sourceHashes, moved: sha256('changed') },
          tree,
        }),
      }),
    ).rejects.toThrow('Moving source');
  });
  it('refuses source movement during preparation before observing the dispatch', async () => {
    const { ref } = await example();
    const recorder = vi.fn();
    let inspections = 0;
    await expect(
      prepareBenchmarkUnit(ref, {
        ...prepareCtx(),
        captureSink: recorder,
        inspect: async () => ({
          sourceHashes: ++inspections === 1 ? sourceHashes : { changed: sha256('changed') },
          tree,
        }),
      }),
    ).rejects.toThrow('Moving source');
    expect(recorder).not.toHaveBeenCalled();
  });
  it('refuses stale plan-node versions, wrong seats, fix rounds and owner capture', async () => {
    const { ref, reads, args } = await example('01-plan-build');
    reads.plan.expectedVersion = 3;
    replaceReads(ref, reads);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow('stale');
    await expect(
      capturePreparedDispatch({ ...args, seat: 'outline' }, prepareCtx()),
    ).rejects.toThrow('expansion seat');
    await expect(
      capturePreparedDispatch({ ...args, provenance: 'private-captured' } as never, prepareCtx()),
    ).rejects.toThrow('authored');
    await expect(example('07-phase-2-implement', false, { fixContext: 'retry' })).rejects.toThrow(
      'initial pass',
    );
  });
  it.each(['00-triage', '01-plan-build', '08c-code-review', '07-phase-2-implement'])(
    'keeps grading-only canaries out of %s captured prompts, objects and frozen inputs',
    async (stepId) => {
      const gradingOnly = randomUUID();
      const { args } = await example(stepId);
      // Exercise the real descriptor inspectors over fake bytes, including key material
      // beside source inputs and in excluded git metadata. Neither reader may copy bodies.
      files.value = {
        'worker.ts': `// grading-only test material: ${gradingOnly}`,
        '.git/grading-key.json': JSON.stringify({ answer: gradingOnly }),
      };
      const sources = await inspectSources(anchor, ['worker.ts']);
      const snapshot = await inspectTree(anchor);
      const objects = new Map<string, Buffer>([[sha256('{}'), Buffer.from('{}')]]);
      const key = putObject(objects, { answer: gradingOnly });
      const context = {
        ...prepareCtx(),
        inspect: undefined,
        frozenObjects: objects,
      };
      const captureArgs = { ...args, sourceHashes: sources, treeBefore: snapshot };
      const ref = await capturePreparedDispatch(captureArgs, context);
      const observed = vi.fn();
      const result = await prepareBenchmarkUnit(ref, { ...context, captureSink: observed });
      expect(observed).toHaveBeenCalledTimes(1);
      expect(ref.objects.has(key.sha256)).toBe(false);
      for (const prompt of [ref.fixture.sourcePrompt, ref.fixture.finalPrompt])
        expect(promptBytes(ref, prompt)).not.toContain(gradingOnly);
      expect([...ref.objects.values()].every((b) => !b.includes(gradingOnly))).toBe(true);
      expect(canonicalJson(readPreparation(ref))).not.toContain(gradingOnly);
      expect(canonicalJson(ref.fixture)).not.toContain(gradingOnly);
      expect(JSON.stringify(result)).not.toContain(gradingOnly);
      expect(JSON.stringify(observed.mock.calls)).not.toContain(gradingOnly);
      // The read set is entirely contestant-visible. A key smuggled beside its
      // allowlisted projections must be refused rather than silently retained.
      await expect(
        capturePreparedDispatch(
          { ...captureArgs, readSet: { ...args.readSet, gradingKey: gradingOnly } } as never,
          context,
        ),
      ).rejects.toThrow();
    },
  );
  it('refuses mixed provider versions and incompatible host architecture', async () => {
    const { ref } = await example();
    await expect(
      prepareBenchmarkUnit(ref, {
        ...prepareCtx(),
        provider: { ...provider, cliVersion: 'other' },
      }),
    ).rejects.toThrow('provider version');
    ref.fixture.environment = putObject(ref.objects, {
      ...environment,
      architecture: process.arch === 'x64' ? 'arm64' : 'x64',
    });
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow('platform/architecture');
  });
  it.each(['v26.0.0', 'v27.1.2'])(
    'records exact Node %s as provenance without refusing preparation on version alone',
    async (nodeVersion) => {
      const { args } = await example();
      const ref = await capturePreparedDispatch(
        { ...args, environment: { ...environment, nodeVersion } },
        prepareCtx(),
      );
      expect(getObject(ref.objects, ref.fixture.environment)).toMatchObject({ nodeVersion });
      const result = await prepareBenchmarkUnit(ref, prepareCtx());
      const current = await capturePreparedDispatch(args, prepareCtx());
      const currentResult = await prepareBenchmarkUnit(current, prepareCtx());
      expect(result.sourcePrompt).toBe(currentResult.sourcePrompt);
      expect(result.fingerprint).not.toBe(currentResult.fingerprint);
    },
  );
  it('creates and appends S1 codec packs without a module store', async () => {
    const { ref } = await example();
    const empty = { sha256: sha256('{}'), bytes: 2 };
    const keyBytes = Buffer.from(randomUUID());
    const key = { sha256: sha256(keyBytes), bytes: keyBytes.length };
    const objects = new Map([[key.sha256, keyBytes]]);
    const body = {
      schemaVersion: 1 as const,
      packId: ref.packId,
      topicTags: ['php'],
      stack: ['php'],
      provenance: 'public-authored' as const,
      generator: { kind: 'human' as const, family: null, model: null },
      repository: { commit: 'a'.repeat(40), tree: 'b'.repeat(40), bundleObject: empty },
      inputs: { tasks: [empty], files: [], state: empty, retrieval: empty, runtime: empty },
      key: { facts: key, tests: key, ideals: key, rubric: key, correctionLog: key },
    };
    const pack = createCapturedPack(body, objects, ref);
    const another = await example('01-plan-build');
    another.ref.fixture.unitId = 'expansion';
    const appended = appendCapturedFixture(pack, another.ref);
    expect(appended.manifest.inputs.fixtures).toHaveLength(2);
    expect(appended.manifest.keyHash).toBe(pack.manifest.keyHash);
    expect(appended.manifest.inputHash).not.toBe(pack.manifest.inputHash);
    expect(() => appendCapturedFixture(pack, ref)).toThrow('Duplicate fixture');
  });
  it('keeps peer tamper history but omits unpasted no-LSP personas from prompt and dispatch', async () => {
    const { ref, reads } = await example('08c-code-review', false, {}, true);
    reads.personas = {
      'peer-reviewer': {
        body: 'FROZEN_REVIEW_PERSONA reads .claude/agents/other.md',
        rel: '.claude/agents/peer-reviewer.md',
      },
    };
    reads.rules.isolation = true;
    replaceReads(ref, reads);
    const result = await prepareBenchmarkUnit(ref, prepareCtx());
    expect(result.sourcePrompt).toContain('tests/boundary.php:2');
    expect(result.dispatchPlan.effectivePrompt).not.toContain('FROZEN_REVIEW_PERSONA');
    expect(result.dispatchPlan.effectivePrompt).toContain('Follow the embedded protocol below.');
    expect(cliSpec(result.dispatchPlan).pastedPersonaPaths).toBeUndefined();
    reads.personas = {};
    replaceReads(ref, reads);
    const withoutPersonas = await prepareBenchmarkUnit(ref, prepareCtx());
    expect(cliSpec(result.dispatchPlan).maskAgentDefinitions).toBe(
      cliSpec(withoutPersonas.dispatchPlan).maskAgentDefinitions,
    );
    expect(cliSpec(result.dispatchPlan).maskAgentDefinitions).toBe(true);
    const history = reads.database.find((r) => r.params.includes('verification.check_tamper'))!;
    reads.database = reads.database.filter((r) => r !== history);
    replaceReads(ref, reads);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow('Missing frozen');
  });
  it.each<{
    name: string;
    providerName: BenchmarkProvider['name'];
    instructions: Record<string, string>;
    namesAgentPath: boolean;
  }>([
    {
      name: 'native instruction reference',
      providerName: 'codex' as const,
      instructions: { 'AGENTS.md': 'Read .claude/agents/peer-reviewer.md first.' },
      namesAgentPath: true,
    },
    {
      name: 'imported instruction reference',
      providerName: 'claude-code' as const,
      instructions: {
        'CLAUDE.md': '@docs/review.md',
        'docs/review.md': '@../.claude/agents/peer-reviewer.md',
      },
      namesAgentPath: true,
    },
    {
      name: 'native instruction with an unexpanded import',
      providerName: 'codex' as const,
      instructions: {
        'AGENTS.md': '@docs/review.md',
        'docs/review.md': 'Read .claude/agents/peer-reviewer.md first.',
      },
      namesAgentPath: false,
    },
    {
      name: 'absent instruction file',
      providerName: 'codex' as const,
      instructions: {},
      namesAgentPath: false,
    },
  ])('matches production isolation for a frozen $name', async (scenario) => {
    const { args, reads } = await example('08c-code-review');
    reads.rules.isolation = true;
    files.value = { ...scenario.instructions, 'worker.ts': 'frozen source' };
    // Use the descriptor inspectors so instruction bytes and imported files are
    // part of the frozen checkout verified both before and after preparation.
    const context = {
      ...prepareCtx(),
      inspect: undefined,
      provider: { ...provider, name: scenario.providerName },
      frozenObjects: new Map([[sha256('{}'), Buffer.from('{}')]]),
    };
    const ref = await capturePreparedDispatch(
      {
        ...args,
        sourceHashes: await inspectSources(anchor, ['worker.ts']),
        treeBefore: await inspectTree(anchor),
      },
      context,
    );
    const adapter = cliAdapterRegistry.get(scenario.providerName);
    const productionScan = await instructionsNameAgentPath({
      workerTree: anchor,
      rulesFile: adapter.rulesFile,
      rulesFileMode: adapter.rulesFileMode === 'import' ? 'import' : 'native',
    });
    expect(productionScan).toBe(scenario.namesAgentPath);
    const result = await prepareBenchmarkUnit(ref, context);
    const productionPlan = resolveDispatch({
      ...result.phaseArgs.request,
      instructionsNameAgentPath: productionScan,
    });
    expect(cliSpec(result.dispatchPlan).maskAgentDefinitions).toBe(
      cliSpec(productionPlan).maskAgentDefinitions,
    );
    expect(Boolean(cliSpec(result.dispatchPlan).maskAgentDefinitions)).toBe(
      !scenario.namesAgentPath,
    );
    expect(result.phaseArgs.request.instructionsNameAgentPath).toBe(productionScan);

    files.value[adapter.rulesFile] = 'Changed after capture';
    await expect(prepareBenchmarkUnit(ref, context)).rejects.toThrow('Moving source tree');
  });
  it('verifies a frozen instruction scan when imported git metadata changes', async () => {
    const { args, reads } = await example('08c-code-review');
    reads.rules.isolation = true;
    files.value = {
      'CLAUDE.md': '@.git/rules.md',
      '.git/rules.md': 'Read .claude/agents/peer-reviewer.md first.',
      'worker.ts': 'frozen source',
    };
    const context = {
      ...prepareCtx(),
      inspect: undefined,
      provider: { ...provider, name: 'claude-code' as const },
      frozenObjects: new Map([[sha256('{}'), Buffer.from('{}')]]),
    };
    const capturedTree = await inspectTree(anchor);
    const ref = await capturePreparedDispatch(
      {
        ...args,
        sourceHashes: await inspectSources(anchor, ['worker.ts']),
        treeBefore: capturedTree,
      },
      context,
    );
    const result = await prepareBenchmarkUnit(ref, context);
    expect(result.phaseArgs.request.instructionsNameAgentPath).toBe(true);
    expect(cliSpec(result.dispatchPlan).maskAgentDefinitions).toBeUndefined();
    files.value['.git/rules.md'] = 'No agent references remain.';
    expect(await inspectTree(anchor)).toEqual(capturedTree);
    await expect(prepareBenchmarkUnit(ref, context)).rejects.toThrow(
      'Frozen instruction scan drift',
    );
  });
  it.each(['missing', 'duplicate', 'mode', 'verdict'])(
    'refuses a %s frozen selected-adapter instruction scan',
    async (change) => {
      const { ref, reads } = await example('08c-code-review');
      reads.rules.isolation = true;
      replaceReads(ref, reads);
      const preparation = readPreparation(ref);
      const scan = preparation.instructionScans.find((s) => s.provider === provider.name)!;
      if (change === 'missing')
        preparation.instructionScans = preparation.instructionScans.filter((s) => s !== scan);
      else if (change === 'duplicate') preparation.instructionScans.push(scan);
      else if (change === 'mode') scan.rulesFileMode = 'import';
      else scan.namesAgentPath = true;
      ref.fixture.preparation = putObject(ref.objects, preparation);
      await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow(
        change === 'verdict'
          ? 'Frozen instruction scan drift'
          : 'Missing/mixed frozen instruction scan',
      );
    },
  );
  it('refuses nonempty test-capture history before its filesystem/config readers can run', async () => {
    const { ref, reads } = await example('08c-code-review');
    const pending = reads.database.find((r) => r.params.includes('fix_tests.before'))!;
    pending.rows = [[randomUUID()]];
    replaceReads(ref, reads);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toMatchObject({
      cause: { message: 'Unsettled/nonempty test capture history is outside benchmark v1' },
    });
  });
  it('refuses a missing verification stamp before the peer observer can inspect git', async () => {
    const { ref, reads } = await example('08c-code-review');
    reads.database = reads.database.filter((r) => !r.params.includes('verification.tree'));
    replaceReads(ref, reads);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow(
      'verification read stamp',
    );
  });
  it('rejects extra credential fields, missing frozen groups, and unsupported effort', async () => {
    const { ref, args } = await example();
    await expect(
      capturePreparedDispatch(
        { ...args, readSet: { ...args.readSet, config: undefined } } as never,
        prepareCtx(),
      ),
    ).rejects.toThrow();
    await expect(
      prepareBenchmarkUnit(ref, {
        ...prepareCtx(),
        provider: { ...provider, envVars: {} },
      } as never),
    ).rejects.toThrow();
    await expect(
      prepareBenchmarkUnit(ref, { ...prepareCtx(), effortLevel: 'invalid' }),
    ).rejects.toThrow('effort');
  });
  it.each([
    [
      '00-triage',
      { description: '', fromPlanChat: true, pinnedPath: 'full_workflow', pinnedBroadAudit: true },
    ],
    ['01-plan-build', { mode: 'greenfield', hasPdfInputs: true, brief: 'Bounded planning' }],
    [
      '07-phase-2-implement',
      {
        specView: 'Read .haive/spec.md',
        gateFeedback: 'Preserve the boundary',
        planImpact: 'Inventory component',
      },
    ],
    ['08c-code-review', { level: 'none', reviewDimensionIds: [] }],
  ])(
    'preserves %s optional builder branches against baseline augmentation',
    async (stepId, overrides) => {
      const { ref, prompt, reads } = await example(stepId, false, overrides);
      reads.config.terseness = 'off';
      replaceReads(ref, reads);
      const result = await prepareBenchmarkUnit(ref, prepareCtx());
      const legacy = await baselineAugmentation(prompt, ref.fixture.shape === 'mining', 'off');
      const baseline = resolveDispatch({
        ...result.phaseArgs.request,
        input: {
          kind: 'prompt',
          capabilities: result.phaseArgs.request.input.capabilities,
          prompt: legacy,
        },
      });
      expect(result.dispatchPlan.invocation!.spec).toEqual(baseline.invocation!.spec);
    },
  );
  it('refuses missing builder inputs rather than rendering undefined', async () => {
    const { args } = await example();
    delete args.readSet.detect.title;
    await expect(capturePreparedDispatch(args, prepareCtx())).rejects.toThrow();
  });
  it('retains the verification observer fingerprint without substituting the manifest tree algorithm', async () => {
    const { ref, reads } = await example('08c-code-review');
    const row = reads.database.find((r) => r.params.includes('verification.tree'))!.rows[0]!;
    (row[2] as Record<string, unknown>).changeFingerprint = sha256(
      'normal changed-file verification fingerprint',
    );
    replaceReads(ref, reads);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toMatchObject({
      sourcePrompt: expect.any(String),
    });
  });
  it('requires and captures the referenced corpus without copying grading objects', async () => {
    const { args } = await example();
    const gradingCanary = randomUUID();
    const inputs = new Map<string, Buffer>();
    const corpus = putObject(inputs, { documents: ['Authored lexical corpus'] });
    const grading = putObject(inputs, { hiddenAnswer: gradingCanary });
    args.readSet.retrieval.corpus = corpus;
    await expect(capturePreparedDispatch(args, prepareCtx())).rejects.toThrow('Missing/corrupt');
    const ref = await capturePreparedDispatch(args, { ...prepareCtx(), frozenObjects: inputs });
    expect(ref.objects.has(corpus.sha256)).toBe(true);
    expect(ref.objects.has(grading.sha256)).toBe(false);
    expect([...ref.objects.values()].every((value) => !value.includes(gradingCanary))).toBe(true);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toMatchObject({
      sourcePrompt: args.sourcePrompt,
    });
  });
});
