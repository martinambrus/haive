import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getTableColumns } from 'drizzle-orm';
import { getTableConfig, type AnyPgTable } from 'drizzle-orm/pg-core';
import { ONBOARDING_TOOLING_SCHEMA_VERSION } from '@haive/shared';
import { schema } from '@haive/database';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { invocationRepoSubpath } from '../src/repo/worktree-git-boundary.js';
import type { BenchmarkProvider } from '../src/benchmark/payloads.js';
import type { UnitSeeds } from '../src/benchmark/seed-reader.js';
import {
  SEED_ALLOWLIST,
  SEED_EMPTY_TABLES,
  buildSeedRows,
  type SeedInput,
  type SeedTable,
} from '../src/benchmark/seed-state.js';

const TABLES: Record<SeedTable, AnyPgTable> = {
  users: schema.users,
  repositories: schema.repositories,
  cli_providers: schema.cliProviders,
  tasks: schema.tasks,
  task_steps: schema.taskSteps,
  cli_invocations: schema.cliInvocations,
};
const ORDER = Object.keys(TABLES) as SeedTable[];

function makeInput(unitId: 'triage-a' | 'implement-a' = 'implement-a'): SeedInput {
  const userId = randomUUID();
  const repositoryId = randomUUID();
  const taskId = randomUUID();
  const branch = unitId.startsWith('implement-') ? `bench-${unitId}` : null;
  const seeds: UnitSeeds = {
    unitId,
    identity: { taskId, taskStepId: randomUUID(), userId, round: 0 },
    task: {
      id: taskId,
      title: 'authored title',
      description: 'authored description',
      metadata: { category: 'bug', fromPlanChat: false },
      repositoryId,
      dataEdgePlan: null,
      derivedRunPlan: null,
      executionPath: null,
      runListSnapshot: null,
      executionContract: null,
      type: 'workflow',
      broadAudit: false,
    },
    repository: {
      id: repositoryId,
      checksInImplementation: false,
      onboardingTooling: {
        schemaVersion: ONBOARDING_TOOLING_SCHEMA_VERSION,
        tooling: { ragMode: 'internal' },
      },
    },
    mount: {
      repoSubpath: invocationRepoSubpath({
        storagePath: null,
        localPath: null,
        userId,
        repositoryId,
        worktreeBranch: branch,
      })!,
      worktreeGitBoundary: branch !== null,
    },
  };
  const provider: BenchmarkProvider = {
    id: randomUUID(),
    userId,
    name: 'codex',
    model: 'authored-model',
    cliVersion: '1.2.3',
    effortLevel: 'high',
    rulesContent: 'authored rules',
    authMode: 'subscription',
  };
  return {
    seeds,
    provider,
    step: { stepId: '07-phase-2-implement', stepIndex: 7, title: 'Phase 2: Implement' },
    invocation: {
      id: randomUUID(),
      mode: 'cli',
      prompt: 'authored prompt',
      effort: 'high',
      assignedAgentIds: ['agent-a'],
    },
    ragMode: 'internal',
    clock: new Date('2026-01-02T03:04:05.000Z'),
    random: (n) => Buffer.alloc(n, 7),
  };
}

