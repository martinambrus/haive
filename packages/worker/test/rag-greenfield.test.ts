import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema } from '@haive/database';
import { IN_STACK_OLLAMA_URL } from '@haive/shared';
import {
  repoRagIdentityFromMirror,
  resolveTaskStackContext,
  stackProjectName,
} from '@haive/shared/global-kb';
import { RagSyncLockLostError } from '@haive/shared/rag';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskCancelledError, type StepContext } from '../src/step-engine/step-definition.js';
import type { createFakeRagLock } from './rag-lock-fake.js';

const lockFake = vi.hoisted(() => ({ value: undefined as unknown }));
const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  ensure: vi.fn(async () => ({ usedPgvector: false, tableName: 'ai_rag_embeddings' })),
  probe: vi.fn(async () => true),
  embed:
    vi.fn<
      (
        opts: import('../src/step-engine/steps/_rag-embed-health.js').EmbedBatchOpts,
      ) => Promise<import('../src/step-engine/steps/_rag-embed-health.js').EmbedBatchOutcome>
    >(),
  close: vi.fn(async () => {}),
}));
vi.mock('@haive/shared/rag', async (original) => {
  const actual = await original<typeof import('@haive/shared/rag')>();
  const { createFakeRagLock: create } = await import('./rag-lock-fake.js');
  const fake = create(actual);
  lockFake.value = fake;
  return {
    ...actual,
    acquireRagSyncLock: fake.acquireRagSyncLock,
    tryAcquireRagSyncLock: fake.tryAcquireRagSyncLock,
  };
});
vi.mock('../src/redis.js', async (original) => ({
  ...(await original<object>()),
  getRedis: () => ({}),
}));
vi.mock('../src/step-engine/steps/onboarding/_rag-connection.js', async (original) => ({
  ...(await original<object>()),
  resolveRagConnection: mocks.connect,
  ensureRagSchema: mocks.ensure,
}));
vi.mock('../src/step-engine/steps/onboarding/_rag-embed.js', async (original) => ({
  ...(await original<object>()),
  probeOllama: mocks.probe,
  warmOllamaModel: async () => false,
}));
vi.mock('../src/step-engine/steps/_rag-embed-health.js', async (original) => ({
  ...(await original<object>()),
  embedBatch: mocks.embed,
  resolveEmbedBatchSize: async () => 8,
}));

const { ragReindexStep } = await import('../src/step-engine/steps/workflow/11c-rag-reindex.js');
const { workflowRagSourceSelectionStep } =
  await import('../src/step-engine/steps/workflow/11b1-rag-source-selection.js');
const { preRagSourceSelectionStep } =
  await import('../src/step-engine/steps/workflow/01g-rag-source-selection.js');
const { preRagSyncStep } = await import('../src/step-engine/steps/workflow/02-pre-rag-sync.js');
const { collectAllPaths, collectDefaults, readComposerJson, readGitignore } =
  await import('../src/step-engine/steps/onboarding/_scope.js');
const { workspaceAnchor } = await import('../src/repo/worktree-paths.js');
const { resolveRagSyncPrefs, runRagIndexSync } =
  await import('../src/step-engine/steps/workflow/_rag-index.js');

const fakeLock = lockFake.value as ReturnType<typeof createFakeRagLock>;
const dialect = new PgDialect();
const exec = promisify(execFile);
let root: string;
let worktree: string;
let repo: Record<string, unknown>;
let onboarding: { id: string } | null;
let writes: Record<string, unknown>[];
let marks: unknown[];
let auditRows: (typeof schema.auditEvents.$inferInsert)[];
let warnings: Array<string | null>;
let inserts: unknown[][];
let order: string[];
let failInsertAt: number | null;
let stalePaths: string[];
let deletedPaths: string[];
let indexedChunks: Map<
  string,
  { section_id: string; chunk_index: number; chunk_hash: string | null; content: string }[]
>;
let failDegradedWrite: boolean;
let leftoverNullHash: boolean;
let nullHashProbeFails: boolean;
let onNullHashProbe: (() => void) | null;
let onInsert: (() => void) | null;
let nullHashProbes: unknown[][];
let claimLog: Array<{ via: 'direct' | 'tx' | 'begin'; query: string; params: unknown[] }>;
let ctx: StepContext;
let executionPath: 'full_workflow' | 'quick_bugfix';
let priorSteps: Map<string, { output?: unknown; detectOutput?: unknown }>;

