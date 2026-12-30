import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { DockerVolumeMount } from '../src/sandbox/docker-runner.js';
import { buildMountArgs, defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { forgetGeminiSettings } from '../src/sandbox/gemini-settings.js';
import * as taskAuth from '../src/sandbox/task-auth-volume.js';
import { GrokAdapter } from '../src/cli-adapters/grok.js';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONFIG_KEYS,
  configService,
  type CliExecInvocationKind,
  type CliExecJobPayload,
} from '@haive/shared';

// WORKER_REPO_STORAGE_ROOT is read from the environment once, at import time, so the
// fixture root has to exist and be exported before exec-core.js is pulled in.
const storageRoot = await mkdtemp(path.join(os.tmpdir(), 'haive-exec-boundary-'));
process.env.REPO_STORAGE_ROOT = storageRoot;

const stubs = vi.hoisted(() => ({
  runInSandbox: vi.fn(),
  authMounts: [] as DockerVolumeMount[],
  appReach: null as any,
  stepWarning: vi.fn(async (..._args: unknown[]) => undefined),
  error: null as Error | null,
  invocation: { repoMount: null as unknown, hasWorktree: false, hasRepo: true } as {
    repoMount: unknown;
    hasWorktree: boolean;
    hasRepo: boolean;
    workspaceKind?: string;
    baseMount?: DockerVolumeMount;
    snapshots?: { target: { tracked: Set<string> }; base: { tracked: Set<string> } };
  },
  ensureRepoMountWritable: vi.fn(),
  mcp: vi.fn(async (..._args: unknown[]) => ({ files: [], extraArgs: [] })),
  secretMasks: vi.fn().mockResolvedValue([]),
  agentMasks: vi.fn(async (..._args: unknown[]) => ({
    mounts: [] as unknown[],
    records: [] as unknown[],
  })),
}));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    lstat: (...args: Parameters<typeof real.lstat>) => {
      if (stubs.error && String(args[0]).endsWith('/.git')) throw stubs.error;
      return real.lstat(...args);
    },
  };
});
afterEach(() => {
  stubs.error = null;
});

vi.mock('../src/sandbox/sandbox-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.runInSandbox,
}));
// Replaced whole, not spread over importOriginal: loading the real resolvers re-enters exec-core
// through a cycle, and the sub-agent runner then keeps the unmocked binding.
vi.mock('../src/queues/cli-exec/resolvers.js', async () => ({
  WORKER_REPO_STORAGE_ROOT: process.env.REPO_STORAGE_ROOT,
  resolveInvocationWorkerRoot: (await import('../src/repo/worktree-git-boundary.js'))
    .resolveInvocationWorkerRoot,
  resolveInvocationRepoMount: async () => stubs.invocation,
  ensureRepoMountWritable: stubs.ensureRepoMountWritable,
  loadProviderRuntimeConfig: async () => ({
    wrapperContent: provider.wrapperContent,
    sandboxImage: null,
    networkPolicy: null,
    egressDomains: [],
  }),
  resolveAuthMounts: async () => [...stubs.authMounts],
  resolveMcpExtraFiles: stubs.mcp,
  resolveEffectiveEgressDomains: () => [],
  resolveTaskEgressOverride: async (_db: unknown, _taskId: unknown, policy: unknown) => policy,
  createStepStatusUpdater: () => undefined,
  tryJsonParse: (raw: string) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  },
}));
vi.mock('../src/queues/cli-exec/images.js', () => ({ resolveSandboxImageTag: async () => null }));
vi.mock('../src/queues/cli-exec/secret-mask.js', () => ({
  resolveSecretMasks: stubs.secretMasks,
  assertPastedPersonasStillAllowed: async () => undefined,
}));
vi.mock('../src/queues/cli-exec/ddev-generated-mask.js', () => ({
  resolveDdevGeneratedMasks: async () => [],
}));
vi.mock('../src/queues/cli-exec/agent-definition-mask.js', async (original) => ({
  ...(await original<typeof import('../src/queues/cli-exec/agent-definition-mask.js')>()),
  resolveAgentDefinitionMasks: stubs.agentMasks,
  removeAgentMaskStubs: async () => undefined,
}));
vi.mock('../src/queues/cli-exec/app-reach.js', () => ({
  resolveAppReach: async () => stubs.appReach,
}));
// An unreserved sentinel proves the cache spread itself, independently of reserved-name filtering.
vi.mock('../src/sandbox/npm-cache.js', async (original) => ({
  ...(await original<any>()),
  NPM_CACHE_ENV: { npm_config_cache: '/tmp/haive-npm-cache', CACHE_LAUNCH: 'launch-cache' },
}));

vi.mock('../src/db.js', () => ({ getDb: () => db }));
vi.mock('../src/step-engine/step-ownership.js', async (original) => ({
  ...(await original<typeof import('../src/step-engine/step-ownership.js')>()),
  appendInvocationStepWarning: stubs.stepWarning,
}));
vi.mock('../src/queues/cli-exec/preempt-mark.js', () => ({
  consumePreemptionMark: async () => null,
}));
vi.mock('../src/queues/cli-stream-publisher.js', async (original) => ({
  ...(await original<typeof import('../src/queues/cli-stream-publisher.js')>()),
  publishCliChunk: vi.fn(),
  publishCliSteerable: vi.fn(async () => undefined),
}));
vi.mock('../src/queues/cli-exec/run-superseded.js', async (original) => ({
  ...(await original<typeof import('../src/queues/cli-exec/run-superseded.js')>()),
  watchSupersededRun: () => null,
}));

const { executeByKind } = await import('../src/queues/cli-exec/exec-core.js');
const { adaptRetrievalProtocol, retrievalGuidanceLines, SERENA_SWAPS } =
  await import('../src/step-engine/steps/_retrieval-guidance.js');
const { NPM_CACHE_ENV, NPM_CACHE_SEED_PRELUDE, npmCacheMount } =
  await import('../src/sandbox/npm-cache.js');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const REPO_ID = '22222222-2222-4222-8222-222222222222';
const SUBPATH = `${USER_ID}/${REPO_ID}`;
const WORKTREE_SUBPATH = `${SUBPATH}/.haive/worktrees/feature`;
const WORKDIR = '/haive/workdir';

const repoDir = path.join(storageRoot, SUBPATH);
const treeDir = path.join(repoDir, '.haive/worktrees/feature');

afterAll(async () => {
  await rm(storageRoot, { recursive: true, force: true });
});

const provider = {
  id: 'prov-1',
  name: 'claude-code',
  wrapperPath: null,
  wrapperContent: null as string | null,
  executablePath: null,
  cliArgs: [],
  envVars: {},
  effortLevel: null,
  model: null,
  networkPolicy: null,
  egressDomains: [],
};

