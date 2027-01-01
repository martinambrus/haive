import {
  pgTable,
  integer,
  uuid,
  text,
  varchar,
  boolean,
  jsonb,
  timestamp,
  uniqueIndex,
  index,
  pgEnum,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { users } from './auth.js';
import { tasks, cliInvocations } from './tasks.js';
import { containers } from './containers.js';

export const cliProviderNameEnum = pgEnum('cli_provider_name', [
  'claude-code',
  'codex',
  'gemini',
  'amp',
  'zai',
  'antigravity',
  'ollama',
  'muse',
  'grok',
  'openrouter',
  'muse-code',
]);
export const cliAuthModeEnum = pgEnum('cli_auth_mode', ['subscription', 'api_key']);
export const cliSandboxBuildStatusEnum = pgEnum('cli_sandbox_build_status', [
  'idle',
  'building',
  'ready',
  'failed',
]);

export const cliAuthStatusEnum = pgEnum('cli_auth_status', [
  'unknown',
  'ok',
  'auth_expired',
  'auth_denied',
  'rate_limited',
  'network_error',
  'timeout',
  'unknown_error',
]);

// --- CLI Providers -------------------------------------------------------

export const cliProviders = pgTable(
  'cli_providers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: cliProviderNameEnum('name').notNull(),
    label: varchar('label', { length: 255 }).notNull(),
    executablePath: text('executable_path'),
    wrapperPath: text('wrapper_path'),
    wrapperContent: text('wrapper_content'),
    envVars: jsonb('env_vars').$type<Record<string, string>>(),
    cliArgs: jsonb('cli_args').$type<string[]>(),
    supportsSubagents: boolean('supports_subagents').notNull().default(false),
    networkPolicy: jsonb('network_policy')
      .$type<{ mode: 'none' | 'full' | 'allowlist'; domains: string[]; ips: string[] }>()
      .notNull()
      .default({ mode: 'full', domains: [], ips: [] }),
    // User-added egress domains for the CLI's own model/auth servers, merged at
    // runtime with the adapter's declared defaults. Lets the CLI reach its LLM
    // even under network policy `none`/`allowlist`. Stores only the extras; the
    // adapter defaults are always re-applied so this can never strand the CLI.
    egressDomains: jsonb('egress_domains').$type<string[]>().notNull().default([]),
    authMode: cliAuthModeEnum('auth_mode').notNull().default('subscription'),
    cliVersion: text('cli_version'),
    effortLevel: text('effort_level'),
    // Optional per-provider model override (e.g. an Ollama model name). Null =
    // use the adapter's defaultModel or the CLI's own default. Resolved at
    // dispatch, not baked into the sandbox image.
    model: text('model'),
    // Optional Ollama Modelfile (custom TEMPLATE / PARAMETER / SYSTEM on top of a
    // base model). When set, the worker builds the model via Ollama /api/create
    // (parsed to structured fields) instead of a plain pull.
    modelfile: text('modelfile'),
    // Provisioning status of the in-stack Ollama model (pull, or Modelfile
    // build), set by the worker after a create/edit so the form shows progress
    // without a worker restart. Non-ollama / cloud / remote providers stay
    // 'idle'. Plain text (not an enum) to keep the migration additive + trivially
    // reversible. Values: 'idle' | 'provisioning' | 'ready' | 'failed'.
    modelProvisionStatus: text('model_provision_status').notNull().default('idle'),
    modelProvisionError: text('model_provision_error'),
    // Model limitations LEARNED from a failed CLI invocation (no vision, output
    // cap), so the next dispatch applies the remedy instead of surfacing an
    // error the user cannot act on. Keyed by the model string it was learned
    // for: readers ignore the whole object when it no longer matches
    // `model`, so editing the provider's model self-invalidates a stale learn.
    // Written by the worker (learnModelLimitFromFailure); cleared from the
    // provider settings page. NULL = nothing learned yet.
    modelLimits: jsonb('model_limits').$type<{
      /** provider.model at learn time; '' when the provider has no model set. */
      model: string;
      /** Only ever written as `false` — a learned ABSENCE of image input support. */
      vision?: false;
      /** Value to set for CLAUDE_CODE_MAX_OUTPUT_TOKENS on claude-family adapters. */
      maxOutputTokens?: number;
      /** Ladder spent, or the provider rejected a rung as too large. Terminal. */
      maxOutputTokensExhausted?: true;
      learnedAt: string;
    }>(),
    sandboxDockerfileExtra: text('sandbox_dockerfile_extra'),
    sandboxImageTag: text('sandbox_image_tag'),
    sandboxImageBuildStatus: cliSandboxBuildStatusEnum('sandbox_image_build_status')
      .notNull()
      .default('idle'),
    sandboxImageBuildError: text('sandbox_image_build_error'),
    sandboxImageBuiltAt: timestamp('sandbox_image_built_at'),
    enabled: boolean('enabled').notNull().default(true),
    isolateAuth: boolean('isolate_auth').notNull().default(false),
    // When true, the worker routes this provider's ollama-cloud invocations
    // through the thinking-disable proxy, which injects thinking:{type:"disabled"}
    // into /v1/messages so reasoning models that hide their answer in the thinking
    // channel (e.g. deepseek-v4-pro:cloud) return visible text. No-op for
    // non-cloud models.
    disableThinking: boolean('disable_thinking').notNull().default(false),
    authStatus: cliAuthStatusEnum('auth_status').notNull().default('unknown'),
    authLastCheckedAt: timestamp('auth_last_checked_at'),
    authMessage: text('auth_message'),
    rulesContent: text('rules_content').notNull().default(''),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    // Changes only after a login credential is durable, never when an attempt starts.
    authGeneration: uuid('auth_generation').notNull().defaultRandom(),
    // Independent API enqueue attempts: a late rejection must not fail a newer
    // build/pull or lose compensation just because the other kind was saved.
    sandboxImageEnqueueId: uuid('sandbox_image_enqueue_id'),
    modelProvisionEnqueueId: uuid('model_provision_enqueue_id'),
    autoCompactWindow: integer('auto_compact_window'),
    autoCompactPercent: integer('auto_compact_percent'),
    /** Durable exclusion until an interrupted Codex sign-out completes or is superseded. */
    authSignOutScope: text('auth_sign_out_scope'),
  },
  (table) => [index('cli_providers_user_id_idx').on(table.userId)],
);

