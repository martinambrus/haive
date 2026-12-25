import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { schema } from '@haive/database';
import { RagSyncLockLostError } from '@haive/shared/rag';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskCancelledError, type StepContext } from '../src/step-engine/step-definition.js';
import type { createFakeRagLock } from './rag-lock-fake.js';

const lockFake = vi.hoisted(() => ({ value: undefined as unknown }));
const mocks = vi.hoisted(() => ({
  connects: 0,
  gate: null as Promise<void> | null,
  taskRepositoryId: 'repo-1' as string | null,
  strict: true,
  embedFails: false,
  ollamaEmbed: vi.fn(async (_url: string, _model: string, texts: string[]) => {
    if (mocks.embedFails) throw new Error('connection refused');
    return texts.map(() => [0.1, 0.2]);
  }),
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
    ollamaEmbed: mocks.ollamaEmbed,
    resolveEmbedBudget: async () => ({
      embedTimeoutMs: 1000,
      queryTimeoutMs: 1000,
      warmupTimeoutMs: 1000,
      batchSize: 8,
      strict: mocks.strict,
    }),
  };
});
vi.mock('../src/redis.js', async (original) => ({
  ...(await original<object>()),
  getRedis: () => ({}),
}));
vi.mock('../src/step-engine/steps/onboarding/_rag-connection.js', async (original) => ({
  ...(await original<object>()),
  resolveRagConnection: async () => {
    mocks.connects += 1;
    return conn;
  },
  ensureRagSchema: async () => {
    await mocks.gate;
    return { usedPgvector: false, tableName: 'ai_rag_embeddings' };
  },
}));
vi.mock('../src/step-engine/steps/onboarding/_rag-embed.js', async (original) => ({
  ...(await original<object>()),
  warmOllamaModel: async () => false,
}));

const { ragPopulateStep, RagEmbedFailureError, SecretMaskError } =
  await import('../src/step-engine/steps/onboarding/10-rag-populate.js').then(async (m) => ({
    ragPopulateStep: m.ragPopulateStep,
    SecretMaskError: (await import('../src/queues/cli-exec/secret-mask.js')).SecretMaskError,
    RagEmbedFailureError: (await import('../src/step-engine/steps/_rag-embed-health.js'))
      .RagEmbedFailureError,
  }));

const fakeLock = lockFake.value as ReturnType<typeof createFakeRagLock>;
const KB = '.haive-data/knowledge_base/architecture.md';
let root: string;
let rows: Map<string, { hash: string | null; params: unknown[] }>;
let order: string[];
let failInsertAt: number | null;
let failDegradedWrite: boolean;
let leftoverNullHash: boolean;
let nullHashProbeFails: boolean;
let onNullHashProbe: (() => void) | null;
let nullHashProbes: unknown[][];
let warnings: Array<string | null>;
let repo: Record<string, unknown>;
let conn: unknown;
let ctx: StepContext;

const detected = (over: Record<string, unknown> = {}) => ({
  kbFiles: [{ relPath: KB, sizeBytes: 60 }],
  codeFiles: [],
  ollamaReachable: false,
  ollamaUrl: 'http://ollama:11434' as string | null,
  embeddingModel: 'qwen3-embedding:4b' as string | null,
  embeddingDimensions: 2,
  ragMode: 'internal' as const,
  ragConnectionString: null,
  projectName: 'p',
  ...over,
});

const populate = (d: ReturnType<typeof detected>) =>
  ragPopulateStep.apply(ctx, {
    detected: d,
    formValues: { populateMode: 'incremental' },
    iteration: 0,
    previousIterations: [],
  });