// No invocation id: the stream, steer and supersede machinery stays out of a test that is about
// which mounts reach the sandbox.
let toolingConsent: unknown = null;
const toolingEvents: unknown[] = [];
const db = {
  transaction: async (fn: any) => fn(db),
  select: () => ({
    from: () => ({
      where: () => ({
        for: async () => [],
        limit: async () => [{ taskId: 'task-1', userId: USER_ID, repositoryId: REPO_ID }],
      }),
    }),
  }),
  query: {
    taskEvents: { findMany: async () => toolingEvents.slice(-1) },
    tasks: { findFirst: async () => ({ repositoryId: REPO_ID, userId: USER_ID }) },
    repositories: {
      findFirst: async () => ({
        rtkEnabled: true,
        userId: USER_ID,
        projectToolingConsent: toolingConsent,
      }),
    },
    cliProviders: { findFirst: async () => provider },
    taskAttachments: { findMany: async () => [] },
  },
  insert: () => ({
    values: async (e: unknown) => {
      toolingEvents.push(e);
    },
  }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
} as never;

const step = (id: string) => ({ id, prompt: id, expectJsonOutput: false });
const SPECS: Record<CliExecInvocationKind, unknown> = {
  cli: { command: 'claude', args: ['-p', 'x'], env: {} },
  agent_mining: { command: 'claude', args: ['-p', 'x'], env: {} },
  subagent_sequential: { mode: 'sequential', steps: [step('a')], synthesis: step('z') },
  subagent_native: { mode: 'native', steps: [step('a')], synthesis: step('z') },
};

const payloadFor = (kind: CliExecInvocationKind): CliExecJobPayload =>
  ({
    invocationId: '',
    taskId: 'task-1',
    taskStepId: null,
    userId: USER_ID,
    cliProviderId: 'prov-1',
    kind,
    spec: SPECS[kind],
    timeoutMs: 1000,
  }) as CliExecJobPayload;

const ro = (subpath: string, rel: string) => ({
  source: 'haive_repos',
  target: `${WORKDIR}/${rel}`,
  subpath: `${subpath}/${rel}`,
  readOnly: true,
});
const rw = (subpath: string, rel: string) => ({
  source: 'haive_repos',
  target: `${WORKDIR}/${rel}`,
  subpath: `${subpath}/${rel}`,
});

beforeEach(async () => {
  toolingConsent = null;
  stubs.appReach = null;
  provider.envVars = {};
  toolingEvents.length = 0;
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(
    (await import('node:crypto')).randomBytes(32).toString('hex'),
  );
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  stubs.ensureRepoMountWritable.mockClear();
  stubs.mcp.mockClear();
  stubs.agentMasks.mockClear();
  stubs.stepWarning.mockClear();
  stubs.runInSandbox.mockReset();
  stubs.runInSandbox.mockResolvedValue({
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
    resolvedCommand: 'claude',
    wrapperId: null,
  });
  await rm(repoDir, { recursive: true, force: true });
  for (const tree of [repoDir, treeDir]) {
    for (const name of ['state', 'knowledge_base', 'learnings']) {
      await mkdir(path.join(tree, '.haive-data', name), { recursive: true });
    }
  }
  await mkdir(path.join(repoDir, '.git'));
});

const KINDS: CliExecInvocationKind[] = [
  'cli',
  'agent_mining',
  'subagent_sequential',
  'subagent_native',
];

describe.each(KINDS)('exec-core, kind %s: the boundary mounts an agent sandbox gets', (kind) => {
  it.each(['EMFILE', 'ENFILE', 'EACCES', 'EIO'])(
    'starts no container when the .git lookup fails with %s',
    async (code) => {
      const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: SUBPATH };
      stubs.invocation = { repoMount, hasWorktree: false, hasRepo: true };
      const err = Object.assign(new Error('injected boundary lookup failure'), { code });
      stubs.error = err;
      await expect(executeByKind(db, payloadFor(kind), {} as never, {})).rejects.toBe(err);
      expect(stubs.runInSandbox).not.toHaveBeenCalled();
    },
  );

  it.each(['ENOENT', 'ENOTDIR'])('runs without a .git boundary on %s', async (code) => {
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: SUBPATH };
    stubs.invocation = { repoMount, hasWorktree: false, hasRepo: true };
    stubs.error = Object.assign(new Error('injected absent lookup'), { code });
    await executeByKind(db, payloadFor(kind), {} as never, {});
    expect(stubs.runInSandbox).toHaveBeenCalled();
    for (const [spec, options] of stubs.runInSandbox.mock.calls) {
      expect(options.extraMounts).not.toContainEqual(ro(SUBPATH, '.git'));
      expect(spec.extraFiles ?? []).not.toContainEqual({
        containerPath: `${WORKDIR}/.git`,
        content: '',
      });
    }
  });

  it('mounts .git, .haive-data and .haive/worktrees under the repository root, ahead of the repository mount', async () => {
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: SUBPATH };
    stubs.invocation = { repoMount, hasWorktree: false, hasRepo: true };

    await executeByKind(db, payloadFor(kind), {} as never, {});

    expect(stubs.runInSandbox).toHaveBeenCalled();
    for (const [, options] of stubs.runInSandbox.mock.calls) {
      expect(options.extraMounts).toEqual([
        ro(SUBPATH, '.git'),
        ro(SUBPATH, '.haive-data'),
        rw(SUBPATH, '.haive-data/knowledge_base'),
        rw(SUBPATH, '.haive-data/learnings'),
        rw(SUBPATH, '.haive'),
        ro(SUBPATH, '.haive/worktrees'),
        repoMount,
        npmCacheMount(),
      ]);
    }
  });

  it('creates an absent .haive/worktrees before mounting it, and refuses to start on a link there', async () => {
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: SUBPATH };
    stubs.invocation = { repoMount, hasWorktree: false, hasRepo: true };
    await rm(path.join(repoDir, '.haive'), { recursive: true });

    await executeByKind(db, payloadFor(kind), {} as never, {});

    expect((await lstat(path.join(repoDir, '.haive/worktrees'))).isDirectory()).toBe(true);
    for (const [, options] of stubs.runInSandbox.mock.calls) {
      expect(options.extraMounts).toContainEqual(ro(SUBPATH, '.haive/worktrees'));
    }

    stubs.runInSandbox.mockClear();
    await mkdir(path.join(repoDir, 'elsewhere/worktrees'), { recursive: true });
    await rm(path.join(repoDir, '.haive'), { recursive: true });
    await symlink(path.join(repoDir, 'elsewhere'), path.join(repoDir, '.haive'));

    await expect(executeByKind(db, payloadFor(kind), {} as never, {})).rejects.toThrow(
      /^\.haive in .* is a file or a link/,
    );
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expect(await readdir(path.join(repoDir, 'elsewhere/worktrees'))).toEqual([]);
  });

  it('masks the worktree gitfile and mounts the worktree’s own .haive-data', async () => {
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH };
    stubs.invocation = { repoMount, hasWorktree: true, hasRepo: true };

    await executeByKind(db, payloadFor(kind), {} as never, {});

    expect(stubs.runInSandbox).toHaveBeenCalled();
    for (const [spec, options] of stubs.runInSandbox.mock.calls) {
      expect(options.extraMounts).toEqual([
        ro(WORKTREE_SUBPATH, '.haive-data'),
        rw(WORKTREE_SUBPATH, '.haive-data/knowledge_base'),
        rw(WORKTREE_SUBPATH, '.haive-data/learnings'),
        repoMount,
        npmCacheMount(),
      ]);
      expect(spec.extraFiles).toContainEqual({ containerPath: `${WORKDIR}/.git`, content: '' });
    }
  });

  it('seeds the private npm cache before the command runs, and points npm at it', async () => {
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: SUBPATH };
    stubs.invocation = { repoMount, hasWorktree: false, hasRepo: true };

    await executeByKind(db, payloadFor(kind), {} as never, {});

    expect(stubs.runInSandbox).toHaveBeenCalled();
    for (const [spec] of stubs.runInSandbox.mock.calls) {
      expect(spec.prelude.startsWith(NPM_CACHE_SEED_PRELUDE)).toBe(true);
      expect(spec.env).toMatchObject(NPM_CACHE_ENV);
    }
  });

  it('mounts neither for a task with no repository', async () => {
    const scratchSubpath = `${USER_ID}/_scratch/33333333-3333-3333-3333-333333333333`;
    await mkdir(path.join(storageRoot, scratchSubpath), { recursive: true });
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: scratchSubpath };
    stubs.invocation = { repoMount, hasWorktree: false, hasRepo: false };

    await executeByKind(db, payloadFor(kind), {} as never, {});

    expect(stubs.runInSandbox).toHaveBeenCalled();
    for (const [, options] of stubs.runInSandbox.mock.calls) {
      expect(options.extraMounts).toEqual([repoMount, npmCacheMount()]);
    }
  });
});

