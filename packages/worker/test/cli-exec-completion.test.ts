import * as inbox from '../src/step-engine/claim-inbox.js';
import * as taskQueue from '../src/queues/task-queue.js';
import {
  CommittedSnapshotError,
  isCommittedSnapshotFailure,
} from '../src/repo/committed-snapshot.js';
import { KB_DIR, LEARNINGS_DIR } from '@haive/shared/knowledge-paths';
import { measureKnowledgeRun } from '../src/queues/cli-exec/knowledge-run.js';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import {
  configService,
  CONFIG_KEYS,
  envelopeEncrypt,
  secretsService,
  type CliExecJobPayload,
} from '@haive/shared';

import * as museAdmission from '../src/orchestrator/muse-code-availability.js';

const stubs = vi.hoisted(() => ({
  ensure: vi.fn(),
  presence: vi.fn(),
  classify: vi.fn(),
  restore: vi.fn(),
  scoreHouseRules: vi.fn((..._args: unknown[]): Promise<void> | undefined => undefined),
  executeByKind: vi.fn(),
  boundaryError: null as Error | null,
  resumeStepIfLinked: vi.fn(async () => {}),
  markCliParkBegin: vi.fn(async (..._args: unknown[]) => {}),
  recordLedgerEntry: vi.fn(async (..._args: unknown[]) => {}),
  cleanupScratch: vi.fn(async (..._args: unknown[]) => false),
  resolveGitEnv: vi.fn(async (..._args: unknown[]) => ({})),
  publishCliExit: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock('../src/step-engine/steps/workflow/_app-runtime.js', async (original) => ({
  ...(await original<object>()),
  classifyRuntime: stubs.classify,
  ensureDdevWithProgress: stubs.ensure,
}));

vi.mock('../src/sandbox/runner-probe.js', async (original) => ({
  ...(await original<object>()),
  findTaskRunner: stubs.presence,
}));
vi.mock('../src/sandbox/ddev-runner.js', async (original) => ({
  ...(await original<object>()),
  restoreExistingDdevDatabase: stubs.restore,
}));

vi.mock('../src/repo/scratch-workspace.js', async (original) => ({
  ...(await original<object>()),
  cleanupTaskScratchWorkspace: stubs.cleanupScratch,
}));

// Inject at the anchor open: fs-safe reaches this before any leaf lstat.
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: (...args: Parameters<typeof real.open>) => {
      if (stubs.boundaryError && String(args[0]) === BOUNDARY_ANCHOR) {
        throw stubs.boundaryError;
      }
      return real.open(...args);
    },
  };
});

vi.mock('../src/cli-adapters/codex-app-server-verdict.js', async (original) => ({
  ...(await original<object>()),
  recordCodexAppServerRuntimeFailure: async () => {},
}));
vi.mock('../src/orchestrator/house-rules-similarity.js', () => ({
  scoreHouseRulesInBackground: stubs.scoreHouseRules,
}));
vi.mock('../src/queues/cli-exec/exec-core.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  executeByKind: stubs.executeByKind,
}));
vi.mock('../src/queues/cli-exec/resolvers.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resumeStepIfLinked: stubs.resumeStepIfLinked,
  resolveProviderNameForPayload: async () => 'claude-code',
}));
vi.mock('../src/queues/cli-stream-publisher.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  publishCliExit: stubs.publishCliExit,
}));
vi.mock('../src/queues/cli-park-timing.js', () => ({
  foldCliParkOnResume: async () => {},
  markCliParkBegin: stubs.markCliParkBegin,
}));
vi.mock('../src/queues/cli-exec/invocation-cost.js', () => ({
  resolveInvocationCost: async () => null,
}));
vi.mock('../src/secrets/user-git-identity.js', () => ({ resolveGitEnv: stubs.resolveGitEnv }));
vi.mock('../src/step-engine/task-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordLedgerEntry: stubs.recordLedgerEntry,
}));

import { DdevSnapshotRestoreError } from '../src/sandbox/ddev-runner.js';
import * as runners from '../src/sandbox/runner-activity.js';
import { log } from '../src/queues/cli-exec/_shared.js';
import { handleCliExecJob } from '../src/queues/cli-exec/handlers.js';
import { repoGitDataBoundary } from '../src/queues/cli-exec/gitfile-mask.js';
import { WORKER_REPO_STORAGE_ROOT } from '../src/repo/worktree-git-boundary.js';
import { CliLoginRequiredError } from '../src/queues/cli-exec/_shared.js';
import { codexAppServerFallbackWarning } from '../src/cli-adapters/codex-app-server-verdict.js';
import { applyWarningPatch } from './support/step-warning-patch.js';
import { codeLine } from '../src/step-engine/markdown-literal.js';

function tableNameOf(table: unknown): string {
  const sym = Object.getOwnPropertySymbols(table as object).find(
    (s) => s.description === 'drizzle:Name',
  );
  return sym ? String((table as Record<symbol, unknown>)[sym]) : '';
}

/** Every value a drizzle condition binds, flattened. */
function conditionValues(node: unknown, acc: unknown[] = []): unknown[] {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const n of node) conditionValues(n, acc);
    return acc;
  }
  const obj = node as Record<string, unknown>;
  if ('value' in obj && 'encoder' in obj) acc.push(obj.value);
  const chunks = obj.queryChunks;
  if (Array.isArray(chunks)) for (const c of chunks) conditionValues(c, acc);
  return acc;
}

interface Write {
  tx: number | null;
  table: string;
  set: Record<string, unknown>;
  where: unknown;
}