describe('buildSeedRows', () => {
  it('sets only allowlisted columns, in the six tables', () => {
    const rows = buildSeedRows(makeInput());
    expect(Object.keys(rows)).toEqual(ORDER);
    for (const table of ORDER) {
      const keys = Object.keys(rows[table]);
      const own = Object.keys(getTableColumns(TABLES[table]));
      expect(keys.filter((k) => !SEED_ALLOWLIST[table].includes(k))).toEqual([]);
      expect(SEED_ALLOWLIST[table].filter((k) => !own.includes(k))).toEqual([]);
    }
  });

  it('points every foreign key at an id present in the rows or leaves it unset', () => {
    const rows = buildSeedRows(makeInput());
    for (const table of ORDER) {
      const row = rows[table] as Record<string, unknown>;
      for (const fk of getTableConfig(TABLES[table]).foreignKeys) {
        const ref = fk.reference();
        const target = ORDER.find((t) => TABLES[t] === ref.foreignTable);
        for (const [i, col] of ref.columns.entries()) {
          const key = Object.entries(getTableColumns(TABLES[table])).find(
            ([, c]) => c.name === col.name,
          )![0];
          const value = row[key];
          if (value === undefined || value === null) continue;
          expect(target, `${table}.${key} targets a table outside the seed`).toBeDefined();
          const foreignKey = Object.entries(getTableColumns(TABLES[target!])).find(
            ([, c]) => c.name === ref.foreignColumns[i]!.name,
          )![0];
          expect(value).toBe((rows[target!] as Record<string, unknown>)[foreignKey]);
        }
      }
    }
  });

  it('copies no value from a decoy owner row', () => {
    const input = makeInput();
    const decoy = () => randomBytes(16).toString('hex');
    const owner = {
      users: { email: decoy(), blind: decoy(), hash: decoy(), name: decoy(), git: decoy() },
      provider: { env: decoy(), wrapper: decoy(), path: decoy(), rules: decoy(), tag: decoy() },
      repository: { name: decoy(), remote: decoy(), local: decoy(), storage: decoy() },
      task: { prompt: decoy(), title: decoy() },
      ids: [randomUUID(), randomUUID(), randomUUID()],
    };
    const text = JSON.stringify(buildSeedRows(input));
    const tokens = Object.values(owner)
      .flatMap((v) => (Array.isArray(v) ? v : Object.values(v)))
      .map(String);
    expect(tokens.length).toBeGreaterThan(15);
    for (const token of tokens) expect(text).not.toContain(token);
    expect(JSON.stringify({ rows: text, leak: tokens[3] })).toContain(tokens[3]!);
  });

  it('overrides every dangerous column default', () => {
    const rows = buildSeedRows(makeInput());
    expect(rows.cli_providers.networkPolicy).toEqual({ mode: 'none', domains: [], ips: [] });
    expect(rows.cli_providers.egressDomains).toEqual([]);
    expect(rows.repositories.rtkEnabled).toBe(false);
    expect(rows.tasks.broadAudit).toBe(false);
    expect(rows.repositories.prWorkflowEnabled).toBe(false);
    expect(rows.tasks.summaryLlmEnabled).toBe(false);
    expect(rows.tasks.autoContinue).toBe(false);
  });

  it('keeps one provider id across the rows and generates the secret-shaped columns', () => {
    const input = makeInput();
    const rows = buildSeedRows(input);
    expect(rows.cli_providers.id).toBe(input.provider.id);
    expect(rows.tasks.cliProviderId).toBe(input.provider.id);
    expect(rows.cli_invocations.cliProviderId).toBe(input.provider.id);
    expect(rows.cli_providers.userId).toBe(input.seeds.identity.userId);
    expect(rows.cli_providers.authMode).toBe(input.provider.authMode);
    expect(rows.cli_providers.rulesContent).toBe(input.provider.rulesContent);
    expect(rows.cli_invocations.id).toBe(input.invocation.id);
    expect(rows.cli_invocations.taskStepId).toBe(input.seeds.identity.taskStepId);
    expect(rows.users.emailBlindIndex).toBe('07'.repeat(32));
    expect(rows.users.emailEncrypted).not.toBe(rows.users.passwordHash);
  });

  it('follows the unit rule for the worktree branch', () => {
    expect(buildSeedRows(makeInput('implement-a')).tasks.worktreeBranch).toBe('bench-implement-a');
    expect(buildSeedRows(makeInput('triage-a')).tasks.worktreeBranch).toBeNull();
  });

  it('refuses a ragMode that disagrees with the tooling before building any row', () => {
    for (const ragMode of ['none', undefined]) {
      expect(() => buildSeedRows({ ...makeInput(), ragMode })).toThrow(/ragMode/);
    }
    expect(() => buildSeedRows({ ...makeInput(), ragMode: 'internal' })).not.toThrow();
  });

  it('is deterministic for the same input and random source', () => {
    const input = makeInput();
    expect(buildSeedRows(input)).toEqual(buildSeedRows(input));
  });

  it('draws the blind index from the default random source when none is injected', () => {
    const input = { ...makeInput(), random: undefined };
    const a = buildSeedRows(input).users.emailBlindIndex;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(buildSeedRows(input).users.emailBlindIndex).not.toBe(a);
  });
});

describe('seed tables', () => {
  it('names only tables that exist', () => {
    const existing = new Set(
      Object.values(schema).flatMap((v) => {
        try {
          return [getTableConfig(v as AnyPgTable).name];
        } catch {
          return [];
        }
      }),
    );
    expect(SEED_EMPTY_TABLES.length).toBeGreaterThan(10);
    expect(SEED_EMPTY_TABLES.filter((t) => !existing.has(t))).toEqual([]);
    for (const t of ORDER) expect(SEED_EMPTY_TABLES).not.toContain(t);
  });
});

describe('seed-state source', () => {
  it('imports no config, secret, owner-database or queue service', () => {
    const file = new URL('../src/benchmark/seed-state.ts', import.meta.url);
    const sf = ts.createSourceFile(
      'seed-state.ts',
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const forbidden = new Set([
      'configService',
      'secretsService',
      'userSecretsService',
      'createDatabase',
      'getDb',
    ]);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier;
        if (spec && ts.isStringLiteral(spec) && /ioredis|bullmq/.test(spec.text))
          found.push(spec.text);
      }
      if (ts.isIdentifier(node) && forbidden.has(node.text)) found.push(node.text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(found).toEqual([]);
  });
});