describe('committed snapshot execution admission', () => {
  it('NULL/NULL retains the normal live-checkout mount', async () => {
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: SUBPATH };
    stubs.invocation = { repoMount, hasWorktree: false, hasRepo: true };
    await executeByKind(
      db,
      { ...payloadFor('agent_mining'), snapshotRef: null, baseSnapshotRef: null },
      {} as never,
      {},
    );
    expect(stubs.runInSandbox).toHaveBeenCalled();
    expect(stubs.runInSandbox.mock.calls[0]?.[1].extraMounts).toContainEqual(repoMount);
  });

  it.each(KINDS)(
    'mounts both pinned %s trees read-only with no writable metadata overlay',
    async (kind) => {
      const snapshotRef = {
        version: 1 as const,
        userId: randomUUID(),
        repositoryId: randomUUID(),
        taskId: randomUUID(),
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        inventoryId: randomUUID(),
        inventorySha256: 'c'.repeat(64),
      };
      const repoMount = {
        source: 'haive_repos',
        target: WORKDIR,
        subpath: WORKTREE_SUBPATH,
        readOnly: true,
      };
      const baseMount = {
        source: 'haive_repos',
        target: '/haive/diff-base',
        subpath: `${SUBPATH}/base/tree`,
        readOnly: true,
      };
      stubs.invocation = {
        repoMount,
        hasWorktree: false,
        hasRepo: true,
        workspaceKind: 'snapshot',
        baseMount,
        snapshots: { target: { tracked: new Set(['.env']) }, base: { tracked: new Set() } },
      };
      await executeByKind(
        db,
        {
          ...payloadFor(kind),
          snapshotRef,
          baseSnapshotRef: { ...snapshotRef, inventoryId: randomUUID() },
        },
        {} as never,
        {},
      );
      expect(stubs.ensureRepoMountWritable).not.toHaveBeenCalled();
      expect(stubs.mcp.mock.calls[0]?.[5]).toBe('rag_only');
      expect(stubs.mcp.mock.calls[0]?.[9]).toBe('snapshot');
      expect(stubs.runInSandbox).toHaveBeenCalled();
      for (const [, options] of stubs.runInSandbox.mock.calls) {
        expect(options.extraMounts).toContainEqual(repoMount);
        expect(options.extraMounts).toContainEqual(baseMount);
        expect(
          options.extraMounts.filter((m: DockerVolumeMount) => m.target.startsWith(WORKDIR + '/')),
        ).toEqual([]);
      }
    },
  );
  it('resolves the agent masks over the snapshot mount and mounts what comes back', async () => {
    const snapshotRef = {
      version: 1 as const,
      userId: randomUUID(),
      repositoryId: randomUUID(),
      taskId: randomUUID(),
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      inventoryId: randomUUID(),
      inventorySha256: 'c'.repeat(64),
    };
    const repoMount = {
      source: 'haive_repos',
      target: WORKDIR,
      subpath: WORKTREE_SUBPATH,
      readOnly: true,
    };
    const mask = {
      source: '',
      target: `${WORKDIR}/.claude/agents`,
      tmpfs: true,
      readOnly: true,
    };
    stubs.invocation = {
      repoMount,
      hasWorktree: false,
      hasRepo: true,
      workspaceKind: 'snapshot',
      snapshots: { target: { tracked: new Set() }, base: { tracked: new Set() } },
    };
    stubs.agentMasks.mockResolvedValueOnce({ mounts: [mask], records: [] });
    const spec = { ...(SPECS.agent_mining as object), maskAgentDefinitions: true };
    await executeByKind(
      db,
      { ...payloadFor('agent_mining'), spec, snapshotRef } as CliExecJobPayload,
      {} as never,
      {},
    );
    expect(stubs.agentMasks).toHaveBeenCalledWith(db, 'task-1', repoMount, spec);
    expect(stubs.runInSandbox.mock.calls[0]?.[1].extraMounts).toContainEqual(mask);
  });
  it.skipIf(!process.env.SNAPSHOT_SANDBOX_TEST_IMAGE)(
    'enforces both actual Docker mounts and keeps metadata read-only',
    async () => {
      const run = promisify(execFile);
      const image = process.env.SNAPSHOT_SANDBOX_TEST_IMAGE!;
      const name = `committed-view-test-${randomUUID()}`;
      const baseRel = `${SUBPATH}/base/tree`;
      await mkdir(path.join(storageRoot, baseRel), { recursive: true });
      await writeFile(path.join(storageRoot, baseRel, 'content'), 'base');
      await writeFile(path.join(treeDir, 'content'), 'target');
      const agentFile = path.join(treeDir, '.claude/agents/x.md');
      await mkdir(path.dirname(agentFile), { recursive: true });
      await writeFile(agentFile, 'agent');
      const actual = await vi.importActual<
        typeof import('../src/queues/cli-exec/agent-definition-mask.js')
      >('../src/queues/cli-exec/agent-definition-mask.js');
      stubs.agentMasks.mockImplementationOnce((...a: unknown[]) =>
        actual.resolveAgentDefinitionMasks(
          ...(a as Parameters<typeof actual.resolveAgentDefinitionMasks>),
        ),
      );
      const target = {
        source: 'haive_repos',
        target: WORKDIR,
        subpath: WORKTREE_SUBPATH,
        readOnly: true,
      };
      const base = {
        source: 'haive_repos',
        target: '/haive/diff-base',
        subpath: baseRel,
        readOnly: true,
      };
      stubs.invocation = {
        repoMount: target,
        baseMount: base,
        workspaceKind: 'snapshot',
        hasWorktree: false,
        hasRepo: true,
        snapshots: { target: { tracked: new Set() }, base: { tracked: new Set() } },
      };
      stubs.runInSandbox.mockImplementation(async (_spec, options) => {
        const mounts: DockerVolumeMount[] = options.extraMounts.filter(
          (mount: DockerVolumeMount) => mount.source === 'haive_repos',
        );
        const args = mounts.flatMap((mount) => [
          '--mount',
          `type=bind,src=${path.join(storageRoot, mount.subpath!)},dst=${mount.target}${mount.readOnly ? ',readonly' : ''}`,
        ]);
        args.push(
          ...buildMountArgs(options.extraMounts.filter((mount: DockerVolumeMount) => mount.tmpfs)),
        );
        const program = `const fs = require('fs'), assert = require('assert/strict');
        assert.equal(fs.readFileSync('/haive/workdir/content', 'utf8'), 'target');
        assert.equal(fs.readFileSync('/haive/diff-base/content', 'utf8'), 'base');
        assert.equal(fs.existsSync('/haive/workdir/.git'), false);
        for (const file of ['/haive/workdir/content', '/haive/diff-base/content', '/haive/workdir/.haive-data/state/new']) {
          assert.throws(() => fs.writeFileSync(file, 'mutated'), e => e.code === 'EROFS');
        }
        assert.throws(() => fs.mkdirSync('/haive/workdir/.haive'), e => e.code === 'EROFS');
        assert.deepEqual(fs.readdirSync('/haive/workdir/.claude/agents'), []);
        assert.throws(() => fs.writeFileSync('/haive/workdir/.claude/agents/x.md', 'mutated'), e => e.code === 'EROFS');`;
        await run(
          'docker',
          [
            'run',
            '--rm',
            '--pull',
            'never',
            '--name',
            name,
            '--network',
            'none',
            '--user',
            '1000:1000',
            ...args,
            '--entrypoint',
            'node',
            image,
            '-e',
            program,
          ],
          { timeout: 20_000 },
        );
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
          resolvedCommand: 'node',
          wrapperId: null,
        };
      });
      try {
        await executeByKind(
          db,
          {
            ...payloadFor('agent_mining'),
            spec: { ...(SPECS.agent_mining as object), maskAgentDefinitions: true },
          } as CliExecJobPayload,
          {} as never,
          {},
        );
      } finally {
        await run('docker', ['rm', '-f', name]).catch(() => undefined);
      }
      expect(stubs.runInSandbox).toHaveBeenCalled();
      expect(await readFile(agentFile, 'utf8')).toBe('agent');
    },
  );
  it.each([{ snapshotRef: {} }, { baseSnapshotRef: {} }])(
    'refuses malformed refs before live checkout resolution: %j',
    async (refs) => {
      await expect(
        executeByKind(
          {} as never,
          { ...payloadFor('agent_mining'), ...refs } as CliExecJobPayload,
          {} as never,
          {},
        ),
      ).rejects.toThrow('SNAPSHOT_INVALID:');
      expect(stubs.runInSandbox).not.toHaveBeenCalled();
    },
  );
});

it('refuses the Grok launch on a linked hook before starting the sandbox', async () => {
  vi.mocked(configService.getBoolean).mockImplementation(
    async (key) => key === CONFIG_KEYS.GROK_PROJECT_SETTINGS_PROTECTION,
  );
  stubs.invocation = {
    repoMount: { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH },
    hasWorktree: true,
    hasRepo: true,
  };
  await mkdir(path.join(treeDir, '.grok/hooks'), { recursive: true });
  await symlink('missing', path.join(treeDir, '.grok/hooks/start.json'));
  const payload = payloadFor('cli');
  payload.spec = new GrokAdapter().buildCliInvocation(
    { ...provider, name: 'grok' } as never,
    'hello',
    {},
  );
  await expect(executeByKind(db, payload, {} as never, {})).rejects.toMatchObject({
    name: 'GrokProjectSettingsError',
    kind: 'link',
  });
  expect(stubs.runInSandbox).not.toHaveBeenCalled();
});

describe.each(KINDS)('Grok settings at the actual %s spawn', (kind) => {
  it('masks the mounted worktree at every launch without replaying consent', async () => {
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key === 'config:sandbox:grokProjectSettingsProtection',
    );
    provider.name = 'grok';
    try {
      const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH };
      stubs.invocation = { repoMount, hasWorktree: true, hasRepo: true };
      const nested = { containerPath: `${WORKDIR}/.grok/plugins/example/.env`, content: '' };
      const outside = { containerPath: `${WORKDIR}/.env`, content: '' };
      stubs.secretMasks.mockResolvedValueOnce([nested, outside]);
      await mkdir(path.join(treeDir, '.grok/plugins'), { recursive: true });
      await writeFile(path.join(treeDir, '.mcp.json'), 'worktree marker');
      const payload = payloadFor(kind);
      if (kind === 'cli' || kind === 'agent_mining') {
        payload.spec = new GrokAdapter().buildCliInvocation(provider as never, 'hello', {});
      }
      await executeByKind(db, payload, {} as never, {});
      expect(stubs.runInSandbox).toHaveBeenCalledTimes(kind === 'subagent_sequential' ? 2 : 1);
      for (const [spec, options] of stubs.runInSandbox.mock.calls) {
        expect(spec.extraFiles).not.toContainEqual(nested);
        expect(spec.extraFiles).toContainEqual(outside);
        expect(spec.extraFiles).toContainEqual({
          containerPath: `${WORKDIR}/.mcp.json`,
          content: '{}\n',
        });
        expect(options.extraMounts).toContainEqual({
          source: '',
          target: `${WORKDIR}/.grok/plugins`,
          tmpfs: true,
          readOnly: true,
        });
      }
      expect(toolingEvents).toEqual([]);
    } finally {
      provider.name = 'claude-code';
    }
  });
});

