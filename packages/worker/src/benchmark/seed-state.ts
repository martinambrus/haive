import { randomBytes } from 'node:crypto';
import { count, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { assertRagModeMatchesTooling } from '../sandbox/rag-mode.js';
import type { BenchmarkProvider } from './payloads.js';
import type { UnitSeeds } from './seed-reader.js';

export type SeedTable =
  'users' | 'repositories' | 'cli_providers' | 'tasks' | 'task_steps' | 'cli_invocations';

export interface SeedInput {
  seeds: UnitSeeds;
  provider: BenchmarkProvider;
  step: { stepId: string; stepIndex: number; title: string };
  invocation: {
    id: string;
    mode: 'cli' | 'agent_mining';
    prompt: string;
    effort?: string | null;
    assignedAgentIds?: string[];
  };
  /** The frozen runtime.ragMode: it must agree with the seeded onboarding tooling. */
  ragMode: string | undefined;
  clock: Date;
  random?: (bytes: number) => Buffer;
}

export interface SeedRows {
  users: typeof schema.users.$inferInsert;
  repositories: typeof schema.repositories.$inferInsert;
  cli_providers: typeof schema.cliProviders.$inferInsert;
  tasks: typeof schema.tasks.$inferInsert;
  task_steps: typeof schema.taskSteps.$inferInsert;
  cli_invocations: typeof schema.cliInvocations.$inferInsert;
}

/** Drizzle property names the builder may set; every other column stays at NULL or its default. */
export const SEED_ALLOWLIST: Readonly<Record<SeedTable, readonly string[]>> = {
  users: ['id', 'emailEncrypted', 'emailBlindIndex', 'passwordHash', 'createdAt', 'updatedAt'],
  repositories: [
    'id',
    'userId',
    'name',
    'source',
    'onboardingTooling',
    'checksInImplementation',
    'rtkEnabled',
    'prWorkflowEnabled',
    'createdAt',
    'updatedAt',
  ],
  cli_providers: [
    'id',
    'userId',
    'name',
    'label',
    'model',
    'cliVersion',
    'effortLevel',
    'authMode',
    'rulesContent',
    'authGeneration',
    'networkPolicy',
    'egressDomains',
    'createdAt',
    'updatedAt',
  ],
  tasks: [
    'id',
    'userId',
    'repositoryId',
    'cliProviderId',
    'type',
    'title',
    'description',
    'metadata',
    'status',
    'currentStepId',
    'currentStepIndex',
    'worktreeBranch',
    'broadAudit',
    'summaryLlmEnabled',
    'autoContinue',
    'createdAt',
    'updatedAt',
  ],
  task_steps: [
    'id',
    'taskId',
    'stepId',
    'stepIndex',
    'title',
    'status',
    'round',
    'createdAt',
    'updatedAt',
  ],
  cli_invocations: [
    'id',
    'taskId',
    'taskStepId',
    'cliProviderId',
    'mode',
    'prompt',
    'effort',
    'assignedAgentIds',
    'createdAt',
  ],
};

/** Tables a seeded database must keep empty: every one holds a secret, owner state or priced data. */
export const SEED_EMPTY_TABLES: readonly string[] = [
  'user_secrets',
  'system_secrets',
  'cli_provider_secrets',
  'repo_credentials',
  'task_attachments',
  'env_templates',
  'db_uploads',
  'repo_uploads',
  'task_step_agent_minings',
  'audit_events',
  'refresh_tokens',
  'password_resets',
  'user_invites',
  'cli_model_prices',
  'cli_pricing_sync',
  'plan_nodes',
  'task_step_cli_choices',
];

// A transaction-scoped advisory lock needs no privilege and no table ownership, so it works for any role that can connect.
const SEED_LOCK_KEY = 8351964027;

export class SeedRefusal extends Error {}

const SEED_ORDER: readonly SeedTable[] = [
  'users',
  'repositories',
  'cli_providers',
  'tasks',
  'task_steps',
  'cli_invocations',
];

const TABLE_OBJECTS = {
  users: schema.users,
  repositories: schema.repositories,
  cli_providers: schema.cliProviders,
  tasks: schema.tasks,
  task_steps: schema.taskSteps,
  cli_invocations: schema.cliInvocations,
} as const;

// Built from parts: inert placeholders that are neither a valid ciphertext nor a usable hash.
const INERT_EMAIL = ['bench', 'inert', 'mail'].join('-');
const INERT_HASH = ['bench', 'inert', 'hash'].join('-');

export function buildSeedRows(input: SeedInput): SeedRows {
  assertRagModeMatchesTooling(input.ragMode, input.seeds.repository.onboardingTooling);
  const { seeds, provider, step, invocation, clock } = input;
  const { userId, taskId, taskStepId } = seeds.identity;
  const random = input.random ?? randomBytes;
  const stamps = { createdAt: clock, updatedAt: clock };
  return {
    users: {
      id: userId,
      emailEncrypted: INERT_EMAIL,
      emailBlindIndex: random(32).toString('hex'),
      passwordHash: INERT_HASH,
      ...stamps,
    },
    repositories: {
      id: seeds.repository.id,
      userId,
      name: 'benchmark-repository',
      source: 'upload',
      onboardingTooling: seeds.repository.onboardingTooling,
      checksInImplementation: seeds.repository.checksInImplementation,
      rtkEnabled: false,
      prWorkflowEnabled: false,
      ...stamps,
    },
    cli_providers: {
      id: provider.id,
      userId,
      name: provider.name,
      label: provider.name,
      model: provider.model,
      cliVersion: provider.cliVersion,
      effortLevel: provider.effortLevel,
      authMode: provider.authMode,
      rulesContent: provider.rulesContent,
      authGeneration: provider.id,
      networkPolicy: { mode: 'none', domains: [], ips: [] },
      egressDomains: [],
      ...stamps,
    },
    tasks: {
      id: taskId,
      userId,
      repositoryId: seeds.repository.id,
      cliProviderId: provider.id,
      type: seeds.task.type,
      title: seeds.task.title,
      description: seeds.task.description,
      metadata: seeds.task.metadata,
      status: 'running',
      currentStepId: step.stepId,
      currentStepIndex: step.stepIndex,
      worktreeBranch: seeds.mount.worktreeGitBoundary ? `bench-${seeds.unitId}` : null,
      broadAudit: false,
      summaryLlmEnabled: false,
      autoContinue: false,
      ...stamps,
    },
    task_steps: {
      id: taskStepId,
      taskId,
      stepId: step.stepId,
      stepIndex: step.stepIndex,
      title: step.title,
      status: 'waiting_cli',
      round: seeds.identity.round,
      ...stamps,
    },
    cli_invocations: {
      id: invocation.id,
      taskId,
      taskStepId,
      cliProviderId: provider.id,
      mode: invocation.mode,
      prompt: invocation.prompt,
      ...(invocation.effort ? { effort: { level: invocation.effort, source: 'provider' } } : {}),
      ...(invocation.assignedAgentIds ? { assignedAgentIds: invocation.assignedAgentIds } : {}),
      createdAt: clock,
    },
  };
}

export async function seedObservationCore(
  db: Database,
  input: SeedInput,
): Promise<{ ids: Record<SeedTable, string> }> {
  const rows = buildSeedRows(input);
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${sql.raw(String(SEED_LOCK_KEY))})`);
    const assertForbiddenEmpty = async (phase: string) => {
      for (const table of SEED_EMPTY_TABLES) {
        const [row] = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`,
        );
        if (row!.n !== 0) throw new SeedRefusal(`seed refused: ${table} is not empty ${phase}`);
      }
    };
    for (const table of SEED_ORDER) {
      const [row] = await tx.select({ n: count() }).from(TABLE_OBJECTS[table]);
      if (row!.n !== 0) throw new SeedRefusal(`seed refused: ${table} is not empty`);
    }
    await assertForbiddenEmpty('before the seed');
    await tx.insert(schema.users).values(rows.users);
    await tx.insert(schema.repositories).values(rows.repositories);
    await tx.insert(schema.cliProviders).values(rows.cli_providers);
    await tx.insert(schema.tasks).values(rows.tasks);
    await tx.insert(schema.taskSteps).values(rows.task_steps);
    await tx.insert(schema.cliInvocations).values(rows.cli_invocations);
    await assertForbiddenEmpty('after the seed');
    return {
      ids: Object.fromEntries(SEED_ORDER.map((t) => [t, rows[t].id])) as Record<SeedTable, string>,
    };
  });
}