export const cliProviderSecrets = pgTable(
  'cli_provider_secrets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    providerId: uuid('provider_id')
      .notNull()
      .references(() => cliProviders.id, { onDelete: 'cascade' }),
    secretName: varchar('secret_name', { length: 255 }).notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    encryptedDek: text('encrypted_dek').notNull(),
    fingerprint: varchar('fingerprint', { length: 64 }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('cli_provider_secrets_provider_id_idx').on(table.providerId),
    uniqueIndex('cli_provider_secrets_provider_name_idx').on(table.providerId, table.secretName),
  ],
);

export const cliPackageVersions = pgTable('cli_package_versions', {
  name: cliProviderNameEnum('name').primaryKey(),
  versions: jsonb('versions').$type<string[]>().notNull().default([]),
  latestVersion: text('latest_version'),
  fetchedAt: timestamp('fetched_at'),
  fetchError: text('fetch_error'),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// --- OpenRouter model catalog cache ------------------------------------
// OpenRouter fronts 400+ models, so the provider form cannot offer a static list
// and a free-text slug is a 404 waiting to happen. This caches the gateway's own
// `GET /api/v1/models` so the picker can show what actually exists.
//
// Deliberately the SAME shape as cliPackageVersions above (single row keyed by
// provider name, list in jsonb, fetchedAt/fetchError) rather than a row-per-model
// table: it is refreshed wholesale by the same REFRESH_VERSIONS job, nothing joins
// against individual models, and the upsert-by-primary-key needs no first-insert
// branch. Only the fields the picker and the context-window lookup read are stored
// — the raw payload is ~4 MB, mostly prose descriptions.
//
// A cache, never a source of truth: dropping this table loses nothing that the next
// refresh does not rebuild, and an empty/stale cache must degrade to a free-text
// model field rather than blocking provider creation.
export const openrouterModelCache = pgTable('openrouter_model_cache', {
  name: cliProviderNameEnum('name').primaryKey(),
  models: jsonb('models')
    .$type<
      {
        /** OpenRouter slug, e.g. `anthropic/claude-opus-5`. Goes in cli_providers.model. */
        id: string;
        /** Human label, e.g. "Anthropic: Claude Opus 5". */
        name: string;
        /** Max input tokens the gateway reports for this model. */
        contextLength: number | null;
        /** USD per input/output token, as reported (strings upstream; parsed here). */
        promptPrice: number | null;
        completionPrice: number | null;
        /** USD per token for the cache buckets. Read by the price sync, which needs
         *  all four buckets to price an invocation; null where the routed provider
         *  offers no caching. */
        cacheReadPrice: number | null;
        cacheWritePrice: number | null;
        cacheWrite1hPrice: number | null;
        tiers?:
          | {
              aboveTokens: number;
              inclusive: boolean;
              inputRate: number | null;
              outputRate: number | null;
              cacheReadRate: number | null;
              cacheWriteRate: number | null;
              cacheWrite1hRate: number | null;
            }[]
          | null;
        pricingState?: 'unsupported';
        pricingReason?:
          | 'unsupported-tier'
          | 'invalid-tier'
          | 'unsupported-condition'
          | 'time-window'
          | 'variable-price';
        unsupportedOverrideCount?: number;
        /** From `supported_parameters`. `reasoning` drives whether the effort
         *  selector is worth showing; `tools` decides usability outright, since
         *  Claude Code cannot function without native tool use. */
        supportsReasoning: boolean;
        supportsTools: boolean;
        /** From `architecture.input_modalities` — feeds the no-vision remedy. */
        supportsImages: boolean;
      }[]
    >()
    .notNull()
    .default([]),
  fetchedAt: timestamp('fetched_at'),
  fetchError: text('fetch_error'),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// --- Per-user, per-step CLI provider preferences -----------------------
// Records which CLI a user last picked for each step id. Step-runner uses
// this as the preferred provider when dispatching that step. Set by:
//   - the runner whenever a step's CLI invocation is enqueued (so the
//     last-actually-used wins, not just the dropdown click)
//   - the UI when a person picks a step's CLI with "Also for my later tasks" ticked
// FK cascade: deleting the user or the cli_provider drops the row.

export const userStepCliPreferences = pgTable(
  'user_step_cli_preferences',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    stepId: varchar('step_id', { length: 128 }).notNull(),
    cliProviderId: uuid('cli_provider_id')
      .notNull()
      .references(() => cliProviders.id, { onDelete: 'cascade' }),
    /** True only for overrides the user set explicitly via the task UI.
     *  Legacy auto-recorded rows default to false and are ignored by the
     *  runner and UI so the task-level provider choice is honored. */
    explicit: boolean('explicit').notNull().default(false),
    /** Optional per-step effort/reasoning-level override stored beside the CLI.
     *  NULL = no override (adapter falls back to provider.effortLevel, then max).
     *  Validated against the resolved provider's effortScale at save and dispatch. */
    effortLevel: text('effort_level'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('user_step_cli_pref_pk').on(table.userId, table.stepId)],
);

// --- Per-(user, step, role) CLI preferences for multi-CLI steps -----------
// Additive sibling of userStepCliPreferences for steps that use more than one
// CLI by role (e.g. spec-quality's reviewer vs corrector). The single-provider
// table above remains the `default` role; named roles live here. One live row
// per (user, step, role); only explicit=true rows are honored.

export const userStepCliRolePreferences = pgTable(
  'user_step_cli_role_preferences',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    stepId: varchar('step_id', { length: 128 }).notNull(),
    role: varchar('role', { length: 32 }).notNull(),
    cliProviderId: uuid('cli_provider_id')
      .notNull()
      .references(() => cliProviders.id, { onDelete: 'cascade' }),
    explicit: boolean('explicit').notNull().default(false),
    /** Per-role effort override; see userStepCliPreferences.effortLevel. */
    effortLevel: text('effort_level'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [uniqueIndex('user_step_cli_role_pref_pk').on(table.userId, table.stepId, table.role)],
);

export const cliProvidersRelations = relations(cliProviders, ({ one, many }) => ({
  user: one(users, { fields: [cliProviders.userId], references: [users.id] }),
  secrets: many(cliProviderSecrets),
  tasks: many(tasks),
  invocations: many(cliInvocations),
  loginContainers: many(containers),
}));

export const cliProviderSecretsRelations = relations(cliProviderSecrets, ({ one }) => ({
  provider: one(cliProviders, {
    fields: [cliProviderSecrets.providerId],
    references: [cliProviders.id],
  }),
}));
