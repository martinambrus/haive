// Frozen-capture example builders shared by the S3 benchmark controls. COPIED from
// benchmark-capture.test.ts (lines 175-534 at 58ac1825a); that test keeps its own local copy.
// vi.mock blocks cannot live here: a test file that imports this module must declare its own
// fs-safe, postgres, ioredis and exec-core mocks (see the head of benchmark-capture.test.ts).
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import {
  capturePreparedDispatch as captureV2,
  readPreparation,
  type FixtureRef,
} from '../../src/benchmark/capture.js';
import { dispatchProfile, type BenchmarkProvider } from '../../src/benchmark/prepare-unit.js';
import {
  putObject,
  type FrozenReadSet,
  type TreeSnapshot,
} from '../../src/benchmark/manifest-inputs.js';
import { withWorktreeGitBoundary } from '../../src/repo/worktree-git-boundary.js';
import { triageStep } from '../../src/step-engine/steps/workflow/00-triage.js';
import { phase2ImplementStep } from '../../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { codeReviewStep } from '../../src/step-engine/steps/workflow/08c-code-review.js';
import { buildPlanExpansionOffer } from '../../src/step-engine/steps/plan/01-plan-build.js';
import { unsealPersonaMarkers } from '../../src/step-engine/persona-seal.js';
import type { StepContext } from '../../src/step-engine/step-definition.js';

export const tree: TreeSnapshot = {
  files: [],
  directories: [],
  hash: sha256(canonicalJson({ files: [], directories: [] })),
};
export const sourceHashes = {
  'packages/worker/src/step-engine/step-runner.ts': sha256('worker source'),
};
export const inspect = vi.fn(async () => ({ sourceHashes, tree }));
export const anchor = '/authored-harness';
export const provider: BenchmarkProvider = {
  id: randomUUID(),
  userId: randomUUID(),
  name: 'codex',
  authMode: 'subscription',
  model: 'test-model',
  cliVersion: 'pinned-test',
  effortLevel: 'high',
  rulesContent: '',
};
export const environment = {
  nodeVersion: process.version,
  platform: 'linux' as const,
  architecture: process.arch as 'x64',
  build: 'test-build',
  cliVersion: provider.cliVersion,
  imageIdentity: `sha256:${sha256('fixture-image')}`,
};

export function corpusObjects(snapshot: TreeSnapshot = tree) {
  const objects = new Map<string, Buffer>();
  const corpus = putObject(objects, {
    version: 1,
    recipe: {
      version: 's4b-lexical-v1',
      collectorSourceHash: sha256('collector'),
      chunkerSourceHash: sha256('chunker'),
      textConfig: 'haive_english_verbatim_v1',
      postgresMajor: 18,
    },
    settings: { ...DEFAULT_RAG_SEARCH_CONFIG, lexicalOnly: true },
    snapshots: {
      unit: {
        role: 'initial',
        commit: 'a'.repeat(40),
        gitTree: 'b'.repeat(40),
        sourceTreeHash: snapshot.hash,
        files: [],
        chunks: [],
      },
    },
  });
  return { objects, corpus };
}
// All inherited S2 controls deliberately replay the strict legacy format. New v2 controls below
// exercise first capture and exact baseline adaptation without guessed prompt scaffolding.
export async function capturePreparedDispatch(
  args: Omit<
    Parameters<typeof captureV2>[0],
    'baselineDispatch' | 'hostPathBindings' | 'deliveryHash'
  >,
  context: Parameters<typeof captureV2>[1],
) {
  const ctx = { ...prepareCtx(), ...context };
  const ref = await captureV2(
    {
      ...args,
      baselineDispatch: dispatchProfile(ctx),
      hostPathBindings: [],
      deliveryHash: sha256('legacy-only test'),
    },
    ctx,
  );
  const decoded = readPreparation(ref);
  if (decoded.schemaVersion !== 2) throw new Error('Expected v2 writer');
  const {
    schemaVersion: _v,
    baselineDispatch: _b,
    hostPathBindings: _h,
    deliveryHash: _d,
    ...legacy
  } = decoded;
  // A real legacy preparation predates ragMode, so the key is removed to exercise that path.
  const { ragMode: _ragMode, ...runtime } = legacy.readSet.runtime;
  ref.fixture.preparation = putObject(ref.objects, {
    ...legacy,
    readSet: { ...legacy.readSet, runtime },
  });
  return ref;
}

export async function example(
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
    retrieval: {
      mode: 'lexical',
      corpus: corpusObjects().corpus,
      settings: { snapshotId: 'unit' },
    },
    runtime: {
      image: environment.imageIdentity,
      browser: false,
      ddev: false,
      integrations: [],
      customMcp: [],
      lsp: false,
      worktreeGitBoundary: !['00-triage', '01-plan-build'].includes(stepId),
      ragMode: 'internal',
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
  // A captured prompt is at rest, in the canonical form the production capture sites store.
  prompt = unsealPersonaMarkers(prompt);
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
      adaptedPrompt: withWorktreeGitBoundary(prompt, reads.runtime.worktreeGitBoundary),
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
      adaptedPrompt: withWorktreeGitBoundary(prompt, reads.runtime.worktreeGitBoundary),
      sourceHashes,
      treeBefore: tree,
      environment,
    },
  };
}
export const prepareCtx = () => ({
  repositoryAnchor: anchor,
  sourceAnchor: anchor,
  inspect,
  provider,
  frozenObjects: corpusObjects().objects,
  inspectedImageIds: new Set([environment.imageIdentity]),
});
export function replaceReads(ref: FixtureRef, reads: FrozenReadSet) {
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
