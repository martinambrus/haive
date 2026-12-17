import { describe, expect, it, vi } from 'vitest';
import { sha256, canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { DEFAULT_RAG_SEARCH_CONFIG } from '@haive/shared/rag';
import { capturePreparedDispatch } from '../src/benchmark/capture.js';
import { putObject, type FrozenReadSet } from '../src/benchmark/manifest-inputs.js';
import { WORKTREE_GIT_BOUNDARY_PROMPT } from '../src/repo/worktree-git-boundary.js';
import { withSandboxToolchain } from '../src/sandbox/toolchain-prompt.js';
vi.mock('../src/orchestrator/agent-isolation.js', () => ({
  instructionsNameAgentPath: vi.fn(async () => false),
}));
const uuid = '11111111-1111-4111-8111-111111111111';
const image = `sha256:${sha256('inspected synthetic image')}`;
function sample() {
  const tree = {
    files: [],
    directories: [],
    hash: sha256(canonicalJson({ files: [], directories: [] })),
  };
  const sourceHashes = { 'worker.ts': sha256('worker') };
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
        sourceTreeHash: tree.hash,
        files: [],
        chunks: [],
      },
    },
  });
  const readSet: FrozenReadSet = {
    schemaVersion: 1,
    detect: {
      title: 'Task',
      description: 'Request',
      heuristicPath: 'quick_bugfix',
      heuristicReason: 'bounded',
      repositoryId: uuid,
      fromPlanChat: false,
    },
    form: {},
    upstream: {},
    task: { taskId: uuid, taskStepId: uuid, userId: uuid, round: 0 },
    database: [],
    plan: { nodes: [], targetId: null, expectedVersion: null },
    attachments: [],
    ledger: [],
    guidance: [],
    globalKb: [],
    skills: [],
    personas: {},
    approvals: {},
    rules: { provider: '', injection: false, isolation: false },
    config: { terseness: 'off', checksInImplementation: false },
    retrieval: { mode: 'lexical', corpus, settings: { snapshotId: 'unit' } },
    runtime: {
      image,
      browser: false,
      ddev: false,
      lsp: false,
      integrations: [],
      customMcp: [],
      worktreeGitBoundary: false,
      ragMode: 'internal',
      toolchain: null,
    },
    seeds: { clock: '2026-12-16T00:00:00.000Z', seed: 'synthetic' },
  };
  return {
    args: {
      packId: 'synthetic',
      provenance: 'public-authored' as const,
      stepId: '00-triage',
      unitId: 'unit',
      shape: 'llm' as const,
      agentId: null,
      seat: null,
      readSet,
      sourcePrompt: 'Body',
      adaptedPrompt: 'Body',
      sourceHashes,
      treeBefore: tree,
      environment: {
        nodeVersion: process.version,
        platform: 'linux' as const,
        architecture: process.arch as 'x64',
        build: 'synthetic',
        cliVersion: '1',
        imageIdentity: image,
      },
      baselineDispatch: {
        provider: {
          id: uuid,
          userId: uuid,
          name: 'codex' as const,
          model: 'synthetic',
          cliVersion: '1',
          effortLevel: null,
          rulesContent: '',
          authMode: 'subscription' as const,
        },
        effortLevel: null,
        steeringRequested: false,
        codexAppServer: null,
      },
      hostPathBindings: [],
      deliveryHash: sha256('delivery'),
    },
    ctx: {
      repositoryAnchor: '/synthetic',
      sourceAnchor: '/synthetic',
      inspectedImageIds: new Set([image]),
      frozenObjects: objects,
      inspect: async () => ({ sourceHashes, tree }),
    },
  };
}
describe('capture choke-point regressions', () => {
  for (const boundary of [false, true])
    for (const php of [null, 'found', 'absent'] as const) {
      it(`refuses mismatched owned blocks at capture: boundary=${boundary}, toolchain=${php}`, async () => {
        const { args, ctx } = sample();
        args.readSet.runtime.worktreeGitBoundary = boundary;
        args.readSet.runtime.toolchain = php ? { imageId: image, php } : null;
        const decoy = `Quoted body:\n${WORKTREE_GIT_BOUNDARY_PROMPT}\n${withSandboxToolchain('quote', { imageId: image, php: 'absent' })}`;
        args.adaptedPrompt = withSandboxToolchain(
          boundary ? `${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${decoy}` : decoy,
          args.readSet.runtime.toolchain,
        );
        await expect(capturePreparedDispatch(args, ctx)).resolves.toMatchObject({
          packId: 'synthetic',
        });
        args.adaptedPrompt = withSandboxToolchain(
          boundary ? decoy : `${WORKTREE_GIT_BOUNDARY_PROMPT}\n\n${decoy}`,
          args.readSet.runtime.toolchain,
        );
        await expect(capturePreparedDispatch(args, ctx)).rejects.toThrow('boundary');
        args.readSet.runtime.worktreeGitBoundary = false;
        args.adaptedPrompt = php
          ? decoy
          : withSandboxToolchain(decoy, { imageId: image, php: 'found' });
        await expect(capturePreparedDispatch(args, ctx)).rejects.toThrow('toolchain');
      });
    }
  it.each([
    ['php:8.3', 'Invalid inspected image ID'],
    [`php@sha256:${sha256('image')}`, 'Invalid inspected image ID'],
    [sha256('image'), 'Invalid inspected image ID'],
    [`sha256:${sha256('invented')}`, 'Missing inspected image proof'],
  ])(
    'refuses a tag, repository digest or uninspected image at capture: %s',
    async (bad, refusal) => {
      const { args, ctx } = sample();
      args.readSet.runtime.image = bad;
      args.environment.imageIdentity = bad;
      await expect(capturePreparedDispatch(args, ctx)).rejects.toThrow(refusal);
    },
  );
  it('refuses a wrong corpus snapshot at the capture boundary', async () => {
    const { args, ctx } = sample();
    args.readSet.retrieval.settings.snapshotId = 'wrong';
    await expect(capturePreparedDispatch(args, ctx)).rejects.toThrow('corpus snapshot');
  });
  it.each(['php:8.3', `php@sha256:${sha256('image')}`, sha256('image')])(
    'independently checks the read-set image with a valid environment (carry 56): %s',
    async (bad) => {
      const { args, ctx } = sample();
      args.readSet.runtime.image = bad;
      // environment.imageIdentity remains valid: the environment parser cannot cause this refusal.
      await expect(capturePreparedDispatch(args, ctx)).rejects.toThrow(
        'Invalid inspected image ID',
      );
    },
  );
});