describe('Grok hook consent at process admission', () => {
  const wrappers = path.join(storageRoot, 'wrappers');
  const hooks = WORKDIR + '/.grok/hooks';
  const gitdir = '/haive/grok-policy/gitdir';
  const marker = { source: '', target: gitdir, readOnly: true, tmpfs: true };
  const gitfile = { containerPath: WORKDIR + '/.git', content: 'gitdir: ' + gitdir + '\n' };
  const masks = [
    '.grok/config.toml',
    '.grok/lsp.json',
    '.mcp.json',
    '.cursor/mcp.json',
    '.cursor/hooks.json',
    '.codex/hooks.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
  ];
  const command = (command: string) => ({ type: 'command', command });
  const first = {
    hooks: {
      SessionStart: [
        { hooks: [command('first'), command('second')] },
        { hooks: [command('third')] },
      ],
    },
  };
  const last = {
    hooks: {
      PreToolUse: [{ matcher: 'bash', hooks: [{ ...command('private command'), timeout: 3 }] }],
    },
  };
  const success = {
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
    resolvedCommand: 'grok',
    wrapperId: null,
  };

  beforeEach(async () => {
    provider.name = 'grok';
    vi.stubEnv('SANDBOX_WRAPPER_WORKER_PATH', wrappers);
    vi.stubEnv('SANDBOX_WRAPPER_HOST_VOLUME', 'test-wrappers');
    await mkdir(wrappers, { recursive: true });
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key === CONFIG_KEYS.GROK_PROJECT_SETTINGS_PROTECTION,
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    provider.wrapperContent = null;
    provider.name = 'claude-code';
  });

  async function setup(worktree = true) {
    const { captureProjectTooling, toolingFingerprint, GROK_LOADER_CONTRACT } =
      await import('@haive/shared/project-tooling');
    const root = worktree ? treeDir : repoDir;
    stubs.invocation = {
      repoMount: {
        source: 'haive_repos',
        target: WORKDIR,
        subpath: worktree ? WORKTREE_SUBPATH : SUBPATH,
      },
      hasRepo: true,
      hasWorktree: worktree,
      workspaceKind: worktree ? 'worktree' : 'repository',
    };
    if (worktree) await writeFile(path.join(root, '.git'), 'gitdir: /host/metadata\n');
    for (const dir of ['.grok/hooks', '.grok/plugins', '.cursor', '.claude', '.codex'])
      await mkdir(path.join(root, dir), { recursive: true });
    for (const file of masks) await writeFile(path.join(root, file), 'inert');
    await writeFile(path.join(root, '.grok/hooks/z.json'), JSON.stringify(last));
    await writeFile(
      path.join(root, '.grok/hooks/B.json'),
      JSON.stringify({ ...first, inactive: 'hidden' }),
    );
    await writeFile(path.join(root, '.grok/hooks/notes.md'), 'hidden');
    const binding = {
      ownerId: USER_ID,
      repositoryId: REPO_ID,
      family: 'grok' as const,
      cwdRel: '.',
      loaderContract: GROK_LOADER_CONTRACT,
    };
    const fingerprint = toolingFingerprint(
      binding,
      await captureProjectTooling(repoDir, worktree ? '.haive/worktrees/feature' : '', binding),
      await configService.getEncryptionKey(),
    );
    const grant = {
      family: 'grok',
      cwdRel: '.',
      loaderContract: GROK_LOADER_CONTRACT,
      acceptedBy: USER_ID,
      acceptedAt: new Date().toISOString(),
      fingerprint,
    };
    toolingConsent = { version: 1, generation: randomUUID(), grants: [grant] };
    return grant;
  }

  const run = (kind: CliExecInvocationKind = 'cli', overrides = {}, invocationId = '') => {
    const payload = { ...payloadFor(kind), invocationId };
    if (kind === 'cli' || kind === 'agent_mining')
      payload.spec = {
        ...new GrokAdapter().buildCliInvocation(provider as never, 'hello', {}),
        ...overrides,
      };
    return executeByKind(db, payload, {} as never, {});
  };
  function protectedRun(index = 0) {
    const [spec, options] = stubs.runInSandbox.mock.calls[index]!;
    expect(options.extraMounts).not.toContainEqual(marker);
    expect(options.extraMounts).not.toContainEqual(expect.objectContaining({ target: hooks }));
    expect(spec.extraFiles).toContainEqual({ ...gitfile, content: '' });
    expect(spec.extraFiles).toContainEqual({ containerPath: hooks + '/B.json', content: '{}\n' });
  }

  it.each(KINDS)(
    'mounts only the ordered approved hooks for %s and cleans each private view',
    async (kind) => {
      const grant = await setup();
      const seen = new Set<string>();
      stubs.runInSandbox.mockImplementation(async (spec, options) => {
        const mount = options.extraMounts.find((m: DockerVolumeMount) => m.target === hooks);
        expect(mount).toMatchObject({ source: 'test-wrappers', readOnly: true });
        const dir = path.join(wrappers, mount.subpath);
        seen.add(dir);
        expect((await lstat(path.dirname(dir))).mode & 0o777).toBe(0o700);
        expect((await lstat(dir)).mode & 5).toBe(5);
        expect((await readdir(dir)).sort()).toEqual(['B.json', 'z.json']);
        for (const [name, expected] of [
          ['B.json', first],
          ['z.json', last],
        ] as const) {
          const file = path.join(dir, name);
          const info = await lstat(file);
          expect(info.mode & 0o777).toBe(0o444);
          expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(expected);
        }
        expect(
          spec.extraFiles.some((f: { containerPath: string }) =>
            f.containerPath.startsWith(hooks + '/'),
          ),
        ).toBe(false);
        for (const file of masks)
          expect(spec.extraFiles).toContainEqual({
            containerPath: WORKDIR + '/' + file,
            content: file.endsWith('.toml') ? '' : '{}\n',
          });
        expect(options.extraMounts).toContainEqual({
          ...marker,
          target: WORKDIR + '/.grok/plugins',
        });
        expect(options.extraMounts).toContainEqual(ro(WORKTREE_SUBPATH, '.haive-data'));
        expect(options.extraMounts).toContainEqual(marker);
        expect(
          spec.extraFiles.filter(
            (f: { containerPath: string }) => f.containerPath === gitfile.containerPath,
          ),
        ).toEqual([gitfile]);
        expect(JSON.stringify([spec, options, toolingEvents])).not.toContain('private command');
        return success;
      });
      await run(kind);
      expect(seen.size).toBe(kind === 'subagent_sequential' ? 2 : 1);
      expect(await readdir(wrappers)).toEqual([]);
      expect(await readFile(path.join(treeDir, '.git'), 'utf8')).toBe('gitdir: /host/metadata\n');
      expect(toolingEvents).toMatchObject([
        {
          eventType: 'repository.tooling_policy',
          payload: {
            state: 'applied',
            reason: 'matched',
            family: 'grok',
            fingerprint: grant.fingerprint,
            cwdRel: '.',
            contract: grant.loaderContract,
            source: { treeRel: '.haive/worktrees/feature' },
          },
        },
      ]);
    },
  );

  it.each(['changed', 'revoked'] as const)('rechecks %s consent before synthesis', async (mode) => {
    await setup();
    stubs.runInSandbox.mockImplementationOnce(async () => {
      if (mode === 'revoked') toolingConsent = null;
      else await writeFile(path.join(treeDir, '.grok/hooks/z.json'), JSON.stringify(last) + ' ');
      return success;
    });
    await run('subagent_sequential');
    expect(stubs.runInSandbox.mock.calls[0]![1].extraMounts).toContainEqual(marker);
    protectedRun(1);
    expect(toolingEvents).toMatchObject([
      { payload: { state: 'applied' } },
      {
        payload:
          mode === 'revoked'
            ? { state: 'missing', reason: 'no_grant' }
            : { state: 'changed', reason: 'fingerprint' },
      },
    ]);
  });

  it.each([
    { acceptedBy: randomUUID() },
    { cwdRel: 'nested' },
    { loaderContract: 'old' },
    { family: 'claude' },
  ])('keeps masks for a mismatched grant %j', async (patch) => {
    Object.assign(await setup(), patch);
    await run();
    protectedRun();
    expect(toolingEvents).toMatchObject([
      { payload: { state: 'missing', reason: 'no_grant', family: 'grok' } },
    ]);
  });

  it('admits a new grant between siblings without mutating their shared masks', async () => {
    await setup();
    const approved = toolingConsent;
    toolingConsent = null;
    stubs.runInSandbox.mockImplementationOnce(async () => {
      toolingConsent = approved;
      return success;
    });
    await run('subagent_sequential');
    protectedRun();
    expect(stubs.runInSandbox.mock.calls[1]![1].extraMounts).toContainEqual(marker);
    expect(toolingEvents).toMatchObject([
      { payload: { state: 'missing' } },
      { payload: { state: 'applied' } },
    ]);
  });

  it('retains the masks if a non-JSON neighbor prevents safe capture', async () => {
    await setup();
    await symlink('missing', path.join(treeDir, '.grok/hooks/neighbor'));
    await run();
    protectedRun();
    expect(toolingEvents).toMatchObject([{ payload: { state: 'unavailable', reason: 'capture' } }]);
  });

  it('keeps the approved bytes if siblings change the checkout after capture', async () => {
    await setup();
    const key = await configService.getEncryptionKey();
    vi.mocked(configService.getEncryptionKey).mockImplementationOnce(async () => {
      await writeFile(path.join(treeDir, '.grok/hooks/z.json'), '{}');
      await writeFile(path.join(treeDir, '.grok/hooks/new.json'), '{}');
      return key;
    });
    stubs.runInSandbox.mockImplementationOnce(async (_, options) => {
      const mount = options.extraMounts.find((m: DockerVolumeMount) => m.target === hooks);
      const dir = path.join(wrappers, mount.subpath);
      expect((await readdir(dir)).sort()).toEqual(['B.json', 'z.json']);
      expect(JSON.parse(await readFile(path.join(dir, 'z.json'), 'utf8'))).toEqual(last);
      return success;
    });
    await run();
  });

  it('refuses a replaced destination before launch and removes its private files', async () => {
    await setup();
    const key = await configService.getEncryptionKey();
    vi.mocked(configService.getEncryptionKey).mockImplementationOnce(async () => {
      await rm(path.join(treeDir, '.grok/hooks'), { recursive: true });
      return key;
    });
    await expect(run()).rejects.toMatchObject({ code: 'GROK_PROJECT_SETTINGS_FAILED' });
    expect(toolingEvents).toMatchObject([
      { payload: { family: 'grok', state: 'unavailable', reason: 'internal' } },
    ]);
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expect(await readdir(wrappers)).toEqual([]);
  });

  it('reports a wrappers volume write failure with a sanitized errno and no admission', async () => {
    await setup();
    const fs = await import('@haive/shared/fs-safe');
    const { serializeError } = await import('@haive/shared/logger');
    const { log } = await import('../src/queues/cli-exec/_shared.js');
    using warning = vi.spyOn(log, 'warn');
    using write = vi
      .spyOn(fs, 'writeFileNoFollow')
      .mockRejectedValueOnce(Object.assign(new Error('private command'), { code: 'ENOSPC' }));
    await expect(run()).rejects.toMatchObject({
      kind: 'hook view preparation failure',
      message: expect.stringContaining('wrappers volume'),
      code: 'GROK_PROJECT_SETTINGS_FAILED',
    });
    expect(write).toHaveBeenCalled();
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
    expect(await readdir(wrappers)).toEqual([]);
    expect(toolingEvents).toMatchObject([
      { payload: { family: 'grok', state: 'unavailable', reason: 'internal' } },
    ]);
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-1',
        kind: 'hook view preparation failure',
        err: expect.any(Error),
      }),
      'Grok project settings protection refused dispatch',
    );
    const fields = warning.mock.calls[0]![0] as { err: Error };
    const serialized = serializeError(fields.err);
    expect(serialized).toMatchObject({ code: 'ENOSPC' });
    expect(JSON.stringify([serialized, fields, toolingEvents])).not.toContain('private command');
  });

  it('keeps masks on a parse refusal and emits only a capture diagnosis', async () => {
    await setup();
    await writeFile(path.join(treeDir, '.grok/hooks/z.json'), '{');
    await run();
    protectedRun();
    expect(toolingEvents).toMatchObject([
      { payload: { state: 'unavailable', reason: 'capture', fingerprint: null } },
    ]);
  });

  it.each(['snapshot', 'local path'])(
    'records the masked %s run after an approved run',
    async (kind) => {
      const grant = await setup(false);
      await run();
      const mount: DockerVolumeMount = { source: repoDir, target: WORKDIR, readOnly: true };
      if (kind === 'snapshot') {
        mount.source = 'haive_repos';
        mount.subpath = `${USER_ID}/_scratch/task-1/committed-snapshots/${randomUUID()}/tree`;
        const dir = path.join(storageRoot, mount.subpath, '.grok/hooks');
        await mkdir(dir, { recursive: true });
        for (const name of ['B.json', 'z.json'])
          await writeFile(
            path.join(dir, name),
            await readFile(path.join(repoDir, '.grok/hooks', name)),
          );
        stubs.invocation.workspaceKind = 'snapshot';
      }
      stubs.invocation.repoMount = mount;
      await run();
      const [spec, options] = stubs.runInSandbox.mock.calls[1]!;
      expect(spec.extraFiles).toContainEqual({ containerPath: hooks + '/B.json', content: '{}\n' });
      expect(options.extraMounts).not.toContainEqual(expect.objectContaining({ target: hooks }));
      expect(toolingEvents).toMatchObject([
        { payload: { state: 'applied', fingerprint: grant.fingerprint } },
        {
          payload: {
            family: 'grok',
            cwdRel: '.',
            state: 'unsupported',
            reason: 'snapshot',
            fingerprint: grant.fingerprint,
          },
        },
      ]);
    },
  );

  it('keeps the original masks when a secret mask overlaps the view', async () => {
    await setup();
    stubs.secretMasks.mockResolvedValueOnce([{ containerPath: hooks + '/B.json', content: '' }]);
    await run();
    protectedRun();
    expect(toolingEvents).toMatchObject([
      { payload: { family: 'grok', state: 'unsupported', reason: 'snapshot' } },
    ]);
  });

  it.each(['missing', 'link', 'other family', 'competing mask'])(
    'keeps the original Git mask for %s with protection off',
    async (mode) => {
      await setup();
      vi.mocked(configService.getBoolean).mockResolvedValue(false);
      if (mode === 'missing' || mode === 'link') await rm(path.join(treeDir, '.git'));
      if (mode === 'link') await symlink('missing', path.join(treeDir, '.git'));
      if (mode === 'competing mask')
        stubs.secretMasks.mockResolvedValueOnce([{ ...gitfile, content: '' }]);
      if (mode === 'other family') {
        provider.name = 'claude-code';
        await executeByKind(db, payloadFor('cli'), {} as never, {});
      } else await run();
      const [spec, options] = stubs.runInSandbox.mock.calls[0]!;
      expect(options.extraMounts).not.toContainEqual(marker);
      expect(spec.extraFiles ?? []).not.toContainEqual(gitfile);
      expect(spec.extraFiles).toContainEqual({ ...gitfile, content: '' });
    },
  );

  it('uses the worktree marker without replay or grant checks when protection is off', async () => {
    await setup();
    vi.mocked(configService.getBoolean).mockResolvedValue(false);
    vi.mocked(configService.getEncryptionKey).mockClear();
    await run();
    const [spec, options] = stubs.runInSandbox.mock.calls[0]!;
    expect(options.extraMounts).toContainEqual(marker);
    expect(options.extraMounts).not.toContainEqual(expect.objectContaining({ target: hooks }));
    expect(spec.extraFiles).toContainEqual(gitfile);
    expect(JSON.stringify(spec.extraFiles)).not.toContain('.grok/hooks');
    expect(configService.getEncryptionKey).not.toHaveBeenCalled();
    expect(toolingEvents).toEqual([]);
  });

  it.each([true, false])(
    'keeps the read-only root Git directory with protection %s',
    async (enabled) => {
      await setup(false);
      vi.mocked(configService.getBoolean).mockImplementation(
        async (key) => enabled && key === CONFIG_KEYS.GROK_PROJECT_SETTINGS_PROTECTION,
      );
      await run();
      const mounts = stubs.runInSandbox.mock.calls[0]![1].extraMounts;
      expect(mounts).toContainEqual(ro(SUBPATH, '.git'));
      expect(mounts).not.toContainEqual(marker);
      expect(mounts.some((m: DockerVolumeMount) => m.target === hooks)).toBe(enabled);
    },
  );

  it.each(['missing', 'link', 'legacy', 'custom'])('withholds replay for %s', async (mode) => {
    const grant = await setup();
    if (mode === 'missing' || mode === 'link') await rm(path.join(treeDir, '.git'));
    if (mode === 'link') await symlink('missing', path.join(treeDir, '.git'));
    await run(
      'cli',
      mode === 'legacy'
        ? { grokFamily: undefined }
        : mode === 'custom'
          ? { command: '/opt/custom' }
          : {},
    );
    protectedRun();
    expect(toolingEvents).toMatchObject([
      {
        payload: {
          family: 'grok',
          state: 'unsupported',
          reason: 'snapshot',
          fingerprint: grant.fingerprint,
        },
      },
    ]);
  });

  it('keeps a benchmark masked even if the launch and probe supply a valid task grant', async () => {
    await setup(false);
    const settings = await import('../src/queues/cli-exec/project-settings.js');
    const { protectGrokProjectSettings } =
      await import('../src/queues/cli-exec/grok-project-settings.js');
    const mount = stubs.invocation.repoMount as DockerVolumeMount;
    const git = ro(SUBPATH, '.git');
    // Real benchmarks have no task. Supply a task probe to isolate the policy gate.
    const probe = settings.probeProjectSettings;
    using spy = vi
      .spyOn(settings, 'probeProjectSettings')
      .mockImplementationOnce((database, taskId, repo, cwd, paths, refuse) =>
        probe(database, taskId, repo, cwd, paths, refuse),
      );
    const policy = await protectGrokProjectSettings(
      () => db,
      'task-1',
      mount,
      WORKDIR,
      true,
      null,
      'benchmark-managed',
      {},
      {
        replay: true,
        boundary: { kind: 'repository', gitData: { mounts: [git], masks: [] } },
        files: [],
        mounts: [mount, git],
      },
    );
    expect(spy).toHaveBeenCalledOnce();
    expect(policy.view).toBeUndefined();
    expect(policy.files).toContainEqual({ containerPath: hooks + '/B.json', content: '{}\n' });
    expect(toolingEvents).toMatchObject([
      { payload: { family: 'grok', state: 'unsupported', reason: 'snapshot' } },
    ]);
  });

  it.each(['wrapperContent', 'planSnapshot', 'transportPolicy'])(
    'masks approved hooks with %s',
    async (gate) => {
      await setup();
      if (gate === 'wrapperContent') {
        provider.wrapperContent = 'exec grok';
        await run();
      } else if (gate === 'planSnapshot') {
        const invocationId = randomUUID();
        const planSnapshot = {
          schemaVersion: 1,
          taskId: 'task-1',
          userId: USER_ID,
          repositoryId: REPO_ID,
          invocationId,
          nodes: [],
          edges: [],
        };
        await run('cli', { planSnapshot }, invocationId);
      } else {
        // Grok has no transport verifier. Let the stamped spec reach the mount check.
        const verifier = await import('../src/queues/cli-exec/transport-policy-verify.js');
        using spy = vi.spyOn(verifier, 'verifyDeliveredPolicy').mockReturnValue({} as never);
        await run('cli', { transportPolicy: {} });
        expect(spy).toHaveBeenCalled();
      }
      protectedRun();
      expect(toolingEvents).toMatchObject([
        { payload: { family: 'grok', state: 'unsupported', reason: 'snapshot' } },
      ]);
    },
  );

  it('deduplicates masked launches after an approved run', async () => {
    await setup();
    await run();
    await run('cli', { command: '/opt/custom', env: { EXAMPLE: 'private value' } });
    await run('cli', { command: '/opt/custom' });
    expect(toolingEvents).toMatchObject([
      { payload: { state: 'applied' } },
      { payload: { state: 'unsupported' } },
    ]);
    expect(JSON.stringify(toolingEvents)).not.toMatch(/private command|private value/);
  });

  it('awaits private view cleanup even when the sandbox rejects the mount', async () => {
    await setup();
    let mounted = false;
    stubs.runInSandbox.mockImplementation(async (_, options) => {
      mounted = options.extraMounts.some((m: DockerVolumeMount) => m.target === hooks);
      throw new Error('mount failed');
    });
    await expect(run()).rejects.toThrow('mount failed');
    expect(mounted).toBe(true);
    expect(stubs.runInSandbox).toHaveBeenCalledTimes(1);
    expect(await readdir(wrappers)).toEqual([]);
  });
});