// The ownership check includes a correlated EXISTS. Run the actual predicate on
// the current fixture rows so losing ownership between reads and writes matters.
function ownsKnowledge(
  where: unknown,
  row: { rerunGeneration: number; supersededAt?: Date | null; endedAt?: Date | null },
) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE task_steps(id,task_id,rerun_generation,status);
    CREATE TABLE cli_invocations(id,task_step_id,ended_at,superseded_at);`);
    db.prepare('INSERT INTO task_steps VALUES (?,?,?,?)').run(
      STEP,
      base.taskId,
      row.rerunGeneration,
      'waiting_cli',
    );
    db.prepare('INSERT INTO cli_invocations VALUES (?,?,?,?)').run(
      RUN,
      STEP,
      row.endedAt?.getTime() ?? null,
      row.supersededAt?.getTime() ?? null,
    );
    const query = new PgDialect().sqlToQuery(where as SQL);
    return !!db
      .prepare('SELECT 1 FROM task_steps WHERE ' + query.sql.replace(/\$\d+/g, '?'))
      .get(...(query.params as (number | string)[]));
  } finally {
    db.close();
  }
}

/** Records every write with the transaction it ran in (null outside one). */
function fakeDb(opts: {
  lockedRun?: { id?: string; supersededAt: Date | null; taskStepId?: string | null };
  summaryLands?: { stepId: string; round: number };
  /** A Retry or a Stop superseded the run between the job's read and its start. */
  supersededBeforeStart?: boolean;
  lateLoss?: 'ended_at' | 'superseded_at' | 'started_at';
  /** Budget latch refuses the first CAS, then Resume clears it before the task re-read. */
  budgetRefusedBeforeStart?: boolean;
  wonDuringWait?: 'started_at' | 'ended_at' | 'superseded_at';
  kept?: boolean;
  owed?: string | null;
  noRepo?: boolean;
  finalized?: boolean;
  started?: boolean;
  receipt?: ReturnType<typeof inbox.promptReceipt>;
  claudeKey?: boolean;
  codex?: boolean;
  museCode?: boolean;
  authMode?: 'api_key' | 'subscription';
  /** The task returned with each read of the run. */
  task?: {
    status: string;
    deadAt: Date | null;
    orchestrationEpoch?: number;
    budgetParkedAt?: Date | null;
  };
  /** Rows the provider-secrets read returns. */
  providerSecrets?: unknown[];
  providerSecretsError?: unknown;
  /** The step row a task_steps update lands on; unset, the update finds no row. */
  stepOwned?: boolean;
  knowledge?: ReturnType<typeof knowledgeStep> & {
    supersededAt?: Date | null;
    endedAt?: Date | null;
  };
  hintError?: unknown;
}) {
  const writes: Write[] = [];
  let txSeq = 0;
  let superseded = false;
  let budgetRefused = false;
  const handle = (tx: number | null): unknown => ({
    query: {
      cliInvocations: {
        findFirst: async ({ where }: { where: unknown }) => ({
          id: conditionValues(where)[0],
          taskId: base.taskId,
          taskStepId: STEP,
          claimContext: opts.receipt,
          cliProvider: opts.museCode
            ? {
                id: 'provider',
                name: 'muse-code',
                userId: base.userId,
                authMode: opts.authMode ?? 'subscription',
              }
            : opts.codex
              ? {
                  id: 'provider',
                  userId: 'user',
                  isolateAuth: false,
                  name: 'codex',
                  authMode: 'subscription',
                }
              : opts.claudeKey
                ? { id: 'provider', name: 'claude-code', userId: base.userId, authMode: 'api_key' }
                : null,
          startedAt: opts.started ? new Date() : null,
          endedAt: opts.finalized ? new Date() : null,
          ...ok,
          tokenUsage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
          supersededAt: superseded ? new Date() : null,
          task: opts.task ?? { status: 'running', deadAt: null },
        }),
      },
      taskEvents: {
        findFirst: async () =>
          opts.owed === undefined
            ? undefined
            : {
                payload: {
                  snapshot: opts.owed,
                  restored: false,
                  outcome: opts.kept ? 'keep_live' : undefined,
                },
              },
      },
      tasks: {
        findFirst: async () => ({
          status: 'running',
          userId: base.userId,
          ...opts.task,
          repositoryId: opts.noRepo ? null : 'repo',
        }),
      },
      repositories: { findFirst: async () => ({ storagePath: BOUNDARY_ANCHOR }) },
      cliProviderSecrets: {
        findMany: async () => {
          if (opts.providerSecretsError) throw opts.providerSecretsError;
          return opts.providerSecrets ?? [];
        },
      },
      cliProviders: {
        findFirst: async () =>
          opts.museCode
            ? {
                id: 'provider',
                name: 'muse-code',
                userId: base.userId,
                authMode: opts.authMode ?? 'subscription',
              }
            : { authMode: 'subscription' },
      },
    },
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => {
          if ('errorHint' in set && opts.hintError) throw opts.hintError;
          if ('detectOutput' in set && opts.knowledge) {
            if (!ownsKnowledge(where, opts.knowledge)) return { returning: async () => [] };
            opts.knowledge.detectOutput = JSON.parse(JSON.stringify(set.detectOutput));
            writes.push({ tx, table: tableNameOf(table), set, where });
            return { returning: async () => [{ id: STEP }] };
          }
          writes.push({ tx, table: tableNameOf(table), set, where });
          const start = 'startedAt' in set && tableNameOf(table) === 'cli_invocations';
          if (start && opts.supersededBeforeStart) superseded = true;
          const budgetRefusal = start && opts.budgetRefusedBeforeStart && !budgetRefused;
          if (budgetRefusal) budgetRefused = true;
          if (start && set.startedAt === null && opts.lateLoss) {
            const query = new PgDialect().sqlToQuery(where as never);
            const first = writes.find((w) => w.table === 'cli_invocations' && w.set.startedAt);
            const guarded =
              opts.lateLoss === 'started_at'
                ? query.sql.includes('"started_at" =') &&
                  query.params.includes((first!.set.startedAt as Date).toISOString())
                : query.sql.includes('"' + opts.lateLoss + '" is null');
            return { returning: async () => (guarded ? [] : [{ id: RUN }]) };
          }
          const lostWait =
            opts.wonDuringWait &&
            tableNameOf(table) === 'cli_invocations' &&
            set.exitCode === -1 &&
            new PgDialect()
              .sqlToQuery(where as SQL)
              .sql.includes(`"${opts.wonDuringWait}" is null`);
          const landed =
            start ||
            (tableNameOf(table) === 'cli_invocations' && (set.exitCode === -1 || set.supersededAt))
              ? (start && opts.supersededBeforeStart) || budgetRefusal || lostWait
                ? []
                : [{ id: RUN }]
              : tableNameOf(table) === 'task_steps' && opts.stepOwned
                ? [{ id: STEP }]
                : 'summary' in set && opts.summaryLands
                  ? [opts.summaryLands]
                  : [];
          return {
            then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              Promise.resolve(undefined).then(res, rej),
            returning: async () => landed,
          };
        },
      }),
    }),
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async () => [{ userId: base.userId, stepId: 'implement', round: 2, epoch: 5 }],
        }),
        where: (where: unknown) => ({
          limit: async () =>
            opts.knowledge && ownsKnowledge(where, opts.knowledge) ? [opts.knowledge] : [],
          for: async () => (opts.lockedRun ? [{ taskStepId: STEP, ...opts.lockedRun }] : []),
        }),
      }),
    }),
    transaction: async (cb: (t: unknown) => Promise<unknown>) => cb(handle(++txSeq)),
  });
  return { db: handle(null) as Database, writes };
}

const BOUNDARY_ANCHOR = WORKER_REPO_STORAGE_ROOT + '/user/repo';

const RUN = '11111111-1111-4111-8111-111111111111';
const MINING = '22222222-2222-4222-8222-222222222222';
const STEP = '33333333-3333-4333-8333-333333333333';
const ENDED_AT = new Date('2026-09-24T18:00:00.123Z');

const base: CliExecJobPayload = {
  invocationId: RUN,
  taskId: '44444444-4444-4444-8444-444444444444',
  taskStepId: STEP,
  userId: '55555555-5555-4555-8555-555555555555',
  cliProviderId: null,
  kind: 'agent_mining',
  spec: {},
  agentMiningId: MINING,
};
const recap: CliExecJobPayload = {
  ...base,
  kind: 'cli',
  taskStepId: null,
  agentMiningId: undefined,
  purpose: 'step_summary',
  summaryForStepId: STEP,
  summaryForStepEndedAt: ENDED_AT.toISOString(),
};
const ok = { exitCode: 0, rawOutput: 'Three sentences.', parsedOutput: {}, errorMessage: null };

const runWrites = (writes: Write[]) => writes.filter((w) => w.table === 'cli_invocations');
const miningWrites = (writes: Write[]) =>
  writes.filter((w) => w.table === 'task_step_agent_minings');

beforeEach(() => {
  stubs.boundaryError = null;
  stubs.ensure.mockReset();
  stubs.presence.mockReset().mockResolvedValue({ id: 'runner-id', running: true });
  stubs.classify.mockReset().mockResolvedValue({ mode: 'ddev', repoSubpath: 'user/repo' });
  stubs.restore.mockReset();
  stubs.executeByKind.mockReset();
  stubs.resumeStepIfLinked.mockReset();
  stubs.markCliParkBegin.mockClear();
  stubs.recordLedgerEntry.mockReset();
  stubs.cleanupScratch.mockReset().mockResolvedValue(false);
  stubs.resolveGitEnv.mockReset().mockResolvedValue({});
  stubs.publishCliExit.mockClear();
});

it('uses the invocation provider mode for the saved authentication hint', async () => {
  const { db, writes } = fakeDb({ claudeKey: true });
  stubs.executeByKind.mockResolvedValue({ ...ok, exitCode: 1, streamFailureClass: 'auth' });
  await handleCliExecJob(db, { ...base, cliProviderId: 'provider' });
  const saved = runWrites(writes).find((w) => w.set.exitCode === 1)?.set.errorMessage;
  expect(saved).toContain('API key');
  expect(saved).not.toMatch(/log in/i);
});

const knowledgeJob = {
  ...base,
  kind: 'cli' as const,
  agentMiningId: undefined,
  knowledgeGeneration: 2,
};
function knowledgeStep(extra: Record<string, unknown> = {}) {
  return {
    stepId: '11-phase-8-learning',
    rerunGeneration: 2,
    detectOutput: { worktreePath: '/fixture', ...extra },
  };
}

describe('knowledge ownership', () => {
  it('saves the open baseline before execution and carries an interrupted proposal through pickup', async () => {
    const kb = await import('../src/step-engine/steps/workflow/_kb-commit.js');
    const before = { head: 'a'.repeat(40), dirty: [] };
    const after = {
      ...before,
      dirty: [{ path: KB_DIR + '/agent.md', identity: 'new', tracked: false, indexed: false }],
    };
    const knowledge = {
      ...knowledgeStep({ kbBaseline: before }),
      supersededAt: null as Date | null,
    };
    const { db } = fakeDb({ knowledge });
    const read = vi
      .spyOn(kb, 'fingerprintKnowledge')
      .mockResolvedValueOnce(before)
      .mockResolvedValue(after);
    try {
      await measureKnowledgeRun(db, knowledgeJob, async () => {
        expect(knowledge.detectOutput).toMatchObject({ kbBaseline: { ...before, openRun: true } });
        knowledge.supersededAt = new Date();
      });
      expect(knowledge.detectOutput).toMatchObject({ kbBaseline: { ...before, openRun: true } });
      knowledge.supersededAt = null;
      await measureKnowledgeRun(db, knowledgeJob, async () => ok);
      expect(knowledge.detectOutput).toEqual({
        worktreePath: '/fixture',
        kbBaseline: { ...before, overlaps: [KB_DIR + '/agent.md'] },
        kbAfter: after,
      });
    } finally {
      read.mockRestore();
    }
  });

  it('does not execute when the opening write loses ownership', async () => {
    const kb = await import('../src/step-engine/steps/workflow/_kb-commit.js');
    const knowledge = { ...knowledgeStep(), endedAt: null as Date | null };
    const { db } = fakeDb({ knowledge });
    const run = vi.fn();
    const read = vi.spyOn(kb, 'fingerprintKnowledge').mockImplementation(async () => {
      knowledge.endedAt = new Date();
      return { head: 'a'.repeat(40), dirty: [] };
    });
    try {
      await expect(measureKnowledgeRun(db, knowledgeJob, run)).rejects.toThrow(/superseded/);
      expect(run).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it.each(['detect', 'missing start', 'missing end', 'complete'])(
    'keeps only errors from an unmeasured run after %s',
    async (mode) => {
      const kb = await import('../src/step-engine/steps/workflow/_kb-commit.js');
      const before = { head: 'a'.repeat(40), dirty: [] };
      const after = {
        ...before,
        dirty: [{ path: KB_DIR + '/agent.md', identity: 'new', tracked: false, indexed: false }],
      };
      const prior =
        mode === 'detect'
          ? {}
          : mode === 'missing start'
            ? { kbAfter: after }
            : { kbBaseline: before, kbAfter: mode === 'missing end' ? null : before };
      const knowledge = knowledgeStep({ ...prior, kbSnapshotError: 'old.md' });
      const { db } = fakeDb({ knowledge });
      const read = vi
        .spyOn(kb, 'fingerprintKnowledge')
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(after);
      try {
        await measureKnowledgeRun(db, knowledgeJob, async () => ok);
        if (mode === 'detect' || mode === 'complete') {
          expect(knowledge.detectOutput).toEqual({
            worktreePath: '/fixture',
            kbBaseline: before,
            kbAfter: after,
          });
        } else {
          expect(knowledge.detectOutput).toMatchObject({ kbSnapshotError: 'old.md' });
        }
      } finally {
        read.mockRestore();
      }
    },
  );

  it('refuses a stale generation before reading files', async () => {
    const { db } = fakeDb({ knowledge: { ...knowledgeStep(), rerunGeneration: 3 } });
    const run = vi.fn();
    await expect(measureKnowledgeRun(db, knowledgeJob, run)).rejects.toThrow(/superseded/);
    expect(run).not.toHaveBeenCalled();
  });

  it('cannot save completion when Stop supersedes the invocation', async () => {
    const kb = await import('../src/step-engine/steps/workflow/_kb-commit.js');
    const read = vi
      .spyOn(kb, 'fingerprintKnowledge')
      .mockResolvedValue({ head: 'a'.repeat(40), dirty: [] });
    const knowledge = { ...knowledgeStep(), supersededAt: null as Date | null };
    const { db, writes } = fakeDb({ knowledge });
    try {
      await measureKnowledgeRun(db, knowledgeJob, async () => {
        knowledge.supersededAt = new Date();
      });
      expect(
        writes.some((w) => (w.set.detectOutput as { kbAfter?: unknown } | undefined)?.kbAfter),
      ).toBe(false);
    } finally {
      read.mockRestore();
    }
  });

  it('runs learning without snapshots when kbSyncSkipped is set', async () => {
    const kb = await import('../src/step-engine/steps/workflow/_kb-commit.js');
    const read = vi.spyOn(kb, 'fingerprintKnowledge');
    const { db, writes } = fakeDb({ knowledge: knowledgeStep({ kbSyncSkipped: 'no KB' }) });
    const run = vi.fn(async () => ok);
    try {
      expect(await measureKnowledgeRun(db, knowledgeJob, run)).toBe(ok);
      expect(read).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });
});

describe('a cli run start', () => {
  it.each([
    ['01e-external-kb-sync', [KB_DIR, LEARNINGS_DIR], false],
    ['11-phase-8-learning', [KB_DIR], true],
  ] as const)(
    'persists both knowledge snapshots around execution for %s',
    async (stepId, roots, fails) => {
      const kb = await import('../src/step-engine/steps/workflow/_kb-commit.js');
      const before = { head: 'a'.repeat(40), dirty: [] };
      const after = {
        ...before,
        dirty: [
          {
            path: kb.KB_PATHSPECS[0] + '/agent.md',
            identity: 'new',
            tracked: false,
            indexed: false,
          },
        ],
      };
      const read = vi
        .spyOn(kb, 'fingerprintKnowledge')
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(after);
      const { db, writes } = fakeDb({
        knowledge: { ...knowledgeStep({ kbBaseline: after }), stepId },
      });
      stubs.executeByKind.mockImplementation(async () => {
        if (fails) throw new Error('sandbox died');
        return ok;
      });
      try {
        const run = handleCliExecJob(db, {
          ...base,
          kind: 'cli',
          agentMiningId: undefined,
          knowledgeGeneration: 2,
        });
        if (fails) await expect(run).rejects.toThrow('sandbox died');
        else await run;
        expect(read).toHaveBeenCalledTimes(2);
        expect(read.mock.calls).toEqual([
          ['/fixture', roots],
          ['/fixture', roots],
        ]);
        expect(read.mock.invocationCallOrder[0]).toBeLessThan(
          stubs.executeByKind.mock.invocationCallOrder[0]!,
        );
        expect(read.mock.invocationCallOrder[1]).toBeGreaterThan(
          stubs.executeByKind.mock.invocationCallOrder[0]!,
        );
        expect(
          writes.findLast((w) => w.table === 'task_steps' && w.set.detectOutput)?.set.detectOutput,
        ).toMatchObject({ kbBaseline: before, kbAfter: after });
      } finally {
        read.mockRestore();
      }
    },
  );

  it('keeps the usage grant out of the secrets a run is executed with', async () => {
    const kek = 'ab'.repeat(32);
    const token = randomBytes(16).toString('hex');
    const grant = randomBytes(16).toString('hex');
    const kekSpy = vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue(kek);
    try {
      const { db } = fakeDb({
        providerSecrets: [
          { secretName: 'CLAUDE_CODE_OAUTH_TOKEN', ...envelopeEncrypt(token, kek) },
          { secretName: 'CLAUDE_USAGE_OAUTH', ...envelopeEncrypt(grant, kek) },
        ],
      });
      stubs.executeByKind.mockResolvedValue(ok);
      await handleCliExecJob(db, { ...base, kind: 'cli', cliProviderId: 'provider-1' });
      expect(stubs.executeByKind).toHaveBeenCalledOnce();
      const secrets = stubs.executeByKind.mock.calls[0]?.[3] as Record<string, string>;
      expect(Object.keys(secrets).includes('CLAUDE_USAGE_OAUTH')).toBe(false);
      expect(Object.values(secrets).includes(grant)).toBe(false);
      expect(secrets.CLAUDE_CODE_OAUTH_TOKEN === token).toBe(true);
    } finally {
      kekSpy.mockRestore();
    }
  });

  it('returns request evidence only in memory, keeping persisted columns unchanged', async () => {
    const { db, writes } = fakeDb({});
    const requestUsage = {
      requests: [],
      coverage: 'incomplete',
      inputConvention: 'exclusive',
      requestCount: null,
      modelCoverage: 'unknown',
      reasons: ['test'],
    };
    const tokenUsage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
    stubs.executeByKind.mockResolvedValue({
      ...ok,
      requestUsage,
      tokenUsage,
      streamLog: 'retained stream',
      cleanTranscript: { segments: [] },
    });
    const result = await handleCliExecJob(db, base);
    expect(result).toStrictEqual({ ...ok, tokenUsage, requestUsage });
    expect(writes.some((w) => w.set.streamLog === 'retained stream')).toBe(true);
    expect(writes.some((w) => 'requestUsage' in w.set)).toBe(false);
    expect(writes.some((w) => JSON.stringify(w.set.tokenUsage ?? {}).includes('requests'))).toBe(
      false,
    );
  });

  it('records request coverage as unknown when a finished completion is recovered after worker death', async () => {
    const { db, writes } = fakeDb({ finalized: true });
    const result = await handleCliExecJob(db, base);
    expect(result?.requestUsage).toMatchObject({
      requests: null,
      coverage: 'unknown',
      requestCount: null,
      reasons: ['recovered-completion'],
    });
    expect(result?.tokenUsage).toEqual({ inputTokens: 1, outputTokens: 2, totalTokens: 3 });
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });
  it('records personality names before the executor starts or usage capture finishes', async () => {
    const { db, writes } = fakeDb({});
    stubs.executeByKind.mockImplementation(async () => {
      const started = runWrites(writes).find((w) => 'startedAt' in w.set);
      expect(started?.set.assignedAgentIds).toEqual(['knowledge-miner']);
      expect(started?.set.toolUsage).toBeUndefined();
      return ok;
    });
    await handleCliExecJob(db, { ...base, spec: { assignedAgentIds: ['knowledge-miner'] } });
    expect(stubs.executeByKind).toHaveBeenCalledOnce();
  });

  it('records the agent rules and the house rules the job was dispatched with, in the start write', async () => {
    const { db, writes } = fakeDb({});
    stubs.executeByKind.mockResolvedValue(ok);
    const agentRules = { hash: 'sha-of-the-rules', injected: true };
    const houseRules = {
      mode: 'review',
      entries: [
        {
          id: '42ac658a-0000-4000-8000-000000000001',
          hash: 'hr1:abc',
          title: 'No inline svgs',
          why: { scope: 'files', glob: '**/*.tpl.php' },
        },
      ],
      omitted: [{ id: 'b', hash: 'hr1:def', title: 'Too big', why: 'budget' }],
      filesRulesUnmatched: 1,
    };
    await handleCliExecJob(db, { ...base, spec: { agentRules, houseRules } });

    const started = runWrites(writes).find((w) => 'startedAt' in w.set);
    expect(started?.set.agentRules).toEqual(agentRules);
    expect(started?.set.houseRules).toEqual(houseRules);
  });

  it('records no house rules for a job dispatched without a stamp, or with a malformed one', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    for (const spec of [
      { agentRules: { hash: 'h', injected: false, reason: 'opt-out' } },
      { houseRules: { mode: 'sideways', entries: [], omitted: [] } },
      { houseRules: 'write' },
    ]) {
      const { db, writes } = fakeDb({});
      await handleCliExecJob(db, { ...base, spec });
      const started = runWrites(writes).find((w) => 'startedAt' in w.set);
      expect('houseRules' in started!.set).toBe(false);
    }
  });

  it('writes the similarity record of the stamp intact, and starts its scoring once the run started', async () => {
    const { db, writes } = fakeDb({});
    stubs.executeByKind.mockResolvedValue(ok);
    stubs.scoreHouseRules.mockClear();
    const houseRules = {
      mode: 'write',
      entries: [],
      omitted: [],
      filesRulesUnmatched: 1,
      similarity: {
        status: 'pending',
        scores: [{ id: 'a', hash: 'hr1:abc', title: 'No inline svgs', score: null }],
      },
    };
    await handleCliExecJob(db, { ...base, spec: { houseRules } });

    const started = runWrites(writes).find((w) => 'startedAt' in w.set);
    expect(started?.set.houseRules).toEqual(houseRules);
    expect(stubs.scoreHouseRules).toHaveBeenCalledExactlyOnceWith(db, RUN, base.taskId, houseRules);
  });

  it('does not complete the job while its scorer is alive, and still completes once it settles', async () => {
    const { db } = fakeDb({});
    stubs.executeByKind.mockResolvedValue(ok);
    let release: () => void = () => {};
    stubs.scoreHouseRules.mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)));
    const settled = vi.fn();
    const job = handleCliExecJob(db, {
      ...base,
      spec: {
        houseRules: {
          mode: 'write',
          entries: [],
          omitted: [],
          similarity: { status: 'pending', scores: [] },
        },
      },
    }).then(settled);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(stubs.executeByKind).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    release();
    await job;
    expect(settled).toHaveBeenCalledOnce();
  });

  it('keeps the rest of the stamp when its similarity record is malformed, and scores nothing', async () => {
    const { db, writes } = fakeDb({});
    stubs.executeByKind.mockResolvedValue(ok);
    stubs.scoreHouseRules.mockClear();
    await handleCliExecJob(db, {
      ...base,
      spec: {
        houseRules: { mode: 'write', entries: [], omitted: [], similarity: { status: 'x' } },
      },
    });

    const started = runWrites(writes).find((w) => 'startedAt' in w.set);
    expect(JSON.parse(JSON.stringify(started?.set.houseRules))).toStrictEqual({
      mode: 'write',
      entries: [],
      omitted: [],
    });
    expect(JSON.parse(JSON.stringify(stubs.scoreHouseRules.mock.calls[0]?.[3]))).toStrictEqual({
      mode: 'write',
      entries: [],
      omitted: [],
    });
  });

  it('starts no scoring for a run that never started', async () => {
    const { db } = fakeDb({ supersededBeforeStart: true });
    stubs.scoreHouseRules.mockClear();
    await handleCliExecJob(db, {
      ...base,
      spec: {
        houseRules: {
          mode: 'write',
          entries: [],
          omitted: [],
          similarity: { status: 'pending', scores: [] },
        },
      },
    });
    expect(stubs.scoreHouseRules).not.toHaveBeenCalled();
  });

  it('runs nothing once the run was superseded after the job read it', async () => {
    const { db, writes } = fakeDb({ supersededBeforeStart: true });
    await handleCliExecJob(db, base);
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(miningWrites(writes)).toEqual([]);
    expect(runWrites(writes)).toHaveLength(1);
    expect(conditionValues(runWrites(writes)[0]!.where)).toEqual([RUN]);
  });
});

it('refuses a queued invocation after malformed-pin failure cleared the dead marker', async () => {
  stubs.executeByKind.mockResolvedValue(ok);
  const { db, writes } = fakeDb({
    task: { status: 'failed', deadAt: null },
    lockedRun: { id: RUN, supersededAt: null },
  });
  await handleCliExecJob(db, base);
  expect(stubs.executeByKind).not.toHaveBeenCalled();
  expect(runWrites(writes).some((w) => 'startedAt' in w.set)).toBe(false);
  expect(runWrites(writes)).toHaveLength(1);
  expect(runWrites(writes)[0]!.set).toMatchObject({
    exitCode: 137,
    endedAt: expect.any(Date),
    supersededAt: expect.any(Date),
  });
});

describe('a cli run of a dead task', () => {
  const DEAD_AT = new Date('2026-10-14T08:00:00.000Z');

  it('starts no sandbox, and ends the run cancelled the way the dead mark does', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({
      task: { status: 'running', deadAt: DEAD_AT },
      lockedRun: { id: RUN, supersededAt: null },
    });
    await handleCliExecJob(db, base);

    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(miningWrites(writes)).toEqual([]);
    expect(runWrites(writes)).toHaveLength(1);
    const [ended] = runWrites(writes);
    expect(ended!.set).toMatchObject({
      exitCode: 137,
      errorMessage: 'cancelled: the task is dead',
      endedAt: expect.any(Date),
      supersededAt: expect.any(Date),
    });
    expect('startedAt' in ended!.set).toBe(false);
    expect(ended!.tx).not.toBeNull();
    expect(conditionValues(ended!.where)).toEqual([RUN]);
  });

  it('ends the recap of a dead task too, since it is a CLI call all the same', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({
      task: { status: 'waiting_user', deadAt: DEAD_AT },
      lockedRun: { id: RUN, supersededAt: null },
    });
    await handleCliExecJob(db, recap);

    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(runWrites(writes).map((w) => w.set.exitCode)).toEqual([137]);
  });

  it('still runs a task that is not dead', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({ task: { status: 'running', deadAt: null } });
    await handleCliExecJob(db, base);

    expect(stubs.executeByKind).toHaveBeenCalledOnce();
    expect(runWrites(writes).some((w) => 'startedAt' in w.set)).toBe(true);
    expect(runWrites(writes).some((w) => w.set.exitCode === 137)).toBe(false);
  });

  it.each(['cancelled', 'completed'])('does not call a %s task dead', async (status) => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({
      task: { status, deadAt: DEAD_AT },
      lockedRun: { id: RUN, supersededAt: null },
    });
    await handleCliExecJob(db, base);

    expect(runWrites(writes).some((w) => w.set.exitCode === 137)).toBe(false);
  });
});

describe('a cli run completion', () => {
  it.each(['success', 'failure', 'redelivery'])(
    'retries scratch cleanup after the last scan invocation (%s)',
    async (mode) => {
      const { db, writes } = fakeDb({ finalized: mode === 'redelivery' });
      if (mode === 'failure') stubs.executeByKind.mockRejectedValue(new Error('scan failed'));
      else stubs.executeByKind.mockResolvedValue(ok);
      let endedBeforeCleanup = false;
      stubs.cleanupScratch.mockImplementation(async () => {
        endedBeforeCleanup = runWrites(writes).some((w) => w.set.endedAt);
        return false;
      });
      await handleCliExecJob(db, { ...base, kind: 'cli', taskStepId: null }).catch(() => undefined);
      expect(stubs.cleanupScratch).toHaveBeenCalledWith(db, base.taskId);
      if (mode !== 'redelivery') expect(endedBeforeCleanup).toBe(true);
    },
  );

  it('lands with its mining result in one transaction, on the row still linked to it', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({});
    await handleCliExecJob(db, base);

    const ended = runWrites(writes).find((w) => w.set.exitCode === 0);
    const done = miningWrites(writes).find((w) => w.set.status === 'done');
    expect(ended?.tx).not.toBeNull();
    expect(done?.tx).toBe(ended?.tx);
    for (const w of miningWrites(writes)) expect(conditionValues(w.where)).toContain(RUN);
  });

  it('moves only a row still in flight, so the release of a failed step is not undone', async () => {
    for (const run of [
      () => stubs.executeByKind.mockResolvedValue(ok),
      () => stubs.executeByKind.mockRejectedValue(new Error('sandbox died')),
    ]) {
      run();
      const { db, writes } = fakeDb({});
      await handleCliExecJob(db, base).catch(() => undefined);
      expect(miningWrites(writes).length).toBeGreaterThan(0);
      for (const w of miningWrites(writes)) {
        expect(conditionValues(w.where)).toEqual(expect.arrayContaining(['pending', 'running']));
      }
    }
  });

  it('fails with its mining row in one transaction, on the row still linked to it', async () => {
    stubs.executeByKind.mockRejectedValue(new Error('sandbox died'));
    const { db, writes } = fakeDb({});
    await expect(handleCliExecJob(db, base)).rejects.toThrow('sandbox died');

    const ended = runWrites(writes).find((w) => w.set.exitCode === -1);
    const failed = miningWrites(writes).find((w) => w.set.status === 'failed');
    expect(ended?.tx).not.toBeNull();
    expect(failed?.tx).toBe(ended?.tx);
    expect(conditionValues(failed?.where)).toContain(RUN);
  });

  it('stays recorded as it ended when handing the step back fails', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    stubs.resumeStepIfLinked.mockRejectedValue(new Error('queue down'));
    const { db, writes } = fakeDb({});
    await expect(handleCliExecJob(db, base)).rejects.toThrow('queue down');

    expect(runWrites(writes).some((w) => w.set.exitCode === -1)).toBe(false);
    expect(stubs.resumeStepIfLinked).toHaveBeenCalledTimes(1);
  });
});

describe('a login failure', () => {
  const hint = {
    type: 'cli_login_required',
    providerId: 'p1',
    providerName: 'claude-code',
  } as const;
  const hintWrites = (writes: Write[]) =>
    writes.filter((w) => w.table === 'task_steps' && 'errorHint' in w.set);

  it('leaves its hint on the step, locked with the run it describes', async () => {
    stubs.executeByKind.mockRejectedValue(new CliLoginRequiredError('log in first', hint));
    const { db, writes } = fakeDb({ lockedRun: { supersededAt: null } });
    await expect(handleCliExecJob(db, base)).rejects.toThrow('log in first');
    expect(hintWrites(writes)).toEqual([
      expect.objectContaining({ set: expect.objectContaining({ errorHint: hint }) }),
    ]);
    expect(hintWrites(writes)[0]!.tx).not.toBeNull();
  });

  it.each(['40P01', '08006'])(
    'hands back the original CLI failure when its best-effort hint fails (%s)',
    async (code) => {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      try {
        const original = new CliLoginRequiredError('log in first', hint);
        const hintError = new DrizzleQueryError(
          'update task_steps set error_hint = $1',
          ['private-bound-value'],
          Object.assign(new Error('hint write failed'), { code }),
        );
        stubs.executeByKind.mockRejectedValue(original);
        const { db, writes } = fakeDb({ lockedRun: { supersededAt: null }, hintError });
        const failed = await handleCliExecJob(db, base).catch((err: unknown) => err);

        expect(stubs.markCliParkBegin).toHaveBeenCalledWith(db, STEP);
        expect(stubs.resumeStepIfLinked).toHaveBeenCalledExactlyOnceWith(
          base,
          false,
          original.message,
        );
        expect(failed).toBe(original);
        expect(runWrites(writes).find((w) => w.set.exitCode === -1)?.set.errorMessage).toBe(
          original.message,
        );
        expect(miningWrites(writes).find((w) => w.set.status === 'failed')?.set.errorMessage).toBe(
          original.message,
        );
        expect(hintWrites(writes)).toEqual([]);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          { err: hintError, invocationId: base.invocationId },
          'failed to record CLI login hint',
        );
        expect((warn.mock.calls[0]![0] as { err: unknown }).err).toBe(hintError);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('leaves no hint for a run a Retry superseded', async () => {
    stubs.executeByKind.mockRejectedValue(new CliLoginRequiredError('log in first', hint));
    const { db, writes } = fakeDb({ lockedRun: { supersededAt: new Date() } });
    await expect(handleCliExecJob(db, base)).rejects.toThrow('log in first');
    expect(hintWrites(writes)).toEqual([]);
  });
});

describe('a step recap', () => {
  it('writes nothing for a run a Retry superseded', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({ lockedRun: { supersededAt: new Date() } });
    await handleCliExecJob(db, recap);

    expect(writes.some((w) => w.table === 'task_steps')).toBe(false);
    expect(stubs.recordLedgerEntry).not.toHaveBeenCalled();
  });

  it('lands only on the row version it summarized', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({ lockedRun: { supersededAt: null } });
    await handleCliExecJob(db, recap);

    const summary = writes.find((w) => w.table === 'task_steps' && 'summary' in w.set);
    const binds = conditionValues(summary?.where);
    expect(binds).toContain('done');
    expect(binds.some((v) => v instanceof Date && v.getTime() === ENDED_AT.getTime())).toBe(true);
    expect(stubs.recordLedgerEntry).not.toHaveBeenCalled();
  });

  it('withholds a credential line before the recap is capped and stored', async () => {
    const value = randomBytes(18).toString('base64url');
    const rawOutput = `${'A recap sentence. '.repeat(109)}Then more.\npassword = "${value}"\nmore`;
    stubs.executeByKind.mockResolvedValue({ ...ok, rawOutput });
    const { db, writes } = fakeDb({
      lockedRun: { supersededAt: null },
      summaryLands: { stepId: '08c-code-review', round: 1 },
    });
    await handleCliExecJob(db, recap);

    const summary = writes.find((w) => w.table === 'task_steps' && 'summary' in w.set);
    expect(String(summary?.set.summary)).not.toContain(value.slice(0, 12));
    expect(JSON.stringify(stubs.recordLedgerEntry.mock.calls)).not.toContain(value.slice(0, 12));
  });

  it('records its ledger entry once it landed, while the step still reads done', async () => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db } = fakeDb({
      lockedRun: { supersededAt: null },
      summaryLands: { stepId: '08c-code-review', round: 1 },
    });
    await handleCliExecJob(db, recap);

    expect(stubs.recordLedgerEntry).toHaveBeenCalledTimes(1);
    expect(stubs.recordLedgerEntry.mock.calls[0]?.[4]).toEqual({ whileStepDone: true });
  });
});

it.each([true, false])(
  'fix6 persists safe invocation and mining failures and resumes safely (bound: %s)',
  async (bound) => {
    const message = 'ordinary diagnosis\n  exact whitespace';
    const secret = randomBytes(24).toString('base64url');
    const err = bound
      ? new DrizzleQueryError('select $1', [secret], new Error(secret))
      : new Error(message);
    stubs.executeByKind.mockRejectedValueOnce(err);
    const { db, writes } = fakeDb({});
    await handleCliExecJob(db, base).catch(() => undefined);
    const expected = bound ? 'Database operation failed' : message;
    expect(runWrites(writes).some((w) => w.set.errorMessage === expected)).toBe(true);
    expect(miningWrites(writes).some((w) => w.set.errorMessage === expected)).toBe(true);
    expect(
      stubs.resumeStepIfLinked.mock.calls.some((args: unknown[]) => args[2] === expected),
    ).toBe(true);
  },
);

it.each(['EACCES', 'EIO', 'EMFILE'])(
  'scrubs the storage path from persisted boundary failures (%s)',
  async (code) => {
    const err = Object.assign(new Error(code + ': open ' + BOUNDARY_ANCHOR), { code });
    stubs.boundaryError = err;
    stubs.executeByKind.mockImplementation(() =>
      repoGitDataBoundary(
        { source: 'haive_repos', target: '/haive/workdir', subpath: 'user/repo' },
        { hasWorktree: false, hasRepo: true },
      ),
    );
    const { db, writes } = fakeDb({});
    await expect(handleCliExecJob(db, base)).rejects.toBe(err);
    const expected = code + ': open [path]';
    expect(
      runWrites(writes)
        .filter((w) => w.set.exitCode === -1)
        .map((w) => w.set.errorMessage),
    ).toEqual([expected]);
    expect(
      miningWrites(writes)
        .filter((w) => w.set.status === 'failed')
        .map((w) => w.set.errorMessage),
    ).toEqual([expected]);
    expect(stubs.resumeStepIfLinked).toHaveBeenCalledWith(base, false, expected);
  },
);

it('preserves snapshot failure through the actual exec failure writer', async () => {
  const failure = new CommittedSnapshotError();
  stubs.executeByKind.mockRejectedValue(failure);
  const { db, writes } = fakeDb({});
  await expect(handleCliExecJob(db, base)).rejects.toBe(failure);
  const failed = miningWrites(writes).find((w) => w.set.status === 'failed');
  expect(isCommittedSnapshotFailure(failed?.set.errorMessage as string)).toBe(true);
});

describe('a codex run that fell back to codex exec', () => {
  const failure = { stage: 'stream' as const, detail: 'transport closed' };
  const fellBack = {
    ...ok,
    codexAppServer: { failure, binaryVersion: '1.2.3' },
  };
  const job = {
    ...base,
    kind: 'cli' as const,
    cliProviderId: 'provider-1',
    agentMiningId: undefined,
  };

  it('logs the version and stage without the server detail', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      const { db } = fakeDb({ stepOwned: true, lockedRun: { supersededAt: null } });
      stubs.executeByKind.mockResolvedValue(fellBack);
      await handleCliExecJob(db, job);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ codexBinaryVersion: '1.2.3', stage: 'stream' }),
        expect.stringContaining('transport failed'),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(failure.detail);
    } finally {
      warn.mockRestore();
    }
  });

  it('adds the fallback note to the step warning in one write', async () => {
    const { db, writes } = fakeDb({ stepOwned: true, lockedRun: { supersededAt: null } });
    stubs.executeByKind.mockResolvedValue(fellBack);
    await handleCliExecJob(db, job);
    const stepWrites = writes.filter((w) => w.table === 'task_steps' && 'warningMessage' in w.set);
    expect(stepWrites).toHaveLength(1);
    expect(stepWrites[0]!.tx).not.toBeNull();
    expect(applyWarningPatch('earlier note', stepWrites[0]!.set.warningMessage)).toBe(
      `earlier note\n\n${codexAppServerFallbackWarning(failure, '1.2.3', codeLine)}`,
    );
  });

  it('writes no fallback note after Retry has superseded the run and reclaimed the step', async () => {
    const { db, writes } = fakeDb({
      stepOwned: true,
      lockedRun: { supersededAt: new Date() },
    });
    stubs.executeByKind.mockResolvedValue(fellBack);
    expect(await handleCliExecJob(db, job)).toMatchObject({ exitCode: 0 });
    expect(
      writes.filter((w) => w.table === 'task_steps' && 'warningMessage' in w.set),
    ).toHaveLength(0);
  });

  it.each([undefined, null, 'other-step'])(
    'writes no fallback note for a missing run or a different step link (%s)',
    async (taskStepId) => {
      const { db, writes } = fakeDb({
        stepOwned: true,
        ...(taskStepId === undefined ? {} : { lockedRun: { supersededAt: null, taskStepId } }),
      });
      stubs.executeByKind.mockResolvedValue(fellBack);
      expect(await handleCliExecJob(db, job)).toMatchObject({ exitCode: 0 });
      expect(
        writes.filter((w) => w.table === 'task_steps' && 'warningMessage' in w.set),
      ).toHaveLength(0);
    },
  );

  it('still completes when the step is no longer the job own', async () => {
    const { db } = fakeDb({ lockedRun: { supersededAt: null } });
    stubs.executeByKind.mockResolvedValue(fellBack);
    const result = await handleCliExecJob(db, job);
    expect(result).toMatchObject({ exitCode: 0, rawOutput: ok.rawOutput });
  });
});

describe('budget admission on direct handler entry', () => {
  it.each(['cli', 'subagent_native', 'subagent_sequential', 'agent_mining'] as const)(
    'holds unstarted %s calls without a worker token',
    async (kind) => {
      const { db, writes } = fakeDb({
        task: { status: 'running', deadAt: null, budgetParkedAt: new Date() },
      });
      await expect(handleCliExecJob(db, { ...base, kind })).rejects.toThrow();
      expect(stubs.executeByKind).not.toHaveBeenCalled();
      expect(runWrites(writes)).toEqual([]);
      expect(miningWrites(writes)).toEqual([]);
    },
  );
  it('holds a live summary without converting it into an outcome failure', async () => {
    const { db, writes } = fakeDb({
      task: { status: 'running', deadAt: null, budgetParkedAt: new Date() },
    });
    await expect(handleCliExecJob(db, recap)).rejects.toThrow();
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(runWrites(writes)).toEqual([]);
  });
  it.each([null, new Date()])(
    'supersedes a failed task summary without spending (latch: %s)',
    async (budgetParkedAt) => {
      const { db, writes } = fakeDb({
        task: { status: 'failed', deadAt: null, budgetParkedAt },
        lockedRun: { id: RUN, supersededAt: null },
      });
      await handleCliExecJob(db, recap);
      expect(stubs.executeByKind).not.toHaveBeenCalled();
      expect(runWrites(writes)).toHaveLength(1);
      expect(runWrites(writes)[0]!.set).toMatchObject({
        exitCode: 137,
        endedAt: expect.any(Date),
        supersededAt: expect.any(Date),
      });
      expect(runWrites(writes).some((w) => 'startedAt' in w.set)).toBe(false);
    },
  );
  it.each(['completed', 'cancelled'])('allows a late summary on a %s task', async (status) => {
    stubs.executeByKind.mockResolvedValue(ok);
    const { db, writes } = fakeDb({ task: { status, deadAt: null, budgetParkedAt: new Date() } });
    await handleCliExecJob(db, recap);
    expect(stubs.executeByKind).toHaveBeenCalledOnce();
    expect(runWrites(writes).some((w) => w.set.exitCode === 0)).toBe(true);
  });
});

it('a refused budget defer never starts or records an invocation failure', async () => {
  vi.useFakeTimers();
  try {
    const { db, writes } = fakeDb({
      task: { status: 'running', deadAt: null, budgetParkedAt: new Date() },
    });
    const moveToDelayed = vi.fn(async () => {
      throw new Error('delay unavailable');
    });
    const pending = handleCliExecJob(db, base, undefined, {
      job: { id: 'refused', moveToDelayed },
      token: 'tok',
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await pending).toMatchObject({
      name: 'TaskBudgetAdmissionError',
      cause: expect.any(Error),
    });
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(runWrites(writes)).toEqual([]);
    expect(miningWrites(writes)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['linked', base],
  ['summary', recap],
] as const)(
  'retries a live %s invocation when Resume clears the latch after a refused CAS',
  async (_name, job) => {
    const { db, writes } = fakeDb({ budgetRefusedBeforeStart: true });
    const info = vi.spyOn(log, 'info');
    try {
      await expect(handleCliExecJob(db, job)).rejects.toMatchObject({
        name: 'TaskBudgetAdmissionError',
      });
      expect(stubs.executeByKind).not.toHaveBeenCalled();
      expect(runWrites(writes).some((w) => 'endedAt' in w.set || 'supersededAt' in w.set)).toBe(
        false,
      );
      expect(
        info.mock.calls.some((call) => call[1] === 'cli invocation superseded before it started'),
      ).toBe(false);
      stubs.executeByKind.mockResolvedValue(ok);
      await handleCliExecJob(db, job);
      expect(stubs.executeByKind).toHaveBeenCalledOnce();
    } finally {
      info.mockRestore();
    }
  },
);

it('logs a successful task budget defer with only task and invocation ids', async () => {
  const { db } = fakeDb({
    task: { status: 'running', deadAt: null, budgetParkedAt: new Date() },
  });
  const debug = vi.spyOn(log, 'debug');
  const moveToDelayed = vi.fn(async () => {});
  try {
    await expect(
      handleCliExecJob(db, base, undefined, {
        job: { id: 'budget-defer', moveToDelayed },
        token: 'tok',
      }),
    ).rejects.toMatchObject({ name: 'DelayedError' });
    expect(moveToDelayed).toHaveBeenCalledOnce();
    expect(debug).toHaveBeenCalledWith(
      { taskId: base.taskId, invocationId: base.invocationId },
      'task budget: deferred invocation',
    );
    expect(stubs.executeByKind).not.toHaveBeenCalled();
  } finally {
    debug.mockRestore();
  }
});

describe('runner replacement before CLI execution', () => {
  const message =
    "The task's runtime was being replaced and did not become ready. Retry the step when the runtime is ready.";

  it.each([
    ['failed cold boot', false, 'ddev', false],
    ['non-DDEV task', false, 'none', false],
    ['no repository', true, 'none', false],
    ['stopped runner', false, 'ddev', true],
  ] as const)(
    'leaves the restore for the next ensure with no running runner (%s)',
    async (_why, noRepo, mode, stopped) => {
      const { db } = fakeDb({ owed: 'saved', noRepo });
      stubs.classify.mockResolvedValue({ mode, repoSubpath: 'user/repo' });
      stubs.presence.mockResolvedValue(stopped ? { id: 'runner-id', running: false } : null);
      stubs.executeByKind.mockResolvedValue(ok);
      await handleCliExecJob(db, base);
      expect(stubs.executeByKind).toHaveBeenCalledOnce();
      expect(stubs.ensure).not.toHaveBeenCalled();
      expect(stubs.restore).not.toHaveBeenCalled();
    },
  );

  it('checks both the fence and the database when the tool profile is none', async () => {
    const { db } = fakeDb({ owed: 'saved' });
    const busy = vi.spyOn(runners, 'whileTaskRunnersBusy');
    stubs.executeByKind.mockResolvedValue(ok);
    try {
      await handleCliExecJob(db, { ...base, toolProfile: 'none' });
      expect(busy).toHaveBeenCalledOnce();
      expect(stubs.restore).toHaveBeenCalledOnce();
      expect(stubs.executeByKind).not.toHaveBeenCalled();
    } finally {
      busy.mockRestore();
    }
  });

  it.each([
    ['recap', recap, 'running'],
    ['completed task', base, 'completed'],
    ['cancelled task', base, 'cancelled'],
  ] as const)(
    'skips the owed restore, not the runner fence, for a %s',
    async (_why, payload, status) => {
      const { db } = fakeDb({ owed: 'saved', task: { status, deadAt: null } });
      stubs.executeByKind.mockResolvedValue(ok);
      const busy = vi.spyOn(runners, 'whileTaskRunnersBusy');
      try {
        await handleCliExecJob(db, payload);
        // Every run still waits out a runner replacement (S27 in step-summary-redrive-db).
        expect(busy).toHaveBeenCalledOnce();
        expect(stubs.executeByKind).toHaveBeenCalledOnce();
        expect(stubs.presence).not.toHaveBeenCalled();
        expect(stubs.ensure).not.toHaveBeenCalled();
      } finally {
        busy.mockRestore();
      }
    },
  );

  it.each(['no repository', 'unknown presence', 'checkout unavailable', 'fence failure'])(
    'recommends retry before rebuild for %s',
    async (why) => {
      const { db, writes } = fakeDb({ owed: 'saved', noRepo: why === 'no repository' });
      if (why === 'unknown presence') stubs.presence.mockRejectedValue(new Error('probe failed'));
      if (why === 'checkout unavailable') stubs.restore.mockRejectedValue(new Error('unavailable'));
      const busy = vi.spyOn(runners, 'whileTaskRunnersBusy');
      if (why === 'fence failure') busy.mockRejectedValueOnce(new runners.RunnerWaitError());
      try {
        await handleCliExecJob(db, base);
        expect(stubs.restore).toHaveBeenCalledTimes(why === 'checkout unavailable' ? 1 : 0);
        expect(stubs.executeByKind).not.toHaveBeenCalled();
        const error = runWrites(writes).at(-1)?.set.errorMessage;
        expect(error).toMatch(
          /^The task's runtime was being replaced .*Retry the step.*Rebuild DDEV/,
        );
        expect(error).not.toMatch(/runner was kept/i);
        expect(stubs.resumeStepIfLinked).toHaveBeenCalledExactlyOnceWith(base, false, error);
      } finally {
        busy.mockRestore();
      }
    },
  );

  it('blocks the CLI, retryably, when the DDEV config cannot be read', async () => {
    const { db } = fakeDb({ owed: 'saved' });
    stubs.classify.mockRejectedValue(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
    stubs.executeByKind.mockResolvedValue(ok);
    await handleCliExecJob(db, base);
    expect(stubs.classify).toHaveBeenCalledWith(
      expect.objectContaining({ strictConfigRead: true }),
    );
    expect(stubs.restore).not.toHaveBeenCalled();
    expect(stubs.executeByKind).not.toHaveBeenCalled();
  });

  it.each(['not DDEV', 'another workspace', 'database omitted'])(
    'warns and admits the CLI when Haive cannot address the running database (%s)',
    async (why) => {
      const { db } = fakeDb({ owed: 'saved' });
      if (why === 'not DDEV') stubs.classify.mockResolvedValue({ mode: 'none' });
      else
        stubs.restore.mockResolvedValue(
          why === 'database omitted' ? 'database-omitted' : 'workspace-mismatch',
        );
      stubs.executeByKind.mockResolvedValue(ok);
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      try {
        await handleCliExecJob(db, base);
        expect(stubs.restore).toHaveBeenCalledTimes(why === 'not DDEV' ? 0 : 1);
        expect(stubs.executeByKind).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ taskId: base.taskId }),
          expect.stringMatching(/restore/i),
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each(['saved', `haive-pre-rename-${base.taskId}-saved`])(
    'shows the omitted but running database refusal at CLI admission for %s',
    async (owed) => {
      const { db, writes } = fakeDb({ owed });
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      stubs.restore.mockImplementationOnce(async () => {
        entered.resolve();
        await finish.promise;
        return 'database-omitted-running';
      });
      const pickup = handleCliExecJob(db, base);
      await entered.promise;
      const run = vi.fn(async () => {});
      const waiting = runners.whileTaskRunnersBusy(base.taskId, run);
      finish.resolve();
      await Promise.all([pickup, expect(waiting).rejects.toBeInstanceOf(runners.RunnerWaitError)]);
      expect(run).not.toHaveBeenCalled();
      expect(stubs.executeByKind).not.toHaveBeenCalled();
      const reason = runWrites(writes).at(-1)!.set.errorMessage;
      expect(reason).toMatch(/omits db.*still running/i);
      expect(reason).not.toMatch(/Choose Restore/i);
      expect(String(reason).includes('Discard rename restore')).toBe(owed !== 'saved');
      expect(stubs.resumeStepIfLinked).toHaveBeenCalledWith(base, false, reason);
    },
  );

  it('logs only identifiers and safe error details when CLI recovery throws', async () => {
    const { db, writes } = fakeDb({ owed: 'saved' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const err = Object.assign(new DdevSnapshotRestoreError('private output'), {
      code: 42,
      stderr: 'private stderr',
    });
    stubs.restore.mockRejectedValueOnce(err);
    try {
      await handleCliExecJob(db, base);
      expect(warn).toHaveBeenCalledWith(
        {
          taskId: base.taskId,
          invocationId: base.invocationId,
          cause: { name: 'DdevSnapshotRestoreError', code: 42 },
        },
        'database recovery before CLI execution failed',
      );
      expect(runWrites(writes).at(-1)?.set.errorMessage).toContain('Choose Restore');
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['rename backup', `haive-pre-rename-${base.taskId}-saved`],
    ['surviving partial database', 'snapshot'],
    ['step restarted a runner with an unnamed obligation', null],
    ['restore fails again after restart', 'broken'],
  ] as const)('owed restore blocks CLI admission after restart (%s)', async (_why, owed) => {
    const { db, writes } = fakeDb({ owed });
    const job = { id: 'boot', moveToDelayed: vi.fn(), attemptsMade: 0, opts: { attempts: 2 } };
    stubs.executeByKind.mockResolvedValue(ok);
    if (owed === 'broken') {
      stubs.restore.mockRejectedValueOnce(new DdevSnapshotRestoreError('restore failed'));
    }
    await handleCliExecJob(db, base, undefined, { job, token: 'tok' });
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(stubs.restore).toHaveBeenCalledOnce();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(runWrites(writes)).toMatchObject([
      {
        set: {
          exitCode: -1,
          endedAt: expect.any(Date),
          errorMessage: expect.stringMatching(
            owed?.startsWith('haive-pre-rename-')
              ? /Choose Restore.*Rebuild DDEV.*Discard rename restore/
              : /^The task's runtime was being replaced .*Choose Restore.*Keep the live database.*\. Or .*Rebuild DDEV.*import a database/i,
          ),
        },
      },
    ]);
    expect(runWrites(writes).at(-1)!.set).not.toHaveProperty('startedAt');
    expect(stubs.resumeStepIfLinked).toHaveBeenCalledExactlyOnceWith(
      base,
      false,
      runWrites(writes).at(-1)!.set.errorMessage,
    );
  });

  it.each(['snapshot', null])(
    'owed restore settled by this pickup allows execution (%s)',
    async (owed) => {
      const opts: { owed?: string | null } = { owed };
      const { db, writes } = fakeDb(opts);
      stubs.restore.mockImplementationOnce(async () => {
        expect(runners.taskRunnerBusy(base.taskId)).toBe(true);
        expect(runWrites(writes).some((w) => w.set.startedAt)).toBe(false);
        delete opts.owed;
      });
      stubs.executeByKind.mockResolvedValue(ok);
      await handleCliExecJob(db, base);
      expect(stubs.restore).toHaveBeenCalledExactlyOnceWith(
        base.taskId,
        'user/repo',
        expect.any(AbortSignal),
      );
      expect(stubs.executeByKind).toHaveBeenCalledOnce();
      expect(runWrites(writes).some((w) => w.set.startedAt instanceof Date)).toBe(true);
    },
  );

  it('admits a CLI after Keep without attempting the rejected backup', async () => {
    const { db } = fakeDb({ owed: 'saved', kept: true });
    stubs.executeByKind.mockResolvedValue(ok);
    await handleCliExecJob(db, base);
    expect(stubs.restore).not.toHaveBeenCalled();
    expect(stubs.executeByKind).toHaveBeenCalledOnce();
  });

  it('honours a Stop while this pickup restores the database', async () => {
    const opts = { owed: 'saved' as string | undefined, finalized: false };
    const { db, writes } = fakeDb(opts);
    stubs.restore.mockImplementationOnce(async () => {
      opts.owed = undefined;
      opts.finalized = true;
    });
    await handleCliExecJob(db, base);
    expect(stubs.restore).toHaveBeenCalledOnce();
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('never runs or closes a started redelivery still owed a restore', async () => {
    const { db, writes } = fakeDb({ owed: 'saved', started: true });
    await expect(handleCliExecJob(db, base)).rejects.toBeInstanceOf(runners.RunnerWaitError);
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it.each(['Stop', 'Retry', 'Cancel'])(
    'signals cancellation on %s and skips the CLI after settlement',
    async (action) => {
      const task = { status: 'running', deadAt: null, orchestrationEpoch: 5 };
      const opts = { owed: 'saved' as string | undefined, task, finalized: false };
      const { db } = fakeDb(opts);
      const finish = Promise.withResolvers<void>();
      let signal: AbortSignal | undefined;
      stubs.restore.mockImplementationOnce(async (_id, _path, current) => {
        signal = current;
        await finish.promise;
        opts.owed = undefined;
      });
      vi.useFakeTimers();
      const pickup = handleCliExecJob(db, base);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(signal?.aborted).toBe(false);
        opts.finalized = true;
        if (action === 'Retry') task.orchestrationEpoch++;
        else task.status = action === 'Stop' ? 'failed' : 'cancelled';
        await vi.advanceTimersByTimeAsync(2000);
        expect(signal?.aborted).toBe(true);
        finish.resolve();
        await pickup;
        expect(vi.getTimerCount()).toBe(0);
        expect(stubs.executeByKind).not.toHaveBeenCalled();
        expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
      } finally {
        finish.resolve();
        await pickup;
        vi.useRealTimers();
      }
    },
  );

  it('serializes two pickups and rechecks the obligation before the second restore', async () => {
    const opts: { owed?: string } = { owed: 'saved' };
    const { db, writes } = fakeDb(opts);
    const second = { ...base, invocationId: '66666666-6666-4666-8666-666666666666' };
    const finish = Promise.withResolvers<void>();
    stubs.executeByKind.mockResolvedValue(ok);
    stubs.restore.mockImplementation(async () => {
      await finish.promise;
      delete opts.owed;
    });
    vi.useFakeTimers();
    // Both pickups must see the debt before the first takes the boot turn.
    const pickups = Promise.all([handleCliExecJob(db, base), handleCliExecJob(db, second)]);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(stubs.restore).toHaveBeenCalledOnce();
      expect(stubs.executeByKind).not.toHaveBeenCalled();
      finish.resolve();
      await pickups;
      expect(stubs.presence).toHaveBeenCalledOnce();
      expect(stubs.restore).toHaveBeenCalledOnce();
      expect(stubs.executeByKind).toHaveBeenCalledTimes(2);
      const starts = runWrites(writes).filter((w) => w.set.startedAt);
      expect(starts.map((w) => conditionValues(w.where)[0]).sort()).toEqual([
        RUN,
        second.invocationId,
      ]);
    } finally {
      finish.resolve();
      await pickups;
      vi.useRealTimers();
    }
  });

  it('reports progress on the unstarted invocation and fences other commands until settlement', async () => {
    const opts: { owed?: string } = { owed: 'saved' };
    const { db, writes } = fakeDb(opts);
    const finish = Promise.withResolvers<void>();
    stubs.executeByKind.mockResolvedValue(ok);
    stubs.restore.mockImplementationOnce(async () => {
      await finish.promise;
      delete opts.owed;
    });
    vi.useFakeTimers();
    const pickup = handleCliExecJob(db, base);
    try {
      await vi.advanceTimersByTimeAsync(2500);
      const [progress] = runWrites(writes);
      expect(progress?.set).toEqual({
        statusMessage: expect.stringMatching(/restoring.*database/i),
      });
      const guard = new PgDialect().sqlToQuery(progress!.where as SQL).sql;
      for (const column of ['started_at', 'ended_at', 'superseded_at'])
        expect(guard).toContain(`"${column}" is null`);
      const run = vi.fn(async () => {});
      const command = runners.whileTaskRunnersBusy(base.taskId, run);
      expect(run).not.toHaveBeenCalled();
      finish.resolve();
      await Promise.all([pickup, command]);
      expect(run).toHaveBeenCalledOnce();
      expect(stubs.executeByKind).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finish.resolve();
      await pickup;
      vi.useRealTimers();
    }
  });

  it('starts no run if the task fails during the runner wait', async () => {
    const opts = {
      task: { status: 'running', deadAt: null },
      lockedRun: { id: RUN, supersededAt: null },
    };
    const { db, writes } = fakeDb(opts);
    stubs.executeByKind.mockResolvedValue(ok);
    const ready = Promise.withResolvers<boolean>();
    const boot = runners.withRunnerReplacement(base.taskId, () => {
      runners.beginRunnerReplacement(base.taskId);
      return ready.promise;
    });
    vi.useFakeTimers();
    try {
      const waiting = handleCliExecJob(db, base);
      await vi.advanceTimersByTimeAsync(0);
      expect(runners.taskRunnerBusy(base.taskId)).toBe(true);
      expect(writes).toEqual([]);
      opts.task = { status: 'failed', deadAt: null };
      ready.resolve(true);
      await boot;
      await waiting;
      expect(stubs.executeByKind).not.toHaveBeenCalled();
      expect(runWrites(writes)).toMatchObject([
        { set: { exitCode: 137, endedAt: expect.any(Date), supersededAt: expect.any(Date) } },
      ]);
    } finally {
      ready.resolve(true);
      vi.useRealTimers();
    }
  });

  it("ends a failed task's run before the runner wait, so it holds no slot through it", async () => {
    const { db, writes } = fakeDb({
      task: { status: 'failed', deadAt: null },
      lockedRun: { id: RUN, supersededAt: null },
    });
    const wait = vi.spyOn(runners, 'whileTaskRunnersBusy');
    await handleCliExecJob(db, base);
    expect(wait).not.toHaveBeenCalled();
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(runWrites(writes)).toMatchObject([
      { set: { exitCode: 137, endedAt: expect.any(Date), supersededAt: expect.any(Date) } },
    ]);
  });

  it('fails the unstarted invocation and its mining row on the first attempt and resumes the step', async () => {
    const { db, writes } = fakeDb({});
    const job = { id: 'wait', moveToDelayed: vi.fn(), attemptsMade: 0, opts: { attempts: 2 } };
    const restore = Promise.withResolvers<boolean>();
    const boot = runners.withRunnerReplacement(base.taskId, () => {
      runners.beginRunnerReplacement(base.taskId);
      return restore.promise;
    });
    vi.useFakeTimers();
    try {
      const waiting = handleCliExecJob(db, base, undefined, { job, token: 'tok' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runners.taskRunnerBusy(base.taskId)).toBe(true);
      expect(writes).toEqual([]);
      restore.resolve(false);
      await boot;
      await waiting;
      expect(runners.taskRunnerBusy(base.taskId)).toBe(false);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(stubs.executeByKind).not.toHaveBeenCalled();
      expect(runWrites(writes)).toMatchObject([
        {
          set: { exitCode: -1, errorMessage: message, durationMs: null, endedAt: expect.any(Date) },
        },
      ]);
      const [run] = runWrites(writes);
      expect(run!.set).not.toHaveProperty('startedAt');
      expect(run!.tx).not.toBeNull();
      expect(miningWrites(writes)).toMatchObject([
        {
          tx: run!.tx,
          set: { status: 'failed', errorMessage: message, endedAt: expect.any(Date) },
        },
      ]);
      expect(stubs.publishCliExit).toHaveBeenCalledExactlyOnceWith(RUN, -1);
      expect(stubs.resumeStepIfLinked).toHaveBeenCalledExactlyOnceWith(base, false, message);
    } finally {
      restore.resolve(true);
      vi.useRealTimers();
    }
  });

  it.each(['started_at', 'ended_at', 'superseded_at'] as const)(
    'loses the wait failure update when %s changed',
    async (wonDuringWait) => {
      const { db, writes } = fakeDb({ wonDuringWait });
      const wait = vi
        .spyOn(runners, 'whileTaskRunnersBusy')
        .mockRejectedValueOnce(new runners.RunnerWaitError());
      try {
        await handleCliExecJob(db, base);
        expect(miningWrites(writes)).toEqual([]);
        expect(stubs.publishCliExit).not.toHaveBeenCalled();
        expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
        expect(stubs.executeByKind).not.toHaveBeenCalled();
      } finally {
        wait.mockRestore();
      }
    },
  );

  it('does not finalize an already started row on a redelivered wait failure', async () => {
    const { db, writes } = fakeDb({ started: true });
    const failure = new runners.RunnerWaitError('wait on redelivery');
    const wait = vi.spyOn(runners, 'whileTaskRunnersBusy').mockRejectedValueOnce(failure);
    try {
      await expect(handleCliExecJob(db, base)).rejects.toBe(failure);
      expect(writes).toEqual([]);
      expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
    } finally {
      wait.mockRestore();
    }
  });

  it('keeps the original runner error from inside a started run', async () => {
    const { db, writes } = fakeDb({});
    const failure = new runners.RunnerWaitError('nested wait failed');
    stubs.executeByKind.mockImplementationOnce(async () => {
      expect(runners.taskRunnerBusy(base.taskId)).toBe(true);
      throw failure;
    });
    await expect(handleCliExecJob(db, base)).rejects.toBe(failure);
    expect(runWrites(writes)).toMatchObject([
      { set: { startedAt: expect.any(Date) } },
      { set: { exitCode: -1, errorMessage: failure.message, durationMs: expect.any(Number) } },
    ]);
    expect(stubs.resumeStepIfLinked).toHaveBeenCalledExactlyOnceWith(base, false, failure.message);
  });
});

describe('a run whose secrets or git identity cannot load', () => {
  const PREFIX = 'Could not load the secrets or git identity for this run: ';
  const job = { ...base, cliProviderId: 'provider-1' };
  const queued = (attemptsMade: number) => ({
    job: { id: 'load', moveToDelayed: async () => {}, attemptsMade, opts: { attempts: 2 } },
    token: 'tok',
  });
  const boundError = () => {
    const value = randomBytes(24).toString('base64url');
    const err = new DrizzleQueryError('select $1', [value], new Error(value));
    return { err, value };
  };
  const expectRecorded = (writes: Write[], message: string) => {
    const ended = runWrites(writes).find((w) => w.set.exitCode === -1);
    expect(ended?.set.errorMessage).toBe(message);
    const failed = miningWrites(writes).find((w) => w.set.status === 'failed');
    expect(failed?.set.errorMessage).toBe(message);
    expect(stubs.resumeStepIfLinked).toHaveBeenCalledExactlyOnceWith(job, false, message);
    expect(stubs.publishCliExit).toHaveBeenCalledExactlyOnceWith(RUN, -1);
    expect(stubs.executeByKind).not.toHaveBeenCalled();
  };

  it('is recorded failed on the last attempt, with no bound value in any write', async () => {
    const { err, value } = boundError();
    const { db, writes } = fakeDb({ providerSecretsError: err });
    await expect(handleCliExecJob(db, job, undefined, queued(1))).rejects.toBe(err);
    expectRecorded(writes, PREFIX + 'Database operation failed');
    expect(JSON.stringify(writes.map((w) => w.set)).includes(value)).toBe(false);
  });

  it.each([
    ['while an attempt remains', queued(0)],
    ['for a caller with no job, whose attempts are unknown', undefined],
  ])('is left unrecorded %s', async (_when, queue) => {
    const { err } = boundError();
    const { db, writes } = fakeDb({ providerSecretsError: err });
    await expect(handleCliExecJob(db, job, undefined, queue)).rejects.toBe(err);
    expect(writes.some((w) => 'endedAt' in w.set || 'errorMessage' in w.set)).toBe(false);
    expect(miningWrites(writes).some((w) => w.set.status === 'failed')).toBe(false);
    expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
    expect(stubs.publishCliExit).not.toHaveBeenCalled();
    expect(stubs.executeByKind).not.toHaveBeenCalled();
  });

  it('is recorded the same way when the git identity read fails', async () => {
    const err = new Error('identity unavailable');
    stubs.resolveGitEnv.mockRejectedValue(err);
    const { db, writes } = fakeDb({});
    await expect(handleCliExecJob(db, job, undefined, queued(1))).rejects.toBe(err);
    expectRecorded(writes, PREFIX + err.message);
  });

  it('leaves an execution failure recorded on the first attempt', async () => {
    stubs.executeByKind.mockRejectedValue(new Error('sandbox died'));
    const { db, writes } = fakeDb({});
    await expect(handleCliExecJob(db, job, undefined, queued(0))).rejects.toThrow('sandbox died');
    expect(runWrites(writes).find((w) => w.set.exitCode === -1)?.set.errorMessage).toBe(
      'sandbox died',
    );
    expect(stubs.resumeStepIfLinked).toHaveBeenCalledExactlyOnceWith(job, false, 'sandbox died');
  });
});

it('a late Codex admission loss requeues the same mining run without failing it', async () => {
  const { CodexLoginBusyError } = await import('../src/sandbox/codex-credentials.js');
  const { DelayedError } = await import('bullmq');
  const { db, writes } = fakeDb({});
  const job = { id: 'late', moveToDelayed: vi.fn(async () => {}) };
  stubs.executeByKind.mockRejectedValue(new CodexLoginBusyError());
  await expect(handleCliExecJob(db, base, undefined, { job, token: 'tok' })).rejects.toBeInstanceOf(
    DelayedError,
  );
  expect(job.moveToDelayed).toHaveBeenCalledOnce();
  expect(
    runWrites(writes).some(({ set }) => set.startedAt === null && set.timeoutMs === null),
  ).toBe(true);
  expect(miningWrites(writes).at(-1)?.set).toMatchObject({ status: 'pending', startedAt: null });
  expect(runWrites(writes).some(({ set }) => 'endedAt' in set)).toBe(false);
  expect(stubs.publishCliExit).not.toHaveBeenCalled();
  expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
  expect(stubs.markCliParkBegin).toHaveBeenCalledOnce();
});

it.each(['ended_at', 'superseded_at', 'started_at'] as const)(
  'never defers after losing the late pickup guard on %s',
  async (lateLoss) => {
    const { CodexLoginBusyError } = await import('../src/sandbox/codex-credentials.js');
    const { db, writes } = fakeDb({ lateLoss });
    const job = { id: 'late', moveToDelayed: vi.fn(async () => {}) };
    stubs.executeByKind.mockRejectedValue(new CodexLoginBusyError());
    await handleCliExecJob(db, base, undefined, { job, token: 'tok' });
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(stubs.markCliParkBegin).not.toHaveBeenCalled();
    expect(miningWrites(writes).some((w) => w.set.status === 'pending')).toBe(false);
  },
);
it('delays until due outside the lane and without consuming an attempt', async () => {
  const { CodexLoginBusyError } = await import('../src/sandbox/codex-credentials.js');
  const { db } = fakeDb({});
  const job = { id: 'due', moveToDelayed: vi.fn(async () => {}) };
  stubs.executeByKind.mockRejectedValue(new CodexLoginBusyError(240_000));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await expect(
      handleCliExecJob(db, base, undefined, { job, token: 'tok' }),
    ).rejects.toMatchObject({ name: 'DelayedError' });
    expect(job.moveToDelayed).toHaveBeenCalledWith(Date.now() + 240_000, 'tok');
  } finally {
    vi.useRealTimers();
  }
});

it('R3.2 starts the cap on first contention and keeps it across redeliveries of an old job', async () => {
  const { CodexLoginBusyError } = await import('../src/sandbox/codex-credentials.js');
  const { db, writes } = fakeDb({});
  const job = {
    id: 'cap',
    moveToDelayed: vi.fn(),
    updateData: vi.fn(),
    timestamp: Date.now() - 1_200_000,
  };
  stubs.executeByKind.mockRejectedValue(new CodexLoginBusyError());
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const start = Date.now();
    const deliver = (data: CliExecJobPayload) =>
      handleCliExecJob(db, data, undefined, { job, token: 'tok' });
    await expect(deliver(base)).rejects.toMatchObject({ name: 'DelayedError' });
    const saved = job.updateData.mock.calls[0]![0];
    expect(saved).toEqual({ ...base, codexLoginDeferredAt: start });
    vi.setSystemTime(start + 1_199_999);
    await expect(deliver(saved)).rejects.toMatchObject({ name: 'DelayedError' });
    expect(job.updateData).toHaveBeenCalledOnce();
    vi.setSystemTime(start + 1_200_000);
    await expect(deliver(saved)).rejects.toThrow('Timed out waiting for the Codex login.');
    expect(job.moveToDelayed).toHaveBeenCalledTimes(2);
    expect(runWrites(writes).find((w) => w.set.exitCode === -1)?.set.errorMessage).toBe(
      'Timed out waiting for the Codex login.',
    );
  } finally {
    vi.useRealTimers();
  }
});

it('T994a D3 counts login waits across a different gate but excludes its hold', async () => {
  const { deferJob } = await import('../src/queues/cli-exec/defer-job.js');
  const credentials = await import('../src/sandbox/codex-credentials.js');
  const check = vi.spyOn(credentials, 'codexLoginWait').mockResolvedValue('checking');
  const { db, writes } = fakeDb({ codex: true });
  const job = {
    id: 'interrupted',
    data: base,
    updateData: async (data: CliExecJobPayload) => {
      job.data = data;
    },
    moveToDelayed: vi.fn(),
  };
  const deliver = () => handleCliExecJob(db, job.data, undefined, { job, token: 'tok' });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await expect(deliver()).rejects.toMatchObject({ name: 'DelayedError' });
    vi.setSystemTime(Date.now() + 1_190_000);
    await deferJob(job, 30_000, 'tok');
    vi.setSystemTime(Date.now() + 30_000);
    await expect(deliver()).rejects.toMatchObject({ name: 'DelayedError' });
    expect(job.moveToDelayed).toHaveBeenLastCalledWith(Date.now() + 10_000, 'tok');
    vi.setSystemTime(Date.now() + 10_000);
    await expect(deliver()).rejects.toThrow('Timed out waiting for the Codex login.');
    expect(runWrites(writes).find((w) => w.set.exitCode === -1)?.set.errorMessage).toBe(
      'Timed out waiting for the Codex login.',
    );
    expect(stubs.executeByKind).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    check.mockRestore();
  }
});

it('T994a D5 restores the login wait when a Codex pickup passes but launch loses', async () => {
  const credentials = await import('../src/sandbox/codex-credentials.js');
  const check = vi.spyOn(credentials, 'codexLoginWait').mockResolvedValue(false);
  const { db } = fakeDb({ codex: true });
  stubs.executeByKind.mockRejectedValue(new credentials.CodexLoginBusyError());
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const data = { ...base, codexLoginDeferredAt: Date.now() - 1_190_000 };
    const job = { id: 'late', updateData: vi.fn(), moveToDelayed: vi.fn() };
    const deliver = (payload: CliExecJobPayload) =>
      handleCliExecJob(db, payload, undefined, { job, token: 'tok' });
    await expect(deliver(data)).rejects.toMatchObject({ name: 'DelayedError' });
    expect(job.updateData).toHaveBeenNthCalledWith(1, base);
    expect(job.moveToDelayed).toHaveBeenCalledWith(Date.now() + 10_000, 'tok');
    vi.setSystemTime(Date.now() + 10_000);
    await expect(deliver(job.updateData.mock.calls.at(-1)![0])).rejects.toThrow(
      'Timed out waiting for the Codex login.',
    );
    expect(job.moveToDelayed).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    check.mockRestore();
  }
});

it.each(['completed', 'cancelled'] as const)(
  'limits restore guidance on a %s task',
  async (status) => {
    const { restoreOptions } = await import('../src/sandbox/ddev-restore-guidance.js');
    const pending = {
      snapshot: 'plain',
      eventId: 'id',
      obligationId: 'id',
      started: false,
      probeOnly: false,
    };
    const rename = restoreOptions(
      'task',
      { ...pending, snapshot: 'haive-pre-rename-task-original' },
      status,
    );
    expect(rename).toContain('Discard rename restore');
    expect(rename).not.toMatch(/Choose Restore|Rebuild DDEV|import a database/);
    expect(restoreOptions('task', pending, status)).not.toMatch(
      /Choose Restore|Keep the live database|Rebuild DDEV|import a database|Discard rename/,
    );
  },
);

it.each([{ probeOnly: true }, { snapshot: 'haive-pre-rename-task-original' }])(
  'does not offer Keep for %j',
  async (patch) => {
    const { restoreOptions } = await import('../src/sandbox/ddev-restore-guidance.js');
    expect(
      restoreOptions(
        'task',
        {
          snapshot: 'saved',
          eventId: 'id',
          obligationId: 'id',
          started: false,
          probeOnly: false,
          ...patch,
        },
        'failed',
      ),
    ).not.toContain('Keep the live database');
  },
);

it.each(['checking', 'renewal'] as const)(
  'started redelivery skips the %s wait',
  async (reason) => {
    const credentials = await import('../src/sandbox/codex-credentials.js');
    const check = vi.spyOn(credentials, 'codexLoginWait').mockResolvedValue(reason);
    try {
      const { db } = fakeDb({ codex: true, started: true });
      stubs.executeByKind.mockResolvedValue(ok);
      await handleCliExecJob(db, base);
      expect(check).not.toHaveBeenCalled();
    } finally {
      check.mockRestore();
    }
  },
);

it('records Muse Code admission refusal without retrying or running the CLI', async () => {
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
    key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : '[]',
  );
  const check = vi.spyOn(museAdmission, 'assertMuseCodeDispatchAvailable');
  const { db, writes } = fakeDb({ museCode: true });
  const result = await handleCliExecJob(db, {
    ...base,
    kind: 'cli',
    cliProviderId: 'provider',
    agentMiningId: undefined,
  });
  expect(check).toHaveBeenCalledWith(db, base.taskId, 'provider');
  await expect(check.mock.results[0]!.value).rejects.toBeInstanceOf(
    museAdmission.MuseCodeUnavailableError,
  );
  expect(result).toBeUndefined();
  expect(
    runWrites(writes).some(
      (w) =>
        w.set.exitCode === -1 &&
        w.set.endedAt instanceof Date &&
        String(w.set.errorMessage).includes('Muse Code'),
    ),
  ).toBe(true);
  expect(stubs.executeByKind).not.toHaveBeenCalled();
  expect(stubs.resumeStepIfLinked).toHaveBeenCalled();
  vi.restoreAllMocks();
});

it('keeps the dead-task cancellation ahead of Muse Code gate refusal', async () => {
  const { db, writes } = fakeDb({
    museCode: true,
    task: { status: 'running', deadAt: new Date() },
    lockedRun: { id: RUN, supersededAt: null },
  });
  await handleCliExecJob(db, {
    ...base,
    kind: 'cli',
    cliProviderId: 'provider',
    agentMiningId: undefined,
  });
  expect(runWrites(writes)).toHaveLength(1);
  expect(runWrites(writes)[0]!.set).toMatchObject({
    exitCode: 137,
    errorMessage: 'cancelled: the task is dead',
  });
  expect(stubs.executeByKind).not.toHaveBeenCalled();
});

it('rethrows a transient Muse admission read error for queue retry', async () => {
  const error = new Error('transient read');
  vi.spyOn(museAdmission, 'assertMuseCodeDispatchAvailable')
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce();
  const { db, writes } = fakeDb({ museCode: true });
  stubs.executeByKind.mockResolvedValue(ok);
  await expect(handleCliExecJob(db, base)).rejects.toBe(error);
  expect(runWrites(writes)).toHaveLength(0);
  await handleCliExecJob(db, base);
  expect(stubs.executeByKind).toHaveBeenCalled();
  vi.restoreAllMocks();
});
it('allows an acceptance-listed task owner through Muse admission to execution', async () => {
  vi.spyOn(configService, 'getFresh').mockImplementation(async (key) =>
    key === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : JSON.stringify([base.userId]),
  );
  const { db } = fakeDb({ museCode: true });
  stubs.executeByKind.mockResolvedValue(ok);
  await handleCliExecJob(db, base);
  expect(stubs.executeByKind).toHaveBeenCalled();
  vi.restoreAllMocks();
});
it('records a refused started native redelivery when no other pickup holds it', async () => {
  const error = new museAdmission.MuseCodeUnavailableError();
  vi.spyOn(museAdmission, 'assertMuseCodeDispatchAvailable').mockRejectedValue(error);
  const { db, writes } = fakeDb({ museCode: true, started: true });
  try {
    await handleCliExecJob(db, base);
    const ended = runWrites(writes).find((w) => w.set.exitCode === -1);
    expect(ended?.set.errorMessage).toBe(error.message);
    expect(ended?.set.endedAt).toBeInstanceOf(Date);
    const sql = new PgDialect().sqlToQuery(ended!.where as SQL);
    expect(sql.sql).toContain('"started_at" =');
    expect(sql.sql).toContain('"ended_at" is null');
    expect(sql.sql).toContain('"superseded_at" is null');
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(stubs.resumeStepIfLinked).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
  }
});
it('leaves a refused started redelivery alone while another pickup holds it', async () => {
  const { whileInvocationHeld } = await import('../src/queues/cli-invocation-jobs.js');
  const error = new museAdmission.MuseCodeUnavailableError();
  vi.spyOn(museAdmission, 'assertMuseCodeDispatchAvailable').mockRejectedValue(error);
  const { db, writes } = fakeDb({ museCode: true, started: true });
  try {
    await whileInvocationHeld(base.invocationId, async () => {
      await expect(handleCliExecJob(db, base)).rejects.toBe(error);
    });
    expect(runWrites(writes)).toHaveLength(0);
    expect(stubs.executeByKind).not.toHaveBeenCalled();
    expect(stubs.resumeStepIfLinked).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});
it('retries a real settings outage on Muse admission without recording a refusal', async () => {
  const error = new Error('config read failed');
  vi.spyOn(configService, 'getFresh').mockRejectedValueOnce(error).mockResolvedValue('[]');
  const { db, writes } = fakeDb({ museCode: true });
  try {
    await expect(handleCliExecJob(db, base)).rejects.toBe(error);
    expect(runWrites(writes)).toHaveLength(0);
    expect(stubs.executeByKind).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});
it.each([undefined, '', '   ', 'synthetic-muse-key'])(
  'validates Muse key mode after stored-secret resolution (%j)',
  async (key) => {
    vi.restoreAllMocks();
    vi.spyOn(configService, 'getFresh').mockImplementation(async (name) =>
      name === CONFIG_KEYS.MUSE_CODE_ENABLED ? 'false' : JSON.stringify([base.userId]),
    );
    const kek = 'ab'.repeat(32);
    vi.spyOn(secretsService, 'getMasterKek').mockResolvedValue(kek);
    const { db, writes } = fakeDb({
      museCode: true,
      authMode: 'api_key',
      providerSecrets:
        key === undefined ? [] : [{ secretName: 'META_API_KEY', ...envelopeEncrypt(key, kek) }],
    });
    const { cliAdapterRegistry } = await import('../src/cli-adapters/registry.js');
    const { ProviderBuildError } = await import('../src/cli-adapters/prompt-delivery.js');
    const provider = {
      name: 'muse-code',
      authMode: 'api_key',
      cliArgs: [],
      envVars: null,
      model: null,
      effortLevel: null,
    } as unknown as Parameters<ReturnType<typeof cliAdapterRegistry.get>['buildCliInvocation']>[0];
    try {
      const spec = cliAdapterRegistry.get('muse-code').buildCliInvocation(provider, 'hello', {});
      expect(spec.env.META_API_KEY).toBeUndefined();
      stubs.executeByKind.mockResolvedValue(ok);
      const pending = handleCliExecJob(db, {
        ...base,
        kind: 'cli',
        cliProviderId: 'provider',
        spec,
      });
      if (key?.trim()) {
        await pending;
        expect(stubs.executeByKind.mock.calls[0]?.[3]).toMatchObject({ META_API_KEY: key });
        expect(JSON.stringify(writes.map((w) => w.set))).not.toContain(key);
      } else {
        await expect(pending).rejects.toBeInstanceOf(ProviderBuildError);
        expect(stubs.executeByKind).not.toHaveBeenCalled();
        expect(runWrites(writes).some((w) => w.set.exitCode === -1 && w.set.endedAt)).toBe(true);
      }
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.each(['pickup', 'launch', 'redelivery'] as const)(
  'retires a stale claim prompt at %s',
  async (phase) => {
    const receipt = inbox.promptReceipt(
      [{ eventId: 'event', repositoryId: 'repo', claimedAt: 'tenure', text: 'notice' }],
      base.userId,
      5,
      0,
    );
    receipt.launching = phase === 'redelivery';
    const { db, writes } = fakeDb({ receipt, started: receipt.launching });
    const enqueue = vi.spyOn(taskQueue, 'enqueueAdvance').mockResolvedValue(undefined);
    const gate = vi
      .spyOn(configService, 'getFresh')
      .mockResolvedValue(phase === 'pickup' ? 'false' : 'true');
    const real = inbox.claimDelivery;
    const delivery = vi.spyOn(inbox, 'claimDelivery').mockImplementation((...args) => {
      const hooks = real(...args)!;
      if (phase === 'launch') vi.spyOn(hooks, 'valid').mockResolvedValue(true);
      return hooks;
    });
    stubs.executeByKind.mockRejectedValue(new inbox.StaleClaimPrompt());
    try {
      await handleCliExecJob(db, { ...base, kind: 'cli', agentMiningId: undefined });
      expect(stubs.executeByKind).toHaveBeenCalledTimes(phase === 'launch' ? 1 : 0);
      const retired = runWrites(writes).find((w) => w.set.supersededAt);
      expect(retired?.set).toMatchObject({
        endedAt: expect.any(Date),
        supersededAt: expect.any(Date),
        exitCode: -1,
        errorMessage:
          phase === 'redelivery'
            ? 'CLI invocation orphaned by a worker restart (worker exited mid-run)'
            : 'Claim prompt superseded before execution',
      });
      const updates = writes.filter((w) => w.table === 'task_claim_event_deliveries');
      if (phase === 'redelivery') expect(updates).toEqual([]);
      else
        expect(updates).toMatchObject([
          { tx: retired!.tx, set: { state: phase === 'pickup' ? 'disabled' : 'prompt_pending' } },
        ]);
      expect(stubs.publishCliExit).toHaveBeenCalledWith(RUN, -1);
      expect(stubs.markCliParkBegin).toHaveBeenCalledWith(db, STEP);
      expect(enqueue).toHaveBeenCalledWith(base.taskId, base.userId, 'implement', 2, 5);
      expect(stubs.markCliParkBegin).toHaveBeenCalledBefore(enqueue);
    } finally {
      delivery.mockRestore();
      enqueue.mockRestore();
      gate.mockRestore();
    }
  },
);