beforeEach(async () => {
  vi.clearAllMocks();
  fakeLock.reset();
  mocks.connects = 0;
  mocks.gate = null;
  mocks.taskRepositoryId = 'repo-1';
  mocks.strict = true;
  mocks.embedFails = false;
  root = await mkdtemp(join(tmpdir(), 'haive-rag-populate-'));
  await mkdir(join(root, '.haive-data/knowledge_base'), { recursive: true });
  await writeFile(
    join(root, KB),
    '# Architecture\n\nThe app stores its documents in PostgreSQL.\n',
  );
  rows = new Map();
  order = [];
  failInsertAt = null;
  failDegradedWrite = false;
  leftoverNullHash = false;
  nullHashProbeFails = false;
  onNullHashProbe = null;
  nullHashProbes = [];
  warnings = [];
  repo = { ragEmbedDegradedAt: null, ragEmbedDegradedReason: null, ragEmbedLexicalOnly: false };
  conn = {
    close: async () => {},
    pg: {
      unsafe: async (query: string, params: unknown[] = []) => {
        if (query.includes('INSERT INTO')) {
          order.push('insert');
          if (failInsertAt !== null && order.filter((e) => e === 'insert').length === failInsertAt)
            throw new Error('store went away');
          rows.set(JSON.stringify([params[3], params[4], params[5]]), {
            hash: params[6] as string | null,
            params,
          });
        }
        if (query.startsWith('SELECT DISTINCT source_path'))
          return [...new Set([...rows.values()].map((r) => r.params[3]))].map((p) => ({
            source_path: p,
          }));
        if (query.includes('source_path = $2') && query.startsWith('DELETE')) {
          order.push('delete-denied');
          let count = 0;
          for (const [key, r] of rows)
            if (r.params[3] === params[1]) {
              rows.delete(key);
              count += 1;
            }
          return Object.assign([], { count });
        }
        if (query.includes('chunk_hash IS NULL') && query.startsWith('SELECT')) {
          nullHashProbes.push(params);
          onNullHashProbe?.();
          if (nullHashProbeFails) throw new Error('store read failed');
          const stored = [...rows.values()].some((r) => r.hash === null);
          return leftoverNullHash || stored ? [{ found: 1 }] : [];
        }
        if (
          query.startsWith('DELETE') &&
          query.includes('(source_path, section_id, chunk_index) IN')
        ) {
          let count = 0;
          for (let i = 1; i + 2 < params.length; i += 3) {
            if (rows.delete(JSON.stringify([params[i], params[i + 1], params[i + 2]]))) count += 1;
          }
          return Object.assign([], { count });
        }
        if (query.includes('SELECT source_path, section_id, chunk_index, chunk_hash'))
          return [...rows.values()].map((r) => ({
            source_path: r.params[3],
            section_id: r.params[4],
            chunk_index: r.params[5],
            chunk_hash: r.hash,
          }));
        return Object.assign([], { count: 0 });
      },
    },
  };
  ctx = {
    db: {
      query: {
        tasks: { findFirst: async () => ({ repositoryId: mocks.taskRepositoryId }) },
        repositories: { findFirst: async () => repo },
      },
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            const updated = (async () => {
              if (table === schema.taskSteps && 'warningMessage' in values)
                warnings.push(values.warningMessage as string | null);
              if (failDegradedWrite && table === schema.repositories && values.ragEmbedDegradedAt)
                throw new Error('database is down');
              if (table === schema.repositories && 'ragEmbedDegradedAt' in values)
                order.push('degraded');
              if (table === schema.repositories) Object.assign(repo, values);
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
    },
    taskId: 'task-1',
    taskStepId: 'step-1',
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

const storedHashes = () => [...rows.values()].map((r) => r.hash);

describe('onboarding populate with an embedding endpoint configured', () => {
  it('attempts to embed when the probe failed, and under strict mode fails the step', async () => {
    mocks.embedFails = true;
    await expect(populate(detected({ ollamaReachable: false }))).rejects.toBeInstanceOf(
      RagEmbedFailureError,
    );
    expect(mocks.ollamaEmbed).toHaveBeenCalled();
    expect(rows.size).toBe(0);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('hashes and passes when no endpoint is configured, with real hashes and no degradation', async () => {
    const result = await populate(
      detected({ ollamaUrl: null, embeddingModel: null, ollamaReachable: false }),
    );
    expect(result.usedOllama).toBe(false);
    expect(mocks.ollamaEmbed).not.toHaveBeenCalled();
    expect(rows.size).toBeGreaterThan(0);
    expect(storedHashes().every((h) => typeof h === 'string')).toBe(true);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });

  it('leaves a NULL chunk_hash and degradation when strict is off and the embed fails', async () => {
    mocks.strict = false;
    mocks.embedFails = true;
    await populate(detected({ ollamaReachable: true }));
    expect(rows.size).toBeGreaterThan(0);
    expect(storedHashes().every((h) => h === null)).toBe(true);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);

    mocks.embedFails = false;
    mocks.ollamaEmbed.mockClear();
    const healed = await populate(detected({ ollamaReachable: true }));
    expect(mocks.ollamaEmbed).toHaveBeenCalled();
    expect(healed.chunksEmbedded).toBe(rows.size);
    expect(storedHashes().every((h) => typeof h === 'string')).toBe(true);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });

  it('records the degradation once, before the first hashed row is upserted, so an aborted run keeps it', async () => {
    mocks.strict = false;
    mocks.embedFails = true;
    const other = '.haive-data/knowledge_base/other.md';
    await writeFile(join(root, other), '# Other\n\nA second document about queues.\n');
    failInsertAt = 2;
    await expect(
      populate(
        detected({
          ollamaReachable: true,
          kbFiles: [
            { relPath: KB, sizeBytes: 60 },
            { relPath: other, sizeBytes: 40 },
          ],
        }),
      ),
    ).rejects.toThrow('store went away');
    expect(order.slice(0, 2)).toEqual(['degraded', 'insert']);
    expect(order.filter((event) => event === 'degraded')).toHaveLength(1);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('writes no hashed row when the degradation could not be stored', async () => {
    mocks.strict = false;
    mocks.embedFails = true;
    failDegradedWrite = true;
    await expect(populate(detected({ ollamaReachable: true }))).rejects.toThrow('database is down');
    expect(order).not.toContain('insert');
    expect(rows.size).toBe(0);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });

  it('keeps the flag over a leftover NULL-hash row the run did not re-embed', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    leftoverNullHash = true;
    await populate(detected({ ollamaReachable: true }));
    expect(storedHashes().every((h) => typeof h === 'string')).toBe(true);
    expect(nullHashProbes).toEqual([
      ['repo-1', 'task'],
      ['repo-1', 'task'],
    ]);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('fails the step, keeping the flag and writing nothing, when the sync lock was already lost', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    fakeLock.state.loseOnTake = true;
    await expect(populate(detected({ ollamaReachable: true }))).rejects.toBeInstanceOf(
      RagSyncLockLostError,
    );
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
    expect(order).not.toContain('insert');
  });

  it('keeps the flag when the sync lock is lost during the last NULL-hash read', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    onNullHashProbe = () => {
      if (nullHashProbes.length === 2) fakeLock.state.handles[0]!.lost = true;
    };
    await expect(populate(detected({ ollamaReachable: true }))).rejects.toBeInstanceOf(
      RagSyncLockLostError,
    );
    expect(nullHashProbes).toHaveLength(2);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('stops inserting once the lock is lost between two files', async () => {
    const other = '.haive-data/knowledge_base/other.md';
    await writeFile(join(root, other), '# Other\n\nA second document about queues.\n');
    const pg = (conn as { pg: { unsafe: (q: string, p?: unknown[]) => Promise<unknown> } }).pg;
    const unsafe = pg.unsafe;
    pg.unsafe = async (query, params) => {
      const result = await unsafe(query, params);
      if (query.includes('INSERT INTO')) fakeLock.state.handles[0]!.lost = true;
      return result;
    };
    await expect(
      populate(
        detected({
          ollamaReachable: true,
          kbFiles: [
            { relPath: KB, sizeBytes: 60 },
            { relPath: other, sizeBytes: 40 },
          ],
        }),
      ),
    ).rejects.toBeInstanceOf(RagSyncLockLostError);
    expect(order.filter((event) => event === 'insert')).toHaveLength(1);
    expect(fakeLock.state.handles[0]!.released).toBe(1);
  });

  it('sends no further statement once the lock is lost between two chunks of one file', async () => {
    await writeFile(
      join(root, KB),
      '# Architecture\n\n## Storage\n\nDocuments live in PostgreSQL.\n\n## Queues\n\nJobs run on BullMQ.\n',
    );
    const pg = (conn as { pg: { unsafe: (q: string, p?: unknown[]) => Promise<unknown> } }).pg;
    const unsafe = pg.unsafe;
    const afterLoss: string[] = [];
    pg.unsafe = async (query, params) => {
      if (fakeLock.state.handles[0]!.lost) afterLoss.push(query);
      const result = await unsafe(query, params);
      if (query.includes('INSERT INTO')) fakeLock.state.handles[0]!.lost = true;
      return result;
    };
    await expect(populate(detected({ ollamaReachable: true }))).rejects.toBeInstanceOf(
      RagSyncLockLostError,
    );
    expect(order.filter((event) => event === 'insert')).toHaveLength(1);
    expect(afterLoss).toEqual([]);
  });

  it('never stops a populate whose lock is still held', async () => {
    const other = '.haive-data/knowledge_base/other.md';
    await writeFile(join(root, other), '# Other\n\nA second document about queues.\n');
    await populate(
      detected({
        ollamaReachable: true,
        kbFiles: [
          { relPath: KB, sizeBytes: 60 },
          { relPath: other, sizeBytes: 40 },
        ],
      }),
    );
    expect(fakeLock.state.handles[0]!.lost).toBe(false);
    expect(order.filter((event) => event === 'insert')).toHaveLength(2);
  });

  it('clears the flag when the store holds no NULL-hash row', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    await populate(detected({ ollamaReachable: true }));
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });

  it('keeps the flag when the run embedded nothing for real', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    await populate(detected({ ollamaReachable: true, kbFiles: [] }));
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('keeps the flag when the NULL-hash read fails', async () => {
    repo.ragEmbedDegradedAt = new Date(0);
    nullHashProbeFails = true;
    await populate(detected({ ollamaReachable: true }));
    expect(nullHashProbes).toHaveLength(2);
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('words a fallback-only run as fallback vectors, not as unsearchable chunks', async () => {
    mocks.strict = false;
    mocks.embedFails = true;
    await populate(detected({ ollamaReachable: true }));
    const warning = warnings.at(-1)!;
    expect(warning).toContain('fallback vectors');
    expect(warning).toContain('re-embedded on the next sync');
    expect(warning).not.toContain('not searchable');
  });

  describe('the first banner of a run on a degraded repository', () => {
    it('words rows awaiting re-embed as searchable by words, not as unsearchable', async () => {
      repo.ragEmbedDegradedAt = new Date(0);
      repo.ragEmbedDegradedReason = 'Ollama is unreachable';
      leftoverNullHash = true;
      await populate(detected({ ollamaReachable: true }));
      expect(warnings[0]).toContain('fallback vectors');
      expect(warnings[0]).toContain('re-embedded on the next sync');
      expect(warnings[0]).not.toContain('not searchable');
    });

    it('keeps the unindexed wording when no row awaits re-embed', async () => {
      repo.ragEmbedDegradedAt = new Date(0);
      repo.ragEmbedDegradedReason = 'Ollama is unreachable';
      await populate(detected({ ollamaReachable: true }));
      expect(warnings[0]).toContain('not searchable yet');
      expect(warnings[0]).not.toContain('fallback vectors');
    });

    it('keeps the unindexed wording when the read fails', async () => {
      repo.ragEmbedDegradedAt = new Date(0);
      nullHashProbeFails = true;
      await populate(detected({ ollamaReachable: true }));
      expect(warnings[0]).toContain('not searchable yet');
    });

    it('reads the store once for the first banner, besides the read that ends the run', async () => {
      repo.ragEmbedDegradedAt = new Date(0);
      await populate(detected({ ollamaReachable: true }));
      expect(nullHashProbes).toHaveLength(2);
    });

    it('never reads the store for a healthy repository', async () => {
      await populate(detected({ ollamaReachable: true }));
      expect(nullHashProbes).toEqual([]);
    });
  });

  it('keeps the strict-failure wording when the step fails', async () => {
    mocks.embedFails = true;
    await expect(populate(detected({ ollamaReachable: false }))).rejects.toBeInstanceOf(
      RagEmbedFailureError,
    );
    const warning = warnings.at(-1)!;
    expect(warning).toContain('Chunks left unindexed by the failure are not searchable yet');
    expect(warning).not.toContain('fallback vectors');
  });

  it('keeps a degradation recorded earlier when this run wrote hash vectors', async () => {
    mocks.strict = false;
    mocks.embedFails = true;
    repo.ragEmbedDegradedAt = new Date(0);
    await populate(detected({ ollamaReachable: true }));
    expect(repo.ragEmbedDegradedAt).toBeInstanceOf(Date);
  });

  it('writes the same rows as before when embedding works', async () => {
    await populate(detected({ ollamaReachable: true }));
    expect([...rows.values()].map((r) => r.params)).toMatchInlineSnapshot(`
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
      ]
    `);
    expect(repo.ragEmbedDegradedAt).toBeNull();
  });
});

describe('onboarding populate holds the repository RAG lock', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('keeps a second populate of one repository off the store until the first released', async () => {
    let open!: () => void;
    mocks.gate = new Promise<void>((resolve) => (open = resolve));
    const first = populate(detected());
    for (let i = 0; i < 100 && mocks.connects < 1; i += 1) await sleep(5);
    const progress: string[] = [];
    const second = ragPopulateStep.apply(
      { ...ctx, emitProgress: async (m: string) => void progress.push(m) } as StepContext,
      {
        detected: detected(),
        formValues: { populateMode: 'incremental' },
        iteration: 0,
        previousIterations: [],
      },
    );
    await sleep(150);
    expect(mocks.connects).toBe(1);
    expect(progress.join('\n')).toMatch(/another RAG sync of this repository/i);
    mocks.gate = null;
    open();
    await Promise.all([first, second]);
    expect(mocks.connects).toBe(2);
    expect(fakeLock.state.handles.map((h) => h.released)).toEqual([1, 1]);
    expect(fakeLock.state.tried[0]!.options?.waitMs).toBe(2 * 60 * 60 * 1000);
  });

  it('fails with a clear message past the bound, before connecting', async () => {
    fakeLock.state.held.add('repo-1');
    fakeLock.state.timeoutNow = true;
    await expect(populate(detected())).rejects.toThrow(/another RAG sync of this repository/i);
    expect(mocks.connects).toBe(0);
  });

  it('ends as cancelled when the task is stopped while it waits', async () => {
    fakeLock.state.held.add('repo-1');
    const controller = new AbortController();
    const waiting = ragPopulateStep.apply({ ...ctx, signal: controller.signal } as StepContext, {
      detected: detected(),
      formValues: { populateMode: 'incremental' },
      iteration: 0,
      previousIterations: [],
    });
    const settled = expect(waiting).rejects.toBeInstanceOf(TaskCancelledError);
    await sleep(40);
    controller.abort();
    await settled;
    expect(mocks.connects).toBe(0);
  });

  it('releases the lock when the populate fails', async () => {
    mocks.embedFails = true;
    await expect(populate(detected({ ollamaReachable: false }))).rejects.toBeInstanceOf(
      RagEmbedFailureError,
    );
    expect(fakeLock.state.handles.map((h) => h.released)).toEqual([1]);
  });

  it('takes no lock when the task has no repository', async () => {
    mocks.taskRepositoryId = null;
    await populate(detected());
    expect(fakeLock.state.tried).toEqual([]);
  });

  it('takes no lock when the mode is none', async () => {
    await populate(detected({ ragMode: 'none' as never }));
    expect(fakeLock.state.tried).toEqual([]);
  });
});

describe('onboarding populate applies the repository secret-mask policy', () => {
  const SETTINGS = 'sites/default/settings.php';
  const SECRETS = 'src/secrets.ts';
  const OK = 'src/ok.ts';
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  const writeCode = async (rel: string, text: string) => {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), text);
  };
  const withCode = (rels: string[]) =>
    detected({
      kbFiles: [],
      codeFiles: rels.map((relPath) => ({ relPath, sizeBytes: 40 })),
      ollamaReachable: true,
    });
  const storedPaths = () => [...rows.values()].map((r) => r.params[3]);

  beforeEach(async () => {
    git('init', '-q');
    git('config', 'gc.auto', '0');
    const filler = '// '.concat('configuration notes for this module. '.repeat(6), '\n');
    await writeCode(SETTINGS, `<?php\n${filler}$databases = ["pass" => "hunter2"];\n`);
    await writeCode(SECRETS, `${filler}export const token = "abc123";\n`);
    await writeCode(OK, `${filler}export const ok = 1;\n`);
  });

  it('indexes neither an untracked settings.php nor secrets.ts, but an ordinary file', async () => {
    await populate(withCode([SETTINGS, SECRETS, OK]));
    expect(storedPaths()).toEqual([OK]);
    const embedded = mocks.ollamaEmbed.mock.calls.flatMap((c) => c[2]).join('\n');
    expect(embedded).not.toContain('hunter2');
    expect(embedded).not.toContain('abc123');
  });

  it('indexes a settings.php that git tracks', async () => {
    git('add', SETTINGS);
    await populate(withCode([SETTINGS, SECRETS, OK]));
    expect(storedPaths().sort()).toEqual([OK, SETTINGS].sort());
  });

  it('deletes a stored row of a now-denied path before embedding, even when the embed fails', async () => {
    rows.set(JSON.stringify([SETTINGS, 's', 0]), {
      hash: 'h',
      params: ['t', 'repo-1', 'code', SETTINGS, 's', 0, 'h', 'x', '[0.1]'],
    });
    mocks.embedFails = true;
    await expect(populate(withCode([OK]))).rejects.toBeInstanceOf(RagEmbedFailureError);
    expect(order).toContain('delete-denied');
    expect(storedPaths()).toEqual([]);
  });

  it('counts the purged rows as deleted', async () => {
    rows.set(JSON.stringify([SETTINGS, 's', 0]), {
      hash: 'h',
      params: ['t', 'repo-1', 'code', SETTINGS, 's', 0, 'h', 'x', '[0.1]'],
    });
    const result = await populate(withCode([OK]));
    expect(result.chunksDeleted).toBe(1);
    expect(storedPaths()).toEqual([OK]);
  });

  it('adds the purged rows to the stale rows it deletes', async () => {
    rows.set(JSON.stringify([SETTINGS, 's', 0]), {
      hash: 'h',
      params: ['t', 'repo-1', 'code', SETTINGS, 's', 0, 'h', 'x', '[0.1]'],
    });
    rows.set(JSON.stringify(['src/gone.ts', 's', 0]), {
      hash: 'h',
      params: ['t', 'repo-1', 'code', 'src/gone.ts', 's', 0, 'h', 'x', '[0.1]'],
    });
    const result = await populate(withCode([OK]));
    expect(result.chunksDeleted).toBe(2);
    expect(storedPaths()).toEqual([OK]);
  });

  it('throws SecretMaskError and writes nothing when the task row is missing', async () => {
    (ctx.db.query.tasks as { findFirst: () => Promise<undefined> }).findFirst = async () =>
      undefined;
    await expect(populate(withCode([SETTINGS, OK]))).rejects.toBeInstanceOf(SecretMaskError);
    expect(mocks.connects).toBe(0);
    expect(rows.size).toBe(0);
  });

  it('applies the default deny globs to a task with no repository', async () => {
    mocks.taskRepositoryId = null;
    await populate(withCode([SETTINGS, SECRETS, OK]));
    expect(storedPaths()).toEqual([OK]);
  });

  it('throws SecretMaskError and writes nothing when the policy cannot be resolved', async () => {
    (ctx.db.query.repositories as { findFirst: () => Promise<undefined> }).findFirst = async () =>
      undefined;
    await expect(populate(withCode([OK]))).rejects.toBeInstanceOf(SecretMaskError);
    expect(mocks.connects).toBe(0);
    expect(order).toEqual([]);
    expect(rows.size).toBe(0);
  });
});

describe('onboarding populate per-file budgets', () => {
  const OWN = 'sites/all/modules/activit/';
  const fns = (count: number, pad = 0) =>
    Array.from(
      { length: count },
      (_, i) => `export function fn${i}() { return '${'p'.repeat(pad)}${i}'; }\n`,
    ).join('\n');
  const sections = (count: number) =>
    Array.from({ length: count }, (_, i) => `# Section ${i}\n\nBody of section ${i}.\n`).join('\n');
  const put = async (rel: string, body: string) => {
    await mkdir(join(root, dirname(rel)), { recursive: true });
    await writeFile(join(root, rel), body);
  };
  const rowsOf = (rel: string) => [...rows.values()].filter((r) => r.params[3] === rel).length;
  const run = (over: { code?: string[]; kb?: string[]; ownPaths?: string[] }) =>
    populate(
      detected({
        kbFiles: (over.kb ?? []).map((relPath) => ({ relPath, sizeBytes: 0 })),
        codeFiles: (over.code ?? []).map((relPath) => ({ relPath, sizeBytes: 0 })),
        ownPaths: over.ownPaths ?? [OWN],
      }),
    );

  it('indexes every chunk of an own-path code file over the chunk budget', async () => {
    await put(`${OWN}big.ts`, fns(150));
    await run({ code: [`${OWN}big.ts`] });
    expect(rowsOf(`${OWN}big.ts`)).toBe(150);
  });

  it('indexes an own-path code file of about 600 KB', async () => {
    await put(`${OWN}wide.ts`, fns(5500, 70));
    await run({ code: [`${OWN}wide.ts`] });
    expect(rowsOf(`${OWN}wide.ts`)).toBe(5500);
  });

  it('keeps the chunk budget for code outside the own paths', async () => {
    await put('sites/all/modules/views/big.ts', fns(150));
    await run({ code: ['sites/all/modules/views/big.ts'] });
    expect(rowsOf('sites/all/modules/views/big.ts')).toBe(80);
  });

  it('keeps skipping code outside the own paths over 512 KB', async () => {
    await put('sites/all/modules/views/wide.ts', fns(5500, 70));
    await run({ code: ['sites/all/modules/views/wide.ts'] });
    expect(rowsOf('sites/all/modules/views/wide.ts')).toBe(0);
  });

  it('skips an own-path file over 2 MB and reports that limit', async () => {
    const warn = vi.fn();
    ctx.logger.warn = warn;
    await put(`${OWN}gen.ts`, `// ${'g'.repeat(2_000_100)}\n`);
    await run({ code: [`${OWN}gen.ts`] });
    expect(rowsOf(`${OWN}gen.ts`)).toBe(0);
    expect(
      warn.mock.calls.some(([bindings]) => (bindings as { max?: number }).max === 2_000_000),
    ).toBe(true);
  });

  it('indexes every chunk of a knowledge base file over the chunk budget', async () => {
    const kb = '.haive-data/knowledge_base/big.md';
    await put(kb, sections(150));
    await run({ kb: [kb], ownPaths: [] });
    expect(rowsOf(kb)).toBe(150);
  });
});

it('fix2 L4 preserves the repository owner gateway path in the population form status', async () => {
  const target = 'https://gateway.example/ollama';
  const form = await ragPopulateStep.form!(
    ctx,
    detected({ ollamaUrl: target, ollamaReachable: true }),
  );
  expect(form?.description).toContain(`Ollama: reachable at ${target}`);
});

describe('onboarding populate and the index row limit', () => {
  it('skips a chunk whose path and section name exceed it, and stores the rest', async () => {
    const rel = `${Array(8).fill('d'.repeat(255)).join('/')}/${'f'.repeat(252)}.ts`;
    expect(Buffer.byteLength(rel)).toBe(2303);
    const long = `l${'o'.repeat(399)}`;
    const pad = 'const value = 1;\n'.repeat(20);
    await mkdir(join(root, dirname(rel)), { recursive: true });
    await writeFile(
      join(root, rel),
      `export function ${long}() {\n${pad}}\n\nexport function brief() {\n${pad}}\n`,
    );
    const pg = (conn as { pg: { unsafe: (q: string, p?: unknown[]) => Promise<unknown> } }).pg;
    const unsafe = pg.unsafe;
    pg.unsafe = async (query, params = []) => {
      if (
        query.includes('INSERT INTO') &&
        Buffer.byteLength(params[3] as string) + Buffer.byteLength(params[4] as string) > 2665
      )
        throw Object.assign(new Error('index row size exceeds'), { code: '54000' });
      return unsafe(query, params);
    };
    const warn = vi.fn();
    ctx.logger.warn = warn;
    await populate(detected({ kbFiles: [], codeFiles: [{ relPath: rel, sizeBytes: 0 }] }));
    const stored = [...rows.values()].map((r) => String(r.params[4]));
    expect(stored.some((id) => id.includes('brief'))).toBe(true);
    expect(stored.some((id) => id.includes(long))).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ file: rel, skipped: 1 }),
      expect.stringContaining('RAG index row limit'),
    );
  });
});