beforeEach(async () => {
  vi.clearAllMocks();
  fakeLock.reset();
  mocks.probe.mockResolvedValue(true);
  mocks.embed.mockImplementation(async ({ texts }) => ({
    kind: 'embedded',
    embeddings: texts.map(() => [0.1, 0.2]),
  }));
  root = await mkdtemp(join(tmpdir(), 'haive-rag-greenfield-'));
  worktree = join(root, '.haive/worktrees/task');
  await mkdir(join(worktree, '.haive-data/knowledge_base'), { recursive: true });
  await writeFile(
    join(worktree, '.haive-data/knowledge_base/architecture.md'),
    '# Architecture\n\nThe app stores its documents in PostgreSQL.\n',
  );
  await writeFile(join(worktree, 'app.ts'), 'export function greeting() { return "hello"; }\n');
  repo = {
    source: 'blank',
    name: 'new-app',
    onboardingResetAt: null,
    scopeExcludeGlobs: [],
    onboardingTooling: null,
    onboardingEnvironment: null,
    ragEmbedDegradedAt: null,
    ragEmbedDegradedReason: null,
    ragEmbedLexicalOnly: false,
  };
  onboarding = null;
  priorSteps = new Map();
  executionPath = 'full_workflow';
  writes = [];
  marks = [];
  auditRows = [];
  warnings = [];
  inserts = [];
  order = [];
  failInsertAt = null;
  stalePaths = [];
  deletedPaths = [];
  indexedChunks = new Map();
  failDegradedWrite = false;
  leftoverNullHash = false;
  nullHashProbeFails = false;
  onNullHashProbe = null;
  onInsert = null;
  nullHashProbes = [];
  claimLog = [];
  mocks.connect.mockImplementation(async () => ({
    close: mocks.close,
    pg: {
      begin: async (run: (tx: unknown) => Promise<unknown>) => {
        claimLog.push({ via: 'begin', query: '', params: [] });
        return run({
          unsafe: async (query: string, params: unknown[] = []) => {
            claimLog.push({ via: 'tx', query, params });
            return Object.assign([], { count: 0 });
          },
        });
      },
      unsafe: async (query: string, params: unknown[] = []) => {
        if (query.includes('repository_id IS NULL')) {
          claimLog.push({ via: 'direct', query, params });
        }
        if (query.includes('INSERT INTO')) {
          order.push('insert');
          if (failInsertAt !== null && order.filter((e) => e === 'insert').length === failInsertAt)
            throw new Error('store went away');
          inserts.push(params);
          onInsert?.();
          const rows = indexedChunks.get(params[3] as string) ?? [];
          const row = {
            section_id: params[4] as string,
            chunk_index: params[5] as number,
            chunk_hash: params[6] as string,
            content: params[7] as string,
          };
          const idx = rows.findIndex(
            (r) => r.section_id === row.section_id && r.chunk_index === row.chunk_index,
          );
          if (idx >= 0) rows[idx] = row;
          else rows.push(row);
          indexedChunks.set(params[3] as string, rows);
        }
        if (query.includes('SELECT section_id, chunk_index, chunk_hash'))
          return indexedChunks.get(params[1] as string) ?? [];
        if (query.includes('chunk_hash IS NULL') && query.startsWith('SELECT')) {
          nullHashProbes.push(params);
          onNullHashProbe?.();
          if (nullHashProbeFails) throw new Error('store read failed');
          const stored = [...indexedChunks.values()].some((rows) =>
            rows.some((row) => row.chunk_hash === null),
          );
          return leftoverNullHash || stored ? [{ found: 1 }] : [];
        }
        if (query.includes('UPDATE') && query.includes('SET chunk_hash = NULL')) {
          let count = 0;
          for (const rows of indexedChunks.values())
            for (const row of rows) {
              if (row.chunk_hash !== null) {
                row.chunk_hash = null;
                count += 1;
              }
            }
          return Object.assign([], { count });
        }
        if (query.includes('SELECT DISTINCT source_path'))
          return [...new Set([...stalePaths, ...indexedChunks.keys()])].map((source_path) => ({
            source_path,
          }));
        if (
          query.startsWith('DELETE FROM') &&
          query.includes('WHERE repository_id = $1 AND source_path = $2')
        ) {
          deletedPaths.push(params[1] as string);
          const path = params[1] as string;
          const rows = indexedChunks.get(path) ?? [];
          const kept = query.includes('AND section_id = $3')
            ? rows.filter((row) => row.section_id !== params[2] || row.chunk_index !== params[3])
            : [];
          indexedChunks.set(path, kept);
          return Object.assign([], { count: rows.length - kept.length });
        }
        return Object.assign([], { count: 0 });
      },
    },
  }));
  const db = {
    query: {
      tasks: {
        findFirst: async ({ where }: { where: never }) => {
          const query = dialect.sqlToQuery(where);
          return query.params.includes('onboarding')
            ? onboarding
            : { repositoryId: 'repo-1', executionPath };
        },
      },
      repositories: { findFirst: async () => repo },
      taskSteps: {
        findFirst: async ({ where }: { where: never }) => {
          const query = dialect.sqlToQuery(where);
          if (query.params.includes('01-worktree-setup'))
            return { output: { worktreePath: worktree } };
          return undefined;
        },
      },
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        if (table === schema.auditEvents) {
          auditRows.push(values as typeof schema.auditEvents.$inferInsert);
          return Promise.resolve([]);
        }
        return {
          onConflictDoUpdate: async () => {
            if (table === schema.projectStateOutbox) marks.push(values);
            return [];
          },
        };
      },
    }),
    // Serve the locked repository scope and the queries used by RAG ingestion.
    select: () => ({
      from: (table: unknown) => ({
        innerJoin: () => ({
          where: () => ({ limit: async () => [{ globs: repo.scopeExcludeGlobs }] }),
        }),
        where: (condition: never) => ({
          for: async (mode: string) => {
            expect(table).toBe(schema.repositories);
            expect(mode).toBe('no key update');
            return [{ scopeExcludeGlobs: repo.scopeExcludeGlobs }];
          },
          limit: async () => (table === schema.tasks ? [{ repositoryId: 'repo-1' }] : []),
          orderBy: () => ({
            limit: async () => {
              const query = dialect.sqlToQuery(condition);
              if (table === schema.taskSteps) {
                for (const [stepId, row] of priorSteps)
                  if (query.params.includes(stepId)) return [row];
              }
              return table === schema.taskSteps && query.params.includes('01-worktree-setup')
                ? [{ output: { worktreePath: worktree } }]
                : [];
            },
          }),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: (condition: never) => {
          const updated = (async () => {
            if (table === schema.taskSteps && 'warningMessage' in values)
              warnings.push(values.warningMessage as string | null);
            if (table !== schema.repositories) return [];
            if ('scopeExcludeGlobs' in values || 'ragEmbedDegradedAt' in values) {
              if (failDegradedWrite && values.ragEmbedDegradedAt)
                throw new Error('database is down');
              if ('ragEmbedDegradedAt' in values) order.push('degraded');
              writes.push(values);
              Object.assign(repo, values);
              return [];
            }
            const query = dialect.sqlToQuery(condition);
            expect(query.sql).toContain('"onboarding_tooling" is null');
            expect(query.sql).toContain('"onboarding_environment" is null');
            expect(query.sql).toContain('"onboarding_reset_at" is null');
            expect(query.sql).toContain('NOT EXISTS');
            if (
              repo.source !== 'blank' ||
              repo.onboardingTooling ||
              repo.onboardingEnvironment ||
              repo.onboardingResetAt ||
              onboarding
            )
              return [];
            writes.push(values);
            Object.assign(repo, values);
            return [];
          })();
          return Object.assign(updated, {
            returning: async () => {
              await updated;
              return [{ id: 'step-1' }];
            },
          });
        },
      }),
    }),
  };
  ctx = {
    db,
    taskId: 'task-1',
    taskStepId: 'step-1',
    userId: 'user-1',
    repoPath: root,
    workspacePath: root,
    emitProgress: async () => {},
    throwIfCancelled: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as StepContext;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('greenfield RAG initialization at 11c', () => {
  it.each(['root', 'worktree'])(
    'filters secret code and KB, including custom denies, and purges protected missing secrets during an outage (%s)',
    async (scan) => {
      const base = scan === 'root' ? root : worktree;
      const secretCode = 'web/sites/default/settings.local.php';
      const secretKb = '.haive-data/knowledge_base/private.md';
      const missingSecret = 'old/settings.local.php';
      repo.secretMaskDenyExtend = [secretKb];
      await writeSource(secretCode, '<?php $password = "database-secret";\n', base);
      await writeSource(secretKb, '# Private\n\nNever send this private token.\n', base);
      for (const path of [secretCode, secretKb, missingSecret]) {
        indexedChunks.set(path, [
          { section_id: 'old', chunk_index: 0, chunk_hash: 'old', content: 'old secret' },
        ]);
      }
      const detected = await ragReindexStep.detect!(ctx);
      mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
      const result = await runRagIndexSync(ctx, {
        repoPath: base,
        prefs: detected.ragToolingPrefs!,
        projectName: detected.projectName,
        ollamaReachable: false,
        codeCollect: detected.codeCollect,
        sweepProtectedPaths: new Set([secretCode, secretKb, missingSecret]),
      });
      expect(result.deleted).toBe(3);
      for (const path of [secretCode, secretKb, missingSecret])
        expect(indexedChunks.get(path)).toEqual([]);
      expect(inserts).toEqual([]);
      expect(JSON.stringify(mocks.embed.mock.calls)).not.toContain('database-secret');
      expect(JSON.stringify(mocks.embed.mock.calls)).not.toContain('private token');
    },
  );

  it('keeps tracked files and custom allow carveouts using the scan worktree tracking', async () => {
    const path = 'settings.local.php';
    for (const base of [root, worktree]) {
      await writeSource(path, '<?php function settings() { return "tracked fixture"; }\n', base);
      await exec('git', ['init', '-b', 'main'], { cwd: base });
    }
    // The main checkout does not track this file; this worktree does.
    await exec('git', ['add', path], { cwd: worktree });
    const allowedKb = '.haive-data/knowledge_base/private.md';
    const allowedCode = 'allowed/settings.local.php';
    repo.secretMaskDenyExtend = [allowedKb];
    repo.secretMaskAllow = [allowedKb, allowedCode];
    await writeSource(allowedKb, '# Allowed\n\nPublic project conventions.\n');
    await writeSource(allowedCode);
    const detected = await ragReindexStep.detect!(ctx);
    await runRagIndexSync(ctx, {
      repoPath: worktree,
      prefs: detected.ragToolingPrefs!,
      projectName: detected.projectName,
      ollamaReachable: false,
      codeCollect: detected.codeCollect,
    });
    expect(inserts.map((row) => row[3])).toEqual(
      expect.arrayContaining([path, allowedKb, allowedCode]),
    );
    // Root scan applies its own untracked verdict and removes the prior row.
    inserts = [];
    await runRagIndexSync(ctx, {
      repoPath: root,
      prefs: detected.ragToolingPrefs!,
      projectName: detected.projectName,
      ollamaReachable: false,
      codeCollect: detected.codeCollect,
    });
    expect(inserts.map((row) => row[3])).not.toContain(path);
    expect(indexedChunks.get(path)).toEqual([]);
  });

  it('fails closed before connecting or embedding when the secret policy cannot resolve the repo', async () => {
    const detected = await ragReindexStep.detect!(ctx);
    const query = ctx.db.query.repositories as unknown as {
      findFirst: (args?: { columns?: { secretMaskEnabled?: boolean } }) => Promise<unknown>;
    };
    vi.spyOn(query, 'findFirst').mockImplementation(async (args) => {
      return args?.columns?.secretMaskEnabled ? undefined : (repo as never);
    });
    await expect(
      runRagIndexSync(ctx, {
        repoPath: worktree,
        prefs: detected.ragToolingPrefs!,
        projectName: detected.projectName,
        ollamaReachable: false,
        codeCollect: detected.codeCollect,
      }),
    ).rejects.toThrow('secret-mask: repository');
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.embed).not.toHaveBeenCalled();
  });

  it('offers initialization and counts the worktree knowledge without writing during detect', async () => {
    expect((await resolveRagSyncPrefs(ctx)).ragConfigured).toBe(false);
    const detected = await ragReindexStep.detect!(ctx);
    expect(detected).toMatchObject({
      ragConfigured: true,
      needsInitialization: true,
      projectName: 'new-app',
      kbFileCount: 1,
      codeFileCount: 1,
      ragToolingPrefs: {
        ragMode: 'internal',
        ollamaUrl: IN_STACK_OLLAMA_URL,
        embeddingModel: 'qwen3-embedding:4b',
        embeddingDimensions: 2560,
      },
    });
    const form = await ragReindexStep.form!(ctx, detected);
    expect(form?.fields[0]).toMatchObject({ id: 'runReindex', default: true });
    expect(form?.description).toContain('initialize');
    expect(writes).toEqual([]);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('initializes, ingests real worktree KB and code, and gives retrieval and later sync the same identity', async () => {
    const detected = await ragReindexStep.detect!(ctx);
    const result = await ragReindexStep.apply(ctx, {
      detected,
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(result.performed).toBe(true);
    expect(result.inserted).toBeGreaterThanOrEqual(2);
    expect(inserts).toEqual(
      expect.arrayContaining([
        expect.arrayContaining(['kb', '.haive-data/knowledge_base/architecture.md']),
        expect.arrayContaining(['code', 'app.ts']),
      ]),
    );
    expect(writes).toHaveLength(1);
    expect(marks).toEqual([expect.objectContaining({ repositoryId: 'repo-1' })]);
    expect(mocks.ensure).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
    const search = await resolveTaskStackContext(ctx.db, 'later-task');
    const sync = await resolveRagSyncPrefs(ctx);
    expect(search.tooling).toMatchObject(sync.ragToolingPrefs!);
    expect(stackProjectName(search)).toBe(sync.projectName);
    expect(sync.needsInitialization).toBe(false);
    expect(repoRagIdentityFromMirror(repo.onboardingTooling, repo.onboardingEnvironment)).toEqual({
      projectName: 'new-app',
      ragMode: 'internal',
    });
  });

  it('keeps initial chunks unindexed during an Ollama outage and indexes them on recovery', async () => {
    mocks.probe.mockResolvedValue(false);
    mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
    const detected = await ragReindexStep.detect!(ctx);
    const first = await ragReindexStep.apply(ctx, {
      detected,
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(first).toMatchObject({
      performed: true,
      inserted: 0,
      embedFailureReason: 'Ollama is unreachable',
    });
    expect(first.embedSkippedChunks).toBeGreaterThan(0);
    expect(inserts).toEqual([]);
    expect(mocks.embed.mock.calls.every(([opts]) => opts.useOllama)).toBe(true);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
    const saved = await resolveRagSyncPrefs(ctx);
    expect(saved.ollamaUrlDerived).toBe(false);
    expect(saved.ragToolingPrefs?.ollamaUrl).toBe(IN_STACK_OLLAMA_URL);

    mocks.probe.mockResolvedValue(true);
    mocks.embed.mockImplementation(async ({ texts }) => ({
      kind: 'embedded',
      embeddings: texts.map(() => [0.1, 0.2]),
    }));
    const recovered = await ragReindexStep.apply(ctx, {
      detected: await ragReindexStep.detect!(ctx),
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(recovered.inserted).toBeGreaterThanOrEqual(2);
    expect(recovered.embedSkippedChunks).toBe(0);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });

  it.each([false, true])(
    'retains existing chunks through an outage (derived endpoint: %s)',
    async (derived) => {
      await ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });
      const kbPath = '.haive-data/knowledge_base/architecture.md';
      const previous = { ...indexedChunks.get(kbPath)![0]! };
      if (derived) {
        const mirror = repo.onboardingTooling as { tooling: Record<string, unknown> };
        delete mirror.tooling.ollamaUrl;
      } else {
        await writeSource(
          kbPath,
          '# Architecture\n\nThe app now stores documents in a new database.\n',
        );
      }
      inserts = [];
      deletedPaths = [];
      mocks.probe.mockResolvedValue(false);
      mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
      const failed = await ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });
      expect(failed).toMatchObject({
        inserted: 0,
        updated: 0,
        embedFailureReason: 'Ollama is unreachable',
      });
      expect(failed.embedSkippedChunks).toBeGreaterThan(0);
      expect(inserts).toEqual([]);
      expect(deletedPaths).toEqual([]);
      expect(indexedChunks.get(kbPath)![0]).toMatchObject({
        content: previous.content,
        chunk_hash: derived ? null : previous.chunk_hash,
      });

      mocks.probe.mockResolvedValue(true);
      mocks.embed.mockImplementation(async ({ texts }) => ({
        kind: 'embedded',
        embeddings: texts.map(() => [0.1, 0.2]),
      }));
      const recovered = await ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });
      expect(recovered.updated).toBeGreaterThan(0);
      expect(recovered.embedSkippedChunks).toBe(0);
      expect(indexedChunks.get(kbPath)![0]!.chunk_hash).not.toBeNull();
      if (!derived) expect(indexedChunks.get(kbPath)![0]!.content).toContain('a new database');
      expect(deletedPaths).toEqual([]);
      expect(repo.ragEmbedDegradedAt).toBeNull();
    },
  );

  it.each(['failed', 'partial'])(
    'retains renamed section keys until all replacement batches succeed (%s outage)',
    async (outage) => {
      const sync = async () =>
        ragReindexStep.apply(ctx, {
          detected: await ragReindexStep.detect!(ctx),
          formValues: { runReindex: true },
          iteration: 0,
          previousIterations: [],
        });
      await sync();
      const kbPath = '.haive-data/knowledge_base/architecture.md';
      const previous = { ...indexedChunks.get(kbPath)![0]! };
      await writeSource(
        kbPath,
        Array.from(
          { length: 12 },
          (_, i) => `# Renamed section ${i}\n\nThe new architecture detail is number ${i}.\n`,
        ).join('\n'),
      );
      deletedPaths = [];
      mocks.embed.mockClear();
      if (outage === 'failed') {
        mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
      } else {
        mocks.embed.mockResolvedValueOnce({ kind: 'failed', reason: 'Ollama timed out' });
      }
      const failed = await sync();
      expect(mocks.embed.mock.calls.length).toBeGreaterThan(1);
      expect(failed.embedSkippedChunks).toBeGreaterThan(0);
      expect(failed.deleted).toBe(0);
      expect(deletedPaths).toEqual([]);
      expect(indexedChunks.get(kbPath)).toContainEqual(previous);
      if (outage === 'partial') expect(failed.inserted).toBeGreaterThan(0);

      mocks.embed.mockImplementation(async ({ texts }) => ({
        kind: 'embedded',
        embeddings: texts.map(() => [0.1, 0.2]),
      }));
      const recovered = await sync();
      expect(recovered.embedSkippedChunks).toBe(0);
      expect(recovered.deleted).toBeGreaterThan(0);
      expect(deletedPaths).toContain(kbPath);
      expect(indexedChunks.get(kbPath)).not.toContainEqual(previous);
      expect(indexedChunks.get(kbPath)).toHaveLength(12);
      expect(repo.ragEmbedDegradedAt).toBeNull();
    },
  );

  it('removes deleted sections when unchanged replacements need no embedding', async () => {
    const kbPath = '.haive-data/knowledge_base/architecture.md';
    const retained = '# Architecture\n\nThe app stores its documents in PostgreSQL.\n';
    await writeSource(kbPath, `${retained}\n# Removed\n\nThis section will be removed.\n`);
    const sync = async () =>
      ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });
    await sync();
    expect(indexedChunks.get(kbPath)).toHaveLength(2);
    await writeSource(kbPath, retained);
    mocks.embed.mockClear();
    mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
    const result = await sync();
    expect(mocks.embed).not.toHaveBeenCalled();
    expect(result.deleted).toBe(1);
    expect(indexedChunks.get(kbPath)).toHaveLength(1);
    expect(indexedChunks.get(kbPath)![0]!.content).toContain('stores its documents');
  });

  it.each(['failed', 'partial'])(
    'retains moved-file rows until replacements succeed while removing excluded files (%s outage)',
    async (outage) => {
      const oldPath = '.haive-data/knowledge_base/architecture.md';
      const newPath = '.haive-data/knowledge_base/moved.md';
      await writeSource(
        oldPath,
        Array.from({ length: 12 }, (_, i) => `# Section ${i}\n\nArchitecture detail ${i}.\n`).join(
          '\n',
        ),
      );
      await writeSource('core/library.php');
      await writeSource('core/removed.php');
      const sync = async () =>
        ragReindexStep.apply(ctx, {
          detected: await ragReindexStep.detect!(ctx),
          formValues: { runReindex: true },
          iteration: 0,
          previousIterations: [],
        });
      await sync();
      const previous = indexedChunks.get(oldPath)!.map((row) => ({ ...row }));
      expect(previous).toHaveLength(12);
      expect(indexedChunks.get('core/library.php')!.length).toBeGreaterThan(0);
      await rename(join(worktree, oldPath), join(worktree, newPath));
      await rm(join(worktree, 'core/removed.php'));
      repo.scopeExcludeGlobs = ['core'];
      deletedPaths = [];
      mocks.embed.mockClear();
      if (outage === 'failed') {
        mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
      } else {
        mocks.embed.mockResolvedValueOnce({ kind: 'failed', reason: 'Ollama timed out' });
      }
      const failed = await sync();
      expect(mocks.embed.mock.calls.length).toBeGreaterThan(1);
      expect(failed.embedSkippedChunks).toBeGreaterThan(0);
      expect(indexedChunks.get(oldPath)).toEqual(previous);
      expect(deletedPaths).not.toContain(oldPath);
      expect(indexedChunks.get('core/library.php')).toEqual([]);
      expect(deletedPaths).toContain('core/library.php');
      expect(indexedChunks.get('core/removed.php')).toEqual([]);
      expect(deletedPaths).toContain('core/removed.php');
      if (outage === 'partial') expect(failed.inserted).toBeGreaterThan(0);

      mocks.embed.mockImplementation(async ({ texts }) => ({
        kind: 'embedded',
        embeddings: texts.map(() => [0.1, 0.2]),
      }));
      const recovered = await sync();
      expect(recovered.embedSkippedChunks).toBe(0);
      expect(recovered.deleted).toBe(12);
      expect(indexedChunks.get(oldPath)).toEqual([]);
      expect(indexedChunks.get(newPath)).toHaveLength(12);
      expect(repo.ragEmbedDegradedAt).toBeNull();
    },
  );

  it('cleans up a deleted file when no replacement embedding fails', async () => {
    const sync = async () =>
      ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });
    await sync();
    await rm(join(worktree, 'app.ts'));
    mocks.embed.mockClear();
    const result = await sync();
    expect(mocks.embed).not.toHaveBeenCalled();
    expect(result.deleted).toBeGreaterThan(0);
    expect(indexedChunks.get('app.ts')).toEqual([]);
  });

  it.each(['reverted', 'deleted', 'hashed'])(
    'retains degradation until a real health-check embedding succeeds (%s failed edit)',
    async (scenario) => {
      const kbPath = '.haive-data/knowledge_base/architecture.md';
      const original = '# Architecture\n\nThe app stores its documents in PostgreSQL.\n';
      const sync = async () =>
        ragReindexStep.apply(ctx, {
          detected: await ragReindexStep.detect!(ctx),
          formValues: { runReindex: true },
          iteration: 0,
          previousIterations: [],
        });
      await sync();
      await writeSource(kbPath, '# Architecture\n\nA failed update.\n');
      mocks.probe.mockResolvedValue(false);
      mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
      await sync();
      expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
      if (scenario === 'deleted') await rm(join(worktree, kbPath));
      else await writeSource(kbPath, original);
      mocks.embed.mockClear();
      if (scenario === 'hashed')
        mocks.embed.mockResolvedValue({ kind: 'hashed', embeddings: [[0.1, 0.2]] });
      const stillDegraded = await sync();
      expect(stillDegraded).toMatchObject({ inserted: 0, updated: 0, embedSkippedChunks: 0 });
      expect(mocks.embed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ useOllama: true, texts: ['RAG embedding health check'] }),
      );
      expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
      expect(warnings.at(-1)).toContain('RAG embeddings are failing');

      mocks.embed.mockImplementation(async ({ texts }) => ({
        kind: 'embedded',
        embeddings: texts.map(() => [0.1, 0.2]),
      }));
      const recovered = await sync();
      expect(recovered).toMatchObject({ inserted: 0, updated: 0, embedFailureReason: null });
      expect(repo.ragEmbedDegradedAt).toBeNull();
      expect(warnings.at(-1)).toBeNull();
    },
  );

  describe('the first banner of a sync on a degraded repository', () => {
    const sync = async () =>
      ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });

    it('words rows awaiting re-embed as searchable by words, not as unsearchable', async () => {
      repo.ragEmbedDegradedAt = new Date(0);
      repo.ragEmbedDegradedReason = 'Ollama is unreachable';
      leftoverNullHash = true;
      await sync();
      expect(warnings[0]).toContain('fallback vectors');
      expect(warnings[0]).toContain('re-embedded on the next sync');
      expect(warnings[0]).not.toContain('not searchable');
    });

    it('keeps the unindexed wording when no row awaits re-embed', async () => {
      repo.ragEmbedDegradedAt = new Date(0);
      repo.ragEmbedDegradedReason = 'Ollama is unreachable';
      await sync();
      expect(warnings[0]).toContain('not searchable yet');
      expect(warnings[0]).not.toContain('fallback vectors');
    });

    it('keeps the unindexed wording when the read fails', async () => {
      repo.ragEmbedDegradedAt = new Date(0);
      nullHashProbeFails = true;
      await sync();
      expect(warnings[0]).toContain('not searchable yet');
    });

    it('reads the store for the banner only when the repository is degraded', async () => {
      await sync();
      expect(nullHashProbes).toEqual([]);
      expect(warnings[0]).toBeNull();
    });
  });

  it('does not initialize when the user declines', async () => {
    const detected = await ragReindexStep.detect!(ctx);
    expect(
      (
        await ragReindexStep.apply(ctx, {
          detected,
          formValues: { runReindex: false },
          iteration: 0,
          previousIterations: [],
        })
      ).performed,
    ).toBe(false);
    expect(writes).toEqual([]);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'onboarding', 'reset', 'imported', 'unsupported mirror'])(
    'does not offer initialization for %s repositories',
    async (kind) => {
      if (kind === 'disabled')
        repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'none' } };
      if (kind === 'onboarding') onboarding = { id: 'onboarding-1' };
      if (kind === 'reset') repo.onboardingResetAt = new Date();
      if (kind === 'imported') repo.source = 'git_https';
      if (kind === 'unsupported mirror')
        repo.onboardingTooling = { schemaVersion: 99, tooling: { ragMode: 'internal' } };
      const detected = await ragReindexStep.detect!(ctx);
      expect(detected.ragConfigured).toBe(false);
      expect(detected.needsInitialization).toBe(false);
      expect(
        (
          await ragReindexStep.apply(ctx, {
            detected,
            formValues: { runReindex: true },
            iteration: 0,
            previousIterations: [],
          })
        ).performed,
      ).toBe(false);
      expect(mocks.connect).not.toHaveBeenCalled();
    },
  );

  it('respects RAG disabled while the initialization form was open', async () => {
    const detected = await ragReindexStep.detect!(ctx);
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'none' } };
    const result = await ragReindexStep.apply(ctx, {
      detected,
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(result.performed).toBe(false);
    expect(writes).toEqual([]);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('keeps existing external settings saved while the initialization form was open', async () => {
    const detected = await ragReindexStep.detect!(ctx);
    repo.onboardingTooling = {
      schemaVersion: 1,
      tooling: {
        ragMode: 'external',
        ragConnectionString: 'postgres://external/rag',
        ollamaUrl: 'http://other:11434',
        embeddingModel: 'other',
        embeddingDimensions: 2,
      },
    };
    repo.onboardingEnvironment = {
      schemaVersion: 1,
      envDetectData: { project: { name: 'configured-app' } },
      confirmedValues: {},
    };
    const result = await ragReindexStep.apply(ctx, {
      detected,
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(result.performed).toBe(true);
    expect(writes).toEqual([]);
    expect(mocks.connect).toHaveBeenCalledWith(
      expect.objectContaining({ ragMode: 'external' }),
      ctx.db,
      'configured-app',
    );
    expect(mocks.probe).toHaveBeenLastCalledWith('http://other:11434');
  });
});

describe('per-file RAG budgets in the workflow sync', () => {
  const OWN = 'sites/all/modules/activit/';
  const fns = (count: number, pad = 0) =>
    Array.from(
      { length: count },
      (_, i) => `export function fn${i}() { return '${'p'.repeat(pad)}${i}'; }\n`,
    ).join('\n');
  const rowsOf = (rel: string) => inserts.filter((row) => row[3] === rel).length;
  const sync = async () => {
    const detected = await preRagSyncStep.detect!(ctx);
    await preRagSyncStep.apply(ctx, {
      detected,
      formValues: { runSync: true },
      iteration: 0,
      previousIterations: [],
    });
  };

  beforeEach(() => {
    onboarding = { id: 'onboarding-1' };
    repo.source = 'git_https';
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
    priorSteps.set('01-env-detect', {
      detectOutput: { data: { paths: { customCodePaths: { include: [OWN] } } } },
    });
  });

  it('indexes every chunk of an own-path code file over the chunk budget', async () => {
    await writeSource(`${OWN}big.ts`, fns(150), root);
    await sync();
    expect(rowsOf(`${OWN}big.ts`)).toBe(150);
  });

  it('takes the own paths from the environment mirror when no onboarding task is left', async () => {
    onboarding = null;
    repo.onboardingEnvironment = {
      schemaVersion: 1,
      envDetectData: { paths: { customCodePaths: { include: [OWN] } } },
      confirmedValues: {},
    };
    await writeSource(`${OWN}big.ts`, fns(150), root);
    await sync();
    expect(rowsOf(`${OWN}big.ts`)).toBe(150);
  });

  it.each([
    ['a string', 'sites/all/modules/activit/', 80],
    ['non-string entries', [null, 7, 'sites/all/modules/activit/'], 150],
  ])(
    'keeps only string own paths from an imported environment mirror (%s)',
    async (_, include, rows) => {
      onboarding = null;
      repo.onboardingEnvironment = {
        schemaVersion: 1,
        envDetectData: { paths: { customCodePaths: { include } } },
        confirmedValues: {},
      };
      await writeSource(`${OWN}big.ts`, fns(150), root);
      await sync();
      expect(rowsOf(`${OWN}big.ts`)).toBe(rows);
    },
  );

  it('indexes an own-path code file of about 600 KB', async () => {
    await writeSource(`${OWN}wide.ts`, fns(5500, 70), root);
    await sync();
    expect(rowsOf(`${OWN}wide.ts`)).toBe(5500);
  });

  it('keeps the chunk budget for code outside the own paths', async () => {
    await writeSource('sites/all/modules/views/big.ts', fns(150), root);
    await sync();
    expect(rowsOf('sites/all/modules/views/big.ts')).toBe(80);
  });

  it('keeps skipping code outside the own paths over 512 KB', async () => {
    await writeSource('sites/all/modules/views/wide.ts', fns(5500, 70), root);
    await sync();
    expect(rowsOf('sites/all/modules/views/wide.ts')).toBe(0);
  });

  it('skips an own-path file over 2 MB and reports that limit', async () => {
    const warn = vi.fn();
    ctx.logger.warn = warn;
    await writeSource(`${OWN}gen.ts`, `// ${'g'.repeat(2_000_100)}\n`, root);
    await sync();
    expect(rowsOf(`${OWN}gen.ts`)).toBe(0);
    expect(
      warn.mock.calls.some(([bindings]) => (bindings as { max?: number }).max === 2_000_000),
    ).toBe(true);
  });

  it('indexes every chunk of a knowledge base file over the chunk budget', async () => {
    const kb = '.haive-data/knowledge_base/big.md';
    await writeSource(
      kb,
      Array.from({ length: 150 }, (_, i) => `# Section ${i}\n\nBody of section ${i}.\n`).join('\n'),
      root,
    );
    priorSteps.set('01-env-detect', { detectOutput: { data: {} } });
    await sync();
    expect(rowsOf(kb)).toBe(150);
  });
});

const PHP_FILE = /\.(?:php|inc|module|install|theme|profile)$/;

async function writeSource(
  rel: string,
  body = PHP_FILE.test(rel)
    ? '<?php function source() { return "project code"; }\n'
    : 'export function source() { return "project code"; }\n',
  base = worktree,
) {
  const target = join(base, rel);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, body);
}

async function saveScope(
  detected: import('../src/step-engine/steps/onboarding/09_7-rag-source-selection.js').RagSourceSelectionDetect,
  selectedDirs: string[],
) {
  return workflowRagSourceSelectionStep.apply(ctx, {
    detected,
    formValues: { selectedDirs },
    iteration: 0,
    previousIterations: [],
  });
}

describe('workflow RAG source scope before each ingestion', () => {
  beforeEach(() => {
    repo.scopeExcludeGlobs = null;
  });

  it('reviews saved scope every run, with pre-sync deferred only until RAG is configured', async () => {
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
    expect(await preRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
    expect(await preRagSyncStep.shouldRun!(ctx)).toBe(false);
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
    expect(await preRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
    repo.scopeExcludeGlobs = [];
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
    expect(await preRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
    expect(await preRagSyncStep.shouldRun!(ctx)).toBe(true);
  });

  it('quick fixes review scope before their pre-sync and omit the post-sync picker', async () => {
    executionPath = 'quick_bugfix';
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
    expect(await preRagSyncStep.shouldRun!(ctx)).toBe(false);
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
    expect(await preRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
    const detected = await preRagSourceSelectionStep.detect!(ctx);
    await preRagSourceSelectionStep.apply(ctx, {
      detected,
      formValues: { selectedDirs: collectDefaults(detected.tree, detected.defaultExcludeGlobs) },
      iteration: 0,
      previousIterations: [],
    });
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
    expect(await preRagSyncStep.shouldRun!(ctx)).toBe(true);
    expect(await preRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
  });

  it('does not ask when RAG is disabled or for an imported repo without configuration', async () => {
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'none' } };
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
    expect(await preRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
    repo.onboardingTooling = null;
    repo.source = 'git_https';
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
    expect(await preRagSourceSelectionStep.shouldRun!(ctx)).toBe(false);
  });

  it('reviews externally added root folders on later tasks and preserves absent exclusions when saving the worktree', async () => {
    repo.source = 'git_https';
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
    repo.scopeExcludeGlobs = ['web/core', 'vendor'];
    await writeSource('web/core/library.php', undefined, root);
    await writeSource('external/generated/cache.php', undefined, root);
    await writeSource('src/project.ts', undefined, root);
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
    const before = await preRagSourceSelectionStep.detect!(ctx);
    const beforeDefaults = collectDefaults(before.tree, before.defaultExcludeGlobs);
    expect(beforeDefaults).toContain('external/generated');
    expect(beforeDefaults).not.toContain('web/core');
    const form = await preRagSourceSelectionStep.form!(ctx, before);
    expect(form?.fields[0]).toMatchObject({ type: 'directory-tree', defaults: beforeDefaults });
    await preRagSourceSelectionStep.apply(ctx, {
      detected: before,
      formValues: { selectedDirs: beforeDefaults.filter((rel) => !rel.startsWith('external')) },
      iteration: 0,
      previousIterations: [],
    });
    expect(repo.scopeExcludeGlobs).toEqual(
      expect.arrayContaining(['external', 'web/core', 'vendor']),
    );
    const sync = await preRagSyncStep.detect!(ctx);
    expect(sync.codeFileCount).toBe(1);
    await preRagSyncStep.apply(ctx, {
      detected: sync,
      formValues: { runSync: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(inserts.map((row) => row[3])).toContain('src/project.ts');
    expect(inserts.map((row) => row[3])).not.toContain('external/generated/cache.php');
    // The end picker sees the worktree's different contents without forgetting
    // exclusions for root-only directories. It also rescans newly added files.
    const endBefore = await workflowRagSourceSelectionStep.detect!(ctx);
    await writeSource('new-output/debug.ts');
    const endAfter = await workflowRagSourceSelectionStep.detect!(ctx);
    expect(collectDefaults(endBefore.tree, endBefore.defaultExcludeGlobs)).not.toContain(
      'new-output',
    );
    expect(collectDefaults(endAfter.tree, endAfter.defaultExcludeGlobs)).toContain('new-output');
    await saveScope(endAfter, collectDefaults(endAfter.tree, endAfter.defaultExcludeGlobs));
    expect(repo.scopeExcludeGlobs).toEqual(
      expect.arrayContaining(['external', 'web/core', 'vendor']),
    );
    expect(workflowRagSourceSelectionStep.metadata.autoSubmitDefaults).not.toBe(true);
    expect(preRagSourceSelectionStep.metadata.autoSubmitDefaults).not.toBe(true);
  });

  it('can explicitly re-enable a visible saved exclusion', async () => {
    repo.scopeExcludeGlobs = ['scratch', 'vendor'];
    await writeSource('scratch/app.ts');
    const detected = await workflowRagSourceSelectionStep.detect!(ctx);
    const defaults = collectDefaults(detected.tree, detected.defaultExcludeGlobs);
    expect(defaults).not.toContain('scratch');
    await saveScope(detected, [...defaults, 'scratch']);
    expect(repo.scopeExcludeGlobs).toEqual(['vendor']);
    expect(auditRows).toEqual([
      expect.objectContaining({
        actorUserId: 'user-1',
        action: 'repository.scope.update',
        targetType: 'repository',
        targetId: 'repo-1',
        metadata: {
          source: 'rag_source_selection',
          actorKind: 'task_user',
          fields: ['scopeExcludeGlobs'],
          addedCount: 0,
          removedCount: 1,
        },
      }),
    ]);
  });

  it('pre-sync does not expose or count this task or other active worktrees', async () => {
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
    await writeSource('src/main.ts', undefined, root);
    await writeSource('.haive/worktrees/other/src/duplicate.ts', undefined, root);
    const detected = await preRagSourceSelectionStep.detect!(ctx);
    expect(detected.totalCodeFiles).toBe(1);
    expect(collectAllPaths(detected.tree).some((rel) => rel.startsWith('.haive/'))).toBe(false);
    expect(detected.defaultExcludeGlobs).toContain('.haive');
    expect((await preRagSyncStep.detect!(ctx)).codeFileCount).toBe(1);
  });

  it('uses saved scope over stale onboarding path restrictions while retaining the selected extensions', async () => {
    onboarding = { id: 'onboarding-1' };
    repo.source = 'git_https';
    repo.scopeExcludeGlobs = [];
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
    priorSteps.set('01-env-detect', {
      detectOutput: { data: { paths: { customCodePaths: { exclude: ['outside'] } } } },
    });
    priorSteps.set('09_7-rag-source-selection', {
      output: { selectedDirs: ['src'], extensionSet: ['.ts'] },
    });
    await writeSource('outside/project.ts', undefined, root);
    const prefs = await resolveRagSyncPrefs(ctx);
    expect(prefs.codeCollect).toMatchObject({
      exclude: [],
      selectedDirs: undefined,
      extensionSet: ['.ts'],
    });
    const picker = await preRagSourceSelectionStep.detect!(ctx);
    expect(picker.extensionSet).toEqual(['.ts']);
    const detected = await preRagSyncStep.detect!(ctx);
    expect(detected.codeFileCount).toBe(1);
    await preRagSyncStep.apply(ctx, {
      detected,
      formValues: { runSync: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(inserts.map((row) => row[3])).toContain('outside/project.ts');
    // Unsaved legacy repos still receive their original onboarding restrictions.
    repo.scopeExcludeGlobs = null;
    expect((await resolveRagSyncPrefs(ctx)).codeCollect).toMatchObject({
      exclude: [],
      heuristicExclude: ['outside'],
      selectedDirs: ['src'],
    });
  });

  describe('own path under a heuristic exclude', () => {
    const OWN_FILE = 'wp-content/plugins/acme/acme.php';
    const OTHER_FILE = 'wp-content/plugins/other/o.php';

    beforeEach(() => {
      onboarding = { id: 'onboarding-1' };
      repo.source = 'git_https';
      repo.scopeExcludeGlobs = null;
      repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
      priorSteps.set('01-env-detect', {
        detectOutput: {
          data: {
            paths: {
              customCodePaths: {
                exclude: ['wp-content/plugins/'],
                include: ['wp-content/plugins/acme/'],
              },
            },
          },
        },
      });
      stalePaths = [OWN_FILE, OTHER_FILE];
      for (const rel of stalePaths)
        indexedChunks.set(rel, [
          { section_id: 'legacy', chunk_index: 0, chunk_hash: 'old', content: 'old code' },
        ]);
    });

    it('keeps the own file in the index and sweeps the other plugin (root scan)', async () => {
      await writeSource(OWN_FILE, undefined, root);
      await writeSource(OTHER_FILE, undefined, root);
      const detected = await preRagSyncStep.detect!(ctx);
      expect(detected.codeFileCount).toBe(1);
      await preRagSyncStep.apply(ctx, {
        detected,
        formValues: { runSync: true },
        iteration: 0,
        previousIterations: [],
      });
      expect(indexedChunks.get(OWN_FILE)!.map((row) => row.content)).toEqual([
        expect.stringContaining('project code'),
      ]);
      expect(indexedChunks.get(OTHER_FILE)).toEqual([]);
    });

    it('protects an untracked own file the worktree cannot see from the sweep', async () => {
      await writeSource(OWN_FILE, undefined, root);
      await writeSource(OTHER_FILE, undefined, root);
      await ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });
      expect(indexedChunks.get(OWN_FILE)).toHaveLength(1);
      expect(indexedChunks.get(OTHER_FILE)).toEqual([]);
    });
  });

  it.each(['.haive', '.haive/worktrees', '.haive/worktrees/task'])(
    'refuses a linked worktree component (%s) without exposing its target',
    async (linked) => {
      const outside = await mkdtemp(join(tmpdir(), 'haive-rag-foreign-'));
      try {
        const targetWorkspace = join(outside, '.haive/worktrees/task'.slice(linked.length + 1));
        await mkdir(join(targetWorkspace, 'private'), { recursive: true });
        await writeFile(join(targetWorkspace, 'private/secret.ts'), 'export const secret = true;');
        await writeFile(join(targetWorkspace, 'composer.json'), '{"name":"private/project"}');
        await writeFile(join(targetWorkspace, '.gitignore'), '/private/\n');
        await rm(join(root, linked), { recursive: true, force: true });
        await symlink(outside, join(root, linked));
        await expect(workflowRagSourceSelectionStep.detect!(ctx)).rejects.toThrow();
        expect(writes).toEqual([]);
        const wa = workspaceAnchor(worktree);
        expect(await readComposerJson(wa.anchor, wa.prefix)).toBeNull();
        expect(await readGitignore(wa.anchor, wa.prefix)).toBeNull();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  it('pre-excludes Drupal/Composer dependencies and generated folders from the worktree', async () => {
    await writeSource('web/core/lib/framework.php');
    await writeSource('web/modules/contrib/plugin/plugin.php');
    await writeSource('web/modules/custom/project/project.php');
    await writeSource('web/themes/custom/project/theme.php');
    await writeSource('third-party/library/library.php');
    await writeSource('generated/output.ts');
    await writeSource('.claude/hooks/hook.ts');
    await writeSource('node_modules/package/index.js');
    await writeSource('package.json', '{"scripts":{"build":"theme-build"}}');
    await writeSource(
      'composer.json',
      JSON.stringify({
        extra: {
          'installer-paths': {
            'web/core': ['type:drupal-core'],
            'web/modules/contrib/{$name}': ['type:drupal-module'],
            'third-party/library/{$name}': ['type:drupal-library'],
          },
        },
      }),
    );
    await writeSource('.gitignore', '/generated/\n');
    await writeSource('old-tree/only-in-root.ts', undefined, root);
    await writeSource('.gitignore', '/web/modules/custom/\n', root);
    await writeSource(
      'composer.json',
      '{"extra":{"installer-paths":{"web/modules/custom/{$name}":["type:drupal-module"]}}}',
      root,
    );
    const detected = await workflowRagSourceSelectionStep.detect!(ctx);
    expect(detected.framework).toBe('drupal');
    expect(detected.defaultExcludeGlobs).toEqual(
      expect.arrayContaining([
        'web/core',
        'web/modules/contrib',
        'third-party/library',
        'generated',
        '.claude',
        'node_modules',
      ]),
    );
    const form = workflowRagSourceSelectionStep.form!(ctx, detected);
    expect(form?.fields[0]).toMatchObject({ type: 'directory-tree', id: 'selectedDirs' });
    expect(form?.autoSubmit).not.toBe(true);
    expect(workflowRagSourceSelectionStep.metadata.autoSubmitDefaults).not.toBe(true);
    const defaults = collectDefaults(detected.tree, detected.defaultExcludeGlobs);
    expect(defaults).toContain('web/modules/custom/project');
    expect(defaults).not.toContain('web/core/lib');
    expect(defaults).not.toContain('old-tree');
    // Save exactly the user's defaults, including the repo-root file leaf.
    await saveScope(detected, defaults);
    const reindex = await ragReindexStep.detect!(ctx);
    expect(reindex.needsScopeSelection).toBe(false);
    const result = await ragReindexStep.apply(ctx, {
      detected: reindex,
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(result.performed).toBe(true);
    const indexedPaths = inserts.map((p) => p[3]);
    expect(indexedPaths).toContain('web/modules/custom/project/project.php');
    expect(indexedPaths).toContain('.haive-data/knowledge_base/architecture.md');
    expect(indexedPaths).not.toContain('web/core/lib/framework.php');
    expect(indexedPaths).not.toContain('web/modules/contrib/plugin/plugin.php');
    expect(indexedPaths).not.toContain('third-party/library/library.php');
    expect(await workflowRagSourceSelectionStep.shouldRun!(ctx)).toBe(true);
  });

  it('prefers a stronger root Laravel match over Node frontend tooling in web/', async () => {
    await writeSource('artisan', '<?php');
    await writeSource('composer.json', '{}');
    await writeSource('app/Service.php');
    await writeSource('routes/web.php');
    await writeSource('storage/logs/debug.php');
    await writeSource('bootstrap/cache/services.php');
    await writeSource('web/package.json', '{}');
    await writeSource('web/node_modules/frontend/index.js');
    const detected = await workflowRagSourceSelectionStep.detect!(ctx);
    expect(detected.framework).toBe('laravel');
    expect(detected.defaultExcludeGlobs).toEqual(
      expect.arrayContaining(['storage', 'bootstrap/cache']),
    );
    const defaults = collectDefaults(detected.tree, detected.defaultExcludeGlobs);
    expect(defaults).toContain('app');
    expect(defaults).toContain('routes');
    expect(defaults).not.toContain('storage/logs');
    expect(defaults).not.toContain('bootstrap/cache');
  });

  it('rebases framework exclusions for a Laravel project inside web/', async () => {
    await writeSource('web/artisan', '<?php');
    await writeSource('web/composer.json', '{}');
    await writeSource('web/app/Service.php');
    await writeSource('web/routes/web.php');
    await writeSource('web/storage/logs/debug.php');
    await writeSource('web/bootstrap/cache/services.php');
    await writeSource('web/.gitignore', '/storage/*.key\n/bootstrap/cache/*\n');
    const detected = await workflowRagSourceSelectionStep.detect!(ctx);
    expect(detected.framework).toBe('laravel');
    expect(detected.defaultExcludeGlobs).toEqual(
      expect.arrayContaining(['web/storage', 'web/bootstrap/cache']),
    );
    const defaults = collectDefaults(detected.tree, detected.defaultExcludeGlobs);
    expect(defaults).toContain('web/app');
    expect(defaults).not.toContain('web/storage/logs');
    expect(defaults).not.toContain('web/bootstrap/cache');
  });

  it('combines root and nested app metadata and rebases each file relative to its own directory', async () => {
    await writeSource('web/artisan', '<?php');
    await writeSource(
      'web/composer.json',
      JSON.stringify({
        extra: {
          'installer-paths': {
            'packages/contrib/{$name}': [],
            'packages/custom/{$name}': [],
            'web/libraries/{$name}': [],
          },
        },
      }),
    );
    await writeSource(
      'composer.json',
      '{"extra":{"installer-paths":{"root-libraries/{$name}":[]}}}',
    );
    await writeSource('.gitignore', '/root-generated/\n');
    await writeSource('web/.gitignore', '/generated/\n');
    for (const path of [
      'web/packages/contrib/plugin.php',
      'web/packages/custom/project.php',
      'web/web/libraries/plugin.php',
      'web/generated/cache.php',
      'root-libraries/plugin.php',
      'root-generated/cache.php',
      'packages/contrib/project.php',
      'generated/project.php',
    ])
      await writeSource(path);
    repo.scopeExcludeGlobs = null;
    const detected = await workflowRagSourceSelectionStep.detect!(ctx);
    expect(detected.framework).toBe('laravel');
    expect(detected.defaultExcludeGlobs).toEqual(
      expect.arrayContaining([
        'web/packages/contrib',
        'web/web/libraries',
        'web/generated',
        'root-libraries',
        'root-generated',
      ]),
    );
    const defaults = collectDefaults(detected.tree, detected.defaultExcludeGlobs);
    expect(defaults).toEqual(
      expect.arrayContaining(['web/packages/custom', 'packages/contrib', 'generated']),
    );
    expect(defaults).not.toContain('web/packages/contrib');
    expect(defaults).not.toContain('web/generated');
    await saveScope(detected, defaults);
    await ragReindexStep.apply(ctx, {
      detected: await ragReindexStep.detect!(ctx),
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    const paths = inserts.map((row) => row[3]);
    expect(paths).toEqual(
      expect.arrayContaining([
        'web/packages/custom/project.php',
        'packages/contrib/project.php',
        'generated/project.php',
      ]),
    );
    expect(paths).not.toContain('web/packages/contrib/plugin.php');
    expect(paths).not.toContain('web/generated/cache.php');
    expect(paths).not.toContain('root-libraries/plugin.php');
  });

  it.each(['root', 'worktree'])(
    'enforces the current saved scope when replaying an older sync form (%s scan)',
    async (scan) => {
      const kbPath = '.haive-data/knowledge_base/architecture.md';
      for (const base of [root, worktree]) {
        await writeSource(kbPath, '# Architecture\n\nProject knowledge.\n', base);
        await writeSource('web/core/library.php', undefined, base);
        await writeSource('web/modules/custom/project/project.php', undefined, base);
      }
      repo.scopeExcludeGlobs = [];
      await ragReindexStep.apply(ctx, {
        detected: await ragReindexStep.detect!(ctx),
        formValues: { runReindex: true },
        iteration: 0,
        previousIterations: [],
      });
      expect(indexedChunks.get('web/core/library.php')!.length).toBeGreaterThan(0);
      const cached = await preRagSyncStep.detect!(ctx);
      expect(cached.codeCollect.exclude).toEqual([]);
      repo.scopeExcludeGlobs = ['web/core'];
      expect((await preRagSyncStep.detect!(ctx)).codeCollect.exclude).toEqual(['web/core']);
      inserts = [];
      if (scan === 'root') {
        await preRagSyncStep.apply(ctx, {
          detected: cached,
          formValues: { runSync: true },
          iteration: 0,
          previousIterations: [],
        });
      } else {
        await runRagIndexSync(ctx, {
          repoPath: worktree,
          prefs: cached.ragToolingPrefs!,
          projectName: cached.projectName,
          ollamaReachable: cached.ollamaReachable,
          codeCollect: cached.codeCollect,
          sweepProtectedPaths: new Set(['web/core/library.php']),
        });
      }
      expect(inserts.map((row) => row[3])).not.toContain('web/core/library.php');
      expect(indexedChunks.get('web/core/library.php')).toEqual([]);
      expect(indexedChunks.get(kbPath)!.length).toBeGreaterThan(0);
      expect(indexedChunks.get('web/modules/custom/project/project.php')!.length).toBeGreaterThan(
        0,
      );
    },
  );

  it('recognizes Drupal 7 without any onboarding detector or Composer manifest', async () => {
    await writeSource('includes/bootstrap.inc', '<?php function bootstrap() {}');
    await writeSource('modules/system/system.module');
    await writeSource('themes/core/theme.php');
    await writeSource('sites/all/modules/custom/project.module');
    await writeSource('sites/all/themes/custom/theme.php');
    const detected = await workflowRagSourceSelectionStep.detect!(ctx);
    expect(detected.framework).toBe('drupal7');
    expect(detected.defaultExcludeGlobs).toEqual(
      expect.arrayContaining(['includes', 'modules', 'themes']),
    );
    const defaults = collectDefaults(detected.tree, detected.defaultExcludeGlobs);
    expect(defaults).toContain('sites/all/modules/custom');
    expect(defaults).not.toContain('modules/system');
  });

  it('honors root-file and custom-folder unticks, keeps knowledge, and sweeps previously indexed libraries', async () => {
    await writeSource('src/app.ts');
    await writeSource('scratch/debug.ts');
    await writeSource('core/library.php');
    await writeSource('modules/contrib/plugin.php');
    const detected = await workflowRagSourceSelectionStep.detect!(ctx);
    // Untick everything except src. Managed knowledge remains indexable.
    const saved = await saveScope(detected, ['src']);
    expect(saved.excludeGlobs).toEqual(expect.arrayContaining(['.', 'scratch', 'core', 'modules']));
    expect(saved.excludeGlobs).not.toContain('.haive-data');
    stalePaths = ['core/library.php', 'scratch/debug.ts'];
    for (const path of stalePaths) {
      indexedChunks.set(path, [
        { section_id: 'legacy', chunk_index: 0, chunk_hash: 'old', content: 'old library code' },
      ]);
    }
    const reindex = await ragReindexStep.detect!(ctx);
    const result = await ragReindexStep.apply(ctx, {
      detected: reindex,
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
    expect(result.deleted).toBe(2);
    expect(deletedPaths).toEqual(stalePaths);
    expect(inserts.map((p) => p[3])).toEqual(
      expect.arrayContaining(['src/app.ts', '.haive-data/knowledge_base/architecture.md']),
    );
    expect(inserts.map((p) => p[3])).not.toContain('app.ts');
    expect(inserts.map((p) => p[3])).not.toContain('scratch/debug.ts');
    expect((await resolveRagSyncPrefs(ctx)).codeCollect.exclude).toEqual(saved.excludeGlobs);
  });

  it('refuses an old cached re-index submission and direct sync before scope selection', async () => {
    repo.scopeExcludeGlobs = [];
    const detected = await ragReindexStep.detect!(ctx);
    repo.scopeExcludeGlobs = null;
    expect(
      (
        await ragReindexStep.apply(ctx, {
          detected,
          formValues: { runReindex: true },
          iteration: 0,
          previousIterations: [],
        })
      ).performed,
    ).toBe(false);
    expect(
      (
        await runRagIndexSync(ctx, {
          repoPath: worktree,
          prefs: detected.ragToolingPrefs!,
          projectName: 'new-app',
          ollamaReachable: true,
          codeCollect: {},
        })
      ).performed,
    ).toBe(false);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });
});

describe('hash vectors written while an embedding endpoint is configured', () => {
  const sync = async () =>
    ragReindexStep.apply(ctx, {
      detected: await ragReindexStep.detect!(ctx),
      formValues: { runReindex: true },
      iteration: 0,
      previousIterations: [],
    });
  const hashes = () =>
    [...indexedChunks.entries()].flatMap(([path, rows]) =>
      rows.map((row) => [path, row.chunk_hash] as const),
    );
  const hashedOnce = (texts: string[]) => ({
    kind: 'hashed' as const,
    embeddings: texts.map(() => [0.3, 0.4]),
  });

  it('leaves a NULL chunk_hash and records degradation, which a sibling batch that embedded does not clear', async () => {
    mocks.embed.mockImplementationOnce(async ({ texts }) => hashedOnce(texts));
    const first = await sync();
    expect(first.inserted).toBeGreaterThanOrEqual(2);
    const nulls = hashes().filter(([, hash]) => hash === null);
    expect(nulls).toHaveLength(1);
    expect(hashes().filter(([, hash]) => hash !== null).length).toBeGreaterThanOrEqual(1);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
    expect(repo.ragEmbedDegradedReason).toEqual(expect.any(String));
    expect(warnings.at(-1)).toContain('RAG embeddings are failing');
  });

  it('records the degradation once, before the first hashed row is upserted, so an aborted run keeps it', async () => {
    mocks.embed.mockImplementation(async ({ texts }) => hashedOnce(texts));
    failInsertAt = 2;
    await expect(sync()).rejects.toThrow('store went away');
    expect(order.slice(0, 2)).toEqual(['degraded', 'insert']);
    expect(order.filter((event) => event === 'degraded')).toHaveLength(1);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('writes the degradation once for a run whose every batch fell back', async () => {
    mocks.embed.mockImplementation(async ({ texts }) => hashedOnce(texts));
    await sync();
    expect(order.filter((event) => event === 'insert').length).toBeGreaterThanOrEqual(2);
    expect(order.filter((event) => event === 'degraded')).toHaveLength(1);
    expect(order[0]).toBe('degraded');
  });

  it('words a fallback-only run as fallback vectors that are still searchable lexically', async () => {
    mocks.embed.mockImplementationOnce(async ({ texts }) => hashedOnce(texts));
    await sync();
    const warning = warnings.at(-1)!;
    expect(warning).toContain('fallback vectors');
    expect(warning).toContain('re-embedded on the next sync');
    expect(warning).not.toContain('not searchable');
    expect(warning).not.toContain('left unindexed');
  });

  it('keeps the strict-failure wording for chunks left unindexed', async () => {
    mocks.embed.mockResolvedValue({ kind: 'failed', reason: 'Ollama is unreachable' });
    await sync();
    const warning = warnings.at(-1)!;
    expect(warning).toContain('were left unindexed rather than stored with meaningless vectors');
    expect(warning).toContain('not searchable yet');
    expect(warning).not.toContain('fallback vectors');
  });

  it('shows both facts when a run skipped some chunks and hashed others', async () => {
    mocks.embed.mockImplementationOnce(async ({ texts }) => hashedOnce(texts));
    mocks.embed.mockResolvedValueOnce({ kind: 'failed', reason: 'Ollama is unreachable' });
    await sync();
    const warning = warnings.at(-1)!;
    expect(warning).toContain('left unindexed');
    expect(warning).toContain('fallback vectors');
  });

  it('re-embeds those rows as updates on the next healthy sync and clears the flag', async () => {
    mocks.embed.mockImplementationOnce(async ({ texts }) => hashedOnce(texts));
    await sync();
    const hashedPath = hashes().find(([, hash]) => hash === null)![0];
    mocks.embed.mockClear();

    const healed = await sync();
    expect(healed.inserted).toBe(0);
    expect(healed.updated).toBeGreaterThanOrEqual(1);
    expect(mocks.embed).toHaveBeenCalledTimes(1);
    expect(mocks.embed.mock.calls[0]![0].texts.join('\n')).toBe(
      indexedChunks
        .get(hashedPath)!
        .map((row) => row.content)
        .join('\n'),
    );
    expect(hashes().every(([, hash]) => hash !== null)).toBe(true);
    expect(repo.ragEmbedDegradedAt).toBeNull();
    expect(warnings.at(-1)).toBeNull();
  });

  it('writes no hashed row when the degradation could not be stored', async () => {
    mocks.embed.mockImplementation(async ({ texts }) => hashedOnce(texts));
    failDegradedWrite = true;
    await expect(sync()).rejects.toThrow('database is down');
    expect(order).not.toContain('insert');
    expect(hashes()).toEqual([]);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });

  it('keeps the flag over a leftover NULL-hash row the run did not re-embed', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    repo.ragEmbedDegradedReason = 'earlier outage';
    leftoverNullHash = true;
    await sync();
    expect(hashes().every(([, hash]) => hash !== null)).toBe(true);
    expect(nullHashProbes).toEqual([
      ['repo-1', 'task'],
      ['repo-1', 'task'],
    ]);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('clears the flag when the store holds no NULL-hash row', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    repo.ragEmbedDegradedReason = 'earlier outage';
    await sync();
    expect(repo.ragEmbedDegradedAt).toBeNull();
    expect(warnings.at(-1)).toBeNull();
  });

  it('keeps the flag when the NULL-hash read fails', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    repo.ragEmbedDegradedReason = 'earlier outage';
    nullHashProbeFails = true;
    await sync();
    expect(nullHashProbes).toHaveLength(2);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('keeps the real hash and records nothing when no endpoint is configured', async () => {
    mocks.embed.mockImplementation(async ({ texts }) => hashedOnce(texts));
    const detected = await ragReindexStep.detect!(ctx);
    await runRagIndexSync(ctx, {
      repoPath: worktree,
      prefs: { ...detected.ragToolingPrefs!, ollamaUrl: null, embeddingModel: null },
      projectName: detected.projectName,
      ollamaReachable: false,
      codeCollect: detected.codeCollect,
    });
    expect(hashes().length).toBeGreaterThanOrEqual(2);
    expect(hashes().every(([, hash]) => typeof hash === 'string')).toBe(true);
    expect(mocks.embed.mock.calls.every(([opts]) => opts.useOllama === false)).toBe(true);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });

  it('writes the same rows as before when embedding works', async () => {
    await sync();
    expect(inserts).toMatchInlineSnapshot(`
      [
        [
          "task-1",
          "repo-1",
          "kb",
          ".haive-data/knowledge_base/architecture.md",
          "architecture",
          0,
          "90e379bc783064249992bd15e1d88b7b4d619a316d4ec7b0172d3c80dfa761ee",
          "[.haive-data/knowledge_base/architecture.md > Architecture]

      # Architecture

      The app stores its documents in PostgreSQL.",
          "[0.1,0.2]",
        ],
        [
          "task-1",
          "repo-1",
          "code",
          "app.ts",
          "function-greeting",
          0,
          "5491d9bce9084323b514db07b16f08617014d6e112abdf32be902b1bc4cdd4fc",
          "[app.ts > function greeting]

      export function greeting() { return "hello"; }",
          "[0.1,0.2]",
        ],
      ]
    `);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });
});

describe('one RAG sync per repository at a time', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };
  const syncOf = async (c: StepContext = ctx) => {
    const detected = await ragReindexStep.detect!(ctx);
    return runRagIndexSync(c, {
      repoPath: root,
      prefs: detected.ragToolingPrefs!,
      projectName: detected.projectName,
      ollamaReachable: false,
      codeCollect: detected.codeCollect,
    });
  };
  const ctxFor = (repositoryId: string | null, extra: Partial<StepContext> = {}) =>
    ({
      ...ctx,
      ...extra,
      db: {
        ...ctx.db,
        query: {
          ...ctx.db.query,
          tasks: { findFirst: async () => ({ repositoryId, executionPath }) },
        },
      },
    }) as unknown as StepContext;
  const gateStore = () => {
    const gate = deferred();
    mocks.ensure.mockImplementationOnce(async () => {
      await gate.promise;
      return { usedPgvector: false, tableName: 'ai_rag_embeddings' };
    });
    return gate;
  };

  it('keeps the second sync of one repository from touching the store until the first released', async () => {
    const gate = gateStore();
    const first = syncOf();
    for (let i = 0; i < 100 && mocks.connect.mock.calls.length < 1; i += 1) await sleep(5);
    const progress: string[] = [];
    const second = syncOf(
      ctxFor('repo-1', { emitProgress: async (m: string) => void progress.push(m) }),
    );
    const refused = /another RAG sync of this repository/i;
    for (let i = 0; i < 400 && !refused.test(progress.join('\n')); i += 1) await sleep(5);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(progress.join('\n')).toMatch(refused);
    gate.resolve();
    await Promise.all([first, second]);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(fakeLock.state.handles.map((h) => h.released)).toEqual([1, 1]);
    expect(fakeLock.state.held.size).toBe(0);
  });

  it('waits for 2 hours at most', async () => {
    await syncOf();
    expect(fakeLock.state.tried).toHaveLength(1);
    expect(fakeLock.state.tried[0]!.repositoryId).toBe('repo-1');
    expect(fakeLock.state.tried[0]!.options?.waitMs).toBe(2 * 60 * 60 * 1000);
  });

  it('does not make a different repository wait', async () => {
    const gate = gateStore();
    const first = syncOf();
    for (let i = 0; i < 100 && mocks.connect.mock.calls.length < 1; i += 1) await sleep(5);
    await syncOf(ctxFor('repo-2'));
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    gate.resolve();
    await first;
  });

  it('fails the step with a clear message past the bound, touching nothing', async () => {
    fakeLock.state.held.add('repo-1');
    fakeLock.state.timeoutNow = true;
    await expect(syncOf()).rejects.toThrow(/another RAG sync of this repository/i);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('ends as cancelled when the task is stopped while it waits', async () => {
    fakeLock.state.held.add('repo-1');
    const controller = new AbortController();
    const waiting = syncOf(ctxFor('repo-1', { signal: controller.signal }));
    const settled = expect(waiting).rejects.toBeInstanceOf(TaskCancelledError);
    await sleep(40);
    controller.abort();
    await settled;
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(fakeLock.state.held.has('repo-1')).toBe(true);
  });

  it('takes no lock when the task has no repository', async () => {
    await expect(syncOf(ctxFor(null))).rejects.toThrow('RAG secret-mask policy has no repository');
    expect(fakeLock.state.tried).toEqual([]);
  });

  it('releases the lock when the sync fails', async () => {
    mocks.connect.mockRejectedValueOnce(new Error('store unreachable'));
    await expect(syncOf()).rejects.toThrow('store unreachable');
    expect(fakeLock.state.handles.map((h) => h.released)).toEqual([1]);
  });

  const syncWorktree = async () => {
    const detected = await ragReindexStep.detect!(ctx);
    return runRagIndexSync(ctx, {
      repoPath: worktree,
      prefs: detected.ragToolingPrefs!,
      projectName: detected.projectName,
      ollamaReachable: false,
      codeCollect: detected.codeCollect,
    });
  };

  it('fails the step and keeps the degraded flag when the lock was lost during the run', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    repo.ragEmbedDegradedReason = 'earlier outage';
    mocks.embed.mockImplementation(async ({ texts }) => {
      fakeLock.state.handles[0]!.lost = true;
      return { kind: 'embedded', embeddings: texts.map(() => [0.1, 0.2]) };
    });
    await expect(syncOf()).rejects.toBeInstanceOf(RagSyncLockLostError);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
    expect(fakeLock.state.handles[0]!.released).toBe(1);
  });

  it('keeps the degraded flag when the lock is lost during the last NULL-hash read', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    repo.ragEmbedDegradedReason = 'earlier outage';
    onNullHashProbe = () => {
      if (nullHashProbes.length === 2) fakeLock.state.handles[0]!.lost = true;
    };
    await expect(syncOf()).rejects.toBeInstanceOf(RagSyncLockLostError);
    expect(nullHashProbes).toHaveLength(2);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
    expect(fakeLock.state.handles[0]!.released).toBe(1);
  });

  it('stops inserting and sweeping once the lock is lost between two files', async () => {
    stalePaths = ['gone.ts'];
    let embedCalls = 0;
    let insertedAtLoss = -1;
    mocks.embed.mockImplementation(async ({ texts }) => {
      embedCalls += 1;
      if (embedCalls === 2) {
        insertedAtLoss = inserts.length;
        fakeLock.state.handles[0]!.lost = true;
      }
      return { kind: 'embedded', embeddings: texts.map(() => [0.1, 0.2]) };
    });
    await expect(syncWorktree()).rejects.toBeInstanceOf(RagSyncLockLostError);
    expect(insertedAtLoss).toBeGreaterThan(0);
    expect(inserts).toHaveLength(insertedAtLoss);
    expect(deletedPaths).not.toContain('gone.ts');
    expect(fakeLock.state.handles[0]!.released).toBe(1);
  });

  it('sends no further statement once the lock is lost between two chunks of one batch', async () => {
    stalePaths = ['gone.ts'];
    await writeFile(
      join(worktree, '.haive-data/knowledge_base/architecture.md'),
      '# Architecture\n\n## Storage\n\nDocuments live in PostgreSQL.\n\n## Queues\n\nJobs run on BullMQ.\n',
    );
    onInsert = () => {
      fakeLock.state.handles[0]!.lost = true;
    };
    await expect(syncWorktree()).rejects.toBeInstanceOf(RagSyncLockLostError);
    expect(inserts).toHaveLength(1);
    expect(deletedPaths).not.toContain('gone.ts');
    expect(fakeLock.state.handles[0]!.released).toBe(1);
  });

  it('runs the three claim statements of a file in one transaction behind a per-path advisory lock', async () => {
    await syncWorktree();
    expect(claimLog.filter((entry) => entry.via === 'direct')).toEqual([]);
    const begins = claimLog.filter((entry) => entry.via === 'begin').length;
    expect(begins).toBeGreaterThan(1);
    const statements = claimLog.filter((entry) => entry.via === 'tx');
    expect(statements).toHaveLength(begins * 4);
    for (let i = 0; i < statements.length; i += 4) {
      const [advisory, collapse, dropExisting, adopt] = statements.slice(i, i + 4);
      expect(advisory!.query).toContain('pg_advisory_xact_lock');
      expect(advisory!.query).toContain("'haive:rag-claim:'");
      const relPath = advisory!.params[0];
      expect(typeof relPath).toBe('string');
      expect(collapse!.query).toMatch(/^DELETE FROM/);
      expect(collapse!.params).toEqual([relPath]);
      expect(dropExisting!.query).toMatch(/^DELETE FROM/);
      expect(dropExisting!.params).toEqual(['repo-1', relPath]);
      expect(adopt!.query).toMatch(/^UPDATE/);
      expect(adopt!.params).toEqual(['repo-1', relPath]);
    }
    const beginIndexes = claimLog.flatMap((entry, i) => (entry.via === 'begin' ? [i] : []));
    for (const at of beginIndexes) expect(claimLog[at + 1]!.via).toBe('tx');
  });

  it('sends none of the claim statements when the lock is lost just before them', async () => {
    const lose = ctx.emitProgress;
    ctx.emitProgress = async (message: string) => {
      if (message.startsWith('Scanning (1/')) fakeLock.state.handles[0]!.lost = true;
      return lose(message);
    };
    await expect(syncWorktree()).rejects.toBeInstanceOf(RagSyncLockLostError);
    expect(claimLog).toEqual([]);
    expect(inserts).toHaveLength(0);
    expect(fakeLock.state.handles[0]!.released).toBe(1);
  });

  it('sends none of the three claim statements when the lock is lost after the advisory-lock statement', async () => {
    const connect = mocks.connect.getMockImplementation()!;
    mocks.connect.mockImplementation(async (...args: unknown[]) => {
      const conn = (await connect(...args)) as {
        pg: { begin: (run: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
      };
      const begin = conn.pg.begin;
      conn.pg.begin = (run) =>
        begin((tx) =>
          run({
            unsafe: async (query: string, params?: unknown[]) => {
              const result = await (
                tx as { unsafe: (q: string, p?: unknown[]) => Promise<unknown> }
              ).unsafe(query, params);
              if (query.includes('pg_advisory_xact_lock')) fakeLock.state.handles[0]!.lost = true;
              return result;
            },
          }),
        );
      return conn;
    });
    await expect(syncWorktree()).rejects.toBeInstanceOf(RagSyncLockLostError);
    expect(claimLog.filter((entry) => entry.via === 'tx')).toHaveLength(1);
    expect(claimLog.filter((entry) => entry.via === 'tx')[0]!.query).toContain(
      'pg_advisory_xact_lock',
    );
    expect(inserts).toHaveLength(0);
    expect(fakeLock.state.handles[0]!.released).toBe(1);
  });

  it('never stops a sync whose lock is still held', async () => {
    stalePaths = ['gone.ts'];
    await syncWorktree();
    expect(fakeLock.state.handles[0]!.lost).toBe(false);
    expect(inserts.length).toBeGreaterThan(1);
    expect(deletedPaths).toContain('gone.ts');
  });

  it('clears the degraded flag as before when the lock is still held at the end', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    repo.ragEmbedDegradedReason = 'earlier outage';
    await syncOf();
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });
});

describe('RAG index sync and the index row limit', () => {
  it('skips a chunk whose path and section name exceed it, and stores the rest', async () => {
    onboarding = { id: 'onboarding-1' };
    repo.source = 'git_https';
    repo.onboardingTooling = { schemaVersion: 1, tooling: { ragMode: 'internal' } };
    const rel = `${Array(8).fill('d'.repeat(255)).join('/')}/${'f'.repeat(252)}.ts`;
    expect(Buffer.byteLength(rel)).toBe(2303);
    const long = `l${'o'.repeat(399)}`;
    const pad = 'const value = 1;\n'.repeat(20);
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(
      join(root, rel),
      `export function ${long}() {\n${pad}}\n\nexport function brief() {\n${pad}}\n`,
    );
    const connect = mocks.connect.getMockImplementation()!;
    mocks.connect.mockImplementation(async () => {
      const made = await connect();
      const unsafe = made.pg.unsafe;
      made.pg.unsafe = async (query: string, params: unknown[] = []) => {
        if (
          query.includes('INSERT INTO') &&
          Buffer.byteLength(params[3] as string) + Buffer.byteLength(params[4] as string) > 2665
        )
          throw Object.assign(new Error('index row size exceeds'), { code: '54000' });
        return unsafe(query, params);
      };
      return made;
    });
    const warn = vi.fn();
    ctx.logger.warn = warn;
    await preRagSyncStep.apply(ctx, {
      detected: await preRagSyncStep.detect!(ctx),
      formValues: { runSync: true },
      iteration: 0,
      previousIterations: [],
    });
    const stored = inserts.filter((row) => row[3] === rel).map((row) => String(row[4]));
    expect(stored.some((id) => id.includes('brief'))).toBe(true);
    expect(stored.some((id) => id.includes(long))).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ file: rel, skipped: 1 }),
      expect.stringContaining('RAG index row limit'),
    );
  });
});