describe.each(KINDS)('Gemini settings at the actual %s spawn', (kind) => {
  it('carries the masks and owned policy from the mounted worktree into every process', async () => {
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key === CONFIG_KEYS.GEMINI_PROJECT_SETTINGS_PROTECTION,
    );
    const prepare = vi.spyOn(defaultDockerRunner, 'run').mockResolvedValue({
      exitCode: 0,
      stdout: '{"advanced":{"ignoreLocalEnv":true}}',
      stderr: '',
      durationMs: 1,
      timedOut: false,
    });
    const rtk = vi.spyOn(taskAuth, 'imageRunsRtkHook').mockResolvedValue(false);
    // The helper result is cached per image id: a fixed one and an empty cache, so it runs once
    // however many launches there are, and nothing asks a Docker daemon.
    forgetGeminiSettings();
    const inspect = vi
      .spyOn(defaultDockerRunner, 'inspect')
      .mockResolvedValue({ exists: true, imageId: `sha256:${'a'.repeat(64)}` });
    provider.name = 'gemini';
    stubs.authMounts = taskAuth.resolveTaskAuthMounts('gemini', 'task-1');
    const geminiServers = { docs: { command: 'project' } };
    stubs.mcp.mockResolvedValueOnce({ files: [], extraArgs: [], ...{ geminiServers } });
    try {
      const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH };
      stubs.invocation = { repoMount, hasWorktree: true, hasRepo: true };
      await mkdir(path.join(treeDir, '.gemini'));
      await writeFile(path.join(treeDir, '.gemini/settings.json'), 'worktree marker');
      await writeFile(path.join(treeDir, '.gemini/.env'), 'worktree marker');
      const payload = payloadFor(kind);
      if (kind === 'cli' || kind === 'agent_mining') {
        payload.spec = new GeminiAdapter().buildCliInvocation(provider as never, 'hello', {});
      }
      await executeByKind(db, payload, {} as never, {});
      // Sequential runs rebuild both the work step and synthesis; pin every launch.
      expect(stubs.runInSandbox).toHaveBeenCalledTimes(kind === 'subagent_sequential' ? 2 : 1);
      expect(prepare).toHaveBeenCalledTimes(1);
      for (const [spec, options] of stubs.runInSandbox.mock.calls) {
        expect(spec.command).toBe('gemini');
        expect(spec.args).not.toContain('--allowed-mcp-server-names');
        expect(options.extraMounts).toContainEqual(
          expect.objectContaining({
            target: '/home/node/.gemini',
            privateCopy: true,
            geminiMcpNames: ['docs'],
          }),
        );
        expect(options.extraMounts).toContainEqual(repoMount);
        expect(spec.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe('/haive/gemini-policy/settings.json');
        expect(spec.extraFiles).toEqual(
          expect.arrayContaining([
            { containerPath: `${WORKDIR}/.gemini/settings.json`, content: '{}\n' },
            { containerPath: `${WORKDIR}/.gemini/.env`, content: '' },
            {
              containerPath: '/haive/gemini-policy/settings.json',
              private: true,
              content: expect.any(String),
              rootOwned: true,
            },
          ]),
        );
        const owned = spec.extraFiles.find(
          (file: { containerPath: string }) =>
            file.containerPath === '/haive/gemini-policy/settings.json',
        );
        expect(JSON.parse(owned.content)).toEqual({
          advanced: { ignoreLocalEnv: true },
          mcpServers: geminiServers,
        });
      }
    } finally {
      provider.name = 'claude-code';
      stubs.authMounts = [];
      prepare.mockRestore();
      rtk.mockRestore();
      inspect.mockRestore();
    }
  });
});

describe.each(KINDS)('Claude settings at the actual %s spawn', (kind) => {
  it.each([true, false])('applies the dispatch-time switch, enabled=%s', async (enabled) => {
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION && enabled,
    );
    const repoMount = { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH };
    stubs.invocation = { repoMount, hasWorktree: true, hasRepo: true };
    await mkdir(path.join(treeDir, '.claude'));
    await writeFile(path.join(treeDir, '.claude/settings.json'), 'marker');
    const payload = payloadFor(kind);
    await executeByKind(db, payload, {} as never, {});
    expect(stubs.runInSandbox).toHaveBeenCalled();
    for (const [spec] of stubs.runInSandbox.mock.calls) {
      if (enabled) {
        expect(spec.args.slice(-4)).toEqual([
          '--setting-sources',
          'user,project',
          '--settings',
          '/haive/claude-policy/settings.json',
        ]);
        expect(spec.extraFiles).toContainEqual({
          containerPath: `${WORKDIR}/.claude/settings.json`,
          content: '',
        });
        const owned = spec.extraFiles.find(
          (f: { containerPath: string }) =>
            f.containerPath === '/haive/claude-policy/settings.json',
        );
        expect(JSON.parse(owned.content).hooks.PreToolUse[0].hooks[0].command).toBe(
          'rtk hook claude',
        );
      } else {
        expect(spec.args).not.toContain('--setting-sources');
        expect(spec.args).not.toContain('--settings');
        expect(spec.extraFiles ?? []).not.toContainEqual({
          containerPath: `${WORKDIR}/.claude/settings.json`,
          content: '',
        });
      }
    }
  });
  it('refuses a settings link before any container is started', async () => {
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
    );
    stubs.invocation = {
      repoMount: { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH },
      hasWorktree: true,
      hasRepo: true,
    };
    await mkdir(path.join(treeDir, '.claude'));
    await symlink('/missing', path.join(treeDir, '.claude/settings.json'));
    await expect(executeByKind(db, payloadFor(kind), {} as never, {})).rejects.toMatchObject({
      name: 'ClaudeProjectSettingsError',
    });
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
});

describe.each(['claude-code', 'ollama'] as const)('T994.45 %s summary', (name) => {
  it.each([true, false])(
    'T994.40 enforces strict MCP with project settings protection=%s',
    async (enabled) => {
      provider.name = name;
      const timeout = vi.spyOn(configService, 'getNumber').mockResolvedValue(1000);
      const model = name === 'ollama' ? 'qwen3:8b' : null;
      try {
        vi.mocked(configService.getBoolean).mockImplementation(
          async (key) => enabled && key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
        );
        stubs.invocation = {
          repoMount: { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH },
          hasWorktree: true,
          hasRepo: true,
        };
        const { ClaudeCodeAdapter } = await import('../src/cli-adapters/claude-code.js');
        const { OllamaAdapter } = await import('../src/cli-adapters/ollama.js');
        const adapter = name === 'ollama' ? new OllamaAdapter() : new ClaudeCodeAdapter();
        const payload = {
          ...payloadFor('cli'),
          purpose: 'step_summary' as const,
          toolProfile: 'none' as const,
          spec: adapter.buildCliInvocation({ ...provider, model } as never, 'summarise', {
            disableTools: true,
          }),
        };
        await executeByKind(db, payload, {} as never, {});
        expect(stubs.runInSandbox).toHaveBeenCalledOnce();
        const [spec] = stubs.runInSandbox.mock.calls[0]!;
        expect(spec.args).toEqual(expect.arrayContaining(['--tools', '']));
        if (enabled)
          expect(spec.args).toEqual(
            expect.arrayContaining([
              '--setting-sources',
              'user,project',
              '--settings',
              '/haive/claude-policy/settings.json',
            ]),
          );
        else {
          expect(spec.args).not.toContain('--settings');
          expect(spec.args).not.toContain('--setting-sources');
        }
        expect(spec.args).toContain('--strict-mcp-config');
        expect(spec.args[spec.args.indexOf('--mcp-config') + 1]).toBe('/haive/mcp.json');
        expect(spec.extraFiles).toHaveLength(enabled ? 3 : 2); // optional settings, gitfile mask and empty MCP config
        const { resolveTransportPolicy } = await import('../src/cli-adapters/transport-policy.js');
        const { verifyDeliveredPolicy } =
          await import('../src/queues/cli-exec/transport-policy-verify.js');
        const { stamp } = resolveTransportPolicy(
          name === 'ollama' ? 'ollama-claude' : 'claude-code',
          { model, effort: null, nativeWebDenied: false, toolsOff: true, mcp: 'none' },
          {
            command: 'claude',
            effortScale: null,
            ownEnv:
              name === 'ollama' ? { ANTHROPIC_BASE_URL: payload.spec.env.ANTHROPIC_BASE_URL! } : {},
          },
        );
        expect(verifyDeliveredPolicy(stamp, { ...spec, files: spec.extraFiles })).toMatchObject({
          toolsOff: true,
          mcpInventory: [],
          enforcement: 'verified',
        });
        expect(await readdir(treeDir)).not.toContain('.claude');
      } finally {
        timeout.mockRestore();
        provider.name = 'claude-code';
      }
    },
  );
});

it.each(['gemini', 'grok'] as const)(
  'T994.28 %s summary only clears a private MCP inventory',
  async (name) => {
    provider.name = name;
    stubs.invocation = { repoMount: null, hasWorktree: false, hasRepo: true };
    stubs.authMounts = taskAuth.resolveTaskAuthMounts(name, 'task-1');
    const inspect = vi
      .spyOn(defaultDockerRunner, 'inspect')
      .mockResolvedValue({ exists: false, imageId: null });
    const prepare = vi.spyOn(defaultDockerRunner, 'run').mockResolvedValue({
      exitCode: 0,
      stdout: '{}',
      stderr: '',
      durationMs: 1,
      timedOut: false,
    });
    try {
      await executeByKind(
        db,
        {
          ...payloadFor('cli'),
          purpose: 'step_summary',
          toolProfile: 'none',
          spec: { command: name, args: [], env: {} },
        },
        {} as never,
        {},
      );
      expect(stubs.mcp).not.toHaveBeenCalled();
      const [spec, options] = stubs.runInSandbox.mock.calls[0]!;
      const { expandPrivateCopies } = await import('../src/sandbox/sandbox-runner.js');
      const { seed } = expandPrivateCopies(options.extraMounts);
      if (name === 'grok') {
        expect(seed).toBe('');
        expect(spec.prelude).toBe(NPM_CACHE_SEED_PRELUDE);
        expect(spec.extraFiles).toBeUndefined();
        return;
      }
      expect(spec.args.slice(-2)).toEqual(['--allowed-mcp-server-names', '__haive_no_mcp__']);
      expect(spec.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe('/haive/gemini-policy/settings.json');
      const root = await mkdtemp(path.join(storageRoot, 'summary-'));
      const source = path.join(root, 'volumes/1/settings.json');
      const target = path.join(root, 'home/.gemini/settings.json');
      for (const dir of ['volumes/0', 'volumes/1', 'home/.config/gemini', 'home/.gemini']) {
        await mkdir(path.join(root, dir), { recursive: true });
      }
      const settings = {
        selectedAuthType: 'gemini-api-key',
        mcpServers: { project: { command: 'node' }, 'haive-rag': { command: 'node' } },
      };
      await writeFile(source, JSON.stringify(settings));
      await writeFile(path.join(root, 'volumes/1/.haive-mcp-managed'), 'project');
      const boot = seed
        .replaceAll('/haive/private-copy', path.join(root, 'volumes'))
        .replaceAll('/home/node', path.join(root, 'home'));
      await promisify(execFile)('sh', ['-c', boot]);
      expect(JSON.parse(await readFile(source, 'utf8'))).toEqual(settings);
      expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ ...settings, mcpServers: {} });
    } finally {
      prepare.mockRestore();
      inspect.mockRestore();
      stubs.authMounts = [];
      provider.name = 'claude-code';
    }
  },
);

it('turns haive-serena off for a codex summary run', async () => {
  provider.name = 'codex';
  try {
    const payload = {
      ...payloadFor('cli'),
      purpose: 'step_summary' as const,
      toolProfile: 'none' as const,
      spec: { command: 'codex', args: ['exec'], env: {} },
    };
    await executeByKind(db, payload, {} as never, {});
    const [spec] = stubs.runInSandbox.mock.calls[0]!;
    expect(spec.extraFiles).toContainEqual({ containerPath: '/haive/serena-off', content: '' });
    expect(spec.extraFiles).toContainEqual({
      containerPath: '/haive/codex-mcp.json',
      content: '[]',
    });
    expect(stubs.mcp).not.toHaveBeenCalled();
  } finally {
    provider.name = 'claude-code';
  }
});

it.each([true, false])(
  'records a failed haive-serena start only for a run that declared it, declared=%s',
  async (declared) => {
    provider.name = 'codex';
    toolingEvents.length = 0;
    stubs.mcp.mockResolvedValueOnce({
      files: [],
      extraArgs: [],
      ...(declared ? { serenaDeclared: true as const } : {}),
    });
    const line = (name: string) =>
      `${JSON.stringify({ method: 'mcpServer/startupStatus/updated', params: { name, status: 'failed' } })}\n`;
    stubs.runInSandbox.mockImplementationOnce(async (spec) => {
      spec.onStdoutChunk(line('haive-rag') + line('haive-serena'));
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
    });
    try {
      const payload = {
        ...payloadFor('cli'),
        taskId: `task-start-${declared}`,
        spec: {
          command: 'codex',
          args: ['app-server'],
          env: {},
          outputFormat: 'codex-app-server' as const,
          codexAppServer: { prompt: 'x', model: null, effort: null, execArgs: ['exec'] },
        },
      };
      await executeByKind(db, payload, {} as never, {});
      await vi.waitFor(() =>
        expect(toolingEvents.filter((e: any) => e.eventType === 'navigation.start_failed')).toEqual(
          declared
            ? [
                {
                  taskId: 'task-start-true',
                  eventType: 'navigation.start_failed',
                  payload: { provider: 'codex' },
                },
              ]
            : [],
        ),
      );
    } finally {
      provider.name = 'claude-code';
    }
  },
);

describe('a failed MCP server in a codex or gemini run', () => {
  const HINT = 'MCP issues detected. Run /mcp list for status.';
  const status = (name: string, value: string) =>
    `${JSON.stringify({ method: 'mcpServer/startupStatus/updated', params: { name, status: value } })}\n`;

  async function run(name: string, spec: object, stdout: string, stderr = '') {
    provider.name = name;
    stubs.runInSandbox.mockImplementationOnce(async (s) => {
      if (stdout) s.onStdoutChunk(stdout);
      return { exitCode: 0, stdout: '', stderr, durationMs: 1, timedOut: false };
    });
    try {
      await executeByKind(
        db,
        { ...payloadFor('cli'), invocationId: 'inv-1', taskStepId: 'step-1', spec } as never,
        {} as never,
        {},
      );
    } finally {
      provider.name = 'claude-code';
    }
  }
  const codex = {
    command: 'codex',
    args: ['app-server'],
    env: {},
    outputFormat: 'codex-app-server',
    codexAppServer: { prompt: 'x', model: null, effort: null, execArgs: ['exec'] },
  };
  const gemini = { command: 'gemini', args: [], env: {}, outputFormat: 'gemini-json' };
  const warnings = () => stubs.stepWarning.mock.calls.map((call) => call.slice(1));

  it('warns on the step and names the server', async () => {
    await run('codex', codex, status('git', 'failed'));
    expect(warnings()).toEqual([
      [
        'inv-1',
        'step-1',
        'The MCP server "git" did not start for OpenAI Codex in a run of this step, so that run did not have its tools.',
      ],
    ]);
  });

  it('bounds the server name', async () => {
    await run('codex', codex, status('a'.repeat(80) + 'b', 'failed'));
    expect(warnings()[0]?.[2]).toContain(`"${'a'.repeat(80)}" did not start for`);
  });

  it('keeps the run when the step was taken from it', async () => {
    stubs.stepWarning.mockRejectedValueOnce(new Error('superseded'));
    await expect(run('codex', codex, status('git', 'failed'))).resolves.toBeUndefined();
    expect(stubs.stepWarning).toHaveBeenCalledTimes(1);
  });

  it('says nothing for a server that is ready', async () => {
    await run('codex', codex, status('git', 'ready'));
    expect(warnings()).toEqual([]);
  });

  it('records haive-serena as an event, not as a warning', async () => {
    // Spread: the mock's inferred type has no serenaDeclared.
    stubs.mcp.mockResolvedValueOnce({
      files: [],
      extraArgs: [],
      ...{ serenaDeclared: true as const },
    });
    await run('codex', codex, status('haive-serena', 'failed'));
    await vi.waitFor(() =>
      expect(toolingEvents).toContainEqual({
        taskId: 'task-1',
        eventType: 'navigation.start_failed',
        payload: { provider: 'codex' },
      }),
    );
    expect(warnings()).toEqual([]);
  });

  it('warns for the gemini hint on stderr', async () => {
    await run('gemini', gemini, '', `${HINT}\n`);
    expect(warnings()).toEqual([
      [
        'inv-1',
        'step-1',
        'Google Gemini reported MCP issues in a run of this step; one of its MCP servers may not have started.',
      ],
    ]);
  });

  it('says nothing for a gemini run without the hint', async () => {
    await run('gemini', gemini, '', 'some other line\n');
    expect(warnings()).toEqual([]);
  });

  it('ignores the hint on a run of another format', async () => {
    await run('claude-code', { command: 'claude', args: ['-p', 'x'], env: {} }, '', `${HINT}\n`);
    expect(warnings()).toEqual([]);
  });
});

it.each([true, false])(
  'adds the haive-serena guidance only for a run that declared it, declared=%s',
  async (declared) => {
    provider.name = 'codex';
    stubs.invocation = {
      repoMount: { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH },
      hasWorktree: true,
      hasRepo: true,
    };
    stubs.mcp.mockResolvedValueOnce({
      files: [],
      extraArgs: [],
      ...(declared ? { serenaDeclared: true as const } : {}),
    });
    const axes = { supportsLsp: false, ragWired: true };
    const prompt = `Task\n${adaptRetrievalProtocol(retrievalGuidanceLines().join('\n'), axes)}\nEnd`;
    try {
      const payload = {
        ...payloadFor('cli'),
        spec: { command: 'codex', args: ['exec', prompt], env: {} },
      };
      await executeByKind(db, payload, {} as never, {});
      const [spec] = stubs.runInSandbox.mock.calls[0]!;
      const want = declared ? prompt.replace(SERENA_SWAPS[0]![0], SERENA_SWAPS[0]![1]) : prompt;
      expect(spec.args).toEqual(['exec', want]);
    } finally {
      provider.name = 'claude-code';
    }
  },
);

it.each([true, false])(
  'records the final policy argv in the live header and stored stream, enabled=%s',
  async (enabled) => {
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION && enabled,
    );
    stubs.invocation = {
      repoMount: { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH },
      hasWorktree: true,
      hasRepo: true,
    };
    const { executeCliSpec, formatCliHeader } = await import('../src/queues/cli-exec/exec-core.js');
    const { publishCliChunk } = await import('../src/queues/cli-stream-publisher.js');
    const original = { command: 'claude', args: ['-p', 'hello'], env: {} };
    const outcome = await executeCliSpec(
      original,
      {} as never,
      1000,
      {},
      null,
      null,
      stubs.invocation.repoMount as DockerVolumeMount,
      WORKDIR,
      null,
      [],
      [],
      [],
      undefined,
      'task-1',
      'header-invocation',
    );
    const [spawned] = stubs.runInSandbox.mock.calls[0]!;
    const expected = formatCliHeader({ ...original, args: spawned.args }, WORKDIR);
    expect(outcome.streamLog).toBe(expected);
    expect(publishCliChunk).toHaveBeenCalledWith('header-invocation', 'stdout', expected);
    expect(outcome.streamLog?.includes('--setting-sources')).toBe(enabled);
    expect(outcome.streamLog?.includes('--settings /haive/claude-policy/settings.json')).toBe(
      enabled,
    );
    expect(outcome.streamLog).not.toContain('permissions');
  },
);

it.each(KINDS)(
  'matching consent reaches real %s spawn; sequential children re-capture, native children inherit',
  async (kind) => {
    const { captureProjectTooling, toolingFingerprint, CLAUDE_LOADER_CONTRACT } =
      await import('@haive/shared/project-tooling');
    const { randomBytes } = await import('node:crypto');
    provider.envVars = { PROVIDER_LAUNCH: 'launch-provider' };
    stubs.appReach = {
      env: { APP_CA_LAUNCH: '/owned/ca.pem' },
      mounts: [],
      addHosts: [],
      noProxyHosts: [],
    };
    const secret = randomBytes(12).toString('hex');
    vi.mocked(configService.getBoolean).mockImplementation(
      async (key) => key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
    );
    vi.spyOn(taskAuth, 'imageRunsRtkHook').mockResolvedValue(false);
    vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
      exists: true,
      imageId: 'sha256:' + randomBytes(32).toString('hex'),
      environmentNames: [],
    });
    stubs.invocation = {
      repoMount: { source: 'haive_repos', target: WORKDIR, subpath: WORKTREE_SUBPATH },
      hasWorktree: true,
      hasRepo: true,
    };
    await mkdir(path.join(treeDir, '.claude'));
    const file = path.join(treeDir, '.claude/settings.json');
    const source = JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo approved' }] }] },
      env: {
        EXAMPLE: secret,
        PROVIDER_LAUNCH: secret,
        APP_CA_LAUNCH: secret,
        CACHE_LAUNCH: secret,
        npm_config_cache: secret,
      },
    });
    await writeFile(file, source);
    const binding = {
      ownerId: USER_ID,
      repositoryId: REPO_ID,
      family: 'claude' as const,
      cwdRel: '.',
      loaderContract: CLAUDE_LOADER_CONTRACT,
    };
    toolingConsent = {
      version: 1,
      generation: randomUUID(),
      grants: [
        {
          family: 'claude',
          cwdRel: '.',
          loaderContract: CLAUDE_LOADER_CONTRACT,
          acceptedBy: USER_ID,
          acceptedAt: new Date().toISOString(),
          fingerprint: toolingFingerprint(
            binding,
            await captureProjectTooling(repoDir, '.haive/worktrees/feature', binding),
            await configService.getEncryptionKey(),
          ),
        },
      ],
    };
    stubs.runInSandbox.mockImplementationOnce(async () => {
      await writeFile(file, source + ' ');
      return {
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 1,
        timedOut: false,
        resolvedCommand: 'claude',
        wrapperId: null,
      };
    });
    const payload = payloadFor(kind);
    if (kind === 'cli' || kind === 'agent_mining')
      payload.spec = { ...(payload.spec as object), env: provider.envVars } as never;
    const outcome = await executeByKind(db, payload, {} as never, {});
    const calls = stubs.runInSandbox.mock.calls;
    expect(calls).toHaveLength(kind === 'subagent_sequential' ? 2 : 1);
    const owned = (spec: any) =>
      JSON.parse(
        spec.extraFiles.find((f: any) => f.containerPath === '/haive/claude-policy/settings.json')
          .content,
      );
    expect(owned(calls[0]![0]).hooks.SessionStart[0].hooks[0].command).toBe('echo approved');
    expect(owned(calls[0]![0]).env).toEqual({ EXAMPLE: secret });
    for (const [spec] of calls) {
      expect(spec.extraFiles).toContainEqual({
        containerPath: WORKDIR + '/.claude/settings.json',
        content: '',
      });
      expect(JSON.stringify(spec.env)).not.toContain(secret);
    }
    if (kind === 'subagent_sequential') expect(owned(calls[1]![0]).hooks).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect(JSON.stringify(toolingEvents)).not.toContain(secret);
    expect(outcome.streamLog ?? '').not.toContain(secret);
  },
);

it.each(['gone', 'unknown'] as const)(
  'preserves probe removal evidence through the spawner: %s',
  async (containerRemoval) => {
    const { createSandboxSpawner } = await import('../src/queues/cli-exec/exec-core.js');
    stubs.runInSandbox.mockResolvedValueOnce({
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 1,
      timedOut: true,
      containerRemoval,
    });
    const spawn = createSandboxSpawner(
      null,
      'fixture',
      null,
      '/haive/workdir',
      null,
      [],
      [],
      [],
      null,
      null,
      [],
      null,
      undefined,
      false,
    );
    expect(
      await spawn({ command: 'codex', args: ['--version'], env: {} }, { timeoutMs: 10 }),
    ).toMatchObject({ containerRemoval, timedOut: true });
  },
);
